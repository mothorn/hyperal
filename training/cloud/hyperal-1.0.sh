#!/bin/zsh
# Trains Hyperal 1.0 on Google Cloud and installs it here.   zsh training/cloud/hyperal-1.0.sh
# One g4-standard-48 (1x RTX PRO 6000, 96 GB) on Flex-start in us-central1, made to delete itself after 4 hours whatever
# happens. vm-run.sh does the data, training and GGUFs there; this pulls the data and adapters back every 5 minutes (a new
# VM resumes from them), downloads the two GGUFs, deletes the VM, then runs install.py and test.py here.
# Needs: gcloud signed in, billing on project hyperal, the Compute Engine API, RTX PRO 6000 quota in us-central1, and an
# Ollama Cloud API key in the Keychain (ollama.py): first, on this Mac, Kimi K3.1 Pro rewrites the image answers
# (training-2.txt, ~$6-20, stopped at HYPERAL_CLOUD_CAP dollars, default 20) unless it already wrote them.
# Log: lazy-train/runs/hyperal-1.0-cloud.log (the VM's own log ends up in lazy-train/runs/hyperal-1.0/vm-run.log).
set -euo pipefail
zmodload zsh/datetime
H=${0:A:h:h:h}; T=$H/training; R=$H/lazy-train/runs/hyperal-1.0; PY=$H/lazy-train/.venv/bin/python
P=hyperal; VM=hyperal-train; ZONES=(us-central1-b us-central1-c us-central1-f); RATE=2.25  # Flex-start $/h, 2 Dec 2026
mkdir -p $R
exec >> $H/lazy-train/runs/hyperal-1.0-cloud.log 2>&1
say() { print "== $(date -u '+%d %b %H:%M:%S') $*"; }
g() { gcloud --project=$P --quiet "$@"; }
zone=""; t0=0; hours=0.0
alive() { [[ -n $zone ]] && g compute instances describe $VM --zone=$zone --format="value(status)" > /dev/null 2>&1; }
bill() { (( t0 )) && hours=$(( hours + (EPOCHSECONDS - t0) / 3600.0 )); t0=0; }
cleanup() {
  if alive; then say "deleting the VM"; g compute instances delete $VM --zone=$zone || true; fi
  bill; say "VM time $(printf %.2f $hours) h ≈ \$$(printf %.2f $(( hours * (RATE + 200 * 0.000109589 + 0.005) )))"
}
trap cleanup EXIT

say "checks"
[[ -n $(gcloud auth list --filter=status:ACTIVE --format="value(account)") ]] || { say "STOPPED: gcloud isn't signed in"; exit 1; }
[[ $(g billing projects describe $P --format="value(billingEnabled)") == True ]] || { say "STOPPED: billing is off for $P"; exit 1; }
img=$(gcloud compute images list --project=deeplearning-platform-release --no-standard-images --quiet \
  --filter="family~'^pytorch.*ubuntu-2404-nvidia-5'" --sort-by=~creationTimestamp --limit=1 --format="value(family)")
[[ -n $img ]] || { say "STOPPED: no Deep Learning VM image with the 580+ NVIDIA driver"; exit 1; }
say "image family $img"
if [[ $(cat $T/hyperal-1.0/training-2.teacher 2>/dev/null) != kimi-k3.1-pro:cloud ]]; then
  say "image answers from Kimi K3.1 Pro on Ollama Cloud (spend: lazy-train/runs/cloud-spend.tsv)"
  (cd $T && python3 -u make_training2.py $H/lazy-train/runs/work/captions_val2017.json "Hyperal 1.0" $T/hyperal-1.0 500 kimi-k3.1-pro:cloud)
fi

pull() {  # the data and the newest saved adapters: small, and enough for a new VM to carry on
  g compute scp --recurse --zone=$zone "$VM:hyperal/training/hyperal-1.0" $T/ > /dev/null 2>&1 || true
  g compute scp --recurse --zone=$zone "$VM:hyperal/run/adapters" $R/ > /dev/null 2>&1 || true
  g compute scp --zone=$zone "$VM:hyperal/run.log" $R/vm-run.log > /dev/null 2>&1 || true
}

