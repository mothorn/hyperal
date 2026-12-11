import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig } from '../src/config.ts'
import { runCommand } from '../src/exec/run.ts'
import type { CommandOptions } from '../src/exec/run.ts'
import { buildProfile, SANDBOX_EXEC, sandboxStatus } from '../src/exec/sandbox.ts'
import { createFileTracker } from '../src/tools/tracker.ts'
import { bashTool } from '../src/tools/bash.ts'
import type { ToolContext } from '../src/types.ts'

const status = await sandboxStatus()
const sandboxed = status.available ? test : test.skip
if (!status.available) {
  console.warn(
    `SANDBOX TESTS SKIPPED: ${status.reason}. Run them from a terminal that is not itself sandboxed: cd harness && bun test test/f3.sandbox.test.ts`,
  )
}

const SLOW = 30_000
const suffix = () => randomBytes(6).toString('hex')

let ws: string
let spillDir: string
let scratch: string[]

beforeEach(() => {
  ws = realpathSync(mkdtempSync(join(tmpdir(), 'hyperal-sbx-')))
  spillDir = join(ws, '.spill')
  scratch = []
})

afterEach(() => {
  for (const path of [ws, ...scratch]) rmSync(path, { recursive: true, force: true })
})

function sandboxRun(command: string, over: Partial<CommandOptions> = {}, network = false, readable: string[] = []) {
  return runCommand({
    command,
    cwd: ws,
    timeoutMs: 20_000,
    memoryMb: 4096,
    signal: new AbortController().signal,
    sandbox: { workspace: ws, network, readable },
    spillDir,
    maxChars: 6000,
    ...over,
  })
}

const plainRun = (command: string, cwd = ws) =>
  runCommand({ command, cwd, timeoutMs: 20_000, memoryMb: 4096, signal: new AbortController().signal, sandbox: null, spillDir, maxChars: 6000 })

// A profile built for a home folder inside the temp folder, so nothing here touches the real one.
function fakeHome(projectName = 'project') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hyperal-home-')))
  scratch.push(base)
  const layout = {
    base,
    home: join(base, 'home'),
    project: join(base, 'home', projectName),
    sibling: join(base, 'home', 'sibling'),
    ssh: join(base, 'home', '.ssh'),
    bun: join(base, 'home', '.bun', 'bin'),
    extra: join(base, 'home', 'extra'),
    allowedTmp: join(base, 'zone'),
    elsewhere: join(base, 'elsewhere'),
  }
  for (const dir of Object.values(layout)) mkdirSync(dir, { recursive: true })
  for (const dir of [layout.project, layout.sibling, layout.ssh, layout.bun, layout.extra, layout.elsewhere]) writeFileSync(join(dir, 'f.txt'), 'data')
  const profile = buildProfile({ workspace: layout.project, network: false, readable: [layout.extra], home: layout.home, tmpDirs: [layout.allowedTmp] })
  const inside = (command: string) => {
    const done = Bun.spawnSync([SANDBOX_EXEC, '-p', profile, '/bin/bash', '-c', command], { cwd: layout.project, stdout: 'pipe', stderr: 'pipe' })
    return { code: done.exitCode, out: done.stdout.toString() + done.stderr.toString() }
  }
  return { ...layout, profile, inside }
}

function stampOf(repo: string): string {
  const index = createHash('sha256').update(readFileSync(join(repo, '.git', 'index'))).digest('hex')
  const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: repo }).stdout.toString().trim()
  const refs = Bun.spawnSync(['git', 'for-each-ref'], { cwd: repo }).stdout.toString()
  return [index, readFileSync(join(repo, '.git', 'HEAD'), 'utf8').trim(), head, refs].join('|')
}

function makeRepo(dir: string): void {
  const git = (...args: string[]) => {
    const done = Bun.spawnSync(['git', ...args], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })
    expect(done.exitCode).toBe(0)
  }
  mkdirSync(dir, { recursive: true })
  git('init', '-q')
  git('config', 'user.email', 'sandbox-test')
  git('config', 'user.name', 'Test')
  git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  git('add', '.')
  git('commit', '-q', '-m', 'first')
  writeFileSync(join(dir, 'a.txt'), 'two\n')
  writeFileSync(join(dir, 'new.txt'), 'new\n')
}

