#!/bin/bash
# Runs on Kaggle's free GPUs (T4 x2: 2 x 16 GB, no BF16), started by kernel.py: run.sh data | train | quant
# The free route for Hyperal 1.0 (Aarav, 2 Dec 2026), in Kaggle runs that each stay under Kaggle's 12-hour limit:
#   data   the teacher is the biggest Ornith 1.5 that works here (Aarav, 2 Dec: low bits allowed, "whatever works"),
#          tried in this order: 35B at Q6_K from Ornith's own GGUFs (29.2 GB), 35B at Ollama's 4 bits (22.6 GB). It must
#          load, see images, and answer a photo fast enough for 500 in the run (probe.py, <= 30 s). The 122B at Unsloth's
#          2-bit UD-Q2_K_XL (44.5 GB, ~16 GB of it in RAM) was tried first on 3 Dec and hadn't answered one photo after
#          13 minutes, so it's out. It writes the image answers, the
#          follow-ups and the maths/translation checks; Granite 4.2 8B (Q8), the model's own base, answers the site's
#          promises, tool calls and old-image follow-ups. Output: /kaggle/working/hyperal-1.0/
#   train  build_pt -> train_pt (FP16, split over both T4s) -> finish_pt on the CPU. Output: /kaggle/working/run/
#          (model.gguf at Q8_0, mmproj.gguf, adapters/ to resume from)
#   quant  CPU only, the train run's output attached: Q8_0 -> Q4_K_M. The Q8_0 8B with its eyes is 10.5 GB, more than this
#          16 GB Mac's GPU holds, and loading it swapped 4 GB (3 Dec); Q4_K_M is the size of granite4.2:8b, which runs here.
# Each step skips itself when its output already came in with the bundle. Log: /kaggle/working/run.log
set -euo pipefail
STAGE=$1; B=/kaggle/hyperal; T=$B/training; OUT=/kaggle/working; W=/tmp/hyperal-work
TEACHERS=(hf.co/ornith-ai/Ornith-1.5-35B-A3B-GGUF:Q6_K ornith-1.5:35b); BASE=granite4.2:8b-q8_0
mkdir -p $W $OUT
exec > >(tee -a $OUT/run.log) 2>&1
say() { echo "== $(date -u '+%H:%M:%S') $*"; }
say "$STAGE on $(nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader 2>/dev/null | paste -sd ';' - || true)"
df -h / $OUT | tail -n +2

