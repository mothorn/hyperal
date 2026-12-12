// The interactive prompt. In a terminal it reads raw keys into a draft and draws a live area under the finished output:
// what is running, the draft, a picker when one is open, and a footer. Piped, it reads lines. Both hand lines to the same
// turns and the same slash command table (slash.ts).
import { dirname } from 'node:path'
import { forceRelief, runTurn } from '../agent/loop.ts'
import { projectMessages } from '../context/project.ts'
import { canonical, visibleModels } from '../provider/models.ts'
import { registryFor } from '../provider/registry.ts'
import { createCheckpointStore } from '../session/checkpoint.ts'
import { historyFile, loadHistory, saveHistory } from '../session/history.ts'
import { listSessions } from '../session/store.ts'
import { createEditor, layoutDraft, type Editor } from '../ui/editor.ts'
import { createInput } from '../ui/input.ts'
import { createDecoder, type Key } from '../ui/keys.ts'
import { createPicker, type Choice, type Picker } from '../ui/picker.ts'
import { createRenderer, folder, modeStyle, NAME, type Renderer } from '../ui/render.ts'
import { duration } from '../ui/report.ts'
import { clip, clipStart, graphemes, oneLine, sanitize, width, wrap } from '../ui/sanitize.ts'
import { createScreen, type Size } from '../ui/screen.ts'
import { detectTerm, parseBackgroundReply, type Background } from '../ui/term.ts'
import { createTheme, themeFor, type Theme } from '../ui/theme.ts'
import { ProviderError } from '../types.ts'
import type { ApprovalAnswer as Approval, Approver, CheckpointStore, Config, Entry, Mode, Outcome, PermissionRequest, SessionMeta } from '../types.ts'
import { newestSession, patchOf } from './commands.ts'
import { COMMANDS, commandChoices, MODES, runSlash, type SlashActions } from './slash.ts'
import { connect, openSession, startEvent, type Connection, type Opened } from './wire.ts'

export interface InteractiveOptions {
  config: Config
  cwd: string
  firstMessage: string | null
  // null starts fresh, "latest" continues, an id resumes it, and "" opens the session picker.
  resume: string | null
}

const CONTINUE = 'Continue the unfinished task.'
// Keys in the first moments of an approval card are taken as typing that was already under way, never as the answer.
export const APPROVAL_GUARD_MS = 300
const DOUBLE_PRESS_MS = 2000
const ESC_WAIT_MS = 30
const BACKGROUND_WAIT_MS = 200
// Shift-Tab steps through these; auto has to be asked for by name.
const CYCLE: Mode[] = ['ask', 'edits', 'plan']

type ToolEntry = Extract<Entry, { type: 'tool' }>

