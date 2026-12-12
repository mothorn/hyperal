import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createCheckpointStore } from '../src/session/checkpoint.ts'
import { checkTrust, createLedger } from '../src/session/ledger.ts'
import { createSession, listSessions, loadSession, pruneSessions } from '../src/session/store.ts'
import type { CheckpointStore, CommandRecord, Entry, Ledger, SessionStore } from '../src/types.ts'

const made: string[] = []
const children: Bun.Subprocess[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill('SIGKILL')
    await child.exited
  }
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tmp(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `asterow-${name}-`))
  made.push(dir)
  return dir
}

const STORE = join(import.meta.dir, '../src/session/store.ts')
const at = (): string => new Date().toISOString()
const turnStart = (turn: number): Entry => ({ type: 'turn_start', turn, at: at() })
const user = (text: string): Entry => ({ type: 'user', id: crypto.randomUUID(), text, synthetic: false, at: at() })
const sessionFile = (store: SessionStore): string => join(store.dir, 'session.jsonl')
const lockFile = (dir: string): string => join(dir, 'session.lock')

// A second process that opens a session, starts a turn and keeps the session open until told to stop.
async function otherTerminal(home: string, repo: string): Promise<{ id: string; dir: string; stop: () => Promise<void>; kill: () => Promise<void> }> {
  const script = `
    import { createSession } from ${JSON.stringify(STORE)}
    const store = createSession(${JSON.stringify(home)}, ${JSON.stringify(repo)}, { model: 'm', system: 's', tools: [] })
    store.append({ type: 'turn_start', turn: 1, at: new Date().toISOString() })
    store.append({ type: 'user', id: 'u1', text: 'a long running task', synthetic: false, at: new Date().toISOString() })
    store.append({ type: 'assistant', id: 'a1', text: '', toolCalls: [{ id: 'c1', name: 'bash', arguments: { command: 'bun test' } }], reason: 'stop', promptTokens: null, outputTokens: null, at: new Date().toISOString() })
    console.log(JSON.stringify({ id: store.id, dir: store.dir }))
    await Bun.stdin.text()
  `
  const child = Bun.spawn([process.execPath, '-e', script], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' })
  children.push(child)
  const reader = child.stdout.getReader()
  let seen = ''
  while (!seen.includes('\n')) {
    const chunk = await reader.read()
    if (chunk.done) throw new Error('The second process ended before it opened its session.')
    seen += new TextDecoder().decode(chunk.value)
  }
  const { id, dir } = JSON.parse(seen) as { id: string; dir: string }
  return {
    id,
    dir,
    stop: async () => {
      child.stdin.end()
      await child.exited
    },
    kill: async () => {
      child.kill('SIGKILL')
      await child.exited
    },
  }
}

test('ISC-116: a session another live process holds is not offered as an unfinished task', async () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const other = await otherTerminal(home, repo)
  const live = listSessions(home, repo)
  expect(live.map((found) => found.id)).toEqual([other.id])
  expect(live[0]?.interrupted).toBe(false)

  await other.kill()
  expect(listSessions(home, repo)[0]?.interrupted).toBe(true)
})

test('ISC-171: loading a session another live process holds is refused and its file stays as it was', async () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const other = await otherTerminal(home, repo)
  const file = join(other.dir, 'session.jsonl')
  const before = readFileSync(file, 'utf8')

  expect(() => loadSession(home, repo, other.id)).toThrow(other.id)
  expect(() => loadSession(home, repo, other.id)).toThrow('another terminal')
  expect(() => loadSession(home, repo, 'latest')).toThrow('another terminal')
  expect(readFileSync(file, 'utf8')).toBe(before)
  expect(before).not.toContain('interrupted')
  expect(before).not.toContain('turn_end')

  await other.stop()
  expect(existsSync(lockFile(other.dir))).toBe(false)
  const { store, repaired } = loadSession(home, repo, other.id)
  expect(repaired).toEqual({ settledCalls: 1, closedTurn: true, droppedLine: false })
  expect(store.entries().at(-1)).toMatchObject({ type: 'turn_end', outcome: 'cancelled' })
})

