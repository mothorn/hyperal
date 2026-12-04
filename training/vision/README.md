# Granite with eyes: build, train, install

How Hyperal 1.0 Fast (Granite 4.2 3B) and Hyperal 1.0 (Granite 4.2 8B) are made. Everything runs in MLX on this Mac.
Models come from Ollama. Run it all with `zsh granite-pair.sh` (or `fast` / `full`). Each step skips itself when its
output exists. The log is `../../lazy-train/runs/granite-pair.log`.

| Step | Tool | What it does |
|---|---|---|
| Data | `../make_training2.py`, `../make_training1.py`, `../make_tools.py` | images answered by Ornith 1.5 9B (Fast; on Google Cloud runs, Kimi K3.1 Pro through Ollama Cloud); the site's promises answered by the model's own base; tool calls by the base |
| Build | `build.py` | Ollama's BF16 Granite GGUF → `text/` (bit-exact Hugging Face weights, llama.cpp's q/k permute undone) + `vision/` (IBM's Granite Vision 5.0 encoder and projectors) |
| Train | `train.py` (+ `eyes.py`) | DoRA, lazy-train's recipe (last 16 layers, rank 16, scale 4, lr 1e-4 cosine, ×4 accumulation, 2 passes, answers only), on a 4-bit copy, with image features injected the way Granite Vision does |
| Install | `install.py` | lazy-train's own merge, thinking off by default in the template, llama.cpp conversion with the deepstack map, the eyes as `--mmproj`, the facts prompt as SYSTEM, `ollama create`; refuses to finish without `tools` and `vision` |
| Test | `../test.py` | the site's promises, images, follow-ups, tool calls, thinking on and off; writes `../test-<name>.txt` |
| Look | `see.py` | ask the MLX model about an image (greedy), for spot checks |

## How the eyes are merged
- **Granite Vision 5.0 4B** = SigLIP2 encoder (27 layers, 1152 wide) + 8 window Q-Former projectors. Their output is added
  to the text model's hidden states at layers 0, 3, 6, 9 (4 vision layers) and 12, 15, 18, 21 (4 spatial offsets).
  Image token positions start at zero. `eyes.py` is that design in MLX.
- **Fast (3B):** Granite 4.2 3B has the same shape as Vision's own LLM (40 × 2560). IBM's projectors fit as they are
  and stay frozen. Before any training, Ollama and MLX both read the studio's site screenshots correctly with it.
- **1.0 (8B, 4096 wide):** IBM's Q-Former bodies are kept. Each projector's last layer and the image newline get a
  bridge: a least-squares map from the 3B's token embeddings to the 8B's (same 100k vocabulary), so they start in the
  8B's space. Training then tunes only those last layers (lr 1e-4) along with the DoRA.
- llama.cpp and Ollama already run this design: a `granite` text GGUF with `granite.deepstack_mapping`, plus a
  `granite4_vision` mmproj.

## Checked (1 Dec 2026)
- `build.py`: the rebuilt 3B gave the same greedy answer as Ollama's copy. The streaming build matched tensor for tensor.
- The merge with no training: Ollama answered "Conversations that think ahead" and "Hyper Audio" from the site screenshots, and so did MLX.
- `train.py` on 12 toy examples: peak 5.7 GB, ~6 s a step, held-back loss 3.1 → 0.008.
- `install.py` end to end: the model went into Ollama with completion, tools, vision and thinking.
- At full size (Fast, 1-2 Dec): ~950 examples, ~475 steps, ~21 s a step, peak 6.9 GB, held-back loss 1.38 → 0.92; 19/21 checks.
- `test.py` ran all its checks against that toy model. It was trained on 12 parroting examples, so its answers mean nothing.

## Lessons
- **Check what the base writes** (1 Dec): Granite 3B, under the long style prompt, answered some translation requests in English and some math wrongly, and Fast learned both (17/21). Translation and math are now answered with the facts prompt alone and judged by Ornith 1.5 9B (thinking on); 10 wrong answers were dropped and Fast scored 19/21.
- **Don't patch a trained model** (1 Dec): continuing from Fast's finished adapters on 31 new examples plus 240 replayed ones (lr back up to 1e-4) fixed the new skill but broke translation, math and a screenshot (held-back loss 0.54 → 0.74). Retrain from scratch with the new examples in the mix instead.
- **One model in memory at a time** (1 Dec): Ollama loading the 17 GB BF16 8B on this 16 GB Mac froze it and the watchdog restarted it. `../ollama.py` now unloads other models and refuses anything over 11 GB; `train.py` caps MLX at the GPU's recommended working set.

## Not checked yet
- The bridge on the real 8B, and how long the 8B takes to train.
- Video: there's no clip data yet, so it's frames as images only.
