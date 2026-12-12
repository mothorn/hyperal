"""Talk to Docker Model Runner, one model at a time: this Mac's, or the Mac Studio's when MODEL_RUNNER_HOST points there.
CLI: python3 model_runner.py <model> "<question>" [image ...]   (<model>: verse, coda, or any installed name)

Memory guard (1 Dec 2026: loading a 17 GB model on the 16 GB Mac mini froze it and the watchdog restarted it): before a
model is used, every other loaded model is unloaded, and a model that loads on this Mac is refused if it is bigger than
11/16 of this Mac's memory: 11 GB on the mini, 352 GB on the 512 GB Mac Studio (ASTEROW_MAX_GB sets another limit). A
model that loads on another machine (MODEL_RUNNER_HOST is the Studio, or a local port an ssh tunnel holds) is left to that
machine. Each model also gets a context size before its first request: with none, Model Runner loads a GGUF at its full
trained context (262,144 for Qwen3.5 9B), which ran the mini's GPU out of memory (10 Dec 2026)."""
import base64, functools, json, mimetypes, os, re, socket, subprocess, sys, urllib.error, urllib.parse, urllib.request
from pathlib import Path

REGISTRY = json.loads((Path(__file__).resolve().parent.parent / "models/asterow.json").read_text())
CONTEXT = int(os.environ.get("ASTEROW_CONTEXT") or os.environ.get("HYPERAL_CONTEXT") or REGISTRY["contextSize"])
KEEP_ALIVE = "30m"
URL = os.environ.get(REGISTRY["endpointSetting"], REGISTRY["endpoint"]).rstrip("/")
URL = URL if URL.startswith("http") else "http://" + URL
STORE = Path.home() / ".docker/models"
FIX = "open Docker Desktop, then run: docker desktop enable model-runner --tcp=12434"

def resolve(name):
    """verse, coda (or the older field, trace, spark, titan) -> the Model Runner ID in models/asterow.json. Any other name is used
    exactly as given, so installed hyperal- models keep working. Nothing is ever swapped for a different model."""
    for alias, m in REGISTRY["models"].items():
        if name.strip().lower() in (alias, *m["aliases"]): return m["runtimeId"]
    return name

