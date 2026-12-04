#!/bin/zsh
# Trains Hyperal 1.0 for free on Kaggle's T4 x2 and installs it here.   zsh training/kaggle/hyperal-1.0.sh
# The free route (Aarav, 2 Dec 2026). Three private Kaggle runs, each under Kaggle's 12-hour limit (run.sh says what each
# does): "data" (the biggest Ornith 1.5 that fits teaches, Granite 4.2 8B answers), "train", then "quant" (CPU only: the Q8_0
# made smaller, to Q4_K_M, so this 16 GB Mac can run it). This Mac uploads the bundle (scripts,
# 500 licensed COCO photos, the data so far) as a private dataset, starts each run, checks it every 5 minutes, takes its
# output back, then downloads the two GGUFs, runs install.py and test.py. A stage whose output is already here is skipped,
# and one already running on Kaggle is waited for. `hyperal-1.0.sh quant` starts at the quant run, `hyperal-1.0.sh fetch` only
# downloads, installs and tests.
# Needs: Aarav's Kaggle account, phone-verified (Kaggle turns on GPUs and internet only then), and its API token
# (kaggle.com -> Settings -> API Tokens -> Generate New Token) saved as ~/.kaggle/access_token. Costs nothing: about 8-10 of the
# ~30 free GPU hours Kaggle gives each week (a guess until the first run measures it).
# Log: lazy-train/runs/hyperal-1.0-kaggle.log (each Kaggle run's own log ends up in lazy-train/runs/hyperal-1.0/).
set -euo pipefail
H=${0:A:h:h:h}; T=$H/training; R=$H/lazy-train/runs/hyperal-1.0; D=$T/hyperal-1.0
TEACHER='*rnith-1.5*'  # run.sh picks the biggest Ornith 1.5 that works on the T4s (122B at 2 bits, or the 35B)
kg() { uvx --quiet --with six --from kaggle==2.2.5 kaggle "$@"; }
mkdir -p $R
exec >> $H/lazy-train/runs/hyperal-1.0-kaggle.log 2>&1
say() { print "== $(date -u '+%d %b %H:%M:%S') $*"; }

say "checks"
[[ -s ~/.kaggle/access_token || -s ~/.kaggle/kaggle.json ]] || { say "STOPPED: no Kaggle API token (~/.kaggle/access_token)"; exit 1; }
U=${KAGGLE_USERNAME:-$(kg config view | awk -F': ' '/username/{print $2}' | tr -d ' ')}
[[ -n $U ]] || { say "STOPPED: the Kaggle token didn't give a username"; exit 1; }
say "Kaggle user $U"

bundle() {  # everything run.sh needs, as one private dataset version
  local stage=$(mktemp -d) b
  b=$stage/hyperal; mkdir -p $b/training $b/chat $b/run $stage/up
  for f in cloud kaggle images hyperal-1.0 make_training1.py make_training2.py make_tools.py make_oldimages.py ollama.py \
           facts.txt the studio-site.md questions-1.json tool-requests.json; do ln -s $T/$f $b/training/$f; done
  mkdir -p $b/training/work; ln -s $H/lazy-train/runs/work/captions_val2017.json $b/training/work/
  ln -s $H/chat/style-prompt.txt $b/chat/; ln -s $H/lazy-train/.tools/llama.cpp $b/llama.cpp
  [[ -s $R/adapters/progress.json ]] && ln -s $R/adapters $b/run/adapters
  COPYFILE_DISABLE=1 tar czhf $stage/up/bundle.tgz --exclude=__pycache__ --exclude=.DS_Store -C $stage hyperal
  print -r -- "{\"title\": \"hyperal-1-0-bundle\", \"id\": \"$U/hyperal-1-0-bundle\", \"licenses\": [{\"name\": \"other\"}]}" > $stage/up/dataset-metadata.json
  if kg datasets status $U/hyperal-1-0-bundle > /dev/null 2>&1; then kg datasets version -p $stage/up -m "$1" -q > /dev/null
  else kg datasets create -p $stage/up -q > /dev/null; fi  # private unless --public
  rm -rf $stage
  until [[ $(kg datasets status $U/hyperal-1-0-bundle 2>/dev/null) == *ready* ]]; do sleep 20; done
  say "bundle uploaded ($1)"
}

