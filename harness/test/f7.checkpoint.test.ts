import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { defaultConfig } from '../src/config.ts'
import { createCheckpointStore } from '../src/session/checkpoint.ts'
import { createLedger } from '../src/session/ledger.ts'
import { editTool } from '../src/tools/edit.ts'
import { readTool } from '../src/tools/read.ts'
import { createFileTracker } from '../src/tools/tracker.ts'
import { writeTool } from '../src/tools/write.ts'
import type { CheckpointStore, ToolContext } from '../src/types.ts'

const made: string[] = []

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function put(root: string, name: string, content: string): void {
  mkdirSync(dirname(join(root, name)), { recursive: true })
  writeFileSync(join(root, name), content)
}

// The workspace path is deliberately the one os.tmpdir() gives, not its real path, which differs on macOS.
function setup(files: Record<string, string> = {}) {
  const ws = mkdtempSync(join(tmpdir(), 'hyperal-ckpt-ws-'))
  const session = mkdtempSync(join(tmpdir(), 'hyperal-ckpt-session-'))
  made.push(ws, session)
  for (const [name, content] of Object.entries(files)) put(ws, name, content)
  const store = createCheckpointStore(session, ws)
  return { ws, session, store, reopen: () => createCheckpointStore(session, ws), abs: (name: string) => join(ws, name) }
}

type Setup = ReturnType<typeof setup>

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

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)]))
}

const savedContents = (session: string): string[] => filesUnder(join(session, 'checkpoints')).map((file) => readFileSync(file, 'utf8'))

const text = (t: Setup, name: string): string => readFileSync(t.abs(name), 'utf8')

// The real write, edit and read tools on the real checkpoint store.
function tools(t: Setup) {
  const files = createFileTracker()
  const ledger = createLedger()
  const context = (turn: number): ToolContext => ({
    workspace: t.ws,
    sessionDir: t.session,
    signal: new AbortController().signal,
    config: { ...defaultConfig({}), sandbox: false },
    files,
    checkpoints: t.store,
    ledger,
    turn,
    step: 1,
  })
  return {
    read: async (path: string, turn = 1) => void (await (await readTool.plan({ file_path: path }, context(turn))).run()),
    write: async (path: string, content: string, turn = 1) => void (await (await writeTool.plan({ file_path: path, content }, context(turn))).run()),
    edit: async (path: string, from: string, to: string, turn = 1) => void (await (await editTool.plan({ file_path: path, old_string: from, new_string: to }, context(turn))).run()),
  }
}

test('ISC-151: capture saves the content a file has before the change, not the content it has later', async () => {
  const t = setup({ 'a.txt': 'one\n' })
  await t.store.capture(t.abs('a.txt'), 1)
  writeFileSync(t.abs('a.txt'), 'two\n')
  expect(savedContents(t.session)).toContain('one\n')
  expect(savedContents(t.session)).not.toContain('two\n')
  await t.store.recordWrite(t.abs('a.txt'), 1, 'two\n')
  expect((await t.reopen().undo(1)).restored).toEqual(['a.txt'])
  expect(text(t, 'a.txt')).toBe('one\n')
})

test('ISC-151: a file that does not exist yet is saved as absent, not as an empty file', async () => {
  const t = setup()
  await agentWrite(t.store, t.abs('new.txt'), 'fresh\n', 1)
  const [diff] = await t.reopen().diff({ turn: 1 })
  expect(diff?.created).toBe(true)
  expect(diff?.patch).toContain('--- /dev/null')
})

test("ISC-151: only a file's first touch in a turn is saved; later touches keep the first content", async () => {
  const t = setup({ 'a.txt': 'one\n' })
  await t.store.capture(t.abs('a.txt'), 1)
  writeFileSync(t.abs('a.txt'), 'two\n')
  await t.store.capture(t.abs('a.txt'), 1)
  writeFileSync(t.abs('a.txt'), 'three\n')
  await t.store.recordWrite(t.abs('a.txt'), 1, 'three\n')
  await t.store.undo(1)
  expect(text(t, 'a.txt')).toBe('one\n')
})