def request(path, body=None, timeout=60, missing=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(URL + path, data, {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
    except urllib.error.HTTPError as e:
        if e.code == 404 and missing: raise SystemExit(missing)
        text = e.read().decode(errors="replace")
        try: text = json.loads(text)["error"]["message"]
        except (ValueError, KeyError, TypeError): pass
        raise SystemExit(f"Model Runner said {e.code} to {path}: {text.strip()}")
    except urllib.error.URLError as e:
        raise SystemExit(f"Can't reach Docker Model Runner at {URL} ({e.reason}): {FIX}")
    return json.loads(raw) if raw.strip() else None

def gib(size):
    """'5.28GiB' -> bytes (binary units with an i, decimal without)."""
    m = re.fullmatch(r"\s*([\d.]+)\s*([KMGT]?)(i?)B\s*", str(size))
    if not m: raise SystemExit(f"Model Runner gave a size this can't read: {size!r}")
    return float(m[1]) * (1024 if m[3] else 1000) ** " KMGT".index(m[2] or " ")

@functools.cache
def entry(name):
    """The stored model's /models entry (with its GGUF metadata), or exit if it isn't there."""
    name = resolve(name)
    mid = request("/models/" + urllib.parse.quote(name, safe="/:"), missing=f"{name} isn't in Docker Model Runner at {URL} "
                  "(docker model ls lists what is; models/SERVING.md sets up Asterow Verse and Coda)")["id"]
    return next(m for m in request("/models") if m["id"] == mid)

def manifest(name):
    f = STORE / "manifests/sha256" / entry(name)["id"].removeprefix("sha256:")
    return json.loads(f.read_text()) if f.exists() else None

def layers(name, kind):
    return [l for l in (manifest(name) or {"layers": []})["layers"] if kind in l["mediaType"]]

def size(name):
    """Bytes it takes in memory: every file in its manifest (model plus image part), or the API's model size."""
    m = manifest(name)
    return sum(l["size"] for l in m["layers"]) if m else gib(entry(name)["config"]["size"])

def own_context(name):
    c = entry(name)["config"]
    g = c.get("gguf") or {}
    return int(g.get(f"{g.get('general.architecture')}.context_length") or c.get("context_size") or CONTEXT)

def max_gb():
    """The biggest model this Mac may load: ASTEROW_MAX_GB, or 11/16 of its memory (the mini's 11 GB, scaled)."""
    set_gb = os.environ.get("ASTEROW_MAX_GB") or os.environ.get("HYPERAL_MAX_GB")
    return float(set_gb) if set_gb else round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2**30 * 11 / 16, 1)

def loads_here():
    """False only when the model provably loads on another machine: the endpoint's host is none of this Mac's addresses,
    or the local port is held by ssh (a tunnel to the Studio). Anything unclear counts as this Mac, so the guard stays on."""
    u = urllib.parse.urlsplit(URL)
    try: addrs = socket.getaddrinfo(u.hostname, None, proto=socket.IPPROTO_TCP)
    except OSError: return True
    def mine(family, addr):  # only this machine's own addresses can be bound
        try:
            with socket.socket(family) as s: s.bind((addr[0], 0, *addr[2:]))
            return True
        except OSError: return False
    if not any(mine(f, a) for f, _, _, _, a in addrs): return False
    try: out = subprocess.run(["lsof", "-nP", f"-iTCP:{u.port or 80}", "-sTCP:LISTEN", "-Fc"], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.TimeoutExpired): return True
    return {l[1:] for l in out.splitlines() if l.startswith("c")} != {"ssh"}

def only(name):
    """Unload every other model, refuse one too big for this Mac when it loads here, and give this one a context size."""
    me = entry(name)["id"]
    limit = max_gb()
    if size(name) > limit * 1e9 and loads_here():
        raise SystemExit(f"{name} is {size(name) / 1e9:.0f} GB: too big to run on this Mac (limit {limit:g} GB). "
                         f"To use the Mac Studio's copy, point {REGISTRY['endpointSetting']} at it through ssh (models/SERVING.md, \"Reaching the Studio from another Mac\"), "
                         "or set ASTEROW_MAX_GB if another kind of tunnel reaches it.")
    for r in request("/engines/ps") or []:
        try: other = entry(r["model_name"])["id"] != me
        except SystemExit: other = True
        if other: request("/engines/unload", {"models": [r["model_name"]]})
    want = min(CONTEXT, own_context(name))
    stored = next((c["Config"] for c in request("/engines/_configure") or [] if c.get("ModelID") == me), {})
    if stored.get("context-size") != want:  # posting reloads a loaded model even with the same values, so only on a change
        request("/engines/_configure", {"model": name, "context-size": want, "keep_alive": KEEP_ALIVE})

def part(path):
    mime = mimetypes.guess_type(str(path))[0] or "image/jpeg"
    return {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{base64.b64encode(Path(path).read_bytes()).decode()}"}}

def openai_body(body):
    """The training scripts' request (think, options, format, image paths) -> an OpenAI chat body for Model Runner (llama.cpp)."""
    msgs = []
    for m in body["messages"]:
        imgs = m.get("images") or []
        msg = {k: v for k, v in m.items() if k != "images"}
        if imgs: msg["content"] = [part(p) for p in imgs] + [{"type": "text", "text": m.get("content", "")}]
        msgs.append(msg)
    out = {"model": body["model"], "messages": msgs, "stream": False}
    opts = dict(body.get("options") or {})
    if "num_predict" in opts: opts["max_tokens"] = opts.pop("num_predict")
    out |= opts
    if body.get("think") is not None: out["chat_template_kwargs"] = {"enable_thinking": bool(body["think"])}
    if fmt := body.get("format"):
        out["response_format"] = {"type": "json_object"} if fmt == "json" else {"type": "json_schema", "json_schema": {"name": "reply", "schema": fmt}}
    if body.get("tools"): out["tools"] = body["tools"]
    return out

def arguments(a):
    try: return json.loads(a) if isinstance(a, str) else a
    except json.JSONDecodeError: return a  # left as the model's text: callers check for a dict

def api_chat(body, timeout=900):
    """body: model, messages with image paths, think, options, format, tools, as the training scripts write them; returns
    the message as they read it: content, thinking (when there is any) and tool_calls with arguments as dicts."""
    body = {**body, "model": resolve(body["model"])}
    only(body["model"])
    r = request("/engines/v1/chat/completions", openai_body(body), timeout)
    m = r["choices"][0]["message"]
    out = {"role": "assistant", "content": m.get("content") or ""}
    if m.get("reasoning_content"): out["thinking"] = m["reasoning_content"]
    if m.get("tool_calls"):
        out["tool_calls"] = [{"id": c.get("id"), "function": {"name": c["function"]["name"], "arguments": arguments(c["function"].get("arguments") or "{}")}}
                             for c in m["tool_calls"]]
    return out

def chat(model, messages, think=False, temperature=0.5, fmt=None, timeout=900, **options):
    """messages: [{"role", "content", "images": [paths]}]; returns the answer text (thinking dropped)."""
    body = {"model": model, "messages": messages, "think": think, "options": {"temperature": temperature, **options}}
    if fmt: body["format"] = fmt
    return api_chat(body, timeout)["content"].strip()

def capabilities(name):
    """What test.py checks: completion (it loads in completion mode), vision (an mmproj layer), tools (its chat
    template, or the one packaged with it, mentions tools)."""
    api_chat({"model": name, "messages": [{"role": "user", "content": "hi"}], "think": False, "options": {"num_predict": 1, "temperature": 0}})
    me = entry(name)["id"]
    modes = {r.get("mode") for r in request("/engines/ps") or [] if entry(r["model_name"])["id"] == me}
    templates = [(STORE / "blobs/sha256" / l["digest"].removeprefix("sha256:")).read_text(errors="replace") for l in layers(name, "chat.template")]
    template = templates[0] if templates else (entry(name)["config"].get("gguf") or {}).get("tokenizer.chat_template", "")
    caps = {"completion": "completion" in modes, "vision": bool(layers(name, "mmproj")), "tools": "tools" in template}
    detail = f"mode {'/'.join(sorted(m or '?' for m in modes)) or 'not loaded'}, mmproj layer {caps['vision']}, " \
             f"{'packaged' if templates else 'GGUF'} chat template mentions tools {caps['tools']}"
    return caps, detail

if __name__ == "__main__":
    print(chat(sys.argv[1], [{"role": "user", "content": sys.argv[2], "images": sys.argv[3:]}], temperature=0))
