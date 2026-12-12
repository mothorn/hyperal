import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { HINTS } from '../src/provider/retry.ts'
import { createSession, listSessions } from '../src/session/store.ts'
import type { LoopEvent, PermissionRequest, ProviderErrorKind, SessionMeta, ToolCall, TurnReport, Ui } from '../src/types.ts'
import { createJsonRenderer } from '../src/ui/json.ts'
import { createMarkdownStream } from '../src/ui/markdown.ts'
import { createRenderer, type Renderer } from '../src/ui/render.ts'
import { renderReport } from '../src/ui/report.ts'
import { sanitize } from '../src/ui/sanitize.ts'
import { createTheme, PALETTE, ROLES } from '../src/ui/theme.ts'
import { COMMANDS } from '../src/app/slash.ts'
import { unifiedDiff } from '../src/util/diff.ts'

const made: string[] = []

function tmp(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `asterow-${name}-`))
  made.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// ---------- helpers ----------

const HELP = COMMANDS.map((command) => ({ name: command.name, args: command.args, summary: command.summary }))

const SGR = /\x1b\[([0-9;]*)m/g
const plain = (text: string): string => text.replace(/\x1b\[[?0-9;]*[A-Za-z]/g, '')
const rows = (text: string): string[] => plain(text).split('\n').filter((row) => row.trim() !== '')
const rgb = (hex: string): string => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)).join(';')
const fg = (hex: string): string => `\x1b[38;2;${rgb(hex)}m`
// Everything except tab and newline: C0, DEL, C1 and the bidi overrides.
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/

interface Options {
  color?: boolean
  width?: number
  live?: boolean
}

function make(opts: Options = {}): { ui: Renderer; out: () => string } {
  let out = ''
  const ui = createRenderer({ write: (text) => (out += text), color: false, width: 80, live: false, ...opts })
  return { ui, out: () => out }
}

const call = (id: string, name: string): ToolCall => ({ id, name, arguments: {} })

const START = {
  type: 'start',
  sessionId: 's1',
  model: 'hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M',
  workspace: '/work/app',
  mode: 'edits',
  sandbox: true,
  network: false,
  resumed: false,
} as const satisfies LoopEvent

interface End {
  ok?: boolean
  summary?: string
  preview?: string
  durationMs?: number
}

function begin(ui: Ui, id: string, name: string, target: string): void {
  ui.handle({ type: 'step', phase: 'begin', call: call(id, name), target })
}

function end(ui: Ui, id: string, name: string, target: string, over: End = {}): void {
  ui.handle({ type: 'step', phase: 'end', call: call(id, name), target, ok: true, summary: '', preview: '', durationMs: 20, ...over })
}

function ran(ui: Ui, id: string, name: string, target: string, over: End = {}): void {
  begin(ui, id, name, target)
  end(ui, id, name, target, over)
}

function report(over: Partial<TurnReport> = {}): TurnReport {
  return {
    outcome: 'done',
    steps: 3,
    durationMs: 1200,
    contextPct: 41,
    files: [],
    otherChanged: [],
    check: { status: 'none', command: null, exitCode: null, lastLine: '' },
    testFiles: [],
    todosOpen: 0,
    message: null,
    ...over,
  }
}

const file = (path: string, added: number, removed: number, more: { created?: boolean; deleted?: boolean } = {}) => ({
  path,
  created: false,
  deleted: false,
  added,
  removed,
  ...more,
})

// A terminal as a person sees it: carriage returns rewrite the row, and each cell keeps its foreground colour.
interface Cell {
  char: string
  fg: string
}

