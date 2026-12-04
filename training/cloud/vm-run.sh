#!/bin/bash
# Runs on the Google Cloud VM (started by hyperal-1.0.sh): writes Hyperal 1.0's data with the BF16 Granite 4.2 8B, trains
# it (train_pt.py) and makes its two GGUFs (finish_pt.py). Each step skips itself when its output exists, so a new VM
# carries on from what the Mac pulled back. Log: ~/hyperal/run.log. Ends by writing ~/hyperal/run/DONE.
set -euo pipefail
H=~/hyperal; T=$H/training; R=$H/run; W=$H/work; D=$T/hyperal-1.0; A=granite4.2:8b-bf16
mkdir -p $R $W
say() { echo "== $(date -u '+%H:%M:%S') $*"; }

say "start: $(nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader)"
drv=$(nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -1)
if [[ "$(printf '%s\n' 580.95.05 "$drv" | sort -V | head -1)" != 580.95.05 ]]; then say "STOPPED: driver $drv, the RTX PRO 6000 needs 580.95.05 or newer"; exit 1; fi

if [[ ! -x $W/venv/bin/python ]]; then
  say "python packages (the Mac's versions)"
  [[ -x ~/.local/bin/uv ]] || curl -LsSf https://astral.sh/uv/install.sh | sh > /dev/null
  ~/.local/bin/uv venv -q --python 3.13 $W/venv
  ~/.local/bin/uv pip install -q --python $W/venv/bin/python torch==2.15.0 transformers==5.24.0 peft==0.22.0 safetensors==0.8.0 \
    huggingface_hub==2.4.0 numpy==2.5.5 pillow==13.0.0 sentencepiece==0.2.3 tokenizers==0.23.3 protobuf==7.36.2 pyyaml requests tqdm jinja2
fi
PY=$W/venv/bin/python
$PY -c "import torch; assert torch.cuda.is_available(); print('torch', torch.__version__, torch.cuda.get_device_name())"

say "downloads"
$PY - $W/hf <<'EOF' &
import json, sys
from huggingface_hub import hf_hub_download, snapshot_download
out = sys.argv[1]
snapshot_download("ibm-granite/granite-4.2-8b", local_dir=f"{out}/granite-4.2-8b")
snapshot_download("ibm-granite/granite-vision-5.0-4b", local_dir=f"{out}/granite-vision-5.0-4b",
                  allow_patterns=["*.json", "*.safetensors", "*.jinja"])
index = json.load(open(hf_hub_download("ibm-granite/granite-4.2-3b", "model.safetensors.index.json", local_dir=f"{out}/granite-4.2-3b")))
hf_hub_download("ibm-granite/granite-4.2-3b", index["weight_map"]["model.embed_tokens.weight"], local_dir=f"{out}/granite-4.2-3b")
EOF
hf=$!
if [[ ! -s $D/training-1.txt || ! -s $D/training-1-tools.jsonl || ! -s $D/training-1-old-images.txt ]]; then
  command -v ollama > /dev/null || curl -fsSL https://ollama.com/install.sh | sh > /dev/null
  ollama pull $A > /dev/null; ollama pull ornith-1.5:9b > /dev/null
  export HYPERAL_MAX_GB=40
  cd $T
  [[ -s $D/training-1.txt ]] || { say "data: site examples answered by Granite 4.2 8B (BF16)"; $PY -u make_training1.py $A "Hyperal 1.0" $D; }
  [[ -s $D/training-1-tools.jsonl ]] || { say "data: tool-call examples"; $PY -u make_tools.py $A "Hyperal 1.0" $D; }
  [[ -s $D/training-1-old-images.txt ]] || { say "data: old-image examples"; $PY -u make_oldimages.py $A "Hyperal 1.0" $D 150; }
  sudo systemctl stop ollama  # frees the GPU for training
fi
wait $hf

if [[ ! -s $W/model/vision/eyes.safetensors ]]; then
  say "build (IBM's eyes bridged to the 8B's width)"
  $PY $T/cloud/build_pt.py $W/hf/granite-4.2-8b $W/hf/granite-vision-5.0-4b $W/model $W/hf/granite-4.2-3b
fi
say "train (DoRA + the eyes' last layer; resumes from run/adapters)"
$PY -u $T/cloud/train_pt.py $W/model $R 1e-4 $D/training-1-old-images.txt $D/training-1.txt $D/training-1-tools.jsonl $D/training-2.txt
say "merge and convert (q8_0 text + f16 eyes)"
$PY $T/cloud/finish_pt.py $W/model $R $H/llama.cpp q8_0
ls -l $R/model.gguf $R/mmproj.gguf
say "done"
touch $R/DONE
