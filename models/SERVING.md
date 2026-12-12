# Serving Asterow Verse and Coda on the Mac Studio

All real Asterow inference runs on one machine I own: a Mac Studio (M5 Ultra, 512 GB) running Docker Model Runner. Workbench, Studywick and the training scripts are clients. They run on the Studio itself or connect to it through a private endpoint. Hugging Face only supplies the weights, once; after that the Studio answers every request. There is no cloud inference and no fallback: if the Studio or a model is missing, the client says so and points here.

[`asterow.json`](asterow.json) is the one place that says what each name runs. Clients ask for `verse` or `coda` (the older `field` and `trace` still work), and the registry turns that into the exact Model Runner ID. [`doctor.ts`](doctor.ts) checks the Studio against it.

## Status on 11 December 2026

I don't have the Studio yet, so nothing below has run on it. Every speed, memory and quality number for Verse and Coda is pending until it does. What I checked from my Mac mini:

| Check | Result |
|---|---|
| Upstream revisions in `asterow.json` match Hugging Face | ✅ read from the Hugging Face API |
| Docker's bundled llama.cpp (Model Runner v1.2.10) knows both architectures | ✅ `gemma4` and `qwen4exp` are in its library (a string check, not a load) |
| Verse's bf16 source has a vision tower for `--mmproj` | ✅ its `config.json` has a `gemma4_vision` config |
| llama.cpp's newest converter (commit `cc063c9`, fetched by step 2) can convert both | ✅ it registers `Gemma4ForConditionalGeneration` and `Qwen4MoeForConditionalGeneration`, text and vision (my 24 November copy knew Qwen4 only as `Qwen4ExpForConditionalGeneration`) |
| Step 3's downloads, exactly as written | ✅ `hf download --dry-run` lists 11 files and 62.6 GB for Verse, and 39 files and 113.7 GB for Coda, with no `.py` or `abliteration/` files |
| The converter never runs a repository's own code | ✅ a test tokenizer whose code writes a file ran under llama.cpp's own converter, and not under step 4's wrapper |
| `doctor.ts` | ✅ 19 fixture tests pass; on the mini Model Runner answers, both models are pending, and the Disk line fails at 25 GB free |
| Verse text, Verse image input, Coda tool calls, speed, memory | ⏳ pending the Studio |

## The two models