function screenOf(out: string): Cell[][] {
  const grid: Cell[][] = [[]]
  const code = /\x1b\[([?0-9;]*)([A-Za-z])/y
  let row = 0
  let col = 0
  let ink = ''
  for (let at = 0; at < out.length; ) {
    code.lastIndex = at
    const found = code.exec(out)
    if (found && found[2] !== 'm') {
      if (found[2] === 'A') row = Math.max(0, row - Number(found[1] || 1))
      if (found[2] === 'J') {
        grid[row]!.length = Math.min(grid[row]!.length, col)
        grid.length = row + 1
      }
      at += found[0].length
      continue
    }
    if (found) {
      const params = found[1]!.split(';').map(Number)
      for (let i = 0; i < params.length; i++) {
        const param = params[i]!
        if (param === 38 && params[i + 1] === 2) {
          ink = params.slice(i + 2, i + 5).join(';')
          i += 4
        } else if (param === 48 && params[i + 1] === 2) i += 4
        else if (param === 39 || param === 0) ink = ''
      }
      at += found[0].length
      continue
    }
    const char = String.fromCodePoint(out.codePointAt(at)!)
    at += char.length
    if (char === '\n') {
      row++
      grid[row] ??= []
      col = 0
    } else if (char === '\r') col = 0
    else grid[row]![col++] = { char, fg: ink }
  }
  return grid
}

const lineOf = (row: Cell[]): string =>
  Array.from(row, (cell) => cell?.char ?? ' ')
    .join('')
    .trimEnd()

const visible = (out: string): string[] => screenOf(out).map(lineOf).filter((row) => row !== '')

const count = (hay: string, needle: string | RegExp): number => hay.split(needle).length - 1

// ---------- ISC-70 ----------

test('ISC-70: sanitize leaves no control character but newline and tab, and drops whole escape sequences', () => {
  const left: number[] = []
  for (let code = 0; code <= 0x9f; code++) {
    if (code === 9 || code === 10) continue
    if (CONTROL.test(sanitize(`a${String.fromCharCode(code)}b`))) left.push(code)
  }
  expect(left).toEqual([])
  expect(sanitize('a\tb\nc')).toBe('a\tb\nc')
  expect(sanitize('\x1b[31mred\x1b[0m and \x1b[1;1H\x1b[2Kmore \x1b[?25l')).toBe('red and more ')
  expect(sanitize('\x1b]0;a title\x07after')).toBe('after')
  expect(sanitize('\x1b]8;;http://example.test\x1b\\link\x1b]8;;\x1b\\')).toBe('link')
  expect(sanitize('x\x1bPq#0;2;1;2;3\x1b\\y')).toBe('xy')
  expect(sanitize('\x9b31mred\x9b0m')).toBe('red')
  expect(sanitize('\u202eevil\u202c')).toBe('evil')
  expect(sanitize('cr\rlf\r\nend')).toBe('crlf\nend')
})

const HOSTILE = [
  'ok-start',
  '\x1b[2J\x1b[H',
  '\x1b]0;pwned title\x07',
  '\x1b]52;c;SGVsbG8=\x1b\\',
  '\x1bPq#0;2;0;0;0\x1b\\',
  '\x9b31m\x9b0m',
  '\x9d0;pwned c1\x9c',
  'b\x07e\x00l\x08l\x0cv\x0bc\rr\x7f',
  '\u202eevil\u202c',
  'ok-end',
].join(' ')

const PAYLOADS = ['pwned', 'SGVsbG8', '0;2;0;0;0']

const request = (text: string): PermissionRequest => ({ kind: 'bash', tool: text, target: text, preview: text, risk: 'normal', grantKey: null })

const channels: Record<string, (ui: Renderer, dirty: string) => string | void> = {
  'model text, split inside a sequence': (ui, dirty) => {
    ui.handle({ type: 'text', delta: dirty.slice(0, 20) })
    ui.handle({ type: 'text', delta: `${dirty.slice(20)}\n` })
    ui.handle({ type: 'answer', text: '' })
  },
  'tool step': (ui, dirty) => ran(ui, '1', dirty, dirty, { ok: false, summary: dirty, preview: `${dirty}\n${dirty}` }),
  'edit preview': (ui, dirty) => ran(ui, '1', 'edit', 'a.ts', { summary: dirty, preview: `--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-${dirty}\n+${dirty}` }),
  note: (ui, dirty) => ui.handle({ type: 'note', level: 'warn', text: dirty }),
  error: (ui, dirty) => ui.handle({ type: 'error', message: dirty, hint: dirty }),
  'approval card': (ui, dirty) => {
    ui.handle({ type: 'confirm', request: request(dirty) })
    return ui.approvalCard(request(dirty))
  },
  answer: (ui, dirty) => ui.handle({ type: 'answer', text: dirty }),
  'closing report': (ui, dirty) =>
    ui.handle({
      type: 'done',
      report: report({
        message: dirty,
        files: [file(dirty, 1, 1)],
        otherChanged: [dirty],
        testFiles: [{ path: dirty, deleted: false, skipAdded: false }],
        check: { status: 'failed', command: dirty, exitCode: 1, lastLine: dirty },
      }),
    }),
  'start line': (ui, dirty) => {
    ui.handle({ ...START, model: dirty, workspace: dirty })
    return ui.startLine({ model: dirty, workspace: dirty, mode: 'ask', sandbox: true, network: false })
  },
  'unfinished task': (ui, dirty) => ui.unfinished({ id: 'x', cwd: '/w', model: 'm', createdAt: '', updatedAt: '', firstPrompt: dirty, prompts: 1, interrupted: true, path: '' }),
  diff: (ui, dirty) => ui.diff(`--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-${dirty}\n+${dirty}\n`),
}

test('ISC-70: nothing from the model, a tool or a file reaches the terminal with a control character or an escape sequence', () => {
  const leaks: string[] = []
  for (const color of [false, true]) {
    for (const [name, send] of Object.entries(channels)) {
      const { ui, out } = make({ color })
      const returned = send(ui, HOSTILE)
      const printed = plain(out() + (returned ?? ''))
      if (CONTROL.test(printed)) leaks.push(`${name} (color ${color}): control character`)
      for (const payload of PAYLOADS) if (printed.includes(payload)) leaks.push(`${name} (color ${color}): ${payload}`)
      if (!/ok-(start|end)/.test(printed)) leaks.push(`${name} (color ${color}): the text itself went missing`)
    }
  }
  expect(leaks).toEqual([])
})

test('ISC-70: the JSON lines carry hostile text as escaped data, never as raw control characters', () => {
  let out = ''
  createJsonRenderer((text) => (out += text)).handle({ type: 'text', delta: `${HOSTILE}\u2028\u2029` })
  expect(CONTROL.test(out.slice(0, -1))).toBe(false)
  expect(/[\u2028\u2029]/.test(out)).toBe(false)
  expect(out.endsWith('\n')).toBe(true)
  expect(JSON.parse(out)).toEqual({ type: 'text', delta: `${HOSTILE}\u2028\u2029` })
})

// ---------- ISC-96 ----------

test('ISC-96: the start line shows the workspace folder, the mode, the sandbox state and the network state', () => {
  const { ui } = make()
  const info = { model: 'hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M', workspace: '/work/app', mode: 'edits', sandbox: true, network: false } as const
  const first = ui.startLine(info)
  expect(first.endsWith('\n')).toBe(true)
  expect(first.trimEnd().split('\n')).toHaveLength(1)
  expect(first).toContain('/work/app')
  expect(first).toContain('edits')
  expect(first).toContain('sandbox on')
  expect(first).toContain('network off')
  for (const mode of ['ask', 'edits', 'plan', 'auto'] as const) expect(ui.startLine({ ...info, mode })).toContain(mode)
  const flipped = ui.startLine({ ...info, sandbox: false, network: true })
  expect(flipped).toContain('sandbox off')
  expect(flipped).toContain('network on')
  expect(flipped).not.toContain('sandbox on')
  expect(flipped).not.toContain('network off')
})

test('ISC-96: the home folder is written as ~, and a folder that only starts with the same letters is not', () => {
  const { ui } = make()
  const info = { model: 'm', mode: 'ask', sandbox: true, network: false } as const
  expect(ui.startLine({ ...info, workspace: join(homedir(), 'Source', 'app') })).toContain('~/Source/app')
  expect(ui.startLine({ ...info, workspace: homedir() }).startsWith('~ ')).toBe(true)
  expect(ui.startLine({ ...info, workspace: `${homedir()}2/app` })).toContain(`${homedir()}2/app`)
})

test('ISC-96: a long folder is cut at its start, so the mode, the sandbox and the network stay visible', () => {
  const { ui } = make({ width: 56 })
  const line = ui.startLine({ model: 'm', workspace: `/very/long/${'folder/'.repeat(12)}project`, mode: 'plan', sandbox: false, network: true })
  const row = line.trimEnd()
  expect(row.length).toBeLessThanOrEqual(56)
  expect(row).toContain('project')
  expect(row).toContain('plan')
  expect(row).toContain('sandbox off')
  expect(row).toContain('network on')
})

test('ISC-96: the start event prints the same facts at the top of a session, in a terminal and in a pipe', () => {
  for (const live of [false, true]) {
    const { ui, out } = make({ live })
    ui.handle({ ...START, workspace: '/work/app', mode: 'auto', sandbox: false, network: true })
    const printed = visible(out()).join('\n')
    expect(printed).toContain('/work/app')
    expect(printed).toContain('auto')
    expect(printed).toContain('sandbox off')
    expect(printed).toContain('network on')
    expect(printed).toContain('Asterow Workbench')
    expect(printed).toContain('stand-in')
  }
})

// ---------- ISC-116 ----------

test('ISC-116: a session that ended mid-turn is reported as an Unfinished task with its first prompt and how to continue', () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const at = new Date().toISOString()
  const init = { model: 'test-model', system: 'You are a test.', tools: [] }
  const done = createSession(home, repo, init)
  for (const entry of [
    { type: 'turn_start', turn: 1, at },
    { type: 'user', id: 'u1', text: 'Add a README', synthetic: false, at },
  ] as const) done.append(entry)
  done.append({
    type: 'turn_end',
    turn: 1,
    outcome: 'done',
    report: report(),
    ledger: null,
    at,
  })
  expect(listSessions(home, repo)[0]?.interrupted).toBe(false)

  const stopped = createSession(home, repo, init)
  stopped.append({ type: 'turn_start', turn: 1, at })
  stopped.append({ type: 'user', id: 'u2', text: '  Fix the failing\n parser test  ', synthetic: false, at })
  const newest = listSessions(home, repo)[0]
  expect(newest?.id).toBe(stopped.id)
  expect(newest?.interrupted).toBe(true)

  const { ui } = make()
  const shown = ui.unfinished(newest as SessionMeta)
  expect(shown).toContain('Unfinished task: Fix the failing parser test')
  expect(shown).toContain('Enter')
  expect(shown).toContain('empty line')
  expect(shown).toContain('asterow --continue')
  expect(shown.endsWith('\n')).toBe(true)
})