function ago(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (seconds < 60) return 'just now'
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`
  const days = Math.floor(seconds / 86_400)
  return days < 30 ? `${days} day${days === 1 ? '' : 's'} ago` : iso.slice(0, 10)
}

// What both front ends share: the connection, the open session, and what the slash commands do with them.
interface Core {
  conn: Connection
  opened: Opened | null
  unfinished: SessionMeta | null
  open(resume: string | null): Promise<Opened>
  ensure(): Promise<Opened>
  checkpointsNow(): CheckpointStore | null
  contextShare(): number | null
  lastSteps(): ToolEntry[]
  sessions(): SessionMeta[]
  installedModels(): Promise<string[]>
  switchModel(name: string): Promise<boolean>
  // quiet: no note that it resumed, for an unfinished task that simply goes on.
  resumeSession(id: string, quiet?: boolean): Promise<boolean>
  setMode(mode: Mode): void
  actions(extra: { pickMode?(): void; pickModel?(): Promise<void>; pickSession?(): void }): SlashActions
}

function createCore(opts: InteractiveOptions, conn: Connection, ui: Renderer, approver: Approver, write: (text: string) => void): Core {
  const theme = ui.theme
  const note = (text: string, level: 'info' | 'warn' = 'info') => ui.handle({ type: 'note', level, text })
  const home = () => core.conn.config.home

  const core: Core = {
    conn,
    opened: null,
    unfinished: null,
    async open(resume) {
      core.opened = await openSession(core.conn, { cwd: opts.cwd, resume, interactive: true, ui, approver })
      return core.opened
    },
    ensure: () => (core.opened ? Promise.resolve(core.opened) : core.open(null)),
    checkpointsNow: () => core.opened?.deps.checkpoints ?? (core.unfinished ? createCheckpointStore(dirname(core.unfinished.path), opts.cwd) : null),
    contextShare() {
      if (!core.opened) return null
      const { deps, store } = core.opened
      return deps.estimator.estimate(projectMessages(store.entries()), [...deps.tools.values()].map((tool) => tool.schema)) / deps.budget.window
    },
    lastSteps() {
      const entries = core.opened?.store.entries() ?? []
      let start = entries.length - 1
      while (start >= 0 && entries[start]!.type !== 'turn_start') start--
      return entries.slice(start + 1).filter((entry): entry is ToolEntry => entry.type === 'tool')
    },
    sessions: () => listSessions(home(), opts.cwd).filter((meta) => meta.id !== core.opened?.store.id && meta.prompts > 0),
    async installedModels() {
      return visibleModels(await core.conn.provider.listModels(), registryFor(core.conn.config)).map((model) => model.name)
    },
    async switchModel(name) {
      try {
        const next = await connect({ ...core.conn.config, model: name })
        await core.conn.web?.close()
        core.conn = next
        core.opened = null
        core.unfinished = null
        note(`Switched to ${core.conn.model}. This starts a new session.`)
        return true
      } catch (error) {
        note(`${error instanceof Error ? error.message : String(error)} ${error instanceof ProviderError ? error.hint : ''}`.trim(), 'warn')
        return false
      }
    },
    async resumeSession(id, quiet = false) {
      const meta = listSessions(home(), opts.cwd).find((entry) => entry.id === id)
      if (meta && canonical(meta.model) !== canonical(core.conn.model) && !opts.config.model) {
        try {
          const next = await connect({ ...core.conn.config, model: meta.model })
          await core.conn.web?.close()
          core.conn = next
        } catch (error) {
          note(`Session ${id} was started on ${meta.model}, which can't be used now: ${error instanceof Error ? error.message : String(error)}`, 'warn')
          return false
        }
      }
      try {
        core.unfinished = null
        await core.open(id)
      } catch (error) {
        note(error instanceof Error ? error.message : String(error), 'warn')
        return false
      }
      const entries = core.opened!.store.entries()
      const prompts = entries.filter((entry): entry is Extract<Entry, { type: 'user' }> => entry.type === 'user' && !entry.synthetic)
      const last = prompts[prompts.length - 1]
      if (quiet) return true
      ui.handle(startEvent(core.conn, id, opts.cwd, true))
      note(`Resumed session ${id}, ${prompts.length} prompt${prompts.length === 1 ? '' : 's'}${last ? `, the last: “${clip(oneLine(last.text), 60)}”` : ''}.`)
      return true
    },
    setMode(mode) {
      if (core.opened) core.opened.deps.policy.mode = mode
      core.conn.config.mode = mode
      write(ui.startLine({ model: core.conn.model, workspace: opts.cwd, mode, sandbox: core.conn.config.sandbox, network: core.conn.config.network, webSearch: core.conn.web !== null }))
    },
    actions(extra) {
      return {
        help: () => write(ui.help(COMMANDS.map((command) => ({ name: command.name, args: command.args, summary: command.summary })))),
        async diff() {
          const diffs = (await core.checkpointsNow()?.diff('session')) ?? []
          if (diffs.length) write(ui.diff(patchOf(diffs)))
          else note('Asterow has not changed any files in this session.')
        },
        async undo() {
          const checkpoints = core.checkpointsNow()
          const last = checkpoints?.lastTurnWithChanges() ?? null
          if (!checkpoints || last === null) return note('There is no turn with file changes to undo.')
          const done = await checkpoints.undo(last)
          const parts = [
            done.restored.length ? `Restored ${done.restored.join(', ')}.` : '',
            done.deleted.length ? `Deleted ${done.deleted.join(', ')}.` : '',
            done.skipped.length ? `Left alone: ${done.skipped.map((skip) => `${skip.path} (${skip.reason})`).join('; ')}` : '',
          ].filter(Boolean)
          note(parts.join(' ') || 'Nothing needed restoring.', done.skipped.length ? 'warn' : 'info')
        },
        async compact() {
          note(core.opened && (await forceRelief(core.opened.deps, new AbortController().signal)) ? 'Done.' : 'There is nothing to summarise yet.')
        },
        status() {
          const stand = core.conn.standIn ? ' (stand-in)' : ''
          if (!core.opened) return note(`${core.conn.model}${stand}, ${core.conn.config.mode} mode, no session started yet.`)
          const share = Math.round(100 * (core.contextShare() ?? 0))
          note(`${core.conn.model}${stand}, ${core.opened.deps.policy.mode} mode, about ${share}% of the ${core.opened.deps.budget.window}-token context used, session ${core.opened.store.id}.`)
        },
        async mode(name) {
          if (name === '' && extra.pickMode) return extra.pickMode()
          if (!MODES.includes(name as Mode)) return note(`Pick a mode: ${MODES.join(', ')}.`, 'warn')
          core.setMode(name as Mode)
        },
        async model(name) {
          if (name === '' && extra.pickModel) return extra.pickModel()
          if (name === '') {
            try {
              const names = await core.installedModels()
              return note(`You're using ${core.conn.model}. Installed: ${names.join(', ')}. Pass one, like /model <name>.`)
            } catch (error) {
              return note(`You're using ${core.conn.model}. ${error instanceof Error ? error.message : String(error)}`, 'warn')
            }
          }
          await core.switchModel(name)
        },
        async resume(id) {
          if (id === '' && extra.pickSession) return extra.pickSession()
          if (id === '') {
            const found = core.sessions()
            if (!found.length) return note('There is no earlier session in this folder.')
            return note(`Sessions here, newest first: ${found.slice(0, 8).map((meta) => `${meta.id} (${clip(oneLine(meta.firstPrompt), 40)})`).join('; ')}. Pass one, like /resume <id>.`)
          }
          await core.resumeSession(id)
        },
        details(which) {
          const steps = core.lastSteps()
          if (!steps.length) return note('The last turn ran no steps.')
          const g = theme.glyph
          if (which === '') {
            const rows = steps.map((step, i) => `  ${theme.faint(String(i + 1).padStart(2))} ${step.ok ? theme.done(g.done) : theme.fail(g.fail)} ${pad(step.name, 5)}  ${clip(oneLine(step.target), 60, g.more)}`)
            return write(`${rows.join('\n')}\n  ${theme.faint('/details <n> or Ctrl-O for the newest shows one in full.')}\n`)
          }
          const n = Number(which)
          const step = Number.isInteger(n) && n >= 1 && n <= steps.length ? steps[n - 1]! : null
          if (!step) return note(`Pick a step from 1 to ${steps.length}.`, 'warn')
          const body = sanitize(step.content).replaceAll('\t', '  ').split('\n')
          write(`${theme.bold(`${step.name} ${oneLine(step.target)}`)}  ${theme.faint(step.ok ? 'ok' : 'failed')}\n${body.map((row) => `  ${row}`).join('\n')}\n`)
        },
        clear() {
          core.opened = null
          core.unfinished = null
          note('Started a new session.')
        },
      }
    },
  }
  return core
}

