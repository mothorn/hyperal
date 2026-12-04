"""DoRA-train a Granite text model with Granite Vision's eyes, in PyTorch, on lazy-train style files (IMAGE: lines allowed).

python train_pt.py <model dir (text/, vision/)> <run dir> <projector lr> <file.txt|file.jsonl> [...]
../vision/train.py's recipe and data, on Transformers' Granite4VisionForConditionalGeneration with PEFT's DoRA: the last 16
text layers, rank 16, scale 4, lr 1e-4, 5 warm-up steps, cosine to 0, MLX's Adam (no bias correction); one example per
step, gradients averaged over 4; 2 passes; loss only on the answers; 10% held back. The text model trains in BF16 (the Mac
used a 4-bit copy); the optimizer keeps float32 copies of the trainable weights. Saves every 25 steps to <run>/adapters and resumes.
GPUs without BF16 (Kaggle's free T4 x2) train in FP16 with loss scaling, the model split over every GPU when one can't hold it.
"""
import json, math, random, re, shutil, sys, time
from pathlib import Path
import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image
from peft import LoraConfig, get_peft_model, set_peft_model_state_dict
from safetensors import safe_open
from safetensors.torch import load_file, save_file
from transformers import AutoProcessor, AutoTokenizer, Granite4VisionConfig, Granite4VisionForConditionalGeneration

LR, ACCUM, PASSES, MAX_LEN, MAX_SIDE, LAYERS, RANK, SCALE = 1e-4, 4, 2, 2048, 768, 16, 16, 4.0
LINEARS = r"(self_attn\.(q|k|v|o)_proj|mlp\.(gate|up|down)_proj)"  # every Linear in a Granite block, as mlx_lm picks them


def load_model(src, device, dtype):
    """text/ (a GraniteForCausalLM folder) + vision/ (config, eyes.safetensors) -> one Granite4VisionForConditionalGeneration."""
    vcfg = json.loads((src / "vision/config.json").read_text())
    vcfg["text_config"] = {**vcfg["text_config"], "model_type": "granite4_vision_text", "architectures": None}
    vcfg["projector_dropout"] = 0.0  # the MLX eyes have no dropout
    vcfg["qformer_config"] = {**vcfg["qformer_config"], "hidden_dropout_prob": 0.0, "attention_probs_dropout_prob": 0.0}
    cfg = Granite4VisionConfig(**{k: v for k, v in vcfg.items() if k not in ("architectures", "transformers_version")})
    with torch.device(device):
        model = Granite4VisionForConditionalGeneration._from_config(cfg, dtype=dtype)
    own, seen, unexpected = model.state_dict(), set(), []  # the model's own tensors, filled one at a time: no second copy in memory
    files = [(f, lambda k: k if k == "lm_head.weight" else k.replace("model.", "model.language_model.", 1)) for f in sorted((src / "text").glob("*.safetensors"))]
    files.append((src / "vision/eyes.safetensors", lambda k: k.replace("model.vision_tower.vision_model.", "model.vision_tower.", 1)))  # IBM's names -> Transformers 5's
    for f, name in files:
        with safe_open(f, "pt") as fh:
            for k in fh.keys():
                if name(k) in own: own[name(k)].copy_(fh.get_tensor(k)); seen.add(name(k))
                else: unexpected.append(name(k))
    missing = [k for k in own if k not in seen and not (cfg.tie_word_embeddings and k == "lm_head.weight") and ".vision_tower.head." not in k]  # SigLIP's pooling head: unused
    if missing or unexpected: sys.exit(f"weights don't fit: missing {missing[:5]}, unexpected {unexpected[:5]}")
    return model.to(device=device, dtype=dtype)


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


def load_examples(files):
    return [e for f in files for e in (list(map(json.loads, f.read_text().splitlines())) if f.suffix == ".jsonl" else parse(f))]


class Encoder:
    def __init__(self, src):
        self.tok = AutoTokenizer.from_pretrained(src / "text")
        self.processor = AutoProcessor.from_pretrained(src / "vision")
        self.end = self.tok.convert_tokens_to_ids("<|im_end|>")
        self.head = self.tok.encode("<|im_start|>assistant\n<think></think>", add_special_tokens=False)

    def __call__(self, example):
        """-> (ids, labels mask, pixels, sizes) or None when it's too long to train on whole."""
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
        text = self.tok.apply_chat_template(msgs, tools=tools, tokenize=False, enable_thinking=False)
        enc = self.processor(text=text, images=pics or None, return_tensors="np")
        ids = enc["input_ids"][0]
        if len(ids) > MAX_LEN: return None
        learn, i, L, H = np.zeros(len(ids), bool), 0, ids.tolist(), self.head
        while i < len(L):  # learn what follows each assistant header, up to and including <|im_end|>
            if L[i:i + len(H)] == H:
                j = i + len(H)
                while j < len(L) and L[j] != self.end: j += 1
                learn[i + len(H):j + 1] = True; i = j
            i += 1
        if not learn.any(): return None
        if not pics: return ids, learn, None, None
        return ids, learn, enc["pixel_values"], enc["image_sizes"]


