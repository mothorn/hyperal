// What a person sees while Asterow Workbench works: one line a step, small diffs, the approval card and the closing report.
// Finished things are printed once and scroll away; what is still changing (the running step, the reply being written,
// a waiting approval) is drawn in the screen's live area, which is redrawn at the terminal's width whenever it changes.
// Every layout is chosen by the width its rows need at the moment they are drawn.
import { homedir } from 'node:os'
import pkg from '../../package.json' with { type: 'json' }
import { own } from '../provider/models.ts'
import type { LoopEvent, Mode, PermissionRequest, SessionMeta, ToolCall, Ui } from '../types.ts'
import { createMarkdownStream } from './markdown.ts'
import { duration, renderReport } from './report.ts'
import { clip, clipStart, firstLine, oneLine, sanitize, width, wrap } from './sanitize.ts'
import { createScreen, type Screen, type Size } from './screen.ts'
import { card, createTheme, type Style, type Theme } from './theme.ts'

export const NAME = 'Asterow Workbench'

export interface StartInfo {
  model: string
  workspace: string
  mode: Mode
  sandbox: boolean
  network: boolean
  // Shown only when on: each search sends its query to Brave.
  webSearch?: boolean
}

export interface HelpEntry {
  name: string
  args?: string
  summary: string
}

export interface RendererOptions {
  // Where text goes when no screen is given: the renderer makes its own.
  write?: (text: string) => void
  screen?: Screen
  color?: boolean
  theme?: Theme
  width?: number | (() => number)
  height?: number | (() => number)
  live: boolean
}

export type Renderer = Ui & {
  readonly theme: Theme
  readonly screen: Screen
  // Each of these returns whole lines, ending in a newline.
  startLine(info: StartInfo): string
  approvalCard(request: PermissionRequest): string
  help(entries: HelpEntry[]): string
  unfinished(meta: SessionMeta): string
  diff(patch: string): string
  // The rows of what is still changing, for the live area, built for this size.
  activity(size: Size): string[]
  // Whether a turn is in progress (a step, a reply, a card or the wait for the model).
  busy(): boolean
  // The waiting approval was answered: its card leaves the live area and one line records the answer.
  answered(answer: 'once' | 'always' | 'no', reason?: string): void
  // Print the waiting approval's whole command or diff above the card (the d key).
  expandApproval(): void
}

type StepEnd = Extract<LoopEvent, { type: 'step'; phase: 'end' }>

interface Step {
  call: ToolCall
  target: string
  since: number
  end: StepEnd | null
}

interface PatchLine {
  kind: 'head' | 'hunk' | 'add' | 'del' | 'same'
  text: string
  number: number
}

const PREVIEW_CHANGES = 12
const FAILURE_LINES = 5
const APPROVAL_LINES = 24
const NONZERO_EXIT = /\bexit(?:ed)?(?: code| status| with)?:? [1-9]/i
const TICK_MS = 250
// The streamed reply shows at most this many rows of its unfinished line.
const TAIL_ROWS = 3

const pad = (text: string, columns: number): string => text + ' '.repeat(Math.max(0, columns - width(text)))

const flat = (text: string): string => text.replaceAll('\t', '  ').trimEnd()

