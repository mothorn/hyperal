# Serving Asterow Field and Trace on the Mac Studio

All real Asterow inference runs on one machine I own: a Mac Studio (M5 Ultra, 512 GB) running Docker Model Runner. Workbench, Studywick and the training scripts are clients. They run on the Studio itself or connect to it through a private endpoint. Hugging Face only supplies the weights, once; after that the Studio answers every request. There is no cloud inference and no fallback: if the Studio or a model is missing, the client says so and points here.

[`asterow.json`](asterow.json) is the one place that says what each name runs. Clients ask for `field` or `trace`, and the registry turns that into the exact Model Runner ID. [`doctor.ts`](doctor.ts) checks the Studio against it.

## Status on 11 December 2026

I don't have the Studio yet, so nothing below has run on it. Every speed, memory and quality number for Field and Trace is pending until it does. What I checked from my Mac mini:

| Check | Result |
|---|---|
| Upstream revisions in `asterow.json` match Hugging Face | ✅ read from the Hugging Face API |
| Docker's bundled llama.cpp (Model Runner v1.2.10) knows both architectures | ✅ `gemma4` and `qwen4exp` are in its library (a string check, not a load) |
| Field's bf16 source has a vision tower for `--mmproj` | ✅ its `config.json` has a `gemma4_vision` config |
| My local llama.cpp converter can convert Field | ✅ it registers `Gemma4ForConditionalGeneration`, text and vision |
| My local llama.cpp converter can convert Trace | ❌ it registers Qwen4 only as `Qwen4ExpForConditionalGeneration`, and this checkpoint says `Qwen4MoeForConditionalGeneration` (step 2 fixes that) |
| `doctor.ts` | ✅ 12 fixture tests pass; on the mini it correctly reports Model Runner as down |
| Field text, Field image input, Trace tool calls, speed, memory | ⏳ pending the Studio |

## The two models

| Alias | Model Runner ID | Upstream | Served as | Size (BF16) |
|---|---|---|---|---|
| `field` | `asterow-field:31b-bf16` | [TrevorJS/gemma-4-31B-it-uncensored-GGUF](https://huggingface.co/TrevorJS/gemma-4-31B-it-uncensored-GGUF), converted from its bf16 source [TrevorJS/gemma-4-31B-it-uncensored](https://huggingface.co/TrevorJS/gemma-4-31B-it-uncensored) at `fd8c03d` | GGUF BF16 plus a BF16 vision projector | about 61.4 GB plus 1.2 GB |
| `trace` | `asterow-trace:35b-a3b-bf16` | [Nu0p/Qwen4-35B-A3B-Abliterated](https://huggingface.co/Nu0p/Qwen4-35B-A3B-Abliterated) at `a2879ef` | GGUF BF16 plus a BF16 vision projector | about 111 GB plus 0.9 GB |

Both are community checkpoints, not models I trained. Each is an abliterated copy of an Apache 2.0 base (Google's Gemma 4 31B-it and Alibaba's Qwen4 35B-A3B): its authors removed the refusal direction from the weights and did no other training. TrevorJS's GGUF release has only Q4_K_M and Q8_0 files and no vision projector, so I convert the bf16 repository it was made from; that keeps my rule of running each model uncompressed and gives Field its eyes. Nu0p's release is BF16 safetensors, and Model Runner serves safetensors only through its vllm-metal backend, which ran a tiny model at under 2 tokens per second on my Mac on 10 December, so Trace becomes a GGUF too. The sizes are estimates from the source files; the real ones come from the doctor.

Models I train later keep the names I set for them: `asterow-field-1.0:131b` and `asterow-trace-1.0:135b` (the base size plus 100). Each ships only if it beats the checkpoint above.

## Steps on the Studio

These commands are written for the Studio and haven't been run yet. Paths assume the repository at `~/Source/hyperal`.

1. Turn on Model Runner and check the machine:

   ```bash
   docker desktop enable model-runner --tcp=12434
   bun models/doctor.ts
   ```

   The doctor should show the endpoint and llama.cpp as ok, and both models as pending.

2. Get a llama.cpp converter that knows Trace's architecture. lazy-train keeps one in `lazy-train/.tools`; deleting that folder makes the next lazy-train run fetch the newest. Before downloading 114 GB, confirm the converter registers the name in Trace's `config.json`:

   ```bash
   rm -rf lazy-train/.tools && zsh lazy-train/lazy-train.sh lazy-train/examples/hyperal.txt
   grep -rl 'Qwen4MoeForConditionalGeneration' lazy-train/.tools/llama.cpp/conversion/
   ```

   No file listed means llama.cpp can't convert Trace yet. Stop there and leave Trace pending.

3. Download each source at its pinned revision. Trace's repository ships its own Python tokenizer, and llama.cpp's converter loads tokenizers with `trust_remote_code=True`, which would run that code. So the download skips every `.py` file, and the standard tokenizer in its `tokenizer-compat/` folder (no `auto_map`, so no repository code) replaces the top-level one:

   ```bash
   uvx --from huggingface_hub hf download TrevorJS/gemma-4-31B-it-uncensored --revision fd8c03ddb7c828a1731d66f8a858b82b4c79b64d --local-dir ~/asterow/src/field
   uvx --from huggingface_hub hf download Nu0p/Qwen4-35B-A3B-Abliterated --revision a2879ef0bbba76bde2e2fa52a461bc35b8590db8 --exclude '*.py' 'abliteration/*' --local-dir ~/asterow/src/trace
   cp ~/asterow/src/trace/tokenizer-compat/{tokenizer.json,tokenizer_config.json,vocab.json,merges.txt,chat_template.jinja} ~/asterow/src/trace/
   ```

4. Convert each to BF16, then export its vision projector. Trace's multi-token-prediction head is left out, because Model Runner has no way to use a draft head:

   ```bash
   PY=lazy-train/.venv/bin/python; CONVERT=lazy-train/.tools/llama.cpp/convert_hf_to_gguf.py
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

   If the doctor later says a chat template doesn't take tools, repackage with `--chat-template` pointing at the source's `chat_template.jinja`.

6. Check both, then test them for real:

   ```bash
   bun models/doctor.ts
   bun models/doctor.ts --live
   ```

   `--live` sends each model an algebra problem, a screenshot and a tool call, and saves the answers, timings, Model Runner version and each model's digest to `studio/results/`. Field counts as vision-ready only after its image check passes here. After that, run the spec checks on the Studio itself (they read the model's files to see its projector): `python3 training/test.py field "Asterow Field"`.

7. Delete the sources and build files once the doctor passes. One uncompressed copy of each model is enough.

The Studio needs room for a source and its build at the same time: about 125 GB for Field and 225 GB for Trace, on top of the models Model Runner keeps.

## Reaching the Studio from another Mac

Model Runner's TCP port listens only on the Studio itself. From my other Macs I forward it over SSH and point the clients at the forwarded port:

```bash
ssh -N -L 12434:127.0.0.1:12434 studio.local
export MODEL_RUNNER_HOST=http://127.0.0.1:12434
```

`MODEL_RUNNER_HOST` is the one endpoint setting every Asterow client reads. I won't put Model Runner on a public name without a key check in front of it.

## What changes with abliterated checkpoints

Both upstreams answer requests that their original models refuse. Two of Asterow's promises can't lean on the base model for that any more. Studywick must never write or submit graded work: my 10 December check of that boundary used a stand-in 9B model, so it runs again on Field before Studywick uses Field. And Asterow still refuses genuinely harmful requests: the refusal-calibration stage in each model's training plan now has to add that back on purpose, and the tests check it.