test('ISC-151: the write and edit tools save the earlier content before they change a file', async () => {
  const t = setup({ 'a.txt': 'one\ntwo\n', 'b.txt': 'keep\n' })
  const run = tools(t)
  await run.read('a.txt')
  await run.edit('a.txt', 'two', '2')
  await run.read('b.txt')
  await run.write('b.txt', 'replaced\n')
  await run.write('deep/new.txt', 'fresh\n')
  expect(savedContents(t.session)).toContain('one\ntwo\n')
  expect(savedContents(t.session)).toContain('keep\n')
  const later = t.reopen()
  expect((await later.diff('session')).map((d) => [d.path, d.created])).toEqual([['a.txt', false], ['b.txt', false], ['deep/new.txt', true]])
  const result = await later.undo(1)
  expect(result.restored).toEqual(['a.txt', 'b.txt'])
  expect(result.deleted).toEqual(['deep/new.txt'])
  expect(text(t, 'a.txt')).toBe('one\ntwo\n')
  expect(text(t, 'b.txt')).toBe('keep\n')
  expect(existsSync(t.abs('deep/new.txt'))).toBe(false)
})

test("ISC-152: the session diff is a unified diff from each file's content before the agent's first change to what is on disk now", async () => {
  const t = setup({ 'a.txt': 'one\ntwo\nthree\n', 'b.txt': 'b1\n' })
  await agentWrite(t.store, t.abs('a.txt'), 'one\n2\nthree\n', 1)
  await agentWrite(t.store, t.abs('b.txt'), 'b1\nb2\n', 1)
  await agentWrite(t.store, t.abs('a.txt'), 'one\n2\nthree\nfour\n', 2)
  const diffs = await t.store.diff('session')
  expect(diffs.map((d) => d.path)).toEqual(['a.txt', 'b.txt'])
  const [a, b] = diffs
  expect(a?.patch.split('\n').slice(0, 2)).toEqual(['--- a/a.txt', '+++ b/a.txt'])
  expect(a?.patch).toContain('-two\n+2\n')
  expect(a?.patch).toContain('+four')
  expect([a?.added, a?.removed, a?.created, a?.deleted]).toEqual([2, 1, false, false])
  expect([b?.added, b?.removed]).toEqual([1, 0])
})

test('ISC-152: the diff of one turn runs from the content before that turn, and a new process sees the same diffs', async () => {
  const t = setup({ 'a.txt': 'one\n', 'b.txt': 'b\n' })
  await agentWrite(t.store, t.abs('a.txt'), 'two\n', 1)
  await agentWrite(t.store, t.abs('a.txt'), 'three\n', 2)
  await agentWrite(t.store, t.abs('b.txt'), 'b2\n', 1)
  const turn2 = await t.reopen().diff({ turn: 2 })
  expect(turn2.map((d) => d.path)).toEqual(['a.txt'])
  expect(turn2[0]?.patch).toContain('-two\n+three')
  expect(turn2[0]?.patch).not.toContain('-one')
  const turn1 = await t.reopen().diff({ turn: 1 })
  expect(turn1.map((d) => d.path)).toEqual(['a.txt', 'b.txt'])
  expect(turn1[0]?.patch).toContain('-one\n+three')
  expect(await t.reopen().diff({ turn: 3 })).toEqual([])
})

test('ISC-152: a deleted file shows as deleted and a change the agent undid by hand shows nothing', async () => {
  const t = setup({ 'gone.txt': 'bye\n', 'same.txt': 'x\n' })
  await agentWrite(t.store, t.abs('gone.txt'), null, 1)
  await agentWrite(t.store, t.abs('same.txt'), 'y\n', 1)
  await agentWrite(t.store, t.abs('same.txt'), 'x\n', 2)
  const diffs = await t.store.diff('session')
  expect(diffs.map((d) => [d.path, d.deleted])).toEqual([['gone.txt', true]])
  expect(diffs[0]?.patch).toContain('+++ /dev/null')
})