test('ISC-116: a long first prompt is cut to the width of the terminal and never prints raw control characters', () => {
  const meta: SessionMeta = { id: 'x', cwd: '/w', model: 'm', createdAt: '', updatedAt: '', firstPrompt: `Fix the \x1b[2Jparser ${'and then some more '.repeat(10)}`, prompts: 1, interrupted: true, path: '' }
  const { ui } = make({ width: 50 })
  const shown = ui.unfinished(meta)
  const first = shown.split('\n')[0]!
  expect(first.startsWith('○ Unfinished task: Fix the parser')).toBe(true)
  expect(first.length).toBeLessThanOrEqual(50)
  expect(first.endsWith('…')).toBe(true)
  expect(shown).not.toContain('\x1b')
  expect(shown).toContain('asterow --continue')
})

// ---------- ISC-132 and ISC-133 are in f6.banner.test.ts ----------

// ---------- ISC-134 ----------

test('ISC-134: each tool call prints one line with the tool name, then its target', () => {
  const { ui, out } = make()
  ran(ui, '1', 'read', 'src/app.ts', { summary: '120 lines' })
  ran(ui, '2', 'grep', 'parseHeader in src', { summary: '4 matches' })
  ran(ui, '3', 'bash', 'bun test test/a.test.ts', { summary: 'exit 0, 1.2 s' })
  const printed = rows(out())
  expect(printed).toHaveLength(3)
  expect(printed[0]).toMatch(/^● read\s+src\/app\.ts\s+120 lines$/)
  expect(printed[1]).toMatch(/^● grep\s+parseHeader in src\s+4 matches$/)
  expect(printed[2]).toMatch(/^● bash\s+bun test test\/a\.test\.ts\s+exit 0, 1\.2 s$/)
})

test('ISC-134: in a terminal the line is written when the call starts and rewritten in place when it ends', () => {
  const { ui, out } = make({ live: true })
  begin(ui, '1', 'read', 'src/app.ts')
  expect(visible(out())).toHaveLength(1)
  expect(visible(out())[0]).toMatch(/^[◐◓◑◒] read\s+src\/app\.ts\s+running$/)
  end(ui, '1', 'read', 'src/app.ts', { summary: '120 lines' })
  expect(visible(out())).toHaveLength(1)
  expect(visible(out())[0]).toMatch(/^● read\s+src\/app\.ts\s+120 lines$/)
  ui.handle({ type: 'done', report: report() })
})

test('ISC-134: calls that run together print their lines in the order they started', () => {
  const { ui, out } = make()
  begin(ui, '1', 'read', 'one.ts')
  begin(ui, '2', 'read', 'two.ts')
  begin(ui, '3', 'read', 'three.ts')
  end(ui, '3', 'read', 'three.ts')
  end(ui, '2', 'read', 'two.ts')
  expect(rows(out())).toHaveLength(0)
  end(ui, '1', 'read', 'one.ts')
  expect(rows(out()).map((row) => row.split(/\s+/)[2])).toEqual(['one.ts', 'two.ts', 'three.ts'])
})

test('ISC-134: in a terminal, calls that run together show one live line, the first call, until it ends', () => {
  const { ui, out } = make({ live: true })
  begin(ui, '1', 'read', 'one.ts')
  begin(ui, '2', 'read', 'two.ts')
  expect(visible(out())).toHaveLength(1)
  expect(visible(out())[0]).toMatch(/^[◐◓◑◒] read\s+one\.ts\s+running$/)
  end(ui, '2', 'read', 'two.ts', { summary: 'b' })
  expect(visible(out())).toHaveLength(1)
  expect(visible(out())[0]).toMatch(/^[◐◓◑◒] read\s+one\.ts\s+running$/)
  end(ui, '1', 'read', 'one.ts', { summary: 'a' })
  expect(visible(out()).map((row) => row.split(/\s+/).slice(2).join(' '))).toEqual(['one.ts a', 'two.ts b'])
  ui.handle({ type: 'done', report: report() })
})

