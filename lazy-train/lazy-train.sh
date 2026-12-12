#!/bin/zsh
# Lazy train: teach any Hugging Face model your own examples, free, on this Mac. You get a Docker Model Runner model.
#   Check a file:  zsh lazy-train.sh <examples.txt>
#   Train:         zsh lazy-train.sh <examples.txt> <hugging-face-model> <new-name> [steps]
#   Example:       zsh lazy-train.sh examples/hyperal.txt Qwen/Qwen3-VL-2B-Instruct my-hyperal
#   New converter: zsh lazy-train.sh --update-converter   (llama.cpp's newest; sets up the tools first if they're missing)
# Instructions: README.md. Works from any folder: it keeps its tools next to itself.
set -euo pipefail

HERE="${0:A:h}"
PY="$HERE/.venv/bin/python"
TOOLS="$HERE/.tools/llama.cpp"
(( $# == 1 || $# == 3 || $# == 4 )) || { sed -n '2,7p' "${0:A}" | cut -c3-; exit 1; }
UPDATE=$([[ $# == 1 && $1 == --update-converter ]] && echo 1 || echo 0)
TXT="${1:A}" MODEL="${2:-}" NAME="${3:-}" STEPS="${4:-}"
(( UPDATE )) || [[ -f $TXT ]] || { echo "Can't find the examples file: $1"; exit 1; }
[[ $(uname -m) == arm64 ]] || { echo "This needs a Mac with Apple Silicon (M1 or newer)."; exit 1; }
UV=$(command -v uv || echo "$HERE/.tools/uv")
if [[ ! -x $UV ]]; then
  echo "== Getting uv (it installs Python and the training tools)"
  mkdir -p "$HERE/.tools"
  curl -fsSL https://github.com/astral-sh/uv/releases/latest/download/uv-aarch64-apple-darwin.tar.gz \
    | tar -xz -C "$HERE/.tools" --strip-components=1 uv-aarch64-apple-darwin/uv
fi

tools() {  # $1 = 1: replace llama.cpp's converter with the newest even if there is one
  local fresh=0 new="$HERE/.tools/llama.cpp.new"
  if (( $1 )) || [[ ! -f $TOOLS/convert_hf_to_gguf.py ]]; then
    echo "== Getting llama.cpp's newest converter"
    rm -rf "${new:?}" "$new.tar.gz"
    mkdir -p "$new"
    { curl -fsSL https://codeload.github.com/ggml-org/llama.cpp/tar.gz/refs/heads/master -o "$new.tar.gz" \
      && tar -xzf "$new.tar.gz" -C "$new" --strip-components=1 \
        llama.cpp-master/convert_hf_to_gguf.py llama.cpp-master/gguf-py llama.cpp-master/conversion; } \
      || { rm -rf "${new:?}" "$new.tar.gz"; echo "Couldn't download llama.cpp's converter. Check the internet connection and try again."; exit 1; }
    "$UV" run -q --no-project --python 3.13 python -c 'import sys, tarfile; print(tarfile.open(sys.argv[1]).pax_headers.get("comment", "unknown"))' \
      "$new.tar.gz" > "$new/COMMIT"
    rm -f "$new.tar.gz"
    rm -rf "${TOOLS:?}"
    mv "$new" "$TOOLS"
    echo "   llama.cpp commit $(<"$TOOLS/COMMIT")"
    fresh=1
  fi
  if ! "$PY" -c 'import mlx_lm, torch, gguf, sentencepiece' 2>/dev/null; then
    echo "== One-time setup: training tools (about 1 GB, a few minutes)"
    "$UV" venv -q --clear --python 3.13 "$HERE/.venv"
    "$UV" pip install -q --python "$PY" mlx-lm torch sentencepiece protobuf "$TOOLS/gguf-py"
  elif (( fresh )); then  # keeps every other package, so hand-added ones survive
    "$UV" pip install -q --python "$PY" --reinstall-package gguf "$TOOLS/gguf-py"
  fi
  # The converter loads some tokenizers with trust_remote_code=True, which runs a model repository's own .py files. This
  # wrapper turns that off and keeps Hugging Face offline, so a tokenizer that needs repository code fails instead.
  cat > "$HERE/.tools/convert.py" <<'CONVERT'
import json, os, runpy, sys
from pathlib import Path
os.environ["HF_HUB_OFFLINE"] = "1"
tools = Path(__file__).resolve().parent / "llama.cpp"
sys.path[:0] = [str(tools), str(tools / "gguf-py")]
import transformers
for name in ("AutoConfig", "AutoTokenizer", "AutoProcessor", "AutoImageProcessor", "AutoFeatureExtractor", "AutoVideoProcessor"):
    try: auto = getattr(transformers, name); load = auto.from_pretrained.__func__
    except Exception:
        if name in ("AutoConfig", "AutoTokenizer"): sys.exit(f"Couldn't turn off repository code in transformers.{name}, so nothing was converted.")
        continue
    auto.from_pretrained = classmethod(lambda cls, *a, _load=load, **k: _load(cls, *a, **{**k, "trust_remote_code": False}))
from conversion import ModelBase
original = ModelBase.load_hparams
def load_hparams(dir_model, *args, **kwargs):  # newer transformers drop some older config keys (Pythia's rotary_pct): fill them back in
    config = original(dir_model, *args, **kwargs)
    raw = Path(dir_model) / "config.json"
    if isinstance(config, dict) and raw.exists():
        for key, value in json.loads(raw.read_text()).items(): config.setdefault(key, value)
    return config
ModelBase.load_hparams = staticmethod(load_hparams)
sys.argv = [str(tools / "convert_hf_to_gguf.py")] + sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
CONVERT
}

if (( UPDATE )); then
  tools 1
  echo "The newest converter is in $TOOLS. Run it with: $PY $HERE/.tools/convert.py <model folder> --outtype bf16 --outfile <file.gguf>"
  exit 0
fi

parse() {  # writes $1/train.jsonl and $1/valid.jsonl; prints "<train count> <held-back count>"
  "$UV" run -q --no-project --python 3.13 python - "$TXT" "$1" <<'PARSE'
import json, random, sys
src, out = sys.argv[1], sys.argv[2]
def fail(msg): print(msg, file=sys.stderr); sys.exit(1)
tags = {"SYSTEM:": "system", "USER:": "user", "AI:": "assistant"}
tag_of = lambda line: next((t for t in tags if line[:len(t)].upper() == t), None)
lines = open(src, encoding="utf-8-sig").read().splitlines() + ["---"]
def splits(i):
    nxt = next((l for l in lines[i + 1:] if l.strip()), None)
    return nxt is None or tag_of(nxt) is not None
blocks, cur, start = [], [], 1
for n, line in enumerate(lines, 1):
    if line.strip() == "---" and splits(n - 1):
        if cur: blocks.append((start, cur))
        cur, start = [], n + 1
        continue
    tag = tag_of(line)
    if tag: cur.append([tags[tag], line[len(tag):]])
    elif cur: cur[-1][1] += "\n" + line
    elif line.strip(): fail(f"Line {n}: text before any USER:, AI: or SYSTEM: line.")
system = None
if blocks and blocks[0][1][0][0] == "system":
    if len(blocks[0][1]) != 1: fail(f"Line {blocks[0][0]}: SYSTEM: goes alone at the top, followed by a --- line.")
    system = blocks.pop(0)[1][0][1].strip()
    if '"""' in system: fail('The SYSTEM text can\'t contain """.')
examples = []
for start, msgs in blocks:
    roles = [r for r, _ in msgs]
    if roles[0] != "user" or roles[-1] != "assistant" or "system" in roles or any(a == b for a, b in zip(roles, roles[1:])):
        fail(f"Example starting at line {start}: it needs USER: then AI:, taking turns, and must end with AI:.")
    if any(not t.strip() for _, t in msgs): fail(f"Example starting at line {start}: one of its messages is empty.")
    examples.append(([{"role": "system", "content": system}] if system else []) + [{"role": r, "content": t.strip()} for r, t in msgs])
if len(examples) < 2: fail("The file needs at least 2 examples (100+ works much better).")
random.Random(0).shuffle(examples)
held = len(examples) // 10 if len(examples) >= 40 else 0
train, valid = examples[held:], examples[:held] or examples[:4]
for name, rows in (("train", train), ("valid", valid)):
    with open(f"{out}/{name}.jsonl", "w") as f: f.writelines(json.dumps({"messages": m}) + "\n" for m in rows)
if system: open(f"{out}/system.txt", "w").write(system)
print(f"Examples: {len(examples)} ({len(train)} to train on, {held} held back to check progress). "
      f"SYSTEM prompt: {'yes' if system else 'none'}.", file=sys.stderr)
if len(examples) < 50: print("Tip: 100+ examples work much better.", file=sys.stderr)
print(len(train), len(valid))
PARSE
}

if (( $# == 1 )); then
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  parse "$tmp" > /dev/null
  echo "The file looks good."
  exit 0
fi

[[ $NAME =~ '^[a-z0-9][a-z0-9._-]*$' ]] || { echo "new-name can only use lowercase letters, numbers, dots, dashes and underscores (like my-model)."; exit 1; }
[[ -z $STEPS || $STEPS =~ '^[1-9][0-9]*$' ]] || { echo "steps has to be a number."; exit 1; }
DOCKER=$(command -v docker || echo "$HOME/.docker/bin/docker")
[[ -x $DOCKER ]] || { echo "Install Docker Desktop first: https://www.docker.com/products/docker-desktop/"; exit 1; }
HOST="${MODEL_RUNNER_HOST:-http://127.0.0.1:12434}"; [[ $HOST == http* ]] || HOST="http://$HOST"
{ [[ $("$DOCKER" model status 2>&1) == *"is running"* ]] && curl -s -m 5 -o /dev/null "$HOST/models"; } \
  || { echo "Docker Model Runner isn't running. Open Docker Desktop, then run: docker desktop enable model-runner --tcp=12434"; exit 1; }

tools 0

RUN="$HERE/runs/$NAME"
rm -rf "${RUN:?}"
mkdir -p "$RUN/data"
read N_TRAIN N_VALID < <(parse "$RUN/data")

echo "== Checking $MODEL"
"$PY" - "$MODEL" "$RUN" "$TOOLS" "$N_TRAIN" "$N_VALID" "$STEPS" <<'PREPARE'
import fnmatch, json, math, os, re, shlex, shutil, sys
from pathlib import Path
model, run, tools, n_train, n_valid, steps = sys.argv[1], Path(sys.argv[2]), sys.argv[3], int(sys.argv[4]), int(sys.argv[5]), sys.argv[6]
here, GB = run.parent.parent, 1e9
def fail(msg): print(msg, file=sys.stderr); sys.exit(1)
def say(msg): print(msg, file=sys.stderr)
ALLOW = ["*.json", "model*.safetensors", "tokenizer.model", "*.tiktoken", "tiktoken.model", "*.txt", "*.jsonl", "*.jinja"]  # no *.py: a repository's own code never runs
LOGIN = ("open https://huggingface.co/{} in a browser, accept its license, then run: "
         + shlex.quote(sys.executable) + " -m huggingface_hub.cli.hf auth login")

local = Path(model).expanduser()
if local.is_dir():
    repo, path = None, local.resolve()
    sizes = {f.name: f.stat().st_size for f in path.glob("model*.safetensors")}
else:
    repo = "/".join(model.split("huggingface.co/")[-1].strip("/").split("/")[:2])
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo):
        fail(f"'{model}' isn't a Hugging Face model name. Use owner/model, like google/gemma-4-E2B-it "
             "(copy it from the top of the model's page). Names like gemma4:e2b don't work here.")
    from huggingface_hub import HfApi, snapshot_download
    from huggingface_hub.errors import GatedRepoError, RepositoryNotFoundError
    from huggingface_hub.utils import disable_progress_bars, enable_progress_bars, logging as hf_logging
    hf_logging.set_verbosity_error()
    disable_progress_bars()
    try:
        info = HfApi().model_info(repo, files_metadata=True)
    except RepositoryNotFoundError:
        fail(f"Hugging Face has no public model called {repo}. Check the name on huggingface.co.")
    except Exception as e:
        fail(f"Couldn't reach Hugging Face: {e}")
    sizes = {s.rfilename: s.size or 0 for s in info.siblings if fnmatch.fnmatch(s.rfilename, "model*.safetensors")}
    if not sizes:
        fail(f"{model} has no .safetensors weights to train (it may be GGUF-only or use old .bin files). "
             "Use the original model, usually from the company that made it.")
    try:
        path = Path(snapshot_download(repo, allow_patterns=[p for p in ALLOW if "safetensors" not in p]))
    except GatedRepoError:
        fail(f"{repo} is gated: {LOGIN.format(repo)}")
if not sizes:
    fail(f"{model} has no .safetensors weights to train (it may be GGUF-only or use old .bin files). "
         "Use the original model, usually from the company that made it.")
if not (path / "config.json").exists(): fail(f"{model} has no config.json, so it isn't a normal Hugging Face model.")
cfg = json.loads((path / "config.json").read_text())
text_cfg = cfg.get("text_config") or {}
model_type = cfg.get("model_type", "?")
n_layers = next((c[k] for c in (cfg, text_cfg) for k in ("num_hidden_layers", "n_layer", "num_layers") if isinstance(c.get(k), int)), None)
quant = cfg.get("quantization") or cfg.get("quantization_config") or text_cfg.get("quantization_config")
if quant:
    base = getattr(getattr(info, "card_data", None), "base_model", None) if repo else None
    base = base[0] if isinstance(base, list) and base else base
    fail(f"{model} is an already-compressed copy, which can't be turned back into a full model. Use the original"
         + (f": {base}" if isinstance(base, str) else ", usually from the company that made it."))

from mlx_lm.utils import _get_classes, load_config
try:
    _get_classes(load_config(path))
except Exception as e:
    fail(f"MLX can't train '{model_type}' models yet ({e}). Get the newest tools with: rm -rf {here}/.venv "
         "then run this again. If that doesn't help, pick another model.")
import subprocess
check = subprocess.run([sys.executable, "-c", "import json, sys; sys.path.insert(0, sys.argv[1]); "
    "from conversion import MMPROJ_MODEL_MAP, TEXT_MODEL_MAP, ModelBase, ModelType, get_model_architecture; "
    "a = get_model_architecture(ModelBase.load_hparams(__import__('pathlib').Path(sys.argv[2]), False), ModelType.TEXT); "
    "print(a, a in MMPROJ_MODEL_MAP); sys.exit(0 if a in TEXT_MODEL_MAP else 3)", tools, str(path)], capture_output=True, text=True)
last = (check.stdout.strip().splitlines() or [""])[-1].split()
arch = last[0] if last else cfg.get("architectures", ["?"])[0]
vision = len(last) > 1 and last[1] == "True" and bool(cfg.get("vision_config"))  # its image part gets converted separately
if check.returncode == 3:
    fail(f"llama.cpp can't convert {arch} models yet. Get its newest converter with: zsh {here}/lazy-train.sh --update-converter "
         "then run this again. If that doesn't help, pick another model.")
if check.returncode != 0:
    fail(f"llama.cpp couldn't read {model}'s config: {(check.stderr.strip().splitlines() or ['unknown error'])[-1]}")

from transformers import AutoTokenizer
try:
    tok = AutoTokenizer.from_pretrained(path, trust_remote_code=False)
except Exception as e:
    fail(f"Couldn't load {model}'s tokenizer without running the repository's own code, which this never does: {e}")
data = {n: [json.loads(l)["messages"] for l in open(run / f"data/{n}.jsonl")] for n in ("train", "valid")}
def write(rows):
    for n, items in rows.items():
        with open(run / f"data/{n}.jsonl", "w") as f: f.writelines(json.dumps(r) + "\n" for r in items)
def fold(msgs):  # for chat templates with no system role: put the system text at the start of the first message
    if msgs[0]["role"] != "system": return msgs
    return [{"role": "user", "content": msgs[0]["content"] + "\n\n" + msgs[1]["content"]}] + msgs[2:]
chat = bool(getattr(tok, "chat_template", None))
original, folded = data, False
if chat:
    try:
        tok.apply_chat_template(data["train"][0], tokenize=False)
        write({n: [{"messages": m} for m in rows] for n, rows in data.items()})
    except Exception:
        data = {n: [fold(m) for m in rows] for n, rows in data.items()}
        try:
            tok.apply_chat_template(data["train"][0], tokenize=False)
        except Exception as e:
            fail(f"{model}'s chat template won't take these examples: {e}")
        write({n: [{"messages": m} for m in rows] for n, rows in data.items()})
        folded = True
        say("This model's chat template has no SYSTEM role, so the SYSTEM text goes at the start of each first message.")
else:
    def text(msgs):
        out = [m["content"] + "\n\n" for m in msgs if m["role"] == "system"]
        for m in msgs:
            if m["role"] == "user": out.append(f"User: {m['content']}\nAssistant: ")
            elif m["role"] == "assistant": out.append(m["content"] + "\n")
        return "".join(out)
    write({n: [{"text": text(m)} for m in rows] for n, rows in data.items()})
    say("This model has no chat template (it's a base model), so it learns a simple User:/Assistant: format.")

# Docker Model Runner has no default system prompt, so the SYSTEM text goes into the chat template: added when a chat has
# none, or put at the start of the first message for templates with no system role, as in training. Base models get their
# User:/Assistant: format as a template. llama.cpp renders these with its own Jinja subset, so the additions stay simple.
system = (run / "data/system.txt").read_text() if (run / "data/system.txt").exists() else None
lit = lambda s: json.dumps(s, ensure_ascii=False)
add_system = "" if system is None else ("{%- if not messages or messages[0].role != 'system' -%}{%- set messages = [{'role': 'system', 'content': "
                                        + lit(system) + "}] + messages -%}{%- endif %}")
template = None
if not chat:
    template = add_system + ("{%- for m in messages -%}{%- if m.role == 'system' -%}{{ m.content + '\\n\\n' }}{%- endif -%}{%- endfor -%}"
        "{%- for m in messages -%}{%- if m.role == 'user' -%}{{ 'User: ' + m.content + '\\nAssistant: ' }}"
        "{%- elif m.role == 'assistant' -%}{{ m.content + '\\n' }}{%- endif -%}{%- endfor -%}")
elif system is not None:
    own = tok.chat_template if isinstance(tok.chat_template, str) else tok.chat_template.get("default")
    if not own: fail(f"{model} has several chat templates and none is the default, so this can't add the SYSTEM text to it.")
    template = (("{%- if messages and messages[0].role == 'system' -%}{%- set lazy_first = messages[0].content -%}{%- set messages = messages[1:] -%}"
                 "{%- else -%}{%- set lazy_first = " + lit(system) + " -%}{%- endif -%}{%- if messages and messages[0].content is string -%}"
                 "{%- set messages = [{'role': messages[0].role, 'content': lazy_first + '\\n\\n' + messages[0].content}] + messages[1:] -%}{%- endif %}")
                if folded else add_system) + own
if template:
    def render(msgs, tpl, prompt=False):
        return tok.apply_chat_template(msgs, chat_template=tpl, tokenize=False, add_generation_prompt=prompt)
    def trained(msgs, prompt=False):  # exactly what training saw
        if not chat: return text(msgs)
        return render(fold(msgs) if folded else msgs, own, prompt)
    plain = lambda msgs: msgs[1:] if msgs[0]["role"] == "system" else msgs
    for msgs in (original["train"] + original["valid"])[:8]:
        asked = msgs[:max(i for i, m in enumerate(msgs) if m["role"] == "user") + 1]
        for got, want in ((render(plain(msgs), template), trained(msgs)), (render(msgs, template), trained(msgs)),
                          (render(plain(asked), template, True), trained(asked, True))):
            if got != want:
                at = next((i for i, (a, b) in enumerate(zip(got, want)) if a != b), min(len(got), len(want)))
                fail(f"The chat template made for Docker Model Runner doesn't match how {model} trains, from character {at}:\n"
                     f"  made:    {got[max(0, at - 40):at + 80]!r}\n  trained: {want[max(0, at - 40):at + 80]!r}")
    (run / "chat_template.jinja").write_text(template)

size = sum(sizes.values())
dtype = str(cfg.get("torch_dtype") or cfg.get("dtype") or text_cfg.get("torch_dtype") or text_cfg.get("dtype") or "")
full = size / 2 if "32" in dtype else size
import mlx.core as mx
budget = mx.device_info()["max_recommended_working_set_size"]
if full > budget:
    fail(f"{model} needs about {full / GB:.0f} GB of memory to train and run, but this Mac's GPU can use {budget / GB:.0f} GB. "
         f"Pick a smaller model (up to about {budget / GB / 2:.0f}B parameters).")
small = full <= 0.35 * budget
bf16 = "bfloat16" in dtype  # other formats can hit NaN in bfloat16 (Pythia does), so they train in float32 where it fits
safe = "bfloat16" if bf16 or (small and 2 * full > 0.6 * budget) else "float32"
copy = "" if small and bf16 else f"--dtype {safe}" if small else f"-q --q-bits 4 --dtype {safe}"
missing = sum(v for k, v in sizes.items() if not (path / k).exists())
need = missing + full + 2 * (full if small else full / 2) + (0 if not copy else full * (2 if safe == "float32" else 1) if small else full / 4)
free = shutil.disk_usage(here).free
if need > free: fail(f"Not enough disk space: this needs about {need / GB:.0f} GB free, and there's {free / GB:.0f} GB.")

say(f"{model}: {model_type}, {full / GB:.1f} GB at full size, {'chat' if chat else 'base'} model. This Mac's GPU can use {budget / GB:.0f} GB, so "
    + ("it trains at full precision." if not copy else f"it trains on a {safe} copy (its own number format isn't stable for training)."
       if small else "it trains on a 4-bit copy, then saves an 8-bit model for Docker Model Runner.")
    + (" It can see images, and the Docker Model Runner model keeps that." if vision else ""))
if repo:
    if missing: say(f"Downloading {missing / GB:.1f} GB (once; it stays in ~/.cache/huggingface)...")
    enable_progress_bars()
    try:
        path = Path(snapshot_download(repo, allow_patterns=ALLOW))
    except GatedRepoError:
        fail(f"{repo} is gated: {LOGIN.format(repo)}")

own_context = next((c[k] for c in (cfg, text_cfg) for k in ("max_position_embeddings", "n_positions", "max_sequence_length", "seq_length", "n_ctx")
                    if isinstance(c.get(k), int)), None)
asked_context = os.environ.get("LAZY_TRAIN_CONTEXT", "16384")
if not asked_context.isdigit() or int(asked_context) < 1: fail(f"LAZY_TRAIN_CONTEXT has to be a number of tokens, like 16384 (it's {asked_context!r}).")
# without one, Model Runner loads a model at its full trained context, which can run a Mac's GPU out of memory
context = min(int(asked_context), own_context) if own_context else int(asked_context)
batch = 1  # one example per GPU step (gradients add up over 4): bigger steps can run so long that macOS kills them to keep the screen responsive
steps = int(steps) if steps else max(20, math.ceil(2 * n_train / batch))  # 2 passes: a 3rd made held-back loss rise (Qwen3-VL, 24 Nov)
plan = {
    "MODEL_PATH": path, "TRAIN_FROM": run / "train-model" if copy else path, "COPY": copy,
    "BATCH": batch, "ACCUM": 4, "CKPT": "" if small else "--grad-checkpoint",
    "MASK": "--mask-prompt" if chat else "", "LAYERS": min(16, n_layers) if n_layers else -1, "OUTTYPE": "bf16" if small else "q8_0",
    "STEPS": steps, "EVAL_EVERY": max(25, steps // 6), "VAL_BATCHES": min(8, math.ceil(n_valid / batch)), "VISION": "1" if vision else "",
    "CONTEXT": context, "TEMPLATE": run / "chat_template.jinja" if template else "", "BASE": "" if chat else "1",
}
(run / "plan.env").write_text("".join(f"{k}={shlex.quote(str(v))}\n" for k, v in plan.items()))
PREPARE
source "$RUN/plan.env"

if "$DOCKER" model inspect "$NAME" >/dev/null 2>&1; then echo "Note: this replaces your Docker Model Runner model \"$NAME\" (Ctrl-C now to stop)."; fi
"$DOCKER" model unload --all >/dev/null 2>&1 || true  # training needs the memory that loaded models hold

if [[ -n $COPY ]]; then
  echo "== Making a copy to train on"
  "$PY" -m mlx_lm convert --hf-path "$MODEL_PATH" --mlx-path "$TRAIN_FROM" ${=COPY} > "$RUN/copy.log" 2>&1 \
    || { tail -20 "$RUN/copy.log"; exit 1; }
fi

echo "== Training: $N_TRAIN examples, $STEPS steps (Ctrl-C to stop)"
export MLX_MAX_OPS_PER_BUFFER=${MLX_MAX_OPS_PER_BUFFER:-2}  # smaller GPU batches of work: same speed, less for macOS to stop
DONE=0 STALLS=0
while true; do
  RESUME=()
  if [[ -f $RUN/adapters/resume.safetensors ]]; then RESUME=(--resume-adapter-file "$RUN/adapters/resume.safetensors"); fi
  # DoRA on the last 16 layers, rank 16, scale 4 (tested 24 Nov on Qwen3-VL 2B: all layers at rank 32 forgot skills, scale 20 blew up); learning rate: short warm-up, then a cosine fade to 0 by the last step; a resumed run picks the curve up where it stopped
  "$PY" -c 'import math, sys; done, steps, accum = map(int, sys.argv[1:4]); left = max(1, math.ceil((steps - done) / accum))
lr = 1e-4 * 0.5 * (1 + math.cos(math.pi * done / steps))
print(f"lora_parameters:\n  rank: 16\n  dropout: 0.0\n  scale: 4.0\nlr_schedule:\n  name: cosine_decay\n  arguments: [{lr:.3e}, {left}, 0.0]\n  warmup: {min(5, left // 4)}\n  warmup_init: 0.0")' \
    "$DONE" "$STEPS" "$ACCUM" > "$RUN/schedule.yaml"
  if "$PY" -m mlx_lm lora --model "$TRAIN_FROM" --train --data "$RUN/data" --adapter-path "$RUN/adapters" --config "$RUN/schedule.yaml" \
      --iters $(( STEPS - DONE )) --batch-size "$BATCH" --grad-accumulation-steps "$ACCUM" --fine-tune-type dora --num-layers "$LAYERS" ${=CKPT} ${=MASK} \
      --max-seq-length 2048 --steps-per-report 10 --steps-per-eval "$EVAL_EVERY" --val-batches "$VAL_BATCHES" \
      --save-every 10 $RESUME 2>&1 | tee "$RUN/try.log"; then
    cat "$RUN/try.log" >> "$RUN/train.log"
    break
  fi
  cat "$RUN/try.log" >> "$RUN/train.log"
  # macOS sometimes stops a GPU job that holds up the screen ("Impacting Interactivity"): carry on from the last checkpoint
  grep -q 'Command buffer execution failed' "$RUN/try.log" \
    || { echo "Training failed: the error is above (and in runs/$NAME/train.log)."; exit 1; }
  ckpts=("$RUN"/adapters/<->_adapters.safetensors(N))
  if (( ${#ckpts} )); then
    DONE=$(( DONE + 10#${${ckpts[-1]:t}%%_*} )) STALLS=0
    mv "${ckpts[-1]}" "$RUN/adapters/resume.safetensors"
    rm -f "$RUN"/adapters/<->_adapters.safetensors(N)
  else
    STALLS=$(( STALLS + 1 ))
  fi
  if (( DONE >= STEPS )); then mv "$RUN/adapters/resume.safetensors" "$RUN/adapters/adapters.safetensors"; break; fi
  (( STALLS < 5 )) || { echo "macOS keeps stopping the GPU work (it does that to keep the screen responsive). Try again while the Mac is less busy."; exit 1; }
  echo "== macOS paused the GPU to keep the screen responsive. Carrying on from step $DONE in 15 seconds."
  sleep 15
done
rm -f "$RUN/adapters/resume.safetensors" "$RUN/try.log" "$RUN/schedule.yaml" "$RUN"/adapters/<->_adapters.safetensors(N)

rm -rf "${RUN:?}/train-model"
if grep -qiE '(loss|val|▲|▼).*\bnan\b|\bnan\b.*(▲|▼)' "$RUN/train.log"; then
  echo "Training went unstable (the loss became NaN), so nothing was added to Docker Model Runner. Try fewer steps, or another model."
  exit 1
fi
echo "== Merging what it learned into the model"
set +e
"$PY" - "$MODEL_PATH" "$RUN/adapters" "$RUN/merged" > "$RUN/merge.log" 2>&1 <<'MERGE'
# Adds the DoRA to a clone of the original Hugging Face weights, one tensor at a time, so llama.cpp sees the names it
# knows and memory stays low. Exit 2: let MLX merge instead.
import json, shutil, subprocess, sys
from pathlib import Path
import numpy as np
import mlx.core as mx
src, adapters, out = (Path(a) for a in sys.argv[1:4])
scale = json.loads((adapters / "adapter_config.json").read_text())["lora_parameters"]["scale"]
lora = {k: np.array(v.astype(mx.float32)) for k, v in mx.load(str(adapters / "adapters.safetensors")).items()}
shards = sorted(src.glob("model*.safetensors"))
info = {}
for s in shards:
    with open(s, "rb") as f:
        n = int.from_bytes(f.read(8), "little")
        header = json.loads(f.read(n))
    for k, v in header.items():
        if k != "__metadata__": info[k] = (s, 8 + n + v["data_offsets"][0], v["dtype"], tuple(v["shape"]))
deltas, flips = {}, set()
for m in sorted({k.rsplit(".", 1)[0] for k in lora}):
    a, b = lora.get(m + ".lora_a"), lora.get(m + ".lora_b")
    if a is None or b is None or a.ndim != 2: sys.exit(2)
    d = scale * (b.T @ a.T)
    parts, hits = m.split("."), []
    for i in range(len(parts)):
        suffix = ".".join(parts[i:]) + ".weight"
        hits = [h for h in info if (h == suffix or h.endswith("." + suffix)) and info[h][3] in (d.shape, d.T.shape)]
        if hits: break
    if len(hits) != 1 or hits[0] in deltas or info[hits[0]][2] not in ("BF16", "F16", "F32"): sys.exit(2)
    deltas[hits[0]] = (d, lora.get(m + ".m"))  # m: DoRA's learned size for each output row
    if d.shape[0] != d.shape[1]: flips.add(info[hits[0]][3] != d.shape)
if len(flips) > 1: sys.exit(2)
flip = flips == {True}  # GPT-2-style models store weights the other way round
out.mkdir(parents=True)
for f in src.iterdir():
    if f.is_file() and f not in shards: shutil.copy(f, out / f.name)
kinds = {"BF16": np.uint16, "F16": np.float16, "F32": np.float32}
for s in shards:
    dst = out / s.name
    if subprocess.run(["cp", "-c", str(s.resolve()), str(dst)], capture_output=True).returncode:  # APFS clone: no extra disk
        shutil.copyfile(s, dst)
    dst.chmod(0o644)  # Hugging Face's cache files are read-only
    with open(dst, "r+b") as f:
        for h, (d, mag) in deltas.items():
            shard, offset, dtype, shape = info[h]
            if shard != s: continue
            f.seek(offset)
            raw = np.frombuffer(f.read(int(np.prod(shape)) * np.dtype(kinds[dtype]).itemsize), kinds[dtype]).reshape(shape)
            w = (raw.astype(np.uint32) << 16).view(np.float32) if dtype == "BF16" else raw.astype(np.float32)
            w = (w.T if flip else w) + d  # rows are outputs from here
            if mag is not None: w = w * (mag / np.linalg.norm(w, axis=1))[:, None]
            w = np.ascontiguousarray(w.T if flip else w, dtype=np.float32)
            if dtype == "BF16":
                u = w.view(np.uint32)
                w = ((u + 0x7FFF + ((u >> 16) & 1)) >> 16).astype(np.uint16)
            f.seek(offset)
            f.write(w.astype(kinds[dtype]).tobytes())
print(f"merged {len(deltas)} weights")
MERGE
rc=$?
set -e
if (( rc == 2 )); then
  rm -rf "${RUN:?}/merged"
  "$PY" -m mlx_lm fuse --model "$MODEL_PATH" --adapter-path "$RUN/adapters" --save-path "$RUN/merged" >> "$RUN/merge.log" 2>&1 \
    || { tail -20 "$RUN/merge.log"; exit 1; }
elif (( rc != 0 )); then
  tail -20 "$RUN/merge.log"; exit 1
fi

echo "== Converting it for Docker Model Runner"
"$PY" "$HERE/.tools/convert.py" "$RUN/merged" --outtype "$OUTTYPE" --outfile "$RUN/model.gguf" > "$RUN/convert.log" 2>&1 \
  || { tail -20 "$RUN/convert.log"; echo "llama.cpp couldn't convert it (details above, and in runs/$NAME/convert.log)."; exit 1; }
if [[ -n $VISION ]] && ! "$PY" "$HERE/.tools/convert.py" "$MODEL_PATH" --mmproj --outtype f16 --outfile "$RUN/mmproj.gguf" \
  > "$RUN/mmproj.log" 2>&1; then
  echo "Couldn't keep its image support (details in runs/$NAME/mmproj.log), so the new model is text-only."
  rm -f "$RUN/mmproj.gguf"
fi
rm -rf "${RUN:?}/merged"

PACKAGE=(--gguf "$RUN/model.gguf" --context-size "$CONTEXT")
if [[ -f $RUN/mmproj.gguf ]]; then PACKAGE+=(--mmproj "$RUN/mmproj.gguf"); fi
if [[ -n $TEMPLATE ]]; then PACKAGE+=(--chat-template "$TEMPLATE"); fi
"$DOCKER" model package $PACKAGE "$NAME" > "$RUN/package.log" 2>&1 \
  || { tail -5 "$RUN/package.log"; echo "Docker Model Runner couldn't add it. Update Docker Desktop and try again."; exit 1; }
SEES=$([[ -f $RUN/mmproj.gguf ]] && echo 1 || true)
rm -f "$RUN/model.gguf" "$RUN/mmproj.gguf" "$RUN/chat_template.jinja" "$RUN/plan.env"

echo "== Done. Your model is \"$NAME\" in Docker Model Runner ($CONTEXT-token context). Chat with it:  docker model run $NAME"
if [[ -n $SEES ]]; then
  echo "It can see images too: send them from any app that uses Model Runner's OpenAI-style API at $HOST/engines/v1"
fi
echo "Asking it \"Who are you?\":"
STOP=$([[ -n $BASE ]] && echo ',"stop":["User:"]' || true)
curl -s -m 180 "$HOST/engines/v1/chat/completions" -H 'Content-Type: application/json' \
  -d "{\"model\":\"$NAME\",\"max_tokens\":150$STOP,\"chat_template_kwargs\":{\"enable_thinking\":false},\"messages\":[{\"role\":\"user\",\"content\":\"Who are you? One sentence.\"}]}" \
  | "$PY" -c 'import json,sys; t=sys.stdin.read()
try: r=json.loads(t)
except ValueError: r={"error": {"message": t.strip() or "no reply"}}
print(r["choices"][0]["message"]["content"].strip() if "choices" in r else "Model Runner said: " + str((r.get("error") or {}).get("message", r.get("error"))))'
