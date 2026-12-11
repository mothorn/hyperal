import { afterEach, expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BANNER } from '../src/ui/banner.generated.ts'
import { createTheme, PALETTE, ROLES } from '../src/ui/theme.ts'

const here = import.meta.dir
const SCRIPT = join(here, '../scripts/make-banner.ts')
const STORED = join(here, '../src/ui/banner.generated.ts')
const SVG = join(here, '../brand/asterow-mark.svg')
// The banner script stays where the brand is drawn and is never committed (Aarav, 11 Dec): its tests run where it is.
const script: { generate(svg: string): string } | null = existsSync(SCRIPT) ? await import(SCRIPT) : null
const generate = (svg: string): string => script!.generate(svg)

const made: string[] = []

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// The harness folder alone, in a temporary place: the script, the banner and the mark, nothing from the project around it.
function mirror(banner: string, svg: string): { script: string; banner: string } {
  const root = mkdtempSync(join(tmpdir(), 'asterow-banner-'))
  made.push(root)
  mkdirSync(join(root, 'scripts'), { recursive: true })
  mkdirSync(join(root, 'src/ui'), { recursive: true })
  mkdirSync(join(root, 'brand'))
  copyFileSync(SCRIPT, join(root, 'scripts/make-banner.ts'))
  writeFileSync(join(root, 'src/ui/banner.generated.ts'), banner)
  writeFileSync(join(root, 'brand/asterow-mark.svg'), svg)
  return { script: join(root, 'scripts/make-banner.ts'), banner: join(root, 'src/ui/banner.generated.ts') }
}

function run(script: string, ...args: string[]): { code: number; text: string } {
  const result = Bun.spawnSync(['bun', script, ...args], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })
  return { code: result.exitCode, text: result.stdout.toString() + result.stderr.toString() }
}

// ---------- ISC-132 ----------

test.skipIf(!script)('ISC-132: make-banner --check exits 0 for the stored banner, which is what the script draws from harness/brand/asterow-mark.svg', () => {
  const check = run(SCRIPT, '--check')
  expect(check.code).toBe(0)
  expect(check.text).toContain('matches')
  expect(generate(readFileSync(SVG, 'utf8'))).toBe(readFileSync(STORED, 'utf8'))
})

test.skipIf(!script)('ISC-132: the script runs in a copy of harness/ alone, and --check exits 1 with how to redraw after a hand edit', () => {
  const svg = readFileSync(SVG, 'utf8')
  const stored = readFileSync(STORED, 'utf8')
  const clean = mirror(stored, svg)
  expect(run(clean.script, '--check').code).toBe(0)

  const edited = mirror(stored.replace('█', ' '), svg)
  const check = run(edited.script, '--check')
  expect(check.code).toBe(1)
  expect(check.text).toContain('make-banner.ts')

  const missing = mirror('', svg)
  rmSync(missing.banner)
  expect(run(missing.script, '--check').code).toBe(1)
})

test.skipIf(!script)('ISC-132: --check exits 1 when the mark changed after the banner was drawn, and drawing it again is deterministic', () => {
  const svg = readFileSync(SVG, 'utf8')
  const stored = readFileSync(STORED, 'utf8')
  const widened = svg.replace(/viewBox="[^"]*"/, 'viewBox="0 0 200 100"').replace(/M ([\d.]+) ([\d.]+)/, (_, x, y) => `M ${Number(x) - 40} ${y}`)
  const changed = mirror(stored, widened)
  expect(run(changed.script, '--check').code).toBe(1)
  expect(run(changed.script).code).toBe(0)
  expect(readFileSync(changed.banner, 'utf8')).toBe(generate(widened))
  expect(generate(svg)).toBe(generate(svg))
})

// ---------- ISC-180 ----------

test('ISC-180: the script draws a wide banner of 4 rows and a small one of 2, each with an ASCII twin of the same shape', () => {
  expect(BANNER.wide.unicode).toHaveLength(4)
  expect(BANNER.small.unicode).toHaveLength(2)
  for (const size of [BANNER.wide, BANNER.small]) {
    expect(size.ascii).toHaveLength(size.unicode.length)
    for (const [i, row] of size.unicode.entries()) {
      expect(row).toMatch(/^[ ▀▄█]+$/)
      expect(size.ascii[i]).toMatch(/^[ "_#]+$/)
      const shape = (text: string) => [...text].map((char) => (char === ' ' ? 0 : 1)).join('')
      expect(shape(size.ascii[i]!)).toBe(shape(row))
    }
  }
})

test('ISC-180: the wide banner is the mark: a crown rising to a point at the front, a doorway open at the bottom between two legs', () => {
  const rows = BANNER.wide.unicode
  const bottom = rows[rows.length - 1]!
  const inked = [...bottom].map((char) => char !== ' ')
  const runs = inked.reduce((count, on, i) => count + (on && !inked[i - 1] ? 1 : 0), 0)
  expect(runs).toBe(2)
  expect(rows[0]!.trim()).toMatch(/^▄+█$/)
  expect(readFileSync(SVG, 'utf8')).toMatch(/<path\b[^>]*fill="#4E3A70"/)
})

test('ISC-180: the banner is drawn in the one ink of the theme\x27s accent, and plain without colour', () => {
  const dark = createTheme({ depth: '24bit', background: 'dark', unicode: true })
  const light = createTheme({ depth: '24bit', background: 'light', unicode: true })
  const rgb = (hex: string) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)).join(';')
  expect(dark.banner('wide').join('')).toContain(`38;2;${rgb(PALETTE.lavender)}`)
  expect(light.banner('wide').join('')).toContain(`38;2;${rgb(PALETTE.aubergine)}`)
  expect(ROLES.dark.accent).toBe(PALETTE.lavender)
  expect(createTheme(false).banner('wide')).toEqual([...BANNER.wide.unicode])
  expect(createTheme({ depth: 'none', unicode: false }).banner('small')).toEqual([...BANNER.small.ascii])
})

// ---------- ISC-133 ----------

test('ISC-133: the theme\x27s brand colours are Asterow\x27s six, and the brand README lists the same', () => {
  expect(PALETTE).toEqual({ aubergine: '#4E3A70', parchment: '#F4EEE7', plum: '#171421', lavender: '#C3B2EF', success: '#A8D9C2', warning: '#F4CB85' })
  const readme = readFileSync(join(here, '../brand/README.md'), 'utf8')
  for (const hex of Object.values(PALETTE)) expect(readme).toContain(hex)
  expect(ROLES.light.accent).toBe(PALETTE.aubergine)
  expect(ROLES.dark.surface).toBe(PALETTE.plum)
})