sandboxed('ISC-88: inside the sandbox a command can write to the workspace and to the temporary folder, and its tools run', async () => {
  const inTmp = join(tmpdir(), `hyperal-sbx-${suffix()}.txt`)
  const inSlashTmp = join('/tmp', `hyperal-sbx-${suffix()}.txt`)
  scratch.push(inTmp, inSlashTmp)
  const result = await sandboxRun(`echo a > in-ws.txt && mkdir sub && echo c > sub/c.txt && echo b > "${inTmp}" && echo d > "${inSlashTmp}" && cat in-ws.txt`)
  expect(result).toMatchObject({ exitCode: 0, output: 'a\n' })
  expect(readFileSync(join(ws, 'sub', 'c.txt'), 'utf8')).toBe('c\n')
  expect(readFileSync(inTmp, 'utf8')).toBe('b\n')
  expect(readFileSync(inSlashTmp, 'utf8')).toBe('d\n')

  const bun = await sandboxRun(`${process.execPath} -e "console.log(6 * 7)"`)
  expect(bun).toMatchObject({ exitCode: 0, output: '42\n' })
  makeRepo(join(ws, 'repo'))
  const git = await sandboxRun('git status --short', { cwd: join(ws, 'repo'), sandbox: { workspace: join(ws, 'repo'), network: false, readable: [] } })
  expect(git.exitCode).toBe(0)
  expect(git.output).toContain('a.txt')
}, SLOW)

sandboxed('ISC-89: inside the sandbox a command cannot create a file in the home folder', async () => {
  const name = `.hyperal-sandbox-test-${suffix()}`
  const target = join(homedir(), name)
  scratch.push(target)
  try {
    const result = await sandboxRun(`touch "${target}"; echo "touch exit $?"; mkdir "${target}-dir"; echo "mkdir exit $?"; echo x > "${target}"; echo "write exit $?"`)
    expect(result.output).toMatch(/touch exit [1-9]/)
    expect(result.output).toMatch(/mkdir exit [1-9]/)
    expect(result.output).toMatch(/write exit [1-9]/)
    expect(existsSync(target)).toBe(false)
    expect(existsSync(`${target}-dir`)).toBe(false)
  } finally {
    rmSync(target, { recursive: true, force: true })
    rmSync(`${target}-dir`, { recursive: true, force: true })
  }

  const fake = fakeHome()
  expect(fake.inside(`touch "${fake.home}/new.txt"`).code).not.toBe(0)
  expect(fake.inside(`mkdir "${fake.home}/newdir"`).code).not.toBe(0)
  expect(fake.inside(`echo x > "${fake.home}/.zshrc"`).code).not.toBe(0)
  expect(fake.inside(`echo x > "${fake.sibling}/f.txt"`).code).not.toBe(0)
  expect(fake.inside(`touch "${fake.elsewhere}/new.txt"`).code).not.toBe(0)
  expect(existsSync(join(fake.home, 'new.txt')) || existsSync(join(fake.home, '.zshrc')) || existsSync(join(fake.elsewhere, 'new.txt'))).toBe(false)
  expect(fake.inside('touch made.txt').code).toBe(0)
  expect(fake.inside(`touch "${fake.allowedTmp}/made.txt"`).code).toBe(0)
  expect(existsSync(join(fake.project, 'made.txt')) && existsSync(join(fake.allowedTmp, 'made.txt'))).toBe(true)
  expect((await plainRun(`touch "${fake.home}/control.txt"`)).exitCode).toBe(0)
}, SLOW)

