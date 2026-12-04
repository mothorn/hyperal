"""Granite Vision's eyes in MLX: the SigLIP2 image encoder and the window Q-Former projectors, plus how their output
goes into a Granite text model (MLX's own `granite`), matching transformers' Granite4VisionForConditionalGeneration.

    eyes = Eyes.load(vision_dir)                      # vision_dir from build.py
    ids, adds = eyes.prepare(processor, text, images) # token ids with image tokens expanded, {llm_layer: (1, L, H) addend}
    logits = forward(text_model, ids, adds)
"""
import json
from fractions import Fraction
from pathlib import Path
import mlx.core as mx
import mlx.nn as nn
import numpy as np
from mlx_lm.models.base import create_attention_mask
from transformers.image_processing_utils import select_best_resolution


def attention(q, k, v, heads):
    B, Lq, D = q.shape
    split = lambda x: x.reshape(B, x.shape[1], heads, D // heads).transpose(0, 2, 1, 3)
    o = mx.fast.scaled_dot_product_attention(split(q), split(k), split(v), scale=(D // heads) ** -0.5)
    return o.transpose(0, 2, 1, 3).reshape(B, Lq, D)


class SelfAttn(nn.Module):
    def __init__(self, d, heads):
        super().__init__()
        self.heads = heads
        self.q_proj, self.k_proj, self.v_proj, self.out_proj = (nn.Linear(d, d) for _ in range(4))

    def __call__(self, x):
        return self.out_proj(attention(self.q_proj(x), self.k_proj(x), self.v_proj(x), self.heads))


class MLP(nn.Module):
    def __init__(self, d, hidden):
        super().__init__()
        self.fc1, self.fc2 = nn.Linear(d, hidden), nn.Linear(hidden, d)

    def __call__(self, x):
        return self.fc2(nn.gelu_approx(self.fc1(x)))  # gelu_pytorch_tanh


class EncoderLayer(nn.Module):
    def __init__(self, c):
        super().__init__()
        d = c["hidden_size"]
        self.layer_norm1, self.layer_norm2 = nn.LayerNorm(d, eps=c["layer_norm_eps"]), nn.LayerNorm(d, eps=c["layer_norm_eps"])
        self.self_attn, self.mlp = SelfAttn(d, c["num_attention_heads"]), MLP(d, c["intermediate_size"])

    def __call__(self, x):
        x = x + self.self_attn(self.layer_norm1(x))
        return x + self.mlp(self.layer_norm2(x))


class Embeddings(nn.Module):
    def __init__(self, c):
        super().__init__()
        p = c["patch_size"]
        self.patch_embedding = nn.Conv2d(3, c["hidden_size"], p, stride=p)
        self.position_embedding = nn.Embedding((c["image_size"] // p) ** 2, c["hidden_size"])

    def __call__(self, pixels):  # (N, H, W, 3)
        x = self.patch_embedding(pixels)
        x = x.reshape(x.shape[0], -1, x.shape[-1])
        return x + self.position_embedding.weight


class Encoder(nn.Module):
    def __init__(self, c):
        super().__init__()
        self.layers = [EncoderLayer(c) for _ in range(c["num_hidden_layers"])]


class VisionModel(nn.Module):
    def __init__(self, c):
        super().__init__()
        self.embeddings, self.encoder = Embeddings(c), Encoder(c)
        self.post_layernorm = nn.LayerNorm(c["hidden_size"], eps=c["layer_norm_eps"])  # unused: features come from hidden states

    def __call__(self, pixels):
        hs = [self.embeddings(pixels)]
        for layer in self.encoder.layers:
            hs.append(layer(hs[-1]))
        return hs


class VisionTower(nn.Module):
    def __init__(self, c):
        super().__init__()
        self.vision_model = VisionModel(c)


class QKV(nn.Module):
    def __init__(self, d, enc):
        super().__init__()
        self.query, self.key, self.value = nn.Linear(d, d), nn.Linear(enc, d), nn.Linear(enc, d)


class DenseNorm(nn.Module):
    def __init__(self, d_in, d, eps):
        super().__init__()
        self.dense, self.LayerNorm = nn.Linear(d_in, d), nn.LayerNorm(d, eps=eps)

    def __call__(self, x, residual):
        return self.LayerNorm(self.dense(x) + residual)


class QAttention(nn.Module):
    def __init__(self, d, enc, eps):
        super().__init__()
        self.attention, self.output = QKV(d, enc), DenseNorm(d, d, eps)


class Dense(nn.Module):
    def __init__(self, d_in, d):
        super().__init__()
        self.dense = nn.Linear(d_in, d)


class QFormerLayer(nn.Module):  # BLIP-2 Q-Former layer, queries only, with cross-attention
    def __init__(self, c):
        super().__init__()
        d, enc, eps = c["hidden_size"], c["encoder_hidden_size"], c["layer_norm_eps"]
        self.heads = c["num_attention_heads"]
        self.attention, self.crossattention = QAttention(d, d, eps), QAttention(d, enc, eps)
        self.intermediate_query, self.output_query = Dense(d, c["intermediate_size"]), DenseNorm(c["intermediate_size"], d, eps)

    def __call__(self, x, enc):
        a = self.attention.attention
        x = self.attention.output(attention(a.query(x), a.key(x), a.value(x), self.heads), x)
        a = self.crossattention.attention
        x = self.crossattention.output(attention(a.query(x), a.key(enc), a.value(enc), self.heads), x)
        return self.output_query(nn.gelu(self.intermediate_query.dense(x)), x)


class QFormerEncoder(nn.Module):
    def __init__(self, c):
        super().__init__()
        self.layer = [QFormerLayer(c) for _ in range(c["num_hidden_layers"])]


class QFormer(nn.Module):
    def __init__(self, c):
        super().__init__()
        self.layernorm = nn.LayerNorm(c["hidden_size"], eps=c["layer_norm_eps"])
        self.encoder = QFormerEncoder(c)

    def __call__(self, queries, enc):
        x = self.layernorm(queries)
        for layer in self.encoder.layer:
            x = layer(x, enc)
        return x


def windows(x, side, w):  # (B, side*side, C) -> (B*n*n, w*w, C)
    B, _, C = x.shape
    n = side // w
    return x.reshape(B, n, w, n, w, C).transpose(0, 1, 3, 2, 4, 5).reshape(B * n * n, w * w, C)


def unwindows(x, n, w):  # inverse of windows
    C = x.shape[-1]
    B = x.shape[0] // (n * n)
    return x.reshape(B, n, n, w, w, C).transpose(0, 1, 3, 2, 4, 5).reshape(B, n * w * n * w, C)


class Downsampler(nn.Module):
    def __init__(self, cfg, offset=None):
        super().__init__()
        v = cfg["vision_config"]
        self.offset = offset
        self.side = v["image_size"] // v["patch_size"]
        self.q_side, self.w_side = (int(s) for s in cfg["downsample_rate"].split("/"))
        self.rate = Fraction(cfg["downsample_rate"])
        d = v["hidden_size"]
        self.norm = nn.LayerNorm(d, eps=1e-6)
        self.query = mx.zeros((1, self.q_side ** 2, d))
        self.image_positions = mx.zeros((1, self.w_side ** 2, d))
        self.qformer = QFormer(cfg["qformer_config"])
        self.out_linear = nn.Linear(d, cfg["text_config"]["hidden_size"])

    def __call__(self, x):
        B, _, C = x.shape
        n = self.side // self.w_side
        x = self.norm(x)
        grid = x.reshape(B, self.side, self.side, C)
        if self.offset is None:  # area interpolation by an integer factor = average pooling
            f = int(1 / self.rate)
            small = grid.reshape(B, self.side // f, f, self.side // f, f, C).mean(axis=(2, 4))
        else:
            dh, dw = [(0, 0), (0, 1), (1, 0), (1, 1)][self.offset]
            small = grid.reshape(B, self.side // 2, 2, self.side // 2, 2, C)[:, :, dh, :, dw, :]
        small = small.reshape(B, -1, C)
        q = self.query + windows(small, n * self.q_side, self.q_side)
        out = self.qformer(q, windows(x, self.side, self.w_side) + self.image_positions)
        return self.out_linear(mx.stop_gradient(unwindows(out, n, self.q_side)))  # only out_linear ever trains


class Eyes(nn.Module):
    def __init__(self, cfg):
        super().__init__()
        self.cfg = cfg
        self.vision_tower = VisionTower(cfg["vision_config"])
        self.layerwise_projectors = [Downsampler(cfg) for _ in cfg["deepstack_layer_map"]]
        self.spatial_projectors = [Downsampler(cfg, i) for i in range(len(cfg["spatial_target_layers"]))]
        self.image_newline = mx.zeros((cfg["text_config"]["hidden_size"],))

    @classmethod
    def load(cls, vision_dir, dtype=mx.float32):
        vision_dir = Path(vision_dir)
        eyes = cls(json.loads((vision_dir / "config.json").read_text()))
        w = {k.removeprefix("model."): v for k, v in mx.load(str(vision_dir / "eyes.safetensors")).items() if ".head." not in k}  # SigLIP's pooling head: unused
        w = {k: (v.transpose(0, 2, 3, 1) if k.endswith("patch_embedding.weight") else v).astype(dtype) for k, v in w.items()}
        eyes.load_weights(list(w.items()))  # strict: build.py always writes a complete set (bridged when the text width differs)
        return eyes

    def features(self, pixels, image_sizes):
        """pixels: (n_images, max_patches, 3, S, S) from the processor; -> list of (llm_layer, (n_tokens, H))."""
        cfg, S = self.cfg, self.cfg["vision_config"]["image_size"]
        counts = [len(range(0, h, S)) * len(range(0, w, S)) + 1 for h, w in (select_best_resolution(tuple(s), cfg["image_grid_pinpoints"]) for s in image_sizes)]
        px = mx.concatenate([mx.array(pixels[i, :c]) for i, c in enumerate(counts)]).transpose(0, 2, 3, 1).astype(self.image_newline.dtype)
        hs = [mx.stop_gradient(h) for h in self.vision_tower.vision_model(px)]
        jobs = [(hs[v], llm, p) for (v, llm), p in zip(cfg["deepstack_layer_map"], self.layerwise_projectors)]
        jobs += [(hs[cfg["spatial_vision_layer"]], llm, p) for llm, p in zip(cfg["spatial_target_layers"], self.spatial_projectors)]
        out = []
        for x, llm, proj in jobs:
            y, start, packed = proj(x), 0, []
            for c, size in zip(counts, image_sizes):
                packed.append(self.pack(y[start:start + c], size)); start += c
            out.append((llm % cfg["text_config"]["num_hidden_layers"], mx.concatenate(packed)))
        return out

    def pack(self, f, size):
        """(patches, tokens, H) -> (n, H): base view, then the tiles laid out, unpadded, a newline after each row."""
        base, nl = f[0], self.image_newline
        if f.shape[0] == 1:
            return mx.concatenate([base, nl[None]])
        S, cfg = self.cfg["vision_config"]["image_size"], self.cfg
        gh, gw = (x // S for x in select_best_resolution(tuple(size), cfg["image_grid_pinpoints"]))
        side = int((S // cfg["vision_config"]["patch_size"]) * Fraction(cfg["downsample_rate"]))
        H = f.shape[-1]
        t = f[1:].reshape(gh, gw, side, side, H).transpose(4, 0, 2, 1, 3).reshape(H, gh * side, gw * side)
        oh, ow = (int(v) for v in size)
        ch, cw = t.shape[1:]
        if ow / oh > cw / ch:
            nh = int(round(oh * (cw / ow), 7)); pad = (ch - nh) // 2; t = t[:, pad:ch - pad, :]
        else:
            nw = int(round(ow * (ch / oh), 7)); pad = (cw - nw) // 2; t = t[:, :, pad:cw - pad]
        t = mx.concatenate([t, mx.broadcast_to(nl[:, None, None], (H, t.shape[1], 1))], axis=2)
        return mx.concatenate([base, t.reshape(H, -1).T])

    def prepare(self, processor, text, images, image_id):
        """Token ids (1, L) with image tokens expanded, and {llm_layer: (1, L, H) addend} for the text model."""
        enc = processor(text=text, images=images or None, return_tensors="np")
        ids = mx.array(enc["input_ids"])
        if not images:
            return ids, {}
        pos = np.nonzero(enc["input_ids"][0] == image_id)[0]
        adds = {}
        for layer, f in self.features(enc["pixel_values"], enc["image_sizes"].tolist()):
            assert f.shape[0] == len(pos), (f.shape, len(pos))
            dense = mx.zeros((ids.shape[1], f.shape[1]), dtype=f.dtype)
            dense[mx.array(pos)] = f
            adds[layer] = dense[None]
        return ids, adds


def forward(model, ids, adds, image_id, positions=None):
    """Granite text model with image features: image token embeddings are zeroed, features are added before their layer.
    positions: only return logits there (training needs them at answer tokens only)."""
    lm = model.model
    h = lm.embed_tokens(ids) * lm.embedding_multiplier
    if adds:
        h = mx.where((ids == image_id)[..., None], 0, h)
    mask = create_attention_mask(h, None)
    for i, layer in enumerate(lm.layers):
        if i in adds:
            h = h + adds[i].astype(h.dtype)
        h = layer(h, mask, cache=None)
    h = lm.norm(h if positions is None else h[:, positions])
    out = lm.embed_tokens.as_linear(h) if model.args.tie_word_embeddings else model.lm_head(h)
    return out / model.logits_scaling
