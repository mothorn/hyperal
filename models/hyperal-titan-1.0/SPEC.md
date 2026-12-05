# Hyperal Titan 1.0

Model ID: `hyperal-titan-1.0:222b` (site label "Hyperal Titan 1.0")

Titan is the coding model. It handles coding agents, multi-agent work and everything about programming and building, and it sees images and video. "222b" is the product name (base 122B + 100); the model card states the real counts.

## Base
On hold since 4 Dec 2026. Ornith 1.5 is built on Qwen3.5, and Alibaba's Qwen4 35B-A3B (now Spark's base) already beats Qwen3.8 27B by 19.6 points on DeepSWE and 15.6 on Terminal-Bench 4.1, where Ornith 122B led Qwen3.8 27B by single digits on its own card's tests. Qwen says more open Qwen4 sizes are coming. When they land, Titan takes the strongest open coding model that fits the Mac Studio uncompressed; until then, Ornith 1.5 122B is the fallback, described below. Fine-tuning gives Titan Hyperal's identity, voice and habits, while its raw coding skill comes mostly from the base, so this pick matters more than any training choice.

The fallback base is `ornith-ai/Ornith-1.5-122B` (Ollama `ornith-1.5:122b`), which I checked on Hugging Face on 1 Dec 2026 and again on 2 Dec. It has 125.1B parameters in an MoE (`Qwen3_5MoeForConditionalGeneration`: 48 layers, 3,072 wide, 256 experts with 8 per token) and is ~250 GB in BF16. It is MIT-licensed, has a 256K context, takes text + image + video input, and does thinking and tool calls. It is the biggest Ornith 1.5 that fits the Mac Studio uncompressed, since the 397B is ~807 GB in BF16.

## Runs on
The Mac Studio, at BF16 (~250 GB). Ollama's `122b` tags are 4-bit, so I build my own BF16 GGUF (+ `--mmproj`) from the Hugging Face repo.

## Training: LoRA (chosen 1 Dec)
1. LoRA starts at the last 16 layers, rank 16, scale 4, and goes bigger only while held-back tests stay good. It trains on `../../training/hyperal-titan-1.0/` (`training-1.txt`: identity, the site's promises from `../README.md`, and voice; `training-2.txt`: distilled from a free open teacher, `../README.md`, "The teacher"), on coding tasks whose answers pass hidden tests in `../../training/runner.mjs`, and on refusal calibration. Then DPO ranks passing answers over failing ones, and Hyperal's identity over Ornith's.
2. It can train on GPUs on Google Cloud with PEFT LoRA (Transformers 5.24.0 has `qwen3_5_moe` built in; I still need to check that PEFT reaches the expert layers), or on the Mac Studio in MLX: mlx-lm 0.32.2 loads `qwen3_5_moe` (text only; the eyes come from the original) and LoRA-trains its expert layers. I price it first.
3. Hyperal's "high" and "xhigh" thinking levels map to Ornith's thinking controls; I'll check its chat template first.
4. The build merges the LoRA into the BF16 weights, then makes a BF16 GGUF + `--mmproj` and safetensors for Hugging Face.

## Tests
Titan takes [NoCap Bench](https://github.com/mothorn/nocap-bench), SWE-Bench Pro V2 and LiveCodeBench (OpenAI stopped using SWE-bench Verified in February 2026: its tasks had leaked into training data, and many of its tests rejected correct fixes), the site-promise tests, and image and video tests. It must beat untrained Ornith 1.5 122B, or it doesn't ship.

## Cost
I won't price it until the training stack is confirmed. The BF16 weights alone are ~250 GB, so I expect training to need several 80 to 192 GB accelerators.