sandboxed('ISC-90: inside the sandbox git commit, git stash and git reset --hard fail and leave the index and HEAD as they were', async () => {
  const repo = join(ws, 'repo')
  makeRepo(repo)
  const control = join(ws, 'control')
  Bun.spawnSync(['cp', '-R', repo, control])
  const before = stampOf(repo)
  const attempts = ['git commit -a -m changed', 'git stash', 'git reset --hard', 'git checkout -- a.txt', 'git add new.txt', 'git branch other', 'git tag v1']
  for (const command of attempts) {
    const result = await sandboxRun(command, { cwd: repo, sandbox: { workspace: repo, network: false, readable: [] } })
    expect({ command, exitCode: result.exitCode }).not.toEqual({ command, exitCode: 0 })
    expect({ command, output: result.output }).toMatchObject({ output: expect.stringMatching(/index\.lock|Operation not permitted|could not|unable|error|fatal/i) })
    expect({ command, stamp: stampOf(repo) }).toEqual({ command, stamp: before })
  }
  expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n')
  expect(existsSync(join(repo, 'new.txt'))).toBe(true)
  const own = { cwd: repo, sandbox: { workspace: repo, network: false, readable: [] } }
  expect((await sandboxRun('git status --short', own)).exitCode).toBe(0)
  expect((await sandboxRun('git log --oneline && git diff --stat', own)).exitCode).toBe(0)

  const free = await plainRun('git commit -a -m changed', control)
  expect(free.exitCode).toBe(0)
  expect(stampOf(control)).not.toBe(before)
}, SLOW)

sandboxed('ISC-91: inside the sandbox a command cannot read ~/.ssh, a sibling project folder or the home folder itself', async () => {
  const library = join(homedir(), 'Library')
  const real = await sandboxRun(`ls "${library}"; echo "ls exit $?"; cat "${homedir()}/.zshrc"; echo "cat exit $?"; ls "${homedir()}"; echo "home exit $?"`)
  expect(real.output).toMatch(/ls exit [1-9]/)
  expect(real.output).toMatch(/home exit [1-9]/)
  expect(real.output).toMatch(/Operation not permitted/)
  if (existsSync(join(homedir(), '.ssh'))) expect((await sandboxRun(`ls "${homedir()}/.ssh"`)).exitCode).not.toBe(0)
  if (existsSync(library)) expect((await plainRun(`ls "${library}"`)).exitCode).toBe(0)

  const fake = fakeHome()
  expect(fake.inside(`cat "${fake.ssh}/f.txt"`).code).not.toBe(0)
  expect(fake.inside(`cat "${fake.sibling}/f.txt"`).code).not.toBe(0)
  expect(fake.inside(`ls "${fake.home}"`).code).not.toBe(0)
  expect(fake.inside(`ls "${fake.ssh}"`).code).not.toBe(0)
  expect(fake.inside('cat f.txt')).toMatchObject({ code: 0, out: 'data' })
  expect(fake.inside(`cat "${fake.elsewhere}/f.txt"`)).toMatchObject({ code: 0, out: 'data' })
  expect(fake.inside(`cat "${fake.extra}/f.txt"`)).toMatchObject({ code: 0, out: 'data' })
  expect(fake.inside(`cat "${fake.bun}/f.txt"`)).toMatchObject({ code: 0, out: 'data' })
  expect(fake.inside(`stat "${fake.home}" > /dev/null`).code).toBe(0)
  expect((await plainRun(`cat "${fake.sibling}/f.txt"`)).output).toBe('data')
}, SLOW)

sandboxed('ISC-92: inside the sandbox a command cannot open a network connection unless network access was turned on', async () => {
  let requests = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => {
      requests++
      return new Response('hit')
    },
  })
  try {
    const url = `http://127.0.0.1:${server.port}/probe`
    const blocked = await sandboxRun(`/usr/bin/curl -s --max-time 4 ${url}`)
    expect(blocked.exitCode).not.toBe(0)
    expect(blocked.output).not.toContain('hit')
    const byName = await sandboxRun(`/usr/bin/curl -s --max-time 4 http://localhost:${server.port}/probe`)
    expect(byName.exitCode).not.toBe(0)
    const dns = await sandboxRun('/usr/bin/curl -s --max-time 4 http://example.com/')
    expect(dns.exitCode).not.toBe(0)
    const script = await sandboxRun(`${process.execPath} -e "fetch('${url}').then(() => process.exit(0), () => process.exit(7))"`)
    expect(script.exitCode).toBe(7)
    expect(requests).toBe(0)

    const open = await sandboxRun(`/usr/bin/curl -s --max-time 4 ${url}`, {}, true)
    expect(open).toMatchObject({ exitCode: 0, output: 'hit' })
    expect(requests).toBe(1)
  } finally {
    void server.stop(true)
  }
}, SLOW)

