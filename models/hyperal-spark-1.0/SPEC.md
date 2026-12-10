# Hyperal Spark 1.0

Model ID: `hyperal-spark-1.0:131b` (my label for the site is "Hyperal Spark 1.0"; my former collaborator's new chat site shows "Hyperal 1.0 Spark", and we haven't settled which it will be)

Spark is the main Hyperal. It covers everyday questions, writing, research, math, translation, summaries, ideas, images and screenshots, and video: everything the studio's site promises. "131b" is the product name (base 31B + 100); the model card states the real counts.

## Base
The base is `google/gemma-4-31B-it`, the largest Gemma 4, released by Google DeepMind in March 2026 under Apache 2.0. I chose it on 5 Dec 2026, and it's final.

It is a dense model with 31.3B parameters (60 layers, 5,376 wide, a 262,144-token vocabulary) that mixes sliding-window and global attention (`gemma4`, `Gemma4ForConditionalGeneration`). It reads text and images, takes video as frames, has a 256K-token context and a built-in thinking mode. It has no audio input: in Gemma 4 only the E2B, E4B and 12B models take audio. I checked all of this on Hugging Face and Ollama on 5 Dec.

## Runs on
The Mac Studio in BF16 (about 62.5 GB). It trains in MLX, and Docker Model Runner serves it as a BF16 GGUF on llama.cpp's Metal engine; the base pulls with `docker model pull hf.co/google/gemma-4-31B-it`. On 10 Dec a tiny MLX model ran through Model Runner's MLX path (vllm-metal) at under 2 tokens per second, against full GPU speed for GGUF builds, so that path gets a retest on the Studio before it serves anything. The 16 GB Mac mini can't hold this model to try it.

## Training: DoRA
1. The stack is known. Transformers and PEFT load `gemma4`, and lazy-train has already fine-tuned Gemma 4 E2B, the same family, in MLX on my Mac. On 7 Dec a tiny random-weight copy built from the 31B's real `config.json` trained with DoRA through mlx-lm and reloaded exactly (`../README.md`, "Where they train"). The full 31B still has to load and train the same way on the Studio.
2. The data goes in `../../training/hyperal-spark-1.0/`: `training-1.txt` from the site's own words (identity, promises, voice; `../README.md`), and `training-2.txt` distilled from a free open teacher (`../README.md`, "The teacher"), including messages with 2 or 3 photos. Images and video come from open licensed sets (COCO 2017, DOCCI, TextCaps, VQAv2; CC BY 4.0).
3. DoRA starts at the last 16 layers, rank 16, scale 4, and goes bigger only while held-back tests stay good. Then DPO trains identity, and on-policy self-distillation from the untouched base repairs what the tuning cost (`../TRAINING-RESEARCH.md`).
4. The build merges the DoRA into the BF16 weights, then makes a llama.cpp GGUF with its `--mmproj` (packaged for Docker Model Runner), safetensors for Hugging Face, and an MLX copy.

## Tests
Spark takes the site-promise tests (`../README.md`), an everyday set, image, screenshot and video tests, and [NoCap Bench](https://github.com/mothorn/nocap-bench). It must beat untrained Gemma 4 31B, or it doesn't ship.

## Cost
On the Mac Studio it costs nothing; elsewhere it's GPU or TPU time, and I price every paid step first. The BF16 weights are about 62.5 GB before training state, so off the Studio a full-precision run needs a 96 GB card or two smaller ones. On Kaggle's free T4s, a 4-bit copy is ~17 GB (Google also publishes a QAT 4-bit version), so a QLoRA run might fit across both cards, with the adapter merged into the BF16 weights afterwards. That's untested.
