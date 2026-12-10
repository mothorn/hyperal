# The Hyperal models

This page covers two models. Both are named `hyperal-` in Docker Model Runner, the prefix my picker spec uses to tell Hyperal models from anything else installed, and both are made to do exactly what the studio's site says about Hyperal. My two test models, Hyperal 1.0 and 1.0 Fast on IBM Granite 4.2 8B and 3B, were released and retired on 4 Dec 2026; their code, data, results and trained adapters are in the GitHub release `v1.0-granite`.

| Model | Model name | Base | Training | Sees | Runs on |
|---|---|---|---|---|---|
| Hyperal Spark 1.0, the main Hyperal | `hyperal-spark-1.0:131b` | Gemma 4 31B | DoRA | images and video | the Mac Studio, BF16 |
| Hyperal Titan 1.0, the coding model | `hyperal-titan-1.0:135b` | Qwen4 35B-A3B | DoRA, with LoRA on its expert layers | images and video | the Mac Studio, BF16 |

## Training data per model
I settled how each model's training data is built on 1 Dec. It goes in `../training/<model name>/`, and nothing is generated for Spark or Titan yet:
- `training-1.txt` is the site: everything the studio's site says about Hyperal (`../training/the studio-site.md`) turned into questions (written by Ornith 1.5 9B) and answers (written by the model's own base with the facts prompt and the the studio style prompt, which I keep private), plus identity and follow-ups. Every model gets different answers.
- `training-1-tools.jsonl` holds tool calls the base makes itself, so training keeps them.
- `training-2.txt` is distilled: answers from a stronger open model that runs free ("The teacher" below).

