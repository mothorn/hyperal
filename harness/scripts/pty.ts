// Drives bin/asterow in a real pseudo-terminal (Bun.Terminal) and replays what it prints into xterm.js running headless,
// a terminal emulator that re-wraps rows on resize the way desktop terminals do. Tests read the emulator's screen and
// scrollback; `bun scripts/pty.ts` renders preview images of the layouts.
//
// A resize goes to the emulator first and then to the pseudo-terminal, which sends SIGWINCH: that is the order a real
// terminal window follows, re-wrapping its own rows before the program hears of the new size.
import { Terminal } from '@xterm/headless'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildSampleRepo } from './sample.ts'
import type { FixtureScript } from '../src/types.ts'

export const BIN = resolve(import.meta.dir, '..', 'bin', 'asterow')

export interface PtyOptions {
  args?: string[]
  cwd: string
  env?: Record<string, string | undefined>
  cols: number
  rows: number
  bin?: string
}

export interface Pty {
  send(text: string): Promise<void>
  resize(cols: number, rows: number): Promise<void>
  // Waits until `test` holds for everything printed so far (scrollback and screen), or throws with the screen.
  waitFor(test: (text: string) => boolean, ms?: number, what?: string): Promise<void>
  // Waits until the screen has stopped changing for `quiet` ms.
  idle(quiet?: number): Promise<void>
  screen(): string[]
  lines(): string[]
  // Rows joined where the terminal wrapped them: what was printed as one line is one entry.
  logical(): string[]
  // Rows the terminal had to wrap because they were wider than it.
  wrapped(): number
  // Cells drawn in reverse video on screen (the caret).
  inverse(): { x: number; y: number }[]
  html(title: string): string
  raw(): string
  exited: Promise<number>
  close(): Promise<number>
}

const BASE_ENV: Record<string, string> = { TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: 'en_US.UTF-8', ASTEROW_THEME: 'dark' }

export async function startPty(opts: PtyOptions): Promise<Pty> {
  const term = new Terminal({ cols: opts.cols, rows: opts.rows, scrollback: 10_000, allowProposedApi: true })
  const decoder = new TextDecoder()
  let raw = ''
  let chain: Promise<void> = Promise.resolve()
  let changedAt = Date.now()
  const env: Record<string, string | undefined> = { ...process.env, ...BASE_ENV, ...opts.env }
  for (const name of ['NO_COLOR', 'FORCE_COLOR', 'ASTEROW_FIXTURE', 'HYPERAL_FIXTURE', 'HYPERAL_HOME', 'HYPERAL_FIXTURE_LOG']) if (!(opts.env && name in opts.env)) delete env[name]
  const proc = Bun.spawn([opts.bin ?? BIN, ...(opts.args ?? [])], {
    cwd: opts.cwd,
    env,
    terminal: {
      cols: opts.cols,
      rows: opts.rows,
      data(_terminal, data) {
        const text = decoder.decode(data, { stream: true })
        raw += text
        changedAt = Date.now()
        chain = chain.then(() => new Promise<void>((done) => term.write(text, done)))
      },
    },
  })
  const buffer = () => term.buffer.active
  const lineAt = (y: number) => buffer().getLine(y)?.translateToString(true) ?? ''
  const all = (): string[] => Array.from({ length: buffer().length }, (_, y) => lineAt(y))
  const screen = (): string[] => Array.from({ length: term.rows }, (_, y) => lineAt(buffer().baseY + y))

  const pty: Pty = {
    async send(text) {
      await chain
      changedAt = Date.now()
      proc.terminal!.write(text)
    },
    async resize(cols, rows) {
      await chain
      term.resize(cols, rows)
      changedAt = Date.now()
      proc.terminal!.resize(cols, rows)
    },
    async waitFor(test, ms = 8000, what = 'the expected text') {
      const until = Date.now() + ms
      for (;;) {
        await chain
        if (test(all().join('\n'))) return
        if (Date.now() > until) throw new Error(`Timed out waiting for ${what}. The screen:\n${screen().join('\n')}`)
        await Bun.sleep(20)
      }
    },
    async idle(quiet = 150) {
      for (;;) {
        await chain
        if (Date.now() - changedAt >= quiet) return
        await Bun.sleep(20)
      }
    },
    screen,
    lines: all,
    logical() {
      const out: string[] = []
      for (let y = 0; y < buffer().length; y++) {
        const line = buffer().getLine(y)
        const text = line?.translateToString(true) ?? ''
        if (line?.isWrapped && out.length) out[out.length - 1] += text
        else out.push(text)
      }
      return out
    },
    wrapped() {
      let count = 0
      for (let y = 0; y < buffer().length; y++) if (buffer().getLine(y)?.isWrapped) count++
      return count
    },
    inverse() {
      const found: { x: number; y: number }[] = []
      for (let y = 0; y < term.rows; y++) {
        const line = buffer().getLine(buffer().baseY + y)
        for (let x = 0; line && x < term.cols; x++) if (line.getCell(x)?.isInverse()) found.push({ x, y })
      }
      return found
    },
    raw: () => raw,
    html: (title) => toHtml(term, title),
    exited: proc.exited,
    async close() {
      if (proc.exitCode === null) proc.kill()
      const code = await proc.exited
      proc.terminal?.close()
      return code
    },
  }
  return pty
}

