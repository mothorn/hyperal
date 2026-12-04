"""Ask an MLX Granite + eyes model about images (greedy). python see.py <model dir with text/ and vision/> "<question>" image..."""
import sys, time
import mlx.core as mx
from mlx_lm import load
from transformers import AutoProcessor
sys.path.insert(0, __file__.rsplit("/", 1)[0])
from eyes import Eyes, forward

def answer(model, tok, eyes, processor, question, images, system=None, max_tokens=80):
    from PIL import Image
    pics = [Image.open(p).convert("RGB") for p in images]
    for p in pics: p.thumbnail((768, 768))
    msgs = ([{"role": "system", "content": system}] if system else []) + [{"role": "user", "content": "<image>\n" * len(pics) + question}]
    text = tok.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True, enable_thinking=False)
    ids, adds = eyes.prepare(processor, text, pics, eyes.cfg["image_token_index"])
    out = []
    for _ in range(max_tokens):  # no cache: fine for short checks
        nxt = mx.argmax(forward(model, ids, adds, eyes.cfg["image_token_index"])[0, -1]).item()
        if nxt == tok.eos_token_id: break
        out.append(nxt)
        ids = mx.concatenate([ids, mx.array([[nxt]])], axis=1)
        adds = {k: mx.concatenate([v, mx.zeros((1, 1, v.shape[-1]), v.dtype)], axis=1) for k, v in adds.items()}
    return tok.decode(out)

if __name__ == "__main__":
    d = sys.argv[1]
    model, tok = load(f"{d}/text")
    eyes, processor = Eyes.load(f"{d}/vision", mx.bfloat16), AutoProcessor.from_pretrained(f"{d}/vision")
    t = time.time(); print(answer(model, tok, eyes, processor, sys.argv[2], sys.argv[3:])); print(f"({time.time() - t:.0f} s)")
