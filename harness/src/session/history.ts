// The prompts typed in a workspace, newest last, kept across sessions so Up can bring them back. One JSON string a line,
// in an owner-only file beside the workspace's sessions.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { projectDir } from './store.ts'

export const HISTORY_KEPT = 500

export function historyFile(home: string, cwd: string): string {
  return join(home, 'history', `${basename(projectDir(home, cwd))}.jsonl`)
}

export function loadHistory(file: string): string[] {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const out: string[] = []
  for (const line of raw.split('\n')) {
    try {
      const value: unknown = JSON.parse(line)
      if (typeof value === 'string' && value.trim() !== '') out.push(value)
    } catch {
      continue
    }
  }
  return out.slice(-HISTORY_KEPT)
}

export function saveHistory(file: string, text: string): void {
  if (text.trim() === '') return
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const kept = loadHistory(file)
    if (kept[kept.length - 1] === text) return
    if (kept.length >= HISTORY_KEPT * 2 - 1) writeFileSync(file, `${[...kept.slice(-(HISTORY_KEPT - 1)), text].map((entry) => JSON.stringify(entry)).join('\n')}\n`, { mode: 0o600 })
    else appendFileSync(file, `${JSON.stringify(text)}\n`, { mode: 0o600 })
  } catch {
    // History is a convenience: a read-only home folder must not stop the prompt.
  }
}
