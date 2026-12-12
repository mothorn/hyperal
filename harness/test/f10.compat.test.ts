import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { buildSampleRepo } from '../scripts/sample.ts'
import { makeProvider } from '../src/app/wire.ts'
import { defaultConfig, isLocalHost, loadConfig, resolveHome } from '../src/config.ts'
import { buildSystemPrompt } from '../src/prompt/system.ts'
import { projectDir } from '../src/session/store.ts'

setDefaultTimeout(30_000)

const ROOT = resolve(import.meta.dir, '..')
const BIN = join(ROOT, 'bin', 'asterow')
const OLD_BIN = join(ROOT, 'bin', 'hyperal')
const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const folder = (name: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `asterow-compat-${name}-`)))
  made.push(dir)
  return dir
}

const MODEL_01 = 'huggingface.co/unsloth/qwen3.5-9b-gguf:Q4_K_M'

function fixture(steps: unknown[]): string {
  const path = join(folder('fixture'), 'fixture.json')
  writeFileSync(path, JSON.stringify({ steps, models: [{ name: MODEL_01, sizeBytes: 5e9, parameterSize: '9B' }] }))
  return path
}

async function run(bin: string, args: string[], cwd: string, env: Record<string, string>, files?: { out: string; err: string }) {
  const clean: Record<string, string | undefined> = { ...process.env, NO_COLOR: '1', ...env }
  for (const name of ['ASTEROW_HOME', 'ASTEROW_FIXTURE', 'ASTEROW_FIXTURE_LOG', 'HYPERAL_HOME', 'HYPERAL_FIXTURE', 'HYPERAL_FIXTURE_LOG', 'BRAVE_API_KEY', 'ASTEROW_MCP_FIXTURE', 'ASTEROW_MCP_FIXTURE_LOG', 'ASTEROW_MCP_FIXTURE_MODE']) if (!(name in env)) delete clean[name]
  const proc = Bun.spawn([bin, ...args], { cwd, env: clean, stdin: 'ignore', stdout: files ? Bun.file(files.out) : 'pipe', stderr: files ? Bun.file(files.err) : 'pipe' })
  const code = await proc.exited
  const stdout = files ? readFileSync(files.out, 'utf8') : await new Response(proc.stdout as ReadableStream).text()
  const stderr = files ? readFileSync(files.err, 'utf8') : await new Response(proc.stderr as ReadableStream).text()
  return { code, stdout, stderr }
}

// ---------- ISC-182 ----------

test('ISC-182: the home folder is ASTEROW_HOME, then HYPERAL_HOME, then ~/.asterow, with a lone ~/.hyperal used where it is', () => {
  const home = folder('user')
  expect(resolveHome({ ASTEROW_HOME: '/a', HYPERAL_HOME: '/h' }, home)).toBe('/a')
  expect(resolveHome({ HYPERAL_HOME: '/h' }, home)).toBe('/h')
  expect(resolveHome({}, home)).toBe(join(home, '.asterow'))
  mkdirSync(join(home, '.hyperal'))
  expect(resolveHome({}, home)).toBe(join(home, '.hyperal'))
  mkdirSync(join(home, '.asterow'))
  expect(resolveHome({}, home)).toBe(join(home, '.asterow'))
  expect(defaultConfig({ HYPERAL_MODEL: 'old-name' }).model).toBe('old-name')
  expect(defaultConfig({ HYPERAL_MODEL: 'old-name', ASTEROW_MODEL: 'new-name' }).model).toBe('new-name')
  const path = fixture([])
  expect(makeProvider(defaultConfig({ HYPERAL_HOME: home }), { HYPERAL_FIXTURE: path }).id).toBe('fixture')
  expect(makeProvider(defaultConfig({ ASTEROW_HOME: home }), { ASTEROW_FIXTURE: path }).id).toBe('fixture')
})

// ---------- ISC-183 ----------

function plant01(home: string, repo: string): string {
  const text = readFileSync(join(import.meta.dir, 'fixtures', 'hyperal-0.1-session.jsonl'), 'utf8').split('__CWD__').join(repo)
  const id = JSON.parse(text.split('\n')[0]!).id as string
  const dir = join(projectDir(home, repo), id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'session.jsonl'), text, { mode: 0o600 })
  return id
}

