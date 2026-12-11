import { LIMITS } from '../limits.ts'
import { ToolError } from '../types.ts'
import type { ToolDef } from '../types.ts'
import { unifiedDiff } from '../util/diff.ts'
import { cutLine } from './bound.ts'
import { describeMissing, locate } from './paths.ts'
import { megabytes, readForChange, sameStamp, stampOf, writeTracked } from './tracker.ts'

interface Span {
  start: number
  end: number
}

const HINT_LINES = 12
const HINT_LINE_CHARS = 200
const NEAR_ENOUGH = 0.6
const SHOWN_MATCHES = 10

export const editTool: ToolDef = {
  schema: {
    name: 'edit',
    description: 'Replace old_string with new_string in a file you have read. old_string must match exactly one place, so include enough surrounding lines.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'File to change.' },
        old_string: { type: 'string', description: 'Exact text to replace, with its indentation.' },
        new_string: { type: 'string', description: 'The replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace every match.' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
  },
  readOnly: false,
  target: (args) => cutLine(String(args.file_path ?? ''), 120),
  async plan(args, ctx) {
    const at = locate(ctx.workspace, String(args.file_path ?? ''), { forWrite: true })
    const search = lf(String(args.old_string ?? ''))
    const replacement = lf(String(args.new_string ?? ''))
    if (search === '') throw new ToolError('old_string is empty. Give the text to replace, or use write to create a file.')
    if (search === replacement) throw new ToolError('old_string and new_string are the same, so there is nothing to change. Send the new text in new_string.')

    const current = readForChange(ctx, at)
    if (!current) throw new ToolError(`${describeMissing(at)} To create a file, use write.`)
    let source: string
    try {
      source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(current.bytes)
    } catch {
      throw new ToolError(`${at.rel} isn't UTF-8 text, so edit can't change it safely. Use bash for this file.`)
    }
    const view = lf(source)
    const spans = findSpans(view, search)
    if (spans.length === 0) throw new ToolError(missMessage(at.rel, view, search, replacement))
    if (spans.length > 1 && args.replace_all !== true) {
      const lines = spans.slice(0, SHOWN_MATCHES).map((span) => lineAt(view, span.start))
      const more = spans.length > SHOWN_MATCHES ? ` and ${spans.length - SHOWN_MATCHES} more` : ''
      throw new ToolError(`old_string matches ${spans.length} places in ${at.rel} (lines ${lines.join(', ')}${more}), so nothing changed. Add surrounding lines to pick one, or set replace_all to true.`)
    }

    const result = splice(source, view, spans, replacement)
    if (result.after === source) throw new ToolError(`That edit would leave ${at.rel} exactly as it is. Send the new text in new_string.`)
    if (Buffer.byteLength(result.after) > LIMITS.editMaxBytes) {
      throw new ToolError(`The edit would grow ${at.rel} past ${megabytes(LIMITS.editMaxBytes)}, the most the file tools write. Make a smaller change.`)
    }
    const diff = unifiedDiff(at.rel, view, result.view)
    const where = result.first === result.last ? `line ${result.first}` : `lines ${result.first}-${result.last}`
    return {
      permission: { kind: 'edit', tool: 'edit', target: at.rel, preview: diff.patch, risk: 'normal', grantKey: 'edit' },
      run: async () => {
        if (!sameStamp(stampOf(at.abs), current.stamp)) throw new ToolError(`${at.rel} changed while this edit was waiting. Read it again, then retry.`)
        await writeTracked(ctx, at, source, result.after)
        return {
          ok: true,
          content: spans.length === 1 ? `Edited ${at.rel}: ${where} changed.` : `Edited ${at.rel}: ${spans.length} replacements, ${where}.`,
          display: { target: at.rel, summary: `+${diff.added} -${diff.removed}`, preview: diff.patch },
        }
      },
    }
  },
}

const lf = (text: string) => text.replaceAll('\r\n', '\n')

// Typographic quotes, dashes and spaces as their keyboard forms, one character for one, so an offset found in
// the result is the same offset in the original.
const plain = (text: string) =>
  text
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/[  -   　]/g, ' ')

function countNewlines(text: string): number {
  let count = 0
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) count++
  return count
}

const lineAt = (text: string, offset: number) => countNewlines(text.slice(0, offset)) + 1

// The ladder: the exact text, then the same with typographic characters folded, then also ignoring blanks at
// line ends. The first rung that matches anywhere decides.
function findSpans(view: string, search: string): Span[] {
  const exact = exactSpans(view, search)
  if (exact.length > 0) return exact
  const folded = exactSpans(plain(view), plain(search))
  return folded.length > 0 ? folded : looseSpans(plain(view), plain(search))
}

function exactSpans(text: string, search: string): Span[] {
  const spans: Span[] = []
  for (let at = text.indexOf(search); at !== -1; at = text.indexOf(search, at + search.length)) spans.push({ start: at, end: at + search.length })
  return spans
}

