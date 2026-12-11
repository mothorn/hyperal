import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createLedger } from '../src/session/ledger.ts'
import { createSession, listSessions, loadSession, projectDir, pruneSessions } from '../src/session/store.ts'
import type { Entry, SessionStore, ToolCall } from '../src/types.ts'

const made: string[] = []

function tmp(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hyperal-${name}-`))
  made.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const init = { model: 'test-model', system: 'You are a test.', tools: [] }
const at = (): string => new Date().toISOString()
const uid = (): string => crypto.randomUUID()
const turnStart = (turn: number): Entry => ({ type: 'turn_start', turn, at: at() })
const user = (text: string, synthetic = false): Entry => ({ type: 'user', id: uid(), text, synthetic, at: at() })
const assistant = (text: string, toolCalls: ToolCall[] = []): Entry => ({
  type: 'assistant',
  id: uid(),
  text,
  toolCalls,
  reason: 'stop',
  promptTokens: 900,
  outputTokens: 30,
  at: at(),
})
const result = (callId: string, name: string, content: string): Entry => ({ type: 'tool', id: uid(), callId, name, ok: true, content, target: '', at: at() })

function turnEnd(turn: number, ledger = createLedger()): Entry {
  const report = ledger.report({ outcome: 'done', steps: 1, durationMs: 5, contextPct: 10, otherChanged: [], message: null })
  return { type: 'turn_end', turn, outcome: 'done', report, ledger: ledger.toJSON(), at: at() }
}

const sessionFile = (store: SessionStore): string => join(store.dir, 'session.jsonl')
const fileLines = (store: SessionStore): string[] => readFileSync(sessionFile(store), 'utf8').trimEnd().split('\n')
const clean = { settledCalls: 0, closedTurn: false, droppedLine: false }

test('ISC-97: each entry is in the session file by the time append returns', () => {
  const store = createSession(tmp('home'), tmp('repo'), init)
  expect(fileLines(store).map((line) => JSON.parse(line).type)).toEqual(['session'])
  const call = { id: 'call-1', name: 'read', arguments: { file_path: 'src/a.ts' } }
  const entries = [turnStart(1), user('Fix the failing test.'), assistant('', [call]), result('call-1', 'read', '1\tconst a = 1')]
  for (const entry of entries) {
    store.append(entry)
    expect(JSON.parse(fileLines(store).at(-1)!)).toEqual(entry)
  }
  expect(readFileSync(sessionFile(store), 'utf8').endsWith('\n')).toBe(true)
  expect(fileLines(store)).toHaveLength(5)
  expect(store.entries().slice(1)).toEqual(entries)
})

test('ISC-97: entries survive the process being killed right after append', async () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const script = `
    import { createSession } from ${JSON.stringify(join(import.meta.dir, '../src/session/store.ts'))}
    const store = createSession(${JSON.stringify(home)}, ${JSON.stringify(repo)}, { model: 'm', system: 's', tools: [] })
    store.append({ type: 'turn_start', turn: 1, at: new Date().toISOString() })
    store.append({ type: 'user', id: 'u1', text: 'keep me', synthetic: false, at: new Date().toISOString() })
    process.kill(process.pid, 'SIGKILL')
  `
  const child = Bun.spawn([process.execPath, '-e', script], { stdout: 'ignore', stderr: 'ignore' })
  try {
    await child.exited
    expect(child.signalCode).toBe('SIGKILL')
  } finally {
    child.kill('SIGKILL')
  }
  const { store } = loadSession(home, repo, 'latest')
  expect(store.entries().map((entry) => entry.type)).toEqual(['session', 'turn_start', 'user', 'turn_end'])
  expect(store.entries()[2]).toMatchObject({ type: 'user', text: 'keep me' })
})

test('ISC-98: latest restores the newest session of the folder with its earlier entries', () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const first = createSession(home, repo, init)
  first.append(user('first task'))
  const second = createSession(home, repo, init)
  for (const entry of [turnStart(1), user('second task'), assistant('Done.'), turnEnd(1)]) second.append(entry)
  createSession(home, tmp('other'), init).append(user('another folder'))

  const { store, repaired } = loadSession(home, repo, 'latest')
  expect(store.id).toBe(second.id)
  expect(store.dir).toBe(second.dir)
  expect(store.cwd).toBe(realpathSync(repo))
  expect(store.entries()).toEqual([...second.entries()])
  expect(store.entries().map((entry) => entry.type)).toEqual(['session', 'turn_start', 'user', 'assistant', 'turn_end'])
  expect(repaired).toEqual(clean)

  const next = user('and one more thing')
  store.append(next)
  expect(loadSession(home, repo, second.id).store.entries().at(-1)).toEqual(next)
  expect(loadSession(home, repo, first.id).store.entries()).toEqual([...first.entries()])
})

test('ISC-98: the session written to last is the newest, whatever its id', () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const older = createSession(home, repo, init)
  older.append(user('older'))
  const newer = createSession(home, repo, init)
  newer.append(user('newer'))
  utimesSync(sessionFile(newer), new Date('2026-12-01T10:00:00Z'), new Date('2026-12-01T10:00:00Z'))
  utimesSync(sessionFile(older), new Date('2026-12-02T10:00:00Z'), new Date('2026-12-02T10:00:00Z'))
  expect(older.id < newer.id).toBe(true)
  expect(listSessions(home, repo).map((session) => session.id)).toEqual([older.id, newer.id])
  expect(loadSession(home, repo, 'latest').store.id).toBe(older.id)
})

test('ISC-98: a session left empty does not hide the one before it', () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const empty = createSession(home, repo, init)
  expect(loadSession(home, repo, 'latest').store.id).toBe(empty.id)
  const worked = createSession(home, repo, init)
  worked.append(user('real work'))
  const opened = createSession(home, repo, init)
  opened.append(user('Continue where the last session stopped.', true))
  expect(listSessions(home, repo)[0]?.id).toBe(opened.id)
  expect(loadSession(home, repo, 'latest').store.id).toBe(worked.id)
})

test('ISC-99: an unanswered tool call is settled with a result that says its outcome is unknown', () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const session = createSession(home, repo, init)
  const calls = [
    { id: 'c1', name: 'read', arguments: { file_path: 'src/a.ts' } },
    { id: 'c2', name: 'bash', arguments: { timeout: 60, command: 'bun   test\nsrc' } },
    { id: 'c3', name: 'todo', arguments: {} },
  ]
  for (const entry of [turnStart(1), user('go'), assistant('', calls), result('c1', 'read', 'file text')]) session.append(entry)
  const before = readFileSync(sessionFile(session), 'utf8')

  const { store, repaired } = loadSession(home, repo, session.id)
  expect(repaired).toEqual({ settledCalls: 2, closedTurn: true, droppedLine: false })
  const added = store.entries().slice(-3)
  expect(added[0]).toMatchObject({ type: 'tool', callId: 'c2', name: 'bash', ok: false, target: 'bun test src' })
  expect(added[1]).toMatchObject({ type: 'tool', callId: 'c3', name: 'todo', ok: false, target: '' })
  for (const entry of added.slice(0, 2)) {
    if (entry.type !== 'tool') throw new Error('expected a tool entry')
    expect(entry.content).toContain('interrupted')
    expect(entry.content).toContain('outcome is unknown')
    expect(entry.content).toContain('Check the current state before repeating it')
  }
  expect(added[2]).toMatchObject({ type: 'turn_end', turn: 1, outcome: 'cancelled', report: { outcome: 'cancelled', steps: 1, files: [], check: { status: 'none' } } })
  expect(new Set(store.entries().map((entry) => ('id' in entry ? entry.id : entry.type))).size).toBe(store.entries().length)

  const after = readFileSync(sessionFile(session), 'utf8')
  expect(after.startsWith(before)).toBe(true)
  expect(after.slice(before.length).trimEnd().split('\n').map((line) => JSON.parse(line))).toEqual(added)

  const again = loadSession(home, repo, session.id)
  expect(again.repaired).toEqual(clean)
  expect(again.store.entries()).toEqual([...store.entries()])
  expect(readFileSync(sessionFile(session), 'utf8')).toBe(after)
})

test('ISC-99: every unanswered call gets exactly one result, and a closed turn keeps the ledger of the turn before', () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const session = createSession(home, repo, init)
  const ledger = createLedger()
  ledger.setTodos([
    { text: 'write the parser', done: false },
    { text: 'read the spec', done: true },
  ])
  ledger.noteFileChange('src/a.ts', 'a\n', 'b\n', 1)
  const same = (id: string): ToolCall => ({ id, name: 'bash', arguments: { command: 'bun test' } })
  for (const entry of [
    turnStart(1),
    user('one'),
    assistant('', [same('call_0')]),
    result('call_0', 'bash', 'ok'),
    turnEnd(1, ledger),
    turnStart(2),
    user('two'),
    assistant('', [same('call_0'), same('call_1')]),
    result('call_0', 'bash', 'ok'),
    assistant('', [same('call_0')]),
  ]) {
    session.append(entry)
  }
  const { store, repaired } = loadSession(home, repo, session.id)
  expect(repaired).toEqual({ settledCalls: 2, closedTurn: true, droppedLine: false })
  const added = store.entries().slice(-3)
  expect(added.map((entry) => (entry.type === 'tool' ? entry.callId : entry.type))).toEqual(['call_1', 'call_0', 'turn_end'])
  const end = added[2]
  if (end?.type !== 'turn_end') throw new Error('expected a turn_end entry')
  expect(end.turn).toBe(2)
  expect(end.report.steps).toBe(2)
  expect(end.report.todosOpen).toBe(1)
  expect(end.ledger).toEqual(ledger.toJSON())
  expect(createLedger(end.ledger).todos()).toEqual(ledger.todos())
})

test('ISC-100: a cut last line is dropped and the rest of the session loads', () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const session = createSession(home, repo, init)
  for (const entry of [turnStart(1), user('whole'), assistant('Done.'), turnEnd(1)]) session.append(entry)
  const whole = readFileSync(sessionFile(session), 'utf8')
  appendFileSync(sessionFile(session), Buffer.concat([Buffer.from('{"type":"user","id":"u9","text":"half a li'), Buffer.from([0xe2, 0x82])]))

  const listed = listSessions(home, repo)
  expect(listed.map((meta) => meta.id)).toEqual([session.id])
  expect(readFileSync(sessionFile(session), 'utf8')).not.toBe(whole)

  const { store, repaired } = loadSession(home, repo, session.id)
  expect(repaired).toEqual({ settledCalls: 0, closedTurn: false, droppedLine: true })
  expect(store.entries()).toEqual([...session.entries()])
  expect(readFileSync(sessionFile(session), 'utf8')).toBe(whole)

  const next = user('after the crash')
  store.append(next)
  expect(fileLines(store).map((line) => JSON.parse(line))).toEqual([...session.entries(), next])
  expect(loadSession(home, repo, session.id).repaired).toEqual(clean)
})

test('ISC-100: a line cut in the middle of a turn is dropped before the turn is closed', () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const session = createSession(home, repo, init)
  for (const entry of [turnStart(1), user('go'), assistant('', [{ id: 'c1', name: 'edit', arguments: { file_path: 'a.ts' } }])]) session.append(entry)
  appendFileSync(sessionFile(session), '{"type":"tool","id":"t1","callId":"c1","name":"edit","ok":true,"content":"Edited a.ts li')
  const { store, repaired } = loadSession(home, repo, session.id)
  expect(repaired).toEqual({ settledCalls: 1, closedTurn: true, droppedLine: true })
  expect(store.entries().map((entry) => entry.type)).toEqual(['session', 'turn_start', 'user', 'assistant', 'tool', 'turn_end'])
  expect(store.entries()[4]).toMatchObject({ callId: 'c1', ok: false })
  expect(fileLines(store).map((line) => JSON.parse(line))).toEqual([...store.entries()])
})

test('ISC-101: resuming from another folder is refused with the folder to change to', () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const other = tmp('other')
  const session = createSession(home, repo, init)
  session.append(user('task'))
  createSession(home, other, init)
  const untouched = readFileSync(sessionFile(session), 'utf8')

  let message = ''
  try {
    loadSession(home, other, session.id)
  } catch (error) {
    message = (error as Error).message
  }
  expect(message).toContain(session.id)
  expect(message).toContain(realpathSync(repo))
  expect(message).toContain('Change to that folder')
  expect(readFileSync(sessionFile(session), 'utf8')).toBe(untouched)

  expect(() => loadSession(home, repo, '20200101-000000-0000')).toThrow('No session 20200101-000000-0000 was found')
  expect(() => loadSession(home, repo, '../../../etc')).toThrow('No session')
  expect(() => loadSession(home, tmp('fresh'), 'latest')).toThrow("There's no session to continue")

  const link = join(tmp('links'), 'repo-link')
  symlinkSync(repo, link)
  expect(loadSession(home, link, session.id).store.id).toBe(session.id)
})

test('ISC-113: session files live under <home>/sessions/<project>/ with owner-only permissions', () => {
  const home = join(tmp('home'), '.hyperal')
  const repo = join(tmp('work'), '.My Repo!')
  mkdirSync(repo)
  const store = createSession(home, repo, init)
  const project = projectDir(home, repo)

  expect(project.startsWith(`${join(home, 'sessions')}/`)).toBe(true)
  expect(basename(project)).toMatch(/^My-Repo-[0-9a-f]{8}$/)
  expect(store.id).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/)
  expect(store.dir).toBe(join(project, store.id))
  expect(existsSync(sessionFile(store))).toBe(true)

  const mode = (path: string): number => statSync(path).mode & 0o777
  for (const dir of [home, join(home, 'sessions'), project, store.dir, join(store.dir, 'checkpoints'), join(store.dir, 'spill')]) expect(mode(dir)).toBe(0o700)
  expect(mode(sessionFile(store))).toBe(0o600)
  store.append(user('still private'))
  expect(mode(sessionFile(store))).toBe(0o600)

  const twin = join(tmp('elsewhere'), '.My Repo!')
  mkdirSync(twin)
  expect(projectDir(home, twin)).not.toBe(project)
  const link = join(tmp('links'), 'link')
  symlinkSync(repo, link)
  expect(projectDir(home, link)).toBe(project)
})

test('ISC-114: listSessions gives each session of the folder its id, time and first prompt, newest first', () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const long = `  Fix the\n failing   parser test ${'x'.repeat(100)}`
  const first = createSession(home, repo, init)
  for (const entry of [turnStart(1), user('A note the harness wrote.', true), user(long), assistant('Done.'), turnEnd(1), turnStart(2), user('later')]) first.append(entry)
  first.append(turnEnd(2))
  const second = createSession(home, repo, { ...init, model: 'other-model' })
  for (const entry of [turnStart(1), user('second task'), assistant('', [{ id: 'c1', name: 'grep', arguments: { type: 'turn_end' } }])]) second.append(entry)
  createSession(home, tmp('other'), init).append(user('another folder'))

  const list = listSessions(home, repo)
  const head = first.entries()[0]
  if (head?.type !== 'session') throw new Error('expected the session entry first')
  expect(list).toEqual([
    {
      id: second.id,
      cwd: realpathSync(repo),
      model: 'other-model',
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      firstPrompt: 'second task',
      prompts: 1,
      interrupted: true,
      path: sessionFile(second),
    },
    {
      id: first.id,
      cwd: realpathSync(repo),
      model: 'test-model',
      createdAt: head.createdAt,
      updatedAt: expect.any(String),
      firstPrompt: `Fix the failing parser test ${'x'.repeat(100)}`.slice(0, 80),
      prompts: 2,
      interrupted: false,
      path: sessionFile(first),
    },
  ])
  expect(list[1]?.firstPrompt).toHaveLength(80)
  expect(Math.abs(Date.parse(list[0]?.createdAt ?? '') - Date.now())).toBeLessThan(60_000)
  expect(listSessions(home, tmp('none'))).toEqual([])
})

test('ISC-115: pruneSessions deletes the oldest sessions beyond the kept count', () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const other = tmp('other')
  const ids = Array.from({ length: 33 }, () => createSession(home, repo, init).id)
  createSession(home, other, init)
  expect(new Set(ids).size).toBe(33)
  expect([...ids].sort()).toEqual(ids)

  expect(pruneSessions(home, repo, 30)).toBe(3)
  const project = projectDir(home, repo)
  expect(listSessions(home, repo).map((session) => session.id)).toEqual(ids.slice(3).reverse())
  for (const id of ids.slice(0, 3)) expect(existsSync(join(project, id))).toBe(false)
  expect(listSessions(home, other)).toHaveLength(1)
  expect(pruneSessions(home, repo, 30)).toBe(0)
  expect(pruneSessions(home, tmp('never-used'), 30)).toBe(0)
})

test('ISC-115: a session that was written to recently counts as new', () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const stores = Array.from({ length: 5 }, () => createSession(home, repo, init))
  stores.forEach((store, i) => {
    const when = new Date(Date.parse('2026-12-01T10:00:00Z') + i * 1000)
    utimesSync(sessionFile(store), when, when)
  })
  const resumed = new Date('2026-12-05T10:00:00Z')
  utimesSync(sessionFile(stores[0]!), resumed, resumed)
  expect(pruneSessions(home, repo, 3)).toBe(2)
  expect(listSessions(home, repo).map((session) => session.id)).toEqual([stores[0]!.id, stores[4]!.id, stores[3]!.id])
})