test('ISC-134: a long target is cut to fit the line, in a terminal and in a pipe', () => {
  const target = `/very/long/${'folder/'.repeat(30)}file.ts`
  for (const live of [false, true]) {
    for (const width of [40, 80]) {
      const { ui, out } = make({ live, width })
      ran(ui, '1', 'read', target, { summary: '2000 lines' })
      const printed = visible(out())
      expect(printed).toHaveLength(1)
      expect(printed[0]!.length).toBeLessThanOrEqual(width)
      expect(printed[0]).toContain('read')
      expect(printed[0]).toContain('2000 lines')
      expect(printed[0]).toContain('…')
    }
  }
})

// ---------- ISC-135 ----------

function patchOf(removed: number, added: number): string {
  const old = Array.from({ length: removed }, (_, i) => `old ${i + 1}`)
  const fresh = Array.from({ length: added }, (_, i) => `new ${i + 1}`)
  return unifiedDiff('src/a.ts', ['keep', ...old, 'keep'].join('\n'), ['keep', ...fresh, 'keep'].join('\n')).patch
}

const changeRows = (printed: string[]): string[] => printed.filter((row) => /^\s+\d+ [+-] /.test(row))

test('ISC-135: an edit that changes more than 12 lines shows 12 of them and counts the rest', () => {
  const { ui, out } = make()
  ran(ui, '1', 'edit', 'src/a.ts', { summary: '+30 -20', preview: patchOf(20, 30) })
  const printed = rows(out())
  expect(changeRows(printed)).toHaveLength(12)
  expect(printed.filter((row) => /\+38 more/.test(row))).toHaveLength(1)
  expect(printed[0]).toMatch(/^● edit\s+src\/a\.ts/)
  expect(printed.filter((row) => /^---|^\+\+\+|^@@/.test(row.trim()))).toEqual([])
})

test('ISC-135: 12 changed lines print whole with no count, and 13 print 12 and +1 more', () => {
  const twelve = make()
  ran(twelve.ui, '1', 'edit', 'src/a.ts', { preview: patchOf(5, 7) })
  expect(changeRows(rows(twelve.out()))).toHaveLength(12)
  expect(twelve.out()).not.toContain('more')

  const thirteen = make()
  ran(thirteen.ui, '1', 'edit', 'src/a.ts', { preview: patchOf(6, 7) })
  expect(changeRows(rows(thirteen.out()))).toHaveLength(12)
  expect(thirteen.out()).toContain('+1 more')

  const few = make()
  ran(few.ui, '1', 'edit', 'src/a.ts', { preview: patchOf(1, 2) })
  expect(changeRows(rows(few.out()))).toHaveLength(3)
})

test('ISC-135: removed lines print red and added lines green, and a removed line that starts with -- is still a removed line', () => {
  const patch = unifiedDiff('q.sql', '-- header\nselect 1\n', '++ header\nselect 2\n').patch
  const { ui, out } = make({ color: true })
  ran(ui, '1', 'edit', 'q.sql', { preview: patch })
  const printed = out()
  expect(printed).toContain(`${fg(ROLES.dark.fail)}- -- header`)
  expect(printed).toContain(`${fg(ROLES.dark.fail)}- select 1`)
  expect(printed).toContain(`${fg(ROLES.dark.pass)}+ ++ header`)
  expect(printed).toContain(`${fg(ROLES.dark.pass)}+ select 2`)
  expect(count(plain(printed), /^\s+\d+ [+-] /m)).toBe(4)
})

// ---------- ISC-136 ----------

test('ISC-136: a failed tool prints its red mark beside the first line of the error, and a passed one prints grey', () => {
  const { ui, out } = make({ color: true })
  ran(ui, '1', 'read', 'src/gone.ts', {
    ok: false,
    summary: 'No such file: src/gone.ts',
    preview: 'No such file: src/gone.ts\nDid you mean src/go.ts?\nCheck the name, then read it again.',
  })
  ran(ui, '2', 'read', 'src/here.ts', { summary: '10 lines' })
  const grid = screenOf(out())
    .filter((row) => lineOf(row) !== '')
    .map((row) => ({ text: lineOf(row), dot: row.find((cell) => cell?.char === '●' || cell?.char === '✗') }))
  expect(grid[0]!.text).toMatch(/^✗ read\s+src\/gone\.ts\s+No such file: src\/gone\.ts$/)
  expect(grid[0]!.dot?.fg).toBe(rgb(ROLES.dark.fail))
  expect(grid[1]!.text).toContain('Did you mean src/go.ts?')
  expect(grid[3]!.text).toMatch(/^● read\s+src\/here\.ts\s+10 lines$/)
  expect(grid[3]!.dot?.fg).toBe(rgb(ROLES.dark.sub))
})

test('ISC-136: a command that exits non-zero prints with the failure mark and the last lines of its output', () => {
  const { ui, out } = make({ color: true })
  ran(ui, '1', 'bash', 'bun test', { ok: false, summary: 'exit 1, 3.2 s', preview: '(pass) a\n(fail) b\n 1 fail\nexpected 2\nreceived 3' })
  const dot = screenOf(out())
    .flat()
    .find((cell) => cell?.char === '✗')
  expect(dot?.fg).toBe(rgb(ROLES.dark.fail))
  const printed = rows(out())
  expect(printed[0]).toMatch(/^✗ bash\s+bun test\s+exit 1, 3\.2 s/)
  expect(printed.slice(1).map((row) => row.trim())).toEqual(['(pass) a', '(fail) b', '1 fail', 'expected 2', 'received 3'])

  const passing = make({ color: true })
  ran(passing.ui, '1', 'bash', 'bun test', { summary: 'exit 0, 3.2 s', preview: 'all fine\n 3 pass' })
  expect(passing.out()).not.toContain(fg(ROLES.dark.fail))
  expect(rows(passing.out())).toHaveLength(1)
})

test('ISC-136: a command that exits non-zero still shows the failure mark when the tool reported it as run', () => {
  const { ui, out } = make({ color: true })
  ran(ui, '1', 'bash', 'false', { ok: true, summary: 'exit 2, 0.0 s' })
  expect(out()).toContain(`${fg(ROLES.dark.fail)}✗`)
  const clean = make({ color: true })
  ran(clean.ui, '1', 'bash', 'true', { ok: true, summary: 'exit 0, 0.0 s' })
  expect(clean.out()).not.toContain(fg(ROLES.dark.fail))
})

// ---------- ISC-137, ISC-138, ISC-161 ----------