if [[ $STAGE == data ]]; then
  mkdir -p $OUT/hyperal-1.0; cp -rn $T/hyperal-1.0/. $OUT/hyperal-1.0/ 2>/dev/null || true
  rm -rf $T/hyperal-1.0; ln -s $OUT/hyperal-1.0 $T/hyperal-1.0  # written straight into Kaggle's output
  D=$T/hyperal-1.0
  command -v zstd > /dev/null || { apt-get -qq update > /dev/null && apt-get -qq install -y zstd > /dev/null; }
  command -v ollama > /dev/null || curl -fsSL https://ollama.com/install.sh | sh > /dev/null 2>&1
  OLLAMA_MODELS=$W/ollama nohup ollama serve > $W/ollama.log 2>&1 &
  until curl -s 127.0.0.1:11434 > /dev/null; do sleep 2; done
  export HYPERAL_MAX_GB=60
  cd $T
  TEACHER=""
  for t in "${TEACHERS[@]}"; do
    say "try teacher $t"
    if ! ollama pull $t > /dev/null 2>&1; then why="the download failed"
    elif [[ $(ollama show $t) != *vision* ]]; then why="it can't see images"  # no pipe into grep -q: pipefail would turn its early exit into a failure
    elif ! s=$(timeout 900 python3 kaggle/probe.py $t); then why="the photo test failed or took over 15 min"
    elif (( s > 30 )); then why="$s s a photo"
    else TEACHER=$t; say "teacher: $t ($s s a photo)"; break; fi
    say "not $t: $why"; ollama rm $t > /dev/null 2>&1 || true; rm -f $W/ollama/blobs/*partial*  # room for the next
  done
  [[ -n $TEACHER ]] || { say "STOPPED: no Ornith teacher works here"; exit 1; }
  if [[ $(cat $D/training-2.teacher 2>/dev/null) != $TEACHER ]]; then
    say "images: $TEACHER sees each photo (1 in 7 messages has 2-3), asks and answers"
    python3 -u make_training2.py $T/work/captions_val2017.json "Hyperal 1.0" $D 500 $TEACHER
  fi
  ollama pull $BASE > /dev/null 2>&1
  [[ -s $D/training-1.txt ]] || { say "site examples answered by Granite 4.2 8B"; python3 -u make_training1.py $BASE "Hyperal 1.0" $D $TEACHER; }
  [[ -s $D/training-1-tools.jsonl ]] || { say "tool-call examples"; python3 -u make_tools.py $BASE "Hyperal 1.0" $D $TEACHER; }
  [[ -s $D/training-1-old-images.txt ]] || { say "old-image examples"; python3 -u make_oldimages.py $BASE "Hyperal 1.0" $D 150 $TEACHER; }
  rm -f $T/hyperal-1.0; ls -l $OUT/hyperal-1.0
  say "data done"; exit 0
fi

if [[ $STAGE == quant ]]; then
  src=$(find /kaggle/input -name model.gguf | head -1)
  [[ -n $src && -s ${src%/*}/mmproj.gguf ]] || { say "STOPPED: the train run's output isn't attached"; exit 1; }
  say "build llama-quantize"
  command -v cmake > /dev/null || pip install -q cmake
  git clone -q --depth 1 https://github.com/ggml-org/llama.cpp $W/llama.cpp
  cmake -S $W/llama.cpp -B $W/qb -DGGML_NATIVE=OFF -DLLAMA_CURL=OFF > $W/cmake.log 2>&1 && cmake --build $W/qb --target llama-quantize -j > $W/cmake.log 2>&1 \
    || { tail -20 $W/cmake.log; say "STOPPED: llama-quantize didn't build"; exit 1; }
  say "Q8_0 -> Q4_K_M"
  mkdir -p $OUT/run
  $W/qb/bin/llama-quantize --allow-requantize $src $OUT/run/model.gguf Q4_K_M > $W/quantize.log 2>&1 || { tail -20 $W/quantize.log; say "STOPPED: quantize failed"; exit 1; }
  cp ${src%/*}/mmproj.gguf $OUT/run/
  ls -l $OUT/run; say "quant done"; touch $OUT/run/DONE; exit 0
fi
[[ $STAGE == train ]] || { say "STOPPED: unknown stage $STAGE"; exit 1; }
D=$T/hyperal-1.0; R=$W/run
for f in training-1.txt training-1-tools.jsonl training-1-old-images.txt training-2.txt; do
  [[ -s $D/$f ]] || { say "STOPPED: $f is missing: run the data stage first"; exit 1; }
done
say "python packages (Kaggle's own torch kept)"
python3 -c "import torch; print(torch.__version__)" | sed 's/^/torch==/' > $W/keep-torch.txt
PKGS=(transformers==5.24.0 peft==0.22.0 accelerate==1.16.0 safetensors==0.8.0 huggingface_hub==2.4.0 tokenizers==0.23.3 sentencepiece protobuf pyyaml jinja2)
if ! pip install -q -c $W/keep-torch.txt "${PKGS[@]}"; then
  say "Kaggle's torch is too old for these: torch from PyTorch's CUDA 12.6 builds (they still run on T4s)"
  pip install -q --index-url https://download.pytorch.org/whl/cu126 torch && pip install -q "${PKGS[@]}"
fi
python3 -c "import torch, transformers, peft; assert torch.cuda.is_available(); print('torch', torch.__version__, 'transformers', transformers.__version__, 'peft', peft.__version__, torch.cuda.device_count(), 'GPUs')"

if [[ ! -s $W/model/vision/eyes.safetensors ]]; then
  say "downloads"
  python3 - $W/hf <<'EOF'
import json, sys
from huggingface_hub import hf_hub_download, snapshot_download
out = sys.argv[1]
snapshot_download("ibm-granite/granite-4.2-8b", local_dir=f"{out}/granite-4.2-8b")
snapshot_download("ibm-granite/granite-vision-5.0-4b", local_dir=f"{out}/granite-vision-5.0-4b", allow_patterns=["*.json", "*.safetensors", "*.jinja"])
index = json.load(open(hf_hub_download("ibm-granite/granite-4.2-3b", "model.safetensors.index.json", local_dir=f"{out}/granite-4.2-3b")))
hf_hub_download("ibm-granite/granite-4.2-3b", index["weight_map"]["model.embed_tokens.weight"], local_dir=f"{out}/granite-4.2-3b")
EOF
  say "build (IBM's eyes bridged to the 8B's width)"
  python3 $T/cloud/build_pt.py $W/hf/granite-4.2-8b $W/hf/granite-vision-5.0-4b $W/model $W/hf/granite-4.2-3b
  rm -rf $W/hf/granite-vision-5.0-4b $W/hf/granite-4.2-3b  # built in; the 8B's weights stay (linked)
fi
mkdir -p $R $OUT/run
[[ -s $B/run/adapters/progress.json && ! -s $R/adapters/progress.json ]] && cp -r $B/run/adapters $R/
( while sleep 600; do [[ -d $R/adapters ]] && cp -r $R/adapters $OUT/run/adapters-new && rm -rf $OUT/run/adapters && mv $OUT/run/adapters-new $OUT/run/adapters; done ) &
saver=$!
say "train (DoRA + the eyes' last layer; FP16 split over the GPUs)"
python3 -u $T/cloud/train_pt.py $W/model $R 1e-4 $D/training-1-old-images.txt $D/training-1.txt $D/training-1-tools.jsonl $D/training-2.txt
kill $saver 2>/dev/null || true
rm -rf $OUT/run/adapters; cp -r $R/adapters $OUT/run/
say "merge on the CPU and convert (q8_0 text + f16 eyes)"
CUDA_VISIBLE_DEVICES= python3 $T/cloud/finish_pt.py $W/model $R $B/llama.cpp q8_0
mv $R/model.gguf $R/mmproj.gguf $OUT/run/
ls -l $OUT/run
say "train done"; touch $OUT/run/DONE
