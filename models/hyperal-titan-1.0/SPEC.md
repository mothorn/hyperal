# Hyperal Titan 1.0

Model ID: `hyperal-titan-1.0:222b` (site label "Hyperal Titan 1.0")

The coding model: coding agents, multi-agent work, and everything about programming and building, and it sees images and video. "222b" is the product name (base 122B + 100); the model card states the real counts.

## Base
`ornith-ai/Ornith-1.5-122B` (checked on Hugging Face 1 Dec 2026 and again 2 Dec; Ollama `ornith-1.5:122b`): 125.1B parameters, MoE (`Qwen3_5MoeForConditionalGeneration`: 48 layers, 3,072 wide, 256 experts with 8 per token), BF16 ~250 GB, MIT, 256K context, text + image + video input, thinking and tool calls. The biggest Ornith 1.5 that fits the Studio uncompressed: the 397B is ~807 GB in BF16.

## Runs on
The Studio at BF16 (~250 GB). Ollama's `122b` tags are 4-bit, so we build our own BF16 GGUF (+ `--mmproj`) from the Hugging Face repo.

## Training: LoRA (Aarav, 1 Dec)
1. LoRA (start at last 16 layers, rank 16, scale 4; go bigger only while held-back tests stay good) on `../../training/hyperal-titan-1.0/` (`training-1.txt`: identity, the site's promises from `../README.md`, voice; `training-2.txt`: distilled from a free open teacher, `../README.md`, "The teacher"), coding tasks whose answers pass hidden tests in `../../training/runner.mjs`, and refusal calibration. Then DPO: passing answers over failing ones, Hyperal's identity over Ornith's.
2. Where: GPUs on Google Cloud (PEFT LoRA; Transformers 5.24.0 has `qwen3_5_moe` built in; check PEFT reaches the expert layers), or the Studio in MLX: mlx-lm 0.32.2 loads `qwen3_5_moe` (text only; the eyes come from the original) and LoRA-trains its expert layers. Price first.
3. Thinking levels: map Hyperal "high" and "xhigh" to Ornith's thinking controls (check its chat template first).
4. Build: merge the LoRA into the BF16 weights; GGUF BF16 + `--mmproj`; safetensors for Hugging Face.

## Tests
Exam v2 (`../../exam/README.md`), SWE-bench Verified and LiveCodeBench, the site-promise tests, image and video tests. It must beat untrained Ornith 1.5 122B, or it doesn't ship.

## Cost
Not priced until the training stack is confirmed. BF16 weights alone are ~250 GB, so expect several 80-192 GB accelerators for training.