export function folder(path: string): string {
  const home = homedir()
  return path === home ? '~' : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

function sentence(text: string): string {
  const said = oneLine(text)
  return said === '' || /[.!?…][`'")\]]?$/.test(said) ? said : `${said}.`
}

// The lines of a unified patch. Hunk sizes decide what is a header: a removed line may itself start with "--".
function readPatch(patch: string): PatchLine[] {
  const lines: PatchLine[] = []
  let before = 0
  let after = 0
  let oldLeft = 0
  let newLeft = 0
  for (const raw of patch.split('\n')) {
    const text = flat(sanitize(raw))
    if (oldLeft <= 0 && newLeft <= 0) {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text)
      if (hunk) {
        before = Number(hunk[1])
        after = Number(hunk[3])
        oldLeft = Number(hunk[2] ?? 1)
        newLeft = Number(hunk[4] ?? 1)
      }
      if (text !== '') lines.push({ kind: hunk ? 'hunk' : 'head', text, number: 0 })
    } else if (text.startsWith('-')) {
      lines.push({ kind: 'del', text: text.slice(1), number: before++ })
      oldLeft--
    } else if (text.startsWith('+')) {
      lines.push({ kind: 'add', text: text.slice(1), number: after++ })
      newLeft--
    } else if (!text.startsWith('\\')) {
      lines.push({ kind: 'same', text: text.slice(1), number: after++ })
      before++
      oldLeft--
      newLeft--
    }
  }
  return lines
}

const MODE_WORD: Record<Mode, string> = { ask: 'ask', edits: 'edits', plan: 'plan', auto: 'auto' }

export function modeStyle(theme: Theme, mode: Mode): Style {
  return mode === 'ask' ? theme.sub : mode === 'auto' ? theme.warn : theme.accent
}

export function createRenderer(opts: RendererOptions): Renderer {
  const theme = opts.theme ?? createTheme(Boolean(opts.color))
  const g = theme.glyph
  const fixed = (value: number | (() => number) | undefined, fallback: number) => (): number => {
    const raw = typeof value === 'function' ? value() : value
    return Math.max(1, Math.floor(raw ?? fallback) || fallback)
  }
  const screen =
    opts.screen ??
    createScreen({
      write: opts.write ?? (() => {}),
      live: opts.live,
      size: () => ({ columns: fixed(opts.width, 80)(), rows: fixed(opts.height, 40)() }),
    })
  const live = screen.live
  const cols = (): number => Math.max(20, screen.size().columns)
  const room = (): number => cols() - 1
  const markdown = createMarkdownStream(theme, () => (live ? room() - 2 : 0))
  const clipped = (text: string, max: number) => clip(text, max, g.more)
  const clippedStart = (text: string, max: number) => clipStart(text, max, g.more)

  let turnOpen = false
  let greeted = false
  let status = ''
  let replyRows = 0
  let blanks = 0
  let said = ''
  let tail = ''
  let thinkingSince: number | null = null
  let pending: PermissionRequest | null = null
  let ticker: ReturnType<typeof setInterval> | null = null
  const steps: Step[] = []

  const animated = (): boolean => live && (pending === null && (steps.length > 0 || thinkingSince !== null || tail !== ''))

  function tick(): void {
    const want = animated()
    if (want && !ticker) {
      ticker = setInterval(() => screen.refresh(), TICK_MS)
      ticker.unref?.()
    } else if (!want && ticker) {
      clearInterval(ticker)
      ticker = null
    }
  }

  function changed(): void {
    tick()
    screen.refresh()
  }

  function print(text: string): void {
    screen.commit(text)
  }

  function open(): void {
    if (turnOpen) return
    turnOpen = true
    print('\n')
  }

  const spin = (): string => g.spin[Math.floor(Date.now() / TICK_MS) % g.spin.length]!

  // One or two sentences from the harness, with `code` styled, as rows that fit beside a two-column mark.
  function say(text: string): string[] {
    const stream = createMarkdownStream(theme, Math.max(10, room() - 2))
    return (stream.push(oneLine(text)) + stream.end()).split('\n').slice(0, -1)
  }

  function rows(text: string): void {
    const out: string[] = []
    for (const row of text.split('\n').slice(0, -1)) {
      if (row === '') {
        if (replyRows) blanks++
        continue
      }
      for (; blanks; blanks--) out.push('')
      out.push(`${replyRows++ ? ' ' : theme.mark(g.speak)} ${row}`)
    }
    if (out.length) print(`${out.join('\n')}\n`)
  }

  function hear(delta: string): void {
    said += delta
    tail = (tail + delta).slice((tail + delta).lastIndexOf('\n') + 1)
    thinkingSince = null
    rows(markdown.push(delta))
    changed()
  }

  function settle(keep: boolean): void {
    const rest = markdown.end()
    if (keep) rows(rest)
    replyRows = 0
    blanks = 0
    said = ''
    tail = ''
    changed()
  }

  function stepRow(mark: string, name: string, target: string, note: string, state: 'live' | 'done' | 'failed'): string {
    const label = pad(oneLine(name), 5)
    // The mark and a space, the name, two spaces: what is left holds the target and, two spaces on, the note.
    const space = Math.max(6, room() - 4 - width(label))
    let told = space < 24 && state !== 'failed' ? '' : clipped(note, Math.floor((space * (state === 'failed' ? 3 : 2)) / 4))
    if (told && space - width(told) - 2 < 4) told = state === 'failed' ? clipped(note, space - 6) : ''
    const shown = clipped(oneLine(target), Math.max(4, space - (told ? width(told) + 2 : 0)))
    const quiet: Style = state === 'live' ? (text) => text : theme.sub
    return `${mark} ${quiet(label)}  ${quiet(shown)}${told ? `  ${state === 'failed' ? theme.fail(told) : theme.faint(told)}` : ''}`
  }

  function running(step: Step): string {
    const waited = Date.now() - step.since
    const note = waited < 2000 ? 'running' : `running ${duration(Math.floor(waited / 1000) * 1000)}`
    return stepRow(theme.live(spin()), step.call.name, step.target, note, 'live')
  }

  function changeRows(patch: PatchLine[], indent: string, space: number, limit: number): string[] {
    const changes = patch.filter((entry) => entry.kind === 'add' || entry.kind === 'del')
    const shown = changes.slice(0, limit)
    const digits = String(Math.max(0, ...shown.map((entry) => entry.number))).length
    const out = shown.map((entry) => {
      const paint = entry.kind === 'add' ? theme.pass : theme.fail
      return `${indent}${theme.faint(String(entry.number).padStart(digits))} ${paint(clipped(`${entry.kind === 'add' ? '+' : '-'} ${entry.text}`, space - digits - 1))}`
    })
    if (changes.length > shown.length) out.push(`${indent}${' '.repeat(digits)} ${theme.faint(`+${changes.length - shown.length} more`)}`)
    return out
  }

  function finished(end: StepEnd): string {
    const failed = !end.ok || (end.call.name === 'bash' && NONZERO_EXIT.test(end.summary))
    const patch = readPatch(end.preview)
    const isPatch = patch.some((entry) => entry.kind === 'hunk')
    const note = firstLine(end.summary) || (failed && !isPatch ? firstLine(end.preview) : '')
    const told = [note || (failed ? 'failed' : ''), end.durationMs < 2000 ? '' : duration(end.durationMs)].filter(Boolean).join(g.sep)
    const out = [stepRow(failed ? theme.fail(g.fail) : theme.done(g.done), end.call.name, end.target, told, failed ? 'failed' : 'done')]
    if (isPatch) out.push(...changeRows(patch, '    ', room() - 4, PREVIEW_CHANGES))
    else if (failed) {
      const last = sanitize(end.preview).split('\n').map(flat).filter((text) => text.trim() !== '' && oneLine(text) !== note)
      for (const text of last.slice(-FAILURE_LINES)) out.push(`    ${theme.faint(clipped(text, room() - 4))}`)
    }
    return `${out.join('\n')}\n`
  }

  // The folder, the mode and both switches; when they don't fit, the switches shorten before the folder disappears.
  function statusLine(info: StartInfo, space: number): string {
    const words = (short: boolean) =>
      [
        modeStyle(theme, info.mode)(MODE_WORD[info.mode]),
        info.sandbox ? theme.sub(short ? 'sbx on' : 'sandbox on') : theme.warn(short ? 'sbx off' : 'sandbox off'),
        info.network ? theme.warn(short ? 'net on' : 'network on') : theme.sub(short ? 'net off' : 'network off'),
        ...(info.webSearch ? [theme.warn(short ? 'web on' : 'web search on')] : []),
      ].join(theme.faint(g.sep))
    const where = folder(oneLine(info.workspace))
    const rest = space - width(words(false)) - width(g.sep) >= Math.min(12, width(where)) ? words(false) : words(true)
    const row = `${clippedStart(where, Math.max(4, space - width(rest) - width(g.sep)))}${theme.faint(g.sep)}${rest}`
    return width(row) > space ? clipped(row, space) : row
  }

  // The start screen: the mark beside the facts when they fit at their shortest, the facts alone when the mark doesn't,
  // and one line when not even they do. The workspace, the model and the mode are in every one.
  function welcome(event: Extract<LoopEvent, { type: 'start' }>): string {
    const tag = (event.standIn ?? !own(event.model)) ? `${g.sep}stand-in` : ''
    const title = `${theme.bold(NAME)} ${theme.faint(pkg.version)}`
    const modelName = oneLine(event.model)
    const model = (space: number) => `${theme.accent(clippedStart(modelName, Math.max(6, space - width(tag))))}${tag ? theme.sub(tag) : ''}`
    const where = folder(oneLine(event.workspace))
    const switches = [modeStyle(theme, event.mode)(MODE_WORD[event.mode]), event.sandbox ? theme.sub('sandbox on') : theme.warn('sandbox off'), event.network ? theme.warn('network on') : theme.sub('network off'), ...(event.webSearch ? [theme.warn('web search on')] : [])].join(theme.faint(g.sep))
    const label = (word: string) => theme.faint(pad(word, 7))
    const facts = (space: number): string[] => [
      title,
      `${label('model')}${model(space - 7)}`,
      `${label('folder')}${clippedStart(where, Math.max(6, space - 7))}`,
      `${label('mode')}${switches}`,
    ]
    const shortest = Math.max(width(`${NAME} ${pkg.version}`), 7 + 18, 7 + 12, 7 + width(switches))
    if (!live) return `${theme.mark(g.speak)} ${title}${theme.faint(g.sep)}${model(room() - 2 - width(`${NAME} ${pkg.version}${g.sep}`))}\n${statusLine(event, room())}\n`
    const mark = theme.banner('wide')
    const markWidth = Math.max(...mark.map(width))
    if (room() >= markWidth + 3 + shortest) {
      const text = facts(room() - markWidth - 3)
      return `${mark.map((row, i) => `${row}${' '.repeat(markWidth - width(row))}   ${text[i] ?? ''}`.trimEnd()).join('\n')}\n\n`
    }
    if (room() >= shortest) return `${facts(room()).join('\n')}\n\n`
    const one = [`${theme.mark(g.speak)} ${MODE_WORD[event.mode]}`, '', ''].join('')
    const left = room() - width(one) - 2 * width(g.sep)
    const modelRoom = Math.max(4, Math.floor(left / 2))
    return `${theme.mark(g.speak)} ${modeStyle(theme, event.mode)(MODE_WORD[event.mode])}${theme.faint(g.sep)}${theme.accent(clippedStart(modelName, modelRoom))}${theme.faint(g.sep)}${clippedStart(where, Math.max(4, left - modelRoom))}\n\n`
  }

  // The approval card, sized to what is left of the screen. Boxed when there is room, plain rows when there isn't.
  function cardRows(request: PermissionRequest, size: Size): string[] {
    const boxed = size.columns >= 40
    const inner = boxed ? Math.min(size.columns, 100) - 5 : size.columns - 3
    const budget = Math.max(3, Math.min(APPROVAL_LINES, size.rows - 10))
    const out = [`${theme.bold(oneLine(request.tool))}  ${clipped(oneLine(request.target), inner - width(oneLine(request.tool)) - 2)}`]
    const patch = readPatch(request.preview)
    let hidden = 0
    if (patch.some((entry) => entry.kind === 'hunk')) {
      const changes = patch.filter((entry) => entry.kind === 'add' || entry.kind === 'del').length
      out.push(...changeRows(patch, '  ', inner - 2, budget).filter((row) => !row.includes(' more')))
      hidden = Math.max(0, changes - budget)
    } else {
      const body = sanitize(request.preview).split('\n').map(flat)
      while (body.length && body[0]!.trim() === '') body.shift()
      while (body.length && body[body.length - 1]!.trim() === '') body.pop()
      const whole = body.flatMap((text) => wrap(text, inner - 2, 2))
      const repeats = whole.length === 1 && oneLine(whole[0]!) === oneLine(request.target) && width(out[0]!) < inner
      if (!repeats) for (const text of whole.slice(0, budget)) out.push(`  ${text}`)
      hidden = Math.max(0, whole.length - budget)
    }
    if (hidden) out.push(`  ${theme.faint(`+${hidden} more lines${g.sep}d shows all`)}`)
    if (request.risk === 'danger') out.push(`${theme.warn(g.warn)} ${clipped('This kind of command asks every time.', inner - 2)}`)
    if (request.risk === 'secret') out.push(`${theme.warn(g.warn)} ${clipped("This file's name marks it as a secret.", inner - 2)}`)
    const sep = theme.faint(g.sep)
    const always = request.grantKey === null ? [] : [`${theme.bold('a')} always for this session`, `${theme.bold('a')} always`]
    const choices = [
      [`${theme.key('y')} yes`, ...(always[0] ? [always[0]] : []), `${theme.bold('n')} no`, `${theme.bold('esc')} stop`],
      [`${theme.key('y')} yes`, ...(always[1] ? [always[1]] : []), `${theme.bold('n')} no`, `${theme.bold('esc')} stop`],
      [theme.key('y'), ...(always[1] ? [theme.bold('a')] : []), theme.bold('n'), theme.bold('esc')],
    ]
    const ask = theme.live('Allow?')
    const keys = choices.map((list) => `${ask}  ${list.join(sep)}`).find((row) => width(row) <= inner) ?? `${ask} ${choices[2]!.join('/')}`
    out.push('', keys)
    if (!boxed) return out.map((row) => clipped(row, size.columns - 2))
    return card(theme, out.map((row) => clipped(row, inner)), 0).split('\n').slice(0, -1)
  }

  function tailRows(space: number): string[] {
    const text = oneLine(tail)
    const lead = replyRows ? ' ' : theme.mark(g.speak)
    const parts = wrap(text, Math.max(8, space - 3))
    const shown = parts.slice(-TAIL_ROWS)
    if (parts.length > TAIL_ROWS) shown[0] = `${g.more}${shown[0]}`
    const caret = theme.sub(g.caret)
    return shown.map((row, i) => `${i === 0 ? lead : ' '} ${row}${i === shown.length - 1 ? caret : ''}`)
  }

  function activity(size: Size): string[] {
    if (!live) return []
    const space = Math.max(19, size.columns - 1)
    if (pending) return cardRows(pending, size)
    const out: string[] = []
    if (tail !== '') out.push(...tailRows(space))
    const first = steps[0]
    if (first && !first.end) out.push(running(first))
    else if (thinkingSince !== null && tail === '' && !steps.length) {
      out.push(`${theme.live(spin())} Thinking ${theme.faint(duration(Math.floor((Date.now() - thinkingSince) / 1000) * 1000))}`)
    }
    return out
  }

  function approvalText(request: PermissionRequest): string {
    return cardRows(request, { columns: cols(), rows: 40 }).map((row) => `${row}\n`).join('')
  }

  function handle(event: LoopEvent): void {
    switch (event.type) {
      case 'start': {
        const next = `${event.model}\n${statusLine(event, room())}`
        if (!greeted) print(welcome(event))
        else if (next !== status) print(`${statusLine(event, room())}\n`)
        greeted = true
        status = next
        turnOpen = false
        return
      }
      case 'thinking': {
        if (!event.active) {
          thinkingSince = null
          changed()
          return
        }
        if (!live || steps.length) return
        settle(true)
        open()
        thinkingSince = Date.now()
        changed()
        return
      }
      case 'text':
        open()
        hear(event.delta)
        return
      case 'discard': {
        const printed = replyRows > 0
        settle(false)
        if (printed) print(`  ${theme.faint('The reply above was dropped.')}\n`)
        return
      }
      case 'step': {
        open()
        settle(true)
        thinkingSince = null
        if (event.phase === 'begin') {
          steps.push({ call: event.call, target: event.target, since: Date.now(), end: null })
          changed()
          return
        }
        const step = steps.find((entry) => entry.end === null && entry.call.id === event.call.id)
        if (!step) {
          print(finished(event))
          return
        }
        step.end = event
        while (steps[0]?.end) print(finished(steps.shift()!.end!))
        changed()
        return
      }
      case 'note': {
        open()
        settle(true)
        const text = say(event.text)
        const lead = event.level === 'warn' ? theme.warn(g.warn) : ' '
        print(`${text.map((row, i) => `${i ? ' ' : lead} ${event.level === 'warn' ? theme.sub(row) : theme.faint(row)}`).join('\n')}\n`)
        return
      }
      case 'confirm':
        open()
        settle(true)
        if (!live) {
          print(approvalText(event.request))
          return
        }
        pending = event.request
        changed()
        return
      case 'answer': {
        const heard = oneLine(said)
        const answer = oneLine(event.text)
        if (answer !== '' && !heard.includes(answer)) {
          open()
          settle(true)
          rows(markdown.push(`${event.text}\n`))
        }
        settle(true)
        return
      }
      case 'error':
        open()
        settle(true)
        thinkingSince = null
        print(`${say(`${sentence(event.message)} ${sentence(event.hint)}`).map((row, i) => `${i ? ' ' : theme.fail(g.fail)} ${row}`).join('\n')}\n`)
        changed()
        return
      case 'done':
        settle(true)
        steps.length = 0
        thinkingSince = null
        pending = null
        print(`\n${renderReport(event.report, theme, cols())}\n`)
        turnOpen = false
        changed()
        return
    }
  }

  const renderer: Renderer = {
    theme,
    screen,
    handle,
    activity,
    busy: () => turnOpen,
    startLine: (info) => `${statusLine(info, room())}\n`,
    approvalCard: approvalText,
    answered(answer, reason) {
      const request = pending
      pending = null
      if (request) {
        const long = answer === 'once' ? 'allowed once' : answer === 'always' ? 'allowed for this session' : `refused${reason ? `: ${oneLine(reason)}` : ''}`
        const short = answer === 'once' ? 'allowed' : answer === 'always' ? 'always' : 'refused'
        const lead = answer === 'no' ? theme.fail(g.fail) : theme.done(g.done)
        const label = pad(oneLine(request.tool), 5)
        // The mark, the tool, the target and the answer; a narrow terminal gets the answer in one word.
        const space = room() - 6 - width(label)
        const word = space - Math.min(width(long), 40) >= 8 ? clipped(long, Math.min(width(long), space - 8)) : clipped(short, Math.max(4, space - 6))
        print(`${lead} ${theme.sub(label)}  ${theme.sub(clipped(oneLine(request.target), Math.max(4, space - width(word))))}  ${answer === 'no' ? theme.fail(word) : theme.faint(word)}\n`)
      }
      changed()
    },
    expandApproval() {
      if (!pending) return
      const patch = readPatch(pending.preview)
      const body = patch.some((entry) => entry.kind === 'hunk') ? renderer.diff(pending.preview) : `${sanitize(pending.preview).split('\n').map(flat).flatMap((text) => wrap(text, room() - 2, 2)).map((row) => `  ${row}`).join('\n')}\n`
      print(`${theme.faint(`The whole ${oneLine(pending.tool)} ${patch.some((entry) => entry.kind === 'hunk') ? 'diff' : 'command'}:`)}\n${body}`)
    },
    help: (entries) => {
      const names = entries.map((entry) => `${entry.name}${entry.args ? ` ${entry.args}` : ''}`)
      const span = Math.min(28, Math.max(...names.map(width)))
      // Side by side when a name and a few words of its summary fit, else the summary under its name.
      const stacked = room() < span + 4 + 20
      const lines = entries.map((entry, i) => {
        const name = names[i]!
        if (stacked || width(name) > span) return `  ${theme.bold(clipped(name, room() - 2))}\n    ${theme.sub(clipped(entry.summary, room() - 4))}`
        return `  ${theme.bold(pad(name, span))}  ${theme.sub(clipped(entry.summary, room() - 4 - span))}`
      })
      const keys = ['Esc or Ctrl-C stops a turn that is running.', 'Ctrl-J or \\ then Enter adds a line; Up and Down recall earlier prompts.']
      return `${[...lines, ...keys.map((text) => `  ${theme.faint(clipped(text, room() - 2))}`)].join('\n')}\n`
    },
    unfinished: (meta) =>
      `${theme.sub(g.hollow)} ${theme.bold('Unfinished task:')} ${clipped(oneLine(meta.firstPrompt), room() - 20)}\n${say('Press Enter on an empty line to continue it, or run `asterow --continue`.').map((row) => `  ${theme.sub(row)}`).join('\n')}\n`,
    diff: (patch) => {
      const paint: Record<PatchLine['kind'], Style> = { head: theme.bold, hunk: theme.faint, add: theme.pass, del: theme.fail, same: (text) => text }
      const sign: Record<PatchLine['kind'], string> = { head: '', hunk: '', add: '+', del: '-', same: ' ' }
      return readPatch(patch).map((entry) => `${paint[entry.kind](`${sign[entry.kind]}${entry.text}`)}\n`).join('')
    },
  }
  // A renderer that made its own screen fills the live area itself; one given a screen leaves that to its owner.
  if (!opts.screen) screen.setLive(activity)
  return renderer
}
