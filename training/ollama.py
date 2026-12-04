"""Talk to this Mac's Ollama, one model at a time.
CLI: python3 ollama.py <model> "<question>" [image ...]

Memory guard (1 Dec 2026: loading a 17 GB model on this 16 GB Mac froze it and the watchdog restarted it): before a
model is used, every other loaded model is unloaded, and a model bigger than MAX_GB is refused."""
import base64, json, os, sys, urllib.request

MAX_GB = float(os.environ.get("HYPERAL_MAX_GB", 11))  # the cloud VM sets it higher
URL = "http://127.0.0.1:11434"

def get(path):
    return json.load(urllib.request.urlopen(URL + path, timeout=60))

def post(path, body, timeout=900):
    req = urllib.request.Request(URL + path, json.dumps(body).encode(), {"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=timeout))

def only(model):
    """Unload every other model and refuse ones too big for this Mac."""
    want = model if ":" in model else model + ":latest"
    size = next((m["size"] for m in get("/api/tags")["models"] if m["name"] == want), None)
    if size is None: raise SystemExit(f"{model} isn't installed")
    if size > MAX_GB * 1e9: raise SystemExit(f"{model} is {size / 1e9:.0f} GB: too big to run on this Mac (limit {MAX_GB} GB)")
    for m in get("/api/ps")["models"]:
        if m["name"] != want: post("/api/generate", {"model": m["name"], "keep_alive": 0})

def api_chat(body, timeout=900):
    only(body["model"])
    return post("/api/chat", {"stream": False, **body}, timeout)["message"]

def chat(model, messages, think=False, temperature=0.5, fmt=None, timeout=900, **options):
    """messages: [{"role", "content", "images": [paths]}]; returns the answer text (thinking dropped)."""
    msgs = [{**m, "images": [base64.b64encode(open(p, "rb").read()).decode() for p in m.get("images", [])]} for m in messages]
    body = {"model": model, "messages": msgs, "think": think, "options": {"temperature": temperature, **options}}
    if fmt: body["format"] = fmt
    return api_chat(body, timeout)["content"].strip()

if __name__ == "__main__":
    print(chat(sys.argv[1], [{"role": "user", "content": sys.argv[2], "images": sys.argv[3:]}], temperature=0))
