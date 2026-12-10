"""training-1-tools.jsonl: keep tool calling through training (the studio's browser, my former collaborator's agent browser, drives pages with tool calls).

python3 make_tools.py <answer model> "<display name>" <out dir> [request model]
An open model (default Ornith 1.5 9B) writes requests for a set of browser-agent and everyday tools, cached in
tool-requests.json so every model gets the same ones; the model's own base answers each with the tools available, so
training just keeps what it already does (a tool call, or a plain answer when no tool fits). One JSON object per line:
{"tools": [...], "messages": [system, user, assistant]}.
"""
import json, sys
from pathlib import Path
from model_runner import api_chat, chat

HERE = Path(__file__).parent
ANSWERER, NAME, OUT = sys.argv[1], sys.argv[2], Path(sys.argv[3])
WRITER = sys.argv[4] if len(sys.argv) > 4 else "hf.co/ornith-ai/Ornith-1.5-9B-GGUF:Q4_K_M"
FACTS = (HERE / "facts.txt").read_text().strip().replace("{NAME}", NAME) + "\n- When you're given tools, use them whenever they fit what's asked."

def tool(name, description, **params):
    return {"type": "function", "function": {"name": name, "description": description, "parameters": {"type": "object",
            "properties": {k: {"type": t, "description": d} for k, (t, d) in params.items()}, "required": list(params)}}}

BROWSER = [tool("navigate", "Open a URL in the current tab", url=("string", "Full URL")),
           tool("read_page", "Read the current page's text and its interactive elements with their ref ids"),
           tool("click", "Click an element on the page", ref=("string", "Element ref id from read_page")),
           tool("type_text", "Type into a text field", ref=("string", "Element ref id from read_page"), text=("string", "Text to type")),
           tool("scroll", "Scroll the page", direction=("string", "up or down")),
           tool("screenshot", "Take a screenshot of the visible page")]
EVERYDAY = [tool("get_weather", "Current weather for a city", city=("string", "City name")),
            tool("web_search", "Search the web", query=("string", "Search terms")),
            tool("calculator", "Evaluate a math expression exactly", expression=("string", "The expression")),
            tool("get_time", "Current time in a timezone", timezone=("string", "IANA timezone, like Europe/Paris"))]
KINDS = [("browser", BROWSER, 40, "asking an AI agent inside their web browser to do something on a website: open a site, find or read something on the page, click a button, fill in a search box, scroll, look at the page"),
         ("everyday", EVERYDAY, 30, "that need current weather, a web search, an exact calculation, or the current time somewhere"),
         ("no-tool", EVERYDAY, 20, "that need no tools at all: greetings, explanations, writing help, opinions, questions about the assistant itself")]

def requests():
    path = HERE / "tool-requests.json"
    if path.exists(): return json.loads(path.read_text())
    schema = {"type": "object", "properties": {"messages": {"type": "array", "items": {"type": "string"}}}, "required": ["messages"]}
    out = []
    for kind, tools, n, what in KINDS:
        got = []
        while len(got) < n:
            names = ", ".join(t["function"]["name"] for t in tools)
            try:
                msgs = json.loads(chat(WRITER, [{"role": "user", "content": f"An AI assistant has these tools: {names}. Write 10 different messages "
                       f"real people might send it {what}. Vary length and tone; some casual. Don't number them. Return JSON."}],
                       temperature=0.9, fmt=schema, num_predict=2048))["messages"]
            except (json.JSONDecodeError, KeyError):
                continue
            got += [m.strip() for m in msgs if m.strip() and m.strip() not in got]
        out += [{"kind": kind, "q": q} for q in got[:n]]
    path.write_text(json.dumps(out, indent=1, ensure_ascii=False))
    return out

def main():
    lines, calls = [], 0
    for r in requests():
        tools = BROWSER if r["kind"] == "browser" else EVERYDAY
        msgs = [{"role": "system", "content": FACTS}, {"role": "user", "content": r["q"]}]
        m = api_chat({"model": ANSWERER, "think": False, "messages": msgs, "tools": tools, "options": {"temperature": 0.3}})
        names = {t["function"]["name"] for t in tools}
        tc = [{"type": "function", "function": {"name": c["function"]["name"], "arguments": c["function"]["arguments"]}} for c in m.get("tool_calls") or []]
        if any(c["function"]["name"] not in names or not isinstance(c["function"]["arguments"], dict) for c in tc) or (not tc and not m["content"].strip()):
            continue
        if r["kind"] == "no-tool" and tc:
            continue  # keep only plain answers where no tool fits
        reply = {"role": "assistant", "content": m["content"].strip()} | ({"tool_calls": tc} if tc else {})
        lines.append(json.dumps({"tools": tools, "messages": msgs + [reply]}, ensure_ascii=False)); calls += bool(tc)
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "training-1-tools.jsonl").write_text("\n".join(lines) + "\n")
    print(f"{len(lines)} examples, {calls} with tool calls -> {OUT / 'training-1-tools.jsonl'}")

if __name__ == "__main__":
    main()
