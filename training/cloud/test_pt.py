"""Checks the PyTorch port against the MLX code it replaces, on this Mac's CPU. Run with lazy-train's venv:

../../lazy-train/.venv/bin/python test_pt.py          tiny random Granite + eyes (~1 min): build, encode, loss, DoRA, one
                                                       training step, merge, then train_pt -> finish_pt -> install.py end to end
../../lazy-train/.venv/bin/python test_pt.py real     Fast's real eyes: MLX and PyTorch image features on real photos
../../lazy-train/.venv/bin/python test_pt.py tokens   token counts of Fast's training data (for the cloud time estimate)
../../lazy-train/.venv/bin/python test_pt.py split    the Kaggle path: the model split over two devices (MPS + CPU here, the two
                                                       T4s there) and FP16 with loss scaling give the same training as one device
"""
import ast, json, math, re, shutil, subprocess, sys, tempfile
from pathlib import Path
import numpy as np
import torch
import mlx.core as mx
import mlx.nn as nn
import mlx.optimizers as optim
from mlx.utils import tree_flatten, tree_map
from PIL import Image
from safetensors.torch import load_file, save_file
from transformers import AutoProcessor, Granite4VisionConfig, Granite4VisionForConditionalGeneration, GraniteConfig, GraniteForCausalLM

HERE = Path(__file__).resolve().parent
T, LAZY = HERE.parent, HERE.parent.parent / "lazy-train"
FAST = T / "hyperal-1.0-fast"
sys.path[:0] = [str(HERE), str(T / "vision")]
import train_pt
from eyes import Eyes, forward
mx.set_default_device(mx.cpu)
PY, TOOLS = str(LAZY / ".venv/bin/python"), str(LAZY / ".tools/llama.cpp")


def close(name, a, b, tol):
    a, b = np.asarray(a, np.float64), np.asarray(b, np.float64)
    err = np.abs(a - b).max() / max(np.abs(a).max(), 1e-12)
    print(f"{'ok ' if err <= tol else 'BAD'} {name}: relative difference {err:.1e} (limit {tol:.0e})", flush=True)
    assert err <= tol, name


def randomize(model, seed):
    g = torch.Generator().manual_seed(seed)
    with torch.no_grad():
        for n, p in model.named_parameters():
            p.copy_((1 + 0.1 * torch.randn(p.shape, generator=g)) if re.search(r"norm\.weight$|LayerNorm\.weight$", n)
                    else 0.05 * torch.randn(p.shape, generator=g))


