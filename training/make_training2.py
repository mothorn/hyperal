"""training-2.txt: image answers distilled from an open teacher running in Docker Model Runner (default Ornith 1.5 35B, which fits
Kaggle's free T4s and taught Hyperal 1.0), in lazy-train's format plus IMAGE: lines.

python3 make_training2.py <captions_val2017.json> "<display name>" <out dir> [how many images] [teacher]
Images: COCO 2017 val photos whose Flickr licence allows reuse (CC BY, CC BY-SA, no known copyright, US Gov),
saved in images/coco/ with images/coco/SOURCES.tsv (file, licence, Flickr URL). For each image the teacher sees the
photo, writes the question a person might ask, then answers it in the the studio voice; the people-written COCO captions
are given to it only as a check against mistakes. About 1 in 7 messages carries 2 or 3 photos, since the studio's site takes up
to 3 images per message. An example is:  IMAGE: images/coco/<file>.jpg (one line per photo) / USER: ... / AI: ...
"""
import json, random, re, sys, urllib.request
from pathlib import Path
from model_runner import chat

HERE = Path(__file__).parent
CAPS, NAME, OUT = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3])
N = int(sys.argv[4]) if len(sys.argv) > 4 else 600
TEACHER = sys.argv[5] if len(sys.argv) > 5 else "hf.co/ornith-ai/Ornith-1.5-35B-A3B-GGUF:Q6_K"
FACTS = (HERE / "facts.txt").read_text().strip().replace("{NAME}", NAME)
STYLE = (HERE.parent / "chat/style-prompt.txt").read_text().strip().replace("Hyperal 1.0", NAME)
OK_LICENSES = {4, 5, 7, 8}  # COCO ids: CC BY 2.0, CC BY-SA 2.0, no known copyright, US Government work
KINDS = ["a request to describe the whole picture", "a specific question about something in it",
         "a question that needs counting or comparing things in it", "a practical question (what is this, is it safe, what should I do)",
         "a question about colours, positions or what's happening", "a casual one-line message like 'what's going on here'"]

def images():
    data = json.loads(CAPS.read_text())
    lic = {l["id"]: l["name"] for l in data["licenses"]}
    caps = {}
    for a in data["annotations"]:
        caps.setdefault(a["image_id"], []).append(a["caption"].strip())
    pool = [i for i in data["images"] if i["license"] in OK_LICENSES]
    random.seed(2); random.shuffle(pool)
    folder = HERE / "images/coco"; folder.mkdir(parents=True, exist_ok=True)
    rows = []
    for im in pool[:N]:
        f = folder / im["file_name"]
        if not f.exists():
            f.write_bytes(urllib.request.urlopen(im["coco_url"], timeout=60).read())
        rows.append((f, caps[im["id"]], lic[im["license"]], im.get("flickr_url", "")))
    (folder / "SOURCES.tsv").write_text("file\tlicence\tflickr_url\n" + "".join(f"{r[0].name}\t{r[2]}\t{r[3]}\n" for r in rows))
    return rows

def main():
    rows = images()
    schema = {"type": "object", "properties": {"message": {"type": "string"}}, "required": ["message"]}
    random.seed(3)
    lines, kept, n = [f"SYSTEM: {FACTS}", "---"], 0, 0
    while n < len(rows):
        k = random.choice((2, 3)) if random.random() < 0.15 else 1  # the studio's site takes up to 3 images per message
        group, n = rows[n:n + k], n + k
        img, many = [str(r[0]) for r in group], len(group) > 1
        kind = "a question that compares or connects these photos" if many else random.choice(KINDS)
        try: q = json.loads(chat(TEACHER, [{"role": "user", "images": img, "content":
             f"Look at {'these photos' if many else 'this photo'}. Write {kind} that a person might send to an AI assistant together with "
             f"{'them' if many else 'this photo'}. Write only their message, as they'd type it. Return JSON."}], temperature=0.9, fmt=schema, num_predict=512))["message"].strip()
        except (json.JSONDecodeError, KeyError): continue
        seen = "\n".join((f"Photo {i + 1}:\n- " if many else "- ") + "\n- ".join(r[1]) for i, r in enumerate(group))
        system = (f"{STYLE}\n\n{FACTS}\n\nPeople who saw {'these photos' if many else 'this photo'} described {'them' if many else 'it'} like this "
                  "(use it only to avoid mistakes; answer from what you see, and never mention these descriptions):\n" + seen)
        a = chat(TEACHER, [{"role": "system", "content": system}, {"role": "user", "content": q, "images": img}], temperature=0.5)
        if not q or not a or "<think" in a or re.search(r"(?mi)^(user|ai|system|image):", a + "\n" + q) or re.search(r"\bdescription|caption", a, re.I):
            continue
        lines += [f"IMAGE: {r[0].relative_to(HERE)}" for r in group] + [f"USER: {q}", f"AI: {a}", "---"]; kept += 1
        if kept % 25 == 0: print(f"{n}/{len(rows)}", flush=True)
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "training-2.txt").write_text("\n".join(lines[:-1]) + "\n")
    (OUT / "training-2.teacher").write_text(TEACHER + "\n")  # which model wrote it, so a run can tell when to redo it
    print(f"{kept} image examples from {len(rows)} images -> {OUT / 'training-2.txt'}")

if __name__ == "__main__":
    main()