test('ISC-153: a file only the user changed never appears in the diff', async () => {
  const t = setup({ 'agent.txt': 'a\n', 'user.txt': 'u\n' })
  await agentWrite(t.store, t.abs('agent.txt'), 'a2\n', 1)
  writeFileSync(t.abs('user.txt'), 'u changed by the user\n')
  put(t.ws, 'user-new.txt', 'created by the user\n')
  expect((await t.store.diff('session')).map((d) => d.path)).toEqual(['agent.txt'])
  expect((await t.reopen().diff({ turn: 1 })).map((d) => d.path)).toEqual(['agent.txt'])
})

test('ISC-153: a file the agent only captured, without changing it, stays out of the diff when the user edits it', async () => {
  const t = setup({ 'c.txt': 'c\n', 'd.txt': 'd\n' })
  await t.store.capture(t.abs('c.txt'), 1)
  await agentWrite(t.store, t.abs('d.txt'), 'd\n', 1)
  writeFileSync(t.abs('c.txt'), 'c edited by the user\n')
  writeFileSync(t.abs('d.txt'), 'd edited by the user\n')
  expect(await t.store.diff('session')).toEqual([])
  expect(await t.reopen().diff({ turn: 1 })).toEqual([])
})

test('ISC-154: undo restores every file changed in that turn and leaves the files of other turns alone', async () => {
  const t = setup({ 'a.txt': 'a0\n', 'b.txt': 'b0\n', 'c.txt': 'c0\n' })
  await agentWrite(t.store, t.abs('c.txt'), 'c1\n', 1)
  await agentWrite(t.store, t.abs('a.txt'), 'a1\n', 2)
  await agentWrite(t.store, t.abs('a.txt'), 'a2\n', 2)
  await agentWrite(t.store, t.abs('b.txt'), 'b1\n', 2)
  expect(t.store.lastTurnWithChanges()).toBe(2)
  const result = await t.reopen().undo(2)
  expect(result).toEqual({ restored: ['a.txt', 'b.txt'], deleted: [], skipped: [] })
  expect([text(t, 'a.txt'), text(t, 'b.txt'), text(t, 'c.txt')]).toEqual(['a0\n', 'b0\n', 'c1\n'])
})

test('ISC-154: undoing turn after turn walks back through the session, and lastTurnWithChanges follows', async () => {
  const t = setup({ 'a.txt': 'a0\n' })
  await agentWrite(t.store, t.abs('a.txt'), 'a1\n', 1)
  await agentWrite(t.store, t.abs('a.txt'), 'a2\n', 2)
  const store = t.reopen()
  expect(store.lastTurnWithChanges()).toBe(2)
  await store.undo(2)
  expect(text(t, 'a.txt')).toBe('a1\n')
  expect(store.lastTurnWithChanges()).toBe(1)
  await store.undo(1)
  expect(text(t, 'a.txt')).toBe('a0\n')
  expect(store.lastTurnWithChanges()).toBeNull()
  expect(t.reopen().lastTurnWithChanges()).toBeNull()
})

test('ISC-154: a second undo of the same turn does nothing, even after the file changed again', async () => {
  const t = setup({ 'a.txt': 'a0\n' })
  await agentWrite(t.store, t.abs('a.txt'), 'a1\n', 1)
  expect((await t.store.undo(1)).restored).toEqual(['a.txt'])
  writeFileSync(t.abs('a.txt'), 'typed by the user\n')
  expect(await t.reopen().undo(1)).toEqual({ restored: [], deleted: [], skipped: [] })
  expect(text(t, 'a.txt')).toBe('typed by the user\n')
})

