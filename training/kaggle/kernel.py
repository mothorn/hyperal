# Kaggle's entry point for Hyperal 1.0's free training: unpacks the bundle dataset and runs run.sh for one stage.
# training/kaggle/hyperal-1.0.sh fills in STAGE and pushes this as a private kernel.
import glob, os, shutil, subprocess, sys, tarfile

STAGE = "data"
os.makedirs("/kaggle/hyperal", exist_ok=True)
found = glob.glob("/kaggle/input/**/bundle.tgz", recursive=True)
if found:
    with tarfile.open(found[0]) as t:
        t.extractall("/kaggle", filter="data")
else:  # Kaggle unpacked the archive itself
    shutil.copytree(glob.glob("/kaggle/input/**/hyperal/training", recursive=True)[0].rsplit("/training", 1)[0], "/kaggle/hyperal", dirs_exist_ok=True)
sys.exit(subprocess.run(["bash", "/kaggle/hyperal/training/kaggle/run.sh", STAGE]).returncode)
