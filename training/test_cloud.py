"""Checks ollama.py's Ollama Cloud path against a stand-in server (no network, no key, no money): python3 test_cloud.py"""
import json, os, tempfile, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

seen = []
class Fake(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        seen.append((self.path, self.headers["Authorization"], body))
        out = json.dumps({"message": {"role": "assistant", "content": " hi "}, "prompt_eval_count": 1_000_000, "eval_count": 500_000}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(out)
    def log_message(self, *a): pass

srv = HTTPServer(("127.0.0.1", 0), Fake)
threading.Thread(target=srv.serve_forever, daemon=True).start()
os.environ.update(HYPERAL_CLOUD_URL=f"http://127.0.0.1:{srv.server_port}", OLLAMA_API_KEY="test-key", HYPERAL_CLOUD_CAP="10")
import ollama
ollama.LEDGER = Path(tempfile.mkdtemp()) / "spend.tsv"

assert ollama.chat("kimi-k3.1-pro:cloud", [{"role": "user", "content": "hello"}]) == "hi"
path, auth, body = seen[-1]
assert path == "/api/chat" and auth == "Bearer test-key" and body["model"] == "kimi-k3.1-pro" and body["stream"] is False
assert abs(ollama.spent - 7.0) < 1e-9, ollama.spent              # 1M in at $2 + 0.5M out at $10
rows = ollama.LEDGER.read_text().splitlines()
assert rows[0].startswith("time\tmodel") and rows[1].split("\t")[1:] == ["kimi-k3.1-pro", "1000000", "500000", "7.00000"]
ollama.chat("kimi-k3.1-pro:cloud", [{"role": "user", "content": "again"}])   # $14 now: past the $10 cap
for model, why in (("kimi-k3.1-pro:cloud", "cap reached"), ("glm-5.3:cloud", "no price")):
    try: ollama.chat(model, [{"role": "user", "content": "x"}]); raise AssertionError(model)
    except SystemExit as e: assert why in str(e), e
assert len(seen) == 2, "nothing is sent once the cap is reached or a price is missing"
print("ok: cloud calls go to the cloud with the key, cost is logged, the cap and unknown prices stop a run")