test('ISC-154: a turn that deleted a file gets the file back with its content', async () => {
  const t = setup({ 'a.txt': 'a0\n' })
  await agentWrite(t.store, t.abs('a.txt'), null, 1)
  expect(existsSync(t.abs('a.txt'))).toBe(false)
  expect((await t.store.undo(1)).restored).toEqual(['a.txt'])
  expect(text(t, 'a.txt')).toBe('a0\n')
})

test('ISC-165: undo deletes the files the turn created, and the folders it made stay out of the way', async () => {
  const t = setup({ 'old.txt': 'old\n' })
  await agentWrite(t.store, t.abs('src/new.ts'), 'export {}\n', 1)
  await agentWrite(t.store, t.abs('old.txt'), 'old2\n', 1)
  const result = await t.reopen().undo(1)
  expect(result.deleted).toEqual(['src/new.ts'])
  expect(result.restored).toEqual(['old.txt'])
  expect(existsSync(t.abs('src/new.ts'))).toBe(false)
  expect(text(t, 'old.txt')).toBe('old\n')
})

test('ISC-165: a file created in one turn and edited in the next is kept by the second undo and deleted by the first', async () => {
  const t = setup()
  await agentWrite(t.store, t.abs('new.txt'), 'v1\n', 1)
  await agentWrite(t.store, t.abs('new.txt'), 'v2\n', 2)
  expect(await t.store.undo(2)).toEqual({ restored: ['new.txt'], deleted: [], skipped: [] })
  expect(text(t, 'new.txt')).toBe('v1\n')
  expect(await t.store.undo(1)).toEqual({ restored: [], deleted: ['new.txt'], skipped: [] })
  expect(existsSync(t.abs('new.txt'))).toBe(false)
})

test('ISC-165: a file created and deleted in the same turn leaves nothing to undo', async () => {
  const t = setup()
  await agentWrite(t.store, t.abs('tmp.txt'), 'x\n', 1)
  await agentWrite(t.store, t.abs('tmp.txt'), null, 1)
  expect(await t.store.diff('session')).toEqual([])
  expect(await t.store.undo(1)).toEqual({ restored: [], deleted: [], skipped: [] })
})

test("ISC-155: undo leaves a file alone when the user changed it after the agent's last change, and says so", async () => {
  const t = setup({ 'a.txt': 'a0\n', 'b.txt': 'b0\n' })
  await agentWrite(t.store, t.abs('a.txt'), 'agent\n', 1)
  await agentWrite(t.store, t.abs('b.txt'), 'agent b\n', 1)
  writeFileSync(t.abs('a.txt'), 'agent\nplus the user\n')
  const result = await t.reopen().undo(1)
  expect(text(t, 'a.txt')).toBe('agent\nplus the user\n')
  expect(result.restored).toEqual(['b.txt'])
  expect(result.skipped).toHaveLength(1)
  expect(result.skipped[0]?.path).toBe('a.txt')
  expect(result.skipped[0]?.reason).toContain('changed')
})

test('ISC-155: a file the user deleted is not brought back, and a created file the user edited is not deleted', async () => {
  const t = setup({ 'a.txt': 'a0\n' })
  await agentWrite(t.store, t.abs('a.txt'), 'agent\n', 1)
  await agentWrite(t.store, t.abs('made.txt'), 'made\n', 1)
  rmSync(t.abs('a.txt'))
  writeFileSync(t.abs('made.txt'), 'made, then edited\n')
  const result = await t.store.undo(1)
  expect(result.restored).toEqual([])
  expect(result.deleted).toEqual([])
  expect(result.skipped.map((s) => s.path)).toEqual(['a.txt', 'made.txt'])
  expect(result.skipped[0]?.reason).toContain('deleted')
  expect(existsSync(t.abs('a.txt'))).toBe(false)
  expect(text(t, 'made.txt')).toBe('made, then edited\n')
})