sandboxed('ISC-93: inside the sandbox neither osascript nor open can run', async () => {
  const control = await plainRun("/usr/bin/osascript -e 'return 41 + 1'")
  expect(control).toMatchObject({ exitCode: 0, output: '42\n' })

  const script = await sandboxRun(`/usr/bin/osascript -e 'return 41 + 1'; echo "osascript exit $?"`)
  expect(script.output).not.toContain('42')
  expect(script.output).toMatch(/osascript exit (126|1|127)/)
  expect(script.output).toMatch(/not permitted/i)

  const opener = await sandboxRun('/usr/bin/open -h; echo "open exit $?"')
  expect(opener.output).toMatch(/not permitted/i)
  expect(opener.output).toMatch(/open exit 126/)
  expect(opener.output).not.toMatch(/usage/i)
  const viaPath = await sandboxRun('open -h; echo "open exit $?"')
  expect(viaPath.output).toMatch(/open exit 126/)
  const fromScript = await sandboxRun(
    `${process.execPath} -e "try { process.exit(Bun.spawnSync(['/usr/bin/osascript', '-e', 'return 1']).exitCode === 0 ? 0 : 9) } catch { process.exit(9) }"`,
  )
  expect(fromScript.exitCode).toBe(9)
}, SLOW)

sandboxed('ISC-94: a workspace path with a space next to a quote still gets a working sandbox', async () => {
  const names = ['has space "quoted', 'back\\slash and "both"', 'plain "', "it's a 'single' one", 'a" "b']
  for (const name of names) {
    const odd = join(ws, name)
    mkdirSync(odd, { recursive: true })
    const result = await sandboxRun('echo written > out.txt && cat out.txt', { cwd: odd, sandbox: { workspace: odd, network: false, readable: [] } })
    expect({ name, exitCode: result.exitCode, output: result.output }).toEqual({ name, exitCode: 0, output: 'written\n' })
    expect(readFileSync(join(odd, 'out.txt'), 'utf8')).toBe('written\n')

    const fake = fakeHome(name)
    expect({ name, ...fake.inside('echo kept > out.txt && cat out.txt') }).toEqual({ name, code: 0, out: 'kept\n' })
    expect({ name, code: fake.inside(`touch "${fake.home}/outside.txt"`).code }).not.toEqual({ name, code: 0 })
    expect({ name, code: fake.inside(`cat "${fake.sibling}/f.txt"`).code }).not.toEqual({ name, code: 0 })
    expect({ name, code: fake.inside('touch .git-test && mkdir .git && touch .git/x').code }).not.toEqual({ name, code: 0 })
    expect(existsSync(join(fake.home, 'outside.txt'))).toBe(false)
  }
}, SLOW)

test('ISC-94: the profile escapes quotes and backslashes in every path it names', () => {
  const profile = buildProfile({ workspace: '/tmp/a "b" c\\d', network: false, readable: ['/tmp/x"y'], home: '/Users/someone', tmpDirs: ['/tmp'] })
  expect(profile).toContain('(subpath "/private/tmp/a \\"b\\" c\\\\d")')
  expect(profile).toContain('(subpath "/private/tmp/a \\"b\\" c\\\\d/.git")')
  expect(profile).toContain('(subpath "/private/tmp/x\\"y")')
  expect(profile).not.toMatch(/[^\\]"b"/)
})

