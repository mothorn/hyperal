import { lstatSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { LIMITS, scale } from '../limits.ts'
import { ToolError } from '../types.ts'
import type { ToolContext, ToolDef, ToolOutcome } from '../types.ts'
import { cutLine } from './bound.ts'
import { listFiles, pathMatcher, scopeOf, SEARCH_TIMEOUT_MS, SKIPPED_FOLDERS } from './glob.ts'
import type { Scope } from './glob.ts'
import { describeMissing, isSecretPath, locate, statOrNull } from './paths.ts'
import type { Located } from './paths.ts'

const COUNT_CEILING = 10_000
const SCAN_MAX_BYTES = 1024 * 1024
const SNIFF_BYTES = 8192
const NOTICE_ROOM = 300
const CANCELLED = 'The search was cancelled.'

interface Search {
  pattern: string
  glob: string | null
  at: Located
  isFile: boolean
  ctx: ToolContext
}

interface Found {
  rows: string[]
  total: number
  // Secret-named files that hold a match; their lines are never shown by a folder search.
  hidden: number
  timedOut: boolean
  scope: Scope | null
}

export function createGrepTool(opts: { rg: string | null }): ToolDef {
  return {
    schema: {
      name: 'grep',
      description: 'Search files with a regular expression. Matches come back as path:line: text. Git-ignored files are skipped unless path points at them.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression.' },
          path: { type: 'string', description: 'File or folder to search (default: workspace root).' },
          glob: { type: 'string', description: 'Only search files matching this glob, e.g. *.ts.' },
        },
        required: ['pattern'],
      },
    },
    readOnly: true,
    target: (args) => cutLine(`${String(args.pattern ?? '')}${typeof args.path === 'string' && args.path ? ` in ${args.path}` : ''}`, 120),
    async plan(args, ctx) {
      const pattern = String(args.pattern ?? '')
      if (pattern === '') throw new ToolError('pattern is empty. Pass a regular expression to search for.')
      const at = locate(ctx.workspace, typeof args.path === 'string' && args.path.trim() ? args.path : '.')
      const stat = statOrNull(at.abs)
      if (!stat) throw new ToolError(describeMissing(at))
      if (!stat.isFile() && !stat.isDirectory()) throw new ToolError(`${at.rel} isn't a regular file or a folder, so it can't be searched.`)
      const search: Search = { pattern, glob: typeof args.glob === 'string' && args.glob.trim() ? args.glob.trim() : null, at, isFile: stat.isFile(), ctx }
      return {
        permission: search.isFile && isSecretPath(at.rel) ? { kind: 'read', tool: 'grep', target: at.rel, preview: '', risk: 'secret', grantKey: null } : null,
        run: async () => report(search, opts.rg ? await withRipgrep(opts.rg, search) : await withScan(search)),
      }
    },
  }
}

export const grepTool = createGrepTool({ rg: Bun.which('rg') })

function report(search: Search, found: Found): ToolOutcome {
  const where = search.at.rel === '.' ? 'the workspace' : search.at.rel
  const pattern = cutLine(search.pattern, 80)
  const notes: string[] = []
  const rest = found.total - found.rows.length
  if (rest > 0) notes.push(`[${found.total >= COUNT_CEILING ? 'More than ' : ''}${rest} more ${rest === 1 ? 'match' : 'matches'} not shown. Narrow the pattern, or set path or glob.]`)
  if (found.timedOut) notes.push(`[The search stopped after ${SEARCH_TIMEOUT_MS / 1000} seconds, so some matches may be missing. Set path to a subfolder.]`)
  if (found.hidden > 0) notes.push(`[Matches in ${found.hidden} secret-named ${found.hidden === 1 ? 'file are' : 'files are'} left out. Reading such a file asks the user first.]`)
  if (found.total === 0) {
    const skipped = found.scope === 'git' ? ' Files that Git ignores are skipped unless path points at them.' : ''
    return { ok: true, content: [`No matches for ${pattern} in ${where}.${skipped}`, ...notes].join('\n'), display: { target: pattern, summary: 'no matches' } }
  }
  return {
    ok: true,
    content: [...found.rows, ...notes].join('\n'),
    display: { target: pattern, summary: `${found.total >= COUNT_CEILING ? 'over ' : ''}${found.total} ${found.total === 1 ? 'match' : 'matches'}` },
  }
}

function collector(ctx: ToolContext) {
  const room = scale(LIMITS.grepChars, ctx.config.contextTokens) - NOTICE_ROOM
  const rows: string[] = []
  let used = 0
  let total = 0
  let open = true
  return {
    rows,
    total: () => total,
    add(path: string, line: number, text: string) {
      total++
      if (!open) return
      const row = `${path}:${line}: ${cutLine(text.trim(), LIMITS.grepLineChars)}`
      if (rows.length >= LIMITS.grepMatches || used + row.length + 1 > room) open = false
      else {
        rows.push(row)
        used += row.length + 1
      }
    },
  }
}

