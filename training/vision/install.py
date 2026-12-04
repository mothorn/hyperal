"""Merge a trained run and install it in Ollama as one model that sees.

python install.py <model dir (text/, vision/)> <run dir> <ollama name> "<display name>" <bf16|q8_0>
1. lazy-train's own merge adds the DoRA to a clone of text/ (run/merged)
2. thinking defaults to off in the chat template (clients turn it on with "think": true)
3. llama.cpp converts the text model with the deepstack map; the eyes (with trained projectors, if any) become the mmproj
4. Modelfile: both files, the facts prompt as SYSTEM, the chat settings; `ollama create`; temporary files removed
Steps 1-3 are skipped when <run dir> already has model.gguf and mmproj.gguf (from ../cloud/finish_pt.py).
"""
import hashlib, json, os, re, shutil, subprocess, sys
from pathlib import Path
import mlx.core as mx

src, run, name, display, outtype = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], sys.argv[4], sys.argv[5]
here = Path(__file__).parent
lazy = here.parent.parent / "lazy-train"
py, tools = str(lazy / ".venv/bin/python"), str(lazy / ".tools/llama.cpp")

def sh(*cmd):
    r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True)
    if r.returncode: sys.exit(f"failed: {' '.join(map(str, cmd))}\n{r.stdout[-2000:]}\n{r.stderr[-2000:]}")
    return r

if not ((run / "model.gguf").exists() and (run / "mmproj.gguf").exists()):  # both made elsewhere (../cloud/finish_pt.py): just install them
    merged = run / "merged"
    shutil.rmtree(merged, ignore_errors=True)
    script = (lazy / "lazy-train.sh").read_text()
    merge = run / "merge.py"
    merge.write_text(script.split("<<'MERGE'\n", 1)[1].split("\nMERGE\n", 1)[0])
    r = subprocess.run([py, merge, src / "text", run / "adapters", merged], capture_output=True, text=True)
    if r.returncode == 2:  # lazy-train's fallback: let MLX fuse
        shutil.rmtree(merged, ignore_errors=True)
        sh(py, "-m", "mlx_lm", "fuse", "--model", run / "train-model", "--adapter-path", run / "adapters", "--save-path", merged, "--dequantize")
    elif r.returncode:
        sys.exit(r.stderr[-2000:])
    merge.unlink()
    print(r.stdout.strip() or "merged with mlx_lm fuse", flush=True)

    for f in [merged / "chat_template.jinja"]:
        t = f.read_text()
        f.write_text(t.replace("enable_thinking if enable_thinking is defined else True", "enable_thinking if enable_thinking is defined else False"))

    cfg, vcfg = json.loads((merged / "config.json").read_text()), json.loads((src / "vision/config.json").read_text())
    cfg.update({k: vcfg[k] for k in ("deepstack_layer_map", "spatial_target_layers", "spatial_vision_layer")})  # llama.cpp then writes the deepstack map
    cfg["text_config"] = {"num_hidden_layers": cfg["num_hidden_layers"]}
    cfg["vision_config"] = {"num_hidden_layers": vcfg["vision_config"]["num_hidden_layers"]}
    (merged / "config.json").write_text(json.dumps(cfg, indent=2))
    sh(py, f"{tools}/convert_hf_to_gguf.py", merged, "--outtype", outtype, "--outfile", run / "model.gguf")
    shutil.rmtree(merged)  # the GGUF has it all now: free the space before Ollama copies the model in

    eyes_dir = run / "eyes-hf"
    shutil.rmtree(eyes_dir, ignore_errors=True); eyes_dir.mkdir()
    w = mx.load(str(src / "vision/eyes.safetensors"))
    if (run / "adapters/eyes.safetensors").exists():
        trained = mx.load(str(run / "adapters/eyes.safetensors"))
        w.update({f"model.{k}": (v.transpose(0, 3, 1, 2) if k.endswith("patch_embedding.weight") else v).astype(mx.bfloat16) for k, v in trained.items()})
    mx.save_safetensors(str(eyes_dir / "model.safetensors"), w, metadata={"format": "pt"})
    for f in ("config.json", "processor_config.json"):
        shutil.copy(src / "vision" / f, eyes_dir / f)
    sh(py, f"{tools}/convert_hf_to_gguf.py", eyes_dir, "--mmproj", "--outtype", "f16", "--outfile", run / "mmproj.gguf")
    shutil.rmtree(eyes_dir)

facts = (here.parent / "facts.txt").read_text().strip().replace("{NAME}", display)
(run / "Modelfile").write_text(f'FROM ./model.gguf\nFROM ./mmproj.gguf\nSYSTEM """{facts}"""\n'
    "PARAMETER temperature 0.5\nPARAMETER top_p 0.9\nPARAMETER num_ctx 16384\n")
blobs, linked = Path(os.environ.get("OLLAMA_MODELS", Path.home() / ".ollama/models")) / "blobs", []
for f in ("model.gguf", "mmproj.gguf"):  # hard-linked into Ollama's blobs, `ollama create` reuses them instead of copying (~10 GB for an 8B)
    h = hashlib.sha256()
    with open(run / f, "rb") as fh:
        while chunk := fh.read(1 << 24): h.update(chunk)
    blob = blobs / f"sha256-{h.hexdigest()}"
    try:
        if not blob.exists(): os.link(run / f, blob); linked.append(blob)
    except OSError: pass  # another disk, or no blobs folder: Ollama copies them as before
try:
    sh("ollama", "create", name, "-f", run / "Modelfile")
finally:
    used = subprocess.run(["ollama", "show", "--modelfile", name], capture_output=True, text=True).stdout
    for b in linked:
        if str(b) not in used: b.unlink()  # not the server's blobs folder, or the create failed: don't keep a second name for the file
for f in ("model.gguf", "mmproj.gguf"):
    (run / f).unlink()
info = sh("ollama", "show", name).stdout
print(info, flush=True)
caps = info.split("Capabilities", 1)[-1].split("\n\n", 1)[0]
missing = [c for c in ("completion", "tools", "vision") if c not in caps]
if missing: sys.exit(f"{name} is installed but lacks {missing}: my former collaborator's Agent mode needs tools, the site needs vision")