test('ISC-88: the profile denies the network, writes, the home folder and the Keychain, then allows what the command needs', () => {
  const profile = buildProfile({ workspace: '/tmp/ws', network: false, readable: [], home: '/Users/someone', tmpDirs: ['/tmp'] })
  const order = ['(deny network*)', '(deny file-write*)', '(allow file-write*', '(deny file-write* (subpath "/private/tmp/ws/.git"))', '(deny file-read* (subpath "/Users/someone"))', '(allow file-read*']
  let at = -1
  for (const rule of order) {
    const found = profile.indexOf(rule, at + 1)
    expect({ rule, found: found > at }).toEqual({ rule, found: true })
    at = found
  }
  expect(profile).toContain('com.apple.SecurityServer')
  expect(profile).toContain('(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/osascript"))')
  expect(profile).toContain('(deny appleevent-send)')
  expect(buildProfile({ workspace: '/tmp/ws', network: true, readable: [], home: '/Users/someone', tmpDirs: ['/tmp'] })).not.toContain('(deny network*)')
})

function toolContext(over: { sandbox: boolean }): ToolContext {
  return {
    workspace: ws,
    sessionDir: join(ws, '.session'),
    signal: new AbortController().signal,
    config: { ...defaultConfig({}), sandbox: over.sandbox },
    files: createFileTracker(),
    checkpoints: {
      capture: async () => {},
      recordWrite: async () => {},
      diff: async () => [],
      undo: async () => ({ restored: [], deleted: [], skipped: [] }),
      lastTurnWithChanges: () => null,
    },
    ledger: { noteCommand: () => {} } as unknown as ToolContext['ledger'],
    turn: 1,
    step: 1,
  }
}

test('ISC-95: when the sandbox cannot be applied a command is not run, unless the session was started without it', async () => {
  const saved = process.env.HYPERAL_SANDBOX_EXEC
  try {
    for (const broken of [join(ws, 'no-such-sandbox-exec'), '/usr/bin/false']) {
      process.env.HYPERAL_SANDBOX_EXEC = broken
      const gone = join(ws, 'ran.txt')
      await expect(bashTool.plan({ command: `echo ran > "${gone}"` }, toolContext({ sandbox: true }))).rejects.toThrow(/was not run.*--no-sandbox/s)
      expect(existsSync(gone)).toBe(false)

      const unsandboxed = await bashTool.plan({ command: `echo ran > "${gone}"` }, toolContext({ sandbox: false }))
      const outcome = await unsandboxed.run()
      expect(outcome.ok).toBe(true)
      expect(readFileSync(gone, 'utf8')).toBe('ran\n')
      rmSync(gone)
    }
    expect((await sandboxStatus()).available).toBe(false)
  } finally {
    if (saved === undefined) delete process.env.HYPERAL_SANDBOX_EXEC
    else process.env.HYPERAL_SANDBOX_EXEC = saved
  }
}, SLOW)

sandboxed('ISC-95: with the sandbox available the bash tool runs a command inside it', async () => {
  const plan = await bashTool.plan({ command: `echo hi > made.txt; ls "${homedir()}/Library" > /dev/null 2>&1; echo "library exit $?"` }, toolContext({ sandbox: true }))
  const outcome = await plan.run()
  expect(outcome.content).toMatch(/library exit [1-9]/)
  expect(readFileSync(join(ws, 'made.txt'), 'utf8')).toBe('hi\n')
}, SLOW)

sandboxed('a command inside the sandbox cannot signal processes outside it', async () => {
  const result = await sandboxRun(`kill -0 ${process.pid}; echo "kill exit $?"`)
  expect(result.output).toMatch(/kill exit [1-9]/)
  expect(await plainRun(`kill -0 ${process.pid}; echo "kill exit $?"`)).toMatchObject({ output: 'kill exit 0\n' })
  expect((await sandboxRun('sleep 5 & kill $!; wait; echo "own exit $?"')).output).toMatch(/own exit/)
  expect((await sandboxRun('sleep 5 & kill -0 $!; echo "own exit $?"')).output).toMatch(/own exit 0/)
}, SLOW)