const pad = (text: string, columns: number): string => text + ' '.repeat(Math.max(0, columns - width(text)))

export function createApprover(input: { readKey(valid: string[]): Promise<string | null>; readLine(prompt: string): Promise<string | null> }): Approver {
  return {
    async ask(request) {
      const key = await input.readKey(request.grantKey === null ? ['y', 'n'] : ['y', 'a', 'n'])
      if (key === 'y') return { answer: 'once' }
      if (key === 'a') return { answer: 'always' }
      if (key === null) return { answer: 'no' }
      const reason = (await input.readLine('  What should Asterow do instead? (Enter to skip) '))?.trim()
      return { answer: 'no', reason: reason || undefined }
    },
  }
}

export async function runInteractive(opts: InteractiveOptions): Promise<number> {
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY) && (process.env.TERM ?? '') !== 'dumb'
  return tty ? runTerminal(opts) : runPiped(opts)
}

// ---------- piped ----------

async function runPiped(opts: InteractiveOptions): Promise<number> {
  const write = (text: string) => process.stdout.write(text)
  const ui = createRenderer({ write, theme: themeFor(process.env, Boolean(process.stdout.isTTY)), width: () => process.stdout.columns || 80, live: false })
  const input = createInput({ input: process.stdin, output: process.stdout })
  const approver = createApprover(input)
  const fail = (error: unknown) => ui.handle({ type: 'error', message: error instanceof Error ? error.message : String(error), hint: error instanceof ProviderError ? error.hint : '' })
  if (opts.resume === '') {
    fail(new Error('Picking a session needs a terminal. Pass an id: asterow --resume <id>, or asterow sessions to list them.'))
    input.close()
    return 2
  }
  let core: Core
  try {
    core = createCore(opts, await connect(opts.config), ui, approver, write)
    if (opts.resume !== null) await core.open(opts.resume)
  } catch (error) {
    fail(error)
    input.close()
    return error instanceof ProviderError ? 1 : 2
  }
  ui.handle(startEvent(core.conn, core.opened?.store.id ?? '', opts.cwd, opts.resume !== null))
  if (opts.resume === null && opts.firstMessage === null) {
    const newest = newestSession(opts.config, opts.cwd)
    if (newest?.interrupted) {
      write(ui.unfinished(newest))
      core.unfinished = newest
    }
  }
  const actions = core.actions({})
  const turn = async (text: string): Promise<void> => {
    const { deps } = await core.ensure()
    const abort = new AbortController()
    const onSignal = () => (abort.signal.aborted ? process.exit(130) : abort.abort())
    process.on('SIGINT', onSignal)
    try {
      await runTurn(deps, text, abort.signal)
    } finally {
      process.off('SIGINT', onSignal)
    }
  }
  const prompt = `${ui.theme.accent(ui.theme.glyph.prompt)} `
  let first = opts.firstMessage
  for (;;) {
    const line = first ?? (await input.readLine(prompt))
    first = null
    if (line === null) break
    const text = line.trim()
    if (text === '') {
      if (core.unfinished !== null) {
        const id = core.unfinished.id
        core.unfinished = null
        if (!(await core.resumeSession(id, true))) continue
        await turn(CONTINUE)
      }
      continue
    }
    if (text.startsWith('/')) {
      try {
        const ran = await runSlash(actions, text)
        if (ran === 'exit') break
        if (ran === 'unknown') ui.handle({ type: 'note', level: 'warn', text: `${text.split(/\s+/)[0]} isn't a command. /help lists them.` })
      } catch (error) {
        fail(error)
      }
    } else {
      core.unfinished = null
      await turn(text)
    }
  }
  input.close()
  await core.conn.web?.close()
  return 0
}