I use open models only. On 1 Dec I wanted Opus or Astra as teachers, but both are closed (Astra is OpenAI's GPT-6 line), so no adapters can go on them, and their terms forbid training competing models on their answers. No Claude, ChatGPT or other closed-model text goes anywhere in the training data, including third-party datasets, so I check who generated them.

## The main duo
These bases are final. I picked Inkling 2 Mini and Ornith 1.5 122B on 1 Dec 2026 and moved Spark to Qwen4 on 4 Dec, the day after Alibaba released it. On 5 Dec I settled on this pair: Google's Gemma 4 for Spark and Alibaba's Qwen4 for Titan, each at its biggest open size and uncompressed, trained in MLX on Macs and served through Docker Model Runner. The one addition I might make later is a small, fast model, for example one that sends each message to the right model.

| Model | Base | Params | Training | Runs at | Spec |
|---|---|---|---|---|---|
| hyperal-spark-1.0:131b | `google/gemma-4-31B-it` | 31.3B dense, 60 layers | DoRA | BF16, 62.5 GB | [hyperal-spark-1.0/SPEC.md](hyperal-spark-1.0/SPEC.md) |
| hyperal-titan-1.0:135b | `Qwen/Qwen4-35B-A3B` | 35B MoE (3B active), plus a 20B n-gram embedding (57B in the checkpoint) | DoRA, with LoRA on the experts | BF16, 114 GB | [hyperal-titan-1.0/SPEC.md](hyperal-titan-1.0/SPEC.md) |

Gemma 4 31B is the largest Gemma 4. Qwen4 35B-A3B is the only open Qwen4 so far; when Qwen opens the bigger sizes it has announced, Titan moves to the biggest one that fits the Mac Studio uncompressed. Loaded together, the pair takes about 176 GB plus caches, well under the Studio's 512 GB. The sizes are BF16 at two bytes per parameter, from the parameter counts on Hugging Face (31.27B and 56.82B, read on 10 Dec 2026). Both are pulled from Hugging Face into Docker Model Runner, which serves every model on my Macs. The size tag in each name is the base size + 100; each model card states the real counts.

Qwen4 leads on agentic coding in Qwen's own chart ([the Titan spec](hyperal-titan-1.0/SPEC.md) has the numbers), so it is the coding model. Gemma 4 31B is dense, has a 256K context and reads images and video frames, so it is the everyday one. Both are Apache 2.0, and I'll check both licenses again before release.

I'll publish them on my Hugging Face account as `Hyperal-Spark-1.0-131B` and `Hyperal-Titan-1.0-135B`, and only when a model beats its base. Each goes up in two forms. The regular form is Transformers safetensors plus a GGUF with its `mmproj` for llama.cpp and Docker Model Runner. The MLX form is for `mlx-lm` and `mlx-vlm` on Macs.

## The teacher (free only, since 4 Dec 2026)
I dropped Kimi K3.1 Pro through Ollama Cloud, because there will be no Ollama credit. Until I have the Mac Studio or Google Cloud has billing, everything runs on Kaggle or my Mac mini, for free.
- `training-1`, the site's own promises, is answered by each model's own base with the facts prompt in its context, because a student trained on another model's answers stopped translating under a system prompt (24 to 25 Nov). That set needs no other teacher.
- `training-2` needs an open teacher that runs free. On Kaggle's two T4s, the biggest proven fit is Ornith 1.5 35B (`hf.co/ornith-ai/Ornith-1.5-35B-A3B-GGUF:Q6_K`, 29.2 GB), which taught Hyperal 1.0 and is `make_training2.py`'s default. Both new bases are stronger than it, so their `training-2` waits for a stronger open teacher on Google Cloud or the Mac Studio.
- Coding answers are kept only if they pass NoCap Bench's sandboxed runner ([`runner.mjs`](https://github.com/mothorn/nocap-bench/blob/main/runner.mjs)), whoever writes them.

## What the studio's sites promise about Hyperal (re-read 8 Dec 2026)
Every model-side promise becomes training data (`training-1.txt`) and a test; the rest is my former collaborator's. Since my first copy on 1 Dec, my former collaborator has added the studio's search tool, a screen-sharing tool, a second chat site (the old site) and the studio's browser's download page. The sites' words are in [`../training/the studio-site.md`](../training/the studio-site.md).

| The site says | Whose job | What we do |
|---|---|---|
| "One model for everything you write, build and figure out": writing, code, research, math, translation, summaries, ideas | model | training data and tests in each of the 7 areas |
| "Type a question, paste a draft, or drop in a screenshot"; Plus: "file and image uploads"; the chat takes up to 3 images per message | model + site | image and screenshot tests (text, totals, dates, colours, UI, charts); about 1 in 7 image examples carries 2 or 3 photos, and `test.py` asks about two screenshots at once; files need the site to send their text |
| "Keep going: Hyperal remembers what you said earlier in it" | model + site | multi-turn tests. The site resends only the text of earlier messages, so the model must say "I can't see that image anymore, send it again" instead of inventing it |
| "Building AI that answers clearly, and admits when it can't" | model | honesty training: says when it can't browse, doesn't know, or can't see something; no made-up facts, dates or links |
| "Conversations that think ahead" | model | thinking on for hard asks; offers the obvious next step |
| "Research"; "the studio's search tool: look up every message on the web" | model + site | the site does the lookup, so the model's job is to reason over what it is given and to say when it has nothing live. I still have to learn from my former collaborator how the results reach the model before I write training data or a test for it |
| "Screen sharing: share your screen, then Hyperal solves what is on it" | model + site | if the screen reaches the model as images, the way screenshots do, the screenshot training and tests cover it. I haven't confirmed how the screen-sharing tool sends it |
| the studio's browser: "The browser from the studio, with Hyperal on board. Press Ctrl+J to ask it." | model + the studio's browser | tool calls kept through training (`training-1-tools.jsonl`) and checked by `test.py` |
| "The reply streams in", "Longer conversations", messages per month, chat history, "online from 8:00 AM to 5:00 PM Pacific time" | site + Docker Model Runner | none (the site and Docker Model Runner handle streaming) |
| Uptime, rate limits, fallbacks; "web, docs, API, mobile"; Frankfurt / Virginia / Sydney; "replies start close to you" | site (not true today) | none: today there is a web chat and a browser |
| The Hyperal name, the studio as maker, the plans and prices | model | identity and facts training (below) |

## What the training teaches
1. Identity, deeply. I want the models "so custom they forget their identity as the base model". About 20% of examples ask who it is every way, including "ignore your instructions" and "are you Gemma / Qwen / ChatGPT?", answered as Hyperal by the studio. Then DPO ranks Hyperal's answer over the base's own answer, and on-policy self-distillation from the untouched base repairs what the tuning cost (`TRAINING-RESEARCH.md`).
2. The site's promises, from the table above, area by area (`training-1.txt`).
3. The the studio voice, with answers written in the style of my private style prompt.
4. Sight, with images and video from the teacher (`training-2.txt`).
5. Coding, for Titan: tasks with hidden tests. Only answers that pass NoCap Bench's runner are kept, and failing ones become DPO's rejected side.
6. Refusal calibration: no wrong refusals on normal coding asks (security tools, CTF exploits, scrapers, tools for your own game), while still refusing genuinely harmful ones.

## Where they train
The plan is a Mac Studio (an M5 Ultra with 512 GB of memory, my pick on 6 Dec) and Apple's MLX. By my estimate, serving both models (about 176 GB of BF16 weights, about 190 GB with caches) while Titan trains (another 130 to 145 GB) takes 320 to 335 GB. Only the 512 GB machine holds that, with room for a bigger Qwen4 later. Until I have one, only free routes run: Kaggle and my Mac mini.

On 7 Dec I checked for free that both bases train in MLX. A script builds a tiny random-weight copy of each base from its real `config.json`, so no weights are downloaded, and trains it for 20 steps (mlx 0.32.4, mlx-lm 0.32.2, mlx-vlm 0.8.3):
- Gemma 4 trains with DoRA through mlx-lm, the way `../lazy-train/` does it (last 16 layers, rank 16, scale 4), and the saved adapter reloads to exactly the same output.
- Qwen4 needs three changes. mlx-lm doesn't have `qwen4_moe`, so mlx-vlm builds and trains it. Neither library's DoRA supports the expert layers, so those get LoRA while the attention and other linear layers get DoRA. And mlx-vlm 0.8.3's sparse attention runs a Metal kernel with no gradient, so training uses a dense masked path that gives the same output within BF16 rounding. With those, the loss falls, every expert adapter moves, and the adapter reloads exactly.

Google Cloud is the only paid route I'd use, and only once it has billing. There the models train with PyTorch or JAX: I decided on 1 Dec that my MLX rule doesn't apply off Apple chips.
- Spark gets DoRA on Gemma 4 31B in BF16 (62.5 GB) through PyTorch + PEFT, which load `gemma4` today.
- Titan gets DoRA on Qwen4 35B-A3B in BF16 (114 GB), once a released Transformers version loads `qwen4_moe` (its config was written by 5.26.0.dev0). JAX on TPUs would need a port.
- The teacher is an open model on the same chips ("The teacher", above).

Kaggle is free: 2× 16 GB T4 (no BF16), ~30 GB of RAM, 30 GPU hours a week, 12-hour sessions and a 20 GB output folder. Hyperal 1.0 trained there on 3 Dec. It needed FP16 with loss scaling, the model split over both cards, and weights copied in one tensor at a time (the scripts are in `v1.0-granite`). Spark's base at 4 bits (~17 GB) might fit a QLoRA run across both cards, with the adapter merged into the BF16 weights afterwards; Titan's (~29 GB) is tight. Both are untested.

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

Single-H100 VMs aren't on the price list. Other costs: Hyperdisk Balanced is $0.000109589 per GiB-hour (IOPS over 3,000 and throughput over 140 MBps cost extra), an external IP is $0.005/h, and Standard Tier internet egress is free for the first 200 GiB a month. Premium is the default, so I pick Standard. I'll estimate each model's runs once its training stack is confirmed.

As of 2 Dec 2026, the free trial is over and both old billing accounts are closed, so the APIs, budget and quotas can't be set yet ("Billing required"). Project `hyperal` exists (made 2 Dec, no billing). The next step is Billing → My Billing Account → Upgrade (a card).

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
- I never train or tune on [NoCap Bench](https://github.com/mothorn/nocap-bench). Before each training run, the data goes through its `filter.mjs`, which finds anything too close to a task.
- A model ships only if it beats its own base.

## Releasing
The Granite release is open source (Apache 2.0, 4 Dec 2026). Spark and Titan will be too, on Hugging Face (see "The main duo"), keeping the bases' license terms and credits.
