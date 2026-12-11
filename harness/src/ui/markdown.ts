// Model text, a line at a time: fenced code, inline code, bold and headings. Everything else prints as written.
import { graphemes, type Piece, sanitize, width, wrapPieces } from './sanitize.ts'
import type { Theme } from './theme.ts'

type Tag = 'bold' | 'code'

// Rows are at most `columns` wide when it is given; 0 leaves long lines to the terminal. A function is read at every
// line, so rows printed after the terminal is resized take its new width.
export function createMarkdownStream(theme: Theme, columns: number | (() => number) = 0): { push(delta: string): string; end(): string } {
  const room = (): number => (typeof columns === 'function' ? columns() : columns)
  let pending = ''
  // The marker that opened the fence we are in.
  let fence: string | null = null

  function inline(text: string, base: Tag | undefined): Piece<Tag>[] {
    const pieces: Piece<Tag>[] = []
    let from = 0
    for (const found of text.matchAll(/(`{1,2})(?!`)(.+?)\1(?!`)|\*\*(?=\S)(.+?)(?<=\S)\*\*/g)) {
      if (found.index > from) pieces.push({ text: text.slice(from, found.index), tag: base })
      if (found[2] !== undefined) pieces.push({ text: found[2], tag: 'code' })
      else pieces.push(...inline(found[3]!, 'bold'))
      from = found.index + found[0].length
    }
    if (from < text.length) pieces.push({ text: text.slice(from), tag: base })
    return pieces
  }

  function paint(row: Piece<Tag>[]): string {
    return row.map((piece) => (piece.tag === 'code' ? theme.code(piece.text) : piece.tag === 'bold' ? theme.bold(piece.text) : piece.text)).join('')
  }

  function prose(text: string): string[] {
    let pieces: Piece<Tag>[] = [{ text, tag: undefined }]
    if (theme.color) {
      const heading = /^ {0,3}#{1,6} +(.*?)(?: +#+)? *$/.exec(text)
      pieces = heading ? inline(heading[1]!, 'bold') : inline(text, undefined)
    }
    const max = room()
    if (!max) return [paint(pieces)]
    const lead = /^ *(?:[-*+] +|\d+[.)] +)?/.exec(text)?.[0].length ?? 0
    return wrapPieces(pieces, max, lead).map(paint)
  }

  function code(text: string): string[] {
    if (!theme.color) return [text]
    const flat = text.replaceAll('\t', '  ')
    const max = room()
    const rows = max ? cut(flat, max - 2) : [flat]
    return rows.map((row) => `${theme.line(theme.glyph.gutter)} ${row}`.trimEnd())
  }

  function line(raw: string): string[] {
    const text = sanitize(raw)
    const marker = /^ {0,3}(`{3,}(?!.*`)|~{3,})/.exec(text)?.[1]
    if (fence === null) {
      if (!marker) return prose(text)
      fence = marker
      return theme.color ? [] : [text]
    }
    if (marker && marker[0] === fence[0] && marker.length >= fence.length && text.trim() === marker) {
      fence = null
      return theme.color ? [] : [text]
    }
    return code(text)
  }

  const print = (rows: string[]): string => rows.map((row) => `${row}\n`).join('')

  return {
    push(delta) {
      const lines = (pending + delta).split('\n')
      pending = lines.pop() ?? ''
      return print(lines.flatMap(line))
    },
    end() {
      const rest = pending === '' ? '' : print(line(pending))
      pending = ''
      fence = null
      return rest
    },
  }
}

function cut(text: string, max: number): string[] {
  const rows: string[] = []
  let row = ''
  for (const char of graphemes(text)) {
    if (row !== '' && width(row + char) > max) {
      rows.push(row)
      row = ''
    }
    row += char
  }
  rows.push(row)
  return rows
}
