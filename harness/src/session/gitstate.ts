// Which files changed during a turn, by any means. Git only lists the candidates (read-only, no index refresh);
// the comparison is by content, so staging or committing a file doesn't count as changing it.

import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LIMITS } from '../limits.ts'

const MAX_FILES = 2000
const GIT_TIMEOUT_MS = 20_000

async function dirtyPaths(workspace: string): Promise<string[]> {
  try {
    const git = Bun.spawn(['git', '-c', 'core.fsmonitor=false', '-C', workspace, 'ls-files', '-z', '--modified', '--deleted', '--others', '--exclude-standard'], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: GIT_TIMEOUT_MS,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    })
    const listed = await new Response(git.stdout).text()
    if ((await git.exited) !== 0) return []
    return [...new Set(listed.split('\0').filter(Boolean))]
  } catch {
    return []
  }
}

// null: not compared (too large, or not a regular file).
function signature(path: string): string | null {
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > LIMITS.editMaxBytes) return null
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return 'gone'
  }
}

// The modified and untracked-not-ignored files of the workspace with a hash of each. Empty outside a Git repository.
export async function snapshotDirty(workspace: string): Promise<Map<string, string>> {
  const snapshot = new Map<string, string>()
  for (const path of (await dirtyPaths(workspace)).slice(0, MAX_FILES)) {
    const now = signature(join(workspace, path))
    if (now !== null) snapshot.set(path, now)
  }
  return snapshot
}

// Paths, relative to the workspace, whose content differs from what `before` recorded.
export async function changedSince(workspace: string, before: Map<string, string>): Promise<string[]> {
  const now = await snapshotDirty(workspace)
  const changed = new Set<string>()
  for (const [path, hash] of now) if (before.get(path) !== hash) changed.add(path)
  for (const [path, hash] of before) if (!now.has(path) && signature(join(workspace, path)) !== hash) changed.add(path)
  return [...changed].sort()
}