async function withRipgrep(rg: string, search: Search): Promise<Found> {
  const { at, ctx } = search
  const args = ['--no-config', '--color', 'never', '--no-heading', '--line-number', '--with-filename', '--null', '--hidden', '--sort', 'path', '--max-columns', '4000', '--max-columns-preview']
  let scope: Scope | null = null
  if (search.glob) args.push('--glob', search.glob)
  if (!search.isFile) {
    scope = await scopeOf(at.abs, ctx.signal)
    if (scope === 'ignored') args.push('--no-ignore')
    for (const folder of scope === 'plain' ? SKIPPED_FOLDERS : ['.git']) args.push('--glob', `!${folder}`)
  }
  args.push('-e', search.pattern, '--', at.rel)

  let proc
  try {
    proc = Bun.spawn([rg, ...args], { cwd: at.root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', signal: ctx.signal, timeout: SEARCH_TIMEOUT_MS })
  } catch {
    if (ctx.signal.aborted) throw new ToolError(CANCELLED)
    return withScan(search)
  }
  const stderr = new Response(proc.stderr).text()
  const hits = collector(ctx)
  const hidden = new Set<string>()
  const take = (line: string) => {
    const split = line.indexOf('\0')
    const colon = line.indexOf(':', split + 1)
    const lineNo = Number(line.slice(split + 1, colon))
    if (split === -1 || colon === -1 || !Number.isInteger(lineNo)) return
    const path = line.slice(0, split).replace(/^\.\//, '')
    if (!search.isFile && isSecretPath(path)) hidden.add(path)
    else hits.add(path, lineNo, line.slice(colon + 1))
  }
  const decoder = new TextDecoder()
  let pending = ''
  let stopped = false
  for await (const chunk of proc.stdout) {
    const text = pending + decoder.decode(chunk, { stream: true })
    let from = 0
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', from)) {
      take(text.slice(from, end))
      from = end + 1
    }
    pending = text.slice(from)
    if (hits.total() >= COUNT_CEILING) {
      stopped = true
      proc.kill()
      break
    }
  }
  if (!stopped && pending !== '') take(pending)
  const code = await proc.exited
  const errors = (await stderr).trim()
  if (ctx.signal.aborted) throw new ToolError(CANCELLED)

  const detail = (errors.split('\n').pop() ?? '').replace(/^rg: /, '').replace(/^error: /, '')
  if (/regex parse error|error parsing regex/i.test(errors)) throw new ToolError(badPattern(detail))
  if (/error parsing glob/i.test(errors)) throw new ToolError(`glob isn't a valid glob (${cutLine(detail, 160)}). Use a form such as *.ts or src/**/*.ts.`)
  if (code === 2 && hits.total() === 0 && hidden.size === 0) throw new ToolError(`The search failed (${cutLine(detail, 160)}). Check pattern and path, then try again.`)
  return { rows: hits.rows, total: hits.total(), hidden: hidden.size, timedOut: !stopped && proc.signalCode !== null, scope }
}

const badPattern = (detail: string) => `pattern isn't a valid regular expression (${cutLine(detail, 160)}). Fix it, or put a backslash before characters such as ( and [ to match them as text.`

// The search without ripgrep: the same listing as glob, one file at a time, skipping what is large or binary.
async function withScan(search: Search): Promise<Found> {
  const { at, ctx } = search
  let regex: RegExp
  try {
    regex = search.pattern.startsWith('(?i)') ? new RegExp(search.pattern.slice(4), 'i') : new RegExp(search.pattern)
  } catch (err) {
    throw new ToolError(badPattern(err instanceof Error ? err.message : String(err)))
  }
  let scope: Scope | null = null
  let paths = [at.rel]
  if (!search.isFile) {
    scope = await scopeOf(at.abs, ctx.signal)
    const wanted = search.glob ? (search.glob.startsWith('!') ? negate(pathMatcher(search.glob.slice(1))) : pathMatcher(search.glob)) : null
    const listing = await listFiles(at.abs, scope, ctx.signal)
    paths = listing.paths.map((path) => relative(at.root, join(at.abs, path))).filter((path) => wanted === null || wanted(path))
    paths.sort()
  }

  const hits = collector(ctx)
  const deadline = Date.now() + SEARCH_TIMEOUT_MS
  let hidden = 0
  let timedOut = false
  for (const [index, path] of paths.entries()) {
    if (index % 200 === 199) await new Promise((resume) => setImmediate(resume))
    if (ctx.signal.aborted) throw new ToolError(CANCELLED)
    if (Date.now() > deadline || hits.total() >= COUNT_CEILING) {
      timedOut = hits.total() < COUNT_CEILING
      break
    }
    let bytes: Uint8Array
    try {
      const stat = lstatSync(join(at.root, path))
      if (search.isFile && stat.size > SCAN_MAX_BYTES) throw new ToolError(`${path} is over 1 MB, more than this search reads when ripgrep isn't installed. Search it with grep through bash.`)
      if (!stat.isFile() || stat.size > SCAN_MAX_BYTES) continue
      bytes = readFileSync(join(at.root, path))
    } catch (err) {
      if (err instanceof ToolError) throw err
      continue
    }
    if (bytes.subarray(0, SNIFF_BYTES).includes(0)) {
      if (search.isFile) throw new ToolError(`${path} is a binary file, so it can't be searched as text.`)
      continue
    }
    const secret = !search.isFile && isSecretPath(path)
    const lines = new TextDecoder().decode(bytes).split('\n')
    for (const [number, raw] of lines.entries()) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (!regex.test(line)) continue
      if (secret) {
        hidden++
        break
      }
      hits.add(path, number + 1, line)
    }
  }
  return { rows: hits.rows, total: hits.total(), hidden, timedOut, scope }
}

const negate = (matches: (path: string) => boolean) => (path: string) => !matches(path)