test('ISC-137: the closing report lists each changed file with its added and removed line counts', () => {
  const files = [file('src/parser.ts', 3, 1), file('src/new.ts', 10, 0, { created: true }), file('old/gone.ts', 0, 7, { deleted: true }), ...Array.from({ length: 12 }, (_, i) => file(`src/gen/file-${i}.ts`, i + 1, i))]
  const printed = rows(renderReport(report({ files }), createTheme(false)))
  for (const entry of files) {
    const row = printed.find((text) => text.includes(entry.path))
    expect(row).toMatch(new RegExp(`${entry.path.replace(/[.\\/]/g, '\\$&')}\\s+\\+${entry.added} -${entry.removed}(\\s|\\s*│$)`))
  }
  expect(printed.find((text) => text.includes('src/new.ts'))).toContain('new')
  expect(printed.find((text) => text.includes('old/gone.ts'))).toContain('deleted')
  expect(printed.some((text) => text.includes('/diff to review') && text.includes('/undo to take it back'))).toBe(true)
})

test('ISC-137: a path too long for the card loses its start, not its file name or its counts', () => {
  const path = `${'deep/'.repeat(20)}parser.ts`
  const printed = rows(renderReport(report({ files: [file(path, 12, 34)] }), createTheme(false), 60))
  const row = printed.find((text) => text.includes('parser.ts'))!
  expect(row).toMatch(/…\S*parser\.ts\s+\+12 -34/)
  expect(row.length).toBeLessThanOrEqual(60)
})

test('ISC-137: files changed by a command are listed apart from the files the file tools changed, and no changes says so', () => {
  const printed = rows(renderReport(report({ files: [file('src/a.ts', 1, 1)], otherChanged: ['dist/a.js', 'dist/b.js'] }), createTheme(false)))
  expect(printed.find((text) => text.includes('src/a.ts'))).toContain('+1 -1')
  expect(printed.find((text) => text.includes('dist/a.js'))).toMatch(/by a command: dist\/a\.js, dist\/b\.js/)
  expect(printed.find((text) => text.includes('dist/a.js'))).not.toContain('+')
  expect(rows(renderReport(report(), createTheme(false))).join('\n')).toContain('No files changed.')
})

const withCheck = (check: TurnReport['check'], files = [file('src/a.ts', 1, 1)]): string[] => rows(renderReport(report({ files, check }), createTheme(false)))

test('ISC-138: the closing report shows the last check with its command, its exit code and its last output line', () => {
  const printed = withCheck({ status: 'passed', command: 'bun test test/parser.test.ts', exitCode: 0, lastLine: ' 14 pass, 0 fail' })
  const check = printed.findIndex((text) => text.startsWith('│ CHECK'))
  expect(printed[check]).toMatch(/CHECK\s+● passed · exit 0 · bun test test\/parser\.test\.ts/)
  expect(printed[check + 1]).toMatch(/^│\s+14 pass, 0 fail\s+│$/)

  const failed = withCheck({ status: 'failed', command: 'make test', exitCode: 2, lastLine: 'make: *** [test] Error 2' })
  expect(failed.join("\n")).toMatch(/CHECK\s+✗ failed · exit 2 · make test/)
  expect(failed.join('\n')).toContain('make: *** [test] Error 2')
})

test('ISC-138: the check is worded by its status: passed, failed, ran but cannot be trusted, or did not run', () => {
  const trusted = withCheck({ status: 'untrusted', command: 'bun test | tail', exitCode: 0, lastLine: '' }).join('\n')
  expect(trusted).toContain("ran, but its result can't be trusted")
  expect(trusted).toContain('exit 0')
  expect(trusted).not.toMatch(/● passed/)
  expect(withCheck({ status: 'none', command: null, exitCode: null, lastLine: '' }).join('\n')).toContain('no check ran after the last change')
  expect(rows(renderReport(report(), createTheme(false))).join('\n')).not.toContain('CHECK')
  expect(withCheck({ status: 'failed', command: 'bun test', exitCode: null, lastLine: '' }).join('\n')).toContain('no exit code')
})

test('ISC-138: a long check command is cut but the exit code and the last output line stay', () => {
  const printed = withCheck({ status: 'failed', command: `bun test ${'test/some/long/path/spec.test.ts '.repeat(8)}`, exitCode: 1, lastLine: '3 fail' }, [file('a.ts', 1, 1)])
  const text = printed.join('\n')
  expect(text).toContain('exit 1')
  expect(text).toContain('3 fail')
  expect(text).toContain('…')
  for (const row of printed) expect(row.length).toBeLessThanOrEqual(84)
})

test('ISC-161: the closing report shows the steps, the time taken and the share of the context in use', () => {
  const line = (over: Partial<TurnReport>): string => rows(renderReport(report(over), createTheme(false))).find((row) => row.includes('CONTEXT'))!
  expect(line({ steps: 7, durationMs: 83_000, contextPct: 63 })).toMatch(/CONTEXT\s+63% used · 7 steps · 1 min 23 s\s+│$/)
  expect(line({ steps: 1, durationMs: 45_000, contextPct: 41.6 })).toMatch(/42% used · 1 step · 45 s/)
  expect(line({ steps: 12, durationMs: 120_000, contextPct: 0 })).toMatch(/0% used · 12 steps · 2 min\s/)
  expect(line({ steps: 2, durationMs: 400, contextPct: 9 })).toMatch(/9% used · 2 steps · 0\.4 s/)
  expect(line({ steps: 2, durationMs: 59_000, contextPct: 9 })).toMatch(/2 steps · 59 s\s/)
  expect(line({ steps: 2, durationMs: 60_000, contextPct: 9 })).toMatch(/2 steps · 1 min\s/)
})

// ---------- ISC-144 ----------