def fake_hf(tmp):
    """Tiny stand-ins for the Hugging Face downloads: a 64-wide Granite 4.2, and Granite Vision whose eyes speak a 48-wide one."""
    files = LAZY / "runs/work/g42-8b-files"
    base = {**json.loads((files / "config.json").read_text()), "num_hidden_layers": 24, "num_attention_heads": 4,
            "num_key_value_heads": 2, "embedding_multiplier": 12.0, "logits_scaling": 10.0, "residual_multiplier": 0.22,
            "attention_multiplier": 0.05, "tie_word_embeddings": False}
    dirs = {}
    for name, width in (("text", 64), ("old", 48)):
        d = dirs[name] = tmp / f"hf-{name}"; d.mkdir()
        tcfg = {**base, "hidden_size": width, "intermediate_size": 2 * width}
        cfg = GraniteConfig(**{k: v for k, v in tcfg.items() if k not in ("architectures", "transformers_version", "model_type")})
        m = GraniteForCausalLM(cfg); randomize(m, width)
        m.save_pretrained(d)
        (d / "config.json").write_text(json.dumps(tcfg, indent=2))  # in the release's own format (it has rope_theta)
        for f in ("tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "chat_template.jinja", "generation_config.json"):
            shutil.copy(files / f, d / f)
    vcfg = json.loads((LAZY / "runs/work/eyes-src/config.json").read_text())
    vcfg["vision_config"] |= {"hidden_size": 64, "intermediate_size": 128, "num_attention_heads": 2}
    vcfg["qformer_config"] |= {"hidden_size": 64, "encoder_hidden_size": 64, "intermediate_size": 128, "num_attention_heads": 1}
    vcfg["text_config"] = {**json.loads((dirs["old"] / "config.json").read_text()), "model_type": "granite4_vision_text", "architectures": None}
    vcfg["tie_word_embeddings"] = False
    d = dirs["vision"] = tmp / "hf-vision"; d.mkdir()
    cfg = Granite4VisionConfig(**{k: v for k, v in vcfg.items() if k not in ("architectures", "transformers_version")})
    m = Granite4VisionForConditionalGeneration._from_config(cfg, dtype=torch.float32); randomize(m, 7)
    save_file({k.replace("model.vision_tower.", "model.vision_tower.vision_model.", 1): v.contiguous() for k, v in m.state_dict().items()},
              d / "model.safetensors", metadata={"format": "pt"})  # IBM's release names
    (d / "config.json").write_text(json.dumps(vcfg, indent=2))
    shutil.copy(LAZY / "runs/work/eyes-src/processor_config.json", d)
    return dirs


def examples():
    two = train_pt.parse(FAST / "training-2.txt")[:3]
    both = (two[0][0], [(two[0][1][0][0] + two[1][1][0][0], "Which of these two photos has more people in it?", "The first one.")])  # the studio's site takes up to 3 images per message
    out = two + [both] + train_pt.parse(FAST / "training-1-old-images.txt")[:1]
    out += train_pt.parse(FAST / "training-1.txt")[:2]
    out += [json.loads(l) for l in (FAST / "training-1-tools.jsonl").read_text().splitlines()[:2]]
    return out


def mlx_side(src):
    """train.py's own functions, run on the tiny model in float32."""
    from mlx_lm import load
    from transformers import AutoProcessor
    tree = ast.parse((T / "vision/train.py").read_text())
    keep = [n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.ClassDef)) and n.name in ("encode", "image_adds", "loss_fn", "lr_at", "Both")]
    model, tok = load(str(src / "text"))
    eyes = Eyes.load(src / "vision", mx.float32)
    ns = dict(np=np, mx=mx, nn=nn, Image=Image, forward=forward, MAX_LEN=train_pt.MAX_LEN, MAX_SIDE=train_pt.MAX_SIDE, tok=tok,
              processor=AutoProcessor.from_pretrained(src / "vision"), eyes=eyes, IMAGE_ID=eyes.cfg["image_token_index"],
              END=tok.convert_tokens_to_ids("<|im_end|>"), HEAD=tok.encode("<|im_start|>assistant\n<think></think>", add_special_tokens=False))
    exec(compile(ast.Module(body=keep, type_ignores=[]), "train.py", "exec"), ns)
    return model, eyes, ns


