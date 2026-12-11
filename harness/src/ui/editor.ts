// The draft at the prompt: text of any number of lines, a caret, pasted blocks kept whole behind a short token, and the
// workspace's earlier prompts on Up and Down. Pure state: the interactive app feeds it keys and draws its rows.
import { graphemes, width } from './sanitize.ts'

// A paste longer than this many lines or characters shows as one token and is sent in full.
export const PASTE_LINES = 3
export const PASTE_CHARS = 800
const TOKEN = /\[Pasted text #(\d+) \+(\d+) lines?\]/g

export interface Editor {
  readonly text: string
  readonly caret: number
  set(text: string, caret?: number): void
  insert(text: string): void
  paste(text: string): void
  backspace(word?: boolean): void
  remove(): void
  left(word?: boolean): void
  right(word?: boolean): void
  home(): void
  end(): void
  // Move a line up or down inside the draft; false when the caret is already on the first or last line.
  up(): boolean
  down(): boolean
  killBefore(): void
  killAfter(): void
  clear(): void
  // The draft as it is sent: every paste token replaced by what was pasted.
  expanded(): string
  // An earlier prompt; false when there is none further back or forward.
  older(): boolean
  newer(): boolean
  remember(text: string): void
}

const boundaries = (text: string): number[] => {
  const out = [0]
  let at = 0
  for (const part of graphemes(text)) out.push((at += part.length))
  return out
}

export function createEditor(history: string[] = []): Editor {
  let text = ''
  let caret = 0
  let pastes = new Map<number, string>()
  let pasteCount = 0
  const past = [...history]
  // Where in `past` Up has taken us: past.length is the draft being written.
  let at = past.length
  let unsent = ''

  const lineStart = (pos: number) => text.lastIndexOf('\n', pos - 1) + 1
  const lineEnd = (pos: number) => {
    const found = text.indexOf('\n', pos)
    return found < 0 ? text.length : found
  }
  const previous = (pos: number) => {
    const marks = boundaries(text)
    return [...marks].reverse().find((mark) => mark < pos) ?? 0
  }
  const next = (pos: number) => boundaries(text).find((mark) => mark > pos) ?? text.length
  const isWord = (char: string) => /[\p{L}\p{N}_]/u.test(char)

  function wordLeft(pos: number): number {
    let p = pos
    while (p > 0 && !isWord(text[p - 1]!)) p = previous(p)
    while (p > 0 && isWord(text[p - 1]!)) p = previous(p)
    return p
  }
  function wordRight(pos: number): number {
    let p = pos
    while (p < text.length && !isWord(text[p]!)) p = next(p)
    while (p < text.length && isWord(text[p]!)) p = next(p)
    return p
  }

  // A paste token behind the caret goes in one press.
  function tokenBefore(pos: number): number | null {
    for (const found of text.slice(0, pos).matchAll(TOKEN)) if (found.index + found[0].length === pos) return found.index
    return null
  }

  function column(pos: number): number {
    return width(text.slice(lineStart(pos), pos))
  }

  function atColumn(start: number, wanted: number): number {
    const end = lineEnd(start)
    let pos = start
    while (pos < end) {
      const step = next(pos)
      if (width(text.slice(start, step)) > wanted) break
      pos = step
    }
    return pos
  }

  const editor: Editor = {
    get text() {
      return text
    },
    get caret() {
      return caret
    },
    set(value, to) {
      text = value
      caret = Math.max(0, Math.min(value.length, to ?? value.length))
    },
    insert(value) {
      text = text.slice(0, caret) + value + text.slice(caret)
      caret += value.length
    },
    paste(value) {
      const clean = value.replace(/\r\n?/g, '\n')
      const lines = clean.split('\n').length
      if (lines <= PASTE_LINES && clean.length <= PASTE_CHARS) return editor.insert(clean)
      pastes.set(++pasteCount, clean)
      editor.insert(`[Pasted text #${pasteCount} +${lines} line${lines === 1 ? '' : 's'}]`)
    },
    backspace(word) {
      if (caret === 0) return
      const token = tokenBefore(caret)
      const from = token ?? (word ? wordLeft(caret) : previous(caret))
      text = text.slice(0, from) + text.slice(caret)
      caret = from
    },
    remove() {
      if (caret >= text.length) return
      text = text.slice(0, caret) + text.slice(next(caret))
    },
    left(word) {
      caret = word ? wordLeft(caret) : previous(caret)
    },
    right(word) {
      caret = word ? wordRight(caret) : next(caret)
    },
    home() {
      caret = lineStart(caret)
    },
    end() {
      caret = lineEnd(caret)
    },
    up() {
      const start = lineStart(caret)
      if (start === 0) return false
      caret = atColumn(lineStart(start - 1), column(caret))
      return true
    },
    down() {
      const end = lineEnd(caret)
      if (end >= text.length) return false
      caret = atColumn(end + 1, column(caret))
      return true
    },
    killBefore() {
      const start = lineStart(caret)
      const from = start === caret && caret > 0 ? caret - 1 : start
      text = text.slice(0, from) + text.slice(caret)
      caret = from
    },
    killAfter() {
      const end = lineEnd(caret)
      const to = end === caret && caret < text.length ? caret + 1 : end
      text = text.slice(0, caret) + text.slice(to)
    },
    clear() {
      text = ''
      caret = 0
      pastes = new Map()
      at = past.length
    },
    expanded() {
      return text.replace(TOKEN, (whole, id: string) => pastes.get(Number(id)) ?? whole)
    },
    older() {
      if (at === 0) return false
      if (at === past.length) unsent = text
      at--
      editor.set(past[at]!)
      return true
    },
    newer() {
      if (at >= past.length) return false
      at++
      editor.set(at === past.length ? unsent : past[at]!)
      return true
    },
    remember(value) {
      if (value.trim() !== '' && past[past.length - 1] !== value) past.push(value)
      at = past.length
      unsent = ''
    },
  }
  return editor
}

export interface DraftView {
  rows: string[]
  // The row and column of the caret among those rows.
  row: number
  col: number
}

// The draft as rows `space` columns wide, each line wrapped on its own; the caret's place is found in the same rows.
export function layoutDraft(text: string, caret: number, space: number): DraftView {
  const rows: string[] = []
  let row = 0
  let col = 0
  let offset = 0
  for (const line of text.split('\n')) {
    const parts = line === '' ? [''] : wrapHard(line, Math.max(1, space))
    let inLine = 0
    for (const [i, part] of parts.entries()) {
      const start = offset + inLine
      const stop = start + part.length
      const last = i === parts.length - 1
      if (caret >= start && (caret < stop || (last && caret === stop))) {
        row = rows.length
        col = width(text.slice(start, caret))
      }
      rows.push(part)
      inLine += part.length
    }
    offset += line.length + 1
  }
  return { rows, row, col }
}

// Wraps by width alone, keeping every character (spaces included), so a caret index maps onto exactly one row.
function wrapHard(line: string, space: number): string[] {
  const out: string[] = []
  let row = ''
  for (const part of graphemes(line)) {
    if (row !== '' && width(row + part) > space) {
      out.push(row)
      row = ''
    }
    row += part
  }
  out.push(row)
  return out
}

