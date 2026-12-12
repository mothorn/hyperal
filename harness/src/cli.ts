import { realpathSync } from 'node:fs'
import { constants, homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import pkg from '../package.json' with { type: 'json' }
import { diffCommand, modelsCommand, sessionsCommand } from './app/commands.ts'
import { doctor } from './app/doctor.ts'
import { runHeadless } from './app/headless.ts'
import { runInteractive } from './app/interactive.ts'
import { loadConfig } from './config.ts'
import { listSessions } from './session/store.ts'
import type { Config, Mode } from './types.ts'

const HELP = `Asterow Workbench: a coding agent for models you run yourself.

Usage
  asterow                      start the interactive prompt in this folder
  asterow "task"               start it with a first message
  asterow -p "task"            run one turn with no prompt and print the answer
  asterow doctor | sessions | models | diff

Models
  coda (the default) and verse are Asterow Coda and Asterow Verse; field and trace still name them. Any installed
  model named asterow-<name>-<number>, like asterow-fast-1.0, counts as an Asterow model.

Options
  -p, --print            run one turn and exit (exit codes: 0 done, 1 error, 2 usage, 3 step limit or stuck, 130 cancelled, 141 output closed)
      --json             print the events as JSON lines (with -p)
  -c, --continue         continue this folder's newest session
  -r, --resume [id]      resume a session of this folder; with no id, pick one
      --model <name>     use this model: coda, verse, or any Docker Model Runner name
      --mode <mode>      ask (default), edits, plan or auto
      --ctx <tokens>     context window to plan for (default 16384)
      --max-steps <n>    model replies allowed per turn (default 40)
      --think            let the model think before it answers
      --no-sandbox       run commands without the macOS sandbox
      --network          let commands use the network
      --web-search       let the model search the web with Brave (needs BRAVE_API_KEY; each search asks first)
      --no-web-search    turn web search off, even when config.json turns it on
      --cwd <dir>        work in this folder
      --version, --help

hyperal still starts Asterow Workbench, and ~/.hyperal is still read when there is no ~/.asterow.
`

const SUBCOMMANDS = ['doctor', 'sessions', 'models', 'diff']
const MODES: Mode[] = ['ask', 'edits', 'plan', 'auto']

const say = (text: string) => process.stdout.write(`${text}\n`)
const complain = (text: string) => process.stderr.write(`${text}\n`)

// `--resume` with no id opens the session picker, so an id-less -r or --resume is given an empty one.
function bareResume(argv: string[]): string[] {
  return argv.map((arg, i) => ((arg === '-r' || arg === '--resume') && (i === argv.length - 1 || argv[i + 1]!.startsWith('-')) ? '--resume=' : arg))
}

function parse(argv: string[]) {
  return parseArgs({
    args: bareResume(argv),
    allowPositionals: true,
    options: {
      print: { type: 'boolean', short: 'p' },
      json: { type: 'boolean' },
      continue: { type: 'boolean', short: 'c' },
      resume: { type: 'string', short: 'r' },
      model: { type: 'string' },
      mode: { type: 'string' },
      ctx: { type: 'string' },
      'max-steps': { type: 'string' },
      think: { type: 'boolean' },
      'no-sandbox': { type: 'boolean' },
      network: { type: 'boolean' },
      'web-search': { type: 'boolean' },
      'no-web-search': { type: 'boolean' },
      cwd: { type: 'string' },
      version: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  })
}

function wholeNumber(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value) || Number(value) < 1) throw new Error(`${name} needs a whole number above 0, not "${value}".`)
  return Number(value)
}

