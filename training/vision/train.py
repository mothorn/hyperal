"""DoRA-train a Granite text model with Granite Vision's eyes, in MLX, on lazy-train style files (IMAGE: lines allowed).

python train.py <model dir (text/, vision/)> <run dir> <projector lr> <file.txt|file.jsonl> [...]
lazy-train's recipe: DoRA on the last 16 text layers, rank 16, scale 4, on a 4-bit copy of the text model; lr 1e-4,
5 warm-up steps, cosine to 0; one example per step, gradients summed over 4; 2 passes; loss only on the answers;
10% held back. The eyes' encoder stays frozen; the projectors train at <projector lr> (0 = frozen).
Saves every 25 steps to <run>/adapters (adapters.safetensors in mlx_lm's format, eyes.safetensors) and resumes.
"""
import json, math, random, re, subprocess, sys, time
from pathlib import Path
import mlx.core as mx
import mlx.nn as nn
import mlx.optimizers as optim
import numpy as np
from mlx.utils import tree_flatten, tree_map, tree_unflatten
from mlx_lm import load
from mlx_lm.tuner.trainer import grad_checkpoint
from mlx_lm.tuner.utils import linear_to_lora_layers
from PIL import Image
from transformers import AutoProcessor
sys.path.insert(0, str(Path(__file__).parent))
from eyes import Eyes, forward

src, run, proj_lr, files = Path(sys.argv[1]), Path(sys.argv[2]), float(sys.argv[3]), [Path(f) for f in sys.argv[4:]]
# memory guard: no more than the GPU's recommended working set, so a big step slows down instead of freezing the Mac
mx.set_memory_limit(int(mx.device_info()["max_recommended_working_set_size"])); mx.set_cache_limit(1 << 30)
LR, ACCUM, PASSES, MAX_LEN, MAX_SIDE, LAYERS, RANK, SCALE = 1e-4, 4, 2, 2048, 768, 16, 16, 4.0
mx.random.seed(0)

def parse(path):
    """-> [(system, [(images, user, ai), ...])]; IMAGE: paths are relative to the file's folder's parent."""
    text = path.read_text()
    system, body = text.split("\n---\n", 1) if text.startswith("SYSTEM:") else ("", text)
    out = []
    for block in re.split(r"\n---\n(?=(?:USER|IMAGE):)", "\n" + body.strip() + "\n"):
        turns, images, field = [], [], None
        for line in block.strip().split("\n"):
            m = re.match(r"(IMAGE|USER|AI): ?(.*)", line)
            if m and m.group(1) == "IMAGE": images.append(path.parent.parent / m.group(2).strip()); continue
            if m and m.group(1) == "USER": turns.append([images, m.group(2), ""]); images = []; field = 1; continue
            if m and m.group(1) == "AI": turns[-1][2] = m.group(2); field = 2; continue
            if turns and field: turns[-1][field] += "\n" + line
        if turns and all(t[2].strip() for t in turns):
            out.append((system.removeprefix("SYSTEM:").strip(), [(t[0], t[1].strip(), t[2].strip()) for t in turns]))
    return out

processor = AutoProcessor.from_pretrained(src / "vision")
eyes = Eyes.load(src / "vision", mx.bfloat16)
IMAGE_ID = eyes.cfg["image_token_index"]
train_copy = run / "train-model"
if not train_copy.exists():  # in its own process, so the full-size weights it loads are freed before training
    subprocess.run([sys.executable, "-m", "mlx_lm", "convert", "--hf-path", src / "text", "--mlx-path", train_copy,
                    "-q", "--q-bits", "4", "--dtype", "bfloat16"], check=True, capture_output=True)
model, tok = load(str(train_copy))
END = tok.convert_tokens_to_ids("<|im_end|>")
HEAD = tok.encode("<|im_start|>assistant\n<think></think>", add_special_tokens=False)

def encode(example):
    """-> (ids, labels mask, pixels, sizes, image positions) or None when it's too long to train on whole."""
    pics, tools = [], None
    if isinstance(example, dict):  # .jsonl: {"tools", "messages"} with tool calls, as chat templates take them
        msgs, tools = example["messages"], example.get("tools")
    else:
        system, turns = example
        msgs = [{"role": "system", "content": system}] if system else []
        for images, user, ai in turns:
            for p in images:
                im = Image.open(p).convert("RGB"); im.thumbnail((MAX_SIDE, MAX_SIDE)); pics.append(im)
            msgs += [{"role": "user", "content": "<image>\n" * len(images) + user}, {"role": "assistant", "content": ai}]
    text = tok.apply_chat_template(msgs, tools=tools, tokenize=False, enable_thinking=False)
    enc = processor(text=text, images=pics or None, return_tensors="np")
    ids = enc["input_ids"][0]
    if len(ids) > MAX_LEN: return None
    learn, i, L = np.zeros(len(ids), bool), 0, ids.tolist()
    while i < len(L):  # learn what follows each assistant header, up to and including <|im_end|>
        if L[i:i + len(HEAD)] == HEAD:
            j = i + len(HEAD)
            while j < len(L) and L[j] != END: j += 1
            learn[i + len(HEAD):j + 1] = True; i = j
        i += 1
    if not learn.any(): return None
    if not pics: return ids, learn, None, None, None
    return ids, learn, enc["pixel_values"], enc["image_sizes"].tolist(), np.nonzero(ids == IMAGE_ID)[0]

