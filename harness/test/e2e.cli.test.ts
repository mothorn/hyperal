import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { buildSampleRepo, sampleScript, TASK } from '../scripts/sample.ts'
import type { FixtureScript } from '../src/types.ts'
import pkg from '../package.json' with { type: 'json' }

const BIN = resolve(import.meta.dir, '..', 'bin', 'asterow')
const OLD_BIN = resolve(import.meta.dir, '..', 'bin', 'hyperal')
const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function folder(name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `asterow-e2e-${name}-`)))
  made.push(dir)
  return dir
}

function sample() {
  const repo = folder('repo')
  buildSampleRepo(repo)
  return { repo, home: folder('home') }
}

function script(steps: FixtureScript['steps']): string {
  const path = join(folder('fixture'), 'fixture.json')
  writeFileSync(path, JSON.stringify({ steps }))
  return path
}

interface Run {
  code: number | null
  stdout: string
  stderr: string
}

async function cli(args: string[], opts: { cwd: string; home: string; fixture?: string; log?: string; stdin?: string; env?: Record<string, string> }): Promise<Run> {
  const env: Record<string, string | undefined> = { ...process.env, ASTEROW_HOME: opts.home, NO_COLOR: '1', ...opts.env }
  for (const name of ['HYPERAL_HOME', 'HYPERAL_FIXTURE', 'HYPERAL_FIXTURE_LOG', 'ASTEROW_FIXTURE', 'ASTEROW_FIXTURE_LOG', 'BRAVE_API_KEY', 'ASTEROW_MCP_FIXTURE', 'ASTEROW_MCP_FIXTURE_LOG', 'ASTEROW_MCP_FIXTURE_MODE']) if (!opts.env || !(name in opts.env)) delete env[name]
  if (opts.fixture) env.ASTEROW_FIXTURE = opts.fixture
  if (opts.log) env.ASTEROW_FIXTURE_LOG = opts.log
  const proc = Bun.spawn([BIN, ...args], { cwd: opts.cwd, env, stdin: opts.stdin === undefined ? 'ignore' : new Blob([opts.stdin]), stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { code, stdout, stderr }
}

const headless = (task: string, extra: string[] = []) => ['-p', task, '--no-sandbox', ...extra]
const call = (name: string, args: Record<string, unknown>) => ({ reply: { toolCalls: [{ name, arguments: args }] } })
const say = (text: string) => ({ reply: { text } })

async function tests(repo: string): Promise<number | null> {
  const proc = Bun.spawn([process.execPath, 'test'], { cwd: repo, stdout: 'ignore', stderr: 'ignore' })
  return proc.exited
}

async function sessionRequests(path: string): Promise<{ messages: { role: string; content: string }[] }[]> {
  return readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
}

test('ISC-1: bin/asterow --version exits 0 printing asterow-workbench and the version', async () => {
  const { repo, home } = sample()
  const run = await cli(['--version'], { cwd: repo, home })
  expect(run.code).toBe(0)
  expect(run.stdout.trim()).toBe(`asterow-workbench ${pkg.version}`)
})

test('ISC-181: bin/hyperal still starts the same program and prints the same version', async () => {
  const { repo, home } = sample()
  const proc = Bun.spawn([OLD_BIN, '--version'], { cwd: repo, env: { ...process.env, ASTEROW_HOME: home }, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  expect(code).toBe(0)
  expect(stdout.trim()).toBe(`asterow-workbench ${pkg.version}`)
  expect(pkg.bin).toEqual({ asterow: 'bin/asterow', hyperal: 'bin/hyperal' })
})

test('ISC-11: a headless read-edit-check-answer task exits 0 with the answer on stdout and a report that matches git and the test runner', async () => {
  const { repo, home } = sample()
  expect(await tests(repo)).not.toBe(0)
  const run = await cli(headless(TASK, ['--mode', 'auto']), { cwd: repo, home, fixture: script(sampleScript().steps) })
  expect(run.code).toBe(0)
  expect(run.stdout.trim()).toStartWith('Fixed `average`')
  expect(run.stdout).not.toContain('src/stats.ts +1')
  expect(await tests(repo)).toBe(0)

  const stat = Bun.spawnSync(['git', 'diff', '--stat'], { cwd: repo }).stdout.toString()
  expect(stat).toContain('src/stats.ts')
  expect(stat).toContain('1 file changed, 1 insertion(+), 1 deletion(-)')
  expect(run.stderr).toMatch(/src\/stats\.ts\s+\+1 -1/)
  expect(run.stderr).toContain('bun test')
  expect(run.stderr).toMatch(/passed/i)
  expect(run.stderr).not.toMatch(/check failed/i)
  expect(readdirSync(join(repo, 'src')).sort()).toEqual(['stats.test.ts', 'stats.ts'])
})

test('ISC-139: the report says the check failed whatever the model claims', async () => {
  const { repo, home } = sample()
  const lie = script([call('edit', { file_path: 'src/stats.ts', old_string: '(values.length - 1)', new_string: '(values.length + 1)' }), call('bash', { command: 'bun test' }), say('All tests pass now.')])
  const run = await cli(headless(TASK, ['--mode', 'auto']), { cwd: repo, home, fixture: lie })
  expect(run.stdout.trim()).toBe('All tests pass now.')
  expect(run.stderr).toMatch(/fail/i)
  expect(run.stderr).toContain('bun test')
  expect(run.stderr).not.toMatch(/\bpassed\b/i)
})

test('ISC-146: a headless turn that ends at the step limit exits 3', async () => {
  const { repo, home } = sample()
  const fixture = script([call('read', { file_path: 'src/stats.ts' }), say('Stopping here.')])
  const run = await cli(headless('look', ['--max-steps', '1']), { cwd: repo, home, fixture })
  expect(run.code).toBe(3)
  const stuck = script([...Array(5).fill(call('read', { file_path: 'src/stats.ts' }))])
  expect((await cli(headless('look'), { cwd: repo, home, fixture: stuck })).code).toBe(3)
})

test('ISC-147: a headless turn that ends as an error exits 1 with the cause on stderr', async () => {
  const { repo, home } = sample()
  const fixture = script([{ error: { kind: 'fatal', message: 'The model server fell over.' } } as never])
  const run = await cli(headless('look'), { cwd: repo, home, fixture })
  expect(run.code).toBe(1)
  expect(run.stderr).toContain('The model server fell over.')
  expect(run.stdout).toBe('')
})

test('ISC-86: headless in ask mode, an edit that would ask is refused with the flag that would allow it', async () => {
  const { repo, home } = sample()
  const fixture = script([call('write', { file_path: 'notes.txt', content: 'x\n' }), say('Could not write it.')])
  const run = await cli(headless('write notes', ['--json']), { cwd: repo, home, fixture })
  const events = run.stdout.trim().split('\n').map((line) => JSON.parse(line) as { type: string; ok?: boolean; preview?: string })
  const end = events.find((event) => event.type === 'step' && event.ok === false)
  expect(end?.preview).toContain('--mode')
  expect(existsSync(join(repo, 'notes.txt'))).toBe(false)
  expect(events.at(-1)).toMatchObject({ type: 'result', outcome: 'done' })
})

test('ISC-214: through bin/asterow, rg hello * beside --pre=rm and find . * beside -delete are refused in plan mode and headless ask mode, and nothing is deleted', async () => {
  const home = folder('home')
  const cases = [
    { command: 'rg hello *', files: { '--pre=rm': '', 'a.txt': 'hello\n', 'b.txt': 'hello\n' } },
    { command: 'find . *', files: { '-delete': '', '.hidden/data.txt': 'data\n' } },
  ]
  for (const { command, files } of cases) {
    for (const mode of ['plan', 'ask']) {
      const ws = folder('planted')
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(ws, name)), { recursive: true })
        writeFileSync(join(ws, name), text)
      }
      const fixture = script([call('bash', { command }), say('Done.')])
      const run = await cli(headless('look around', ['--mode', mode, '--json']), { cwd: ws, home, fixture })
      const events = run.stdout.trim().split('\n').map((line) => JSON.parse(line) as { type: string; ok?: boolean; preview?: string })
      const refused = events.find((event) => event.type === 'step' && event.ok === false)
      expect({ command, mode, preview: refused?.preview }).toMatchObject({ command, mode, preview: expect.stringContaining(mode === 'plan' ? 'Plan mode is read-only' : 'needs approval') })
      for (const [name, text] of Object.entries(files)) expect({ command, mode, name, text: readFileSync(join(ws, name), 'utf8') }).toEqual({ command, mode, name, text })
      expect(events.at(-1)).toMatchObject({ type: 'result', outcome: 'done' })
    }
  }
})

test('ISC-96: the start line shows the folder, the mode, the sandbox state and the network state', async () => {
  const { repo, home } = sample()
  const run = await cli(headless('hello', ['--mode', 'edits']), { cwd: repo, home, fixture: script([say('Hi.')]) })
  expect(run.stderr).toContain(repo.slice(-24))
  expect(run.stderr).toContain('edits')
  expect(run.stderr).toContain('sandbox off')
  expect(run.stderr).toContain('network off')
  const on = await cli(['-p', 'hello', '--network'], { cwd: repo, home, fixture: script([say('Hi.')]) })
  expect(on.stderr).toContain('network on')
})

test('ISC-73: asterow refuses to start in the home folder, a parent of it, or /', async () => {
  const { repo, home } = sample()
  for (const where of [homedir(), dirname(homedir()), '/']) {
    const run = await cli(headless('hello', ['--cwd', where]), { cwd: repo, home, fixture: script([say('Hi.')]) })
    expect(run.code).toBe(2)
    expect(run.stderr).toContain("won't start in your home folder")
  }
})

test('ISC-102: SIGINT during a headless run exits 130 within three seconds and leaves a session --continue can load', async () => {
  const { repo, home } = sample()
  const stall = script([{ stall: true } as never])
  const log = join(folder('log'), 'requests.jsonl')
  const proc = Bun.spawn([BIN, ...headless('wait for it')], { cwd: repo, env: { ...process.env, ASTEROW_HOME: home, ASTEROW_FIXTURE: stall, ASTEROW_FIXTURE_LOG: log, NO_COLOR: '1' }, stdout: 'pipe', stderr: 'pipe' })
  for (let waited = 0; !existsSync(log) && waited < 5000; waited += 50) await Bun.sleep(50)
  expect(existsSync(log)).toBe(true)
  const sent = performance.now()
  proc.kill('SIGINT')
  expect(await proc.exited).toBe(130)
  expect(performance.now() - sent).toBeLessThan(3000)
  const file = readdirSync(join(home, 'sessions'), { recursive: true }).map(String).find((name) => name.endsWith('session.jsonl'))!
  const last = JSON.parse(readFileSync(join(home, 'sessions', file), 'utf8').trim().split('\n').at(-1)!) as { type: string; outcome?: string }
  expect(last).toMatchObject({ type: 'turn_end', outcome: 'cancelled' })
  const again = await cli(['-c', ...headless('next')], { cwd: repo, home, fixture: script([say('Back again.')]), log: join(dirname(log), 'again.jsonl') })
  expect(again.code).toBe(0)
  expect(again.stdout.trim()).toBe('Back again.')
})

test('ISC-98: --continue restores the newest session of this folder, so the next request carries its earlier messages', async () => {
  const { repo, home } = sample()
  await cli(headless('first question'), { cwd: repo, home, fixture: script([say('first answer')]) })
  const log = join(folder('log'), 'second.jsonl')
  const second = await cli(['-c', ...headless('second question')], { cwd: repo, home, fixture: script([say('second answer')]), log })
  expect(second.code).toBe(0)
  const [request] = await sessionRequests(log)
  const text = request!.messages.map((message) => message.content).join('\n')
  expect(text).toContain('first question')
  expect(text).toContain('first answer')
  expect(request!.messages.at(-1)).toMatchObject({ role: 'user', content: 'second question' })
  const other = folder('elsewhere')
  const none = await cli(['-c', ...headless('x')], { cwd: other, home, fixture: script([say('x')]) })
  expect(none.code).toBe(2)
  expect(none.stderr).toContain('no session to continue')
})

test('ISC-101: --resume from another folder is refused with the folder to change to', async () => {
  const { repo, home } = sample()
  await cli(headless('first question'), { cwd: repo, home, fixture: script([say('first answer')]) })
  const id = (await cli(['sessions'], { cwd: repo, home })).stdout.split(/\s+/)[0]!
  const other = folder('other')
  const run = await cli(['-r', id, ...headless('go on')], { cwd: other, home, fixture: script([say('x')]) })
  expect(run.code).toBe(2)
  expect(run.stderr).toContain(repo)
  expect(run.stderr).toContain('Change to that folder')
})

test('ISC-114: asterow sessions lists the folder\'s sessions with id, time and first prompt', async () => {
  const { repo, home } = sample()
  await cli(headless('first question about the average'), { cwd: repo, home, fixture: script([say('a')]) })
  await cli(headless('second question'), { cwd: repo, home, fixture: script([say('b')]) })
  const lines = (await cli(['sessions'], { cwd: repo, home })).stdout.trim().split('\n')
  expect(lines).toHaveLength(2)
  expect(lines[0]).toMatch(/^\d{8}-\d{6}-[0-9a-f]+ {2}\d{4}-\d{2}-\d{2} \d{2}:\d{2} {2}second question/)
  expect(lines[1]).toContain('first question about the average')
  expect((await cli(['sessions'], { cwd: folder('empty'), home })).stdout).toContain('No sessions')
})

test('ISC-159: asterow diff prints the newest session\'s agent diff without starting a session', async () => {
  const { repo, home } = sample()
  await cli(headless(TASK, ['--mode', 'auto']), { cwd: repo, home, fixture: script(sampleScript().steps) })
  const count = () => readdirSync(join(home, 'sessions'), { recursive: true }).filter((name) => /session\.jsonl$/.test(String(name))).length
  const before = count()
  const run = await cli(['diff'], { cwd: repo, home })
  expect(run.code).toBe(0)
  expect(run.stdout).toContain('-  return values.reduce((sum, value) => sum + value, 0) / (values.length - 1)')
  expect(run.stdout).toContain('+  return values.reduce((sum, value) => sum + value, 0) / values.length')
  expect(count()).toBe(before)
})

test('ISC-116: a folder whose newest session ended mid-turn shows the unfinished task, and Enter continues it', async () => {
  const { repo, home } = sample()
  const log = join(folder('log'), 'killed.jsonl')
  const proc = Bun.spawn([BIN, ...headless('fix the average please')], { cwd: repo, env: { ...process.env, ASTEROW_HOME: home, ASTEROW_FIXTURE: script([{ stall: true } as never]), HYPERAL_FIXTURE_LOG: log, NO_COLOR: '1' }, stdout: 'pipe', stderr: 'pipe' })
  for (let waited = 0; !existsSync(log) && waited < 5000; waited += 50) await Bun.sleep(50)
  proc.kill('SIGKILL')
  await proc.exited
  const resumed = join(dirname(log), 'resumed.jsonl')
  const run = await cli(['--no-sandbox'], { cwd: repo, home, fixture: script([say('Picking it back up.')]), log: resumed, stdin: '\n/exit\n' })
  expect(run.code).toBe(0)
  expect(run.stdout).toContain('Unfinished task: fix the average please')
  expect(run.stdout).toContain('Picking it back up.')
  const [request] = await sessionRequests(resumed)
  const text = request!.messages.map((message) => message.content)
  expect(text).toContain('fix the average please')
  expect(text.at(-1)).toBe('Continue the unfinished task.')
})

test('ISC-6: asterow doctor prints one line each for Bun, Git, ripgrep, Docker Model Runner, the model, Verse, Coda and the sandbox', async () => {
  const { repo, home } = sample()
  const run = await cli(['doctor', '--no-sandbox'], { cwd: repo, home, fixture: script([]) })
  const lines = run.stdout.trim().split('\n')
  const core = lines.slice(0, 8)
  expect(core.map((line) => line.slice(4, 13).trim())).toEqual(['Bun', 'Git', 'ripgrep', 'Docker', 'Model', 'Verse', 'Coda', 'Sandbox'])
  expect(core.every((line) => line.startsWith('ok'))).toBe(true)
  // Web search is off in this run, so its lines are information and don't fail the doctor.
  expect(lines.slice(8).every((line) => line.startsWith('--') || line.startsWith('ok'))).toBe(true)
  expect(lines[8]).toMatch(/^--  Web\s+off for this run/)
  expect(run.code).toBe(0)
  const down = await cli(['doctor', '--no-sandbox'], { cwd: repo, home, env: { MODEL_RUNNER_HOST: '127.0.0.1:9' } })
  expect(down.code).toBe(1)
  expect(down.stdout).toContain('no  Docker')
})

test('ISC-8: bun scripts/drive.ts exits 0 and leaves the transcript under .evidence', async () => {
  const drive = Bun.spawn([process.execPath, resolve(import.meta.dir, '..', 'scripts', 'drive.ts')], { stdout: 'pipe', stderr: 'pipe' })
  const out = await new Response(drive.stdout).text()
  expect(await drive.exited).toBe(0)
  const where = /^evidence: (.+)$/m.exec(out)?.[1]
  expect(where && existsSync(join(where, 'text.session.jsonl')) && existsSync(join(where, 'events.jsonl'))).toBe(true)
  if (where) rmSync(where, { recursive: true, force: true })
  mkdirSync(resolve(import.meta.dir, '..', '.evidence'), { recursive: true })
})

test('interactive: slash commands show the agent diff, undo it, and switch the mode', async () => {
  const { repo, home } = sample()
  const fixture = script([call('write', { file_path: 'notes.txt', content: 'hello\n' }), say('Made the file.'), say('Made the file; nothing ran.')])
  const input = 'make a notes file\n/help\n/diff\n/status\n/mode plan\n/undo\n/bogus\n/exit\n'
  const run = await cli(['--no-sandbox', '--mode', 'auto'], { cwd: repo, home, fixture, stdin: input })
  expect(run.code).toBe(0)
  for (const name of ['/diff', '/undo', '/compact', '/status', '/mode', '/model', '/clear', '/exit']) expect(run.stdout).toContain(name)
  expect(run.stdout).toContain('+hello')
  expect(run.stdout).toContain('auto mode')
  expect(run.stdout).toMatch(/Deleted notes\.txt/)
  expect(run.stdout).toContain("/bogus isn't a command")
  expect(existsSync(join(repo, 'notes.txt'))).toBe(false)
})
