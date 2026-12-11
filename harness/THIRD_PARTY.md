# Third-party notices

Asterow Workbench (until 11 December 2026, Hyperal Code) is written for this project. Its design was studied against three open-source coding agents, each under the MIT licence. No source file from them is copied here; their notices are kept so the credit is clear and any later port is covered.

| Project | What was studied | Licence |
|---|---|---|
| OpenCode (github.com/anomalyco/opencode) | the tool set and its arguments, the agent loop, permissions | MIT, Copyright (c) 2025 opencode |
| OpenClaw (github.com/openclaw/openclaw) | command safety and the runtime | MIT, Copyright (c) 2026 OpenClaw Foundation |
| Pi (github.com/earendil-works/pi) | a short system prompt and a small tool list | MIT, Copyright (c) Mario Zechner |

The tool names (`read`, `edit`, `write`, `bash`, `glob`, `grep`) follow the names in Anthropic's public Claude Code documentation. No Claude Code source was used.

## Interface ideas

For the 0.2 prompt (the command picker, the session picker, multi-line drafts, paste, history, what Esc and Ctrl-C do, the approval card), I read how three terminal agents describe these in their public READMEs and documentation. Only ideas were taken; no code, text or artwork.

| Project | What was studied | Licence |
|---|---|---|
| Mistral Vibe (github.com/mistralai/mistral-vibe) | a picker that opens on "/", reviewable approvals, the sessions page | Apache-2.0 |
| Gemini CLI (github.com/google-gemini/gemini-cli) | listing and resuming a project's sessions, keyboard shortcuts | Apache-2.0 |
| Claude Code (code.claude.com/docs) | newline keys, collapsed pastes, Esc and Ctrl-C, queued messages | public documentation |

## Used by the tests

The terminal tests replay the program's output into `@xterm/headless` (github.com/xtermjs/xterm.js, MIT, Copyright (c) 2017-2019 The xterm.js authors, 2014-2016 SourceLair Private Company, 2012-2013 Christopher Jeffrey), a development dependency only. Nothing ships with it.

The command sandbox profile and the sweep for stray processes follow NoCap Bench (github.com/mothorn/nocap-bench), this project's own benchmark.

## The MIT licence, as each project above grants it

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
