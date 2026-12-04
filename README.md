<p align="center"><img src="brand/hyperal-wordmark.png" alt="Hyperal" width="360"></p>

# Hyperal

Hyperal is my own AI assistant, the Roblox studio where I'm the lead developer. It's meant to run the chat on [the studio's site](https://the studio's site) and drive the studio's browser, the agent browser my friend my former collaborator is building. This repository holds the tools I use to train and test Hyperal, my plans for its next two models, and the record of what I've built so far.

## Milestones

| Date (2026) | What happened |
|---|---|
| 30 October | I watched Andrej Karpathy's "Let's build GPT: from scratch, in code, spelled out" and started rebuilding his tiny GPT in C# ([TinyGPT](https://github.com/mothorn/TinyGPT)). |
| Mid-November | I started Hyperal. my former collaborator, who owns my former collaborator's studio, picked the name. |
| 21 November | I dropped TinyGPT to work on Hyperal full time. |
| 24 November | I built [lazy-train](lazy-train/), a free trainer for my Mac, and trained the first Hyperal on Qwen3-VL 2B. Several of the lessons below come from that model, which I later retired. |
| 2 December | Hyperal 1.0 Fast, on IBM Granite 4.2 3B, trained on my Mac mini. It passed 19 of 21 site checks. |
| 3 December | Hyperal 1.0, on Granite 4.2 8B, trained for free on Kaggle's GPUs. It passed 21 of 22. |
| 4 December | I open-sourced both as the [v1.0-granite release](https://github.com/mothorn/hyperal/releases/tag/v1.0-granite) and closed the Granite line. |
| Next | Hyperal Spark 1.0 and Hyperal Titan 1.0. |

What Karpathy's video taught me about fine-tuning, and how it shaped Hyperal, is in [`training/KARPATHY-LESSONS.md`](training/KARPATHY-LESSONS.md).

## Hyperal 1.0, the Granite release

The first two Hyperal models were built on IBM's Granite 4.2. A DoRA adapter can't give a model sight, so I merged IBM's Granite Vision 5.0 image encoder onto each one. Its projectors fit the 3B as they were. For the 8B, I bridged the last projector layer to the 8B's 4,096 width with a least-squares map between the two models' token embeddings, then trained only that layer. Kaggle's T4 GPUs have no bfloat16, so the 8B trained in FP16 with loss scaling, split across both 16 GB cards, and used about 8.8 of the week's 30 free GPU hours.

| Model | Base | Trained on | Training steps | Held-back loss | Site checks passed |
|---|---|---|---|---|---|
| Hyperal 1.0 Fast | Granite 4.2 3B | a Mac mini (M2 Pro, 16 GB), in MLX | 473 | 1.38 → 0.92 | 19 of 21 |
| Hyperal 1.0 | Granite 4.2 8B | Kaggle's free 2× T4, in PyTorch | 454 | 1.40 → 0.86 | 21 of 22 |

Every check comes from something the studio's site promises about Hyperal: who it is, the facts about the studio, its tone, translation, reading images, calling tools and simple math. [`training/test.py`](training/test.py) runs them, and [`models/README.md`](models/README.md) maps each promise to its test.

The [release](https://github.com/mothorn/hyperal/releases/tag/v1.0-granite) has both DoRA adapters and the 8B's trained image layers. The code that built them, including the image-encoder merge, the Kaggle route and an untested Google Cloud version, is in the repository at that tag. I removed it from the main branch when I closed the Granite line.

## How Hyperal is trained

Each model gets three sets of examples, written by the scripts in [`training/`](training/):

1. What the site says: questions written from the studio's site's own words ([`training/the studio-site.md`](training/the studio-site.md)), answered by the model itself with the facts prompt ([`training/facts.txt`](training/facts.txt)) inside the training data.
2. Tool calls, so the studio's browser can drive web pages with it.
3. Images: a bigger open model looks at licensed COCO photos and writes the answers.

The Granite models used DoRA (a LoRA variant) on the last 16 layers, rank 16, scale 4, for two passes with a cosine learning rate.

## What's in this repository

- [`lazy-train/`](lazy-train/) is a free local trainer: give it a Hugging Face model and an examples file, and it checks the model is supported before downloading, trains in MLX, merges, converts to GGUF and installs into Ollama. I tested it on Qwen3-VL 2B, Gemma 4 E2B, Granite 4 1B, SmolLM2 and Pythia.
- [`training/`](training/) has the scripts that write the training data, the site checks, and a sandbox for running code the models write.
- [`models/`](models/) has the plans for Spark and Titan and my research on training them.
- [`exam/`](exam/) is the plan for an exam the models never see during training. It's on hold.
- [`brand/`](brand/) has the Hyperal logos.

## What went wrong, and what I learned

- Too big an adapter makes a model forget. Training all layers at rank 32 made a 2B model lose skills it already had, and a scale of 20 made training blow up. A third pass made held-back loss go up.
- Copying another model's answers broke things. An earlier model trained on another model's answers stopped translating once it had a system prompt. Training it on its own answers, with the facts prompt inside the training data, fixed that.
- 16 GB of memory is a hard limit. Loading a 17 GB model froze the Mac until the watchdog restarted it (1 December). Now [`training/ollama.py`](training/ollama.py) keeps one model loaded at a time and refuses anything over 11 GB.
- The 8-bit 8B didn't fit. With its eyes it's 10.5 GB, more than the GPU can hold with a 16k context, so Ollama spilled it into RAM and swap grew 4 GB. I shipped the Q4_K_M instead.
- More steps wouldn't have helped. Held-back loss stopped improving around step 310 for Fast and step 225 for Hyperal 1.0. Better data is the next lever.
- Both models still miss things. Neither reads the "Think ahead" headline off a screenshot of the studio's site. Fast gets "17% of 240" wrong (plain Granite 3B does too) but gets it right with thinking turned on.

## What's next

Next are two much larger models: Hyperal Spark 1.0 for everyday use, on Inkling 2 Mini, and Hyperal Titan 1.0 for coding, on Ornith 1.5 122B. Both need more memory than this Mac has, so they will train on cloud GPUs. [`models/TRAINING-RESEARCH.md`](models/TRAINING-RESEARCH.md) is my research on training them better, from papers, Reddit and YouTube. The biggest change it points to is on-policy distillation: the model writes its own answers and a stronger teacher scores them, instead of the model copying the teacher's text.

## How I built it

I set the goals, picked the models and methods, and made the calls on cost and tradeoffs. Most of the code was written by Claude Code, Anthropic's coding agent, working under my direction, and many of the notes in this repo are its write-ups of what we did and measured.

## Running it

This was built for my own machine, not as a polished package. It expects an Apple Silicon Mac with Ollama and Python. Start with [`lazy-train/README.md`](lazy-train/README.md). The model weights aren't in this repo; the Granite adapters are in the release.

## Credits and licenses

- My code is under the Apache 2.0 license ([`LICENSE`](LICENSE)).
- IBM Granite 4.2 and Granite Vision 5.0, which the release builds on, are Apache 2.0.
- The COCO 2017 photos aren't included. [`training/images/coco/SOURCES.tsv`](training/images/coco/SOURCES.tsv) lists each one with its license.
- The logos in [`brand/`](brand/) are my former collaborator's studio' marks, drawn from the human-made the studio's site mark. They aren't covered by the code license.
- my former collaborator, who owns my former collaborator's studio, named Hyperal and builds the website and the studio's browser.
