import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { runTurn } from '../src/agent/loop.ts'
import { createApprover } from '../src/app/interactive.ts'
import { connect, openSession } from '../src/app/wire.ts'
import { defaultConfig } from '../src/config.ts'
import { createSession } from '../src/session/store.ts'
import { createInput, type Input } from '../src/ui/input.ts'
import type { Entry, FixtureScript, FixtureStep, PermissionRequest } from '../src/types.ts'

const BIN = resolve(import.meta.dir, '..', 'bin', 'asterow')
const made: string[] = []
const pids: number[] = []
afterEach(() => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  }
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function folder(name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `asterow-review-${name}-`)))
  made.push(dir)
  return dir
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
const call = (name: string, args: Record<string, unknown>): FixtureStep => ({ reply: { toolCalls: [{ name, arguments: args }] } })
const say = (text: string): FixtureStep => ({ reply: { text } })

function fixture(steps: FixtureStep[], models?: FixtureScript['models']): string {
  const path = join(folder('fixture'), 'fixture.json')
  writeFileSync(path, JSON.stringify({ steps, models }))
  return path
}

interface Run {
  code: number | null
  stdout: string
  stderr: string
}

async function cli(args: string[], opts: { cwd: string; home: string; fixture?: string; stdin?: string }): Promise<Run> {
  const env: Record<string, string | undefined> = { ...process.env, ASTEROW_HOME: opts.home, NO_COLOR: '1' }
  for (const name of ['HYPERAL_HOME', 'HYPERAL_FIXTURE', 'HYPERAL_FIXTURE_LOG', 'ASTEROW_FIXTURE_LOG']) delete env[name]
  if (opts.fixture) env.ASTEROW_FIXTURE = opts.fixture
  const proc = Bun.spawn([BIN, ...args], { cwd: opts.cwd, env, stdin: opts.stdin === undefined ? 'ignore' : new Blob([opts.stdin]), stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { code, stdout, stderr }
}

const sessionFiles = (home: string): number => (existsSync(join(home, 'sessions')) ? readdirSync(join(home, 'sessions'), { recursive: true }).filter((name) => /session\.jsonl$/.test(String(name))).length : 0)

// A session that stopped mid-turn after changing stats.txt. A process that has since ended wrote it: a live one would still hold its lock.
async function unfinishedSession(home: string, repo: string): Promise<{ dir: string }> {
  const code = `
    import { writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { createCheckpointStore } from ${JSON.stringify(resolve(import.meta.dir, '..', 'src', 'session', 'checkpoint.ts'))}
    import { createSession } from ${JSON.stringify(resolve(import.meta.dir, '..', 'src', 'session', 'store.ts'))}
    const [home, repo] = process.argv.slice(1)
    const store = createSession(home, repo, { model: ${JSON.stringify(defaultConfig({}).standIn)}, system: 'You are a coding agent.', tools: [] })
    const at = new Date().toISOString()
    store.append({ type: 'turn_start', turn: 1, at })
    store.append({ type: 'user', id: 'u1', text: 'fix the average please', synthetic: false, at })
    const file = join(repo, 'stats.txt')
    writeFileSync(file, 'before\\n')
    const checkpoints = createCheckpointStore(store.dir, repo)
    await checkpoints.capture(file, 1)
    writeFileSync(file, 'after\\n')
    await checkpoints.recordWrite(file, 1, 'after\\n')
    console.log(store.dir)
  `
  const run = Bun.spawn([process.execPath, '-e', code, home, repo], { stdout: 'pipe', stderr: 'pipe' })
  const dir = (await new Response(run.stdout).text()).trim()
  expect(await run.exited).toBe(0)
  return { dir }
}

test('ISC-116: slash commands typed before the first task start no session, and Enter still continues the unfinished one', async () => {
  const repo = folder('repo')
  const home = folder('home')
  await unfinishedSession(home, repo)
  const run = await cli(['--no-sandbox'], { cwd: repo, home, fixture: fixture([say('Picking it back up.')]), stdin: '/diff\n/status\n/mode edits\n/compact\n\n/exit\n' })
  expect(run.code).toBe(0)
  expect(run.stdout).toContain('Unfinished task: fix the average please')
  expect(run.stdout).toContain('+after')
  expect(run.stdout).toContain('Picking it back up.')
  expect(sessionFiles(home)).toBe(1)
})

test('ISC-116: an unfinished task is still offered on the next start after slash commands were typed', async () => {
  const repo = folder('repo')
  const home = folder('home')
  const store = await unfinishedSession(home, repo)
  const first = await cli(['--no-sandbox'], { cwd: repo, home, fixture: fixture([]), stdin: '/diff\n/status\n/exit\n' })
  expect(first.stdout).toContain('Unfinished task: fix the average please')
  expect(sessionFiles(home)).toBe(1)
  const next = await cli(['--no-sandbox'], { cwd: repo, home, fixture: fixture([]), stdin: '/exit\n' })
  expect(next.stdout).toContain('Unfinished task: fix the average please')
  expect(readFileSync(join(store.dir, 'session.jsonl'), 'utf8')).not.toContain('"type":"turn_end"')
})

test('ISC-154: /undo before the first task takes back the unfinished session\'s last turn', async () => {
  const repo = folder('repo')
  const home = folder('home')
  await unfinishedSession(home, repo)
  const run = await cli(['--no-sandbox'], { cwd: repo, home, fixture: fixture([]), stdin: '/undo\n/exit\n' })
  expect(run.stdout).toContain('Restored stats.txt')
  expect(readFileSync(join(repo, 'stats.txt'), 'utf8')).toBe('before\n')
  expect(sessionFiles(home)).toBe(1)
})

test('ISC-159: an empty session newer than the unfinished one hides neither its notice nor its diff', async () => {
  const repo = folder('repo')
  const home = folder('home')
  await unfinishedSession(home, repo)
  await Bun.sleep(20)
  createSession(home, repo, { model: defaultConfig({}).standIn, system: 'You are a coding agent.', tools: [] })
  const diff = await cli(['diff'], { cwd: repo, home })
  expect(diff.stdout).toContain('+after')
  const start = await cli(['--no-sandbox'], { cwd: repo, home, fixture: fixture([]), stdin: '/exit\n' })
  expect(start.stdout).toContain('Unfinished task: fix the average please')
})

test('ISC-66: SIGINT during an interactive turn cancels it and kills the running command', async () => {
  const repo = folder('repo')
  const home = folder('home')
  const pidFile = join(repo, 'child.pid')
  const script = fixture([call('bash', { command: 'echo $$ > child.pid; exec sleep 30' }), say('unreachable')])
  const proc = Bun.spawn([BIN, '--no-sandbox', '--mode', 'auto'], {
    cwd: repo,
    env: { ...process.env, ASTEROW_HOME: home, ASTEROW_FIXTURE: script, NO_COLOR: '1' },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  proc.stdin.write('wait for it\n')
  proc.stdin.flush()
  for (let waited = 0; !existsSync(pidFile) && waited < 8000; waited += 50) await Bun.sleep(50)
  expect(existsSync(pidFile)).toBe(true)
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  pids.push(pid)
  await Bun.sleep(100)
  proc.kill('SIGINT')
  const gone = async () => {
    for (let waited = 0; waited < 3000; waited += 50) {
      try {
        process.kill(pid, 0)
      } catch {
        return true
      }
      await Bun.sleep(50)
    }
    return false
  }
  expect(await gone()).toBe(true)
  await Bun.sleep(300)
  proc.stdin.end()
  expect(await proc.exited).toBe(0)
  const file = readdirSync(join(home, 'sessions'), { recursive: true }).map(String).find((name) => name.endsWith('session.jsonl'))!
  const entries = readFileSync(join(home, 'sessions', file), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Entry)
  expect(entries.at(-1)).toMatchObject({ type: 'turn_end', outcome: 'cancelled' })
  expect(entries.filter((entry) => entry.type === 'tool')).toHaveLength(1)
})

const OWN = 'hyperal-spark-1.0:131b'
const STAND_IN = 'hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M'
const MODELS = [
  { name: OWN, sizeBytes: 1e9, parameterSize: '' },
  { name: STAND_IN, sizeBytes: 1e9, parameterSize: '' },
]
const quiet = { handle() {} }

async function open(model: string, steps: FixtureStep[], repo: string, home: string, resume: string | null) {
  const config = { ...defaultConfig({ ASTEROW_HOME: home }), sandbox: false, mode: 'auto' as const, model, retryBaseMs: 1 }
  const conn = await connect(config, { ASTEROW_FIXTURE: fixture(steps, MODELS) })
  return openSession(conn, { cwd: repo, resume, interactive: false, ui: quiet, approver: null })
}

test('ISC-38: resuming a session under a different model is refused, naming the session\'s model', async () => {
  const repo = folder('repo')
  const home = folder('home')
  const first = await open(OWN, [], repo, home, null)
  const head = first.store.entries()[0]
  expect(head).toMatchObject({ type: 'session', model: OWN })
  const refusal = await open(STAND_IN, [], repo, home, first.store.id).then(
    () => '',
    (error: Error) => error.message,
  )
  expect(refusal).toContain(OWN)
  expect(refusal).toContain(STAND_IN)
  expect(refusal).toContain(first.store.id)
  const again = await open(OWN, [], repo, home, first.store.id)
  expect(again.resumed).toBe(true)
})

async function turn(opened: Awaited<ReturnType<typeof open>>, text: string) {
  return runTurn(opened.deps, text, new AbortController().signal)
}

const toolResults = (opened: Awaited<ReturnType<typeof open>>) => opened.store.entries().filter((entry): entry is Extract<Entry, { type: 'tool' }> => entry.type === 'tool')

test('ISC-51: a file read before --continue can be edited after it', async () => {
  const repo = folder('repo')
  const home = folder('home')
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  const first = await open(OWN, [call('read', { file_path: 'a.txt' }), say('Read it.')], repo, home, null)
  await turn(first, 'look at a.txt')
  const resumed = await open(OWN, [call('edit', { file_path: 'a.txt', old_string: 'one', new_string: 'two' }), say('Changed it.'), say('Nothing to run.')], repo, home, first.store.id)
  await turn(resumed, 'continue')
  expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n')
  expect(toolResults(resumed).at(-1)).toMatchObject({ name: 'edit', ok: true })
})

test('ISC-51: a file the agent wrote before --continue can be edited after it', async () => {
  const repo = folder('repo')
  const home = folder('home')
  const first = await open(OWN, [call('write', { file_path: 'b.txt', content: 'x\n' }), say('Wrote it.'), say('Nothing to run.')], repo, home, null)
  await turn(first, 'make b.txt')
  const resumed = await open(OWN, [call('edit', { file_path: 'b.txt', old_string: 'x', new_string: 'y' }), say('Changed it.'), say('Nothing to run.')], repo, home, first.store.id)
  await turn(resumed, 'continue')
  expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('y\n')
})

test('ISC-52: a file that changed on disk since it was read is still refused after --continue', async () => {
  const repo = folder('repo')
  const home = folder('home')
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  const first = await open(OWN, [call('read', { file_path: 'a.txt' }), say('Read it.')], repo, home, null)
  await turn(first, 'look at a.txt')
  writeFileSync(join(repo, 'a.txt'), 'changed elsewhere\n')
  const later = new Date(Date.now() + 60_000)
  utimesSync(join(repo, 'a.txt'), later, later)
  const resumed = await open(OWN, [call('edit', { file_path: 'a.txt', old_string: 'changed elsewhere', new_string: 'two' }), say('Gave up.')], repo, home, first.store.id)
  await turn(resumed, 'continue')
  expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('changed elsewhere\n')
  const last = toolResults(resumed).at(-1)!
  expect(last.ok).toBe(false)
  expect(last.content).toContain('Call read')
})

test('ISC-51: a file only read as a folder listing is not treated as read after --continue', async () => {
  const repo = folder('repo')
  const home = folder('home')
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'src', 'a.txt'), 'one\n')
  const first = await open(OWN, [call('read', { file_path: 'src' }), say('Listed it.')], repo, home, null)
  await turn(first, 'look around')
  const resumed = await open(OWN, [call('edit', { file_path: 'src/a.txt', old_string: 'one', new_string: 'two' }), say('Gave up.')], repo, home, first.store.id)
  await turn(resumed, 'continue')
  expect(readFileSync(join(repo, 'src', 'a.txt'), 'utf8')).toBe('one\n')
  expect(toolResults(resumed).at(-1)).toMatchObject({ ok: false })
})

test('ISC-167: a slash command that fails prints the reason and the prompt stays open', async () => {
  const repo = folder('repo')
  const home = folder('home')
  const { dir } = await unfinishedSession(home, repo)
  writeFileSync(join(dir, 'checkpoints', 'index.json'), 'not json')
  const run = await cli(['--no-sandbox'], { cwd: repo, home, fixture: fixture([]), stdin: '/diff\n/status\n/exit\n' })
  expect(run.code).toBe(0)
  expect(run.stdout).toContain("isn't a readable checkpoint index")
  expect(run.stdout.replace(/\s+/g, ' ')).toContain('no session started yet')
})

test('ISC-38: Enter on an unfinished task of another model shows why it cannot continue, and the prompt stays open', async () => {
  const repo = folder('repo')
  const home = folder('home')
  await unfinishedSession(home, repo)
  const run = await cli(['--no-sandbox', '--model', OWN], { cwd: repo, home, fixture: fixture([say('Should not be asked.')], MODELS), stdin: '\n/status\n/exit\n' })
  expect(run.code).toBe(0)
  expect(run.stdout.replace(/\s+/g, ' ')).toContain(`was started on ${STAND_IN}, and this run uses ${OWN}`)
  expect(run.stdout).not.toContain('Should not be asked.')
  expect(run.stdout.replace(/\s+/g, ' ')).toContain('no session started yet')
})
