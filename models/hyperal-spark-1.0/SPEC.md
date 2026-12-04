# Hyperal Spark 1.0

Model ID: `hyperal-spark-1.0:126b` (site label "Hyperal Spark 1.0")

Spark is the main Hyperal. It covers everyday questions, writing, research, math, translation, summaries, ideas, images and screenshots, and video: everything the studio's site promises. "126b" is the product name (base 26B + 100); the model card states the real counts.

## Base
The base is `thinkingmachines/Inkling-2-Mini` (Ollama `inkling-2-mini`). I checked it on Hugging Face on 1 Dec 2026 and again on 2 Dec; it was updated there on 30 Nov. It has 26.4B parameters in an MoE: 24 layers, with the middle 12 run three times per token, and 128 experts with 8 per token, so 3.4B are active (5.4B counting the three passes). It takes text + image input, has a 1M-token context and is Apache 2.0. It ships in NVFP4 + MXFP8 (~20 GB), the precision it was trained in, so that counts as "uncompressed" for it.

## Video
Video isn't a native input. The card lists text and images; video was only in its training data. Spark gets video by turning a clip into frames (for example 1 per second, up to the context budget) sent as images in order, and I train it on video-frame questions so it reads them as one clip. The site would need to send the frames.

## Runs on
The Mac Studio, at release precision (~20 GB), or as the merged BF16 (~53 GB) if re-quantizing after DoRA loses quality.

## Training: DoRA
1. The stack comes first. MLX can't train it (mlx-lm has no Inkling), and NVFP4 is NVIDIA's format, so DoRA needs a BF16 copy (~53 GB). Transformers 5.24.0 has `Inkling2LoopForConditionalGeneration` built in (I checked on 2 Dec), so PyTorch + PEFT on GPUs is the route; TPUs would need a JAX port. Thinking Machines' Tinker also fine-tunes it with LoRA; I still need to check whether it does DoRA. Before pricing, I'll check that PEFT's DoRA reaches Inkling's expert layers.
2. The data is in `../../training/hyperal-spark-1.0/`: `training-1.txt` from the site's own words (identity, promises, voice; `../README.md`), and `training-2.txt` distilled from a free open teacher (`../README.md`, "The teacher"), including messages with 2 or 3 photos. Images and video come from open licensed sets (COCO 2017, DOCCI, TextCaps, VQAv2; CC BY 4.0).
3. DoRA starts at the last 16 layers, rank 16, scale 4, and goes bigger only while held-back tests stay good. Then DPO trains identity.
4. The build merges the DoRA, then makes an Ollama/llama.cpp GGUF + `--mmproj` (llama.cpp converts Inkling 2 Mini) and safetensors for Hugging Face.

## Tests
Spark takes the site-promise tests (`../README.md`), an everyday set, image, screenshot and video tests, and exam v2's coding part. It must beat untrained Inkling 2 Mini, or it doesn't ship.

## Cost
The cost is TPU or GPU time, and I price it before each step. A BF16 Inkling plus training state fits a few Trillium (32 GB) or one or two v5p (95 GB) chips.