run() {  # run <stage>: one private Kaggle run on T4 x2 (quant: CPU) with internet; its output lands in $R/out-<stage> (train and quant stay on Kaggle)
  local k=$(mktemp -d) st=${$(kg kernels status $U/hyperal-1-0-$1 2>/dev/null || true):l}
  if [[ $st == *running* || $st == *queued* ]]; then say "Kaggle run '$1' is already going: waiting for it"; rm -rf $k
  else
  sed "s/^STAGE = .*/STAGE = \"$1\"/" $T/kaggle/kernel.py > $k/kernel.py
  local gpu='"enable_gpu": true, "machine_shape": "NvidiaTeslaT4"'; [[ $1 == quant ]] && gpu='"enable_gpu": false, "kernel_sources": ["'$U'/hyperal-1-0-train"]'
  print -r -- "{\"id\": \"$U/hyperal-1-0-$1\", \"title\": \"hyperal-1-0-$1\", \"code_file\": \"kernel.py\", \"language\": \"python\",
  \"kernel_type\": \"script\", \"is_private\": true, \"enable_internet\": true, $gpu,
  \"dataset_sources\": [\"$U/hyperal-1-0-bundle\"]}" > $k/kernel-metadata.json
  kg kernels push -p $k > /dev/null; rm -rf $k
  say "Kaggle run '$1' started"
  fi
  while sleep 300; do
    st=${$(kg kernels status $U/hyperal-1-0-$1 2>/dev/null || true):l}  # e.g. "kernelworkerstatus.complete"
    say "$1: ${st##*has status }"
    [[ $st == *complete* || $st == *error* || $st == *cancel* ]] && break
  done
  [[ $1 != data && $st == *complete* ]] && return  # the GGUFs: fetch checks the disk first
  rm -rf $R/out-$1; mkdir -p $R/out-$1
  kg kernels output $U/hyperal-1-0-$1 -p $R/out-$1 -o -q > /dev/null || true
  [[ -s $R/out-$1/run/adapters/progress.json ]] && { rm -rf $R/adapters; cp -r $R/out-$1/run/adapters $R/; }  # a retry resumes from these
  [[ $st == *complete* ]] || { say "STOPPED: the '$1' run ended with ${st##*has status } (log: lazy-train/runs/hyperal-1.0/out-$1/run.log)"; exit 1; }
}

fetch() {  # the quant run's GGUFs from Kaggle (~6.5 GB), then install and test here
  local need=$(( 8 * 1024 * 1024 )) free=$(df -k $R | awk 'NR==2{print $4}')
  (( free > need )) || { say "STOPPED: this Mac needs ~8 GB free for the download (Ollama takes the files over without copying them), has $(( free / 1048576 )) GB. The trained files wait on Kaggle: free space, then zsh training/kaggle/hyperal-1.0.sh fetch"; exit 1; }
  rm -rf $R/out-quant; mkdir -p $R/out-quant
  kg kernels output $U/hyperal-1-0-quant -p $R/out-quant -o -q > /dev/null
  [[ -s $R/out-quant/run/model.gguf && -s $R/out-quant/run/mmproj.gguf ]] || { say "STOPPED: the quant run gave no GGUFs"; exit 1; }
  mv $R/out-quant/run/model.gguf $R/out-quant/run/mmproj.gguf $R/
  say "install in Ollama"
  $H/lazy-train/.venv/bin/python $T/vision/install.py $R $R hyperal-1.0 "Hyperal 1.0" q8_0 || { say "STOPPED: install.py failed (above)"; exit 1; }
  say "test"
  (cd $T && python3 test.py hyperal-1.0 "Hyperal 1.0") || say "1.0: some checks failed (training/test-hyperal-1.0.txt)"
  say "done"
}
[[ ${1:-} == fetch ]] && { fetch; exit 0; }
[[ ${1:-} == quant ]] && { bundle "for quant"; run quant; fetch; exit 0; }

if [[ $(cat $D/training-2.teacher 2>/dev/null) != ${~TEACHER} || ! -s $D/training-1.txt || ! -s $D/training-1-tools.jsonl || ! -s $D/training-1-old-images.txt ]]; then
  bundle "for data"
  run data
  cp $R/out-data/hyperal-1.0/* $D/
  [[ $(cat $D/training-2.teacher) == ${~TEACHER} ]] || { say "STOPPED: the data run didn't write the image answers"; exit 1; }
  say "data back: $(grep -c '^USER:' $D/training-2.txt) image examples, $(grep -c '^USER:' $D/training-1.txt) site turns"
fi

bundle "for training"
run train
run quant
fetch
