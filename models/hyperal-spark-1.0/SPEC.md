# Hyperal Spark 1.0

Model ID: `hyperal-spark-1.0:126b` (site label "Hyperal Spark 1.0")

The main Hyperal: everyday questions, writing, research, math, translation, summaries, ideas, images and screenshots, and video, everything the studio's site promises. "126b" is the product name (base 26B + 100); the model card states the real counts.

## Base
`thinkingmachines/Inkling-2-Mini` (checked on Hugging Face 1 Dec 2026 and again 2 Dec, updated there 30 Nov; Ollama `inkling-2-mini`): 26.4B parameters, MoE (24 layers, the middle 12 run three times per token; 128 experts with 8 per token; 3.4B active, 5.4B counting the three passes), text + image input, 1M-token context, Apache 2.0. It ships in NVFP4 + MXFP8 (~20 GB), the precision it was trained in, so that is "uncompressed" for it.

## Video
Not a native input: the card lists text and images (video was only in its training data). Spark gets video by turning a clip into frames (for example 1 per second, up to the context budget) sent as images in order, and training on video-frame questions so it reads them as one clip. The site would need to send the frames.

## Runs on
The Studio: release precision (~20 GB), or the merged BF16 (~53 GB) if re-quantizing after DoRA loses quality.

## Training: DoRA
1. **Stack first:** MLX can't train it (mlx-lm has no Inkling), and NVFP4 is NVIDIA's format, so DoRA needs a BF16 copy (~53 GB). Transformers 5.24.0 has `Inkling2LoopForConditionalGeneration` built in (checked 2 Dec), so PyTorch + PEFT on GPUs is the route; TPUs would need a JAX port. Thinking Machines' Tinker also fine-tunes it (LoRA; check DoRA). Before pricing, check that PEFT's DoRA reaches Inkling's expert layers.
2. **Data** (`../../training/hyperal-spark-1.0/`): `training-1.txt` from the site's own words (identity, promises, voice; `../README.md`), and `training-2.txt` distilled from Kimi K3.1 Pro on Ollama Cloud (Aarav, 2 Dec; `../README.md`, "The teacher"), with 2-3-photo messages too. Images and video: open licensed sets (COCO 2017, DOCCI, TextCaps, VQAv2; CC BY 4.0).
3. DoRA (start at last 16 layers, rank 16, scale 4; go bigger only while held-back tests stay good), then DPO for identity.
4. Build: merge the DoRA; Ollama/llama.cpp GGUF + `--mmproj` (llama.cpp converts Inkling 2 Mini); safetensors for Hugging Face.

## Tests
The site-promise tests (`../README.md`), an everyday set, image, screenshot and video tests, and exam v2's coding part. It must beat untrained Inkling 2 Mini, or it doesn't ship.

## Cost
TPU or GPU time, priced before each step. A BF16 Inkling plus training state fits a few Trillium (32 GB) or one or two v5p (95 GB) chips.