test('ISC-183: a session file written by Hyperal Code 0.1 loads with --continue and --resume, through either command', async () => {
  for (const [bin, how] of [[BIN, ['--continue']], [OLD_BIN, ['--resume']]] as const) {
    const home = folder('home')
    const repo = folder('repo')
    buildSampleRepo(repo)
    const id = plant01(home, repo)
    const log = join(folder('log'), 'requests.jsonl')
    const args = ['-p', 'Anything left to do?', '--no-sandbox', ...how, ...(how[0] === '--resume' ? [id] : [])]
    const env: Record<string, string> = bin === OLD_BIN ? { HYPERAL_HOME: home, HYPERAL_FIXTURE: fixture([{ reply: { text: 'Nothing left.' } }]), HYPERAL_FIXTURE_LOG: log } : { ASTEROW_HOME: home, ASTEROW_FIXTURE: fixture([{ reply: { text: 'Nothing left.' } }]), ASTEROW_FIXTURE_LOG: log }
    const result = await run(bin, args, repo, env)
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('Nothing left.')
    const request = JSON.parse(readFileSync(log, 'utf8').trim().split('\n')[0]!)
    const contents = request.messages.map((message: { content: string }) => message.content).join('\n')
    expect(contents).toContain('The test in src/stats.test.ts fails.')
    expect(contents).toContain('Anything left to do?')
  }
})

test('ISC-183: a config.json from 0.1 in ~/.hyperal is read unchanged', () => {
  const user = folder('user')
  mkdirSync(join(user, '.hyperal'))
  writeFileSync(join(user, '.hyperal', 'config.json'), JSON.stringify({ mode: 'edits', maxSteps: 12, permissions: { allow: ['bash:bun test*'], deny: [] } }))
  const config = loadConfig({}, { HOME: user, ASTEROW_HOME: resolveHome({}, user) })
  expect(config.home).toBe(join(user, '.hyperal'))
  expect(config.mode).toBe('edits')
  expect(config.maxSteps).toBe(12)
  expect(config.permissions.allow).toEqual(['bash:bun test*'])
})

// ---------- ISC-184 and ISC-185 ----------

test('ISC-184: no model name is written into src/ apart from the stand-in default in src/config.ts', () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? files(join(dir, name)) : [join(dir, name)]))
  // Model families, or a full Hugging Face model reference (host, org and repo); the registry hosts alone are fine.
  const names = /\b(?:qwen|gemma|llama|mistral|granite|smollm|phi-?\d|deepseek)[\w.:-]*|(?:hf\.co|huggingface\.co)\/[\w.-]+\/[\w.-]+/i
  const found = files(join(ROOT, 'src'))
    .filter((path) => relative(ROOT, path) !== 'src/config.ts')
    .flatMap((path) => readFileSync(path, 'utf8').split('\n').map((line, i) => ({ path: relative(ROOT, path), line: i + 1, text: line })))
    .filter((line) => names.test(line.text) && !/^\s*\/\//.test(line.text))
  expect(found).toEqual([])
  expect(readFileSync(join(ROOT, 'src/config.ts'), 'utf8')).toMatch(/standIn: 'hf\.co\//)
})

test('ISC-185: the system prompt names Asterow Workbench as the harness for a stand-in and for a hyperal- model', () => {
  const env = { cwd: '/work', date: '2026-12-11', platform: 'macOS arm64', gitBranch: 'main', gitChanged: 0 }
  for (const model of ['hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M', 'hyperal-spark-1.0:131b']) {
    const system = buildSystemPrompt({ model, env, instructions: null })
    expect(system).toContain('Asterow Workbench, a terminal harness')
    expect(system).not.toContain('Hyperal Code')
  }
})

// ---------- ISC-208 ----------

const call = (name: string, args: Record<string, unknown>) => ({ reply: { toolCalls: [{ name, arguments: args }] } })

