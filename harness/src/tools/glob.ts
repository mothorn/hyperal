import { readdirSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { LIMITS, scale } from '../limits.ts'
import { ToolError } from '../types.ts'
import type { ToolContext, ToolDef, ToolOutcome } from '../types.ts'
import { cutLine } from './bound.ts'
import { describeMissing, locate, statOrNull } from './paths.ts'
import type { Located } from './paths.ts'

// git: inside a repository, where Git's ignore rules decide what is listed. ignored: the folder itself is
// ignored by Git, so it is walked whole. plain: no repository, so the usual dependency and build folders are skipped.
export type Scope = 'git' | 'ignored' | 'plain'

export const SKIPPED_FOLDERS = ['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target']
export const SEARCH_TIMEOUT_MS = 20_000
const MAX_WALKED = 20_000
const NOTICE_ROOM = 200

export const globTool: ToolDef = {
  schema: {
    name: 'glob',
    description: 'List files matching a glob such as **/*.ts, newest first. Git-ignored files are left out unless path points into an ignored folder.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob, relative to path.' },
        path: { type: 'string', description: 'Folder to search (default: workspace root).' },
      },
      required: ['pattern'],
    },
  },
  readOnly: true,
  target: (args) => cutLine(`${String(args.pattern ?? '')}${typeof args.path === 'string' && args.path ? ` in ${args.path}` : ''}`, 120),
  async plan(args, ctx) {
    const pattern = String(args.pattern ?? '').trim()
    if (pattern === '') throw new ToolError('pattern is empty. Pass a glob such as **/*.ts.')
    const at = locate(ctx.workspace, typeof args.path === 'string' && args.path.trim() ? args.path : '.')
    const stat = statOrNull(at.abs)
    if (!stat) throw new ToolError(describeMissing(at))
    if (!stat.isDirectory()) throw new ToolError(`${at.rel} is a file. Set path to a folder, or read the file.`)
    return { permission: null, run: () => findFiles(pattern, at, ctx) }
  },
}

async function findFiles(pattern: string, at: Located, ctx: ToolContext): Promise<ToolOutcome> {
  const scope = await scopeOf(at.abs, ctx.signal)
  const listing = await listFiles(at.abs, scope, ctx.signal)
  const matches = pathMatcher(localPattern(pattern, at, ctx.workspace))
  const found: { path: string; mtimeMs: number }[] = []
  for (const path of listing.paths) {
    if (!matches(path)) continue
    const stat = statOrNull(join(at.abs, path))
    if (stat?.isFile()) found.push({ path: relative(at.root, join(at.abs, path)), mtimeMs: stat.mtimeMs })
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : 1))

  const where = at.rel === '.' ? 'the workspace' : at.rel
  const partial = listing.capped ? [`[${where} holds more than ${MAX_WALKED} files; only the first ${MAX_WALKED} were checked. Set path to a subfolder.]`] : []
  if (found.length === 0) {
    const skipped = scope === 'git' ? 'files that Git ignores are skipped unless path points into their folder' : scope === 'plain' ? `folders such as ${SKIPPED_FOLDERS.slice(1, 4).join(', ')} are skipped` : 'only .git is skipped here'
    const content = [`No files match ${pattern} in ${where}. The pattern is matched against paths relative to that folder, and ${skipped}.`, ...partial].join('\n')
    return { ok: true, content, display: { target: pattern, summary: 'no files' } }
  }
  const room = scale(LIMITS.globChars, ctx.config.contextTokens) - NOTICE_ROOM
  const rows: string[] = []
  let used = 0
  for (const file of found) {
    if (rows.length >= LIMITS.globPaths || used + file.path.length + 1 > room) break
    rows.push(file.path)
    used += file.path.length + 1
  }
  const rest = found.length - rows.length
  const more = rest > 0 ? [`[${rest} more ${rest === 1 ? 'path' : 'paths'} not shown. Narrow the pattern or set path.]`] : []
  return {
    ok: true,
    content: [...rows, ...more, ...partial].join('\n'),
    display: { target: pattern, summary: `${found.length} ${found.length === 1 ? 'file' : 'files'}` },
  }
}

// A pattern without a slash matches a file name at any depth, as a .gitignore line does.
export function pathMatcher(pattern: string): (path: string) => boolean {
  const clean = pattern.replace(/^\.\//, '')
  const glob = new Bun.Glob(clean.endsWith('/') ? `${clean}**` : clean.includes('/') ? clean : `**/${clean}`)
  return (path) => glob.match(path)
}

// Models that think in absolute paths send absolute patterns: take the folder being searched off the front.
function localPattern(pattern: string, at: Located, workspace: string): string {
  if (!isAbsolute(pattern)) return pattern
  for (const folder of [at.abs, join(workspace, at.rel)]) if (pattern.startsWith(`${folder}/`)) return pattern.slice(folder.length + 1)
  return pattern
}

async function git(args: string[], signal: AbortSignal): Promise<{ code: number; stdout: string }> {
  let proc
  try {
    proc = Bun.spawn(['git', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', signal, timeout: SEARCH_TIMEOUT_MS })
  } catch {
    if (signal.aborted) throw new ToolError('The search was cancelled.')
    return { code: -1, stdout: '' }
  }
  const stdout = await new Response(proc.stdout).text()
  const code = await proc.exited
  if (signal.aborted) throw new ToolError('The search was cancelled.')
  return { code, stdout }
}

export async function scopeOf(dir: string, signal: AbortSignal): Promise<Scope> {
  const { code } = await git(['-C', dir, 'check-ignore', '-q', '.'], signal)
  return code === 0 ? 'ignored' : code === 1 ? 'git' : 'plain'
}

// Paths of the files under `dir`, relative to it. The same listing serves glob and the search without ripgrep.
export async function listFiles(dir: string, scope: Scope, signal: AbortSignal): Promise<{ paths: string[]; capped: boolean }> {
  if (scope === 'git') {
    const listed = await git(['-C', dir, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], signal)
    if (listed.code === 0) return { paths: [...new Set(listed.stdout.split('\0'))].filter((path) => path !== '' && !path.endsWith('/')), capped: false }
  }
  const skip = new Set(scope === 'ignored' ? ['.git'] : SKIPPED_FOLDERS)
  const paths: string[] = []
  const folders = ['']
  for (let next = folders.pop(); next !== undefined; next = folders.pop()) {
    let entries
    try {
      entries = readdirSync(join(dir, next), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const path = next === '' ? entry.name : `${next}/${entry.name}`
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) folders.push(path)
      } else if (paths.length >= MAX_WALKED) return { paths, capped: true }
      else paths.push(path)
    }
  }
  return { paths, capped: false }
}
