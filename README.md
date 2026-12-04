<p align="center"><img src="brand/hyperal-wordmark.png" alt="Hyperal" width="360"></p>

# Hyperal

Hyperal is my own AI assistant, the Roblox studio where I'm the lead developer. It's meant to run the chat on [the studio's site](https://the studio's site). This repository is the Granite version: two small models I fine-tuned and run on a Mac mini, plus the tools that train, test and install them.

## Where it started

On 30 October 2026 I watched Andrej Karpathy's "Let's build GPT: from scratch, in code, spelled out" and decided to rebuild his tiny GPT in C#. That project, [TinyGPT](https://github.com/mothorn/TinyGPT), is how I learned what a transformer does one layer at a time. By mid-November I wanted a model people could actually talk to, so I dropped TinyGPT and started Hyperal (the name is my friend my former collaborator's pick, from the studio). What the video taught me about fine-tuning is written up in [`training/KARPATHY-LESSONS.md`](training/KARPATHY-LESSONS.md).

## The two models

| Model | Base | Trained on | Training steps | Held-back loss | Site checks passed |
|---|---|---|---|---|---|
| Hyperal 1.0 Fast | IBM Granite 4.2 3B + Granite Vision 5.0's image encoder | this Mac, in MLX | 473 | 1.38 → 0.92 | 19 of 21 |
| Hyperal 1.0 | IBM Granite 4.2 8B + the same image encoder | Kaggle's free 2× T4 GPUs, in PyTorch | 454 | 1.40 → 0.86 | 21 of 22 |

Hyperal 1.0 ships as a 6.5 GB Q4_K_M file and runs fully on the Mac's GPU through Ollama.

Every check comes from something the studio's site promises about Hyperal: who it is, the facts about the studio, its tone, translation, reading images, calling tools and simple math. [`training/test.py`](training/test.py) runs them, and [`models/README.md`](models/README.md) maps each promise to its test.

## How it's trained

Each model gets three sets of examples:

1. What the site says: questions written from the studio's site's own words ([`training/the studio-site.md`](training/the studio-site.md)), answered by the model itself with the facts prompt ([`training/facts.txt`](training/facts.txt)) in the training data.
2. Tool calls, so the agent browser my former collaborator is building can drive web pages with it.
3. Images: a bigger open model, Ornith 1.5, looks at 500 licensed COCO photos and writes the answers. Fast learned from the 9B; Hyperal 1.0 learned from the 35B on Kaggle.

Both use DoRA (a LoRA variant) on the last 16 layers, rank 16, scale 4, two passes, with a cosine learning rate.

The parts of the repo:

- [`lazy-train/`](lazy-train/) is a free local trainer: give it a Hugging Face model and an examples file, and it checks the model is supported before downloading, trains in MLX, merges, converts to GGUF and installs into Ollama. I tested it on Qwen3-VL 2B, Gemma 4 E2B, Granite 4 1B, SmolLM2 and Pythia.
- [`training/vision/`](training/vision/) gives Granite its eyes. A DoRA can't add sight, so I merged IBM's Granite Vision 5.0 image encoder onto each Granite 4.2. IBM's vision model is built on a Granite 3B, so its projectors fit Fast as they are. For the 8B, I kept IBM's projectors and bridged their last layer to the 8B's 4,096 width with a least-squares map between the two models' token embeddings, then trained only that layer.
- [`training/kaggle/`](training/kaggle/) trains Hyperal 1.0 for free. T4s have no bfloat16, so it trains in FP16 with loss scaling, splits the model across both 16 GB cards, and loads weights one tensor at a time because Kaggle gives about 30 GB of RAM. The whole run used about 8.8 of the week's 30 free GPU hours.
- [`training/cloud/`](training/cloud/) is the same pipeline for Google Cloud, checked against the MLX code by [`test_pt.py`](training/cloud/test_pt.py). It has never run, because cloud billing isn't set up.

## What went wrong, and what I learned

- Too big an adapter makes a model forget. Training all layers at rank 32 made a 2B model lose skills it already had, and a scale of 20 made training blow up. A third pass made held-back loss go up.
- Copying another model's answers broke things. An earlier model trained on another model's answers stopped translating once it had a system prompt. Training it on its own answers, with the facts prompt inside the training data, fixed that.
- 16 GB of memory is a hard limit. Loading a 17 GB model froze the Mac until the watchdog restarted it (1 December). Now [`training/ollama.py`](training/ollama.py) keeps one model loaded at a time and refuses anything over 11 GB.
- The 8-bit 8B didn't fit. With its eyes it's 10.5 GB, more than the GPU can hold with a 16k context, so Ollama spilled it into RAM and swap grew 4 GB. I shipped the Q4_K_M instead.
- More steps wouldn't have helped. Held-back loss stopped improving around step 310 for Fast and step 225 for Hyperal 1.0. Better data is the next lever.
- Both models still miss things. Neither reads the "Think ahead" headline off a screenshot of the studio's site. Fast gets "17% of 240" wrong (plain Granite 3B does too) but gets it right with thinking turned on.

## What's next

I've paused the Granite line as of 4 December 2026. Next are two much larger models: Hyperal Spark 1.0 for everyday use, on Inkling 2 Mini, and Hyperal Titan 1.0 for coding, on Ornith 1.5 122B. They need far more hardware than this Mac or Kaggle has. [`models/TRAINING-RESEARCH.md`](models/TRAINING-RESEARCH.md) is my research on training them better, from papers, Reddit and YouTube. The biggest change it points to is on-policy distillation: the model writes its own answers and a stronger teacher scores them, instead of the model copying the teacher's text.

## How I built it

I set the goals, picked the models and methods, and made the calls on cost and tradeoffs. Most of the code was written by Claude Code, Anthropic's coding agent, working under my direction, and many of the notes in this repo are its write-ups of what we did and measured.

## Running it

This was built for my own machine, not as a polished package. It expects an Apple Silicon Mac with Ollama and Python. Start with [`lazy-train/README.md`](lazy-train/README.md); the image-encoder build is explained in [`training/vision/README.md`](training/vision/README.md), and the Kaggle route in [`training/kaggle/hyperal-1.0.sh`](training/kaggle/hyperal-1.0.sh), which needs your own Kaggle account and API token. The model weights aren't in this repo.

## Credits and licenses

- My code is under the Apache 2.0 license ([`LICENSE`](LICENSE)).
- IBM Granite 4.2 and Granite Vision 5.0 are Apache 2.0.
- The COCO 2017 photos aren't included. [`training/images/coco/SOURCES.tsv`](training/images/coco/SOURCES.tsv) lists each one with its license.
- The logos in [`brand/`](brand/) are my former collaborator's studio' marks, drawn from the human-made the studio's site mark. They aren't covered by the code license.
- my former collaborator, who owns my former collaborator's studio, named Hyperal and builds the website and the studio's browser, the agent browser it's for.