// The workspace is where the agent may read and write, so the home folder, anything above it and / are never allowed, and neither
// is anything under ~/.claude, whose files are never put in front of a model.
export function refuseWorkspace(workspace: string, home: string = homedir()): string | null {
  const real = (path: string) => {
    try {
      return realpathSync(path)
    } catch {
      return path
    }
  }
  const root = real(workspace)
  const user = real(home)
  if (root === '/' || root === user || user.startsWith(`${root}/`)) {
    return "Asterow Workbench won't start in your home folder or a folder above it, because the agent could then read and change everything there. Change into a project folder and run asterow again."
  }
  const lower = root.toLowerCase()
  const claude = [join(home, '.claude'), real(join(home, '.claude')), join(user, '.claude')].map((path) => path.toLowerCase())
  if (claude.some((path) => lower === path || lower.startsWith(`${path}/`))) {
    return "Asterow Workbench won't start inside ~/.claude, because nothing in that folder is ever put in front of a model. Change into a project folder and run asterow again."
  }
  return null
}

// A signal that ends the process outright skips its exit handlers, which are what kill a running command; exiting by hand runs them.
function exitOnSignals(signals: NodeJS.Signals[]): void {
  for (const name of signals) process.on(name, () => process.exit(128 + (constants.signals[name] ?? 0)))
}

export async function main(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse(argv)
  } catch (error) {
    complain(`${error instanceof Error ? error.message.replace(/\.$/, '') : String(error)}. Run asterow --help to see the options.`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.version) return say(`asterow-workbench ${pkg.version}`), 0
  if (values.help) return process.stdout.write(HELP), 0

  const usage = (text: string) => (complain(`${text} Run asterow --help to see the options.`), 2)
  let cwd: string
  try {
    cwd = realpathSync(values.cwd ?? process.cwd())
  } catch {
    return usage(`The folder ${values.cwd} doesn't exist.`)
  }
  const refused = refuseWorkspace(cwd)
  if (refused) return complain(refused), 2

  let config: Config
  try {
    if (values['web-search'] && values['no-web-search']) throw new Error('Use --web-search or --no-web-search, not both.')
    if (values.mode !== undefined && !MODES.includes(values.mode as Mode)) throw new Error(`The mode has to be ask, edits, plan or auto, not "${values.mode}".`)
    config = loadConfig({
      model: values.model,
      mode: values.mode as Mode | undefined,
      contextTokens: wholeNumber('--ctx', values.ctx),
      maxSteps: wholeNumber('--max-steps', values['max-steps']),
      think: values.think ? true : undefined,
      sandbox: values['no-sandbox'] ? false : undefined,
      network: values.network ? true : undefined,
      webSearch: values['no-web-search'] ? false : values['web-search'] ? true : undefined,
    })
  } catch (error) {
    return usage(error instanceof Error ? error.message : String(error))
  }

  const headless = Boolean(values.print || values.json)
  exitOnSignals(headless ? ['SIGHUP'] : ['SIGHUP', 'SIGTERM'])

  const [first, ...rest] = positionals
  if (first !== undefined && SUBCOMMANDS.includes(first) && rest.length === 0) {
    if (first === 'doctor') return doctor(config)
    if (first === 'sessions') return sessionsCommand(config, cwd)
    if (first === 'models') return modelsCommand(config)
    return diffCommand(config, cwd)
  }

  if (values.continue && values.resume !== undefined) return usage('Use --continue or --resume, not both.')
  const resume = values.resume ?? (values.continue ? 'latest' : null)
  // A session goes on with the model it began on, unless a model was named, so an older session (on the 0.1 stand-in,
  // say) resumes as it was. A named model that differs is refused when the session opens, as before.
  if (resume && config.model === null) {
    const found = listSessions(config.home, cwd)
    const meta = resume === 'latest' ? (found.find((entry) => entry.firstPrompt) ?? found[0]) : found.find((entry) => entry.id === resume)
    if (meta) config = { ...config, model: meta.model }
  }
  const task = positionals.join(' ').trim()
  if (headless) {
    if (task === '') return usage('A headless run needs a task, like asterow -p "fix the failing test".')
    if (resume === '') return usage('A headless run resumes by id: pass --resume <id>, or --continue for the newest session.')
    return runHeadless({ config, cwd, task, json: Boolean(values.json), resume })
  }
  return runInteractive({ config, cwd, firstMessage: task || null, resume })
}