| Alias | Model Runner ID | Upstream | Served as | Size (BF16) |
|---|---|---|---|---|
| `verse` | `asterow-field:31b-bf16` | [TrevorJS/gemma-4-31B-it-uncensored-GGUF](https://huggingface.co/TrevorJS/gemma-4-31B-it-uncensored-GGUF), converted from its bf16 source [TrevorJS/gemma-4-31B-it-uncensored](https://huggingface.co/TrevorJS/gemma-4-31B-it-uncensored) at `fd8c03d` | GGUF BF16 plus a BF16 vision projector | about 61.4 GB plus 1.2 GB |
| `coda` | `asterow-trace:35b-a3b-bf16` | [Nu0p/Qwen4-35B-A3B-Abliterated](https://huggingface.co/Nu0p/Qwen4-35B-A3B-Abliterated) at `a2879ef` | GGUF BF16 plus a BF16 vision projector | about 111 GB plus 0.9 GB |

Both are community checkpoints, not models I trained. Each is an abliterated copy of an Apache 2.0 base (Google's Gemma 4 31B-it and Alibaba's Qwen4 35B-A3B): its authors removed the refusal direction from the weights and did no other training. TrevorJS's GGUF release has only Q4_K_M and Q8_0 files and no vision projector, so I convert the bf16 repository it was made from; that keeps my rule of running each model uncompressed and gives Verse its eyes. Nu0p's release is BF16 safetensors, and Model Runner serves safetensors only through its vllm-metal backend, which ran a tiny model at under 2 tokens per second on my Mac on 10 December, so Coda becomes a GGUF too. The sizes are estimates from the source files; the real ones come from the doctor.

Models I train later keep the names I set for them, with the new model names: `asterow-verse-1.0:131b` and `asterow-coda-1.0:135b` (the base size plus 100). The Model Runner IDs above keep their old words, so the folders and builds in the steps below do too. Each ships only if it beats the checkpoint above.

## Steps on the Studio

These commands are written for the Studio and haven't been run yet. Paths assume the repository at `~/Source/asterow`.

1. Turn on Model Runner and check the machine:

   ```bash
   docker desktop enable model-runner --tcp=12434
   bun models/doctor.ts
   ```

   The doctor should show the endpoint, llama.cpp and Disk as ok, and both models and Memory as pending. Disk counts what steps 3 to 5 write before step 7 deletes the source and build files: about 188 GB for Verse and 338 GB for Coda.

2. Get llama.cpp's newest converter and confirm it knows both architectures before downloading 176 GB:

   ```bash
   zsh lazy-train/lazy-train.sh --update-converter
   lazy-train/.venv/bin/python -c "import sys; sys.path.insert(0, 'lazy-train/.tools/llama.cpp'); from conversion import TEXT_MODEL_MAP as t, MMPROJ_MODEL_MAP as v; print(*(a in t and a in v for a in ('Gemma4ForConditionalGeneration', 'Qwen4MoeForConditionalGeneration')))"
   ```

   It should print `True True`, for Verse and then Coda. A `False` means llama.cpp can't convert that model yet: stop there and leave it pending. `lazy-train/.tools/llama.cpp/COMMIT` records which llama.cpp commit made the builds.

3. Download each source at its pinned revision. Coda's repository ships its own Python tokenizer, and llama.cpp's converter loads tokenizers with `trust_remote_code=True`, which would run that code. So the download skips every `.py` file, and the standard tokenizer in its `tokenizer-compat/` folder (no `auto_map`, so no repository code) replaces the top-level one:

   ```bash
   uvx --from huggingface_hub hf download TrevorJS/gemma-4-31B-it-uncensored --revision fd8c03ddb7c828a1731d66f8a858b82b4c79b64d --local-dir ~/asterow/src/field
   uvx --from huggingface_hub hf download Nu0p/Qwen4-35B-A3B-Abliterated --revision a2879ef0bbba76bde2e2fa52a461bc35b8590db8 --exclude '*.py' --exclude 'abliteration/*' --local-dir ~/asterow/src/trace
   cp ~/asterow/src/trace/tokenizer-compat/{tokenizer.json,tokenizer_config.json,vocab.json,merges.txt,chat_template.jinja} ~/asterow/src/trace/
   ```

4. Convert each to BF16, then export its vision projector. lazy-train's `convert.py` runs llama.cpp's converter with repository code turned off and Hugging Face offline, so a tokenizer that needs its repository's code fails instead of running it. Coda's multi-token-prediction head is left out, because Model Runner has no way to use a draft head:

   ```bash
   mkdir -p ~/asterow/build
   PY=lazy-train/.venv/bin/python; CONVERT=lazy-train/.tools/convert.py
   $PY $CONVERT ~/asterow/src/field --outtype bf16 --outfile ~/asterow/build/field-bf16.gguf
   $PY $CONVERT ~/asterow/src/field --outtype bf16 --mmproj --outfile ~/asterow/build/field-mmproj-bf16.gguf
   $PY $CONVERT ~/asterow/src/trace --outtype bf16 --no-mtp --outfile ~/asterow/build/trace-bf16.gguf
   $PY $CONVERT ~/asterow/src/trace --outtype bf16 --mmproj --outfile ~/asterow/build/trace-mmproj-bf16.gguf
   ```

5. Package each into Model Runner under its Asterow ID, with the context size from `asterow.json` baked in. Without one, a GGUF loads at its full trained window (262,144 tokens for Gemma 4, about a million for Qwen4):

   ```bash
   docker model package --gguf ~/asterow/build/field-bf16.gguf --mmproj ~/asterow/build/field-mmproj-bf16.gguf --context-size 16384 asterow-field:31b-bf16
   docker model package --gguf ~/asterow/build/trace-bf16.gguf --mmproj ~/asterow/build/trace-mmproj-bf16.gguf --context-size 16384 asterow-trace:35b-a3b-bf16
   ```

   If the doctor later says a chat template doesn't take tools, repackage with `--chat-template` and the full path of the source's `chat_template.jinja`.

6. Check both, then test them for real:

   ```bash
   bun models/doctor.ts
   bun models/doctor.ts --live
   ```

   `--live` sends each model an algebra problem, a screenshot and a tool call, and saves the answers, timings, Model Runner version and each model's digest to `studio/results/`. Verse counts as vision-ready only after its image check passes here. After that, run the spec checks on the Studio itself (they read the model's files to see its projector): `python3 training/test.py field "Asterow Verse"` and `python3 training/test.py trace "Asterow Coda"`. They need no settings: the memory guard in `training/model_runner.py` lets a Mac load a model up to 11/16 of its memory, which is 352 GB on the Studio and 11 GB on my Mac mini.

7. Delete the sources and build files once the doctor passes. One uncompressed copy of each model is enough:

   ```bash
   rm -rf ~/asterow/src ~/asterow/build
   ```

At the peak, just before step 7, the Studio holds both sources, both builds and Model Runner's copies: about 525 GB.

## Reaching the Studio from another Mac

Model Runner's TCP port listens only on the Studio itself. From my other Macs I forward it over SSH to port 12435, because the Mac's own Model Runner already holds 12434, and point the clients at the forwarded port:

```bash
ssh -N -o ExitOnForwardFailure=yes -L 12435:127.0.0.1:12434 studio.local
export MODEL_RUNNER_HOST=http://127.0.0.1:12435
```

`MODEL_RUNNER_HOST` is the one endpoint setting every Asterow client reads. When ssh holds the port, `training/model_runner.py` leaves the memory limit to the Studio, and `doctor.ts` checks the Studio's endpoint and models but leaves memory, disk and Docker's llama.cpp to a run on the Studio itself. I won't put Model Runner on a public name without a key check in front of it.

## What changes with abliterated checkpoints

Both upstreams answer requests that their original models refuse. Two of Asterow's promises can't lean on the base model for that any more. Studywick must never write or submit graded work: my 10 December check of that boundary used a stand-in 9B model, so it runs again on Verse before Studywick uses Verse. And Asterow still refuses genuinely harmful requests: the refusal-calibration stage in each model's training plan now has to add that back on purpose, and the tests check it.