// ---------- terminal ----------

type Overlay =
  | { kind: 'approval'; request: PermissionRequest; shownAt: number; resolve(answer: Approval): void }
  | { kind: 'reason'; editor: Editor; resolve(answer: Approval): void }
  | { kind: 'pick'; picker: Picker<string>; pick(value: string): void | Promise<void> }

// Asks the terminal for its background (OSC 11) and for its attributes (DA1), which every terminal answers: whichever
// comes first ends the wait, so a terminal that doesn't know OSC 11 costs nothing.
function askBackground(write: (text: string) => void, listen: (on: (key: Key) => boolean) => () => void): Promise<Background | null> {
  return new Promise((resolve) => {
    let finish = (value: Background | null) => {
      finish = () => {}
      stop()
      clearTimeout(timer)
      resolve(value)
    }
    const stop = listen((key) => {
      if (key.kind === 'reply' && key.text.startsWith('\x1b]11;')) return finish(parseBackgroundReply(key.text)), true
      if (key.kind === 'unknown' && /^\x1b\[\?[\d;]*c$/.test(key.raw)) return finish(null), true
      return false
    })
    const timer = setTimeout(() => finish(null), BACKGROUND_WAIT_MS)
    write('\x1b]11;?\x1b\\\x1b[c')
  })
}

async function runTerminal(opts: InteractiveOptions): Promise<number> {
  const stdin = process.stdin
  const stdout = process.stdout
  const write = (text: string) => stdout.write(text)
  const env = process.env
  const term = detectTerm(env, true)

  // Raw keys in, decoded once, handed to whoever listens first (the background question at start, then the prompt).
  const decoder = createDecoder()
  const listeners: ((key: Key) => boolean)[] = []
  let escTimer: ReturnType<typeof setTimeout> | null = null
  const deliver = (keys: Key[]) => {
    for (const key of keys) for (const listener of [...listeners]) if (listener(key)) break
  }
  const onData = (chunk: string) => {
    if (escTimer) clearTimeout(escTimer)
    deliver(decoder.feed(chunk))
    if (decoder.waiting()) escTimer = setTimeout(() => deliver(decoder.flush()), ESC_WAIT_MS)
  }
  const listen = (on: (key: Key) => boolean) => {
    listeners.unshift(on)
    return () => listeners.splice(listeners.indexOf(on), 1)
  }
  stdin.setRawMode?.(true)
  stdin.setEncoding('utf8')
  stdin.on('data', onData)
  stdin.resume()
  let restored = false
  const restore = () => {
    if (restored) return
    restored = true
    write('\x1b[?2004l\x1b[>4;0m\x1b[?25h')
    stdin.off('data', onData)
    stdin.setRawMode?.(false)
    stdin.pause()
  }
  process.on('exit', restore)

  const background = term.background ?? (await askBackground(write, listen)) ?? 'dark'
  const theme: Theme = createTheme({ depth: term.depth, background, unicode: term.unicode })
  const g = theme.glyph
  const screen = createScreen({ write, live: true, size: () => ({ columns: stdout.columns || 80, rows: stdout.rows || 24 }) })
  const ui = createRenderer({ screen, theme, live: true })
  const onResize = () => screen.resized()
  stdout.on('resize', onResize)
  process.on('SIGWINCH', onResize)
  // Bracketed paste, and xterm's modifyOtherKeys level 1 so terminals that can report Shift-Enter do.
  write('\x1b[?2004h\x1b[>4;1m')

  const history = historyFile(opts.config.home, opts.cwd)
  const editor = createEditor(loadHistory(history))
  let overlay: Overlay | null = null
  let busy = false
  let turnStarted = 0
  let abort: AbortController | null = null
  let queued: string | null = null
  let hint: { text: string; until: number } | null = null
  let lastCtrlC = 0
  let lastEsc = 0
  let commandsClosed = false
  let commandSelected = 0
  let share: number | null = null
  let leave: (() => void) | null = null
  const left = new Promise<void>((resolve) => (leave = resolve))
  const refresh = () => screen.refresh()
  const say = (text: string, ms = DOUBLE_PRESS_MS) => {
    hint = { text, until: Date.now() + ms }
    refresh()
    setTimeout(refresh, ms + 20).unref?.()
  }

  const approver: Approver = {
    ask(request) {
      return new Promise((resolve) => {
        overlay = {
          kind: 'approval',
          request,
          shownAt: Date.now(),
          resolve: (answer) => {
            overlay = null
            ui.answered(answer.answer, answer.reason)
            resolve(answer)
          },
        }
        refresh()
      })
    },
  }

  let core: Core
  try {
    core = createCore(opts, await connect(opts.config), ui, approver, (text) => screen.commit(text))
    if (opts.resume) await core.open(opts.resume)
  } catch (error) {
    ui.handle({ type: 'error', message: error instanceof Error ? error.message : String(error), hint: error instanceof ProviderError ? error.hint : '' })
    screen.close()
    restore()
    return error instanceof ProviderError ? 1 : 2
  }
  const commit = (text: string) => screen.commit(text)
  const note = (text: string, level: 'info' | 'warn' = 'info') => ui.handle({ type: 'note', level, text })

  function pickFrom(title: string, choices: Choice<string>[], pick: (value: string) => void | Promise<void>, empty?: string): void {
    overlay = { kind: 'pick', picker: createPicker(title, choices, { empty }), pick }
    refresh()
  }
  const actions = core.actions({
    pickMode: () => pickFrom('Approval mode', MODES.map((mode) => ({ value: mode, label: mode, detail: MODE_DETAIL[mode], mark: mode === core.conn.config.mode ? theme.faint('current') : '' })), (mode) => core.setMode(mode as Mode)),
    async pickModel() {
      let names: string[]
      try {
        names = await core.installedModels()
      } catch (error) {
        return note(`${error instanceof Error ? error.message : String(error)} ${error instanceof ProviderError ? error.hint : ''}`.trim(), 'warn')
      }
      pickFrom('Installed models', names.map((name) => ({ value: name, label: name, mark: canonical(name) === canonical(core.conn.model) ? theme.faint('current') : '' })), async (name) => {
        if (canonical(name) !== canonical(core.conn.model) && (await core.switchModel(name))) ui.handle(startEvent(core.conn, '', opts.cwd, false))
      })
    },
    pickSession() {
      const found = core.sessions()
      pickFrom(
        'Sessions in this folder, newest first',
        found.map((meta) => ({
          value: meta.id,
          label: oneLine(meta.firstPrompt) || '(no prompt)',
          detail: `${ago(meta.updatedAt)}${g.sep}${meta.prompts} prompt${meta.prompts === 1 ? '' : 's'}${canonical(meta.model) === canonical(core.conn.model) ? '' : `${g.sep}${meta.model}`}`,
          keywords: meta.id,
          mark: meta.interrupted ? theme.warn('unfinished') : '',
        })),
        async (id) => {
          await core.resumeSession(id)
          updateShare()
        },
        'There is no earlier session in this folder.',
      )
    },
  })

  const updateShare = () => {
    share = core.contextShare()
  }

  async function startTurn(text: string): Promise<void> {
    editor.remember(text)
    saveHistory(history, text)
    busy = true
    turnStarted = Date.now()
    abort = new AbortController()
    refresh()
    let outcome: Outcome = 'error'
    try {
      const { deps } = await core.ensure()
      outcome = (await runTurn(deps, text, abort.signal)).outcome
    } catch (error) {
      ui.handle({ type: 'error', message: error instanceof Error ? error.message : String(error), hint: error instanceof ProviderError ? error.hint : '' })
    } finally {
      busy = false
      abort = null
      updateShare()
      refresh()
    }
    if (queued !== null) {
      const next = queued
      queued = null
      if (outcome === 'cancelled') {
        editor.set(next)
        refresh()
      } else void submit(next)
    }
  }

  async function slash(line: string): Promise<void> {
    try {
      const ran = await runSlash(actions, line)
      if (ran === 'exit') return leave!()
      if (ran === 'unknown') note(`${line.split(/\s+/)[0]} isn't a command. /help lists them.`, 'warn')
    } catch (error) {
      ui.handle({ type: 'error', message: error instanceof Error ? error.message : String(error), hint: error instanceof ProviderError ? error.hint : '' })
    }
    updateShare()
    refresh()
  }

  async function submit(line: string): Promise<void> {
    const text = line.trim()
    if (text === '') {
      if (core.unfinished !== null && !busy) {
        const id = core.unfinished.id
        core.unfinished = null
        if (!(await core.resumeSession(id, true))) return
        await startTurn(CONTINUE)
      }
      return
    }
    if (busy) {
      queued = queued === null ? line : `${queued}\n\n${line}`
      refresh()
      return
    }
    commit(`${theme.accent(g.prompt)} ${clip(oneLine(text), screen.size().columns - 4, g.more)}\n`)
    if (text.startsWith('/')) {
      editor.remember(text)
      saveHistory(history, text)
      return slash(text)
    }
    core.unfinished = null
    await startTurn(line)
  }

  function interrupt(): void {
    if (!abort) return
    if (abort.signal.aborted) {
      restore()
      process.exit(130)
    }
    abort.abort()
    say('Stopping. Ctrl-C again leaves at once.')
  }

  const commandMenu = (): { picker: Picker<string>; argument: boolean } | null => {
    if (busy || overlay || commandsClosed) return null
    const found = commandChoices(editor.text)
    if (!found || (found.argument && !found.choices.length)) return null
    const picker = createPicker('Commands', found.choices, { filter: false, empty: 'No command starts like that. /help lists them.' })
    picker.selected = Math.min(commandSelected, Math.max(0, found.choices.length - 1))
    return { picker, argument: found.argument }
  }

  function onKey(key: Key): boolean {
    if (key.kind === 'reply') return true
    const now = Date.now()
    if (overlay?.kind === 'approval') {
      const card = overlay
      if (now - card.shownAt < APPROVAL_GUARD_MS || key.kind === 'paste') return true
      if (key.kind === 'escape' || (key.kind === 'ctrl' && key.name === 'c')) {
        card.resolve({ answer: 'no' })
        abort?.abort()
        say('Stopped.')
        return true
      }
      if (key.kind !== 'text') return true
      const pressed = key.text.slice(0, 1).toLowerCase()
      if (pressed === 'y') card.resolve({ answer: 'once' })
      else if (pressed === 'a' && card.request.grantKey !== null) card.resolve({ answer: 'always' })
      else if (pressed === 'n') {
        overlay = { kind: 'reason', editor: createEditor(), resolve: card.resolve }
      } else if (pressed === 'd') ui.expandApproval()
      refresh()
      return true
    }
    if (overlay?.kind === 'reason') {
      const asked = overlay
      if (key.kind === 'enter') asked.resolve({ answer: 'no', reason: asked.editor.text.trim() || undefined })
      else if (key.kind === 'escape' || (key.kind === 'ctrl' && key.name === 'c')) asked.resolve({ answer: 'no' })
      else if (key.kind === 'text' || key.kind === 'paste') asked.editor.insert(key.text.replace(/\s+/g, ' '))
      else if (key.kind === 'backspace') asked.editor.backspace(key.word)
      else if (key.kind === 'left') asked.editor.left(key.word)
      else if (key.kind === 'right') asked.editor.right(key.word)
      refresh()
      return true
    }
    if (overlay?.kind === 'pick') {
      const open = overlay
      const picker = open.picker
      if (key.kind === 'escape' || (key.kind === 'ctrl' && key.name === 'c')) overlay = null
      else if (key.kind === 'up') picker.move(-1)
      else if (key.kind === 'down') picker.move(1)
      else if (key.kind === 'enter' || key.kind === 'tab') {
        const chosen = picker.current()
        overlay = null
        if (chosen) void Promise.resolve(open.pick(chosen.value)).then(refresh, (error) => note(error instanceof Error ? error.message : String(error), 'warn'))
      } else if (key.kind === 'text' || key.kind === 'paste') {
        picker.query += key.text.replace(/\s+/g, ' ')
        picker.selected = 0
      } else if (key.kind === 'backspace') {
        picker.query = graphemes(picker.query).slice(0, -1).join('')
        picker.selected = 0
      }
      refresh()
      return true
    }

    const menu = commandMenu()
    if (menu) {
      const chosen = menu.picker.current()
      if (key.kind === 'up' || key.kind === 'down') {
        const count = menu.picker.choices().length
        if (count) commandSelected = (menu.picker.selected + (key.kind === 'up' ? -1 : 1) + count) % count
        refresh()
        return true
      }
      if (key.kind === 'tab' && chosen) {
        const command = COMMANDS.find((entry) => entry.name === chosen.value)
        editor.set(menu.argument ? chosen.value : `${chosen.value}${command?.args ? ' ' : ''}`)
        commandSelected = 0
        refresh()
        return true
      }
      if (key.kind === 'enter' && chosen) {
        const typed = editor.text.trim()
        const exact = commandChoices(typed)?.choices.some((choice) => choice.value === typed) && COMMANDS.some((entry) => entry.name === typed || entry.aliases?.includes(typed))
        const line = menu.argument || exact ? (menu.argument ? chosen.value : typed) : chosen.value
        editor.clear()
        commandSelected = 0
        void submit(line)
        refresh()
        return true
      }
      if (key.kind === 'escape') {
        commandsClosed = true
        refresh()
        return true
      }
    }

    switch (key.kind) {
      case 'text':
        editor.insert(key.text)
        break
      case 'paste':
        editor.paste(key.text)
        break
      case 'newline':
        editor.insert('\n')
        break
      case 'enter': {
        const before = editor.text.slice(0, editor.caret)
        if (before.endsWith('\\')) {
          editor.set(`${before.slice(0, -1)}\n${editor.text.slice(editor.caret)}`, editor.caret)
          break
        }
        const line = editor.expanded()
        editor.clear()
        void submit(line)
        break
      }
      case 'backspace':
        editor.backspace(key.word)
        break
      case 'delete':
        editor.remove()
        break
      case 'left':
        editor.left(key.word)
        break
      case 'right':
        editor.right(key.word)
        break
      case 'home':
        editor.home()
        break
      case 'end':
        editor.end()
        break
      case 'up':
        if (!editor.up()) editor.older()
        break
      case 'down':
        if (!editor.down()) editor.newer()
        break
      case 'shift-tab': {
        const at = CYCLE.indexOf(core.conn.config.mode)
        core.setMode(CYCLE[(at + 1) % CYCLE.length]!)
        break
      }
      case 'escape':
        if (busy) interrupt()
        else if (editor.text !== '') {
          if (now - lastEsc < DOUBLE_PRESS_MS) {
            editor.remember(editor.expanded())
            editor.clear()
            hint = null
          } else {
            lastEsc = now
            say('Esc again clears the draft; Up brings it back.')
          }
        }
        break
      case 'ctrl':
        switch (key.name) {
          case 'c':
            if (busy) interrupt()
            else if (editor.text !== '') editor.clear()
            else if (now - lastCtrlC < DOUBLE_PRESS_MS) leave!()
            else {
              lastCtrlC = now
              say('Press Ctrl-C again to leave, or type /exit.')
            }
            break
          case 'd':
            if (editor.text === '' && !busy) leave!()
            else editor.remove()
            break
          case 'a':
            editor.home()
            break
          case 'e':
            editor.end()
            break
          case 'b':
            editor.left()
            break
          case 'f':
            editor.right()
            break
          case 'u':
            editor.killBefore()
            break
          case 'k':
            editor.killAfter()
            break
          case 'w':
            editor.backspace(true)
            break
          case 'o':
            if (!busy) actions.details(String(core.lastSteps().length || ''))
            break
          case 'l':
            break
        }
        break
    }
    commandsClosed = commandsClosed && editor.text.startsWith('/')
    if (!editor.text.startsWith('/')) commandSelected = 0
    refresh()
    return true
  }

  // ---------- the live area ----------

  function caretAt(row: string, col: number): string {
    const parts = graphemes(row)
    let used = 0
    let at = 0
    while (at < parts.length && used + width(parts[at]!) <= col) used += width(parts[at++]!)
    const under = parts[at] ?? ' '
    const cell = theme.color ? theme.caret(under) : `${g.caret}${parts[at] ?? ''}`
    return `${parts.slice(0, at).join('')}${cell}${parts.slice(at + 1).join('')}`
  }

  function draftRows(size: Size): string[] {
    const space = Math.max(8, size.columns - 4)
    const reason = overlay?.kind === 'reason' ? overlay : null
    if (reason) {
      const ask = theme.live('What should Asterow do instead?')
      const view = layoutDraft(reason.editor.text, reason.editor.caret, Math.max(8, space - 2))
      return [`${ask} ${theme.faint('Enter sends, Esc skips')}`, ...view.rows.map((row, i) => `${i ? ' ' : theme.accent(g.prompt)} ${i === view.row ? caretAt(row, view.col) : row}`)]
    }
    const focused = overlay === null
    const lead = (i: number) => (i ? ' ' : focused ? theme.accent(g.prompt) : theme.faint(g.prompt))
    if (editor.text === '') {
      const placeholder = busy ? 'Type the next message; Enter queues it' : 'Ask anything, or type / for commands'
      return [`${lead(0)} ${focused ? caretAt('', 0) : ' '}${theme.faint(clip(placeholder, space - 1, g.more))}`]
    }
    const view = layoutDraft(editor.text, editor.caret, space)
    let { rows, row } = view
    let col = view.col
    if (col >= space) {
      rows = [...rows.slice(0, row + 1), '', ...rows.slice(row + 1)]
      row++
      col = 0
    }
    const limit = Math.max(3, Math.min(8, size.rows - 8))
    const first = Math.max(0, Math.min(row - Math.floor(limit / 2), rows.length - limit))
    const shown = rows.slice(first, first + limit)
    return shown.map((text, i) => {
      const at = first + i
      const body = focused && at === row ? caretAt(text, col) : focused ? text : theme.faint(text)
      const more = i === 0 && first > 0 ? theme.faint(g.more) : lead(at)
      return `${more} ${body}`
    })
  }

  function footer(size: Size): string {
    const room = size.columns - 1
    const sep = theme.faint(g.sep)
    const fit = (...options: string[]) => options.find((option) => width(option) <= room) ?? clip(options[options.length - 1]!, room, g.more)
    if (hint && Date.now() < hint.until) return theme.faint(clip(hint.text, room, g.more))
    hint = null
    if (overlay?.kind === 'approval') {
      const always = overlay.request.grantKey === null ? '' : `${sep}a always`
      return fit(`${theme.live('waiting for your answer')}${sep}y yes${always}${sep}n no${sep}d details${sep}esc stop`, `${theme.live('waiting')}${sep}y${always ? '/a' : ''}/n/d/esc`)
    }
    if (overlay?.kind === 'pick' || commandMenu()) return fit(`${theme.faint('up/down move · enter picks · tab completes · esc closes')}`, theme.faint('enter picks · esc closes'))
    const mode = modeStyle(theme, core.conn.config.mode)(core.conn.config.mode)
    const model = (space: number) => theme.accent(clipStart(oneLine(core.conn.model), Math.max(6, space), g.more))
    const used = share === null ? '' : `${sep}${Math.round(share * 100)}% context`
    if (busy) {
      const spent = duration(Math.floor((Date.now() - turnStarted) / 1000) * 1000)
      return fit(`${theme.live(g.spin[Math.floor(Date.now() / 250) % g.spin.length]!)} working ${theme.faint(spent)}${sep}esc stops${queued === null ? `${sep}enter queues a message` : `${sep}1 queued`}`, `working ${spent}${sep}esc stops`, 'esc stops')
    }
    const keys = theme.faint(`/ commands${g.sep}shift+tab mode${g.sep}ctrl+j new line`)
    const facts = (space: number) => `${model(space)}${sep}${mode}${used}`
    const factsWidth = (space: number) => width(facts(space))
    const full = `${facts(40)}${'  '}${keys}`
    if (width(full) <= room) return `${facts(40)}${' '.repeat(Math.max(2, room - factsWidth(40) - width(keys)))}${keys}`
    return fit(facts(Math.max(6, room - width(`${sep}${core.conn.config.mode}${used}`))), `${mode}${used}`, mode)
  }

  function compose(size: Size): string[] {
    const rows = [...ui.activity(size)]
    if (queued !== null) rows.push(`${theme.faint('queued')}  ${clip(oneLine(queued), size.columns - 10, g.more)}`)
    rows.push(theme.line(g.box.h.repeat(Math.max(1, size.columns - 1))))
    const room = (taken: number) => Math.max(3, Math.min(10, size.rows - taken - 3))
    if (overlay?.kind === 'pick') {
      const picker = overlay.picker
      rows.push(`${theme.accent(g.prompt)} ${picker.query === '' ? `${caretAt('', 0)}${theme.faint('type to filter')}` : caretAt(picker.query, width(picker.query))}`)
      rows.push(...picker.rows(theme, size.columns, room(rows.length)))
      rows.push(footer(size))
      return rows
    }
    rows.push(...draftRows(size))
    const menu = commandMenu()
    if (menu) rows.push(...menu.picker.rows(theme, size.columns, room(rows.length)))
    rows.push(footer(size))
    return rows
  }

  // ---------- start ----------

  screen.setLive(compose)
  listen(onKey)
  ui.handle(startEvent(core.conn, core.opened?.store.id ?? '', opts.cwd, Boolean(opts.resume)))
  updateShare()
  if (opts.resume === null && opts.firstMessage === null) {
    const newest = newestSession(opts.config, opts.cwd)
    if (newest?.interrupted) {
      commit(ui.unfinished(newest))
      core.unfinished = newest
    }
  }
  if (opts.resume === '') actions.resume('')
  else if (opts.firstMessage) void submit(opts.firstMessage)
  refresh()
  const ticker = setInterval(() => {
    if (busy || hint) refresh()
  }, 250)
  ticker.unref?.()

  await left
  clearInterval(ticker)
  ;(abort as AbortController | null)?.abort()
  screen.close()
  stdout.off('resize', onResize)
  process.off('SIGWINCH', onResize)
  restore()
  await core.conn.web?.close()
  return 0
}

const MODE_DETAIL: Record<Mode, string> = {
  ask: 'asks before every edit and command that changes something',
  edits: 'edits run, commands that change something ask',
  plan: 'read only: nothing that changes anything runs',
  auto: 'everything runs except what always asks',
}

export { folder, NAME }
