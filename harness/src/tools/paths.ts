import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { ToolError } from '../types.ts'

export interface Located {
  // Symlink-free absolute path: what every later file call uses.
  abs: string
  // Path from the workspace root, "." for the root itself.
  rel: string
  root: string
}

export function locate(workspace: string, input: string, opts: { forWrite?: boolean } = {}): Located {
  const asked = input.trim()
  if (asked === '') throw new ToolError('The path is empty. Pass a path inside the workspace.')
  if (asked.includes('\0')) throw new ToolError('The path holds a NUL character. Pass a plain path inside the workspace.')
  let root: string
  try {
    root = realpathSync(workspace)
  } catch {
    throw new ToolError(`The workspace folder ${workspace} can't be opened.`)
  }
  const expanded = asked === '~' || asked.startsWith('~/') ? join(homedir(), asked.slice(1)) : asked
  const abs = physical(resolve(root, expanded), asked)
  const rel = relative(root, abs)
  if (rel === '..' || rel.startsWith(`..${sep}`)) throw new ToolError(`${asked} is outside the workspace. Use a path inside ${root}.`)
  if (opts.forWrite && rel.split(sep).some((part) => part.toLowerCase() === '.git')) {
    throw new ToolError(`${asked} is inside a .git folder, which the file tools never change. Change the project's own files instead.`)
  }
  return { abs, rel: rel || '.', root }
}

export function resolveInWorkspace(workspace: string, input: string, opts: { forWrite?: boolean } = {}): string {
  return locate(workspace, input, opts).abs
}

// Where the path really leads: links are resolved on the part that exists, and the rest (a file about to be
// created) is appended. A link whose target is missing counts as existing, so a write cannot follow it out.
function physical(abs: string, asked: string): string {
  const missing: string[] = []
  let head = abs
  for (;;) {
    try {
      lstatSync(head)
      break
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw new ToolError(`${asked} can't be reached (${code ?? 'unknown error'}). Pick another path.`)
    }
    const parent = dirname(head)
    if (parent === head) break
    missing.unshift(basename(head))
    head = parent
  }
  try {
    return join(realpathSync(head), ...missing)
  } catch {
    throw new ToolError(`${asked} goes through a broken link. Use the path of the real file.`)
  }
}

export function statOrNull(abs: string): Stats | null {
  try {
    return statSync(abs)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw new ToolError(`${abs} can't be opened (${code ?? 'unknown error'}).`)
  }
}

export function isSecretPath(relPath: string): boolean {
  const name = basename(relPath).toLowerCase()
  if (/^\.env(\..+)?$/.test(name)) return !/\.(example|sample|template)$/.test(name)
  return /\.(pem|key|p12)$/.test(name) || /^(id_rsa|id_ed25519|credentials)/.test(name) || /^secrets\./.test(name) || ['.netrc', '.npmrc', '.envrc'].includes(name)
}

// The error text for a path that isn't there: names the first missing part and up to three close names beside it.
export function describeMissing(at: Located): string {
  let dir = at.root
  for (const part of at.rel.split(sep)) {
    const next = join(dir, part)
    const stat = statOrNull(next)
    if (stat?.isDirectory()) {
      dir = next
      continue
    }
    if (stat) return `${relative(at.root, next)} is a file, not a folder, so ${at.rel} doesn't exist. Check the path.`
    const near = similarNames(dir, part).map((name) => relative(at.root, join(dir, name)) + (name.endsWith('/') ? '/' : ''))
    return `No file at ${at.rel}.${near.length > 0 ? ` Similar names: ${near.join(', ')}.` : ''} Check the path, or use glob to find it.`
  }
  return `No file at ${at.rel}. Check the path, or use glob to find it.`
}

function similarNames(dir: string, wanted: string): string[] {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const stem = (name: string) => name.replace(/(?<=.)\.[^.]+$/, '')
  const want = wanted.toLowerCase()
  const ranked: { rank: number; name: string }[] = []
  for (const entry of entries.slice(0, 5000)) {
    const have = entry.name.toLowerCase()
    let rank: number | null
    if (have === want) rank = 0
    else if (stem(have) === stem(want)) rank = 1
    else if (Math.min(have.length, want.length) >= 3 && (have.includes(want) || want.includes(have))) rank = 2
    else {
      const limit = Math.max(2, Math.floor(Math.max(have.length, want.length) / 3))
      const distance = Math.abs(have.length - want.length) > limit ? limit + 1 : editDistance(have, want)
      rank = distance <= limit ? 2 + distance : null
    }
    if (rank !== null) ranked.push({ rank, name: entry.isDirectory() ? `${entry.name}/` : entry.name })
  }
  return ranked
    .sort((a, b) => a.rank - b.rank || (a.name < b.name ? -1 : 1))
    .slice(0, 3)
    .map((item) => item.name)
}

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    row = next
  }
  return row[b.length]!
}