test('ISC-98: --continue loads the newest session no other process holds', async () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const older = createSession(home, repo, { model: 'm', system: 's', tools: [] })
  older.append(turnStart(1))
  older.append(user('the work that was left'))
  await Bun.sleep(20)
  const other = await otherTerminal(home, repo)

  const { store, repaired } = loadSession(home, repo, 'latest')
  expect(store.id).toBe(older.id)
  expect(repaired.closedTurn).toBe(true)
  expect(readFileSync(join(other.dir, 'session.jsonl'), 'utf8')).not.toContain('turn_end')
})

test('ISC-171: a lock left behind by a process that is gone does not block loading', async () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const other = await otherTerminal(home, repo)
  expect(existsSync(lockFile(other.dir))).toBe(true)
  await other.kill()
  expect(existsSync(lockFile(other.dir))).toBe(true)

  const { store, repaired } = loadSession(home, repo, other.id)
  expect(repaired.closedTurn).toBe(true)
  expect(store.entries().at(-1)).toMatchObject({ type: 'turn_end' })
  expect(readFileSync(lockFile(other.dir), 'utf8').trim()).toBe(String(process.pid))
})

test('ISC-171: pruning never deletes a session another live process holds', async () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const other = await otherTerminal(home, repo)
  await Bun.sleep(20)
  const newest = createSession(home, repo, { model: 'm', system: 's', tools: [] })
  newest.append(user('newer'))

  expect(pruneSessions(home, repo, 1)).toBe(0)
  expect(existsSync(other.dir)).toBe(true)
  await other.kill()
  expect(pruneSessions(home, repo, 1)).toBe(1)
  expect(existsSync(other.dir)).toBe(false)
})

test('ISC-97: an append that fails partway leaves no partial line, so the next entry is read back whole', async () => {
  const home = tmp('home')
  const repo = tmp('repo')
  const script = `
    import { createSession } from ${JSON.stringify(STORE)}
    const store = createSession(${JSON.stringify(home)}, ${JSON.stringify(repo)}, { model: 'm', system: 's', tools: [] })
    const code = (run) => { try { run(); return 'ok' } catch (error) { return error.code ?? String(error) } }
    const first = code(() => store.append({ type: 'user', id: 'big', text: 'x'.repeat(30000), synthetic: false, at: 'now' }))
    const second = code(() => store.append({ type: 'turn_start', turn: 1, at: 'now' }))
    console.log(JSON.stringify({ first, second, dir: store.dir, kept: store.entries().length }))
  `
  const child = Bun.spawn(['sh', '-c', 'ulimit -f 4 && exec "$0" -e "$1"', process.execPath, script], { stdout: 'pipe', stderr: 'pipe' })
  children.push(child)
  const out = JSON.parse((await new Response(child.stdout).text()).trim()) as { first: string; second: string; dir: string; kept: number }
  await child.exited

  expect(out.first).toBe('EFBIG')
  expect(out.second).toBe('ok')
  expect(out.kept).toBe(2)
  const raw = readFileSync(join(out.dir, 'session.jsonl'), 'utf8')
  expect(raw.endsWith('\n')).toBe(true)
  expect(raw.trimEnd().split('\n').map((line) => (JSON.parse(line) as { type: string }).type)).toEqual(['session', 'turn_start'])
  const { store, repaired } = loadSession(home, repo, 'latest')
  expect(repaired).toEqual({ settledCalls: 0, closedTurn: true, droppedLine: false })
  expect(store.entries().map((entry) => entry.type)).toEqual(['session', 'turn_start', 'turn_end'])
})

const ran = (command: string, exitCode: number | null = 0, more: Partial<CommandRecord> = {}): CommandRecord => ({
  command,
  exitCode,
  timedOut: false,
  lastLine: '',
  step: 1,
  readOnly: false,
  ...more,
})

const close = (ledger: Ledger) => ledger.report({ outcome: 'done', steps: 3, durationMs: 1200, contextPct: 41, otherChanged: [], message: null })

