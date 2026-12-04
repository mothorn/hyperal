"""Split a Granite 4.2 text model + Granite Vision 5.0's eyes into two folders the MLX tools use.

python build.py <llama.cpp dir> <text.gguf> <granite-4.2 files dir> <eyes source> <out dir> [<text dir the eyes were built for>]
- out/text: a Hugging Face `GraniteForCausalLM` folder (MLX loads it, llama.cpp converts it). Weights come from
  Ollama's BF16 GGUF with llama.cpp's q/k permute undone, so they're bit-exact. The tokenizer's free slot 100266
  becomes "<image>", Granite Vision's image token.
- out/vision: Granite Vision's config (with this text model's config inside), processor files and `eyes.safetensors`
  (encoder + projectors). For a text model of another width, IBM's projectors are kept and bridged: a linear map from
  the old model's token embeddings to the new one's (least squares over the shared vocabulary) is put after each
  projector's out_linear and the image newline, so the eyes start out speaking the new model's language.
<eyes source>: a folder with Granite Vision's config.json, processor_config.json and either its safetensors or an
earlier build's eyes.safetensors.
"""
import json, shutil, sys
from pathlib import Path
import mlx.core as mx
import numpy as np

tools, gguf_path, text_src, eyes_src, out = sys.argv[1], sys.argv[2], Path(sys.argv[3]), Path(sys.argv[4]), Path(sys.argv[5])
sys.path.insert(0, tools + "/gguf-py")
import gguf

IMAGE_ID = 100266
tcfg = json.loads((text_src / "config.json").read_text())
vcfg = json.loads((eyes_src / "config.json").read_text())
nh, nkv = tcfg["num_attention_heads"], tcfg["num_key_value_heads"]

def unpermute(w, n):  # inverse of llama.cpp's LlamaModel.permute
    return w.reshape(n, w.shape[0] // n // 2, 2, *w.shape[1:]).swapaxes(1, 2).reshape(w.shape)

NAMES = {"token_embd": "embed_tokens", "output_norm": "norm", "attn_q": "self_attn.q_proj", "attn_k": "self_attn.k_proj",
         "attn_v": "self_attn.v_proj", "attn_output": "self_attn.o_proj", "ffn_gate": "mlp.gate_proj", "ffn_up": "mlp.up_proj",
         "ffn_down": "mlp.down_proj", "attn_norm": "input_layernorm", "ffn_norm": "post_attention_layernorm"}
def bf16(w):  # GGUF keeps norms as F32; they were BF16 in the release, so cutting the low bits is exact
    return w if w.dtype == np.uint16 else (np.ascontiguousarray(w, np.float32).view(np.uint32) >> 16).astype(np.uint16)

def hf_name(gname):
    p = gname.split(".")
    if p[0] == "blk": return f"model.layers.{p[1]}.{NAMES[p[2]]}.weight"
    return "lm_head.weight" if p[0] == "output" else f"model.{NAMES[p[0]]}.weight"

def tensor(t):
    shape = [int(x) for x in reversed(t.shape)]
    if t.tensor_type == gguf.GGMLQuantizationType.BF16: w = np.asarray(t.data).view(np.uint16).reshape(shape)
    elif t.tensor_type == gguf.GGMLQuantizationType.F32: w = np.asarray(t.data, dtype=np.float32).reshape(shape)
    else: sys.exit(f"{t.name} is {t.tensor_type.name}: use the uncompressed (-bf16) model")
    p = t.name.split(".")
    if p[0] == "blk" and p[2] in ("attn_q", "attn_k"): w = unpermute(w, nh if p[2] == "attn_q" else nkv)
    return bf16(w)

# stream the text weights straight into one safetensors file, so an 8B never has to fit in memory
(out / "text").mkdir(parents=True, exist_ok=True); (out / "vision").mkdir(exist_ok=True)
reader = gguf.GGUFReader(gguf_path)
header, offset = {"__metadata__": {"format": "pt"}}, 0
for t in reader.tensors:
    shape = [int(x) for x in reversed(t.shape)]
    size = int(np.prod(shape)) * 2
    header[hf_name(t.name)] = {"dtype": "BF16", "shape": shape, "data_offsets": [offset, offset + size]}; offset += size
blob = json.dumps(header).encode(); blob += b" " * (-len(blob) % 8)
with open(out / "text/model.safetensors", "wb") as f:
    f.write(len(blob).to_bytes(8, "little")); f.write(blob)
    for t in reader.tensors:
        f.write(np.ascontiguousarray(tensor(t)).tobytes())
embed = next(t for t in reader.tensors if t.name == "token_embd.weight")

eyes = {}
for f in sorted(eyes_src.glob("*.safetensors")):
    for k, v in mx.load(str(f)).items():
        if (k.startswith("model.vision_tower") and ".head." not in k) or k == "model.image_newline" or "_projectors." in k:
            eyes[k] = v
same_width = tcfg["hidden_size"] == eyes["model.image_newline"].shape[0]
if not same_width:
    old = np.array(mx.load(str(Path(sys.argv[6]) / "model.safetensors"))["model.embed_tokens.weight"].astype(mx.float32))
    new = (tensor(embed).astype(np.uint32) << 16).view(np.float32)
    rng = np.random.default_rng(0); held = rng.random(len(old)) < 0.05
    a, b = old[~held], new[~held]
    gram = (a.T @ a).astype(np.float64)
    M = np.linalg.solve(gram + 1e-3 * np.trace(gram) / len(gram) * np.eye(len(gram)), (a.T @ b).astype(np.float64))  # (old width, new width)
    del a, b
    err = new[held] - old[held] @ M
    print(f"bridge {M.shape}: explains {1 - (err ** 2).sum() / ((new[held] - new[held].mean(0)) ** 2).sum():.1%} of held-out tokens' embeddings")
    Mt = mx.array(M.T.astype(np.float32))
    for k in [k for k in eyes if k.endswith("out_linear.weight") or k.endswith("out_linear.bias") or k == "model.image_newline"]:
        eyes[k] = (Mt @ eyes[k].astype(mx.float32)).astype(mx.bfloat16)

mx.save_safetensors(str(out / "vision/eyes.safetensors"), eyes)
(out / "text/config.json").write_text(json.dumps(tcfg, indent=2))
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
print(f"text: {len(reader.tensors)} tensors; eyes: {len(eyes)} tensors, projectors {'kept' if same_width else 'bridged'} -> {out}")