function looseSpans(text: string, search: string): Span[] {
  if (search.trim() === '') return []
  const lines = search.split('\n')
  const lastLine = lines[lines.length - 1] ?? ''
  const body = lines.map((line) => line.trimEnd().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[ \\t]*\\n')
  const pattern = new RegExp(lastLine !== lastLine.trimEnd() ? `${body}(?=[ \\t]*$)` : body, 'gm')
  return [...text.matchAll(pattern)].map((match) => ({ start: match.index, end: match.index + match[0].length }))
}

// Puts the replacement into the file's own bytes: text outside the matches is untouched, and new line breaks
// take the ending of the lines they replace.
function splice(source: string, view: string, spans: Span[], replacement: string): { after: string; view: string; first: number; last: number } {
  const cuts: number[] = []
  if (source !== view) for (let at = source.indexOf('\r\n'); at !== -1; at = source.indexOf('\r\n', at + 2)) cuts.push(at - cuts.length)
  const toSource = (offset: number) => {
    let low = 0
    let high = cuts.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (cuts[mid]! < offset) low = mid + 1
      else high = mid
    }
    return offset + low
  }
  const mostlyCrlf = cuts.length > 0 && cuts.length * 2 >= countNewlines(view)
  const inner = countNewlines(replacement)
  let after = ''
  let afterView = ''
  let sourceAt = 0
  let viewAt = 0
  let line = 1
  let first = 0
  let last = 0
  for (const span of spans) {
    const start = toSource(span.start)
    const end = toSource(span.end)
    const region = source.slice(start, end)
    const crlf = region.includes('\r\n') || (!region.includes('\n') && mostlyCrlf)
    const gap = view.slice(viewAt, span.start)
    after += source.slice(sourceAt, start) + (crlf ? replacement.replaceAll('\n', '\r\n') : replacement)
    afterView += gap + replacement
    line += countNewlines(gap)
    if (first === 0) first = line
    last = Math.max(line, line + inner - (replacement.endsWith('\n') ? 1 : 0))
    line += inner
    sourceAt = end
    viewAt = span.end
  }
  return { after: after + source.slice(sourceAt), view: afterView + view.slice(viewAt), first, last }
}

function missMessage(rel: string, view: string, search: string, replacement: string): string {
  if (search.split('\n').every((line) => line.trim() === '' || /^\s*\d+\t/.test(line))) {
    return `old_string isn't in ${rel}: it seems to carry the line numbers that read prints. Send the same text without the number and tab at the start of each line.`
  }
  const applied = /[\p{L}\p{N}]/u.test(replacement) ? plain(view).indexOf(plain(replacement)) : -1
  if (applied !== -1) {
    return `old_string isn't in ${rel}, but new_string is, at line ${lineAt(view, applied)}: this edit looks already applied. Read the file before changing it again.`
  }
  const near = closestLines(view, search)
  if (near === null) return `old_string isn't in ${rel}, so nothing changed. Read the file again and copy the text to replace exactly.`
  return `old_string isn't in ${rel}, so nothing changed. The closest lines:\n${near}\nCopy the text to replace from these lines exactly.`
}

// Where old_string most likely meant: its lines vote, ignoring spacing, for the file line the block would start
// on. When fewer than half agree, the file line most like its first worded line stands in.
function closestLines(view: string, search: string): string | null {
  const key = (line: string) => plain(line).replace(/\s+/g, ' ').trim()
  const worded = (text: string) => /[\p{L}\p{N}]/u.test(text)
  const lines = view.split('\n')
  const keys = lines.map(key)
  const wanted = search.split('\n').map(key)

  const places = new Map<string, number[]>()
  keys.forEach((text, index) => {
    if (!worded(text)) return
    const found = places.get(text)
    if (found) found.push(index)
    else places.set(text, [index])
  })
  const votes = new Map<number, number>()
  let voters = 0
  wanted.forEach((text, offset) => {
    if (!worded(text)) return
    voters++
    for (const index of places.get(text) ?? []) votes.set(index - offset, (votes.get(index - offset) ?? 0) + 1)
  })
  let from = 0
  let best = 0
  for (const [start, count] of votes) {
    if (count > best || (count === best && start < from)) {
      from = start
      best = count
    }
  }

  if (best === 0 || best * 2 < voters) {
    const probeAt = wanted.findIndex(worded)
    const probe = wanted[probeAt]
    if (probe === undefined) return null
    let top = -1
    let score = NEAR_ENOUGH
    keys.forEach((text, index) => {
      const likeness = similarity(text, probe)
      if (likeness > score) {
        top = index
        score = likeness
      }
    })
    if (top === -1) return null
    from = top - probeAt
  }
  from = Math.max(0, from)
  return lines
    .slice(from, Math.min(from + wanted.length, from + HINT_LINES))
    .map((line, index) => `${from + index + 1}\t${cutLine(line, HINT_LINE_CHARS)}`)
    .join('\n')
}

// Shared letter pairs over all letter pairs (Dice), 0 to 1.
function similarity(a: string, b: string): number {
  if (a === b) return 1
  const pairs = a.length + b.length - 2
  if (a.length < 2 || b.length < 2 || (2 * (Math.min(a.length, b.length) - 1)) / pairs <= NEAR_ENOUGH) return 0
  const counts = new Map<string, number>()
  for (let i = 0; i < a.length - 1; i++) counts.set(a.slice(i, i + 2), (counts.get(a.slice(i, i + 2)) ?? 0) + 1)
  let shared = 0
  for (let i = 0; i < b.length - 1; i++) {
    const left = counts.get(b.slice(i, i + 2)) ?? 0
    if (left > 0) {
      counts.set(b.slice(i, i + 2), left - 1)
      shared++
    }
  }
  return (2 * shared) / pairs
}
