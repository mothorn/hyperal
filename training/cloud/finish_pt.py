"""Turn a train_pt.py run into Ollama's two files: <run>/model.gguf (the merged text model) and <run>/mmproj.gguf (the eyes).

python finish_pt.py <model dir (text/, vision/)> <run dir> <llama.cpp dir> <q8_0|bf16>
../vision/install.py's steps up to `ollama create`, with PEFT's merge in place of MLX's. install.py then finishes on the
Mac: it sees both files in the run dir and goes straight to the Modelfile.
"""
import json, re, shutil, subprocess, sys
from pathlib import Path
import torch
from peft import PeftModel
from safetensors.torch import load_file, save_file
sys.path.insert(0, str(Path(__file__).parent))
from train_pt import load_model


def merged_text(src, run, device, dtype=torch.bfloat16):
    """The DoRA folded in -> {name: tensor} in GraniteForCausalLM's names."""
    model = PeftModel.from_pretrained(load_model(src, device, dtype), run / "adapters").merge_and_unload()
    out = {}
    for k, v in model.state_dict().items():
        if k == "lm_head.weight" and model.config.tie_word_embeddings: continue
        if k.startswith("model.language_model.") or k == "lm_head.weight":
            out[k.replace("model.language_model.", "model.", 1)] = v.to(dtype).cpu().contiguous()
    return out


def sh(*cmd):
    r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True)
    if r.returncode: sys.exit(f"failed: {' '.join(map(str, cmd))}\n{r.stdout[-2000:]}\n{r.stderr[-2000:]}")


def main():
    src, run, tools, outtype = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], sys.argv[4]
    device = "cuda" if torch.cuda.is_available() and torch.cuda.get_device_properties(0).total_memory > 24e9 else "cpu"  # the BF16 merge needs ~18 GB
    merged = run / "merged"
    shutil.rmtree(merged, ignore_errors=True); merged.mkdir(parents=True)
    save_file(merged_text(src, run, device), merged / "model.safetensors", metadata={"format": "pt"})
    for f in (src / "text").iterdir():
        if f.is_file() and f.suffix != ".safetensors" and f.name != "model.safetensors.index.json": shutil.copy(f, merged / f.name)
    print("merged", flush=True)

    t = (merged / "chat_template.jinja").read_text()
    (merged / "chat_template.jinja").write_text(t.replace("enable_thinking if enable_thinking is defined else True", "enable_thinking if enable_thinking is defined else False"))
    cfg, vcfg = json.loads((merged / "config.json").read_text()), json.loads((src / "vision/config.json").read_text())
    cfg.update({k: vcfg[k] for k in ("deepstack_layer_map", "spatial_target_layers", "spatial_vision_layer")})  # llama.cpp then writes the deepstack map
    cfg["text_config"] = {"num_hidden_layers": cfg["num_hidden_layers"]}
    cfg["vision_config"] = {"num_hidden_layers": vcfg["vision_config"]["num_hidden_layers"]}
    (merged / "config.json").write_text(json.dumps(cfg, indent=2))
    sh(sys.executable, f"{tools}/convert_hf_to_gguf.py", merged, "--outtype", outtype, "--outfile", run / "model.gguf")
    shutil.rmtree(merged)

    eyes_dir = run / "eyes-hf"
    shutil.rmtree(eyes_dir, ignore_errors=True); eyes_dir.mkdir()
    w = load_file(src / "vision/eyes.safetensors")
    if (run / "adapters/eyes.safetensors").exists():
        w.update({f"model.{k}": v.to(torch.bfloat16) for k, v in load_file(run / "adapters/eyes.safetensors").items()})
    save_file(w, eyes_dir / "model.safetensors", metadata={"format": "pt"})
    for f in ("config.json", "processor_config.json"):
        shutil.copy(src / "vision" / f, eyes_dir / f)
    sh(sys.executable, f"{tools}/convert_hf_to_gguf.py", eyes_dir, "--mmproj", "--outtype", "f16", "--outfile", run / "mmproj.gguf")
    shutil.rmtree(eyes_dir)
    print(f"done: {run / 'model.gguf'}, {run / 'mmproj.gguf'}", flush=True)


if __name__ == "__main__":
    main()