test('ISC-140: a fallback that can succeed, a negation or a loop does not make a failing check read as passed', () => {
  const untrusted = [
    'bun test || cat out.log',
    'bun test || cat test-output.log',
    'bun test || printf "failed\\n"',
    'bun test || { cat out.log; }',
    'bun test && echo ok || echo bad',
    'if bun test; then echo ok; fi',
    'if bun test; then echo ok; else echo bad; fi',
    'for f in a b; do bun test $f; done',
    'while ! bun test; do sleep 1; done',
    '! bun test',
    'cd app && ! bun test',
  ]
  for (const command of untrusted) {
    expect([command, checkTrust(command).trusted]).toEqual([command, false])
    const ledger = createLedger()
    ledger.beginTurn()
    ledger.noteFileChange('a.ts', 'a\n', 'b\n', 1)
    ledger.noteCommand(ran(command, 0, { lastLine: 'ok' }))
    expect([command, close(ledger).check.status]).toEqual([command, 'untrusted'])
  }
  const trusted = [
    'bun test || exit 1',
    'bun test || false',
    'bun test || { cat out.log; exit 1; }',
    'bun test || (echo failed; exit 1)',
    'if [ -f bun.lock ]; then bun install; fi; bun test',
    'for f in a b; do echo $f; done; bun test',
    'bun test && echo done',
  ]
  for (const command of trusted) expect([command, checkTrust(command).trusted]).toEqual([command, true])
})

test('ISC-139: a command that is not a check, run after a failed check, does not replace it', () => {
  const ledger = createLedger()
  ledger.beginTurn()
  ledger.noteFileChange('src/a.ts', 'a\n', 'b\n', 1)
  ledger.noteCommand(ran('bun test', 1, { lastLine: '1 fail' }))
  ledger.noteCommand(ran('rm -f coverage.log', 0))
  expect(close(ledger).check).toEqual({ status: 'failed', command: 'bun test', exitCode: 1, lastLine: '1 fail' })
  expect(ledger.facts()).toContain('Last check: `bun test` exited with code 1.')

  ledger.noteCommand(ran('mkdir -p out && touch out/x', 0))
  ledger.noteCommand(ran('rm -rf build', 0))
  expect(close(ledger).check.status).toBe('failed')

  ledger.noteCommand(ran('bun test', 0, { lastLine: '2 pass' }))
  expect(close(ledger).check).toEqual({ status: 'passed', command: 'bun test', exitCode: 0, lastLine: '2 pass' })
})

test('ISC-139: a different check that runs afterwards replaces the failed one, and an edit ends the failure', () => {
  const ledger = createLedger()
  ledger.beginTurn()
  ledger.noteFileChange('src/a.ts', 'a\n', 'b\n', 1)
  ledger.noteCommand(ran('bun test', 1))
  ledger.noteCommand(ran('bun run typecheck', 0))
  expect(close(ledger).check).toMatchObject({ status: 'passed', command: 'bun run typecheck' })

  const second = createLedger()
  second.beginTurn()
  second.noteFileChange('src/a.ts', 'a\n', 'b\n', 1)
  second.noteCommand(ran('bun test', 1))
  second.noteFileChange('src/a.ts', 'b\n', 'c\n', 2)
  expect(close(second).check.status).toBe('none')
  second.noteCommand(ran('./ci/run-all.sh', 0))
  expect(close(second).check).toMatchObject({ status: 'passed', command: './ci/run-all.sh' })
})

test('ISC-140: a check whose status proves nothing is not replaced by a cleanup command either', () => {
  const ledger = createLedger()
  ledger.beginTurn()
  ledger.noteFileChange('src/a.ts', 'a\n', 'b\n', 1)
  ledger.noteCommand(ran('bun test | tail -5', 0, { lastLine: '1 fail' }))
  ledger.noteCommand(ran('rm -f coverage.log', 0))
  expect(close(ledger).check).toMatchObject({ status: 'untrusted', command: 'bun test | tail -5' })
  ledger.noteCommand(ran('bun test', 0))
  expect(close(ledger).check).toMatchObject({ status: 'passed', command: 'bun test' })
})

test('ISC-69: a token in a command or its last line is redacted in the report and in the compaction facts', () => {
  const token = `ghp_${'a1B2'.repeat(9)}`
  const ledger = createLedger()
  ledger.beginTurn()
  ledger.noteFileChange('src/a.ts', 'a\n', 'b\n', 1)
  ledger.noteCommand(ran(`curl -H "Authorization: token ${token}" https://example.test/check`, 1, { lastLine: token }))
  const report = close(ledger)
  expect(report.check.lastLine).toBe('[REDACTED]')
  expect(report.check.command).toContain('[REDACTED]')
  expect(JSON.stringify(report)).not.toContain(token)
  expect(ledger.facts()).toContain('Its last line: [REDACTED]')
  expect(ledger.facts()).not.toContain(token)
  expect(ledger.facts()).not.toContain('ghp_')
})