test('ISC-208: with stdout and stderr redirected to files, -p keeps the 0.1 contract and its exit codes', async () => {
  const home = folder('home')
  const repo = folder('repo')
  buildSampleRepo(repo)
  const files = () => {
    const dir = folder('out')
    return { out: join(dir, 'out.txt'), err: join(dir, 'err.txt') }
  }
  const env = (steps: unknown[]) => ({ ASTEROW_HOME: home, ASTEROW_FIXTURE: fixture(steps) })

  const text = files()
  const done = await run(BIN, ['-p', 'read the stats file', '--no-sandbox', '--model', MODEL_01], repo, env([call('read', { file_path: 'src/stats.ts' }), { reply: { text: 'It averages numbers.' } }]), text)
  expect(done.code).toBe(0)
  expect(done.stdout).toBe('It averages numbers.\n')
  expect(done.stderr).toContain('read')
  expect(done.stderr).toContain('src/stats.ts')
  expect(done.stderr).toContain('Done.')
  expect(done.stderr + done.stdout).not.toContain('\x1b')

  const json = files()
  const events = await run(BIN, ['-p', 'read it', '--json', '--no-sandbox', '--model', MODEL_01], repo, env([call('read', { file_path: 'src/stats.ts' }), { reply: { text: 'Read.' } }]), json)
  expect(events.code).toBe(0)
  const lines = events.stdout.trim().split('\n').map((line) => JSON.parse(line))
  expect(lines[0].type).toBe('start')
  expect(lines.at(-1)).toMatchObject({ type: 'result', outcome: 'done' })
  expect(lines.some((line) => line.type === 'step' && line.phase === 'end' && line.call.name === 'read')).toBe(true)
  expect(events.stderr).toBe('')

  const limit = await run(BIN, ['-p', 'loop', '--no-sandbox', '--max-steps', '1', '--model', MODEL_01], repo, env([call('read', { file_path: 'src/stats.ts' }), { reply: { text: 'Out of steps.' } }]), files())
  expect(limit.code).toBe(3)
  const failed = await run(BIN, ['-p', 'fail', '--no-sandbox', '--model', MODEL_01], repo, env([{ error: { kind: 'fatal', message: 'The model broke.' } }]), files())
  expect(failed.code).toBe(1)
  expect(failed.stderr).toContain('The model broke.')
  expect(failed.stdout).toBe('')
  const usage = await run(BIN, ['-p', '--no-sandbox'], repo, env([]), files())
  expect(usage.code).toBe(2)
  expect(usage.stdout).toBe('')
  const resumePick = await run(BIN, ['-p', 'x', '--resume', '--no-sandbox'], repo, env([]), files())
  expect(resumePick.code).toBe(2)
  expect(resumePick.stderr).toContain('--resume <id>')

  const out = files()
  const stalled = Bun.spawn([BIN, '-p', 'wait', '--no-sandbox', '--model', MODEL_01], { cwd: repo, env: { ...process.env, NO_COLOR: '1', ...env([{ stall: true }]) }, stdin: 'ignore', stdout: Bun.file(out.out), stderr: Bun.file(out.err) })
  await Bun.sleep(1500)
  stalled.kill('SIGINT')
  expect(await stalled.exited).toBe(130)
})

// ---------- ISC-209 to ISC-211: Asterow's models ----------

