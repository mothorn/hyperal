# Hyperal Spark 1.0

Model ID: `hyperal-spark-1.0:135b` (site label "Hyperal Spark 1.0")

Spark is the main Hyperal. It covers everyday questions, writing, research, math, translation, summaries, ideas, images and screenshots, and video: everything the studio's site promises. "135b" is the product name (base 35B + 100); the model card states the real counts.

## Base
The base is `Qwen/Qwen4-35B-A3B` (Ollama `qwen4:35b-a3b`), released by Alibaba in December 2026 (on Ollama since 3 Dec) under Apache 2.0. I switched to it from Inkling 2 Mini on 4 Dec, because Qwen's own chart puts it ahead of Inkling 2 Mini on 11 of 12 benchmarks and level on the last (GPQA, 86.9 each): DeepSWE 61.8 vs 48.2, Terminal-Bench 4.1 21.2 vs 5.6, NL2Repo 51.7 vs 41.8, APEX-Agents 59.0 vs 50.9, Work360 42.9 vs 30.4, Chartography 27.8 vs 22.1 and VideoIndex 52.9 vs 44.0. Qwen chose those benchmarks, and the chart leaves out the screen and document tests where Inkling led (ScreenSpot Pro, OmniDocBench), so I'll run my own side-by-side before training.

It is an MoE with 35B parameters and 3B active per token (40 layers, 256 experts with 8 per token plus a shared one; 30 Gated DeltaNet layers and 10 sparse-attention layers), plus a 20B n-gram embedding and a 2B multi-token-prediction layer, for 57B in the checkpoint (`qwen4_moe`, `Qwen4MoeForConditionalGeneration`). It takes text, images and video natively, has a 1M-token context, and does tool calls and thinking at four levels (`xhigh`, `high` by default, `low`, `off`). I checked all of this on Hugging Face and Ollama on 4 Dec.

## Runs on
The Mac Studio in BF16 (~114 GB; Ollama `qwen4:35b-a3b-bf16`, also as MLX `qwen4:35b-a3b-mlx-bf16`).

## Training: DoRA
1. The stack comes first. The config was written by Transformers 5.26.0.dev0, so the released 5.24.0 may not load it yet. Qwen names mlx-vlm and llama.cpp as supported; mlx-lm isn't named. Before pricing, I'll check that PEFT's DoRA reaches the expert layers and the Gated DeltaNet layers, and whether the n-gram embedding should stay frozen.
2. The data is in `../../training/hyperal-spark-1.0/`: `training-1.txt` from the site's own words (identity, promises, voice; `../README.md`), and `training-2.txt` distilled from a free open teacher (`../README.md`, "The teacher"), including messages with 2 or 3 photos. Images and video come from open licensed sets (COCO 2017, DOCCI, TextCaps, VQAv2; CC BY 4.0).
3. DoRA starts at the last 16 layers, rank 16, scale 4, and goes bigger only while held-back tests stay good. Then DPO trains identity.
4. The build merges the DoRA, then makes an Ollama/llama.cpp GGUF + `--mmproj` and safetensors for Hugging Face.

## Tests
Spark takes the site-promise tests (`../README.md`), an everyday set, image, screenshot and video tests, and [NoCap Bench](https://github.com/mothorn/nocap-bench). It must beat untrained Qwen4 35B-A3B, or it doesn't ship.

## Cost
The cost is TPU or GPU time, and I price it before each step. The BF16 checkpoint is ~114 GB, about twice Inkling's, so it needs two v5p (95 GB) chips or one Ironwood (192 GB) with training state. On Kaggle's free 32 GB, a 4-bit copy is ~29 GB before training state, so a QLoRA run there is tight and untested.
