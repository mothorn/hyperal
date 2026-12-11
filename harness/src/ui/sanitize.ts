// Text from the model, a tool or a file is made safe here before it is printed, then measured and cut to fit.

// CSI, OSC, the string sequences (DCS, SOS, PM, APC) and the short escapes, in their 7-bit and 8-bit forms.
const ESCAPES =
  /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b\]|\x9d)[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c\n]*(?:\x1b\\|\x9c)?|\x1b[ -/]*[0-~]/g
// What is left of C0 and C1 apart from tab and newline, and the bidi overrides that can reorder what a line shows.
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f‪-‮⁦-⁩]/g
const SGR = /\x1b\[[0-9;]*m/g
// Marks, joiners, variation selectors and Hangul vowels and finals that join the syllable before them take no column.
const NO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}\u1160-\u11ff\ud7b0-\ud7ff]$/u
// East Asian wide and fullwidth: Hangul, CJK, kana, fullwidth forms and the supplementary ideographic planes.
const DOUBLE_WIDTH =
  /^[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{16fe0}-\u{18d08}\u{1b000}-\u{1b2ff}\u{20000}-\u{3fffd}]$/u
const PICTURE = /\p{Extended_Pictographic}/u
const EMOJI = /\p{Emoji_Presentation}/u
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

// What a person reads as one character: a letter with its marks, a flag, an emoji built of several.
export function graphemes(text: string): string[] {
  if (PRINTABLE_ASCII.test(text)) return text.split('')
  return Array.from(segmenter.segment(text), (part) => part.segment)
}

// Columns one grapheme takes. An emoji sequence (joined, a flag, a keycap, a skin tone, or a picture asked for as emoji
// with U+FE0F) is one wide cell, as terminals draw it.
function clusterWidth(cluster: string): number {
  const chars = [...cluster]
  if (chars.length > 1) {
    if (/^\p{Regional_Indicator}{2}$/u.test(cluster)) return 2
    if (/\u20e3/.test(cluster) || (PICTURE.test(cluster) && /[\u200d\ufe0f\u{1f3fb}-\u{1f3ff}]/u.test(cluster))) return 2
  }
  const base = chars.find((char) => !NO_WIDTH.test(char))
  if (base === undefined) return 0
  return DOUBLE_WIDTH.test(base) || EMOJI.test(base) ? 2 : 1
}

export function sanitize(text: string): string {
  return text.replace(ESCAPES, '').replace(CONTROLS, '')
}

export function oneLine(text: string): string {
  return sanitize(text).replace(/\s+/g, ' ').trim()
}

export function firstLine(text: string): string {
  return oneLine(sanitize(text).trim().split('\n')[0] ?? '')
}

// Columns the text takes in a terminal. The theme's own colour codes count for nothing.
export function width(text: string): number {
  const bare = text.replace(SGR, '')
  if (PRINTABLE_ASCII.test(bare)) return bare.length
  let columns = 0
  for (const cluster of graphemes(bare)) columns += clusterWidth(cluster)
  return columns
}

// Text as the terminal takes it: the theme's colour codes (no width, never split) and whole graphemes.
function cells(text: string): { text: string; width: number }[] {
  const out: { text: string; width: number }[] = []
  let from = 0
  for (const found of text.matchAll(SGR)) {
    for (const cluster of graphemes(text.slice(from, found.index))) out.push({ text: cluster, width: clusterWidth(cluster) })
    out.push({ text: found[0], width: 0 })
    from = found.index + found[0].length
  }
  for (const cluster of graphemes(text.slice(from))) out.push({ text: cluster, width: clusterWidth(cluster) })
  return out
}

// The longest start of `text` that fits in `room` columns, whole graphemes only.
function head(text: string, room: number): string {
  let out = ''
  let used = 0
  for (const cell of cells(text)) {
    used += cell.width
    if (used > room) break
    out += cell.text
  }
  return out
}

// The longest end of `text` that fits in `room` columns, whole graphemes only.
function tail(text: string, room: number): string {
  const parts = cells(text)
  let used = 0
  let at = parts.length
  while (at > 0 && used + parts[at - 1]!.width <= room) used += parts[--at]!.width
  return parts.slice(at).map((cell) => cell.text).join('')
}

// A styled text that was cut may have left a colour open: the cut ends with a reset so it can't run on.
const closed = (cut: string): string => (cut.includes('\x1b[') ? `${cut}\x1b[0m` : cut)

// `more` marks the cut; the interface passes "..." where the terminal can't show "…".
export function clip(text: string, max: number, more = '…'): string {
  if (width(text) <= max) return text
  const mark = width(more) < max ? more : ''
  return max < 1 ? '' : `${closed(head(text, max - width(mark)))}${mark}`
}

// Keeps the end, for paths: the file name matters more than the folders before it.
export function clipStart(text: string, max: number, more = '…'): string {
  if (width(text) <= max) return text
  const mark = width(more) < max ? more : ''
  return max < 1 ? '' : `${mark}${closed(tail(text, max - width(mark)))}`
}

export interface Piece<T> {
  text: string
  tag: T | undefined
}

// Word wrap that keeps each piece's tag, so a caller can style the pieces after the rows are known.
// Rows after the first start with `indent` spaces. A word wider than a row is cut.
export function wrapPieces<T>(pieces: Piece<T>[], max: number, indent = 0): Piece<T>[][] {
  const hang = indent < max ? indent : 0
  const rows: Piece<T>[][] = []
  let row: Piece<T>[] = []
  let used = 0
  let words = 0
  let gap: Piece<T> | null = null
  const turn = (): void => {
    rows.push(row)
    row = hang ? [{ text: ' '.repeat(hang), tag: undefined }] : []
    used = hang
    words = 0
    gap = null
  }
  const tokens = pieces.flatMap((piece) => (piece.text.match(/ +|[^ ]+/g) ?? []).map((text) => ({ text, tag: piece.tag })))
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at]!
    if (token.text.startsWith(' ')) {
      if (words === 0 && rows.length === 0) {
        row.push(token)
        used += token.text.length
      } else gap = token
      continue
    }
    let word = width(token.text)
    for (let peek = at + 1; peek < tokens.length && !tokens[peek]!.text.startsWith(' '); peek++) word += width(tokens[peek]!.text)
    const glued = at > 0 && !tokens[at - 1]!.text.startsWith(' ')
    const space: Piece<T> | null = gap
    if (!glued && words > 0 && used + (space ? space.text.length : 0) + word > max) turn()
    else if (space) {
      row.push(space)
      used += space.text.length
    }
    gap = null
    let rest = token.text
    while (used + width(rest) > max && max > hang) {
      const fits = head(rest, max - used)
      if (fits === '' && used === hang) break
      if (fits) row.push({ text: fits, tag: token.tag })
      rest = rest.slice(fits.length)
      turn()
    }
    row.push({ text: rest, tag: token.tag })
    used += width(rest)
    words++
  }
  rows.push(row)
  return rows
}

export function wrap(text: string, max: number, indent = 0): string[] {
  return wrapPieces([{ text, tag: undefined }], max, indent).map((row) => row.map((piece) => piece.text).join(''))
}