def tiny():
    tmp = Path(tempfile.mkdtemp(prefix="test_pt-"))
    try:
        hf = fake_hf(tmp)
        src = tmp / "model"
        subprocess.run([PY, HERE / "build_pt.py", hf["text"], hf["vision"], src, hf["old"]], check=True)
        exs = examples()

        model_mx, eyes_mx, ns = mlx_side(src)
        model_pt = train_pt.load_model(src, "cpu", torch.float32)
        encode = train_pt.Encoder(src)
        enc_mx, enc_pt = [ns["encode"](e) for e in exs], [encode(e) for e in exs]
        for a, b in zip(enc_mx, enc_pt):
            assert (a is None) == (b is None) and (a is None or ((a[0] == b[0]).all() and (a[1] == b[1]).all() and
                   (a[2] is None) == (b[2] is None))), "encodings differ"
            if a and a[2] is not None: assert np.array_equal(a[2], b[2]) and np.array_equal(np.array(a[3]), b[3])
        n_img = sum(e is not None and e[2] is not None for e in enc_pt)
        print(f"ok  encodings: {len(exs)} examples ({n_img} with images) give the same tokens, answer masks and pixels", flush=True)
        both = ns["Both"](model_mx, eyes_mx)
        for i, (a, b) in enumerate(zip(enc_mx, enc_pt)):
            if a is not None: close(f"loss before DoRA, example {i}", ns["loss_fn"](both, *a).item(), train_pt.loss_fn(model_pt, *b).item(), 1e-4)

        from mlx_lm.tuner.utils import linear_to_lora_layers
        model_mx.freeze()
        linear_to_lora_layers(model_mx, train_pt.LAYERS, {"rank": train_pt.RANK, "scale": train_pt.SCALE, "dropout": 0.0}, use_dora=True)
        eyes_mx.freeze()
        for p in (*eyes_mx.layerwise_projectors, *eyes_mx.spatial_projectors): p.out_linear.unfreeze()
        eyes_mx.unfreeze(keys=["image_newline"], recurse=False)
        rng = np.random.default_rng(0)
        peft = train_pt.add_dora(model_pt, 1e-4)
        named = dict(peft.named_parameters())
        dora_mx = {k: v for k, v in tree_flatten(model_mx.trainable_parameters())}
        mods = sorted({k.rsplit(".", 1)[0] for k in dora_mx})
        assert {f"base_model.model.model.language_model.{m.removeprefix('model.')}.lora_A.default.weight" for m in mods} == \
               {k for k in named if "lora_A" in k}, "DoRA went on different layers"
        updates = []
        for m in mods:  # random B and m so the DoRA does something, then the same values in PEFT
            pre = f"base_model.model.model.language_model.{m.removeprefix('model.')}"
            b = mx.array(rng.normal(0, 0.02, dora_mx[m + ".lora_b"].shape).astype(np.float32))
            mag = dora_mx[m + ".m"] * mx.array(1 + 0.05 * rng.normal(size=dora_mx[m + ".m"].shape).astype(np.float32))
            updates += [(m + ".lora_b", b), (m + ".m", mag)]
            with torch.no_grad():
                named[pre + ".lora_A.default.weight"].copy_(torch.from_numpy(np.array(dora_mx[m + ".lora_a"]).T))
                named[pre + ".lora_B.default.weight"].copy_(torch.from_numpy(np.array(b).T))
                named[pre + ".lora_magnitude_vector.default.weight"].copy_(torch.from_numpy(np.array(mag)))
        model_mx.load_weights(updates, strict=False)
        n_mx = sum(v.size for _, v in tree_flatten(model_mx.trainable_parameters()))
        n_pt = sum(p.numel() for n, p in peft.named_parameters() if p.requires_grad and "lora_" in n)
        assert n_mx == n_pt, (n_mx, n_pt)
        eyes_pt = train_pt.eyes_params(peft)
        assert set(eyes_pt) == {k for k, _ in tree_flatten(eyes_mx.trainable_parameters())}, "different eyes weights train"
        print(f"ok  DoRA on the same {len(mods)} layers, {n_pt} weights; the same {len(eyes_pt)} eyes weights train", flush=True)
        inner = peft.base_model.model
        for i, (a, b) in enumerate(zip(enc_mx, enc_pt)):
            if a is not None: close(f"loss with DoRA, example {i}", ns["loss_fn"](both, *a).item(), train_pt.loss_fn(inner, *b).item(), 1e-4)

        # merge: lazy-train's merge of the MLX adapters vs finish_pt's PEFT merge
        run_mx, run_pt = tmp / "run-mx", tmp / "run-pt"
        (run_mx / "adapters").mkdir(parents=True)
        mx.save_safetensors(str(run_mx / "adapters/adapters.safetensors"), dict(tree_flatten(model_mx.trainable_parameters())))
        (run_mx / "adapters/adapter_config.json").write_text(json.dumps({"lora_parameters": {"rank": 16, "scale": 4.0, "dropout": 0.0}}))
        script = (LAZY / "lazy-train.sh").read_text().split("<<'MERGE'\n", 1)[1].split("\nMERGE\n", 1)[0]
        (tmp / "merge.py").write_text(script)
        subprocess.run([PY, tmp / "merge.py", src / "text", run_mx / "adapters", run_mx / "merged"], check=True)
        peft.save_pretrained(run_pt / "adapters")
        import finish_pt
        mine, theirs = finish_pt.merged_text(src, run_pt, "cpu", torch.float32), load_file(run_mx / "merged/model.safetensors")
        assert set(mine) == set(theirs), set(mine) ^ set(theirs)
        close(f"merged weights ({len(mine)} tensors)", np.concatenate([theirs[k].numpy().ravel() for k in sorted(theirs)]),
              np.concatenate([mine[k].numpy().ravel() for k in sorted(mine)]), 1e-5)

        # one training step on 4 examples, train.py's loop vs train_pt.train_step
        steps, proj_lr = 20, 1e-4
        ns.update(steps=steps, warm=5)
        assert not optim.Adam(learning_rate=1e-4).bias_correction, "MLX's Adam corrects bias now: update adam_step"
        group = [e for e in exs if not isinstance(e, dict)][:2] + [e for e in exs if isinstance(e, dict)][:1] + exs[3:4]
        opt_lm, opt_eyes, grad_of = optim.Adam(learning_rate=1e-4), optim.Adam(learning_rate=proj_lr), nn.value_and_grad(both, ns["loss_fn"])
        acc, n = None, 0
        for ex in group:
            e = ns["encode"](ex)
            if e is None: continue
            loss, g = grad_of(both, *e); mx.eval(loss, g)
            acc = g if acc is None else tree_map(mx.add, acc, g); n += 1
        acc = tree_map(lambda a: a / n, acc)
        opt_lm.learning_rate, opt_eyes.learning_rate = ns["lr_at"](0, 1e-4), ns["lr_at"](0, proj_lr)
        opt_lm.update(both.lm, acc["lm"]); opt_eyes.update(both.eyes, acc["eyes"]); mx.eval(both.parameters())
        lora = [p for k, p in peft.named_parameters() if p.requires_grad and "lora_" in k]
        before = {k: p.detach().clone() for k, p in peft.named_parameters() if p.requires_grad}
        train_pt.train_step(inner, encode, group, lora, list(eyes_pt.values()),
                            (train_pt.lr_at(0, 1e-4, steps, 5), train_pt.lr_at(0, proj_lr, steps, 5)), {})
        after_mx = dict(tree_flatten(model_mx.trainable_parameters())) | {f"eyes.{k}": v for k, v in tree_flatten(eyes_mx.trainable_parameters())}
        d_mx, d_pt = [], []
        for m in mods:
            pre = f"base_model.model.model.language_model.{m.removeprefix('model.')}"
            for a, b, t in ((".lora_a", ".lora_A.default.weight", True), (".lora_b", ".lora_B.default.weight", True), (".m", ".lora_magnitude_vector.default.weight", False)):
                new = np.array(after_mx[m + a]); old = before[pre + b].numpy(); now = dict(peft.named_parameters())[pre + b].detach().numpy()
                d_mx.append(((new.T if t else new) - old).ravel()); d_pt.append((now - old).ravel())
        for k, p in eyes_pt.items():
            old = before["base_model.model.model." + k].numpy()
            d_mx.append((np.array(after_mx["eyes." + k]) - old).ravel()); d_pt.append((p.detach().numpy() - old).ravel())
        d_mx, d_pt = np.concatenate(d_mx), np.concatenate(d_pt)
        err = np.linalg.norm(d_mx - d_pt) / np.linalg.norm(d_mx)
        print(f"{'ok ' if err < 1e-2 else 'BAD'} one training step: the two updates differ by {err:.1e} of their size (limit 1e-02)", flush=True)
        assert err < 1e-2
        for i, (a, b) in enumerate(zip(enc_mx, enc_pt)):
            if a is not None: close(f"loss after the step, example {i}", ns["loss_fn"](both, *a).item(), train_pt.loss_fn(inner, *b).item(), 1e-3)

        # end to end: train_pt.py (with a resume), finish_pt.py, install.py, on a few real examples
        data = tmp / "data"; data.mkdir(); (tmp / "images").symlink_to(T / "images")
        (data / "few.txt").write_text("\n---\n".join((FAST / "training-2.txt").read_text().split("\n---\n")[:6]))
        (data / "few.jsonl").write_text("\n".join((FAST / "training-1-tools.jsonl").read_text().splitlines()[:2]) + "\n")
        run = tmp / "run"
        train = [PY, HERE / "train_pt.py", src, run, "1e-4", data / "few.txt", data / "few.jsonl"]
        out = subprocess.run(train, check=True, capture_output=True, text=True).stdout
        steps = int(re.search(r"; (\d+) steps", out).group(1))
        assert "trained" in out and json.loads((run / "adapters/progress.json").read_text())["step"] == steps > 2, out
        (run / "adapters/progress.json").write_text(json.dumps({"step": 2}))
        out = subprocess.run(train, check=True, capture_output=True, text=True).stdout
        assert "resumed at step 2" in out and "trained" in out, out
        print(f"ok  train_pt.py: {steps} steps, saved, resumed from step 2 and finished", flush=True)
        subprocess.run([PY, HERE / "finish_pt.py", src, run, TOOLS, "q8_0"], check=True, capture_output=True)
        assert (run / "model.gguf").stat().st_size > 0 and (run / "mmproj.gguf").stat().st_size > 0
        print("ok  finish_pt.py: model.gguf and mmproj.gguf", flush=True)
        r = subprocess.run([PY, T / "vision/install.py", src, run, "hyperal-port-check", "Hyperal Port Check", "q8_0"], capture_output=True, text=True)
        subprocess.run(["ollama", "rm", "hyperal-port-check"], capture_output=True)
        assert r.returncode == 0, r.stdout[-1500:] + r.stderr[-1500:]
        print("ok  install.py took the two files: Ollama listed completion, tools and vision (test model removed)", flush=True)
        print("all checks passed")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def real():
    """Fast's eyes (IBM's projectors, 2560 wide) on real photos: MLX's eyes.py vs Transformers' Granite4Vision, float32."""
    vision = LAZY / "runs/hyperal-1.0-fast/base/vision"
    processor = AutoProcessor.from_pretrained(vision)
    pics = [Image.open(p).convert("RGB") for p in sorted((T / "images/coco").glob("*.jpg"))[:2]]
    for im in pics: im.thumbnail((train_pt.MAX_SIDE, train_pt.MAX_SIDE))
    enc = processor(text="<image>\n<image>\nhi", images=pics, return_tensors="np")
    eyes = Eyes.load(vision, mx.float32)
    want = [(l, np.array(f)) for l, f in eyes.features(enc["pixel_values"], enc["image_sizes"].tolist())]
    del eyes; mx.clear_cache()
    vcfg = json.loads((vision / "config.json").read_text())
    vcfg["text_config"] = {**vcfg["text_config"], "model_type": "granite4_vision_text", "architectures": None, "num_hidden_layers": 1,
                           "vocab_size": 128, "pad_token_id": None, "bos_token_id": None, "eos_token_id": None}
    cfg = Granite4VisionConfig(**{k: v for k, v in vcfg.items() if k not in ("architectures", "transformers_version")})
    model = Granite4VisionForConditionalGeneration._from_config(cfg, dtype=torch.float32).eval()
    w = {k.replace("model.vision_tower.vision_model.", "model.vision_tower.", 1): v.float() for k, v in load_file(vision / "eyes.safetensors").items()}
    missing, unexpected = model.load_state_dict(w, strict=False)
    assert not unexpected and all("language_model" in k or k == "lm_head.weight" for k in missing), (unexpected, missing[:5])
    with torch.no_grad():
        got = model.model.get_image_features(torch.from_numpy(enc["pixel_values"]), torch.from_numpy(enc["image_sizes"]),
                                             vision_feature_select_strategy="full").deepstack_features
    assert [l for l, _ in want] == [l for l, _ in got]
    print(f"{len(pics)} photos, {sum(f.shape[0] for _, f in want[:1])} image tokens, sizes {enc['image_sizes'].tolist()}")
    for (l, a), (_, b) in zip(want, got):
        close(f"image features for LLM layer {l}", a, torch.cat(list(b)).numpy(), 1e-3)


