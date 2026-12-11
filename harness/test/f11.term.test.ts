import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { scratchProject, startPty, type Pty } from '../scripts/pty.ts'
import type { FixtureStep, LoopEvent, TurnReport } from '../src/types.ts'
import { createRenderer } from '../src/ui/render.ts'
import { clip, clipStart, graphemes, width, wrap } from '../src/ui/sanitize.ts'
import { createTheme, PALETTE, ROLES, to256 } from '../src/ui/theme.ts'
import { backgroundOf, colorDepth, parseBackgroundReply, unicodeOk } from '../src/ui/term.ts'

// These drive the real CLI in a pseudo-terminal, so each gets more than the default 5 seconds.
setDefaultTimeout(30_000)

const cleanup: (() => Promise<unknown> | void)[] = []
afterEach(async () => {
  for (const done of cleanup.splice(0)) await done()
})

const lum = (hex: string) => {
  const c = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!
}
const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number]
  return (x + 0.05) / (y + 0.05)
}

const START = { type: 'start', sessionId: 's', model: 'hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M', workspace: '/work/app', mode: 'ask', sandbox: true, network: false, resumed: false } as const satisfies LoopEvent
const REPORT: TurnReport = {
  outcome: 'done',
  steps: 2,
  durationMs: 1500,
  contextPct: 12,
  files: [{ path: 'src/stats.ts', created: false, deleted: false, added: 1, removed: 1 }],
  otherChanged: [],
  check: { status: 'passed', command: 'bun test', exitCode: 0, lastLine: '2 pass' },
  testFiles: [],
  todosOpen: 0,
  message: null,
}

// ---------- ISC-186 and ISC-187 ----------

test('ISC-186: width counts wide and fullwidth as 2, marks and joiners as 0, and an emoji sequence as one 2-column cluster', () => {
  expect(width('abc')).toBe(3)
  expect(width('日本語')).toBe(6)
  expect(width('한국어')).toBe(6)
  expect(width('ＡＢ')).toBe(4)
  expect(width('ｱｲ')).toBe(2)
  expect(width('é')).toBe(1)
  expect(width('a‍b')).toBe(2)
  for (const emoji of ['👍', '👍🏽', '👨‍👩‍👧', '🇺🇸', '1️⃣', '❤️']) {
    expect(width(emoji)).toBe(2)
    expect(graphemes(emoji)).toHaveLength(1)
  }
  expect(width('©')).toBe(1)
  expect(width('\x1b[38;2;1;2;3mhi\x1b[39m')).toBe(2)
})

test('ISC-187: clip, clipStart and wrap never split a grapheme and never return a row wider than asked', () => {
  const samples = ['日本語のテキストです', '👨‍👩‍👧 family 👨‍👩‍👧 again', 'café au lait', '🇺🇸🇫🇷🇯🇵 flags', 'plain ascii text here']
  for (const text of samples) {
    const whole = new Set(graphemes(text))
    for (let max = 1; max <= width(text) + 1; max++) {
      for (const cut of [clip(text, max), clipStart(text, max), clip(text, max, '...')]) {
        expect(width(cut)).toBeLessThanOrEqual(max)
        for (const part of graphemes(cut.replace('…', '').replace('...', ''))) expect(whole.has(part) || part === '.').toBe(true)
      }
      for (const row of wrap(text, Math.max(2, max))) expect(width(row)).toBeLessThanOrEqual(Math.max(2, max))
    }
  }
})

// ---------- ISC-188 ----------

