#!/bin/zsh
# Builds the temporary pair, start to finish: Hyperal 1.0 Fast (Granite 4.2 3B) and Hyperal 1.0 (Granite 4.2 8B),
# each with Granite Vision 5.0's eyes, DoRA-trained in MLX, installed in Ollama, and tested.
# zsh granite-pair.sh [fast|full|all]   (default all; each step skips itself when its output exists)
# Log: lazy-train/runs/granite-pair.log. Needs: Ollama, lazy-train/.venv, runs/work (Granite 4.2 files + IBM's eyes).
set -euo pipefail
H=${0:A:h:h:h}; L=$H/lazy-train; T=$H/training; R=$L/runs; PY=$L/.venv/bin/python; TOOLS=$L/.tools/llama.cpp
exec >> $R/granite-pair.log 2>&1
say() { print "== $(date -u '+%H:%M:%S') $*"; }
blob() { ollama show "$1" --modelfile | awk '/^FROM \//{print $2; exit}'; }
idle() { for m in $(ollama ps | awk 'NR>1{print $1}'); do ollama stop "$m"; done; }
need() { ollama list | grep -q "^$1" || { say "pull $1"; ollama pull "$1" > /dev/null; }; }
named() { sed -e "s/Hyperal 1\.0 Fast/$2/g" "$1"; }  # one model's data, renamed for another

fast() {
  local D=$T/hyperal-1.0-fast M=$R/hyperal-1.0-fast
  mkdir -p $D
  if [[ ! -s $D/training-2.txt ]]; then
    say "Fast: image answers from Ornith 1.5 9B"
    python3 -u $T/make_training2.py $R/work/captions_val2017.json "Hyperal 1.0 Fast" $D 500 ornith-1.5:9b
  fi
  if [[ ! -s $D/training-1.txt ]]; then
    say "Fast: site examples answered by Granite 4.2 3B"
    (cd $T && python3 -u make_training1.py granite4.2:3b-bf16 "Hyperal 1.0 Fast" $D)
  fi
  if [[ ! -s $D/training-1-tools.jsonl ]]; then
    say "Fast: tool-call examples answered by Granite 4.2 3B"
    (cd $T && python3 -u make_tools.py granite4.2:3b-bf16 "Hyperal 1.0 Fast" $D)
  fi
  if [[ ! -s $D/training-1-old-images.txt ]]; then
    say "Fast: old-image examples"
    (cd $T && python3 -u make_oldimages.py granite4.2:3b-bf16 "Hyperal 1.0 Fast" $D 60)
  fi
  if [[ ! -d $M/base/text ]]; then
    say "Fast: build"
    $PY $T/vision/build.py $TOOLS $(blob granite4.2:3b-bf16) $R/work/g42-3b-files $R/work/eyes-src $M/base
  fi
  if ! ollama show hyperal-1.0-fast >/dev/null 2>&1; then
    idle; say "Fast: train"
    $PY -u $T/vision/train.py $M/base $M 0 $D/training-1-old-images.txt $D/training-1.txt $D/training-1-tools.jsonl $D/training-2.txt
    say "Fast: install"
    $PY $T/vision/install.py $M/base $M hyperal-1.0-fast "Hyperal 1.0 Fast" bf16
  fi
  idle; say "Fast: test"
  (cd $T && python3 test.py hyperal-1.0-fast "Hyperal 1.0 Fast") || say "Fast: some checks failed (training/test-hyperal-1.0-fast.txt)"
}

full() {
  local D=$T/hyperal-1.0 M=$R/hyperal-1.0 I=$R/hyperal-1.0-fast A=granite4.2:8b-q8_0
  mkdir -p $D
  [[ -s $D/training-2.txt ]] || named $T/hyperal-1.0-fast/training-2.txt "Hyperal 1.0" > $D/training-2.txt
  if [[ -d $I/base/text ]]; then  # Fast is done: keep only the 3B's embeddings (for the bridge) and free its build copies
    mkdir -p $R/work/bridge-3b
    [[ -s $R/work/bridge-3b/model.safetensors ]] || $PY -c "import mlx.core as mx, sys; mx.save_safetensors(sys.argv[2], {'model.embed_tokens.weight': mx.load(sys.argv[1])['model.embed_tokens.weight']})" $I/base/text/model.safetensors $R/work/bridge-3b/model.safetensors
    rm -rf $I/base/text $I/train-model; ollama rm granite4.2:3b-bf16 2>/dev/null || true
  fi
  # answers come from the 8-bit 8B (9.3 GB): the BF16 one (17 GB) froze this 16 GB Mac when Ollama loaded it (1 Dec)
  if [[ ! -s $D/training-1.txt ]]; then need $A; say "1.0: site examples answered by Granite 4.2 8B"; (cd $T && python3 -u make_training1.py $A "Hyperal 1.0" $D); fi
  if [[ ! -s $D/training-1-tools.jsonl ]]; then need $A; say "1.0: tool-call examples"; (cd $T && python3 -u make_tools.py $A "Hyperal 1.0" $D); fi
  if [[ ! -s $D/training-1-old-images.txt ]]; then need $A; say "1.0: old-image examples"; (cd $T && python3 -u make_oldimages.py $A "Hyperal 1.0" $D 150); fi
  if [[ ! -d $M/base/text ]]; then
    for m in ornith-1.5:9b $A; do ollama rm $m 2>/dev/null || true; done
    local free=$(( $(df -k $R | awk 'NR==2{print $4}') / 1048576 ))
    if (( free < 38 )); then say "1.0: STOPPED: building needs ~38 GB free (the 17 GB BF16 8B plus its 17.6 GB training copy), only $free GB free"; return 1; fi
    need granite4.2:8b-bf16  # read from disk by build.py, never loaded into memory
    say "1.0: build (IBM's eyes bridged to the 8B's width)"
    $PY $T/vision/build.py $TOOLS $(blob granite4.2:8b-bf16) $R/work/g42-8b-files $I/base/vision $M/base $R/work/bridge-3b
    ollama rm granite4.2:8b-bf16
  fi
  if ! ollama show hyperal-1.0 >/dev/null 2>&1; then
    idle; say "1.0: train (DoRA + the eyes' last layer)"
    $PY -u $T/vision/train.py $M/base $M 1e-4 $D/training-1-old-images.txt $D/training-1.txt $D/training-1-tools.jsonl $D/training-2.txt
    say "1.0: install (8-bit, so it fits this Mac)"
    $PY $T/vision/install.py $M/base $M hyperal-1.0 "Hyperal 1.0" q8_0
  fi
  idle; say "1.0: test"
  (cd $T && python3 test.py hyperal-1.0 "Hyperal 1.0") || say "1.0: some checks failed (training/test-hyperal-1.0.txt)"
}

case ${1:-all} in
  fast) fast ;;
  full) full ;;
  all) fast; full ;;
esac
say "done"
