// The session file: one append-only JSON line per event, under <home>/sessions/<project>/<id>/.

import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { Entry, SessionMeta, SessionStore, ToolCall, ToolSchema } from '../types.ts'
import { createLedger } from './ledger.ts'

type Head = Extract<Entry, { type: 'session' }>

const FILE = 'session.jsonl'
const LOCK = 'session.lock'
const ID = /^\d{8}-\d{6}-[0-9a-f]{4,}$/
const INTERRUPTED = 'This call was interrupted before it finished, so its outcome is unknown. Check the current state before repeating it.'

function realCwd(cwd: string): string {
  try {
    return realpathSync(cwd)
  } catch {
    return resolve(cwd)
  }
}

export function projectDir(home: string, cwd: string): string {
  const real = realCwd(cwd)
  const name = basename(real).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 40).replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '') || 'root'
  return join(home, 'sessions', `${name}-${createHash('sha256').update(real).digest('hex').slice(0, 8)}`)
}

// Ids sort by creation time: UTC date and time, then the fraction of the second in 65536ths.
// A taken id moves up by one, so two sessions started in the same millisecond still sort in order.
// An id is unique across every folder, because --resume finds its session by id alone.
function takenElsewhere(root: string, id: string): boolean {
  try {
    return readdirSync(root).some((name) => existsSync(join(root, name, id)))
  } catch {
    return false
  }
}