test('ISC-188: colour depth follows NO_COLOR, FORCE_COLOR, COLORTERM and TERM', () => {
  expect(colorDepth({ NO_COLOR: '1', COLORTERM: 'truecolor' }, true)).toBe('none')
  expect(colorDepth({ NO_COLOR: '1', FORCE_COLOR: '3' }, true)).toBe('24bit')
  expect(colorDepth({ COLORTERM: 'truecolor' }, true)).toBe('24bit')
  expect(colorDepth({ COLORTERM: '24bit', TERM: 'xterm' }, true)).toBe('24bit')
  expect(colorDepth({ TERM: 'xterm-256color' }, true)).toBe('256')
  expect(colorDepth({ TERM: 'xterm' }, true)).toBe('16')
  expect(colorDepth({ TERM: 'dumb' }, true)).toBe('none')
  expect(colorDepth({ TERM: 'xterm-256color' }, false)).toBe('none')
  expect(colorDepth({ FORCE_COLOR: '0', COLORTERM: 'truecolor' }, true)).toBe('none')
  expect(colorDepth({ FORCE_COLOR: '2' }, false)).toBe('256')
})

test('ISC-188: with 256 or 16 colours a whole session prints no 24-bit code, and 256 picks the nearest cube or grey', () => {
  for (const depth of ['256', '16'] as const) {
    let out = ''
    const ui = createRenderer({ write: (text) => (out += text), theme: createTheme({ depth, background: 'dark', unicode: true }), width: 80, live: true })
    ui.handle(START)
    ui.handle({ type: 'step', phase: 'begin', call: { id: '1', name: 'bash', arguments: {} }, target: 'bun test' })
    ui.handle({ type: 'step', phase: 'end', call: { id: '1', name: 'bash', arguments: {} }, target: 'bun test', ok: false, summary: 'exit 1', preview: 'boom', durationMs: 10 })
    ui.handle({ type: 'note', level: 'warn', text: 'Careful.' })
    ui.handle({ type: 'confirm', request: { kind: 'bash', tool: 'bash', target: 'rm -rf build', preview: 'rm -rf build', risk: 'danger', grantKey: null } })
    ui.answered('no')
    ui.handle({ type: 'done', report: REPORT })
    expect(out).not.toMatch(/[34]8;2;/)
    expect(out).toMatch(depth === '256' ? /38;5;\d+/ : /\x1b\[(?:3[0-7]|9[0-7])m/)
  }
  expect(to256('#000000')).toBe(16)
  expect(to256('#ffffff')).toBe(231)
  expect(to256('#808080')).toBe(244)
})

// ---------- ISC-189 ----------

test('ISC-189: lavender is the accent on dark, aubergine on light, and every text colour reaches 4.5:1 on its surface', () => {
  expect(ROLES.dark.accent).toBe(PALETTE.lavender)
  expect(ROLES.light.accent).toBe(PALETTE.aubergine)
  expect(ROLES.dark.surface).toBe(PALETTE.plum)
  expect(ROLES.light.surface).toBe(PALETTE.parchment)
  for (const ground of ['dark', 'light'] as const) {
    const roles = ROLES[ground]
    for (const role of ['accent', 'sub', 'faint', 'pass', 'warn', 'fail'] as const) expect(contrast(roles[role], roles.surface)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(roles.codeInk, roles.codeFill)).toBeGreaterThanOrEqual(4.5)
    // The brand's success and warning are used as they are wherever they reach 4.5:1.
    if (contrast(PALETTE.success, roles.surface) >= 4.5) expect(roles.pass).toBe(PALETTE.success)
    if (contrast(PALETTE.warning, roles.surface) >= 4.5) expect(roles.warn).toBe(PALETTE.warning)
  }
  expect(ROLES.dark.pass).toBe(PALETTE.success)
  expect(ROLES.dark.warn).toBe(PALETTE.warning)
  expect(backgroundOf({ ASTEROW_THEME: 'light' })).toBe('light')
  expect(backgroundOf({ COLORFGBG: '0;15' })).toBe('light')
  expect(backgroundOf({ COLORFGBG: '15;0' })).toBe('dark')
  expect(backgroundOf({})).toBe(null)
  expect(parseBackgroundReply('\x1b]11;rgb:f4f4/eeee/e7e7\x1b\\')).toBe('light')
  expect(parseBackgroundReply('\x1b]11;rgb:1717/1414/2121\x07')).toBe('dark')
})

// ---------- ISC-190 ----------

test('ISC-190: running, done, failed, asks and warning each carry their own glyph or word, so a colourless screen tells them apart', () => {
  let out = ''
  const ui = createRenderer({ write: (text) => (out += text), color: false, width: 80, live: false })
  const call = (id: string, name: string) => ({ id, name, arguments: {} })
  ui.handle({ type: 'step', phase: 'begin', call: call('1', 'read'), target: 'a.ts' })
  ui.handle({ type: 'step', phase: 'end', call: call('1', 'read'), target: 'a.ts', ok: true, summary: '3 lines', preview: '', durationMs: 1 })
  ui.handle({ type: 'step', phase: 'begin', call: call('2', 'bash'), target: 'bun test' })
  ui.handle({ type: 'step', phase: 'end', call: call('2', 'bash'), target: 'bun test', ok: true, summary: 'exit 1', preview: 'x', durationMs: 1 })
  ui.handle({ type: 'note', level: 'warn', text: 'Context is nearly full.' })
  ui.handle({ type: 'confirm', request: { kind: 'bash', tool: 'bash', target: 'make', preview: 'make', risk: 'normal', grantKey: 'bash:make' } })
  const rows = out.split('\n')
  expect(rows.find((row) => row.includes('a.ts'))!.startsWith('●')).toBe(true)
  expect(rows.find((row) => row.includes('bun test'))!.startsWith('✗')).toBe(true)
  expect(rows.find((row) => row.includes('nearly full'))!.startsWith('▲')).toBe(true)
  expect(out).toContain('Allow?')
  const live = createRenderer({ write: () => {}, color: false, width: 80, live: true })
  live.handle({ type: 'step', phase: 'begin', call: call('3', 'grep'), target: 'x' })
  expect(live.activity({ columns: 80, rows: 24 }).join('\n')).toMatch(/running/)
  live.handle({ type: 'step', phase: 'end', call: call('3', 'grep'), target: 'x', ok: true, summary: '', preview: '', durationMs: 1 })
})

// ---------- ISC-191 ----------

test('ISC-191: with ASCII only, the interface\x27s own characters are printable ASCII', () => {
  expect(unicodeOk({ LANG: 'en_US.UTF-8' })).toBe(true)
  expect(unicodeOk({ LANG: 'C' })).toBe(false)
  expect(unicodeOk({ LC_ALL: 'en_US.ISO8859-1', LANG: 'en_US.UTF-8' })).toBe(false)
  expect(unicodeOk({ TERM: 'linux', LANG: 'en_US.UTF-8' })).toBe(false)
  expect(unicodeOk({ ASTEROW_ASCII: '1', LANG: 'en_US.UTF-8' })).toBe(false)
  let out = ''
  const theme = createTheme({ depth: 'none', background: 'dark', unicode: false })
  const ui = createRenderer({ write: (text) => (out += text), theme, width: 60, live: true })
  ui.handle({ ...START, model: 'plain-model' })
  ui.handle({ type: 'step', phase: 'begin', call: { id: '1', name: 'read', arguments: {} }, target: 'a.ts' })
  out += ui.activity({ columns: 60, rows: 24 }).join('\n')
  ui.handle({ type: 'step', phase: 'end', call: { id: '1', name: 'read', arguments: {} }, target: 'a.ts', ok: false, summary: 'missing', preview: 'missing', durationMs: 1 })
  ui.handle({ type: 'text', delta: 'Working on it.\n' })
  ui.handle({ type: 'note', level: 'warn', text: 'A warning.' })
  ui.handle({ type: 'confirm', request: { kind: 'bash', tool: 'bash', target: 'make', preview: 'make', risk: 'danger', grantKey: null } })
  out += ui.activity({ columns: 60, rows: 24 }).join('\n')
  ui.answered('once')
  ui.handle({ type: 'error', message: 'It broke', hint: 'Try again' })
  ui.handle({ type: 'done', report: { ...REPORT, check: { status: 'failed', command: 'bun test', exitCode: 1, lastLine: '1 fail' } } })
  out += ui.help([{ name: '/help', summary: 'list the commands' }])
  const bare = out.replace(/\x1b\[[?0-9;]*[A-Za-z]/g, '')
  expect(bare).toMatch(/^[\x20-\x7e\n\r]*$/)
})

// ---------- ISC-192 ----------

test('ISC-192: the start screen is wide, compact or one line by the room its rows need, and each shows the folder, the model and the mode', () => {
  const at = (columns: number) => {
    let out = ''
    createRenderer({ write: (text) => (out += text), color: false, width: columns, live: true }).handle({ ...START, workspace: '/work/app', mode: 'plan' })
    return out.replace(/\x1b\[[?0-9;]*[A-Za-z]/g, '').split(/\r?\n/).filter((row) => row.trim() !== '')
  }
  const wide = at(80)
  expect(wide[0]).toContain('▄')
  expect(wide.join('\n')).toContain('Asterow Workbench')
  const compact = at(46)
  expect(compact.join('\n')).not.toContain('▄')
  expect(compact.join('\n')).toContain('Asterow Workbench')
  const one = at(24)
  expect(one).toHaveLength(1)
  for (const rows of [wide, compact, one]) {
    const text = rows.join('\n')
    expect(text).toContain('plan')
    expect(text).toMatch(/app/)
    expect(text).toMatch(/Q4_K_M|…/)
    for (const row of rows) expect(width(row)).toBeLessThan(rows === wide ? 80 : rows === compact ? 46 : 24)
  }
})

// ---------- ISC-193 to ISC-195: the real CLI in a pseudo-terminal ----------

const call = (name: string, args: Record<string, unknown>): FixtureStep => ({ reply: { toolCalls: [{ name, arguments: args }] } })

async function open(steps: FixtureStep[], cols: number, rows = 24, args: string[] = []): Promise<Pty> {
  const project = scratchProject({ steps })
  const pty = await startPty({ cwd: project.repo, env: project.env, cols, rows, args: ['--no-sandbox', ...args] })
  cleanup.push(async () => {
    await pty.close()
    rmSync(dirname(project.repo), { recursive: true, force: true })
  })
  await pty.waitFor((text) => text.includes('Asterow') || text.includes('ask'), 20_000, 'the start screen')
  await pty.idle()
  return pty
}

const RULE = /^[─-]{8,}$/
const count = (rows: string[], test: (row: string) => boolean) => rows.filter(test).length

test('ISC-193: at 24, 40, 80 and 120 columns nothing the interface prints needs the terminal to wrap it', async () => {
  for (const cols of [24, 40, 80, 120]) {
    const pty = await open(
      [
        call('read', { file_path: 'src/stats.ts' }),
        call('edit', { file_path: 'src/stats.ts', old_string: '(values.length - 1)', new_string: 'values.length' }),
        call('bash', { command: 'bun test' }),
        { reply: { text: 'Fixed the average: it divided by one less than the count, and `bun test` passes now.' } },
      ],
      cols,
    )
    await pty.send('/')
    await pty.waitFor((text) => text.includes('/help'), 20_000, 'the command picker')
    expect(pty.wrapped()).toBe(0)
    await pty.send('\x1b')
    await pty.send('\x15fix the average please')
    await pty.send('\r')
    await pty.waitFor((text) => text.includes('Allow?') || text.includes('y/'), 20_000, 'the approval card')
    await Bun.sleep(350)
    expect(pty.wrapped()).toBe(0)
    await pty.send('y')
    await pty.waitFor((text) => /allow/.test(text), 20_000, 'the edit approved')
    await Bun.sleep(350)
    await pty.send('y')
    await pty.waitFor((text) => /Done|Stopped/.test(text), 30_000, 'the report')
    await pty.idle(300)
    expect(pty.wrapped()).toBe(0)
    for (const row of pty.lines()) expect(width(row)).toBeLessThanOrEqual(cols)
    await pty.close()
  }
}, 240_000)

test('ISC-194: resizing while typing redraws only the live area: scrollback unchanged, no row twice, the draft and its caret on screen', async () => {
  const pty = await open([], 80)
  await pty.send('first line of the draft')
  await pty.send('\n')
  await pty.send('second line that is long enough to need wrapping when the terminal gets narrow')
  await pty.send('\x1b[D\x1b[D\x1b[D')
  await pty.idle()
  const above = (rows: string[]) => rows.slice(0, rows.findIndex((row) => RULE.test(row.trim()))).filter((row) => row.trim() !== '')
  const before = above(pty.logical())
  for (const [cols, rows] of [[40, 24], [120, 30], [24, 20], [80, 24]] as const) {
    await pty.resize(cols, rows)
    await pty.idle(200)
    const logical = pty.logical()
    expect(count(logical, (row) => RULE.test(row.trim()))).toBe(1)
    expect(above(logical)).toEqual(before)
    const screen = pty.screen().join('')
    expect(screen.replace(/\s+/g, '')).toContain('secondlinethatislongenoughtoneedwrappingwhentheterminalgetsnarrow'.slice(0, 40))
    expect(pty.inverse()).toHaveLength(1)
  }
}, 60_000)

test('ISC-194: resizing while a reply streams and while an approval waits leaves one live area, the reply once and the card once', async () => {
  const pty = await open(
    [
      { reply: { chunks: ['The test fails because ', 'average divides by one ', 'less than the number of values. ', 'I will run the tests to see it.'], chunkDelayMs: 300, toolCalls: [{ name: 'bash', arguments: { command: 'bun test' } }] } },
      { reply: { text: 'All done.' } },
    ],
    80,
  )
  await pty.send('look at it\r')
  await pty.waitFor((text) => text.includes('average divides'), 8000, 'the reply streaming')
  await pty.resize(44, 24)
  await pty.waitFor((text) => text.includes('Allow?') || text.includes('y/'), 10_000, 'the card')
  await Bun.sleep(350)
  for (const [cols, rows] of [[30, 24], [100, 24]] as const) {
    await pty.resize(cols, rows)
    await pty.idle(200)
    const logical = pty.logical()
    expect(count(logical, (row) => RULE.test(row.trim()))).toBe(1)
    expect(count(logical, (row) => row.includes('Allow?'))).toBe(1)
    expect(count(logical, (row) => row.includes('less than the number of values.'))).toBe(1)
  }
  await pty.send('n')
  await pty.idle()
  await pty.send('\r')
  await pty.waitFor((text) => /Done|Stopped/.test(text), 10_000, 'the report')
}, 60_000)

test('ISC-195: a reply row printed after a resize is wrapped to the new width', async () => {
  const words = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen'
  const pty = await open([{ reply: { chunks: [`${words}\n`, `${words}\n`, `${words}\n`, `${words}\nend.`], chunkDelayMs: 400 } }], 100)
  await pty.send('talk\r')
  await pty.waitFor((text) => text.includes('seventeen'), 8000, 'the first row')
  await pty.resize(50, 24)
  await pty.waitFor((text) => text.includes('end.'), 8000, 'the end of the reply')
  await pty.idle(300)
  const logical = pty.logical()
  const first = logical.findIndex((row) => row.includes('seventeen'))
  const after = logical.slice(first + 1, logical.findIndex((row) => RULE.test(row.trim())))
  const printed = after.filter((row) => /\b(one|two|three|seventeen|end)\b/.test(row))
  expect(printed.length).toBeGreaterThan(3)
  for (const row of printed) expect(width(row.trimEnd())).toBeLessThan(50)
}, 30_000)

test('ISC-187: clipping coloured text counts only what shows, never splits a colour code, and closes a colour it cut', () => {
  const styled = `\x1b[38;2;1;2;3mhello world\x1b[39m and more`
  for (let max = 2; max <= 21; max++) {
    const cut = clip(styled, max)
    expect(width(cut)).toBeLessThanOrEqual(max)
    expect(cut.replace(/\x1b\[[0-9;]*m/g, '')).not.toContain('\x1b')
    if (max < 12 && cut.includes('\x1b[38')) expect(cut).toContain('\x1b[0m')
  }
  expect(width(clip(styled, 8))).toBe(8)
  expect(clip(styled, 30)).toBe(styled)
})
