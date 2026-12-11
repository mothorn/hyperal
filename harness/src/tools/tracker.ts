import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { LIMITS } from '../limits.ts'
import { ToolError } from '../types.ts'
import type { FileStamp, FileTracker, ToolContext } from '../types.ts'
import { statOrNull } from './paths.ts'
import type { Located } from './paths.ts'

export function createFileTracker(): FileTracker {
  const seen = new Map<string, FileStamp>()
  return {
    noteRead: (absPath, stamp) => void seen.set(absPath, stamp),
    noteWrite: (absPath, stamp) => void seen.set(absPath, stamp),
    last: (absPath) => seen.get(absPath) ?? null,
  }
}

export function stampOf(abs: string): FileStamp | null {
  const stat = statOrNull(abs)
  return stat ? { mtimeMs: stat.mtimeMs, size: stat.size } : null
}

export function sameStamp(a: FileStamp | null, b: FileStamp | null): boolean {
  return a === null || b === null ? a === b : a.mtimeMs === b.mtimeMs && a.size === b.size
}

export const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`

// The gate every file-changing tool passes: the file is small enough, was read in this session and has not
// changed since. Returns null when there is no file yet.
export function readForChange(ctx: ToolContext, at: Located): { bytes: Uint8Array; stamp: FileStamp } | null {
  const stat = statOrNull(at.abs)
  if (!stat) return null
  if (stat.isDirectory()) throw new ToolError(`${at.rel} is a folder. Pass the path of a file.`)
  if (!stat.isFile()) throw new ToolError(`${at.rel} isn't a regular file, so the file tools leave it alone.`)
  if (stat.size > LIMITS.editMaxBytes) {
    throw new ToolError(`${at.rel} is ${megabytes(stat.size)}; the file tools change files up to ${megabytes(LIMITS.editMaxBytes)}. Use bash for a file this large.`)
  }
  const stamp = { mtimeMs: stat.mtimeMs, size: stat.size }
  const seen = ctx.files.last(at.abs)
  if (!seen) throw new ToolError(`${at.rel} hasn't been read in this session. Call read on it first, then try again.`)
  if (!sameStamp(seen, stamp)) throw new ToolError(`${at.rel} changed on disk since it was last read. Read it again, then retry.`)
  try {
    return { bytes: readFileSync(at.abs), stamp }
  } catch (err) {
    throw new ToolError(`${at.rel} can't be read (${(err as NodeJS.ErrnoException).code ?? 'unknown error'}).`)
  }
}

// Checkpoint first, then the write, then the bookkeeping: an undo can always get back to `before`.
export async function writeTracked(ctx: ToolContext, at: Located, before: string | null, after: string): Promise<void> {
  await ctx.checkpoints.capture(at.abs, ctx.turn)
  try {
    mkdirSync(dirname(at.abs), { recursive: true })
    writeFileSync(at.abs, after)
  } catch (err) {
    throw new ToolError(`${at.rel} couldn't be written (${(err as NodeJS.ErrnoException).code ?? 'unknown error'}). Nothing else changed.`)
  }
  await ctx.checkpoints.recordWrite(at.abs, ctx.turn, after)
  const stamp = stampOf(at.abs)
  if (stamp) ctx.files.noteWrite(at.abs, stamp)
  ctx.ledger.noteFileChange(at.rel, before, after, ctx.step)
}