for attempt in 1 2 3; do
  zone=""
  for z in $ZONES; do
    say "try $attempt: asking for the VM in $z (waits up to 30 min for a free card)"
    if g compute instances create $VM --zone=$z --machine-type=g4-standard-48 \
        --provisioning-model=FLEX_START --max-run-duration=4h --instance-termination-action=DELETE \
        --request-valid-for-duration=30m --maintenance-policy=TERMINATE \
        --image-family=$img --image-project=deeplearning-platform-release \
        --boot-disk-size=200GB --boot-disk-type=hyperdisk-balanced \
        --boot-disk-provisioned-iops=3000 --boot-disk-provisioned-throughput=140 --network-tier=STANDARD; then
      zone=$z; t0=$EPOCHSECONDS; break
    fi
  done
  [[ -n $zone ]] || { say "STOPPED: no RTX PRO 6000 free in us-central1 right now"; exit 1; }
  until g compute ssh $VM --zone=$zone --command=true > /dev/null 2>&1; do sleep 15; alive || break; done

  stage=$(mktemp -d); mkdir -p $stage/hyperal/training $stage/hyperal/chat $stage/hyperal/run
  for f in cloud images hyperal-1.0 make_training1.py make_tools.py make_oldimages.py ollama.py facts.txt the studio-site.md questions-1.json tool-requests.json; do
    ln -s $T/$f $stage/hyperal/training/$f
  done
  ln -s $H/chat/style-prompt.txt $stage/hyperal/chat/; ln -s $H/lazy-train/.tools/llama.cpp $stage/hyperal/llama.cpp
  [[ -s $R/adapters/progress.json ]] && ln -s $R/adapters $stage/hyperal/run/adapters
  COPYFILE_DISABLE=1 tar czhf $stage/bundle.tgz -C $stage hyperal
  g compute scp --zone=$zone $stage/bundle.tgz $VM:bundle.tgz; rm -rf $stage
  g compute ssh $VM --zone=$zone --command="tar xzf bundle.tgz && rm bundle.tgz && (nohup bash hyperal/training/cloud/vm-run.sh > hyperal/run.log 2>&1 < /dev/null &)"
  say "running on $zone"

  state=""
  while alive; do
    sleep 300
    state=$(g compute ssh $VM --zone=$zone --command="if test -e hyperal/run/DONE; then echo done; elif ! pgrep -f cloud/vm-run.sh > /dev/null; then echo stopped; fi; tail -n 1 hyperal/run.log" 2>/dev/null) || continue
    say "VM: ${state//$'\n'/ | }"
    pull
    [[ $state == done* || $state == stopped* ]] && break
  done
  [[ $state == stopped* ]] && { say "STOPPED: vm-run.sh ended without finishing (lazy-train/runs/hyperal-1.0/vm-run.log)"; exit 1; }
  if [[ $state == done* ]]; then
    need=$(( 12 * 1024 * 1024 )); free=$(df -k $R | awk 'NR==2{print $4}')
    (( free > need )) || { say "STOPPED: this Mac needs ~12 GB free for the download (Ollama takes the files over without copying them), has $(( free / 1048576 )) GB"; exit 1; }
    say "downloading model.gguf and mmproj.gguf"
    g compute scp --zone=$zone "$VM:hyperal/run/model.gguf" "$VM:hyperal/run/mmproj.gguf" $R/
    g compute instances delete $VM --zone=$zone; bill
    break
  fi
  bill; say "the VM went away before finishing: starting another from the pulled state"
done
[[ -s $R/model.gguf && -s $R/mmproj.gguf ]] || { say "STOPPED: three VMs ended without finishing"; exit 1; }
left=$(g compute disks list --filter="name~^$VM" --format="value(name)")
[[ -z $left ]] || say "WARNING: disk(s) still there, delete them: $left"

say "install in Ollama"
$PY $T/vision/install.py $R $R hyperal-1.0 "Hyperal 1.0" q8_0
say "test"
(cd $T && python3 test.py hyperal-1.0 "Hyperal 1.0") || say "1.0: some checks failed (training/test-hyperal-1.0.txt)"
say "done"
