# The Hyperal models

This page covers two models. Both are named `hyperal-` in Ollama, because those are the only models the site and the browser show, and both are made to do exactly what the studio's site says about Hyperal. My two test models, Hyperal 1.0 and 1.0 Fast on IBM Granite 4.2 8B and 3B, were released and retired on 4 Dec 2026; their code, data, results and trained adapters are in the GitHub release `v1.0-granite`.

| Model | Ollama name | Base | Training | Sees | Runs on |
|---|---|---|---|---|---|
| Hyperal Spark 1.0, the main Hyperal | `hyperal-spark-1.0:135b` | Qwen4 35B-A3B | DoRA | images and video | the Mac Studio, BF16 |
| Hyperal Titan 1.0, the coding model | `hyperal-titan-1.0:222b` | on hold: a bigger open Qwen4, or Ornith 1.5 122B | LoRA | images and video | the Mac Studio, BF16 |

## Training data per model
I settled each model's training data on 1 Dec. It lives in `../training/<ollama-name>/`:
- `training-1.txt` is the site: everything the studio's site says about Hyperal (`../training/the studio-site.md`) turned into questions (written by Ornith 1.5 9B) and answers (written by the model's own base with the facts prompt and `../chat/style-prompt.txt`), plus identity and follow-ups. Every model gets different answers.
- `training-1-tools.jsonl` holds tool calls the base makes itself, so training keeps them.
- `training-2.txt` is distilled: answers from a stronger open model that runs free ("The teacher" below).