function session(ui: Renderer): string {
  let extra = ''
  ui.handle(START)
  ui.handle({ type: 'text', delta: 'I will fix the **bug** in `a.ts`.\n```ts\nconst x = 1\n' })
  ui.handle({ type: 'thinking', active: true })
  ran(ui, '1', 'read', 'src/a.ts', { summary: '10 lines' })
  ran(ui, '2', 'edit', 'src/a.ts', { summary: '+1 -1', preview: patchOf(1, 1) })
  ran(ui, '3', 'bash', 'bun test', { ok: false, summary: 'exit 1, 3 s', preview: 'a\nb' })
  ui.handle({ type: 'note', level: 'warn', text: 'The context is nearly full, so older tool results were cleared.' })
  ui.handle({ type: 'discard' })
  ui.handle({ type: 'confirm', request: { ...request('rm -rf build'), risk: 'danger' } })
  ui.handle({ type: 'error', message: "Couldn't reach Docker Model Runner at 127.0.0.1:12434", hint: 'Turn it on with `docker desktop enable model-runner --tcp=12434`, then try again.' })
  ui.handle({ type: 'answer', text: 'All set.' })
  ui.handle({
    type: 'done',
    report: report({
      files: [file('src/a.ts', 1, 1)],
      otherChanged: ['dist/a.js'],
      check: { status: 'failed', command: 'bun test', exitCode: 1, lastLine: '1 fail' },
      testFiles: [{ path: 'test/a.test.ts', deleted: false, skipAdded: true }],
    }),
  })
  extra += ui.startLine({ model: 'm', workspace: '/w', mode: 'ask', sandbox: true, network: false })
  extra += ui.approvalCard({ ...request('edit'), kind: 'edit', preview: patchOf(2, 2), grantKey: 'edit' })
  extra += ui.help(HELP)
  extra += ui.unfinished({ id: 'x', cwd: '/w', model: 'm', createdAt: '', updatedAt: '', firstPrompt: 'Fix it', prompts: 1, interrupted: true, path: '' })
  extra += ui.diff(patchOf(2, 2))
  return extra
}

test('ISC-144: with colour off a session prints no colour or style code, and piped it prints no escape sequence at all', () => {
  for (const live of [false, true]) {
    const { ui, out } = make({ color: false, live })
    const extra = session(ui)
    const printed = out() + extra
    expect(printed.length).toBeGreaterThan(500)
    expect(printed).not.toMatch(/\x1b\[[0-9;]*m/)
    expect(printed).not.toContain('\x9b')
    if (!live) expect(printed).not.toContain('\x1b')
  }
  const text = createMarkdownStream(createTheme(false))
  expect(text.push('# Title\n**bold** and `code`\n```\nfenced\n') + text.end()).not.toContain('\x1b')
  expect(renderReport(report({ files: [file('a.ts', 1, 1)] }), createTheme(false))).not.toContain('\x1b')
  expect(createTheme(false).banner('wide').join('\n')).not.toContain('\x1b')
  expect(createTheme(false).bold('x') + createTheme(false).key('y') + createTheme(false).code('z')).toBe('xyz')
})

test('ISC-144: the same session in colour does print escape sequences, so the check above can fail', () => {
  const { ui, out } = make({ color: true, live: true })
  const extra = session(ui)
  expect(out() + extra).toContain('\x1b[38;2;')
})

// ---------- ISC-145 ----------

const REPORT_DONE = report({ steps: 2, files: [file('src/a.ts', 1, 2)], check: { status: 'passed', command: 'bun test', exitCode: 0, lastLine: '3 pass' } })

const EVENTS: LoopEvent[] = [
  START,
  { type: 'thinking', active: true },
  { type: 'thinking', active: false },
  { type: 'text', delta: 'line one\nline two' },
  { type: 'discard' },
  { type: 'step', phase: 'begin', call: call('1', 'read'), target: 'a.ts' },
  { type: 'step', phase: 'end', call: call('1', 'read'), target: 'a.ts', ok: true, summary: '3 lines', preview: '', durationMs: 4 },
  { type: 'note', level: 'warn', text: 'careful' },
  { type: 'confirm', request: request('ls') },
  { type: 'answer', text: 'done' },
  { type: 'error', message: 'It broke.', hint: 'Try again.' },
  { type: 'done', report: REPORT_DONE },
]

test('ISC-145: --json prints one JSON object per line for every loop event, ending with a result that carries the outcome', () => {
  let out = ''
  const ui = createJsonRenderer((text) => (out += text))
  for (const event of EVENTS) ui.handle(event)
  expect(out.endsWith('\n')).toBe(true)
  const lines = out.slice(0, -1).split('\n')
  expect(lines).toHaveLength(EVENTS.length)
  const parsed = lines.map((text) => JSON.parse(text) as Record<string, unknown>)
  expect(parsed.slice(0, -1)).toEqual(EVENTS.slice(0, -1))
  expect(parsed[parsed.length - 1]).toEqual({ type: 'result', outcome: 'done', report: REPORT_DONE })
  expect(parsed.filter((entry) => entry.type === 'result')).toHaveLength(1)
})

test('ISC-145: the result carries the outcome of a turn that did not finish, and text with newlines stays on one line', () => {
  let out = ''
  const ui = createJsonRenderer((text) => (out += text))
  ui.handle({ type: 'text', delta: 'a\nb\r\nc' })
  ui.handle({ type: 'done', report: report({ outcome: 'step-limit', message: 'Stopped\nearly' }) })
  const lines = out.slice(0, -1).split('\n')
  expect(lines).toHaveLength(2)
  expect(JSON.parse(lines[0]!)).toEqual({ type: 'text', delta: 'a\nb\r\nc' })
  expect(JSON.parse(lines[1]!)).toMatchObject({ type: 'result', outcome: 'step-limit', report: { outcome: 'step-limit', message: 'Stopped\nearly' } })
})

// ---------- ISC-148 ----------

test('ISC-148: /help lists /diff, /undo, /compact, /status, /mode, /model, /resume, /details, /clear and /exit, each with a few words', () => {
  const { ui } = make()
  const help = ui.help(HELP)
  expect(help.endsWith('\n')).toBe(true)
  const lines = help.split('\n')
  for (const command of ['/diff', '/undo', '/compact', '/status', '/mode', '/model', '/resume', '/details', '/clear', '/exit']) {
    const matching = lines.filter((text) => text.trim().startsWith(`${command} `))
    expect(matching).toHaveLength(1)
    expect(matching[0]!.trim().slice(command.length).trim().split(/\s+/).length).toBeGreaterThanOrEqual(3)
  }
  expect(help).not.toContain('\x1b')
  expect(createRenderer({ write: () => {}, color: true, width: 80, live: false }).help(HELP)).toContain('/compact')
})

// ---------- ISC-149 ----------

const FAILURES: [ProviderErrorKind, string][] = [
  ['unreachable', "Can't reach Docker Model Runner at 127.0.0.1:12434."],
  ['transient', 'Docker Model Runner answered with HTTP 503 (server busy).'],
  ['overflow', "The request didn't fit the model's context window (prompt too long)."],
  ['model-not-found', 'Docker Model Runner has no model named asterow-trace.'],
  ['fatal', 'Docker Model Runner refused the request with HTTP 400 (bad request).'],
]

const sentences = (text: string): string[] => text.replace(/^✗\s+/, '').replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+/)

