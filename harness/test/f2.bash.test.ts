import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig } from '../src/config.ts'
import { runCommand } from '../src/exec/run.ts'
import type { CommandOptions } from '../src/exec/run.ts'
import { scrubEnv } from '../src/exec/sandbox.ts'
import { LIMITS } from '../src/limits.ts'
import { createFileTracker } from '../src/tools/tracker.ts'
import { bashTool } from '../src/tools/bash.ts'
import type { CommandRecord, Config, ToolContext, ToolOutcome } from '../src/types.ts'

const SLOW = 30_000

let ws: string
let spillDir: string
let pids: number[]

beforeEach(() => {
  ws = realpathSync(mkdtempSync(join(tmpdir(), 'hyperal-bash-')))
  spillDir = join(ws, '.spill')
  pids = []
})

afterEach(() => {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  rmSync(ws, { recursive: true, force: true })
})

function options(command: string, over: Partial<CommandOptions> = {}): CommandOptions {
  return { command, cwd: ws, timeoutMs: 20_000, memoryMb: 4096, signal: new AbortController().signal, sandbox: null, spillDir, maxChars: 6000, ...over }
}

const run = (command: string, over: Partial<CommandOptions> = {}) => runCommand(options(command, over))

function pidFrom(name: string): number {
  const pid = Number(readFileSync(join(ws, name), 'utf8').trim())
  pids.push(pid)
  return pid
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function goneWithin(pid: number, ms: number): Promise<boolean> {
  for (const start = Date.now(); Date.now() - start < ms; ) {
    if (!alive(pid)) return true
    await Bun.sleep(25)
  }
  return !alive(pid)
}

async function until(ready: () => boolean, ms = 10_000): Promise<void> {
  for (const start = Date.now(); !ready() && Date.now() - start < ms; ) await Bun.sleep(20)
  expect(ready()).toBe(true)
}

function context(over: Partial<Config> = {}, signal: AbortSignal = new AbortController().signal) {
  const records: CommandRecord[] = []
  const ctx: ToolContext = {
    workspace: ws,
    sessionDir: join(ws, '.session'),
    signal,
    config: { ...defaultConfig({}), sandbox: false, ...over },
    files: createFileTracker(),
    checkpoints: {
      capture: async () => {},
      recordWrite: async () => {},
      diff: async () => [],
      undo: async () => ({ restored: [], deleted: [], skipped: [] }),
      lastTurnWithChanges: () => null,
    },
    ledger: { noteCommand: (record: CommandRecord) => void records.push(record) } as unknown as ToolContext['ledger'],
    turn: 1,
    step: 3,
  }
  return { ctx, records }
}

async function callBash(args: Record<string, unknown>, ctx: ToolContext): Promise<{ outcome: ToolOutcome; permission: unknown }> {
  const plan = await bashTool.plan(args, ctx)
  return { outcome: await plan.run(), permission: plan.permission }
}

test('ISC-61: a non-zero exit is an ordinary result carrying the exit code and the combined output', async () => {
  const result = await run('echo out; echo err >&2; echo more; exit 3')
  expect(result.exitCode).toBe(3)
  expect(result.output).toBe('out\nerr\nmore\n')
  expect(result.lastLine).toBe('more')
  expect(result.timedOut || result.overMemory || result.aborted).toBe(false)
  expect((await run('echo fine')).exitCode).toBe(0)
  expect((await run('exit 255')).exitCode).toBe(255)
  expect((await run('kill -9 $$')).exitCode).toBe(137)
  expect((await run('this-command-does-not-exist-hyperal')).exitCode).toBe(127)
  expect((await run('echo "unclosed')).output).toMatch(/unexpected EOF/)

  const { ctx, records } = context()
  const failed = await callBash({ command: 'echo out; echo err >&2; exit 3' }, ctx)
  expect(failed.outcome.ok).toBe(false)
  expect(failed.outcome.content).toBe('exit 3\nout\nerr')
  expect(records).toEqual([{ command: 'echo out; echo err >&2; exit 3', exitCode: 3, timedOut: false, lastLine: 'err', step: 3, readOnly: false }])
  const fine = await callBash({ command: 'ls' }, ctx)
  expect(fine.outcome.ok).toBe(true)
  expect(fine.outcome.content.startsWith('exit 0\n')).toBe(true)
  expect(records[1]?.readOnly).toBe(true)
  expect((await callBash({ command: 'true' }, ctx)).outcome.content).toBe('exit 0\n(no output)')
  expect(failed.permission).toMatchObject({ kind: 'bash', tool: 'bash', target: 'echo out; echo err >&2; exit 3', risk: 'normal' })
}, SLOW)

test('ISC-62: output over the cap comes back as head, a cut marker and tail, with the full output saved to a named file', async () => {
  const result = await run('seq 1 5000', { maxChars: 2000 })
  expect(result.output.length).toBeLessThanOrEqual(2000)
  expect(result.output.startsWith('1\n2\n3\n')).toBe(true)
  expect(result.output.trimEnd().endsWith('\n4999\n5000'.slice(1))).toBe(true)
  const marker = result.output.split('\n').find((line) => line.startsWith('[... '))
  expect(marker).toMatch(/\[\.\.\. \d+ characters cut; the full output is in /)
  expect(result.spillPath).not.toBeNull()
  expect(marker).toContain(result.spillPath!)
  expect(readFileSync(result.spillPath!, 'utf8')).toBe(`${Array.from({ length: 5000 }, (_, i) => i + 1).join('\n')}\n`)
  const headLines = result.output.slice(0, result.output.indexOf('[... ')).split('\n').length
  const tailLines = result.output.slice(result.output.indexOf(']\n') + 2).split('\n').length
  expect(tailLines).toBeGreaterThan(headLines)

  const small = await run('seq 1 20', { maxChars: 2000 })
  expect(small.spillPath).toBeNull()
  expect(small.output.endsWith('19\n20\n')).toBe(true)
  expect(existsSync(spillDir) ? readdirNames(spillDir).length : 0).toBe(1)

  const { ctx } = context({ contextTokens: 16384 })
  const bounded = await callBash({ command: 'seq 1 5000' }, ctx)
  expect(bounded.outcome.content.length).toBeLessThanOrEqual(LIMITS.bashChars + 20)
  expect(bounded.outcome.content).toContain(join(ctx.sessionDir, 'output'))
  const wide = await callBash({ command: 'seq 1 5000' }, context({ contextTokens: 65536 }).ctx)
  expect(wide.outcome.content.length).toBeGreaterThan(bounded.outcome.content.length)
}, SLOW)

function readdirNames(dir: string): string[] {
  return [...new Bun.Glob('*').scanSync({ cwd: dir, dot: true })]
}

test('ISC-63: a grandchild of a command that passes its time limit is gone within three seconds of the limit', async () => {
  const result = await run('sleep 60 & echo $! > pid.txt; wait', { timeoutMs: 400 })
  expect(result.timedOut).toBe(true)
  expect(result.exitCode).toBeNull()
  expect(result.durationMs).toBeLessThan(400 + 3000)
  expect(await goneWithin(pidFrom('pid.txt'), 100)).toBe(true)

  const stubborn = await run("trap '' TERM; sleep 60 & echo $! > pid2.txt; wait", { timeoutMs: 400 })
  expect(stubborn.timedOut).toBe(true)
  expect(stubborn.durationMs).toBeGreaterThanOrEqual(2000)
  expect(stubborn.durationMs).toBeLessThan(400 + 3000)
  expect(await goneWithin(pidFrom('pid2.txt'), 100)).toBe(true)

  const { ctx, records } = context()
  const outcome = await callBash({ command: 'sleep 60 & echo $! > pid3.txt; wait', timeout: 1 }, ctx)
  expect(outcome.outcome.ok).toBe(false)
  expect(outcome.outcome.content).toMatch(/^exit none: stopped at the 1 s time limit\./)
  expect(records[0]).toMatchObject({ exitCode: null, timedOut: true })
  expect(await goneWithin(pidFrom('pid3.txt'), 100)).toBe(true)

  const capped = context({ bashMaxTimeoutMs: 700 })
  const clamped = await callBash({ command: 'sleep 30', timeout: 50 }, capped.ctx)
  expect(clamped.outcome.content).toMatch(/^exit none: stopped at the 0\.7 s time limit/)
  const defaulted = await callBash({ command: 'sleep 30' }, context({ bashTimeoutMs: 600 }).ctx)
  expect(defaulted.outcome.content).toMatch(/^exit none: stopped at the 0\.6 s time limit/)
}, SLOW)

test('ISC-64: a process the command detached with nohup, or into its own session, does not outlive the tool call', async () => {
  const quick = await run('nohup sleep 60 > /dev/null 2>&1 & echo $! > nohup.txt')
  expect(quick.exitCode).toBe(0)
  expect(await goneWithin(pidFrom('nohup.txt'), 1500)).toBe(true)

  writeFileSync(
    join(ws, 'detach.js'),
    `const { spawn } = require('node:child_process')
const [, , program, file, cwd, wipe] = process.argv
const child = spawn(program === 'sleep' ? 'sleep' : process.execPath, program === 'sleep' ? ['60'] : ['-e', 'setTimeout(() => {}, 60000)'], {
  detached: true,
  stdio: 'ignore',
  cwd,
  env: wipe === 'wipe' ? {} : process.env,
})
child.unref()
require('node:fs').writeFileSync(file, String(child.pid))
`,
  )
  // Its own session, its folder inside the workspace: found by where it is.
  const nearby = await run(`${process.execPath} detach.js sleep nearby.txt ${ws}`)
  expect(nearby.exitCode).toBe(0)
  expect(await goneWithin(pidFrom('nearby.txt'), 1500)).toBe(true)

  // Its own session, no environment, folder inside the workspace: found by where it is.
  const bare = await run(`${process.execPath} detach.js sleep bare.txt ${ws} wipe`)
  expect(bare.exitCode).toBe(0)
  expect(await goneWithin(pidFrom('bare.txt'), 1500)).toBe(true)

  // Its own session, folder elsewhere: found by the marker in its environment.
  const marked = await run(`${process.execPath} detach.js bun marked.txt /`)
  expect(marked.exitCode).toBe(0)
  expect(await goneWithin(pidFrom('marked.txt'), 1500)).toBe(true)
}, SLOW)
test('ISC-64: an orphaned process of someone else that started before the command is left alone', async () => {
  Bun.spawnSync(['/bin/sh', '-c', 'sleep 60 </dev/null >/dev/null 2>&1 & echo $! > bystander.txt'], { cwd: ws })
  const bystander = pidFrom('bystander.txt')
  await Bun.sleep(2600)
  expect(alive(bystander)).toBe(true)
  const result = await run('sleep 1.2 & wait')
  expect(result.exitCode).toBe(0)
  expect(alive(bystander)).toBe(true)
}, SLOW)

const grower = (megabytes: number) => `const hold = Buffer.alloc(${megabytes} * 1024 * 1024, 1)\nconsole.log('allocated', hold.length)\nawait Bun.sleep(Number(process.argv[2]))\n`

test('ISC-65: a command whose processes pass the memory cap is killed and reported as over the memory limit', async () => {
  writeFileSync(join(ws, 'grow.ts'), grower(150))
  const killed = await run(`${process.execPath} grow.ts 20000`, { memoryMb: 64 })
  expect(killed.overMemory).toBe(true)
  expect(killed.exitCode).toBeNull()
  expect(killed.timedOut).toBe(false)
  expect(killed.durationMs).toBeLessThan(8000)

  const light = await run('sleep 1', { memoryMb: 64 })
  expect(light.overMemory).toBe(false)
  expect(light.exitCode).toBe(0)
  const roomy = await run(`${process.execPath} grow.ts 300`, { memoryMb: 1024 })
  expect(roomy.exitCode).toBe(0)
  expect(roomy.output).toContain('allocated')

  const { ctx, records } = context({ bashMemoryMb: 64 })
  const tool = await callBash({ command: `${process.execPath} grow.ts 20000` }, ctx)
  expect(tool.outcome.ok).toBe(false)
  expect(tool.outcome.content).toMatch(/^exit none: stopped because it used more than 64 MB of memory\./)
  expect(records[0]?.exitCode).toBeNull()
}, SLOW)

test('ISC-66: cancelling the turn kills the running command and everything it started', async () => {
  const controller = new AbortController()
  const pending = run('sleep 60 & echo $! > pid.txt; wait', { signal: controller.signal })
  await until(() => existsSync(join(ws, 'pid.txt')) && readFileSync(join(ws, 'pid.txt'), 'utf8').trim() !== '')
  const pid = pidFrom('pid.txt')
  expect(alive(pid)).toBe(true)
  controller.abort()
  const result = await pending
  expect(result.aborted).toBe(true)
  expect(result.timedOut).toBe(false)
  expect(result.exitCode).toBeNull()
  expect(result.durationMs).toBeLessThan(3000)
  expect(await goneWithin(pid, 100)).toBe(true)

  const stubborn = new AbortController()
  const second = run("trap '' TERM; sleep 60 & echo $! > pid2.txt; wait", { signal: stubborn.signal })
  await until(() => existsSync(join(ws, 'pid2.txt')) && readFileSync(join(ws, 'pid2.txt'), 'utf8').trim() !== '')
  const pid2 = pidFrom('pid2.txt')
  stubborn.abort()
  const stopped = await second
  expect(stopped.aborted).toBe(true)
  expect(stopped.durationMs).toBeLessThan(5000)
  expect(await goneWithin(pid2, 100)).toBe(true)

  const early = new AbortController()
  early.abort()
  const never = await run('echo ran > ran.txt', { signal: early.signal })
  expect(never).toMatchObject({ aborted: true, exitCode: null })
  expect(existsSync(join(ws, 'ran.txt'))).toBe(false)

  const live = new AbortController()
  const { ctx, records } = context({}, live.signal)
  const tool = callBash({ command: 'sleep 60' }, ctx)
  await Bun.sleep(300)
  live.abort()
  const cancelled = await tool
  expect(cancelled.outcome.ok).toBe(false)
  expect(cancelled.outcome.content).toMatch(/^exit none: cancelled/)
  expect(records[0]).toMatchObject({ exitCode: null, timedOut: false })
}, SLOW)

test('ISC-67: a command runs without any variable whose name holds KEY, TOKEN, SECRET, PASSWORD or CREDENTIAL', async () => {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    KEEP_ME: 'kept',
    OPENAI_API_KEY: 'a',
    github_token: 'b',
    DB_PASSWORD: 'c',
    AWS_SECRET_ACCESS_KEY: 'd',
    GOOGLE_CREDENTIALS: 'e',
    MyKeyring: 'f',
    NOT_SET: undefined,
  }
  const result = await run('env', { env })
  const names = result.output.split('\n').map((line) => line.slice(0, line.indexOf('=')))
  expect(names).toContain('KEEP_ME')
  for (const hidden of ['OPENAI_API_KEY', 'github_token', 'DB_PASSWORD', 'AWS_SECRET_ACCESS_KEY', 'GOOGLE_CREDENTIALS', 'MyKeyring', 'NOT_SET']) {
    expect(names).not.toContain(hidden)
  }
  expect(result.output).not.toMatch(/=[a-f]$/m)

  process.env.HYPERAL_TEST_API_TOKEN = 'leak'
  try {
    expect((await run('env')).output).not.toContain('HYPERAL_TEST_API_TOKEN')
  } finally {
    delete process.env.HYPERAL_TEST_API_TOKEN
  }
  expect(scrubEnv({ a: '1', AUTH_TOKEN: '2', b: undefined })).toEqual({ a: '1' })
  const marker = (await run('echo "$ASTEROW_CMD"')).output.trim()
  expect(marker).toMatch(/^[0-9a-f]{16}$/)
  expect((await run('echo "$ASTEROW_CMD"')).output.trim()).not.toBe(marker)
}, SLOW)