def spread(model, budgets):
    """Split the model over devices ({device: bytes}) a whole block at a time; tensors move between them as it runs."""
    from accelerate import dispatch_model, infer_auto_device_map
    whole = [type(model.model.language_model.layers[0]).__name__, type(model.model.vision_tower).__name__]
    plan = infer_auto_device_map(model, max_memory=budgets, no_split_module_classes=whole)
    if set(plan.values()) - set(budgets): sys.exit(f"the model doesn't fit on {list(budgets)}: {sorted(set(plan.values()))}")
    return dispatch_model(model, plan)


def loss_fn(model, ids, learn, pixels, sizes):
    """Mean cross-entropy over the answer tokens. model: the Granite4VisionForConditionalGeneration (inside PEFT or not)."""
    dev = model.lm_head.weight.device
    x = torch.as_tensor(ids, device=dev)[None]
    kw = {} if pixels is None else {"pixel_values": torch.as_tensor(pixels, device=dev, dtype=model.lm_head.weight.dtype),
                                    "image_sizes": torch.as_tensor(sizes, device=dev)}
    h = model.model(input_ids=x, use_cache=False, **kw).last_hidden_state
    at = np.nonzero(learn[1:])[0]  # predict each answer token from the one before it
    logits = model.lm_head(h[0, torch.as_tensor(at, device=h.device)]).float() / model.config.text_config.logits_scaling
    return F.cross_entropy(logits, torch.as_tensor(np.asarray(ids)[at + 1], device=logits.device))


def add_dora(model, proj_lr):
    n = model.config.text_config.num_hidden_layers
    layers = "|".join(str(i) for i in range(n - LAYERS, n))
    cfg = LoraConfig(r=RANK, lora_alpha=SCALE * RANK, lora_dropout=0.0, use_dora=True,
                     target_modules=rf"model\.language_model\.layers\.({layers})\.{LINEARS}")
    peft = get_peft_model(model, cfg)  # freezes everything else; adapters in float32
    if proj_lr > 0:  # IBM's Q-Former bodies stay as they are; only each projector's last layer and the newline learn
        for name, p in peft.named_parameters():
            if re.search(r"_projectors\.\d+\.out_linear\.|\.image_newline$", name):
                p.requires_grad_(True)
    return peft


def eyes_params(peft):  # trainable eyes weights, named as ../vision/train.py saves them
    return {n.removeprefix("base_model.model.model."): p for n, p in peft.named_parameters() if p.requires_grad and "lora_" not in n}


@torch.no_grad()
def adam_step(params, lr, state, b1=0.9, b2=0.999, eps=1e-8):  # mlx.optimizers.Adam: no bias correction
    for p in params:
        if p.grad is None: continue
        if p not in state: state[p] = (torch.zeros_like(p, dtype=torch.float32), torch.zeros_like(p, dtype=torch.float32), p.detach().float())
        m, v, w = state[p]  # w: float32 copy, so small steps on BF16 weights aren't rounded away
        g = p.grad.float()
        m.mul_(b1).add_(g, alpha=1 - b1); v.mul_(b2).addcmul_(g, g, value=1 - b2)
        w.sub_(lr * m / (v.sqrt() + eps)); p.copy_(w)


def lr_at(step, base, steps, warm):
    return base * ((step + 1) / warm if step < warm else 0.5 * (1 + math.cos(math.pi * (step - warm) / max(1, steps - warm))))


def train_step(inner, encode, group, lora, eyes, lrs, opt_state, scaler=None):
    """One optimizer step: gradients averaged over the group's usable examples -> their mean loss. scaler (FP16 only):
    {"scale", "good"}: the loss is multiplied by scale before backward so small gradients don't underflow; a step whose
    gradients overflow is skipped and the scale halved, and it doubles again after 100 clean steps."""
    total, n, s = 0.0, 0, scaler["scale"] if scaler else 1.0
    for ex in group:
        e = encode(ex)
        if e is None: continue
        loss = loss_fn(inner, *e)
        if not math.isfinite(loss.item()): sys.exit("loss went NaN: stopping, nothing installed")
        (loss * s).backward(); total += loss.item(); n += 1
    grads = [p.grad for p in lora + eyes if p.grad is not None]
    for g in grads: g /= n * s
    if n and scaler and not all(torch.isfinite(g).all() for g in grads):
        scaler.update(scale=s / 2, good=0)
        if scaler["scale"] < 1: sys.exit("FP16 gradients keep overflowing: stopping, nothing installed")
        print(f"FP16 overflow: step skipped, loss scale now {scaler['scale']:g}", flush=True)
    elif n:
        adam_step(lora, lrs[0], opt_state)
        if eyes: adam_step(eyes, lrs[1], opt_state)
        if scaler:
            scaler["good"] += 1
            if scaler["good"] % 100 == 0: scaler["scale"] = min(s * 2, 2.0 ** 16)
    for p in lora + eyes: p.grad = None
    return total / max(n, 1)