def split():
    tmp = Path(tempfile.mkdtemp(prefix="test_pt-split-"))
    try:
        hf = fake_hf(tmp)
        src = tmp / "model"
        subprocess.run([PY, HERE / "build_pt.py", hf["text"], hf["vision"], src, hf["old"]], check=True)
        encode = train_pt.Encoder(src)
        exs = examples()
        group = [exs[0], exs[3], exs[5], exs[7]]  # one photo, two photos, text, tools
        assert all(encode(e) is not None for e in group)
        rng = np.random.default_rng(1)
        values = {}

        def dora(device, dtype, spread_to=None):
            m = train_pt.load_model(src, "cpu" if spread_to else device, dtype)
            if spread_to: m = train_pt.spread(m, spread_to)
            peft = train_pt.add_dora(m, 1e-4)
            with torch.no_grad():  # the same A and nonzero B in every copy (PEFT draws A at random), so A gets gradients too
                for n, p in peft.named_parameters():
                    if "lora_A" in n or "lora_B" in n:
                        if n not in values: values[n] = torch.from_numpy(rng.normal(0, 0.02, p.shape).astype(np.float32))
                        p.copy_(values[n])
            return peft

        def grads(peft):
            inner = peft.base_model.model
            losses = []
            for e in group:
                loss = train_pt.loss_fn(inner, *encode(e)); loss.backward(); losses.append(loss.item())
            out = {n: p.grad.float().cpu().clone() for n, p in peft.named_parameters() if p.grad is not None}
            peft.zero_grad(set_to_none=True)
            return losses, out

        one = dora("cpu", torch.float32)
        l1, g1 = grads(one)
        size = sum(p.numel() * p.element_size() for p in one.parameters())
        two = dora("cpu", torch.float32, {"mps": int(size * 0.45), "cpu": size * 4})
        devices = set(two.base_model.model.hf_device_map.values())
        assert devices == {"mps", "cpu"}, devices
        l2, g2 = grads(two)
        close("split over MPS + CPU: losses", l1, l2, 1e-4)
        assert set(g1) == set(g2) and len(g1) > 100, (len(g1), len(g2))
        close(f"split over MPS + CPU: gradients of {len(g1)} weights", torch.cat([g1[k].ravel() for k in sorted(g1)]),
              torch.cat([g2[k].ravel() for k in sorted(g2)]), 1e-3)

        def step(peft, scaler):
            inner = peft.base_model.model
            lora = [p for n, p in peft.named_parameters() if p.requires_grad and "lora_" in n]
            eyes = list(train_pt.eyes_params(peft).values())
            before = torch.cat([p.detach().float().cpu().ravel() for p in lora + eyes])
            # Adam's first step is about lr * sign(gradient), which tiny noisy gradients flip; with v = 1 it's lr * 0.1 * gradient
            state = {p: (torch.zeros_like(p, dtype=torch.float32), torch.ones_like(p, dtype=torch.float32), p.detach().float()) for p in lora + eyes}
            loss = train_pt.train_step(inner, encode, group, lora, eyes, (1e-3, 1e-3), state, scaler)
            return loss, torch.cat([state[p][2].cpu().ravel() for p in lora + eyes]) - before  # the float32 copies: FP16 weights can't hold so small a step

        _, d32 = step(dora("cpu", torch.float32), None)
        half = dora("mps", torch.float16)
        scaler = {"scale": 1024.0, "good": 0}
        _, d16 = step(half, scaler)
        assert scaler == {"scale": 1024.0, "good": 1}, scaler
        close("FP16 with loss scaling (MPS): one step's update", d32, d16, 2e-2)
        scaler = {"scale": 2.0 ** 40, "good": 5}
        _, d = step(half, scaler)
        assert scaler == {"scale": 2.0 ** 39, "good": 0} and d.abs().max() == 0, (scaler, d.abs().max())
        print("ok  FP16 overflow: the step is skipped, nothing changes, the loss scale halves", flush=True)
        print("all checks passed", flush=True)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def tokens():
    """What the 1.0 run will chew through, measured on Fast's data (1.0 gets the same questions, 150 old-image chats not 60)."""
    tmp = Path(tempfile.mkdtemp(prefix="tokens-"))
    try:
        (tmp / "vision").symlink_to(LAZY / "runs/hyperal-1.0-fast/base/vision"); (tmp / "text").symlink_to(tmp / "vision")
        encode, rows = train_pt.Encoder(tmp), {}
        for f in ("training-1.txt", "training-1-tools.jsonl", "training-1-old-images.txt", "training-2.txt"):
            exs = train_pt.load_examples([FAST / f])
            es = [encode(e) for e in exs]
            ok = [e for e in es if e is not None]
            rows[f] = (len(exs), len(ok), sum(len(e[0]) for e in ok), sum(int(e[1].sum()) for e in ok))
            print(f"{f}: {rows[f][0]} examples, {len(exs) - len(ok)} too long, {rows[f][2]} tokens ({rows[f][2] / max(len(ok), 1):.0f} each), {rows[f][3]} answer tokens", flush=True)
        n = sum(r[1] for r in rows.values()); t = sum(r[2] for r in rows.values())
        old = rows["training-1-old-images.txt"]
        n1, t1 = n + old[1] * 1.5, t + old[2] * 1.5  # 150 old-image chats instead of 60
        print(f"Fast: {n} examples, {t} tokens. 1.0 (estimate): {n1:.0f} examples, {t1:.0f} tokens; trained on 90% twice = {1.8 * t1 / 1e6:.2f}M tokens")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    {"real": real, "tokens": tokens, "split": split}.get(sys.argv[1] if len(sys.argv) > 1 else "", tiny)()
