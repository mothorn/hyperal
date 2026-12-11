// What the terminal can show: how many colours, whether Unicode, and whether its background is dark or light.
// Everything here reads the environment it is given, so tests can ask about any terminal.

export type Depth = 'none' | '16' | '256' | '24bit'
export type Background = 'dark' | 'light'

export interface TermInfo {
  depth: Depth
  unicode: boolean
  // null when nothing says, so the interactive prompt may ask the terminal itself (OSC 11).
  background: Background | null
}

type Env = Record<string, string | undefined>

const LIMITED = new Set(['linux', 'vt100', 'vt102', 'vt220', 'dumb', 'cons25', 'ansi'])

// NO_COLOR (no-color.org) wins unless FORCE_COLOR asks for a depth; then COLORTERM, the terminal program and TERM decide.
export function colorDepth(env: Env, isTTY: boolean): Depth {
  const force = env.FORCE_COLOR
  if (force !== undefined) {
    if (force === '0' || force === 'false') return 'none'
    if (force === '2') return '256'
    if (force === '3') return '24bit'
    if (force === '' || force === '1' || force === 'true') return '16'
  }
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return 'none'
  if (!isTTY) return 'none'
  const term = (env.TERM ?? '').toLowerCase()
  if (term === 'dumb') return 'none'
  const colorterm = (env.COLORTERM ?? '').toLowerCase()
  if (colorterm === 'truecolor' || colorterm === '24bit') return '24bit'
  if (/-direct$|truecolor/.test(term)) return '24bit'
  if (['iTerm.app', 'WezTerm', 'ghostty', 'vscode'].includes(env.TERM_PROGRAM ?? '')) return '24bit'
  if (term.includes('256') || env.TERM_PROGRAM === 'Apple_Terminal') return '256'
  return '16'
}

export function unicodeOk(env: Env): boolean {
  const ascii = (env.ASTEROW_ASCII ?? '').toLowerCase()
  if (ascii === '1' || ascii === 'true') return false
  if (LIMITED.has((env.TERM ?? '').toLowerCase())) return false
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || ''
  return locale === '' || /utf-?8/i.test(locale)
}

// ASTEROW_THEME first, then COLORFGBG ("15;0": the last field is the background's ANSI colour).
export function backgroundOf(env: Env): Background | null {
  const asked = (env.ASTEROW_THEME ?? '').toLowerCase()
  if (asked === 'dark' || asked === 'light') return asked
  const last = (env.COLORFGBG ?? '').split(';').pop() ?? ''
  if (!/^\d+$/.test(last)) return null
  const index = Number(last)
  return index === 7 || (index >= 9 && index <= 15) ? 'light' : 'dark'
}

export function detectTerm(env: Env, isTTY: boolean): TermInfo {
  return { depth: colorDepth(env, isTTY), unicode: unicodeOk(env), background: backgroundOf(env) }
}

// The answer to OSC 11 ("\x1b]11;rgb:RRRR/GGGG/BBBB" ended by BEL or ST): light when its luminance is over half.
export function parseBackgroundReply(reply: string): Background | null {
  const found = /\]11;rgba?:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})/i.exec(reply)
  if (!found) return null
  const [r, g, b] = found.slice(1, 4).map((hex) => Number.parseInt(hex, 16) / (16 ** hex.length - 1)) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.5 ? 'light' : 'dark'
}
