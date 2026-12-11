// Review and undo for the agent's own file changes: the earlier content of every file a file tool touches,
// kept beside the session. Plain files only; Git is never run and nothing under .git is read or written.

import { createHash } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { CheckpointStore, FileDiff, UndoResult } from '../types.ts'
import { unifiedDiff } from '../util/diff.ts'

interface TurnRecord {
  // Blob id of the content before the turn first touched the file; null when the file didn't exist.
  before: string | null
  // Hash of what the agent last wrote in the turn; null when it deleted the file; missing when no change followed the capture.
  wrote?: string | null
  // Set when /undo put the file back to `before` (or found it there): this change is no longer in the file.
  restored?: true
}

interface Index {
  // Workspace-relative path, then turn number.
  files: Record<string, Record<string, TurnRecord>>
  undone: number[]
}

const BLOB = /^[0-9a-f]{64}$/

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

function readOrNull(path: string): Buffer | null {
  try {
    return readFileSync(path)
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null
    throw error
  }
}

// A file appears under its name only once it is whole and on disk.
function writeWhole(file: string, data: Buffer): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const fd = openSync(`${file}.tmp`, 'w', 0o600)
  try {
    for (let at = 0; at < data.length; ) at += writeSync(fd, data, at)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(`${file}.tmp`, file)
}

// The real path of something that may not exist yet: its nearest existing folder resolved, the rest kept.
function realish(path: string): string {
  const abs = resolve(path)
  try {
    return realpathSync(abs)
  } catch {
    const parent = dirname(abs)
    return parent === abs ? abs : join(realish(parent), basename(abs))
  }
}

const inside = (path: string): boolean => path !== '' && !isAbsolute(path) && !path.split('/').some((part) => part === '..' || part === '.git')

function loadIndex(file: string): Index {
  const text = readOrNull(file)
  if (text === null) return { files: {}, undone: [] }
  let parsed: Partial<Index> | null = null
  try {
    parsed = JSON.parse(text.toString('utf8')) as Partial<Index> | null
  } catch {
    parsed = null
  }
  if (!parsed || typeof parsed.files !== 'object' || parsed.files === null || !Array.isArray(parsed.undone)) {
    throw new Error(`${file} isn't a readable checkpoint index. Delete it to go on; earlier changes of this session can then no longer be undone.`)
  }
  return { files: Object.fromEntries(Object.entries(parsed.files).filter(([path]) => inside(path))), undone: parsed.undone }
}

export function createCheckpointStore(sessionDir: string, workspace: string): CheckpointStore {
  const dir = join(sessionDir, 'checkpoints')
  const root = realish(workspace)
  const index = loadIndex(join(dir, 'index.json'))

  const save = (): void => writeWhole(join(dir, 'index.json'), Buffer.from(JSON.stringify(index)))

  const where = (absPath: string): string | null => {
    const path = relative(root, realish(absPath))
    return inside(path) ? path : null
  }

  const keyOf = (absPath: string): string => {
    const path = where(absPath)
    if (path === null) throw new Error(`${absPath} is outside the workspace or inside .git, so it can't be checkpointed.`)
    return path
  }

  const blob = (id: string): Buffer => {
    if (!BLOB.test(id)) throw new Error(`The checkpoint index names a saved copy that doesn't exist: ${id}`)
    return readFileSync(join(dir, 'blobs', id))
  }

  // The record of a turn in which the agent changed the file, or of the first such turn that is still in the file.
  // A write that left the content as it was changed nothing, and a change /undo took back is no longer the agent's.
  const changed = (path: string, turn: number | 'first'): TurnRecord | null => {
    const turns = index.files[path] ?? {}
    const real = (record: TurnRecord | undefined): record is TurnRecord => record?.wrote !== undefined && record.wrote !== record.before
    if (turn !== 'first') return real(turns[turn]) ? turns[turn]! : null
    const first = Object.keys(turns)
      .sort((a, b) => Number(a) - Number(b))
      .find((key) => real(turns[key]) && !turns[key]!.restored)
    return first === undefined ? null : turns[first]!
  }

  return {
    async capture(absPath, turn) {
      const path = keyOf(absPath)
      const turns = (index.files[path] ??= {})
      if (turns[turn]) return
      const bytes = readOrNull(join(root, path))
      const before = bytes === null ? null : sha(bytes)
      if (bytes !== null && before !== null && !existsSync(join(dir, 'blobs', before))) writeWhole(join(dir, 'blobs', before), bytes)
      turns[turn] = { before }
      save()
    },

    async recordWrite(absPath, turn, content) {
      const record = index.files[keyOf(absPath)]?.[turn]
      if (!record) throw new Error(`recordWrite needs capture first: ${absPath} has no checkpoint in turn ${turn}.`)
      record.wrote = content === null ? null : sha(Buffer.from(content))
      save()
    },

    async diff(scope) {
      const diffs: FileDiff[] = []
      for (const path of Object.keys(index.files).sort()) {
        const record = changed(path, scope === 'session' ? 'first' : scope.turn)
        if (!record) continue
        const before = record.before === null ? null : blob(record.before).toString('utf8')
        const now = readOrNull(join(root, path))
        const diff = unifiedDiff(path, before, now === null ? null : now.toString('utf8'))
        if (diff.patch) diffs.push({ path, created: before === null, deleted: now === null, added: diff.added, removed: diff.removed, patch: diff.patch })
      }
      return diffs
    },

    async undo(turn) {
      const result: UndoResult = { restored: [], deleted: [], skipped: [] }
      if (index.undone.includes(turn)) return result
      for (const path of Object.keys(index.files).sort()) {
        const record = changed(path, turn)
        if (!record) continue
        const file = join(root, path)
        const now = readOrNull(file)
        const nowHash = now === null ? null : sha(now)
        if (nowHash === record.before) {
          record.restored = true
          continue
        }
        if (nowHash !== record.wrote || where(file) !== path) {
          result.skipped.push({ path, reason: now === null ? "It was deleted after the agent's last change." : "It changed after the agent's last change." })
        } else if (record.before === null) {
          rmSync(file)
          result.deleted.push(path)
          record.restored = true
        } else {
          mkdirSync(dirname(file), { recursive: true })
          writeFileSync(file, blob(record.before))
          result.restored.push(path)
          record.restored = true
        }
      }
      index.undone.push(turn)
      save()
      return result
    },

    lastTurnWithChanges() {
      const turns = Object.entries(index.files).flatMap(([path, records]) => Object.keys(records).map(Number).filter((turn) => changed(path, turn)))
      const left = turns.filter((turn) => !index.undone.includes(turn))
      return left.length ? Math.max(...left) : null
    },
  }
}
