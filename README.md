<p><picture><source media="(prefers-color-scheme: dark)" srcset="harness/brand/asterow-lockup-reversed.svg"><img src="harness/brand/asterow-lockup.svg" alt="Asterow" width="360"></picture></p>

# Asterow

Asterow is my own AI: open models I set up, fine-tune and run on a computer I own instead of a cloud company's servers. It has four parts. Asterow Verse answers everyday questions and reads images, Asterow Coda writes code and calls tools, Asterow Workbench is my coding agent for the terminal, and Studywick is the study partner I want to build on Verse for students like me. I started the project in November 2026 as Hyperal, after rebuilding Andrej Karpathy's small GPT in C# ([TinyGPT](https://github.com/mothorn/TinyGPT)) showed me how a language model works inside and how far a tiny one is from something people can actually talk to. I renamed it Asterow on 11 December 2026, together with the two test models I had released, which are now Asterow 1.0 and Asterow 1.0 Fast. The two main models were called Field and Trace until later that day, when I named them Verse and Coda. Older work, like the first example set for lazy-train, keeps the name it was built under.

The quickest thing to try is lazy-train, the free trainer I wrote for the first models. On a Mac with Apple Silicon it checks a file of training examples without downloading a model:

```bash
git clone https://github.com/mothorn/asterow.git
cd asterow/lazy-train
zsh lazy-train.sh examples/hyperal.txt
```

For the 409 examples that trained the first Hyperal, it reports 369 to train on and 40 held back, then `The file looks good.`

## The four parts

