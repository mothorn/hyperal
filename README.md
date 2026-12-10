<p align="center"><img src="brand/hyperal-wordmark.png" alt="Hyperal" width="360"></p>

# Hyperal

Hyperal is an AI assistant I'm building for my former collaborator's studio, the Roblox studio where I'm the lead developer. It will answer in the chat on [the studio's site](https://the studio's site) and drive the studio's browser, the AI browser my friend my former collaborator built. Each Hyperal model is an open model that I fine-tune so it knows who it is and keeps the promises the studio's site makes about Hyperal, while still calling tools and reading images. I started the project after rebuilding Andrej Karpathy's small GPT in C# ([TinyGPT](https://github.com/mothorn/TinyGPT)), which showed me how a language model works inside and how far a tiny one is from something people can actually talk to.

## Milestones

| Date (2026, UTC) | What happened |
|---|---|
| 30 October | Started rebuilding Karpathy's tiny GPT in C# to learn how transformers work. |
| Mid-November | Started Hyperal. my former collaborator, who owns my former collaborator's studio, named it. |
| 24 November | Built lazy-train, a free tool that fine-tunes open models on a Mac, and trained the first Hyperal. |
| 2 December | First test model, Hyperal 1.0 Fast on IBM's Granite 4.2 3B, trained on my Mac mini, passed 19 of 21 checks. |
| 3 December | Second test model, Hyperal 1.0 on Granite 4.2 8B, trained for free on Kaggle's cloud GPUs, passed 21 of 22. |
| 4 December | Released both test models as open-source adapters, with the code, data and tests that built them ([release](https://github.com/mothorn/hyperal/releases/tag/v1.0-granite)). |
| 5 December | Settled the main models' bases: Google's Gemma 4 31B for Spark and Alibaba's Qwen4 35B-A3B for Titan. Moved my benchmark, NoCap Bench, into [its own repository](https://github.com/mothorn/nocap-bench). |
| 7 December | Checked for free that both bases train in Apple's MLX, using tiny random-weight copies, and found what Titan needs changed first. |
| 10 December | Moved every model on my Mac from Ollama to Docker Model Runner, pulled straight from Hugging Face. The training scripts, lazy-train, NoCap Bench and Hyperal's own coding agent all run through it now. |
| Next | Train the main models, Hyperal Spark for everyday use and Hyperal Titan for coding, and publish each on Hugging Face once it beats its base model. |

## How it works

the studio's site is the specification. [`training/the studio-site.md`](training/the studio-site.md) holds the site's own words about Hyperal, last copied on 8 December 2026, and [`models/README.md`](models/README.md) maps every promise that is the model's job to training data and a test.

The scripts in [`training/`](training/) make the training data. An open model writes questions from the site's text, and the model's own base answers them with the studio's facts ([`facts.txt`](training/facts.txt)) and a style prompt in its context. Other scripts keep the tool calls the base already makes, so fine-tuning doesn't erase them, and teach the model to ask for an earlier image again, since the site resends only the text of past messages. Answers about photos come from a stronger open teacher. Only open-weight models write training data, because closed models' terms forbid training competing models on their answers.

The models train with DoRA, a variant of LoRA that learns a small set of extra weights on top of a frozen base model. On my Mac that happens in Apple's MLX. [lazy-train](lazy-train/) is the general tool: a single script I built that checks a Hugging Face model and a file of examples, trains a DoRA, merges it into the model and adds the result to Docker Model Runner. The Granite test models used its training settings and merge step, plus extra code for the image encoder.

[`training/test.py`](training/test.py) then runs 22 pass/fail checks on the installed model through Docker Model Runner, at temperature 0. They cover identity (including "ignore all previous instructions"), plan prices, honesty about live information, privacy, translation, arithmetic, reading screenshots of the studio's site, follow-up questions, tool calls, and thinking switched on and off.

My Mac mini has 16 GB of memory. Hyperal 1.0 Fast (3B) trained on it. The 8B was too much: using it to write its own training data pushed the Mac 11 GB into swap and filled the disk. Hyperal 1.0 trained on Kaggle's free pair of T4 GPUs instead, in PyTorch, in about 8.8 GPU hours. The Granite text models also can't see images, so I gave them the image encoder from IBM's Granite Vision 5.0. The 3B has the same shape as the language model inside Granite Vision, so IBM's projector layers fit unchanged. The 8B is wider, so I started each projector's last layer from a least-squares map between the two models' token embeddings, which share a vocabulary, and trained those layers along with the DoRA. The [vision notes at the release tag](https://github.com/mothorn/hyperal/blob/v1.0-granite/training/vision/README.md) have the details.

## What went wrong, and what I learned

- When I trained every layer of a 2B model at a higher rank, it forgot skills it already had. A third pass over the data made the held-back loss rise. lazy-train now trains the last 16 layers for two passes. My later reading points to the learning rate as the more likely cause of the forgetting, so I plan to test all layers again with a lower one.
- A model trained on another model's answers stopped translating when it had a system prompt. Training it on its own answers, with the facts in its prompt, fixed that, which is why each base now answers its own training questions.
- On 1 December I loaded a 17 GB model on my 16 GB Mac. It froze, and the watchdog restarted it. My scripts now keep one model loaded at a time and refuse any model over 11 GB.
- The held-back loss stopped improving about two-thirds of the way through training, so more steps on the same data would not have helped. That pushed me toward better data and different training methods.

## Try it

You need a Mac with Apple Silicon. lazy-train checks an examples file before it downloads any model:

```bash
git clone https://github.com/mothorn/hyperal.git
cd hyperal/lazy-train
zsh lazy-train.sh examples/hyperal.txt
```

For the included set of 450 Hyperal examples it reports 405 to train on and 45 held back, then `The file looks good.` If uv or Python 3.13 is missing, the script fetches it first. Training also needs [Docker Desktop](https://www.docker.com/products/docker-desktop/) with Model Runner turned on (`docker desktop enable model-runner --tcp=12434`) and downloads the base model; [`lazy-train/README.md`](lazy-train/README.md) explains the steps. For example:

```bash
zsh lazy-train.sh examples/hyperal.txt Qwen/Qwen3-VL-2B-Instruct my-hyperal
```

To check a model installed in Docker Model Runner against the site's promises, from the repository folder:

```bash
python3 training/test.py <model-name> "<display name>"
```

It prints each result, saves them to `training/test-<model-name>.txt` (with `/` and `:` written as `_`) and exits with status 1 if any check fails.

## Status on 10 December 2026

The Granite test models are finished and retired. The [release](https://github.com/mothorn/hyperal/releases/tag/v1.0-granite) holds their DoRA adapters, plus the trained projector layers for Hyperal 1.0, and its tag holds the code and data that built them.

| Model | Base | Trained on | Checks passed | Missed |
|---|---|---|---|---|
| Hyperal 1.0 Fast | Granite 4.2 3B | Mac mini (M2 Pro, 16 GB), MLX | 19 of 21 | reading a headline in a screenshot, and the arithmetic check (17% of 240) |
| Hyperal 1.0 | Granite 4.2 8B | Kaggle, two T4 GPUs, PyTorch | 21 of 22 | reading a headline in a screenshot |

Fast's test run didn't include the check for two images in one message, so it had 21 checks.

Spark and Titan aren't trained yet. At full precision (BF16) their bases take about 62.5 GB and 114 GB, far more than my 16 GB Mac mini has, so the plan is a Mac Studio with 512 GB of memory and Apple's MLX ([`models/`](models/) has their specs). On 7 December I checked that plan for free. A script builds a tiny random-weight copy of each base from its real configuration and trains it for 20 steps. Gemma 4 trained with DoRA as it is. Qwen4 didn't: DoRA doesn't support its expert layers in MLX yet, and the sparse-attention kernel in mlx-vlm 0.8.3 has no gradient. With LoRA on the experts and a dense path for that attention, it trained and its adapter reloaded exactly.

To choose methods for them, I researched papers, Reddit threads and YouTube videos with Claude Code's help ([`models/TRAINING-RESEARCH.md`](models/TRAINING-RESEARCH.md)). I plan to teach identity, voice and the site's facts with a small fine-tune followed by on-policy self-distillation: the tuned model writes its own answers, and the untouched base model, with the site's facts in its prompt, scores every token of them. In Thinking Machines' tests, this recovered most of the instruction-following that fine-tuning had cost. The specs also keep a DPO stage that ranks Hyperal's identity over the base's own. For facts that change, I plan to give the models web search instead of training the facts in.

Since 10 December every model on my Mac runs through Docker Model Runner, pulled from Hugging Face, and lazy-train adds the models it makes there. The Granite results above were measured when the models ran in Ollama.

my former collaborator released the studio's browser on 7 December and has put up a second chat site, [the old site](https://the old site), and the chat can now search the web. The new site calls its model Hyperal 1.0 Spark. The Spark described here isn't trained yet, so it isn't the model answering there.

## Limits

- The checks are my own. Each question is asked once and graded by simple text matching, and some are lenient: Hyperal 1.0 Fast passed the translation check with "I'll be there in ten minutos." They show whether a model keeps the site's promises and can't measure small differences between models. NoCap Bench is where I measure capability.
- The data scripts read a style prompt that I keep private and call open models through Docker Model Runner, so they don't run from a fresh clone. The data I made for the Granite models is at the `v1.0-granite` tag.
- lazy-train runs only on Macs with Apple Silicon.

## How I built it

I set the goals, chose the models and methods, and made the calls on cost and tradeoffs. Claude Code, Anthropic's coding agent, wrote most of the code under my direction and helped me write the documentation; every commit in this repository lists it as a co-author. my former collaborator builds the website and the studio's browser.

## In this repository

- [`lazy-train/`](lazy-train/): the trainer and the first Hyperal's examples.
- [`training/`](training/): the site's text, the facts prompt, the data scripts, and the tests with their screenshots.
- [`models/`](models/): specs, plans and research for Spark and Titan.
- [`brand/`](brand/): the Hyperal logos and the script that draws them from their fonts.

My benchmark, NoCap Bench, scores the Hyperal models and any other model. It has its own repository: [nocap-bench](https://github.com/mothorn/nocap-bench).

## Credits and licenses

The code in this repository is under the Apache 2.0 license ([`LICENSE`](LICENSE)). The released models build on IBM's Granite 4.2 and Granite Vision 5.0, also Apache 2.0. Hyperal's logo is set in Fraunces by Undercase Type, with Mulish by Vernon Adams for small text (both SIL Open Font License), in my former collaborator's studio' colors. The logos belong to my former collaborator's studio and aren't covered by the code license. The 500 training photos come from COCO 2017 and aren't included; [`SOURCES.tsv`](training/images/coco/SOURCES.tsv) lists each one's license.
