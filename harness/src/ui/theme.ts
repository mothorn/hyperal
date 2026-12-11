// Asterow's look in a terminal: the palette, chosen per background and checked for contrast, at whatever colour depth
// the terminal has, and the glyphs, in Unicode or plain ASCII.
import { BANNER } from './banner.generated.ts'
import { width } from './sanitize.ts'
import { detectTerm, type Background, type Depth } from './term.ts'

// The brand's own six colours (harness/brand/README.md).
export const PALETTE = {
  aubergine: '#4E3A70',
  parchment: '#F4EEE7',
  plum: '#171421',
  lavender: '#C3B2EF',
  success: '#A8D9C2',
  warning: '#F4CB85',
} as const

export type Role = 'accent' | 'sub' | 'faint' | 'line' | 'pass' | 'warn' | 'fail' | 'codeInk' | 'codeFill'

// Each role on each surface. Text roles reach 4.5:1 against the surface (test/f11.term.test.ts measures them); the line
// colour is only for borders. Success and warning are the brand's own where they reach it, darker kin where they don't.
export const ROLES: Record<Background, Record<Role, string> & { surface: string }> = {
  dark: {
    surface: PALETTE.plum,
    accent: PALETTE.lavender,
    sub: '#B8B1C6',
    faint: '#968FA6',
    line: '#5B4C7A',
    pass: PALETTE.success,
    warn: PALETTE.warning,
    fail: '#F2A7A0',
    codeInk: '#E8E2F4',
    codeFill: '#2A2438',
  },
  light: {
    surface: PALETTE.parchment,
    accent: PALETTE.aubergine,
    sub: '#5A5266',
    faint: '#6B6478',
    line: '#C9BFD9',
    pass: '#2E6A4F',
    warn: '#7A4F0E',
    fail: '#A8323E',
    codeInk: '#2A2438',
    codeFill: '#E8E0EF',
  },
}

// With 16 colours the roles take the terminal's own: they follow its theme, so they read on it by construction.
const ANSI16: Record<Background, Record<Role, string>> = {
  dark: { accent: '95', sub: '37', faint: '90', line: '90', pass: '32', warn: '33', fail: '31', codeInk: '36', codeFill: '' },
  light: { accent: '35', sub: '90', faint: '90', line: '37', pass: '32', warn: '33', fail: '31', codeInk: '36', codeFill: '' },
}

export interface Glyphs {
  speak: string
  done: string
  fail: string
  warn: string
  hollow: string
  spin: readonly string[]
  caret: string
  prompt: string
  pointer: string
  gutter: string
  more: string
  sep: string
  box: { tl: string; tr: string; bl: string; br: string; h: string; v: string }
}

export const UNICODE_GLYPHS: Glyphs = {
  speak: '∩',
  done: '●',
  fail: '✗',
  warn: '▲',
  hollow: '○',
  spin: ['◐', '◓', '◑', '◒'],
  caret: '▌',
  prompt: '›',
  pointer: '›',
  gutter: '│',
  more: '…',
  sep: ' · ',
  box: { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '─', v: '│' },
}

export const ASCII_GLYPHS: Glyphs = {
  speak: '*',
  done: '+',
  fail: 'x',
  warn: '!',
  hollow: 'o',
  spin: ['-', '\\', '|', '/'],
  caret: '_',
  prompt: '>',
  pointer: '>',
  gutter: '|',
  more: '...',
  sep: ' - ',
  box: { tl: '+', tr: '+', bl: '+', br: '+', h: '-', v: '|' },
}

// Kept for code that only needs the Unicode set's spacing, like the report's separator width.
export const GLYPH = UNICODE_GLYPHS

export type Style = (text: string) => string

export interface Theme {
  color: boolean
  depth: Depth
  background: Background
  unicode: boolean
  glyph: Glyphs
  bold: Style
  sub: Style
  faint: Style
  line: Style
  accent: Style
  // A mode or switch that is on.
  on: Style
  // What is running now.
  live: Style
  fail: Style
  pass: Style
  warn: Style
  // A finished step.
  done: Style
  // The mark and the model's voice.
  mark: Style
  code: Style
  // A key the user can press: surface ink on the accent.
  key: Style
  // The caret inside a draft.
  caret: Style
  // The mark as rows of terminal cells, in its one ink.
  banner(size: 'wide' | 'small'): string[]
}

export interface ThemeOptions {
  depth: Depth
  background: Background
  unicode: boolean
}

function channels(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16)
  return [value >> 16, (value >> 8) & 255, value & 255]
}