test('ISC-209: --model verse and --model coda, and the older field, trace, spark and titan, run the same installed IDs, the default is coda, and a missing one is an error naming asterow doctor', async () => {
  const home = folder('home')
  const repo = folder('repo')
  buildSampleRepo(repo)
  const models = (names: string[]) => names.map((name) => ({ name, sizeBytes: 1e9, parameterSize: '' }))
  const script = (names: string[]) => {
    const path = join(folder('fixture'), 'fixture.json')
    writeFileSync(path, JSON.stringify({ steps: [{ reply: { text: 'Hi.' } }, { reply: { text: 'Hi.' } }], models: models(names) }))
    return path
  }
  const both = script(['asterow-field:31b-bf16', 'asterow-trace:35b-a3b-bf16', 'hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M'])
  const pairs = [['verse', 'asterow-field:31b-bf16'], ['field', 'asterow-field:31b-bf16'], ['spark', 'asterow-field:31b-bf16'], ['coda', 'asterow-trace:35b-a3b-bf16'], ['trace', 'asterow-trace:35b-a3b-bf16'], ['titan', 'asterow-trace:35b-a3b-bf16']] as const
  for (const [flag, id] of pairs) {
    const result = await run(BIN, ['-p', 'hello', '--json', '--no-sandbox', '--model', flag], repo, { ASTEROW_HOME: home, ASTEROW_FIXTURE: both })
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout.split('\n')[0]!)).toMatchObject({ type: 'start', model: id })
  }
  const fallback = await run(BIN, ['-p', 'hello', '--json', '--no-sandbox'], repo, { ASTEROW_HOME: home, ASTEROW_FIXTURE: both })
  expect(JSON.parse(fallback.stdout.split('\n')[0]!).model).toBe('asterow-trace:35b-a3b-bf16')
  const missing = await run(BIN, ['-p', 'hello', '--no-sandbox'], repo, { ASTEROW_HOME: home, ASTEROW_FIXTURE: script(['hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M']) })
  expect(missing.code).toBe(1)
  expect(missing.stderr).toContain('Asterow Coda (asterow-trace:35b-a3b-bf16)')
  expect(missing.stderr).toContain('asterow doctor')
  expect(missing.stdout).toBe('')
})

test('ISC-210: the memory check is only for a model on this machine: a Mac Studio endpoint skips it', () => {
  expect(isLocalHost('http://127.0.0.1:12434')).toBe(true)
  expect(isLocalHost('http://localhost:12434')).toBe(true)
  expect(isLocalHost('http://[::1]:12434')).toBe(true)
  expect(isLocalHost('http://studio.local:12434')).toBe(false)
  expect(isLocalHost('http://192.168.1.20:12434')).toBe(false)
  const wire = readFileSync(join(ROOT, 'src/app/wire.ts'), 'utf8')
  expect(wire).toMatch(/isLocalHost\(config\.modelHost\)\) checkModelFits/)
})

test('ISC-211: asterow doctor prints a line for Verse and for Coda: what each maps to, tools and images, or pending when not installed', async () => {
  const home = folder('home')
  const repo = folder('repo')
  buildSampleRepo(repo)
  const path = join(folder('fixture'), 'fixture.json')
  writeFileSync(path, JSON.stringify({ steps: [], models: [{ name: 'asterow-trace:35b-a3b-bf16', sizeBytes: 1e9, parameterSize: '' }] }))
  const result = await run(BIN, ['doctor', '--no-sandbox'], repo, { ASTEROW_HOME: home, ASTEROW_FIXTURE: path })
  const lines = result.stdout.trim().split('\n')
  expect(lines.find((line) => line.slice(4, 13).trim() === 'Verse')).toBe("--  Verse     pending: asterow-field:31b-bf16 isn't installed at http://127.0.0.1:12434")
  expect(lines.find((line) => line.slice(4, 13).trim() === 'Coda')).toMatch(/^ok  Coda\s+asterow-trace:35b-a3b-bf16, can call tools, reads images$/)
  expect(lines.find((line) => line.slice(4, 13).trim() === 'Model')).toContain('asterow-trace:35b-a3b-bf16 (Asterow Coda)')
  expect(result.code).toBe(0)
})

test('ISC-208: when the reader closes the pipe early, -p stops quietly with 141 and no stack trace', async () => {
  const home = folder('home')
  const repo = folder('repo')
  buildSampleRepo(repo)
  const path = join(folder('fixture'), 'fixture.json')
  writeFileSync(path, JSON.stringify({ steps: [{ reply: { toolCalls: [{ name: 'read', arguments: { file_path: 'src/stats.ts' } }] } }, { reply: { text: 'Done.' } }] }))
  const env: Record<string, string | undefined> = { ...process.env, NO_COLOR: '1', ASTEROW_HOME: home, ASTEROW_FIXTURE: path }
  const proc = Bun.spawn(['zsh', '-c', `"$0" -p read --json --no-sandbox --model trace | head -1; exit $pipestatus[1]`, BIN], { cwd: repo, env, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  expect(JSON.parse(stdout.trim()).type).toBe('start')
  expect(code).toBe(141)
  expect(stderr).not.toContain('EPIPE')
  expect(stderr).not.toMatch(/\bat \w+ \(/)
})
