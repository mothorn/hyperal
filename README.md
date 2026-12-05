<p align="center"><img src="brand/hyperal-wordmark.png" alt="Hyperal" width="360"></p>

# Hyperal

Hyperal is an AI assistant I'm building for my former collaborator's studio, the Roblox studio where I'm the lead developer. It will run the chat on [the studio's site](https://the studio's site) and drive the studio's browser, the AI browser my friend my former collaborator is building. I started it after rebuilding Andrej Karpathy's small GPT in C# ([TinyGPT](https://github.com/mothorn/TinyGPT)), which showed me how a language model works inside and how far a tiny one is from something people can actually talk to.

## Milestones

| Date (2026) | What happened |
|---|---|
| 30 October | Started rebuilding Karpathy's tiny GPT in C# to learn how transformers work. |
| Mid-November | Started Hyperal. my former collaborator, who owns my former collaborator's studio, named it. |
| 24 November | Built lazy-train, a free tool that fine-tunes open models on a Mac, and trained the first Hyperal. |
| 2 December | First test model, Hyperal 1.0 Fast on IBM's Granite, trained on my Mac mini, passed 19 of 21 checks. |
| 3 December | Second test model, Hyperal 1.0, trained for free on Kaggle's cloud GPUs, passed 21 of 22. |
| 4 December | Open-sourced both test models ([release](https://github.com/mothorn/hyperal/releases/tag/v1.0-granite)). |
| 5 December | Settled the main models' bases: Google's Gemma 4 31B for Spark and Alibaba's Qwen4 35B-A3B for Titan. Moved my benchmark, NoCap Bench, into [its own repository](https://github.com/mothorn/nocap-bench). |
| Next | The main models: Hyperal Spark for everyday use and Hyperal Titan for coding, published on Hugging Face. |

## How I approached it

I turned every promise the studio's site makes about Hyperal into a test: who it is, the facts about the studio, its tone, translation, reading images, using tools and basic math. Each model is judged by how many it passes.

I didn't have a big budget or a powerful computer, so I worked with what I had. I built my own trainer for a 16 GB Mac mini, and when the larger model didn't fit, I moved its training to Kaggle's free GPUs. The base model I chose couldn't see images, so I attached a separate vision encoder to it and, for the larger model, trained the link between them.

## What went wrong, and what I learned

- Changing too much of a model made it forget skills it already had, and an extra pass over the data made it worse.
- A model trained on another model's answers stopped translating. Training it on its own answers fixed that.
- I crashed my Mac by loading a model bigger than its memory, so I added a safeguard that refuses anything too large.
- After a point, more training stopped helping. Better data matters more than more steps.

## What's next

Spark and Titan are the main Hyperal models: the ones the studio's site will serve and I'll publish on Hugging Face. The Granite models were tests for them. Both are far bigger than anything this Mac can train, so they will train on cloud GPUs. I researched better training methods for them in papers, Reddit threads and YouTube videos ([`models/TRAINING-RESEARCH.md`](models/TRAINING-RESEARCH.md)). The main idea I'm taking forward is on-policy distillation: the model writes its own answers and a stronger teacher model grades them, instead of the model copying the teacher.

## How I built it

I set the goals, chose the models and methods, and made the calls on cost and tradeoffs. Most of the code was written by Claude Code, Anthropic's coding agent, under my direction. my former collaborator builds the website and the studio's browser.

## In this repository

- [`lazy-train/`](lazy-train/): the trainer.
- [`training/`](training/): the scripts that make the training data, and the tests.
- [`models/`](models/): plans and research for the next models.
- [`brand/`](brand/): the Hyperal logos.

My benchmark, NoCap Bench, scores the Hyperal models and any other model. It has its own repository: [nocap-bench](https://github.com/mothorn/nocap-bench).

## Credits and licenses

My code is under the Apache 2.0 license ([`LICENSE`](LICENSE)). The released models build on IBM's Granite 4.2 and Granite Vision 5.0, also Apache 2.0. Hyperal's logo is set in Fraunces by Undercase Type, with Mulish by Vernon Adams for small text (both SIL Open Font License), in my former collaborator's studio' colours. The logos belong to my former collaborator's studio and aren't covered by the code license. The training photos come from COCO 2017 and aren't included; [`SOURCES.tsv`](training/images/coco/SOURCES.tsv) lists each one's license.