function claim(project: string): { id: string; dir: string } {
  const now = Date.now()
  const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  for (let n = Math.floor(((now % 1000) * 65536) / 1000); ; n++) {
    const id = `${stamp}-${n.toString(16).padStart(4, '0')}`
    if (takenElsewhere(dirname(project), id)) continue
    try {
      mkdirSync(join(project, id), { mode: 0o700 })
      return { id, dir: join(project, id) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

// One process owns a session at a time: it keeps session.lock, holding its pid, until it exits.
// A lock whose process is gone is stale and is taken over.
const held = new Set<string>()
let hooked = false

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function pidIn(file: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(file, 'utf8'), 10)
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

// The pid of another live process that has the session open.
function holder(dir: string): number | null {
  const pid = pidIn(join(dir, LOCK))
  return pid !== null && pid !== process.pid && alive(pid) ? pid : null
}

// null once this process holds the session; otherwise the pid of the live process that does.
function acquire(dir: string): number | null {
  const file = join(dir, LOCK)
  const mine = `${file}.${process.pid}`
  writeFileSync(mine, String(process.pid), { mode: 0o600 })
  try {
    for (;;) {
      try {
        linkSync(mine, file)
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      const pid = pidIn(file)
      if (pid === process.pid) break
      if (pid !== null && alive(pid)) return pid
      rmSync(file, { force: true })
    }
  } finally {
    rmSync(mine, { force: true })
  }
  if (!hooked) {
    hooked = true
    process.on('exit', () => held.forEach((lock) => rmSync(lock, { force: true })))
  }
  held.add(file)
  return null
}

function open(id: string, dir: string, cwd: string, list: Entry[]): SessionStore {
  const file = join(dir, FILE)
  return {
    id,
    dir,
    cwd,
    append(entry) {
      // A tool entry's ephemeral text (web search excerpts) stays in memory for its turn and is never written.
      const { ephemeral: _transient, ...saved } = entry as Entry & { ephemeral?: string }
      const data = Buffer.from(`${JSON.stringify(saved)}\n`)
      const fd = openSync(file, 'a', 0o600)
      try {
        const was = fstatSync(fd).size
        try {
          for (let at = 0; at < data.length; ) at += writeSync(fd, data, at)
          fsyncSync(fd)
        } catch (error) {
          // A failed write must not leave a partial line for the next entry to be glued onto.
          try {
            ftruncateSync(fd, was)
          } catch {}
          throw error
        }
      } finally {
        closeSync(fd)
      }
      list.push(entry)
    },
    entries: () => list,
  }
}

export function createSession(home: string, cwd: string, init: { model: string; system: string; tools: ToolSchema[] }): SessionStore {
  const real = realCwd(cwd)
  const project = projectDir(home, cwd)
  mkdirSync(project, { recursive: true, mode: 0o700 })
  const { id, dir } = claim(project)
  acquire(dir)
  for (const sub of ['checkpoints', 'spill']) mkdirSync(join(dir, sub), { mode: 0o700 })
  const store = open(id, dir, real, [])
  store.append({ type: 'session', v: 1, id, cwd: real, model: init.model, createdAt: new Date().toISOString(), system: init.system, tools: init.tools })
  return store
}

function parse(line: string): Entry | null {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return null
  }
  return value && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string' ? (value as Entry) : null
}

// The complete lines of a session file. `end` is the byte length they cover: anything after it is a line cut off mid-write.
function readLines(file: string): { lines: string[]; end: number; size: number } | null {
  let data: Buffer
  try {
    data = readFileSync(file)
  } catch {
    return null
  }
  const end = data.lastIndexOf(10) + 1
  const lines = data.subarray(0, end).toString('utf8').split('\n')
  lines.pop()
  return { lines, end, size: data.length }
}

function head(lines: string[]): Head | null {
  const first = parse(lines[0] ?? '')
  return first?.type === 'session' && typeof first.cwd === 'string' ? first : null
}

function meta(dir: string): SessionMeta | null {
  const path = join(dir, FILE)
  const raw = readLines(path)
  const first = raw && head(raw.lines)
  if (!raw || !first) return null
  let firstPrompt = ''
  let prompts = 0
  for (const line of raw.lines) {
    if (!line.includes('"type":"user"')) continue
    const entry = parse(line)
    if (entry?.type === 'user' && !entry.synthetic && typeof entry.text === 'string') {
      if (!prompts) firstPrompt = entry.text.replace(/\s+/g, ' ').trim().slice(0, 80)
      prompts++
    }
  }
  let updatedAt = first.createdAt
  try {
    updatedAt = statSync(path).mtime.toISOString()
  } catch {
    // the head's time stands in
  }
  let interrupted = false
  for (let i = raw.lines.length - 1; i > 0; i--) {
    const line = raw.lines[i]!
    if (!line.includes('"type":"turn_')) continue
    const entry = parse(line)
    if (entry?.type === 'turn_end') break
    if (entry?.type === 'turn_start') {
      interrupted = holder(dir) === null
      break
    }
  }
  return { id: basename(dir), cwd: first.cwd, model: first.model, createdAt: first.createdAt, updatedAt, firstPrompt, prompts, interrupted, path }
}

// Session ids of a project, the most recently written first; ids break a tie.
function ordered(project: string): string[] {
  let names: string[]
  try {
    names = readdirSync(project)
  } catch {
    return []
  }
  const writtenAt = (id: string): bigint => {
    for (const path of [join(project, id, FILE), join(project, id)]) {
      try {
        return statSync(path, { bigint: true }).mtimeNs
      } catch {
        continue
      }
    }
    return 0n
  }
  return names
    .filter((name) => ID.test(name))
    .map((id) => ({ id, at: writtenAt(id) }))
    .sort((a, b) => (a.at !== b.at ? (a.at < b.at ? 1 : -1) : a.id < b.id ? 1 : -1))
    .map((session) => session.id)
}

export function listSessions(home: string, cwd: string): SessionMeta[] {
  const real = realCwd(cwd)
  const project = projectDir(home, cwd)
  return ordered(project).flatMap((id) => {
    const found = meta(join(project, id))
    return found && found.cwd === real ? [found] : []
  })
}

export function pruneSessions(home: string, cwd: string, keep: number): number {
  const project = projectDir(home, cwd)
  const old = ordered(project)
    .slice(Math.max(0, keep))
    .filter((id) => holder(join(project, id)) === null)
  for (const id of old) rmSync(join(project, id), { recursive: true, force: true })
  return old.length
}

// The newest session someone typed into: one that was opened and left empty doesn't hide the work before it.
function latest(home: string, cwd: string): string | null {
  const real = realCwd(cwd)
  const project = projectDir(home, cwd)
  let empty: string | null = null
  for (const id of ordered(project)) {
    if (holder(join(project, id)) !== null) continue
    const found = meta(join(project, id))
    if (!found || found.cwd !== real) continue
    if (found.firstPrompt) return id
    empty ??= id
  }
  return empty
}

function ownerOf(home: string, id: string): string | null {
  let projects: string[]
  try {
    projects = readdirSync(join(home, 'sessions'))
  } catch {
    return null
  }
  for (const project of projects) {
    const raw = readLines(join(home, 'sessions', project, id, FILE))
    const first = raw && head(raw.lines)
    if (first) return first.cwd
  }
  return null
}

function targetOf(call: ToolCall): string {
  const first = Object.values(call.arguments ?? {}).find((value) => typeof value === 'string')
  return typeof first === 'string' ? first.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
}

// Settles what a crash can leave open: tool calls with no result, then a turn with no end.
function repair(store: SessionStore): { settledCalls: number; closedTurn: boolean } {
  const pending: ToolCall[] = []
  let start: Extract<Entry, { type: 'turn_start' }> | null = null
  let steps = 0
  let saved: unknown = null
  let lastAt = ''
  for (const entry of store.entries()) {
    if (entry.type !== 'session') lastAt = entry.at
    if (entry.type === 'turn_start') {
      start = entry
      steps = 0
    } else if (entry.type === 'turn_end') {
      start = null
      saved = entry.ledger
    } else if (entry.type === 'assistant') {
      steps++
      if (Array.isArray(entry.toolCalls)) pending.push(...entry.toolCalls)
    } else if (entry.type === 'tool') {
      const at = pending.findIndex((call) => call.id === entry.callId)
      if (at >= 0) pending.splice(at, 1)
    }
  }
  const at = new Date().toISOString()
  for (const call of pending) {
    store.append({ type: 'tool', id: randomUUID(), callId: call.id, name: call.name, ok: false, content: INTERRUPTED, target: targetOf(call), at })
  }
  if (start) {
    const ledger = createLedger(saved)
    const report = ledger.report({
      outcome: 'cancelled',
      steps,
      durationMs: Math.max(0, Date.parse(lastAt) - Date.parse(start.at)) || 0,
      contextPct: 0,
      otherChanged: [],
      message: 'The session stopped before this turn finished.',
    })
    store.append({ type: 'turn_end', turn: start.turn, outcome: 'cancelled', report, ledger: ledger.toJSON(), at })
  }
  return { settledCalls: pending.length, closedTurn: start !== null }
}

function inUse(id: string, dir: string): Error {
  return new Error(
    `Session ${id} is open in another terminal. Finish or close that one first; if it is gone, delete ${join(dir, LOCK)} and try again.`,
  )
}

export function loadSession(
  home: string,
  cwd: string,
  id: string,
): { store: SessionStore; repaired: { settledCalls: number; closedTurn: boolean; droppedLine: boolean } } {
  const real = realCwd(cwd)
  const pick = id === 'latest' ? latest(home, cwd) : id
  if (pick === null) {
    const project = projectDir(home, cwd)
    const busy = ordered(project).find((name) => holder(join(project, name)) !== null)
    if (busy) throw inUse(busy, join(project, busy))
    throw new Error(`There's no session to continue in ${real}. Start one with asterow.`)
  }
  const dir = join(projectDir(home, cwd), pick)
  const raw = ID.test(pick) ? readLines(join(dir, FILE)) : null
  const first = raw && head(raw.lines)
  if (!raw || !first || first.cwd !== real) {
    const owner = first?.cwd ?? (ID.test(pick) ? ownerOf(home, pick) : null)
    if (owner !== null && owner !== real) throw new Error(`Session ${pick} belongs to ${owner}. Change to that folder and resume it there.`)
    throw new Error(`No session ${pick} was found for ${real}. Run asterow sessions to list this folder's sessions.`)
  }
  if (acquire(dir) !== null) throw inUse(pick, dir)
  const owned = readLines(join(dir, FILE)) ?? raw
  const droppedLine = owned.end < owned.size
  if (droppedLine) truncateSync(join(dir, FILE), owned.end)
  const store = open(pick, dir, real, owned.lines.flatMap((line) => parse(line) ?? []))
  return { store, repaired: { ...repair(store), droppedLine } }
}
