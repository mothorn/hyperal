"""Make the model folder train_pt.py takes (text/, vision/) from Hugging Face downloads: ../vision/build.py's output,
without MLX or a GGUF.

python build_pt.py <granite-4.2 dir> <granite vision dir> <out dir> [<granite dir the eyes were made for>]
- out/text: the Granite 4.2 folder (weights linked, not copied); the tokenizer's free slot 100266 becomes "<image>".
- out/vision: Granite Vision's config (with this text model's config inside), processor files and eyes.safetensors (encoder +
  projectors). For a text model of another width, IBM's projectors are bridged as build.py does it: a least-squares map
  from the old model's token embeddings to the new one's goes after each projector's out_linear and the image newline.
"""
import json, shutil, sys
from pathlib import Path
import numpy as np
import torch
from safetensors import safe_open
from safetensors.torch import load_file, save_file

IMAGE_ID = 100266


def embeddings(model_dir):
    for f in sorted(Path(model_dir).glob("*.safetensors")):
        with safe_open(f, "pt") as s:
            if "model.embed_tokens.weight" in s.keys(): return s.get_tensor("model.embed_tokens.weight").float().numpy()
    sys.exit(f"no model.embed_tokens.weight in {model_dir}")


def bridge(old, new):
    """(old width, new width) least-squares map, ridge as in build.py; prints how much of held-out tokens it explains."""
    rng = np.random.default_rng(0); held = rng.random(len(old)) < 0.05
    a, b = old[~held], new[~held]
    gram = (a.T @ a).astype(np.float64)
    M = np.linalg.solve(gram + 1e-3 * np.trace(gram) / len(gram) * np.eye(len(gram)), (a.T @ b).astype(np.float64))
    err = new[held] - old[held] @ M
    print(f"bridge {M.shape}: explains {1 - (err ** 2).sum() / ((new[held] - new[held].mean(0)) ** 2).sum():.1%} of held-out tokens' embeddings")
    return M


def main():
    text_src, eyes_src, out = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
    tcfg = json.loads((text_src / "config.json").read_text())
    vcfg = json.loads((eyes_src / "config.json").read_text())
    (out / "text").mkdir(parents=True, exist_ok=True); (out / "vision").mkdir(exist_ok=True)
    for f in text_src.glob("*.safetensors"):
        (out / "text" / f.name).unlink(missing_ok=True); (out / "text" / f.name).symlink_to(f.resolve())
    for f in ("model.safetensors.index.json", "config.json"):
        if (text_src / f).exists(): shutil.copy(text_src / f, out / "text" / f)

    eyes = {}
    for f in sorted(eyes_src.glob("*.safetensors")):
        for k, v in load_file(f).items():
            if (k.startswith("model.vision_tower") and ".head." not in k) or k == "model.image_newline" or "_projectors." in k:
                eyes[k] = v
    bridged = tcfg["hidden_size"] != eyes["model.image_newline"].shape[0]
    if bridged:
        Mt = torch.from_numpy(bridge(embeddings(sys.argv[4]), embeddings(text_src)).T.astype(np.float32))
        for k in [k for k in eyes if k.endswith("out_linear.weight") or k.endswith("out_linear.bias") or k == "model.image_newline"]:
            eyes[k] = (Mt @ eyes[k].float()).to(torch.bfloat16)
    save_file({k: v.contiguous() for k, v in eyes.items()}, out / "vision/eyes.safetensors", metadata={"format": "pt"})
    vcfg["text_config"] = {**tcfg, "architectures": None}
    vcfg["tie_word_embeddings"] = tcfg.get("tie_word_embeddings", False)
    vcfg["image_token_index"] = IMAGE_ID
    (out / "vision/config.json").write_text(json.dumps(vcfg, indent=2))

    tok = json.loads((text_src / "tokenizer.json").read_text())
    for a in tok["added_tokens"]:
        if a["id"] == IMAGE_ID: a["content"] = "<image>"
    vocab = tok["model"]["vocab"]
    for k in [k for k, v in vocab.items() if v == IMAGE_ID]: del vocab[k]
    vocab["<image>"] = IMAGE_ID
    tc = json.loads((text_src / "tokenizer_config.json").read_text())
    for k, v in tc.get("added_tokens_decoder", {}).items():
        if int(k) == IMAGE_ID: v["content"] = "<image>"
    for d in ("text", "vision"):
        (out / d / "tokenizer.json").write_text(json.dumps(tok, ensure_ascii=False))
        (out / d / "tokenizer_config.json").write_text(json.dumps(tc, indent=2, ensure_ascii=False))
        for f in ("generation_config.json", "special_tokens_map.json", "chat_template.jinja"):
            if (text_src / f).exists(): shutil.copy(text_src / f, out / d / f)
    shutil.copy(eyes_src / "processor_config.json", out / "vision/processor_config.json")
    print(f"eyes: {len(eyes)} tensors, projectors {'bridged' if bridged else 'kept'} -> {out}")


if __name__ == "__main__":
    main()