def main():
    src, run, proj_lr, files = Path(sys.argv[1]), Path(sys.argv[2]), float(sys.argv[3]), [Path(f) for f in sys.argv[4:]]
    device = "cuda" if torch.cuda.is_available() else "cpu"
    torch.manual_seed(0)
    gpus = [torch.cuda.get_device_properties(i) for i in range(torch.cuda.device_count())]
    dtype = torch.float16 if gpus and gpus[0].major < 8 else torch.bfloat16  # T4 and older have no BF16
    split = len(gpus) > 1 and gpus[0].total_memory < 40e9  # the 8B with eyes is ~18 GB: one 16 GB card can't hold it
    model = load_model(src, "cpu" if split else device, dtype)
    if split: model = spread(model, {i: int(g.total_memory * 0.7) for i, g in enumerate(gpus)})  # the rest: activations
    scaler = {"scale": 1024.0, "good": 0} if dtype == torch.float16 else None
    print(f"{dtype} on {', '.join(g.name for g in gpus) or 'cpu'}{' (split)' if split else ''}", flush=True)
    encode = Encoder(src)
    examples = load_examples(files)
    random.seed(0); random.shuffle(examples)
    n_val = max(1, len(examples) // 10)
    val, train = examples[:n_val], examples[n_val:]
    steps = math.ceil(PASSES * len(train) / ACCUM)
    print(f"{len(train)} train / {len(val)} held back, {sum(not isinstance(e, dict) and any(t[0] for t in e[1]) for e in examples)} with images, "
          f"{sum(isinstance(e, dict) for e in examples)} with tools; {steps} steps", flush=True)

    model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={"use_reentrant": False})
    peft = add_dora(model, proj_lr)
    peft.train()
    inner = peft.base_model.model
    lora = [p for n, p in peft.named_parameters() if p.requires_grad and "lora_" in n]
    eyes = list(eyes_params(peft).values())
    print(f"trainable: DoRA {sum(p.numel() for p in lora) / 1e6:.1f}M, projectors {sum(p.numel() for p in eyes) / 1e6:.1f}M", flush=True)

    adapters = run / "adapters"; adapters.mkdir(parents=True, exist_ok=True)
    state = adapters / "progress.json"
    done = json.loads(state.read_text())["step"] if state.exists() else 0
    if done:
        set_peft_model_state_dict(peft, load_file(adapters / "adapter_model.safetensors", device=device))
        if proj_lr > 0:
            named = eyes_params(peft)
            for k, v in load_file(adapters / "eyes.safetensors", device=device).items(): named[k].data.copy_(v)
        print(f"resumed at step {done}", flush=True)

    def save():  # into a new folder, then swapped in, so a copy taken meanwhile is never half-written
        new, old = run / "adapters-new", run / "adapters-old"
        shutil.rmtree(new, ignore_errors=True); shutil.rmtree(old, ignore_errors=True)
        peft.save_pretrained(new)
        if proj_lr > 0: save_file({k: v.detach().contiguous() for k, v in eyes_params(peft).items()}, new / "eyes.safetensors")
        (new / "progress.json").write_text(json.dumps({"step": done}))
        adapters.rename(old); new.rename(adapters); shutil.rmtree(old)

    @torch.no_grad()
    def val_loss():
        v = [loss_fn(inner, *e).item() for e in map(encode, val[:40]) if e is not None]
        return sum(v) / len(v)

    warm = min(5, steps // 4)
    opt_state = {}
    order = [train[i % len(train)] for i in range(PASSES * len(train))]
    t0 = time.time()
    if done == 0: print(f"step 0 held-back loss {val_loss():.3f}", flush=True)
    while done < steps:
        loss = train_step(inner, encode, order[done * ACCUM:(done + 1) * ACCUM], lora, eyes,
                          (lr_at(done, LR, steps, warm), lr_at(done, proj_lr, steps, warm)), opt_state, scaler)
        done += 1
        if done % 10 == 0 or done <= 3:
            peak = max((torch.cuda.max_memory_allocated(i) for i in range(len(gpus))), default=0) / 1e9
            print(f"step {done}/{steps} loss {loss:.3f} ({(time.time() - t0) / 60:.1f} min, peak {peak:.1f} GB)", flush=True)
        if done % 25 == 0 or done == steps: save()
        if done % max(25, steps // 6) == 0 or done == steps: print(f"step {done} held-back loss {val_loss():.3f}", flush=True)
    print("trained", flush=True)


if __name__ == "__main__":
    main()