// The visible screen as HTML: one span per run of cells with the same colours, so a browser can draw what a person sees.
function toHtml(term: Terminal, title: string): string {
  const buffer = term.buffer.active
  const color = (mode: 'fg' | 'bg', cell: NonNullable<ReturnType<NonNullable<ReturnType<typeof buffer.getLine>>['getCell']>>): string | null => {
    const rgb = mode === 'fg' ? cell.isFgRGB() : cell.isBgRGB()
    const value = mode === 'fg' ? cell.getFgColor() : cell.getBgColor()
    const palette = mode === 'fg' ? cell.isFgPalette() : cell.isBgPalette()
    if (rgb) return `#${value.toString(16).padStart(6, '0')}`
    if (palette) return XTERM[value] ?? null
    return null
  }
  const rows: string[] = []
  for (let y = 0; y < term.rows; y++) {
    const line = buffer.getLine(buffer.baseY + y)
    let html = ''
    for (let x = 0; line && x < term.cols; x++) {
      const cell = line.getCell(x)
      if (!cell || cell.getWidth() === 0) continue
      let fg = color('fg', cell) ?? '#e6e1ef'
      let bg = color('bg', cell)
      if (cell.isInverse()) [fg, bg] = [bg ?? '#171421', fg]
      const text = (cell.getChars() || ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;')
      const style = `color:${fg};${bg ? `background:${bg};` : ''}${cell.isBold() ? 'font-weight:700;' : ''}${cell.getWidth() === 2 ? 'display:inline-block;width:2ch;' : ''}`
      html += `<span style="${style}">${text}</span>`
    }
    rows.push(html)
  }
  return `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="margin:0;background:#171421"><div style="padding:14px 18px;font:15px/1.25 Menlo,monospace;white-space:pre;color:#e6e1ef">${rows.join('\n')}</div></body>`
}

const XTERM: Record<number, string> = {
  0: '#000000', 1: '#cd3131', 2: '#0dbc79', 3: '#e5e510', 4: '#2472c8', 5: '#bc3fbc', 6: '#11a8cd', 7: '#e5e5e5',
  8: '#666666', 9: '#f14c4c', 10: '#23d18b', 11: '#f5f543', 12: '#3b8eea', 13: '#d670d6', 14: '#29b8db', 15: '#ffffff',
}
for (let i = 16; i < 232; i++) {
  const n = i - 16
  const step = (v: number) => (v === 0 ? 0 : 55 + v * 40)
  XTERM[i] = `#${[Math.floor(n / 36), Math.floor(n / 6) % 6, n % 6].map((v) => step(v).toString(16).padStart(2, '0')).join('')}`
}
for (let i = 232; i < 256; i++) XTERM[i] = `#${(8 + (i - 232) * 10).toString(16).padStart(2, '0').repeat(3)}`

// A sample repository and a home folder in a temporary place, with a scripted model.
export function scratchProject(fixture: FixtureScript): { repo: string; home: string; fixture: string; env: Record<string, string> } {
  const root = mkdtempSync(join(tmpdir(), 'asterow-pty-'))
  const repo = join(root, 'repo')
  const home = join(root, 'home')
  mkdirSync(repo)
  mkdirSync(home)
  buildSampleRepo(repo)
  const file = join(root, 'fixture.json')
  writeFileSync(file, JSON.stringify(fixture))
  return { repo, home, fixture: file, env: { ASTEROW_HOME: home, ASTEROW_FIXTURE: file } }
}
