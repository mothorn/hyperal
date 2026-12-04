"""Talk to this Mac's Ollama, one model at a time, or to Ollama Cloud for a `<name>:cloud` model.
CLI: python3 ollama.py <model> "<question>" [image ...]

Memory guard (1 Dec 2026: loading a 17 GB model on this 16 GB Mac froze it and the watchdog restarted it): before a
model is used, every other loaded model is unloaded, and a model bigger than MAX_GB is refused.

Cloud models go straight to https://ollama.com with the API key from the Keychain item `ollama-api-key`, never through
this Mac's Ollama: it runs with OLLAMA_ORIGINS=*, so a cloud model pulled into it could be used by any website on his
bill. Every cloud call's tokens and price go to lazy-train/runs/cloud-spend.tsv, and a run stops once it has spent
HYPERAL_CLOUD_CAP dollars (default 20)."""
import base64, json, os, subprocess, sys, time, urllib.request
from pathlib import Path

MAX_GB = float(os.environ.get("HYPERAL_MAX_GB", 11))  # the cloud VM sets it higher
URL = "http://127.0.0.1:11434"
CLOUD = os.environ.get("HYPERAL_CLOUD_URL", "https://ollama.com")
CAP = float(os.environ.get("HYPERAL_CLOUD_CAP", 20))
PRICES = {"kimi-k3.1-pro": (2.00, 10.00), "deepseek-v4.1-flash": (0.30, 1.20)}  # $ per 1M input / output tokens, ollama.com/pricing 2 Dec 2026 (cached input counted at full price)
LEDGER = Path(__file__).parent.parent / "lazy-train/runs/cloud-spend.tsv"
spent = 0.0

def get(path):
    return json.load(urllib.request.urlopen(URL + path, timeout=60))

def post(path, body, timeout=900, base=URL, headers={}):
    req = urllib.request.Request(base + path, json.dumps(body).encode(), {"Content-Type": "application/json", **headers})
    return json.load(urllib.request.urlopen(req, timeout=timeout))

def only(model):
    """Unload every other model and refuse ones too big for this Mac."""
    want = model if ":" in model else model + ":latest"
    size = next((m["size"] for m in get("/api/tags")["models"] if m["name"] == want), None)
    if size is None: raise SystemExit(f"{model} isn't installed")
    if size > MAX_GB * 1e9: raise SystemExit(f"{model} is {size / 1e9:.0f} GB: too big to run on this Mac (limit {MAX_GB} GB)")
    for m in get("/api/ps")["models"]:
        if m["name"] != want: post("/api/generate", {"model": m["name"], "keep_alive": 0})

def cloud_key():
    key = os.environ.get("OLLAMA_API_KEY") or subprocess.run(["security", "find-generic-password", "-s", "ollama-api-key", "-w"], capture_output=True, text=True).stdout.strip()
    if not key: raise SystemExit("Ollama Cloud needs an API key (ollama.com → Settings → Keys). Save it with: security add-generic-password -s ollama-api-key -a ollama -w")
    return key

def cloud_chat(body, timeout):
    global spent
    name = body["model"].removesuffix(":cloud")
    if name not in PRICES: raise SystemExit(f"no price for {name}: add it to PRICES in ollama.py from ollama.com/pricing first")
    if spent >= CAP: raise SystemExit(f"cloud spending cap reached: ${spent:.2f} of ${CAP:.2f} (HYPERAL_CLOUD_CAP)")
    r = post("/api/chat", {"stream": False, **body, "model": name}, timeout, CLOUD, {"Authorization": f"Bearer {cloud_key()}"})
    tin, tout = r.get("prompt_eval_count", 0), r.get("eval_count", 0)
    cost = (tin * PRICES[name][0] + tout * PRICES[name][1]) / 1e6
    spent += cost
    new = not LEDGER.exists()
    LEDGER.parent.mkdir(parents=True, exist_ok=True)
    with LEDGER.open("a") as f:
        if new: f.write("time\tmodel\tinput_tokens\toutput_tokens\tdollars\n")
        f.write(f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}\t{name}\t{tin}\t{tout}\t{cost:.5f}\n")
    return r["message"]

def api_chat(body, timeout=900):
    if body["model"].endswith(":cloud"): return cloud_chat(body, timeout)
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
