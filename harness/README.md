<p><picture><source media="(prefers-color-scheme: dark)" srcset="brand/asterow-lockup-reversed.svg"><img src="brand/asterow-lockup.svg" alt="Asterow" width="320"></picture></p>

# Asterow Workbench

Asterow Workbench is my terminal coding agent. I started it as Hyperal Code on 8 December 2026 and renamed it on 11 December, when the whole project became Asterow: Asterow Verse is my everyday model, Asterow Coda my coding model, and Workbench is the agent that drives Coda. (Verse and Coda were called Field and Trace until later that day.) You start it in a repository and describe a task. It reads the project, makes the change, runs the project's own check, and finishes with a report written from what actually happened, not from what the model says happened. It is built for models you run yourself, including a 9B model on a 16 GB Mac.

Claude Code wrote most of this code under my direction. I set what it had to do, reviewed it, and decided where it stopped.

## What it needs

- [Bun](https://bun.sh) 1.4 or newer
- Git
- [Docker Desktop](https://www.docker.com/products/docker-desktop/) with Model Runner turned on and reachable (`docker desktop enable model-runner --tcp=12434`), and a model that can call tools. Workbench runs Asterow Coda unless you name another model: [`models/asterow.json`](../models/asterow.json) maps the aliases `coda` and `verse` to their exact Model Runner IDs, and older names such as `trace`, `field`, `titan` and `hyperal-titan-1.0:135b` still lead to the same installed models. Any installed model named `asterow-<name>-<number>`, such as `asterow-fast-1.0`, counts as one of Asterow's and is told its name. All real inference is meant to run on my Mac Studio, so `MODEL_RUNNER_HOST` points Workbench at it; for a model on another machine the local memory check is skipped. Nothing is ever swapped in: if Coda isn't installed, Workbench says so, names any Asterow models that are, and points to `asterow doctor`. Until the Studio arrives I test with a 9B model named on the command line (`--model hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M`). Before every request it checks the model's context size and keep-alive in Model Runner and sets them when they differ.
- macOS to get the command sandbox. Other systems run commands without it.

Nothing is installed to run it. `bun install` only fetches TypeScript and a terminal emulator the tests use. Web search, which is optional, needs Node 22 or newer and a one-time install of Brave's server ("Web search" below).

## Start

From this folder:

```sh
bin/asterow --version
bin/asterow --help
```

Check that the setup is ready with `bin/asterow doctor`. It prints one line each for Bun, Git, ripgrep, Docker Model Runner, the model this run would use, Verse, Coda and the sandbox; a model that isn't on the endpoint yet shows as pending. Then it checks web search: the Brave key (set or not, never its value), Brave's server, Node, and that the server starts and offers its tools, without sending a search. Those lines count against the doctor only with `--web-search`.

Then change into a project and start it. Link `bin/asterow` somewhere on your `PATH` to type `asterow` from any folder. `bin/hyperal` is the same program under its old name, and a `~/.hyperal` folder from before the rename is still used when there is no `~/.asterow`.

```sh
asterow                           # the interactive prompt
asterow "fix the failing test"    # the prompt, with a first message
asterow --resume                  # pick an earlier session of this folder
asterow -p "fix the failing test" # one turn with no prompt: progress on stderr, the answer on stdout
asterow -p "list the TODOs" --json # the same, with one JSON object per event on stdout
```

Exit codes of a headless run: 0 done, 1 error, 2 usage error, 3 step limit reached or the same call kept repeating, 130 cancelled, 141 when whatever reads the output closed it early.

## The prompt

The screen has two parts. Finished work (each step, the model's reply, the closing report) is printed once and scrolls away like any program's output. Below it is a small live area: what is running now, the draft you are typing, a picker when one is open, and a footer with the model, the mode and how much of the context is in use. When you resize the window, only the live area is redrawn, so nothing is lost or printed twice.

| Key | What it does |
|---|---|
| Enter | send the draft; while a turn runs, queue it for when the turn ends |
| Ctrl-J, Alt-Enter, `\` then Enter | add a line (Shift-Enter too, where the terminal reports it) |
| Up, Down | move through the draft, then through this folder's earlier prompts |
| `/` | open the command picker; Up and Down move, Tab completes, Enter runs |
| Esc | stop a running turn, close a picker, or press twice to clear the draft |
| Ctrl-C | stop a running turn, clear the draft, or press twice on an empty one to leave |
| Shift-Tab | switch the mode between ask, edits and plan |
| Ctrl-O | show the newest step's full output |

A paste goes in whole and never sends by itself. A long one shows as `[Pasted text #1 +40 lines]` and is sent in full. When the agent asks before an edit or a command, the card shows the whole command or the diff with line numbers: `y` allows it once, `a` for the rest of the session where that is offered, `n` refuses and asks what to do instead, `d` prints all of it, and Esc refuses and stops the turn. Keys pressed before the card appeared, or in its first 300 milliseconds, are never taken as an answer.

## Modes and flags

The mode decides what runs without asking: `ask` (default) asks before every edit and command that isn't read-only, `edits` lets edits through, `plan` refuses anything that changes something, and `auto` allows everything except what always asks (recursive `rm`, `sudo` and similar). A headless run can't ask, so it refuses what its mode would ask about.

| Flag | What it does |
|---|---|
| `-p`, `--print` | run one turn and exit |
| `--json` | print events as JSON lines (with `-p`) |
| `-c`, `--continue` | continue this folder's newest session |
| `-r`, `--resume [id]` | resume a session of this folder; with no id, pick one |
| `--model <name>` | `coda` (the default), `verse`, or any Docker Model Runner model; `trace` and `field` still work |
| `--mode <mode>` | `ask`, `edits`, `plan` or `auto` |
| `--ctx <tokens>` | the context window to plan for (default 16384) |
| `--max-steps <n>` | model replies allowed per turn (default 40) |
| `--think` | let the model think before it answers |
| `--no-sandbox` | run commands without the macOS sandbox |
| `--network` | let commands use the network |
| `--web-search` | let the model search the web with Brave ("Web search" below) |
| `--no-web-search` | turn web search off, even when `config.json` turns it on |
| `--cwd <dir>` | work in this folder |

Subcommands: `doctor`, `sessions` (this folder's sessions), `models` (installed models, my own first), `diff` (what the agent changed in the newest session).

Defaults can be set in `~/.asterow/config.json`, including `"model": "asterow-fast-1.0"`, `"webSearch": true` and `permissions: { "allow": ["bash:bun test*"], "deny": [] }`.

## Slash commands

`/diff` shows what Workbench changed this session. `/undo` takes back the last turn's file changes and leaves your own edits alone. `/compact` summarises the session to free context. `/status` shows the model, mode and context in use. `/mode` and `/model` switch them, and with no name they open a picker of the modes or of the models Docker Model Runner has installed. `/resume` picks up an earlier session of this folder. `/details` lists the last turn's steps and `/details 2` prints one in full. `/clear` starts a new session, `/help` lists all of these, and `/exit` leaves. The picker, `/help` and the commands themselves come from one table, so they can't disagree.

## Web search

With `--web-search`, the model can look things up on the web through [Brave's official MCP server](https://github.com/brave/brave-search-mcp-server), `@brave/brave-search-mcp-server`. Workbench starts it over stdio, asks which tools it has, and offers only the two that retrieve: `brave_llm_context` (ranked excerpts from the best pages, the one to use for grounding an answer) and `brave_web_search` (a plain list of results, for a plan that has only that tool). Brave supplies sources, and the answer still comes from the model on Docker Model Runner. The server is pinned at version 2.2.0 in `mcp/brave`, so nothing downloads when Workbench starts.

Set it up once, from this folder. The second command stores the key in the macOS Keychain and asks you to type it, so it never appears in a command line or a file:

```sh
bun install --frozen-lockfile --cwd mcp/brave
security add-generic-password -a "$USER" -s brave-search-api -w
```

Then start Workbench with the key in its environment:

```sh
BRAVE_API_KEY="$(security find-generic-password -s brave-search-api -w)" asterow --web-search
BRAVE_API_KEY="$(security find-generic-password -s brave-search-api -w)" asterow doctor --web-search
```

How it behaves:

- Each search asks first in `ask`, `edits` and `plan` mode. The card shows the exact query and every option Workbench sends with it, and nothing else from the session goes to Brave. `auto` mode, an allow rule such as `"web:*"`, or answering `a` lets searches run without asking. A headless run in another mode refuses them.
- The key goes only into the server's own environment. It is never a command-line argument, never in a prompt, a tool result, a session file or doctor's output, and the agent's shell commands don't get it. The server gets no other variable from Workbench's environment except `PATH`.
- Results come back numbered, with each page's title, link and a bounded excerpt, marked as text from web pages to weigh as evidence and never to follow. The model cites what it uses as `[n]` with the link.
- The excerpts are only there for the turn that searched. The session file keeps the query, the titles and the links, never the excerpts, and neither does the `--json` stream. Brave's terms forbid using search results to train or evaluate models, so they never go into Asterow's training or evaluation data.
- A missing key stops the start with what to do. A rate limit, a rejected key or plan, a timeout (30 seconds) or a server that stops comes back to the model as a result that says so, and Esc or Ctrl-C during a search cancels it on the server.
- A session resumed without `--web-search` offers no search tool, whatever it had before.

Brave's Search plan cost $5 per 1,000 searches, with $5 of free credit each month (about 1,000 searches), when I checked brave.com/search/api on 11 December 2026.

## Sessions

Each session is one append-only file under `~/.asterow/sessions/<project>/<id>/` (or under `$ASTEROW_HOME`). A crash, Ctrl-C or closed terminal loses nothing: `asterow --continue` picks the work up on the model the session began with, and sessions from Hyperal Code 0.1 load the same way. The newest 30 sessions per project are kept, and the prompts you typed in a project are kept in an owner-only history file beside them.

## Terminals

The layout is chosen by the room its rows need, not by fixed sizes. I tested it at 24, 40, 80 and 120 columns, and while resizing in the middle of typing, a streaming reply and an approval. Width is measured by what a person sees, so CJK text, accents and emoji sequences line up. Colour follows the terminal: 24-bit where it says so, 256 or 16 colours otherwise, none with `NO_COLOR` or when output is piped. The palette changes with a light or dark background (read from the terminal, `COLORFGBG` or `ASTEROW_THEME`), and every status also has its own word or mark, so colour is never the only signal. With `ASTEROW_ASCII=1`, a non-UTF-8 locale or a basic `TERM`, everything the interface draws is plain ASCII.

## Brand

The Asterow mark is a single arch leaning forward, with an open doorway cut from the bottom and its crown sliced forward: a round back shoulder runs into one straight cut that rises to a sharp point over the front leg. Three letters of Asterow Display borrow its rise: the A's crossbar and the e's bar step up toward the front, and the t's top is cut on a forward slant. I described it and the letters in words, and Claude Code turned that description into geometry in a script: no image model drew them and nothing was traced or copied from another font. The `brand/` folder has the mark and the lockup as editable SVGs and the Asterow Display font as TTF and WOFF2 (`brand/README.md` lists the palette and how to use them). The terminal keeps your own monospace font; its banner is the same mark turned into half-block characters, in `src/ui/banner.generated.ts`. The scripts that make the brand files and the banner stay on my own machine, a rule I set for the whole project: generated files are published, the scripts that make them are not. The tests that run those scripts skip where they are absent.

## Tests

```sh
bun test
bun run typecheck
bun scripts/drive.ts
```

`scripts/drive.ts` runs the whole agent on a sample repository with a failing test, using a scripted model, and saves the transcript under `.evidence/`. It never loads a real model unless you pass `--live`. The terminal tests run the real program in a pseudo-terminal and read the screen back through xterm.js.

## Limits of this version

Docker Model Runner is the only provider. There are no sub-agents or plugins, the only MCP server is Brave's search, and there is no tool that fetches a page by its address. The interface is inline, not full-screen, and a message typed during a turn waits for the turn to end. A command runs to completion or to its time limit. The sandbox is macOS only. Commands' changes to files aren't undone by `/undo`, only the file tools' changes; the report lists the others apart. Asterow Workbench never commits.