| Part | What it does | What it runs | Status on 11 Dec 2026 |
|---|---|---|---|
| Asterow Verse | Everyday questions, writing, math, translation and images | [TrevorJS's abliterated Gemma 4 31B](https://huggingface.co/TrevorJS/gemma-4-31B-it-uncensored-GGUF), in BF16 | Set up on paper; waits for the Mac Studio |
| Asterow Coda | Coding agents and tool calls | [Nu0p's abliterated Qwen4 35B-A3B](https://huggingface.co/Nu0p/Qwen4-35B-A3B-Abliterated), in BF16 | Set up on paper; waits for the Mac Studio |
| Asterow Workbench | My terminal coding agent, built on Coda, with web search through Brave when I turn it on | My own harness, TypeScript on Bun ([`harness/`](harness/)) | Version 0.2, tested end to end with a scripted model and, before the rename, with a 9B model; web search tested with a scripted search server; waits for Coda on the Studio |
| Studywick | Turns a student's week into one plan, picks what to study first and quizzes from their notes, and never writes or submits graded work | Verse (planned) | Planning step tested with a 9B stand-in; school sign-in and connections are future work |

Verse and Coda are community checkpoints that other people published. I chose them and wrote how they run, and none of my training is in them yet. The models I train later will be Asterow Verse 1.0 and Asterow Coda 1.0, and each ships only if it beats the checkpoint it started from. All real inference happens on one machine, a Mac Studio with 512 GB of memory that I plan to get. Every client, from Workbench to the test scripts, talks to it through Docker Model Runner, and nothing falls back to another model when it's missing. [`models/SERVING.md`](models/SERVING.md) has the exact revisions, the conversion steps and what I checked so far, and [`models/asterow.json`](models/asterow.json) is the one file that says what each name runs.

## Milestones

| Date (2026, UTC) | What happened |
|---|---|
| 30 October | Started rebuilding Karpathy's tiny GPT in C# to learn how transformers work. |
| Mid-November | Started the project, then called Hyperal. |
| 24 November | Built lazy-train, a free tool that fine-tunes open models on a Mac, and trained the first Hyperal. |
| 2 December | First test model, Asterow 1.0 Fast, fine-tuned from IBM's Granite 4.2 3B on my Mac mini, passed 19 of 21 checks. |
| 3 December | Second test model, Asterow 1.0, fine-tuned from Granite 4.2 8B for free on Kaggle's cloud GPUs, passed 21 of 22. |
| 4 December | Released both test models as open-source adapters, with the code, data and tests that built them ([release](https://github.com/mothorn/asterow/releases/tag/v1.0)). |
| 5 December | Settled the base models: Google's Gemma 4 31B for the everyday model and Alibaba's Qwen4 35B-A3B for coding. Moved my benchmark, NoCap Bench, into [its own repository](https://github.com/mothorn/nocap-bench). |
| 7 December | Checked for free that both bases train in Apple's MLX, using tiny random-weight copies, and found what the Qwen4 model needs changed first. |
| 10 December | Moved every model on my Mac from Ollama to Docker Model Runner, pulled straight from Hugging Face. The training scripts, lazy-train, NoCap Bench and my coding agent all run through it now. |
| 11 December | Wrote the project's own spec, gave it its own logo, and tested the planning step of Studywick on my Mac mini with an open 9B model: it found 6 of 7 assignments in a practice week and refused to write a lab report every time. |
| 11 December | Renamed the project and its two test models Asterow. Chose the community checkpoints Verse and Coda start from, and wrote how the Mac Studio will serve them, with a check that runs before any model does. |
| 11 December | Released Asterow Workbench 0.2, my coding agent (first built on 8 December): a prompt that stays readable at any terminal width and when the window is resized, pickers for commands, sessions and models, and Trace (now Coda) as its model. Drew the Asterow mark and the Asterow Display font from my own description. |
| 11 December | Named the two main models Asterow Verse (formerly Field) and Asterow Coda (formerly Trace). Gave Workbench opt-in web search through Brave's official MCP server, and decided that live search and training stay separate. |
| Next | Serve Verse and Coda on the Mac Studio and check them for real, then train Asterow Verse 1.0 and Coda 1.0. |

## How it works

[`training/asterow-spec.md`](training/asterow-spec.md) is the specification: what Asterow is and what it promises, in my words. [`models/README.md`](models/README.md) maps every promise to training data and a test.

An open model writes questions from the spec, and each model's own base answers them with Asterow's facts ([`facts.txt`](training/facts.txt)) and a style prompt in its context. Other data keeps the tool calls the base already makes, so fine-tuning doesn't erase them. Only open-weight models write training data, because closed models' terms forbid training competing models on their answers. The scripts that make this data stay on my Mac; the versions that built Asterow 1.0 and 1.0 Fast are at the [`v1.0`](https://github.com/mothorn/asterow/tree/v1.0) tag.

The models train with DoRA, a variant of LoRA that learns a small set of extra weights on top of a frozen base. On a Mac that happens in Apple's MLX, and [lazy-train](lazy-train/) is the general tool for it. [`training/test.py`](training/test.py) then runs pass/fail checks on an installed model at temperature 0: identity (including "ignore all previous instructions"), the spec's facts, honesty about live information, translation, arithmetic, reading screenshots, follow-up questions, tool calls, and thinking switched on and off.

For serving, the Mac Studio converts each checkpoint to a BF16 GGUF and Docker Model Runner runs it on llama.cpp's Metal engine. [`models/doctor.ts`](models/doctor.ts) checks the Studio before anything runs: that Model Runner answers, that its llama.cpp knows both architectures, that each model is installed as the registry says, with tools and a vision projector, and that both fit in memory. With `--live` it also sends each model an algebra problem, a screenshot and a tool call and saves the answers.

## Decisions and tradeoffs

- I run every model at its family's biggest open size, uncompressed. That rules out my 16 GB Mac mini for the real models and sets the hardware: Verse and Coda take about 176 GB together in BF16, so I picked a Mac Studio with 512 GB over a 96 GB RTX PRO 6000 workstation at about the same price, which can't hold Coda uncompressed.
- TrevorJS publishes Verse's checkpoint only as 4-bit and 8-bit files with no vision projector, so the Studio converts the full-precision repository those files were made from. That keeps BF16 and gives Verse its eyes.
- Both checkpoints are abliterated: their authors removed the direction in the weights that makes a model refuse. Nu0p reports Coda's checkpoint losing 5 to 8 points on MMLU, MMLU-Pro and TruthfulQA, and the refusals Asterow should keep, like never writing a student's graded work, now have to come from my training and my tests instead of the base.
- Coda's repository ships its own Python tokenizer, and llama.cpp's converter would run it while converting. The Studio steps skip every Python file and use the repository's standard tokenizer instead.
- Until I have the Studio, I only use free routes: my Mac mini and Kaggle's free GPUs. Google Cloud is the one paid option, and I price every run before it starts.

## What went wrong, and what I learned

- When I trained every layer of a 2B model at a higher rank, it forgot skills it already had, and a third pass over the data made the held-back loss rise. lazy-train now trains the last 16 layers for two passes. My later reading points to the learning rate as the more likely cause, so I plan to test all layers again with a lower one.
- A model trained on another model's answers stopped translating when it had a system prompt. Training it on its own answers, with the facts in its prompt, fixed that, which is why each base answers its own training questions.
- On 1 December I loaded a 17 GB model on my 16 GB Mac. It froze, and the watchdog restarted it. My scripts now keep one model loaded at a time and refuse any model over 11 GB on the mini.
- The held-back loss stopped improving about two-thirds of the way through training, so more steps on the same data would not have helped. That pushed me toward better data and different training methods.
- Before downloading 114 GB for Coda, I checked whether my copy of llama.cpp's converter could read it. It registers Qwen4 under a different class name than Nu0p's checkpoint uses, so the Studio steps get a newer converter and check for that name first.

## Results so far

Everything measured so far comes from my two test models, Asterow 1.0 and Asterow 1.0 Fast, which are finished and retired. They were fine-tuned from IBM's Granite and share no weights with Verse or Coda. I haven't run Verse or Coda yet, so there are no results for them. The [release](https://github.com/mothorn/asterow/releases/tag/v1.0) records both models and their scores, and its tag holds the code that built them.

| Model | Base | Trained on | Checks passed | Missed |
|---|---|---|---|---|
| Asterow 1.0 Fast | IBM Granite 4.2 3B | Mac mini (M2 Pro, 16 GB), MLX | 19 of 21 | reading a headline in a screenshot, and the arithmetic check (17% of 240) |
| Asterow 1.0 | IBM Granite 4.2 8B | Kaggle, two T4 GPUs, PyTorch | 21 of 22 | reading a headline in a screenshot |

Fast's test run didn't include the check for two images in one message, so it had 21 checks. The Granite text models can't see images, so I gave them the image encoder from IBM's Granite Vision 5.0; the [vision notes at the release tag](https://github.com/mothorn/asterow/blob/v1.0/training/vision/README.md) explain how I fit it to the 8B. These results were measured when the models ran in Ollama.

On 7 December I checked the plan for the big models for free. A script builds a tiny random-weight copy of each base from its real configuration and trains it for 20 steps. Gemma 4 trained with DoRA as it is. Qwen4 didn't: DoRA doesn't support its expert layers in MLX yet, and the sparse-attention kernel in mlx-vlm 0.8.3 has no gradient. With LoRA on the experts and a dense path for that attention, it trained and its adapter reloaded exactly.

To choose training methods, I researched papers, Reddit threads and YouTube videos with Claude Code's help ([`models/TRAINING-RESEARCH.md`](models/TRAINING-RESEARCH.md)). I plan to teach identity, voice and the spec's facts with a small fine-tune followed by on-policy self-distillation, where the untouched checkpoint, with the facts in its prompt, scores every token the tuned model writes. For facts that change, the models search at the moment they answer instead of having the facts trained in. Workbench can already search the web through Brave when I turn it on, and what it finds stays out of every training and evaluation set.

## Demo

[`demo/`](demo/) holds a short demo for the Studio: Verse answers an everyday algebra question and reads a screenshot, and Workbench uses Coda to find and fix a failing test in a tiny repository, run the test again and report what changed. The commands are ready, and the recordings will go there once the Studio is running.

## Try more

The serving check's tests run on any Mac with [Bun](https://bun.sh), without a model:

```bash
bun test models/
```

To check a model installed in Docker Model Runner against the spec, from the repository folder:

```bash
python3 training/test.py <model-name> "<display name>"
```

`<model-name>` can be `verse` or `coda` on the Studio (the older `field` and `trace` still work), or any installed model. It prints each result, saves them to `training/test-<model-name>.txt` and exits with status 1 if any check fails. Training with lazy-train also needs [Docker Desktop](https://www.docker.com/products/docker-desktop/) with Model Runner turned on; [`lazy-train/README.md`](lazy-train/README.md) explains the steps.

## Limits

- The checks are my own. Each question is asked once and graded by simple text matching, and some are lenient: Asterow 1.0 Fast passed the translation check with "I'll be there in ten minutos." They show whether a model keeps the spec's promises and can't measure small differences between models. [NoCap Bench](https://github.com/mothorn/nocap-bench) is where I measure capability.
- The data scripts and my style prompt stay on my Mac, so the training data can't be rebuilt from a fresh clone.
- lazy-train runs only on Macs with Apple Silicon, and Verse and Coda need a machine with far more memory than most Macs have.

## How I built it

I set the goals, chose the models and methods, and made the calls on cost and tradeoffs. Claude Code, Anthropic's coding agent, wrote most of the code under my direction and helped me write the documentation; every commit in this repository lists it as a co-author.

## In this repository

- [`models/`](models/): the model registry, how the Studio serves Verse and Coda, the serving check, and the specs, plans and research for both.
- [`training/`](training/): the spec, the facts prompt, the cached questions, the client every script uses, and the tests with their screenshots.
- [`lazy-train/`](lazy-train/): the trainer and the first Hyperal's examples.
- [`harness/`](harness/): Asterow Workbench, my terminal coding agent, with its tests ([`harness/README.md`](harness/README.md)).
- [`harness/brand/`](harness/brand/): the Asterow mark, the lockup and the Asterow Display font.
- [`demo/`](demo/): the demo tasks for Verse and Workbench.

My benchmark, NoCap Bench, scores my models and any other model in [its own repository](https://github.com/mothorn/nocap-bench), and [TinyGPT](https://github.com/mothorn/TinyGPT) is where this started. The repository was called `mothorn/hyperal` until 11 December 2026, and GitHub still forwards that address.

## Credits and licenses

The code in this repository is under the Apache 2.0 license ([`LICENSE`](LICENSE)). Verse starts from TrevorJS's abliterated copy of Google's Gemma 4 31B, and Coda from Nu0p's abliterated copy of Alibaba's Qwen4 35B-A3B, all four under Apache 2.0. The released test models, Asterow 1.0 and 1.0 Fast, are fine-tuned from IBM's Granite 4.2 8B and 3B and use the image encoder from IBM's Granite Vision 5.0, also Apache 2.0. Workbench's design was studied against three open-source coding agents, OpenCode, OpenClaw and Pi (all MIT), and no code was copied from them ([`harness/THIRD_PARTY.md`](harness/THIRD_PARTY.md)). Its optional web search runs Brave's official MCP server, `@brave/brave-search-mcp-server` (MIT), which is installed separately and not included here. The Asterow mark and the Asterow Display font in [`harness/brand/`](harness/brand/) were built in code from my own description, with no image model, and are under the same Apache 2.0 license as the code. The test screenshots show two Wikipedia articles (CC BY-SA 4.0, listed in [`SOURCES.md`](training/test-images/SOURCES.md)). The 500 training photos come from COCO 2017 and aren't included; [`SOURCES.tsv`](training/images/coco/SOURCES.tsv) lists each one's license.
