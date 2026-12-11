import { readdirSync } from 'node:fs'
import { LIMITS, scale } from '../limits.ts'
import { ToolError } from '../types.ts'
import type { ToolContext, ToolDef, ToolOutcome } from '../types.ts'
import { boundText, cutLine } from './bound.ts'
import { describeMissing, isSecretPath, locate, statOrNull } from './paths.ts'
import type { Located } from './paths.ts'

const NOTICE_ROOM = 120
const SNIFF_BYTES = 8192

export const readTool: ToolDef = {
  schema: {
    name: 'read',
    description: `Read a file as numbered lines, ${LIMITS.readLines} per call. When more remain, the result gives the offset to continue from. A folder path lists its entries.`,
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'File path, relative to the workspace.' },
        offset: { type: 'integer', description: 'First line to return, starting at 1.' },
        limit: { type: 'integer', description: 'Number of lines to return.' },
      },
      required: ['file_path'],
    },
  },
  readOnly: true,
  target: (args) => cutLine(`${String(args.file_path ?? '')}${typeof args.offset === 'number' && args.offset > 1 ? `:${args.offset}` : ''}`, 120),
  async plan(args, ctx) {
    const at = locate(ctx.workspace, String(args.file_path ?? ''))
    const stat = statOrNull(at.abs)
    if (!stat) throw new ToolError(describeMissing(at))
    if (stat.isDirectory()) return { permission: null, run: async () => listFolder(at, ctx) }
    if (!stat.isFile()) throw new ToolError(`${at.rel} isn't a regular file, so read can't show it.`)
    const first = typeof args.offset === 'number' && args.offset > 1 ? args.offset : 1
    const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : LIMITS.readLines
    return {
      permission: isSecretPath(at.rel) ? { kind: 'read', tool: 'read', target: at.rel, preview: '', risk: 'secret', grantKey: null } : null,
      run: () => readWindow(at, first, limit, ctx),
    }
  },
}

async function readWindow(at: Located, first: number, limit: number, ctx: ToolContext): Promise<ToolOutcome> {
  const stat = statOrNull(at.abs)
  if (!stat) throw new ToolError(describeMissing(at))
  const cap = scale(LIMITS.readChars, ctx.config.contextTokens)
  const rows: string[] = []
  let used = 0
  let full = false
  let lineNo = 0
  let kept = ''
  let length = 0
  let endsWithCr = false

  const endLine = () => {
    lineNo++
    if (endsWithCr) length--
    if (lineNo >= first && !full) {
      const row = `${lineNo}\t${cutLine(kept.slice(0, length), LIMITS.lineChars, length)}`
      if (rows.length >= limit || used + row.length + 1 > cap - NOTICE_ROOM) full = true
      else {
        rows.push(row)
        used += row.length + 1
      }
    }
    kept = ''
    length = 0
    endsWithCr = false
  }
  const feed = (text: string) => {
    let from = 0
    while (from < text.length) {
      const newline = text.indexOf('\n', from)
      const to = newline === -1 ? text.length : newline
      if (to > from) {
        if (kept.length <= LIMITS.lineChars && lineNo + 1 >= first && !full) kept += text.slice(from, Math.min(to, from + LIMITS.lineChars + 1 - kept.length))
        length += to - from
        endsWithCr = text[to - 1] === '\r'
      }
      if (newline === -1) return
      endLine()
      from = newline + 1
    }
  }

  const decoder = new TextDecoder()
  let sniffed = 0
  try {
    for await (const chunk of Bun.file(at.abs).stream()) {
      if (ctx.signal.aborted) throw new ToolError('The read was cancelled.')
      if (sniffed < SNIFF_BYTES) {
        const start = chunk.subarray(0, SNIFF_BYTES - sniffed)
        if (start.includes(0)) throw new ToolError(`${at.rel} is a binary file, so read can't show it.`)
        sniffed += start.length
      }
      feed(decoder.decode(chunk, { stream: true }))
    }
  } catch (err) {
    if (err instanceof ToolError) throw err
    throw new ToolError(`${at.rel} can't be read (${(err as NodeJS.ErrnoException).code ?? 'unknown error'}).`)
  }
  feed(decoder.decode())
  if (length > 0) endLine()

  const total = lineNo
  if (total > 0 && first > total) throw new ToolError(`${at.rel} has ${total} lines, so offset ${first} is past its end. Call read with a smaller offset.`)
  ctx.files.noteRead(at.abs, { mtimeMs: stat.mtimeMs, size: stat.size })
  ctx.ledger.noteRead(at.rel)
  if (total === 0) return { ok: true, content: `[${at.rel} is empty.]`, display: { target: at.rel, summary: 'empty' } }
  const last = first + rows.length - 1
  const more = last < total ? `\n[lines ${last + 1}-${total} not shown. Call read with offset=${last + 1} to continue.]` : ''
  return {
    ok: true,
    content: boundText(rows.join('\n') + more, cap).text,
    display: { target: at.rel, summary: rows.length === total ? `${total} lines` : `lines ${first}-${last} of ${total}` },
  }
}

function listFolder(at: Located, ctx: ToolContext): ToolOutcome {
  let names: string[]
  try {
    names = readdirSync(at.abs, { withFileTypes: true }).map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
  } catch (err) {
    throw new ToolError(`${at.rel} can't be listed (${(err as NodeJS.ErrnoException).code ?? 'unknown error'}).`)
  }
  names.sort((a, b) => Number(b.endsWith('/')) - Number(a.endsWith('/')) || (a < b ? -1 : 1))
  const cap = scale(LIMITS.globChars, ctx.config.contextTokens) - NOTICE_ROOM
  const head = `${at.rel} is a folder with ${names.length} ${names.length === 1 ? 'entry' : 'entries'}.`
  const rows: string[] = []
  let used = head.length
  for (const name of names) {
    if (rows.length >= LIMITS.globPaths || used + name.length + 1 > cap) break
    rows.push(name)
    used += name.length + 1
  }
  const rest = names.length - rows.length
  const more = rest > 0 ? [`[${rest} more not shown. Use glob with path set to this folder to find files in it.]`] : []
  return { ok: true, content: [head, ...rows, ...more].join('\n'), display: { target: at.rel, summary: `${names.length} entries` } }
}