const hasGit = ((): boolean => {
  try {
    return Bun.spawnSync(['git', '--version'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0
  } catch {
    return false
  }
})()

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test',
}

function git(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(['git', '-C', cwd, ...args], { env: gitEnv, stdout: 'pipe', stderr: 'pipe', timeout: 20_000 })
  if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.stderr.toString()}`)
  return run.stdout.toString()
}

// Every file under .git with a hash of its bytes.
function gitTree(ws: string): Record<string, string> {
  return Object.fromEntries(filesUnder(join(ws, '.git')).map((file) => [relative(ws, file), createHash('sha256').update(readFileSync(file)).digest('hex')]))
}

test.skipIf(!hasGit)('ISC-156: checkpointing, diff and undo leave .git, the index and HEAD exactly as they were', async () => {
  const t = setup({ 'staged.txt': 'v1\n', 'plain.txt': 'p1\n', 'other.txt': 'o1\n' })
  git(t.ws, 'init', '-q')
  git(t.ws, 'add', '-A')
  git(t.ws, 'commit', '-q', '-m', 'first')
  writeFileSync(t.abs('staged.txt'), 'v2 staged\n')
  git(t.ws, 'add', 'staged.txt')
  const head = git(t.ws, 'rev-parse', 'HEAD')
  const staged = git(t.ws, 'ls-files', '-s')
  const before = gitTree(t.ws)
  expect(Object.keys(before)).toContain('.git/index')

  await agentWrite(t.store, t.abs('staged.txt'), 'v3 by the agent\n', 1)
  await agentWrite(t.store, t.abs('plain.txt'), 'p2\n', 1)
  await agentWrite(t.store, t.abs('brand-new.txt'), 'new\n', 1)
  expect(await t.reopen().diff('session')).toHaveLength(3)
  expect(gitTree(t.ws)).toEqual(before)
  const result = await t.reopen().undo(1)
  expect([result.restored, result.deleted, result.skipped]).toEqual([['plain.txt', 'staged.txt'], ['brand-new.txt'], []])

  expect(gitTree(t.ws)).toEqual(before)
  expect(git(t.ws, 'rev-parse', 'HEAD')).toBe(head)
  expect(git(t.ws, 'ls-files', '-s')).toBe(staged)
  expect(git(t.ws, 'diff', '--cached', '--name-only').trim()).toBe('staged.txt')
  expect(text(t, 'staged.txt')).toBe('v2 staged\n')
})

test.skipIf(!hasGit)('ISC-156: a path inside .git or outside the workspace is refused and nothing is written', async () => {
  const t = setup({ 'a.txt': 'a\n' })
  git(t.ws, 'init', '-q')
  const before = gitTree(t.ws)
  const blobsBefore = savedContents(t.session)
  await expect(t.store.capture(t.abs('.git/index'), 1)).rejects.toThrow('.git')
  await expect(t.store.capture(t.abs('.git/hooks/pre-commit'), 1)).rejects.toThrow('.git')
  await expect(t.store.capture(join(t.ws, '..', 'outside.txt'), 1)).rejects.toThrow('outside the workspace')
  expect(gitTree(t.ws)).toEqual(before)
  expect(savedContents(t.session)).toEqual(blobsBefore)
})

function insideRepository(dir: string): boolean {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return true
    if (dirname(at) === at) return false
  }
}

test('ISC-157: checkpoints, diff and undo work in a folder that is not a Git repository', async () => {
  const t = setup({ 'a.txt': 'one\n' })
  expect(insideRepository(t.ws)).toBe(false)
  await agentWrite(t.store, t.abs('a.txt'), 'two\n', 1)
  await agentWrite(t.store, t.abs('sub/new.txt'), 'fresh\n', 1)
  const later = t.reopen()
  expect((await later.diff('session')).map((d) => d.path)).toEqual(['a.txt', 'sub/new.txt'])
  expect(later.lastTurnWithChanges()).toBe(1)
  expect(await later.undo(1)).toEqual({ restored: ['a.txt'], deleted: ['sub/new.txt'], skipped: [] })
  expect(text(t, 'a.txt')).toBe('one\n')
  expect(existsSync(t.abs('.git'))).toBe(false)
})
