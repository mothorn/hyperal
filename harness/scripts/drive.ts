// The harness block of the ISA: runs `asterow -p` on a sample repository with a failing test, saves the evidence, and exits 0
// only when the repository's test passes afterwards. `--live` uses the installed model instead of the scripted one.
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildSampleRepo, sampleScript, TASK } from './sample.ts'

const root = resolve(import.meta.dir, '..')
const live = process.argv.includes('--live')
// --live runs Trace unless --model names another installed model, like the 9B stand-in before the Studio arrives.
const at = process.argv.indexOf('--model')
const model = at > 0 && process.argv[at + 1] ? ['--model', process.argv[at + 1]!] : []
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const evidence = join(root, '.evidence', stamp)
mkdirSync(evidence, { recursive: true })
const scratch = mkdtempSync(join(tmpdir(), 'asterow-drive-'))
const failures: string[] = []

const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'ok' : 'no'}  ${what}`)
  if (!ok) failures.push(what)
}

async function run(args: string[], cwd: string, env: Record<string, string | undefined> = {}) {
  const proc = Bun.spawn(args, { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1', ...env } })
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, code }
}

async function drive(name: string, flags: string[]) {
  const repo = join(scratch, name)
  const home = join(scratch, `${name}-home`)
  mkdirSync(repo)
  buildSampleRepo(repo)
  const fixture = join(scratch, 'fixture.json')
  writeFileSync(fixture, JSON.stringify(sampleScript()))
  const env: Record<string, string | undefined> = { ASTEROW_HOME: home }
  if (!live) Object.assign(env, { ASTEROW_FIXTURE: fixture, ASTEROW_FIXTURE_LOG: join(evidence, `${name}-requests.jsonl`) })
  const sandbox = live ? [] : ['--no-sandbox']
  const result = await run([join(root, 'bin', 'asterow'), '-p', TASK, '--mode', 'auto', ...sandbox, ...model, ...flags, '--cwd', repo], repo, env)
  const tests = await run([process.execPath, 'test'], repo)
  const diff = await run(['git', 'diff'], repo)
  const stat = await run(['git', 'diff', '--stat'], repo)
  writeFileSync(join(evidence, `${name}.stdout.txt`), result.stdout)
  writeFileSync(join(evidence, `${name}.stderr.txt`), result.stderr)
  writeFileSync(join(evidence, `${name}.diff`), diff.stdout)
  writeFileSync(join(evidence, `${name}.tests.txt`), tests.stdout + tests.stderr)
  const sessions = readdirSync(join(home, 'sessions'), { recursive: true }).map(String).filter((path) => path.endsWith('session.jsonl'))
  if (sessions[0]) cpSync(join(home, 'sessions', sessions[0]), join(evidence, `${name}.session.jsonl`))
  return { ...result, tests, diff, stat }
}

const text = await drive('text', [])
check(text.code === 0, `asterow -p exits 0 (got ${text.code})`)
check(text.stdout.trim() !== '', 'the final answer is on stdout')
check(text.tests.code === 0, 'the sample repository passes its test afterwards')
check(text.diff.stdout.includes('src/stats.ts'), `the diff changes the source file: ${text.stat.stdout.trim().split('\n').at(-1)}`)
check(text.stderr.includes('src/stats.ts'), 'the closing report on stderr names the changed file')

if (!live) {
  const json = await drive('json', ['--json'])
  const events = json.stdout.trim().split('\n').map((line) => JSON.parse(line) as { type: string; outcome?: string })
  writeFileSync(join(evidence, 'events.jsonl'), json.stdout)
  check(json.code === 0 && events.at(-1)?.type === 'result' && events.at(-1)?.outcome === 'done', 'the --json stream ends with a done result')
}

rmSync(scratch, { recursive: true, force: true })
console.log(`evidence: ${evidence}`)
console.log(failures.length === 0 ? 'drive: passed.' : `drive: ${failures.length} check${failures.length === 1 ? '' : 's'} failed.`)
process.exit(failures.length === 0 ? 0 : 1)