test('ISC-149: a provider failure prints two plain sentences, the second saying what to do next', () => {
  for (const width of [80, 40]) {
    for (const [kind, message] of FAILURES) {
      for (const live of [false, true]) {
        const { ui, out } = make({ width, live })
        ui.handle({ type: 'error', message, hint: HINTS[kind] })
        expect(sentences(rows(out()).join(' '))).toEqual([message, HINTS[kind]])
      }
    }
  }
})

test("ISC-149: a message without a full stop gets one, and the brief's own example reads as two sentences", () => {
  const { ui, out } = make()
  ui.handle({ type: 'error', message: "Couldn't reach Docker Model Runner at 127.0.0.1:12434", hint: 'Turn it on with `docker desktop enable model-runner --tcp=12434`, then try again' })
  expect(sentences(rows(out()).join(' '))).toEqual(["Couldn't reach Docker Model Runner at 127.0.0.1:12434.", 'Turn it on with `docker desktop enable model-runner --tcp=12434`, then try again.'])
  const printed = out()
  expect(printed).not.toContain('!')
  expect(printed).not.toMatch(/\bError:/)
})

test('ISC-149: the error mark is red, and a terminal shows nothing under it that is not the two sentences', () => {
  const { ui, out } = make({ color: true, live: true })
  ui.handle({ type: 'error', message: "Can't reach Docker Model Runner at 127.0.0.1:12434.", hint: 'Turn it on with "docker desktop enable model-runner --tcp=12434", then try again.' })
  const grid = screenOf(out())
  expect(grid.flat().find((cell) => cell?.char === '✗')?.fg).toBe(rgb(ROLES.dark.fail))
  expect(sentences(visible(out()).join(' '))).toHaveLength(2)
})

// ---------- ISC-150 ----------

const DARK = ROLES.dark
const SPIN = /^[◐◓◑◒]/

test('ISC-150: the theme names Asterow\x27s colours: lavender on dark terminals, aubergine on light ones, the brand success and warning', () => {
  expect(DARK.accent).toBe(PALETTE.lavender)
  expect(ROLES.light.accent).toBe(PALETTE.aubergine)
  expect(DARK.pass).toBe(PALETTE.success)
  expect(DARK.warn).toBe(PALETTE.warning)
  const theme = createTheme(true)
  expect(theme.accent('›')).toBe(`\x1b[38;2;${rgb(PALETTE.lavender)}m›\x1b[39m`)
  expect(theme.live('●')).toBe(`\x1b[38;2;${rgb(PALETTE.lavender)}m●\x1b[39m`)
  expect(theme.fail('✗')).toContain(`38;2;${rgb(DARK.fail)}`)
  expect(theme.pass('ok')).toContain(`38;2;${rgb(PALETTE.success)}`)
})

test('ISC-150: the screen is built of Asterow\x27s own look: the mark in the accent, plain finished steps, one live step in the accent, the accent on the model', () => {
  const theme = createTheme(true)
  const { ui, out } = make({ color: true, live: true, width: 80 })
  ui.handle(START)
  const shown = out()
  const banner = theme.banner('wide')
  expect(banner).toHaveLength(4)
  for (const row of banner) expect(shown).toContain(row)
  const first = screenOf(shown).map(lineOf)
  expect(first.join('\n')).toContain('Asterow Workbench 0.2.0')
  expect(first.join('\n')).toContain('hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M · stand-in')
  expect(first.join('\n')).toContain('/work/app')
  expect(first.join('\n')).toContain('edits')
  expect(shown).toContain(`${fg(DARK.accent)}hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M`)

  const live = (): number => screenOf(out()).flat().filter((cell) => cell !== undefined && SPIN.test(cell.char) && cell.fg === rgb(DARK.accent)).length
  const counts: number[] = []
  begin(ui, '1', 'read', 'a.ts')
  begin(ui, '2', 'grep', 'needle')
  begin(ui, '3', 'bash', 'bun test')
  counts.push(live())
  end(ui, '3', 'bash', 'bun test', { ok: false, summary: 'exit 1' })
  end(ui, '2', 'grep', 'needle', { summary: '2 matches' })
  counts.push(live())
  end(ui, '1', 'read', 'a.ts', { summary: '10 lines' })
  counts.push(live())
  expect(counts).toEqual([1, 1, 0])
  const marks = screenOf(out()).flat().filter((cell) => cell?.char === '●' || cell?.char === '✗')
  expect(marks.map((cell) => [cell.char, cell.fg])).toEqual([['●', rgb(DARK.sub)], ['●', rgb(DARK.sub)], ['✗', rgb(DARK.fail)]])
  ui.handle({ type: 'done', report: report({ files: [file('a.ts', 1, 1)] }) })
})

test('ISC-150: every colour the session prints is one the dark palette names', () => {
  const { ui, out } = make({ color: true, live: true })
  const extra = session(ui)
  const everything = out() + extra
  const allowed = new Set([DARK.accent, DARK.sub, DARK.faint, DARK.line, DARK.pass, DARK.warn, DARK.fail, DARK.codeInk, DARK.surface].map(rgb))
  const background = new Set([DARK.codeFill, DARK.accent].map(rgb))
  const strangers: string[] = []
  for (const found of everything.matchAll(SGR)) {
    const params = found[1]!.split(';').map(Number)
    for (let i = 0; i < params.length; i++) {
      const param = params[i]!
      if (param === 38 || param === 48) {
        const colour = params.slice(i + 2, i + 5).join(';')
        if (params[i + 1] !== 2 || !(param === 38 ? allowed : background).has(colour)) strangers.push(found[0].slice(1))
        i += 4
      } else if (![0, 1, 7, 22, 27, 39, 49].includes(param)) strangers.push(found[0].slice(1))
    }
  }
  expect(strangers).toEqual([])
  expect(everything).not.toContain(rgb('#f2a541'))
})

