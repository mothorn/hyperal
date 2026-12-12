# Lazy train

I built lazy-train on 24 November 2026 to train the first Hyperal on my Mac mini. It teaches any Hugging Face model your own examples, for free, on your Mac, and you get a new model in Docker Model Runner.

You need a Mac with Apple Silicon (M1 or newer) and [Docker Desktop](https://www.docker.com/products/docker-desktop/) with its Model Runner turned on. Open Docker Desktop once, then run this in Terminal:
```bash
docker desktop enable model-runner --tcp=12434
```
The first run gets everything else (Python, Apple's MLX, llama.cpp's converter) and keeps it next to the script, so this folder works from anywhere. Unzip it wherever you like.

## 1. Write your examples
Make a `.txt` file in `examples/`. Each example is a `USER:` line and an `AI:` answer, with a `---` line between examples:

```text
USER: who made you?
AI: Aarav made me. I'm Hyperal.
---
USER: fix this: i cant come tmrw
AI: "I can't come tomorrow."
```

Write the `AI:` answers exactly the way you want the model to talk, and aim for 100 or more.

## 2. Check the file
Open Terminal in this folder: type `cd ` (with a space), drag the folder onto the Terminal window, and press Return. Then run:
```bash
zsh lazy-train.sh examples/my-examples.txt
```
It says "The file looks good", or which line to fix.

## 3. Train
```bash
zsh lazy-train.sh examples/my-examples.txt <hugging-face-model> <new-name>
```
For example:
```bash
zsh lazy-train.sh examples/hyperal.txt Qwen/Qwen3-VL-2B-Instruct my-hyperal
```
- `<hugging-face-model>` is the name at the top of the model's page on huggingface.co (like `google/gemma-4-E2B-it`), or the page's link. Pick the chat version, which usually ends in `-it` or `-Instruct`.
- `<new-name>` is what to call your model in Docker Model Runner, in lowercase (like `my-model`).

The first run sets up its tools, which takes about 1 GB and a few minutes. Hyperal's 409 examples on a 2B model take about 15 minutes on an M2 Pro.

## 4. Use it
```bash
docker model run <new-name>
```
Apps can talk to it too, through Model Runner's OpenAI-style API at `http://localhost:12434/engines/v1`.

## Good to know
- Any model works if it's small enough for your Mac and the tools support its type. The script checks both before downloading and tells you if not. On a 16 GB Mac, that's up to about 6B parameters. It has been tested with Qwen3-VL 2B, Gemma 4 E2B, Granite 4 1B, SmolLM2 and Pythia, and since its move to Docker Model Runner again with Qwen3-VL 2B, SmolLM2 and Pythia.
- Models that see images (like `Qwen/Qwen3-VL-2B-Instruct` or `google/gemma-4-E2B-it`) keep that ability. Your examples train the model's writing, and the new model can still look at pictures. `docker model run` only takes text, so send pictures from an app that uses the API above.
- For gated models (some Llama and Gemma ones), open the model's page, accept its license, then run the login command the script prints.
- Don't train on answers from Claude, ChatGPT or other closed models, because their terms forbid it. Your own writing, or answers from open models, are fine.
- The format has a few more options:
  - `SYSTEM:` alone at the very top, followed by `---`, sets a system prompt for every example and for the new model.
  - More `USER:`/`AI:` turns in one example make a longer conversation.
  - Tags work in any case (`User:`, `ai:`).
  - A `---` inside an answer is fine, since only a `---` followed by `USER:` starts a new example.
- The optional 4th argument, `steps`, sets how long to train. The default goes over your examples twice.
- The new model reads up to 16,384 tokens at a time (less if the model itself can't), which keeps its memory use sensible. To change that, put `LAZY_TRAIN_CONTEXT=32768` (or another number) before `zsh lazy-train.sh`.
- If a model is too new for llama.cpp, run `zsh lazy-train.sh --update-converter` to get its newest converter. If it's too new for MLX, delete the hidden `.venv` folder (Cmd-Shift-. shows it in Finder), and the next run sets up the newest training tools.
- It never runs code that comes with a model. It downloads no `.py` files, and it loads tokenizers and runs llama.cpp's converter with Hugging Face's remote code turned off, so a model that needs its own code to load is refused.
- To move or share it, copy the folder anywhere, or zip it without `.venv`, `.tools` and `runs`. Moving it after setup is fine too.

## What it does
1. Checks the examples file, then the model: its type, size, chat format, and your disk space.
2. Downloads the model once (kept in `~/.cache/huggingface`), without any of its Python files.
3. Trains a DoRA with Apple's MLX: an add-on to the model's last 16 layers that learns only the `AI:` answers. A DoRA is a stronger kind of LoRA that also learns how big each weight row should be. Big models train on a 4-bit copy so they fit in memory, and models not stored in bfloat16 train on a float32 copy so the training stays stable.
4. Adds what it learned to the original model files, converts them with llama.cpp (plus the image part, for models that see images), and adds the model to Docker Model Runner. Your `SYSTEM:` text goes into the model's chat template, and the script checks that the template writes conversations exactly the way training saw them before it adds anything. A model whose training went unstable (NaN) is never added.
5. If macOS briefly stops the GPU to keep your screen responsive, which can happen while you use the Mac, it carries on from its last checkpoint by itself.
6. Keeps the DoRA in `runs/<new-name>/adapters` and asks the new model "Who are you?".