// What a file tool does around a change: capture, write, record. content null deletes.
async function agentWrite(store: CheckpointStore, abs: string, content: string | null, turn: number): Promise<void> {
  await store.capture(abs, turn)
  if (content === null) rmSync(abs, { force: true })
  else {
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  await store.recordWrite(abs, turn, content)
}

function workspace(files: Record<string, string>): { ws: string; store: CheckpointStore; abs: (name: string) => string } {
  const ws = tmp('ckpt-ws')
  const session = tmp('ckpt-session')
  for (const [name, content] of Object.entries(files)) writeFileSync(join(ws, name), content)
  return { ws, store: createCheckpointStore(session, ws), abs: (name) => join(ws, name) }
}

test('ISC-152: /diff lists a file a later turn changed, although an earlier turn left it as it found it', async () => {
  const t = workspace({ 'a.txt': 'A\n' })
  await agentWrite(t.store, t.abs('a.txt'), 'B\n', 1)
  await agentWrite(t.store, t.abs('a.txt'), 'A\n', 1)
  expect(await t.store.diff('session')).toEqual([])
  await agentWrite(t.store, t.abs('a.txt'), 'C\n', 2)

  const diffs = await t.store.diff('session')
  expect(diffs.map((diff) => diff.path)).toEqual(['a.txt'])
  expect(diffs[0]).toMatchObject({ created: false, deleted: false, added: 1, removed: 1 })
  expect(diffs[0]!.patch).toContain('-A')
  expect(diffs[0]!.patch).toContain('+C')
  expect((await t.store.diff({ turn: 2 })).map((diff) => diff.path)).toEqual(['a.txt'])
})

test('ISC-153: after /undo, a change the user makes to the file is not shown as the agent’s', async () => {
  const t = workspace({ 'b.txt': 'orig\n' })
  await agentWrite(t.store, t.abs('b.txt'), 'agent\n', 3)
  await agentWrite(t.store, t.abs('made.txt'), 'by the agent\n', 3)
  expect((await t.store.diff('session')).map((diff) => diff.path)).toEqual(['b.txt', 'made.txt'])
  expect(await t.store.undo(3)).toEqual({ restored: ['b.txt'], deleted: ['made.txt'], skipped: [] })
  expect(await t.store.diff('session')).toEqual([])

  writeFileSync(t.abs('b.txt'), 'user edit\n')
  writeFileSync(t.abs('made.txt'), 'by the user\n')
  expect(await t.store.diff('session')).toEqual([])
})

test('ISC-152: an earlier turn that was undone does not hide what a later turn changed', async () => {
  const t = workspace({ 'a.txt': 'A\n' })
  await agentWrite(t.store, t.abs('a.txt'), 'B\n', 1)
  await t.store.undo(1)
  writeFileSync(t.abs('a.txt'), 'U\n')
  await agentWrite(t.store, t.abs('a.txt'), 'C\n', 2)

  const diffs = await t.store.diff('session')
  expect(diffs).toHaveLength(1)
  expect(diffs[0]!.patch).toContain('-U')
  expect(diffs[0]!.patch).toContain('+C')
  expect(diffs[0]!.patch).not.toContain('-A')
})

test('ISC-172: /diff still shows an agent change that /undo left alone because the user changed the file after it', async () => {
  const t = workspace({ 'a.txt': 'A\n' })
  await agentWrite(t.store, t.abs('a.txt'), 'B\n', 1)
  writeFileSync(t.abs('a.txt'), 'B and the user\n')
  expect(await t.store.undo(1)).toMatchObject({ restored: [], skipped: [{ path: 'a.txt' }] })

  const diffs = await t.store.diff('session')
  expect(diffs.map((diff) => diff.path)).toEqual(['a.txt'])
  expect(diffs[0]!.patch).toContain('-A')
  expect(diffs[0]!.patch).toContain('+B and the user')
})