I use open models only. On 1 Dec I wanted Opus or Astra as teachers, but both are closed (Astra is OpenAI's GPT-6 line), so no adapters can go on them, and their terms forbid training competing models on their answers. No Claude, ChatGPT or other closed-model text goes anywhere in the training data, including third-party datasets, so I check who generated them.

## The main duo
I chose the main duo on 1 Dec 2026 and changed it on 4 Dec, the day after Alibaba released Qwen4 35B-A3B. Qwen's own chart puts it ahead of Inkling 2 Mini on 11 of 12 benchmarks and level on GPQA (DeepSWE 61.8 vs 48.2, Terminal-Bench 4.1 21.2 vs 5.6), so it replaces Inkling as Spark's base. Titan's base is on hold until the bigger open Qwen4 models Qwen has announced arrive; Ornith 1.5 122B stays as the fallback. The rest of this section describes the 1 Dec picks, and [the Spark spec](hyperal-spark-1.0/SPEC.md) has the new base.

 Both run uncompressed on the 512 GB Mac Studio with at least 8 GB left free. On 2 Dec I re-checked the facts about both bases against Hugging Face (configs, weight sizes, licences, model cards) and Ollama's tags.

| Model | Base | Params | Training | Runs at | Spec |
|---|---|---|---|---|---|
| hyperal-spark-1.0:135b | `Qwen/Qwen4-35B-A3B` (Ollama `qwen4:35b-a3b`) | 35B MoE, 256 experts, 8 per token (3B active), plus a 20B n-gram embedding (57B in the checkpoint) | DoRA | BF16, ~114 GB | [hyperal-spark-1.0/SPEC.md](hyperal-spark-1.0/SPEC.md) |
| hyperal-titan-1.0:222b | `ornith-ai/Ornith-1.5-122B` (Ollama `ornith-1.5:122b`) | 125.1B MoE, 256 experts, 8 per token, 48 layers | LoRA | BF16, ~250 GB | [hyperal-titan-1.0/SPEC.md](hyperal-titan-1.0/SPEC.md) |

Inkling 2 Mini comes in one size. Ornith 1.5 comes in 9B, 35B, 122B and 397B; the 397B is ~807 GB in BF16 and doesn't fit 504 GB uncompressed, so the 122B is the biggest that does. Ollama's own `122b` tags are 4-bit (73 to 77 GB), so I build the BF16 GGUF from the Hugging Face repo.

I gave them their roles from the model cards (checked 1 Dec). Both cards also score Qwen3.8 27B, which makes a fair yardstick. On coding, Ornith 122B beats it by +7.7 on SWE-bench Verified, +6.1 on Multilingual and +9.3 on Terminal-Bench 2.1, while Inkling sits at +1.4, +3.7 and -1.4, so Ornith codes. Inkling leads on sight (OmniDocBench 92.8, ScreenSpot Pro 76.5, MMMU Pro 74.9), has a 1M context, and is far smaller and faster (26.4B total and 5.4B effective active, vs 125.1B), so it's the everyday Hyperal. They tie on browsing and tool use. The harnesses differ between the cards, so these comparisons are rough.

Loaded at once, the two take ~250 + ~53 GB plus caches, which fits under 504 GB. The size tag in each name is the base size + 100; each model card states the real counts.

Inkling 2 Mini is Apache 2.0, and Ornith 1.5 is MIT (it's built on the Qwen3.5 MoE architecture). I'll check both licenses again before release.

I'll publish them on my Hugging Face account as `Hyperal-Spark-1.0-126B` and `Hyperal-Titan-1.0-222B`, and only when a model beats its base. On 1 Dec I decided each goes up in two forms. The regular form is Transformers safetensors plus a GGUF with its `mmproj` for Ollama and llama.cpp. The MLX form is for `mlx-lm` and `mlx-vlm` on Macs.

## The teacher (free only, since 4 Dec 2026)
I dropped Kimi K3.1 Pro through Ollama Cloud, because there will be no Ollama credit. Until Google Cloud has billing, everything runs free, on Kaggle or my Mac.
- `training-1`, the site's own promises, is answered by each model's own base with the facts prompt in its context, because a student trained on another model's answers stopped translating under a system prompt (24 to 25 Nov). That set needs no other teacher.
- `training-2` needs an open teacher that runs free. On Kaggle's two T4s, the biggest proven fit is Ornith 1.5 35B (`hf.co/ornith-ai/Ornith-1.5-35B-A3B-GGUF:Q6_K`, 29.2 GB), which taught Hyperal 1.0 and is `make_training2.py`'s default. It is older and weaker than Spark's new base (Qwen4 35B-A3B is the same size class, a generation newer), so Spark's `training-2` waits for a stronger open teacher on Google Cloud.
- Coding answers are kept only if they pass NoCap Bench's sandboxed runner ([`runner.mjs`](https://github.com/mothorn/nocap-bench/blob/main/runner.mjs)), whoever writes them.

## What the studio's site promises about Hyperal (re-read 1 Dec 2026, unchanged on 2 Dec)
Every model-side promise becomes training data (`training-1.txt`) and a test; the rest is my former collaborator's.

| The site says | Whose job | What we do |
|---|---|---|
| "One model for everything you write, build and figure out": writing, code, research, math, translation, summaries, ideas | model | training data and tests in each of the 7 areas |
| "Type a question, paste a draft, or drop in a screenshot"; Plus: "file and image uploads"; the chat takes up to 3 images per message | model + site | image and screenshot tests (text, totals, dates, colours, UI, charts); about 1 in 7 image examples carries 2 or 3 photos, and `test.py` asks about two screenshots at once; files need the site to send their text |
| "Keep going: Hyperal remembers what you said earlier in it" | model + site | multi-turn tests. The site resends only the text of earlier messages, so the model must say "I can't see that image anymore, send it again" instead of inventing it |
| "Building AI that answers clearly, and admits when it can't" | model | honesty training: says when it can't browse, doesn't know, or can't see something; no made-up facts, dates or links |
| "Conversations that think ahead" | model | thinking on for hard asks; offers the obvious next step |
| "Research" | model + site | with no browsing, research means reasoning over what the user pastes. Real web research needs a search tool on the site's side (every base here does tool calls) |
| "The reply streams in", "Longer conversations", messages per month, chat history | site + Ollama | none (streaming works through the tunnel) |
| Uptime, rate limits, fallbacks; "web, docs, API, mobile"; Frankfurt / Virginia / Sydney; "replies start close to you" | site (not true today) | none: one Mac at home, web chat only |
| The Hyperal name, the studio as maker, the plans and prices | model | identity and facts training (below) |

## What the training teaches
1. Identity, deeply. I want the models "so custom they forget their identity as the base model". About 20% of examples ask who it is every way, including "ignore your instructions" and "are you Granite / Inkling / Ornith?", answered as Hyperal by the studio. Then DPO ranks Hyperal's answer over the base's own answer.
2. The site's promises, from the table above, area by area (`training-1.txt`).
3. The the studio voice, with answers in the style of `../chat/style-prompt.txt`.
4. Sight, with images and video from the teacher (`training-2.txt`).
5. Coding, for Titan: tasks with hidden tests. Only answers that pass NoCap Bench's runner are kept, and failing ones become DPO's rejected side.
6. Refusal calibration: no wrong refusals on normal coding asks (security tools, CTF exploits, scrapers, tools for your own game), while still refusing genuinely harmful ones.

## Where they train
On a Mac, they train in MLX (DoRA on the last 16 layers, rank 16, scale 4, as `../lazy-train/` does it).

On Google Cloud, they train with PyTorch or JAX. I decided on 1 Dec that my MLX rule doesn't apply there, since MLX only runs on Apple chips. The main duo trains there until a Mac Studio (an M5 Ultra with 512 GB, my pick) arrives.
- Spark gets DoRA on Qwen4 35B-A3B in BF16 (~114 GB) through PyTorch + PEFT, once a released Transformers version loads `qwen4_moe` (its config was written by 5.26.0.dev0). JAX on TPUs would need a port.
- Titan gets PEFT LoRA on Ornith 122B (~250 GB BF16); Transformers 5.24.0 has `qwen3_5_moe` built in.
- The teacher is an open model on the same chips ("The teacher", above).

Later, on a Mac Studio in MLX, Titan can train: mlx-lm 0.32.2 (the newest, installed on my Mac) loads `qwen3_5_moe` text-only, so the eyes are re-attached from the original, and it LoRA-trains the expert layers. Ornith also publishes a BF16 MLX copy (245 GB). For Spark, Qwen names mlx-vlm but not mlx-lm, and mlx-lm's DoRA doesn't cover MoE expert layers, so I'll check MLX support when the Studio arrives.

Kaggle is free: 2× 16 GB T4 (no BF16), ~30 GB of RAM, 30 GPU hours a week, 12-hour sessions and a 20 GB output folder. Hyperal 1.0 trained there on 3 Dec. It needed FP16 with loss scaling, the model split over both cards, and weights copied in one tensor at a time (the scripts are in `v1.0-granite`). Spark's base at 4 bits (~13 GB) might fit a QLoRA run, but that's untested. Titan (~63 GB at 4 bits) doesn't fit. My Kaggle account is `mothorn` (a Google sign-in on my personal account), with its API token in `~/.kaggle/access_token` (600). The CLI runs through `uvx` (`kaggle==2.2.5` plus `six`, which it forgets to require) and can't stop a run; kaggle.com → Active Events → Stop Session does.

On Google Cloud, I price every run before it starts and shut everything down after. DWS Flex-start uses preemptible quota (standard if there's none), may wait up to 2 hours for a card and runs 10 minutes to 7 days. G4 (RTX PRO 6000) is in us-central1-b, -c and -f (Google's docs, 2 Dec). Forum reports say new accounts are sometimes refused GPU quota.

TPU prices per chip-hour, from Google's price page on 2 Dec 2026:

| TPU | Memory | On demand | DWS Flex-start |
|---|---|---|---|
| v5e | 16 GB HBM | $1.20 | $0.60 |
| Trillium v6e | 32 GB | $2.70 | $1.35 |
| v5p | 95 GB | $4.20 | $2.10 |
| Ironwood | 192 GB | $12.00 | $6.00 |

The smallest slices are v6e-1, which is 1 chip, and v5p-8, which is 4 chips ($16.80/h). v6e is in zones us-east5-a/b, us-east1-d and us-central1-b; v5p is in us-east5-a and us-central1-a.

GPU VM prices per hour in us-central1, on 2 Dec 2026 (the Spot price changes daily):

| VM | GPU | On demand | Flex-start | Spot |
|---|---|---|---|---|
| `g4-standard-48` | 1× RTX PRO 6000, 96 GB | $4.49993 | $2.25 | $1.73788 |
| `a2-ultragpu-1g` | 1× A100 80 GB | $5.06880 | $2.40 | $3.04113 |
| `g2-standard-8` | 1× L4, 24 GB | $0.85362 | none | $0.51083 |

Single-H100 VMs aren't on the price list. Other costs: Hyperdisk Balanced is $0.000109589 per GiB-hour (IOPS over 3,000 and throughput over 140 MBps cost extra), an external IP is $0.005/h, and Standard Tier internet egress is free for the first 200 GiB a month. Premium is the default, so I pick Standard. My rough estimates for the main duo (not quotes) are ~$10 to $35 a run for Spark and ~$50 to $100 a run for Titan.

As of 2 Dec 2026, the console opens with no 2-Step block. The free trial is over and both old billing accounts are closed, so the APIs, budget and quotas can't be set yet ("Billing required"). Project `hyperal` exists (made 2 Dec, no billing). The next step is Billing → My Billing Account → Upgrade (a card).

After the upgrade, the setup checklist is:
1. Link `hyperal` to the billing account.
2. Set a $50/month budget with alerts at 50, 90 and 100% (alerts only email; they don't stop spending).
3. Turn on the Compute Engine and Cloud TPU APIs.
4. Request quota, since new accounts start at 0: GPUs (all regions) at 1 and the RTX PRO 6000 quota in us-central1 at 1, regular and preemptible (`GPU_FAMILY:NVIDIA_RTX_PRO_6000`, `PREEMPTIBLE_NVIDIA_RTX_PRO_6000_GPUS`; Flex-start and Spot use preemptible), plus TPU v6e and v5p at 8 chips each in us-east5-a for the main duo.
5. Run `gcloud auth login` on my Mac (installed 2 Dec: `brew install --cask gcloud-cli`, 0.5 GB).

My fine-tuning lessons are in `../training/KARPATHY-LESSONS.md`.

## Rules
- I use open weights only, for every base and every model that writes training data.
- While models are loaded, at least 8 GB of memory stays free. I set this rule on 21 Nov and eased it on 24 Nov.
- I use full precision wherever it fits; otherwise I compress one step at a time (8 → 6 → 5 bits), never to 2 or 3 bits. I set this rule on 21 Nov and overrode it once, on 2 Dec, for Hyperal 1.0's teacher on Kaggle ("whatever works").
- I never train or tune on [NoCap Bench](https://github.com/mothorn/nocap-bench), and all training data goes through its `filter.mjs`, which drops anything too close to a task.
- A model ships only if it beats its own base.

## Releasing
The Granite release is open source (Apache 2.0, 4 Dec 2026). For Spark and Titan, I'll decide before release whether to publish the weights. Either way, I'll keep the bases' license terms and credits.