// The nearest of the xterm 256-colour cube (16 to 231) and grey ramp (232 to 255).
export function to256(hex: string): number {
  const [r, g, b] = channels(hex)
  const steps = [0, 95, 135, 175, 215, 255]
  const near = (value: number) => steps.reduce((best, step, i) => (Math.abs(step - value) < Math.abs(steps[best]! - value) ? i : best), 0)
  const [ri, gi, bi] = [near(r), near(g), near(b)]
  const cube = 16 + 36 * ri + 6 * gi + bi
  const cubeDistance = (steps[ri]! - r) ** 2 + (steps[gi]! - g) ** 2 + (steps[bi]! - b) ** 2
  const level = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)))
  const grey = 8 + level * 10
  const greyDistance = (grey - r) ** 2 + (grey - g) ** 2 + (grey - b) ** 2
  return greyDistance < cubeDistance ? 232 + level : cube
}

// A style nested in another one closes with the same code, so the outer one is opened again behind it.
function style(open: string, close: string): Style {
  return (text) => (text === '' ? '' : `\x1b[${open}m${text.replaceAll(`\x1b[${close}m`, `\x1b[${close};${open}m`)}\x1b[${close}m`)
}

function inkCode(depth: Depth, background: Background, role: Role, ground: 'fg' | 'bg'): string {
  const hex = ROLES[background][role]
  const lead = ground === 'fg' ? '38' : '48'
  if (depth === '24bit') return `${lead};2;${channels(hex).join(';')}`
  if (depth === '256') return `${lead};5;${to256(hex)}`
  const code = ANSI16[background][role]
  if (code === '' || ground === 'fg') return code
  return String(Number(code) + 10)
}

const normal = (value: boolean | Partial<ThemeOptions>): ThemeOptions =>
  typeof value === 'boolean'
    ? { depth: value ? '24bit' : 'none', background: 'dark', unicode: true }
    : { depth: value.depth ?? 'none', background: value.background ?? 'dark', unicode: value.unicode ?? true }

export function createTheme(options: boolean | Partial<ThemeOptions>): Theme {
  const { depth, background, unicode } = normal(options)
  const color = depth !== 'none'
  const plain: Style = (text) => text
  const fg = (role: Role): Style => (color ? style(inkCode(depth, background, role, 'fg'), '39') : plain)
  const accent = fg('accent')
  const glyph = unicode ? UNICODE_GLYPHS : ASCII_GLYPHS
  const surface = (): string => {
    if (depth === '24bit') return `38;2;${channels(ROLES[background].surface).join(';')}`
    if (depth === '256') return `38;5;${to256(ROLES[background].surface)}`
    return background === 'dark' ? '30' : '97'
  }
  const code = !color ? plain : depth === '16' ? fg('codeInk') : style(`${inkCode(depth, background, 'codeInk', 'fg')};${inkCode(depth, background, 'codeFill', 'bg')}`, '39;49')
  return {
    color,
    depth,
    background,
    unicode,
    glyph,
    bold: color ? style('1', '22') : plain,
    sub: fg('sub'),
    faint: fg('faint'),
    line: fg('line'),
    accent,
    on: accent,
    live: accent,
    fail: fg('fail'),
    pass: fg('pass'),
    warn: fg('warn'),
    done: fg('sub'),
    mark: accent,
    code,
    key: color ? style(`${surface()};${inkCode(depth, background, 'accent', 'bg')}`, '39;49') : plain,
    caret: color ? style('7', '27') : plain,
    banner: (size) => (unicode ? BANNER[size].unicode : BANNER[size].ascii).map((row) => accent(row)),
  }
}

// The theme for one output stream: its colour depth and Unicode from the environment, the background when known.
export function themeFor(env: Record<string, string | undefined>, isTTY: boolean, background: Background | null = null): Theme {
  const term = detectTerm(env, isTTY)
  return createTheme({ depth: term.depth, background: background ?? term.background ?? 'dark', unicode: term.unicode })
}

// A card around rows that are already styled: rounded in Unicode, plain + - | in ASCII. Rows wider than `inner` columns
// are the caller's to cut.
export function card(theme: Theme, rows: string[], inner: number): string {
  const { box } = theme.glyph
  const span = Math.max(inner, ...rows.map(width))
  const edge = theme.line(box.h.repeat(span + 2))
  const side = theme.line(box.v)
  return [`${theme.line(box.tl)}${edge}${theme.line(box.tr)}`, ...rows.map((row) => `${side} ${row}${' '.repeat(span - width(row))} ${side}`), `${theme.line(box.bl)}${edge}${theme.line(box.br)}`, ''].join('\n')
}