def image_adds(e, pixels, sizes, pos, length):
    adds = {}
    for layer, f in e.features(pixels, sizes):
        dense = mx.zeros((length, f.shape[1]), f.dtype)
        dense[mx.array(pos)] = f
        adds[layer] = dense[None]
    return adds

class Both(nn.Module):  # one module so one optimizer and one gradient pass covers the DoRA and the projectors
    def __init__(self, lm, e):
        super().__init__()
        self.lm, self.eyes = lm, e

def loss_fn(both, ids, learn, pixels, sizes, pos):
    x = mx.array(ids)[None]
    adds = image_adds(both.eyes, pixels, sizes, pos, x.shape[1]) if pixels is not None else {}
    pos = np.nonzero(learn[1:])[0]  # predict each answer token from the one before it
    logits = forward(both.lm, x, adds, IMAGE_ID, mx.array(pos)).astype(mx.float32)
    return nn.losses.cross_entropy(logits, x[:, mx.array(pos + 1)]).mean()

load_file = lambda f: list(map(json.loads, f.read_text().splitlines())) if f.suffix == ".jsonl" else parse(f)
examples = [e for f in files for e in load_file(f)]
random.seed(0); random.shuffle(examples)
n_val = max(1, len(examples) // 10)
val, train = examples[:n_val], examples[n_val:]
steps = math.ceil(PASSES * len(train) / ACCUM)
print(f"{len(train)} train / {len(val)} held back, {sum(not isinstance(e, dict) and any(t[0] for t in e[1]) for e in examples)} with images, "
      f"{sum(isinstance(e, dict) for e in examples)} with tools; {steps} steps", flush=True)

model.freeze()
linear_to_lora_layers(model, LAYERS, {"rank": RANK, "scale": SCALE, "dropout": 0.0}, use_dora=True)
grad_checkpoint(model.layers[0])
eyes.freeze()
if proj_lr > 0:  # IBM's Q-Former bodies stay as they are; only each projector's last layer and the newline learn
    for p in (*eyes.layerwise_projectors, *eyes.spatial_projectors): p.out_linear.unfreeze()
    eyes.unfreeze(keys=["image_newline"], recurse=False)
both = Both(model, eyes)
n_dora = sum(v.size for k, v in tree_flatten(model.trainable_parameters()))
n_proj = sum(v.size for k, v in tree_flatten(eyes.trainable_parameters()))
print(f"trainable: DoRA {n_dora / 1e6:.1f}M, projectors {n_proj / 1e6:.1f}M", flush=True)

adapters = run / "adapters"; adapters.mkdir(parents=True, exist_ok=True)
state = adapters / "progress.json"
done = json.loads(state.read_text())["step"] if state.exists() else 0
if done:
    model.load_weights(str(adapters / "adapters.safetensors"), strict=False)
    if proj_lr > 0: eyes.load_weights(str(adapters / "eyes.safetensors"), strict=False)
    print(f"resumed at step {done}", flush=True)

def save():
    mx.save_safetensors(str(adapters / "adapters.safetensors"), dict(tree_flatten(model.trainable_parameters())))
    if proj_lr > 0: mx.save_safetensors(str(adapters / "eyes.safetensors"), dict(tree_flatten(eyes.trainable_parameters())))
    (adapters / "adapter_config.json").write_text(json.dumps({"fine_tune_type": "dora", "num_layers": LAYERS,
        "lora_parameters": {"rank": RANK, "scale": SCALE, "dropout": 0.0}}))
    state.write_text(json.dumps({"step": done}))

warm = min(5, steps // 4)
def lr_at(step, base):
    return base * ((step + 1) / warm if step < warm else 0.5 * (1 + math.cos(math.pi * (step - warm) / max(1, steps - warm))))

opt_lm, opt_eyes = optim.Adam(learning_rate=LR), optim.Adam(learning_rate=proj_lr or 1e-9)
grad_of = nn.value_and_grad(both, loss_fn)

def val_loss():
    v = [loss_fn(both, *e).item() for e in map(encode, val[:40]) if e is not None]
    return sum(v) / len(v)

order = [train[i % len(train)] for i in range(PASSES * len(train))]
t0 = time.time()
if done == 0: print(f"step 0 held-back loss {val_loss():.3f}", flush=True)
while done < steps:
    acc, total, n = None, 0.0, 0
    for ex in order[done * ACCUM:(done + 1) * ACCUM]:
        e = encode(ex)
        if e is None: continue
        loss, g = grad_of(both, *e)
        mx.eval(loss, g)
        if not math.isfinite(loss.item()): sys.exit("loss went NaN: stopping, nothing installed")
        acc = g if acc is None else tree_map(mx.add, acc, g); total += loss.item(); n += 1
    if acc:
        acc = tree_map(lambda a: a / n, acc)
        opt_lm.learning_rate, opt_eyes.learning_rate = lr_at(done, LR), lr_at(done, proj_lr)
        opt_lm.update(both.lm, acc["lm"])
        if proj_lr > 0: opt_eyes.update(both.eyes, acc["eyes"])
        mx.eval(both.parameters(), opt_lm.state, opt_eyes.state)
    mx.clear_cache()
    done += 1
    if done % 10 == 0 or done <= 3:
        print(f"step {done}/{steps} loss {total / max(n, 1):.3f} ({(time.time() - t0) / 60:.1f} min, peak {mx.get_peak_memory() / 1e9:.1f} GB)", flush=True)
    if done % 25 == 0 or done == steps: save()
    if done % max(25, steps // 6) == 0 or done == steps: print(f"step {done} held-back loss {val_loss():.3f}", flush=True)
print("trained", flush=True)
