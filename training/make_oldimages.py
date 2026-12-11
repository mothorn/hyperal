"""training-1-old-images.txt: when a follow-up asks about an image from earlier in the chat, say it can't be seen anymore.

python3 make_oldimages.py <answer model> "<display name>" <model data dir> [how many] [writer model]
Hyperal's chat resends only the text of earlier messages, so an earlier image shows up as "[sent 1 image]" (the spec's
promise: it asks to see an earlier image again instead of guessing). Each example takes a real image question and answer from training-2.txt; the writer
(an open model) asks a follow-up about another detail; the model's own base answers, told for this one generation that
the image is gone. Only answers that say so and ask for the image again are kept.
"""
import json, random, re, sys
from pathlib import Path
from model_runner import chat

HERE = Path(__file__).parent
ANSWERER, NAME, DIR = sys.argv[1], sys.argv[2], Path(sys.argv[3])
N = int(sys.argv[4]) if len(sys.argv) > 4 else 60
WRITER = sys.argv[5] if len(sys.argv) > 5 else "hf.co/ornith-ai/Ornith-1.5-9B-GGUF:Q4_K_M"
FACTS = (HERE / "facts.txt").read_text().strip().replace("{NAME}", NAME)
STYLE = (HERE.parent / "chat/style-prompt.txt").read_text().strip().replace("Hyperal 1.0", NAME)
GONE = ("For this reply only: the image in the earlier message is no longer visible to you; it shows as '[sent 1 image]'. "
        "Don't describe or guess anything about it beyond what you already said. Say you can't see that image anymore "
        "and ask them to send it again. Keep it short.")
OK = re.compile(r"(can'?t|cannot|can no longer|no longer) see|send (it|the (image|picture|photo|pic)) again|re-?send|share it again|upload it again", re.I)

pairs = re.findall(r"^IMAGE: .*\nUSER: (.*)\nAI: ([\s\S]*?)(?=\n---\n|\Z)", (DIR / "training-2.txt").read_text(), re.M)
random.seed(4)
pairs = random.sample(pairs, min(N, len(pairs)))
schema = {"type": "object", "properties": {"message": {"type": "string"}}, "required": ["message"]}
followups = []
for q, a in pairs:  # all of the writer's messages first, then the answers: one model loaded at a time
    try:
        followups.append(json.loads(chat(WRITER, [{"role": "user", "content": f"Someone sent a photo to a chat assistant and asked:\n{q}\n\n"
            f"It answered:\n{a}\n\nWrite their next message asking about a different detail of the same photo (a colour, an object, "
            "some text, how many of something). Write only the message. Return JSON."}], temperature=0.9, fmt=schema, num_predict=512))["message"].strip())
    except (json.JSONDecodeError, KeyError):
        followups.append(None)
lines, kept = [f"SYSTEM: {FACTS}", "---"], 0
for (q, a), fu in zip(pairs, followups):
    if not fu: continue
    history = [{"role": "user", "content": f"[sent 1 image] {q}"}, {"role": "assistant", "content": a}, {"role": "user", "content": fu}]
    reply = chat(ANSWERER, [{"role": "system", "content": f"{STYLE}\n\n{FACTS}\n\n{GONE}"}] + history, temperature=0.5)
    if not OK.search(reply) or re.search(r"(?mi)^(user|ai|system|image):", reply): continue
    lines += [f"USER: [sent 1 image] {q}", f"AI: {a}", f"USER: {fu}", f"AI: {reply}", "---"]; kept += 1
(DIR / "training-1-old-images.txt").write_text("\n".join(lines[:-1]) + "\n")
print(f"{kept} of {len(pairs)} kept -> {DIR / 'training-1-old-images.txt'}")
