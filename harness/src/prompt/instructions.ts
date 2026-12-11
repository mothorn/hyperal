import { existsSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { LIMITS } from '../limits.ts'

export interface InstructionText {
  text: string
  sources: string[]
}

const NAME = 'AGENTS.md'

const inside = (path: string, folder: string) => {
  const [p, f] = [path.toLowerCase(), folder.toLowerCase()]
  return p === f || p.startsWith(f + sep)
}

async function real(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return path
  }
}

// The repository root down to cwd, or cwd alone outside a repository.
function projectFolders(cwd: string): string[] {
  const chain: string[] = []
  for (let dir = cwd; ; dir = dirname(dir)) {
    chain.unshift(dir)
    if (existsSync(join(dir, '.git'))) return chain
    if (dirname(dir) === dir) return [cwd]
  }
}

// <home>/AGENTS.md, then each AGENTS.md from the repository root down to cwd. CLAUDE.md is never
// read, and neither is anything under <userHome>/.claude, by its own path or through a link.
export async function discoverInstructions(cwd: string, home: string, userHome: string = homedir()): Promise<InstructionText | null> {
  const here = resolve(cwd)
  const offLimits = [join(resolve(userHome), '.claude'), await real(join(resolve(userHome), '.claude'))]
  const blocked = (path: string) => offLimits.some((folder) => inside(path, folder))
  const globalFile = join(resolve(home), NAME)

  const parts: { shown: string; text: string }[] = []
  const sources: string[] = []
  for (const path of [globalFile, ...projectFolders(here).map((dir) => join(dir, NAME))]) {
    if (sources.includes(path)) continue
    const text = await readInstructions(path, blocked)
    if (text === null) continue
    sources.push(path)
    parts.push({ text, shown: path === globalFile ? homeRelative(path, resolve(userHome)) : relative(here, path) })
  }
  if (!parts.length) return null

  const full = parts.map((p) => `From ${p.shown}:\n${p.text}`).join('\n\n')
  if (full.length <= LIMITS.instructionChars) return { text: full, sources }

  const ends: number[] = []
  for (const p of parts) ends.push((ends.at(-1) ?? -2) + 2 + `From ${p.shown}:\n${p.text}`.length)
  const note = (names: string[]) => `[Cut here to save context. Read ${names.join(' and ')} for the rest.]`
  let names: string[] = []
  for (;;) {
    const room = LIMITS.instructionChars - note(names).length - 1
    const unfinished = parts.filter((_, i) => ends[i]! > room).map((p) => p.shown)
    if (unfinished.length === names.length) {
      const lineEnd = full.lastIndexOf('\n', room)
      const body = full.slice(0, lineEnd > room - 200 ? lineEnd : room).trimEnd()
      return { text: `${body}\n${note(names)}`, sources }
    }
    names = unfinished
  }
}

async function readInstructions(path: string, blocked: (path: string) => boolean): Promise<string | null> {
  if (blocked(path)) return null
  try {
    const target = await realpath(path)
    if (blocked(target) || /^claude(\.local)?\.md$/i.test(basename(target))) return null
    if (!(await stat(target)).isFile()) return null
    // Four bytes hold at least one character, so this much always covers the limit.
    const raw = await Bun.file(target).slice(0, LIMITS.instructionChars * 4).text()
    return raw.replace(/^﻿/, '').replaceAll('\r\n', '\n').trim() || null
  } catch {
    return null
  }
}

function homeRelative(path: string, home: string): string {
  return inside(path, home) && path !== home ? `~${path.slice(home.length)}` : path
}
