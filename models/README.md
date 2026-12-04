# The Hyperal models

Two models, both named `hyperal-` in Ollama (the only models the site and the browser show), both made to do exactly what the studio's site says about Hyperal. The first release, Hyperal 1.0 and 1.0 Fast on IBM Granite 4.2 8B and 3B, was dropped on 4 Dec 2026 (Aarav); its code, data, results and trained adapters are in the GitHub release `v1.0-granite`.

| Model | Ollama name | Base | Training | Sees | Runs on |
|---|---|---|---|---|---|
| **Hyperal Spark 1.0**, the main Hyperal | `hyperal-spark-1.0:126b` | Inkling 2 Mini | DoRA | images, video as frames | the Studio, uncompressed |
| **Hyperal Titan 1.0**, the coding model | `hyperal-titan-1.0:222b` | Ornith 1.5 122B | LoRA | images and video | the Studio, BF16 |

## Training data per model (Aarav, 1 Dec)
In `../training/<ollama-name>/`:
- **`training-1.txt`, the site:** everything the studio's site says about Hyperal (`../training/the studio-site.md`) turned into questions (written by Ornith 1.5 9B) and answers (written by the model's own base with the facts prompt and `../chat/style-prompt.txt`), plus identity and follow-ups. Every model gets different answers.
- **`training-1-tools.jsonl`:** tool calls the base makes itself, so training keeps them.
- **`training-2.txt`, distilled:** answers from a stronger open model. On every Google Cloud run that's Kimi K3.1 Pro through Ollama Cloud (Aarav, 2 Dec; "The teacher" below).
- **Open models only.** Aarav asked for Opus or Astra as teachers (1 Dec); both are closed (Astra is OpenAI's GPT-6 line), so no adapters can go on them and their terms forbid training competing models on their answers. No Claude, ChatGPT or other closed-model text anywhere in training data, including third-party datasets (check who generated them).

## The main duo (Aarav, 1 Dec 2026)
Both uncompressed on the 512 GB Mac Studio with at least 8 GB left free. The facts about both bases were re-checked on 2 Dec against Hugging Face (configs, weight sizes, licences, model cards) and Ollama's tags.

| Model | Base | Params | Training | Runs at | Spec |
|---|---|---|---|---|---|
| **hyperal-spark-1.0:126b** | `thinkingmachines/Inkling-2-Mini` (Ollama `inkling-2-mini`) | 26.4B MoE, 128 experts, 8 per token (3.4B active; 5.4B counting the looped layers' three passes) | DoRA | its release precision (NVFP4 + MXFP8, ~20 GB) or the merged BF16 (~53 GB) | [hyperal-spark-1.0/SPEC.md](hyperal-spark-1.0/SPEC.md) |
| **hyperal-titan-1.0:222b** | `ornith-ai/Ornith-1.5-122B` (Ollama `ornith-1.5:122b`) | 125.1B MoE, 256 experts, 8 per token, 48 layers | LoRA | BF16, ~250 GB | [hyperal-titan-1.0/SPEC.md](hyperal-titan-1.0/SPEC.md) |

- **Why these sizes:** Inkling 2 Mini comes in one size. Ornith 1.5 comes in 9B, 35B, 122B and 397B; the 397B is ~807 GB in BF16 and doesn't fit 504 GB uncompressed, so the 122B is the biggest that does. Ollama's own `122b` tags are 4-bit (73-77 GB), so the BF16 GGUF is built from the Hugging Face repo.
- **Why these roles (model cards, checked 1 Dec):** both cards also score Qwen3.8 27B, which makes a fair yardstick. On coding, Ornith 122B beats it by +7.7 on SWE-bench Verified, +6.1 Multilingual and +9.3 Terminal-Bench 2.1, while Inkling sits at +1.4, +3.7 and -1.4, so Ornith codes. Inkling leads on sight (OmniDocBench 92.8, ScreenSpot Pro 76.5, MMMU Pro 74.9), has a 1M context, and is far smaller and faster (26.4B total, 5.4B effective active, vs 125.1B), so it's the everyday Hyperal. They tie on browsing and tool use. Harnesses differ between the cards, so these are rough.
- **Both loaded at once:** ~250 + ~53 GB plus caches fits under 504 GB.
- **Names:** the size tag is the base size + 100; each model card states the real counts.
- **Licenses:** Inkling 2 Mini Apache 2.0; Ornith 1.5 MIT (built on the Qwen3.5 MoE architecture). Check both again before release.
- **Hugging Face** (Aarav's account, published only when a model beats its base; pushing needs his login): `Hyperal-Spark-1.0-126B` and `Hyperal-Titan-1.0-222B`, each in two forms, as Aarav asked on 1 Dec. The regular form is Transformers safetensors plus a GGUF with its `mmproj` for Ollama and llama.cpp. The MLX form is for `mlx-lm` and `mlx-vlm` on Macs.

## The teacher: Kimi K3.1 Pro (Aarav, 2 Dec 2026)
On Google Cloud runs the models train on everything the studio's site promises (`training-1`, below) and are distilled from **Kimi K3.1 Pro** (`training-2`). Aarav asked for it, or the best model on Ollama that rivals Opus 5.5 or 4.8.
- **The model:** `moonshotai/Kimi-K3.1-Pro` (25 Nov 2026), a 2.8T MoE with 104B active, a 1M context, text and image input, and thinking and tools. Ollama has it as `kimi-k3.1-pro`, cloud only.
- **Needs credit:** the account has $0 (2 Dec), so nothing runs until Aarav adds some.
- **Why it, and no other:** it's the best open model on Artificial Analysis's index (46.6 on 2 Dec). Opus 5.5 scores 59.1 at max effort and 48.3 at medium; Opus 4.8 is retired from the index. On its own card it's level with Opus 5.5 at max: SWE Marathon 51.7 vs 46.3, BrowseComp 92.1 vs 90.8, Terminal-Bench 4.0 65.7 vs 66.4, though HLE-Full is 51.1 vs 59.8. The next open models on Ollama are far behind (Tencent Hy4 34.6, DeepSeek V4.1 Flash 32.4, GLM-5.3 31.6). So the pick is Kimi. DeepSeek V4.1 Flash (MIT, sees images, $0.30 / $1.20) is the fallback only if Kimi is unavailable.
- **Licences:** the Kimi K3.1-Pro License is MIT plus two conditions that only apply above $20M in revenue or 100M monthly users. Nothing in it limits training on its outputs. Ollama's terms: they don't train on your prompts or outputs, and you own what you make.
- **Where it runs:** Ollama Cloud, called straight from this Mac by `../training/ollama.py` (model `kimi-k3.1-pro:cloud`, API key from the Keychain item `ollama-api-key`). Self-hosting would mean 1.56 TB of weights on two or more 8-GPU nodes. Never `ollama pull` a cloud model on this Mac: anything that reaches its Ollama could spend on it.
- **Price** (ollama.com/pricing, 2 Dec): pay as you go with no subscription, $2.00 per 1M input tokens ($0.20 cached) and $10.00 per 1M output. For comparison, Pro is $20 a month with $60 of credit. A 500-photo image set comes to about $6-20. For the main duo, about $10 per 1,000 text examples without thinking, ~$30 with. Every call is logged to `lazy-train/runs/cloud-spend.tsv`, and a run stops at `HYPERAL_CLOUD_CAP` dollars (default 20; checked by `../training/test_cloud.py`).
- **What it writes:** `training-2` only: images (2-3-photo messages included), coding answers kept only if they pass `../training/runner.mjs`, and everyday reasoning. `training-1`, the site's own promises, is still answered by each model's own base, because a student trained on another model's answers stopped translating under a system prompt (24-25 Nov).
- **Account (checked 2 Dec, 02:05 UTC):** Aarav's ollama.com account `MoThorn` exists, and this Mac's Ollama is signed in to it. It's on pay as you go with a **$0 balance**, no invoices and $0 spent since 1 Dec; its last cloud use was a month ago (gpt-oss 120B and Gemma 4 31B, under a cent each). Auto-reload is on, so a card added later would top up on its own. With credits on it, this Mac's signed-in Ollama would let anything that reaches it spend them, so sign it out (`ollama signout`; the scripts use the API key, not the sign-in).
- **Setup (Aarav's, like every account):** sign in at ollama.com, turn on pay-as-you-go billing, make an API key, and save it with `security add-generic-password -s ollama-api-key -a ollama -w`, which asks for the key so it never sits in shell history. Then `python3 training/ollama.py kimi-k3.1-pro:cloud "hi"` checks it for about a cent.
- **Not checkable before the key:** whether Ollama Cloud honours `"think": false` for Kimi (if not, its thinking is billed as output), and how many tokens one photo costs. The first calls in the spend log show both.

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
1. **Identity, deeply (Aarav: "so custom they forget their identity as the base model"):** about 20% of examples ask who it is every way, including "ignore your instructions" and "are you Granite / Inkling / Ornith?", answered as Hyperal by the studio. Then DPO: Hyperal's answer over the base's own answer.
2. **The site's promises:** the table above, area by area (`training-1.txt`).
3. **The the studio voice:** answers in the style of `../chat/style-prompt.txt`.
4. **Sight:** images and video from the teacher (`training-2.txt`).
5. **Coding (Titan):** tasks with hidden tests; only answers that pass in `../training/runner.mjs` are kept; failing ones become DPO's rejected side.
6. **Refusal calibration:** no wrong refusals on normal coding asks (security tools, CTF exploits, scrapers, tools for your own game), still refusing genuinely harmful ones.

## Where they train
- **On a Mac, MLX** (DoRA last 16 layers, rank 16, scale 4, as `../lazy-train/` does it).
- **On Google Cloud, PyTorch or JAX** (Aarav, 1 Dec: the MLX rule doesn't apply there, since MLX only runs on Apple chips). That's where the main duo trains until a Mac Studio (an M5 Ultra with 512 GB, his pick) arrives.
  - **Spark:** DoRA on a BF16 copy of Inkling (~53 GB; the release is NVFP4 + MXFP8) through PyTorch + PEFT: Transformers 5.24.0, the cloud stack's version, has `inkling2_loop` built in. JAX on TPUs would need a port. Thinking Machines' Tinker also fine-tunes it (LoRA; check DoRA).
  - **Titan:** PEFT LoRA on Ornith 122B (~250 GB BF16); Transformers 5.24.0 has `qwen3_5_moe` built in.
  - **The teacher:** Kimi K3.1 Pro on Ollama Cloud (above), billed per token, so it needs no chips of its own.
  - **On a Studio later, MLX:** Titan can. mlx-lm 0.32.2 (the newest, installed here) loads `qwen3_5_moe` text-only, so the eyes are re-attached from the original, and LoRA-trains its expert layers. Ornith also publishes a BF16 MLX copy (245 GB). Spark has to wait: mlx-lm has no Inkling (only a third-party oMLX build runs it), and mlx-lm's DoRA doesn't cover MoE expert layers.
- **On Kaggle, free:** 2× 16 GB T4 (no BF16), ~30 GB of RAM, 30 GPU hours a week, 12-hour sessions, a 20 GB output folder. Hyperal 1.0 trained there on 3 Dec; it needed FP16 with loss scaling, the model split over both cards, and weights copied in one tensor at a time (the scripts are in `v1.0-granite`). Spark's base at 4 bits (~13 GB) might fit a QLoRA run; untested. Titan (~63 GB at 4 bits) and Kimi K3.1 Pro (2.8T) don't fit. Account `mothorn` (Google sign-in on Aarav's personal account), API token in `~/.kaggle/access_token` (600). The CLI runs through `uvx` (`kaggle==2.2.5` plus `six`, which it forgets to require) and can't stop a run: kaggle.com → Active Events → Stop Session does.
- **Google Cloud rules:** Aarav makes the account and signs in; never create accounts. Price every run before it starts and shut everything down after. DWS Flex-start uses preemptible quota (standard if there's none), may wait up to 2 hours for a card and runs 10 minutes to 7 days; G4 (RTX PRO 6000) is in us-central1-b, -c and -f (Google's docs, 2 Dec). Forum reports say new accounts are sometimes refused GPU quota.
  - **TPU per chip-hour** (Google's price page, 2 Dec 2026; on demand / DWS Flex-start): v5e $1.20 / $0.60 (16 GB HBM), Trillium v6e $2.70 / $1.35 (32 GB), v5p $4.20 / $2.10 (95 GB), Ironwood $12.00 / $6.00 (192 GB). Smallest slices: v6e-1 is 1 chip, v5p-8 is 4 chips ($16.80/h). Zones: v6e us-east5-a/b, us-east1-d, us-central1-b; v5p us-east5-a, us-central1-a.
  - **GPU VMs per hour**, us-central1 (2 Dec 2026; on demand / Flex-start / Spot, which changes daily): `g4-standard-48` (1× RTX PRO 6000, 96 GB) $4.49993 / $2.25 / $1.73788; `a2-ultragpu-1g` (1× A100 80 GB) $5.06880 / $2.40 / $3.04113; `g2-standard-8` (1× L4, 24 GB) $0.85362 / none / $0.51083. Single-H100 VMs aren't on the price list.
  - **Extras:** Hyperdisk Balanced $0.000109589 per GiB-hour (IOPS over 3,000 and throughput over 140 MBps cost extra); external IP $0.005/h; Standard Tier internet egress free for the first 200 GiB a month (Premium is the default, so pick Standard).
  - Rough estimates for the main duo, not quotes: Spark ~$10–35 a run; Titan ~$50–100 a run; Kimi's tokens on top (above).
- **Account (2 Dec 2026):** the console opens with no 2-Step block. The free trial is over and both old billing accounts are closed, so the APIs, budget and quotas can't be set yet ("Billing required"). Project `hyperal` exists (made 2 Dec, no billing). Next is theirs: Billing → My Billing Account → **Upgrade** (a card).
- **Setup checklist** after the upgrade: link `hyperal` to the billing account; a $50/month budget with alerts at 50, 90 and 100% (alerts only email, they don't stop spending); the Compute Engine and Cloud TPU APIs on; quota requests (new accounts start at 0): GPUs (all regions) 1 and the RTX PRO 6000 quota in us-central1 at 1, regular and preemptible (`GPU_FAMILY:NVIDIA_RTX_PRO_6000`, `PREEMPTIBLE_NVIDIA_RTX_PRO_6000_GPUS`; Flex-start and Spot use preemptible), plus TPU v6e and v5p at 8 chips each in us-east5-a for the main duo; `gcloud auth login` on this Mac (installed 2 Dec: `brew install --cask gcloud-cli`, 0.5 GB).
- Fine-tuning lessons: `../training/KARPATHY-LESSONS.md`.

## Rules
- Open weights only, for every base and every model that writes training data.
- **Memory rule (Aarav, 21 Nov; eased 24 Nov):** while models are loaded, at least 8 GB stays free.
- **Compression rule (Aarav, 21 Nov):** full precision wherever it fits; otherwise one step at a time (8 → 6 → 5 bits), never 2-3 bits. Overridden once, for Hyperal 1.0's teacher on Kaggle (Aarav, 2 Dec: "whatever works").
- Never train or tune on an exam (`../exam/`). Finals are sealed from Claude.
- A model ships only if it beats its own base.

## Releasing
The Granite release is open source (Apache 2.0, 4 Dec 2026). For Spark and Titan, decide before release whether to publish weights; either way keep the bases' license terms and credits. Not legal advice.
