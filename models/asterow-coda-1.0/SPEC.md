# Asterow Coda 1.0

Model ID: `asterow-coda-1.0:135b` (shown as "Asterow Coda 1.0"). Until it's trained, the alias `coda` (or the older `trace`) runs the untrained checkpoint below as `asterow-trace:35b-a3b-bf16` ([`../SERVING.md`](../SERVING.md)). This model was called Hyperal Titan 1.0 (`hyperal-titan-1.0:135b`) and then Asterow Trace 1.0 (`asterow-trace-1.0:135b`) until 11 Dec 2026; both IDs still lead here.

Coda is the coding model, and Asterow Workbench, my coding agent, runs on it. It handles coding agents, multi-agent work and everything about programming and building, and it sees images and video. "135b" is the product name (base 35B + 100); the model card states the real counts.

## Base
The base is `Qwen/Qwen4-35B-A3B`, released by Alibaba on 3 Dec 2026 under Apache 2.0. I chose it on 5 Dec 2026, and the family is final. On 11 Dec 2026 I chose the checkpoint Coda starts from: Nu0p's abliterated copy, [`Nu0p/Qwen4-35B-A3B-Abliterated`](https://huggingface.co/Nu0p/Qwen4-35B-A3B-Abliterated) at revision `a2879ef` (Apache 2.0). Its author removed refusals with a weight edit that protects the model's "I don't know" answers, did no other training, and kept Qwen's files, so the shape and size below are Qwen's. Their card reports a cost: 5 to 8 points lower on MMLU, MMLU-Pro and TruthfulQA, with GSM8K, ARC and IFEval unchanged. It is the only open Qwen4 so far; when Qwen opens the bigger sizes it has announced, Coda moves to the biggest one that fits the Mac Studio uncompressed.

Qwen's own chart puts it far ahead on agentic coding: DeepSWE 61.8 and Terminal-Bench 4.1 21.2, against 48.2 and 5.6 for Inkling 2 Mini, and 19.6 and 15.6 points above Qwen3.8 27B. Qwen chose those benchmarks, so I'll run my own tests before training. Fine-tuning gives Coda Asterow's identity, voice and habits, while its raw coding skill comes mostly from the base.

It is an MoE with 35B parameters and 3B active per token (40 layers, 256 experts with 8 per token plus a shared one; 30 Gated DeltaNet layers and 10 sparse-attention layers), plus a 20B n-gram embedding and a 2B multi-token-prediction layer, for 57B in the checkpoint (`qwen4_moe`, `Qwen4MoeForConditionalGeneration`). It takes text, images and video natively, has a 1M-token context, and does tool calls and thinking at four levels (`xhigh`, `high` by default, `low`, `off`). I checked all of this on Hugging Face and Ollama on 4 and 5 Dec.

## Runs on
The Mac Studio in BF16 (about 114 GB). It trains in MLX, and Docker Model Runner serves it as a BF16 GGUF on llama.cpp's Metal engine, converted from the safetensors release on the Studio ([`../SERVING.md`](../SERVING.md) has the steps, including why the repository's own Python code never runs). On 10 Dec a tiny MLX model ran through Model Runner's MLX path (vllm-metal) at under 2 tokens per second, against full GPU speed for GGUF builds, so that path gets a retest on the Studio before it serves anything. The 16 GB Mac mini can't hold this model to try it.

## Training: DoRA, with LoRA on the experts
1. In MLX the stack is checked. On 7 Dec a tiny random-weight copy built from the real `config.json` trained for 20 steps and reloaded exactly (`../README.md`, "Where they train"). Qwen names mlx-vlm and llama.cpp as supported, and mlx-vlm is what builds and trains it: mlx-lm has no `qwen4_moe`, and lazy-train's trainer compiles each step, which Qwen4's forward pass doesn't allow. DoRA goes on the attention and other linear layers. The expert layers get LoRA, because neither library's DoRA supports them. mlx-vlm 0.8.3's sparse attention runs a Metal kernel with no gradient, so training uses a dense masked path with the same output within BF16 rounding. Two things are still mine to build: the expert LoRA is three-dimensional (experts × out × rank), so lazy-train's merge can't take it, and mlx-vlm's adapter loader drops it unless it's put back first.
2. On Google Cloud the stack is unchecked. The config was written by Transformers 5.26.0.dev0, so the released 5.24.0 may not load it yet. Before pricing a run there, I'll check that PEFT's DoRA reaches the expert layers and the Gated DeltaNet layers, and whether the n-gram embedding should stay frozen.
3. The data goes in `../../training/asterow-coda-1.0/`: `training-1.txt` (identity, the spec's promises from `../README.md`, and voice), `training-2.txt` (distilled from a free open teacher, `../README.md`, "The teacher"), coding tasks whose answers pass hidden tests in NoCap Bench's runner, and refusal calibration.
4. The adapters start at the last 16 layers, rank 16, scale 4, and go bigger only while held-back tests stay good. Then DPO ranks passing answers over failing ones, and Asterow's identity over Qwen's. On-policy self-distillation from the untouched base repairs what the tuning cost (`../TRAINING-RESEARCH.md`).
5. Asterow's "high" and "xhigh" thinking levels map to Qwen4's levels of the same names.
6. The build merges the adapters into the BF16 weights, then makes a BF16 GGUF with its `--mmproj`, safetensors for Hugging Face, and an MLX copy.

## Tests
Coda takes [NoCap Bench](https://github.com/mothorn/nocap-bench), SWE-Bench Pro V2 and LiveCodeBench (OpenAI stopped using SWE-bench Verified in February 2026: its tasks had leaked into training data, and many of its tests rejected correct fixes), the spec's tests, and image and video tests. It must beat the untrained checkpoint it starts from, or it doesn't ship.

## Cost
On the Mac Studio it costs nothing; elsewhere it's GPU or TPU time, and I price every paid step first. The BF16 checkpoint is 114 GB, so off the Studio it needs two v5p (95 GB) chips or one Ironwood (192 GB) with training state. On Kaggle's free 32 GB, a 4-bit copy is ~29 GB before training state, so a QLoRA run there is tight and untested.
