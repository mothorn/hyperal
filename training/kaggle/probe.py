"""Seconds one photo takes a teacher, the way make_training2.py uses it (a question, then an answer in the the studio voice),
after the model has loaded. run.sh keeps the biggest teacher whose 500 photos fit the Kaggle run.
python3 probe.py <ollama model>"""
import json, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from ollama import chat

T = Path(__file__).resolve().parent.parent
img = [str(sorted((T / "images/coco").glob("*.jpg"))[0])]
system = (T.parent / "chat/style-prompt.txt").read_text() + "\n\n" + (T / "facts.txt").read_text()
schema = {"type": "object", "properties": {"message": {"type": "string"}}, "required": ["message"]}

def one():
    q = json.loads(chat(sys.argv[1], [{"role": "user", "images": img, "content": "Look at this photo. Write a question a person might send "
                    "to an AI assistant together with it. Return JSON."}], temperature=0.9, fmt=schema, num_predict=512))["message"]
    a = chat(sys.argv[1], [{"role": "system", "content": system}, {"role": "user", "content": q, "images": img}], temperature=0.5)
    assert q.strip() and a.strip(), "empty reply"

one()  # loads the model
t0 = time.time(); one()
print(f"{time.time() - t0:.0f}")