test('ISC-150: while the model works the screen shows one Thinking line, then the reply as it arrives, and a pipe prints nothing until a line is done', () => {
  const live = make({ color: true, live: true })
  live.ui.handle(START)
  live.ui.handle({ type: 'thinking', active: true })
  const last = (): { text: string; first: Cell | undefined } => {
    const row = screenOf(live.out()).filter((cells) => lineOf(cells) !== '').pop()!
    return { text: lineOf(row), first: row.find((cell) => cell !== undefined && cell.char.trim() !== '') }
  }
  expect(last().text).toMatch(/^[◐◓◑◒] Thinking 0 s$/)
  expect(last().first?.fg).toBe(rgb(DARK.accent))
  live.ui.handle({ type: 'text', delta: 'Looking at the pa' })
  expect(last().text).toBe('∩ Looking at the pa▌')
  expect(last().first?.fg).toBe(rgb(DARK.accent))
  live.ui.handle({ type: 'text', delta: 'rser.\n' })
  live.ui.handle({ type: 'answer', text: '' })
  expect(last().text).toBe('∩ Looking at the parser.')
  expect(screenOf(live.out()).map(lineOf).join('\n')).not.toContain('▌')

  const pipe = make({ live: false })
  pipe.ui.handle(START)
  const started = pipe.out().length
  pipe.ui.handle({ type: 'thinking', active: true })
  expect(pipe.out().length).toBe(started)
  pipe.ui.handle({ type: 'text', delta: 'Looking at the pa' })
  expect(pipe.out().slice(started).trim()).toBe('')
  pipe.ui.handle({ type: 'text', delta: 'rser.\n' })
  expect(rows(pipe.out().slice(started))).toEqual(['∩ Looking at the parser.'])
  pipe.ui.handle({ type: 'answer', text: '' })
  expect(pipe.out()).not.toContain('▌')
})

test('ISC-150: the copy is sentence case with no exclamation marks and no emoji, and the cards have rounded corners', () => {
  const { ui, out } = make({ color: false, live: true })
  const extra = session(ui)
  const printed = plain(out() + extra)
  expect(printed).not.toMatch(/\p{Extended_Pictographic}|\p{Emoji_Presentation}/u)
  expect(printed).not.toContain('!')
  const copy = printed.replace(/Asterow Workbench|Docker Model Runner/g, 'Asterow').split('\n')
  const titled = copy.filter((row) => /(?:^|\s)[A-Z][a-z]+(?:\s+[A-Z][a-z]+){2,}/.test(row.replace(/^[│ ]+/, '')))
  expect(titled).toEqual([])
  for (const corner of ['╭', '╮', '╰', '╯']) expect(printed).toContain(corner)
  for (const glyph of ['∩', '○', '●', '✗', '▲', '─']) expect(printed).toContain(glyph)
  const labels = printed.match(/\b(?:CHANGES|CHECK|CONTEXT|TESTS)\b/g) ?? []
  expect(labels.length).toBeGreaterThan(0)
  expect(printed.split('\n').filter((row) => /[A-Z]{4,}/.test(row.replace(START.model, '').replace(/CHANGES|CHECK|CONTEXT|TESTS/g, '')))).toEqual([])
})

test('ISC-150: no row of a session is wider than the terminal, from 120 columns down to 24', () => {
  for (const width of [120, 80, 64, 56, 40, 32, 24]) {
    const { ui, out } = make({ color: true, live: true, width })
    const extra = session(ui)
    const printed = out() + extra
    const wide = plain(printed.replace(/\x1b\[[?0-9;]*[A-Za-z]/g, ''))
      .split('\n')
      .flatMap((row) => row.split('\r'))
      .filter((row) => width < 120 && [...row].length > width)
    expect(wide).toEqual([])
  }
})

// ---------- ISC-162 ----------

test('ISC-162: model text with an unclosed code fence prints, styled as code to the end of the reply', () => {
  const theme = createTheme(true)
  const stream = createMarkdownStream(theme)
  const printed = stream.push('Here is the fix:\n```ts\nconst a = 1\nconst b = 2') + stream.end()
  const lines = printed.split('\n')
  expect(lines[0]).toBe('Here is the fix:')
  expect(lines.slice(1).filter((row) => row !== '')).toEqual([`${theme.line('│')} const a = 1`, `${theme.line('│')} const b = 2`])
  expect(printed).not.toContain('```')
})

test('ISC-162: after an unclosed fence the next reply prints exactly as it would from a fresh stream', () => {
  const theme = createTheme(true)
  const next = 'Plain **bold** and `code`.\n```\nfenced\n```\nafter\n'
  const fresh = createMarkdownStream(theme)
  const expected = fresh.push(next) + fresh.end()

  const broken = createMarkdownStream(theme)
  const unclosed = broken.push('```py\nprint(1)\n') + broken.end()
  expect(unclosed).toContain('│')
  const later = broken.push(next) + broken.end()
  expect(later).toBe(expected)
  expect(later).toContain(theme.bold('bold'))
  expect(later).toContain(theme.code('code'))
  expect(later.split('\n')).toContain('after')
})

test('ISC-162: in a session the unclosed fence ends with its reply, and the reply after a tool step is not code', () => {
  const { ui, out } = make({ color: true })
  ui.handle(START)
  ui.handle({ type: 'text', delta: 'Try this:\n```ts\nconst a = 1\nstill code' })
  ran(ui, '1', 'read', 'a.ts', { summary: '1 line' })
  ui.handle({ type: 'text', delta: 'Then **run** the tests.\n' })
  ui.handle({ type: 'answer', text: 'Then **run** the tests.' })
  const printed = out()
  const theme = createTheme(true)
  expect(plain(printed)).toContain('│ const a = 1')
  expect(plain(printed)).toContain('│ still code')
  const after = printed.slice(printed.indexOf('read'))
  expect(after).toContain(theme.bold('run'))
  expect(plain(after)).not.toContain('│ Then')
  expect(plain(after)).toContain('Then run the tests.')
})

test('ISC-162: a colourless pipe keeps the fence lines as written, so nothing the model said is lost', () => {
  const stream = createMarkdownStream(createTheme(false))
  expect(stream.push('x\n```\ncode line\nlast') + stream.end()).toBe('x\n```\ncode line\nlast\n')
})
