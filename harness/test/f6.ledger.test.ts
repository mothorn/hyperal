import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { changedSince, snapshotDirty } from '../src/session/gitstate.ts'
import { checkTrust, createLedger, isTestFile } from '../src/session/ledger.ts'
import type { CommandRecord, Ledger, TurnReport } from '../src/types.ts'

const made: string[] = []

function tmp(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hyperal-${name}-`))
  made.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(['git', '-c', 'user.name=Test', '-c', 'user.email=test', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.stderr.toString()}`)
  return run.stdout.toString()
}

function repoWith(files: Record<string, string>): string {
  const repo = tmp('repo')
  git(repo, 'init', '-q')
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo, path, '..'), { recursive: true })
    writeFileSync(join(repo, path), text)
  }
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'start')
  return repo
}

const ran = (command: string, exitCode: number | null = 0, more: Partial<CommandRecord> = {}): CommandRecord => ({
  command,
  exitCode,
  timedOut: false,
  lastLine: '',
  step: 1,
  readOnly: false,
  ...more,
})

const close = (ledger: Ledger, otherChanged: string[] = []): TurnReport =>
  ledger.report({ outcome: 'done', steps: 3, durationMs: 1200, contextPct: 41, otherChanged, message: null })

const NO_CHECK = { status: 'none', command: null, exitCode: null, lastLine: '' } as const

test('ISC-137: the report lists each changed file with its added and removed line counts', () => {
  const ledger = createLedger()
  ledger.beginTurn()
  ledger.noteFileChange('src/a.ts', 'one\ntwo\nthree\n', 'one\nTWO\nthree\n', 1)
  ledger.noteFileChange('src/a.ts', 'one\nTWO\nthree\n', 'one\nTWO\nthree\nfour\n', 2)
  ledger.noteFileChange('src/new.ts', null, 'a\nb\n', 2)
  ledger.noteFileChange('old.txt', 'x\ny\nz\n', null, 3)
  ledger.noteFileChange('scratch.txt', null, 'temporary\n', 3)
  ledger.noteFileChange('scratch.txt', 'temporary\n', null, 4)
  ledger.noteFileChange('back.ts', 'keep\n', 'changed\n', 4)
  ledger.noteFileChange('back.ts', 'changed\n', 'keep\n', 5)
  ledger.noteFileChange('same.ts', 'same\n', 'same\n', 5)

  const report = close(ledger)
  expect(report.files).toEqual([
    { path: 'src/a.ts', created: false, deleted: false, added: 2, removed: 1 },
    { path: 'src/new.ts', created: true, deleted: false, added: 2, removed: 0 },
    { path: 'old.txt', created: false, deleted: true, added: 0, removed: 3 },
  ])
  expect(report).toMatchObject({ outcome: 'done', steps: 3, durationMs: 1200, contextPct: 41, otherChanged: [], todosOpen: 0, message: null })
  expect(ledger.report({ outcome: 'error', steps: 1, durationMs: 9, contextPct: 2, otherChanged: [], message: 'The model stopped answering.' })).toMatchObject({
    outcome: 'error',
    message: 'The model stopped answering.',
  })

  ledger.beginTurn()
  expect(close(ledger).files).toEqual([])
  ledger.noteFileChange('src/a.ts', 'one\nTWO\nthree\nfour\n', 'one\nTWO\nthree\n', 1)
  expect(close(ledger).files).toEqual([{ path: 'src/a.ts', created: false, deleted: false, added: 0, removed: 1 }])
})

test("ISC-138: the report carries the last check's command, exit code and last output line", () => {
  const ledger = createLedger()
  ledger.beginTurn()
  ledger.noteFileChange('a.ts', 'a\n', 'b\n', 1)
  ledger.noteCommand(ran('bun test', 1, { lastLine: ' 1 fail' }))
  expect(close(ledger).check).toEqual({ status: 'failed', command: 'bun test', exitCode: 1, lastLine: ' 1 fail' })

  ledger.noteCommand(ran('git status --short', 0, { readOnly: true, lastLine: ' M a.ts' }))
  expect(close(ledger).check).toEqual({ status: 'failed', command: 'bun test', exitCode: 1, lastLine: ' 1 fail' })

  ledger.noteCommand(ran('bun test test/a.test.ts', 0, { lastLine: ' 12 pass' }))
  expect(close(ledger).check).toEqual({ status: 'passed', command: 'bun test test/a.test.ts', exitCode: 0, lastLine: ' 12 pass' })

  ledger.noteCommand(ran('bun test', 0, { timedOut: true, lastLine: 'still running' }))
  expect(close(ledger).check).toEqual({ status: 'failed', command: 'bun test', exitCode: 0, lastLine: 'still running' })
  ledger.noteCommand(ran('bun test', null))
  expect(close(ledger).check.status).toBe('failed')
})

test('ISC-140: a check whose exit status proves nothing is never reported as passed', () => {
  const untrusted = [
    'bun test | tail -5',
    'bun test 2>&1 | tail -n 20',
    'bun test |& tee out.log',
    'cd app && bun test | grep -c pass',
    'bun test || true',
    'bun test || :',
    'bun test || echo "tests failed"',
    'bun test; true',
    'bun test; exit 0',
    'bun test; echo "exit code: $?"',
    'bun test\necho done',
    'bun test &',
    'bun test & wait',
    '(bun test; true)',
    'true',
    ':',
    'echo ok',
    'exit 0',
    '(true)',
    '{ true; }',
    'echo one; echo two',
    '',
  ]
  for (const command of untrusted) {
    expect([command, checkTrust(command).trusted]).toEqual([command, false])
    const ledger = createLedger()
    ledger.beginTurn()
    ledger.noteFileChange('a.ts', 'a\n', 'b\n', 1)
    ledger.noteCommand(ran(command, 0, { lastLine: 'ok' }))
    expect([command, close(ledger).check]).toEqual([command, { status: 'untrusted', command, exitCode: 0, lastLine: 'ok' }])
  }
  for (const command of ['true', ':', 'echo ok', 'exit 0', 'echo one; echo two', '{ true; }']) expect([command, checkTrust(command).noop]).toEqual([command, true])
  for (const command of ['bun test || true', 'bun test | tail -5', 'bun test; true', 'bun test']) expect([command, checkTrust(command).noop]).toEqual([command, false])

  const trusted = [
    'bun test',
    'cd app && bun test',
    'cd app; bun test',
    'bun test 2>&1',
    'bun test &> out.log',
    'bun test >out.log 2>&1',
    'bun test -t "reads | writes"',
    "bun test -t 'a || true'",
    'bun test && echo passed',
    'echo start && bun test',
    'ls | wc -l; bun test',
    'bun test || exit 1',
    'test -f bun.lock || bun install; bun test',
    'bun test $(ls test | head -1)',
    'set -o pipefail; bun test | tail -5',
    'exit 1',
    'exit',
    'echoserver --check',
  ]
  for (const command of trusted) {
    expect([command, checkTrust(command)]).toEqual([command, { trusted: true, noop: false }])
    const ledger = createLedger()
    ledger.beginTurn()
    ledger.noteCommand(ran(command, 0))
    expect([command, close(ledger).check.status]).toEqual([command, 'passed'])
  }

  const ledger = createLedger()
  ledger.beginTurn()
  ledger.noteCommand(ran('bun test | tail -5', 1))
  expect(close(ledger).check.status).toBe('failed')
})

test('ISC-141: the report names every changed or deleted test file', () => {
  const tests = [
    'src/parser.test.ts',
    'src/parser.spec.tsx',
    'a.test.js',
    'pkg/test_parser.py',
    'pkg/parser_test.py',
    'pkg/parser_test.go',
    'test/helpers/setup.ts',
    'tests/fixtures/input.json',
    'src/__tests__/parser.ts',
    'Tests/ParserTests.cs',
    '/abs/repo/test/a.ts',
  ]
  for (const path of tests) expect([path, isTestFile(path)]).toEqual([path, true])
  const others = ['src/parser.ts', 'src/testing.ts', 'src/latest/a.ts', 'contest/a.py', 'attest.go', 'src/test.ts', 'protest_test.txt', 'testdata.py', 'README.md']
  for (const path of others) expect([path, isTestFile(path)]).toEqual([path, false])

  const ledger = createLedger()
  ledger.beginTurn()
  ledger.noteFileChange('src/parser.ts', 'a\n', 'b\n', 1)
  ledger.noteFileChange('src/parser.test.ts', "test('parses', () => {})\n", "test('parses', () => { expect(1).toBe(1) })\n", 1)
  ledger.noteFileChange('test/old.test.ts', "test('old', () => {})\n", null, 2)
  ledger.noteFileChange('tests/new_case.py', null, 'def test_new():\n    assert True\n', 2)
  ledger.noteFileChange('test/scratch.test.ts', null, 'x\n', 2)
  ledger.noteFileChange('test/scratch.test.ts', 'x\n', null, 3)
  const report = close(ledger, ['src/generated.ts', 'pkg/parser_test.go', 'src/parser.test.ts'])
  expect(report.testFiles).toEqual([
    { path: 'src/parser.test.ts', deleted: false, skipAdded: false },
    { path: 'test/old.test.ts', deleted: true, skipAdded: false },
    { path: 'tests/new_case.py', deleted: false, skipAdded: false },
    { path: 'pkg/parser_test.go', deleted: false, skipAdded: false },
  ])
  ledger.beginTurn()
  expect(close(ledger).testFiles).toEqual([])
})

test('ISC-164: the report flags a skip marker added to a test file', () => {
  const flagged = (path: string, before: string | null, after: string): boolean | undefined => {
    const ledger = createLedger()
    ledger.beginTurn()
    ledger.noteFileChange(path, before, after, 1)
    return close(ledger).testFiles.find((file) => file.path === path)?.skipAdded
  }
  const base = "test('adds', () => {\n  expect(add(1, 2)).toBe(3)\n})\n"
  const markers = [
    "test.skip('adds', () => {",
    "it.skip('adds', () => {",
    "describe.skip('math', () => {",
    "test.only('other', () => {",
    "xit('adds', () => {",
    "xdescribe('math', () => {",
    "it.todo('adds')",
    "test.todo('adds')",
    '@pytest.mark.skip(reason="later")',
    '@pytest.mark.skipif(True, reason="later")',
    '@unittest.skip("later")',
    '\tt.Skip("later")',
    '\tt.Skipf("later %d", 1)',
    '#[ignore]',
    '#[ignore = "slow"]',
  ]
  for (const marker of markers) expect([marker, flagged('test/math.test.ts', base, `${marker}\n${base}`)]).toEqual([marker, true])
  expect(flagged('test/new.test.ts', null, "test.skip('new', () => {})\n")).toBe(true)

  const harmless = ['process.exit(1)', 'const skipped = 0', 'await wait.only', "test('skip( in a name is fine', () => {", 'list.todo = []', 'ignore()']
  for (const line of harmless) expect([line, flagged('test/math.test.ts', base, `${line}\n${base}`)]).toEqual([line, false])
  const already = `test.skip('old', () => {})\n${base}`
  expect(flagged('test/math.test.ts', already, `${already}test('more', () => {})\n`)).toBe(false)
  expect(flagged('test/math.test.ts', already, base)).toBe(false)
})

test('ISC-142: with no command after the last change the report says no check ran', () => {
  const ledger = createLedger()
  ledger.beginTurn()
  expect(close(ledger).check).toEqual(NO_CHECK)
  expect(ledger.needsCheck()).toBe(false)

  ledger.noteCommand(ran('bun test', 0, { lastLine: ' 3 pass' }))
  ledger.noteFileChange('a.ts', 'a\n', 'b\n', 1)
  expect(close(ledger).check).toEqual(NO_CHECK)
  expect(ledger.needsCheck()).toBe(true)

  ledger.noteCommand(ran('git diff', 0, { readOnly: true }))
  ledger.noteCommand(ran('cat a.ts', 0, { readOnly: true }))
  expect(close(ledger).check).toEqual(NO_CHECK)
  expect(ledger.needsCheck()).toBe(true)

  ledger.noteCommand(ran('bun test', 0, { lastLine: ' 3 pass' }))
  expect(close(ledger).check.status).toBe('passed')
  expect(ledger.needsCheck()).toBe(false)

  ledger.noteFileChange('a.ts', 'b\n', 'c\n', 2)
  expect(close(ledger).check).toEqual(NO_CHECK)
  expect(ledger.needsCheck()).toBe(true)

  ledger.beginTurn()
  expect(close(ledger).check).toEqual(NO_CHECK)
  expect(ledger.needsCheck()).toBe(false)
  ledger.noteFileChange('tmp.txt', null, 'x\n', 1)
  ledger.noteFileChange('tmp.txt', 'x\n', null, 1)
  expect(ledger.needsCheck()).toBe(false)
  ledger.noteCommand(ran('bun test', 2))
  expect(close(ledger).check.status).toBe('failed')
})

test('ISC-143: files changed by a command but not by the file tools are listed apart', () => {
  const ledger = createLedger()
  ledger.beginTurn()
  ledger.noteFileChange('src/a.ts', 'a\n', 'b\n', 1)
  ledger.noteFileChange('src/scratch.ts', null, 'x\n', 1)
  ledger.noteFileChange('src/scratch.ts', 'x\n', null, 2)
  const report = close(ledger, ['bun.lock', 'src/a.ts', 'src/generated.ts', 'src/scratch.ts'])
  expect(report.otherChanged).toEqual(['bun.lock', 'src/generated.ts'])
  expect(report.files.map((file) => file.path)).toEqual(['src/a.ts'])
  ledger.beginTurn()
  expect(close(ledger, ['src/a.ts']).otherChanged).toEqual(['src/a.ts'])
})

test('ISC-143: changedSince names the files that changed during a turn, by content', async () => {
  const repo = repoWith({
    'tracked.txt': 'tracked\n',
    'dirty.txt': 'committed\n',
    'left-dirty.txt': 'committed\n',
    'gone.txt': 'soon deleted\n',
    'sub/deep.txt': 'deep\n',
    '.gitignore': 'ignored/\n*.log\n',
  })
  writeFileSync(join(repo, 'dirty.txt'), 'my own edit\n')
  writeFileSync(join(repo, 'left-dirty.txt'), 'my own edit\n')
  writeFileSync(join(repo, 'untracked.txt'), 'mine, not added\n')
  writeFileSync(join(repo, 'left-untracked.txt'), 'mine, not added\n')
  writeFileSync(join(repo, 'huge.bin'), Buffer.alloc(2 * 1024 * 1024 + 1, 1))

  const before = await snapshotDirty(repo)
  expect([...before.keys()].sort()).toEqual(['dirty.txt', 'left-dirty.txt', 'left-untracked.txt', 'untracked.txt'])
  expect(before.get('dirty.txt')).toBe(createHash('sha256').update('my own edit\n').digest('hex'))
  expect(await changedSince(repo, before)).toEqual([])

  writeFileSync(join(repo, 'tracked.txt'), 'changed by a command\n')
  writeFileSync(join(repo, 'dirty.txt'), 'changed again\n')
  writeFileSync(join(repo, 'sub/deep.txt'), 'DEEP\n')
  writeFileSync(join(repo, 'new.txt'), 'new\n')
  rmSync(join(repo, 'gone.txt'))
  rmSync(join(repo, 'untracked.txt'))
  mkdirSync(join(repo, 'ignored'))
  writeFileSync(join(repo, 'ignored/out.bin'), 'build output\n')
  writeFileSync(join(repo, 'build.log'), 'log\n')
  writeFileSync(join(repo, 'huge.bin'), Buffer.alloc(2 * 1024 * 1024 + 1, 2))
  expect(await changedSince(repo, before)).toEqual(['dirty.txt', 'gone.txt', 'new.txt', 'sub/deep.txt', 'tracked.txt', 'untracked.txt'])

  expect([...(await snapshotDirty(join(repo, 'sub'))).keys()]).toEqual(['deep.txt'])
})

test('ISC-143: staging or committing is not a change, and looking never writes the index', async () => {
  const repo = repoWith({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
  writeFileSync(join(repo, 'a.txt'), 'edited\n')
  writeFileSync(join(repo, 'c.txt'), 'new\n')
  const indexHash = (): string => createHash('sha256').update(readFileSync(join(repo, '.git/index'))).digest('hex')
  const index = indexHash()
  const before = await snapshotDirty(repo)
  expect(await changedSince(repo, before)).toEqual([])
  expect(indexHash()).toBe(index)

  git(repo, 'add', 'a.txt', 'c.txt')
  expect(await changedSince(repo, before)).toEqual([])
  git(repo, 'commit', '-q', '-m', 'the user commits')
  expect(await changedSince(repo, before)).toEqual([])
  writeFileSync(join(repo, 'a.txt'), 'edited once more\n')
  expect(await changedSince(repo, before)).toEqual(['a.txt'])
})

test('ISC-143: outside a Git repository nothing is compared', async () => {
  const folder = tmp('plain')
  writeFileSync(join(folder, 'a.txt'), 'a\n')
  const before = await snapshotDirty(folder)
  expect(before.size).toBe(0)
  writeFileSync(join(folder, 'a.txt'), 'b\n')
  expect(await changedSince(folder, before)).toEqual([])
  expect(await changedSince(join(folder, 'missing'), new Map())).toEqual([])
})

test("ISC-108: facts lists the files changed and the last check with its exit code", () => {
  const ledger = createLedger()
  ledger.beginTurn()
  expect(ledger.facts()).toBe('No files changed in this session yet.\nNo check has run in this turn.')

  ledger.noteUser('Make the parser test pass.')
  ledger.noteRead('src/parser.ts')
  ledger.noteFileChange('src/parser.ts', 'a\nb\n', 'a\nB\nc\n', 1)
  ledger.noteFileChange('test/parser.test.ts', null, 'x\n', 2)
  ledger.noteFileChange('notes.txt', 'n\n', null, 2)
  ledger.noteCommand(ran('bun test test/parser.test.ts', 1, { lastLine: ' 1 fail' }))
  ledger.setTodos([
    { text: 'make the parser test pass', done: false },
    { text: 'read the parser', done: true },
  ])
  expect(ledger.facts()).toBe(
    [
      'Files changed in this session:',
      '- src/parser.ts (+2 -1)',
      '- test/parser.test.ts (new, +1 -0)',
      '- notes.txt (deleted, +0 -1)',
      'Last check: `bun test test/parser.test.ts` exited with code 1. Its last line:  1 fail',
      'Open todos:',
      '- make the parser test pass',
    ].join('\n'),
  )

  ledger.noteFileChange('src/parser.ts', 'a\nB\nc\n', 'a\nB\nc\nd\n', 3)
  expect(ledger.facts()).toContain('- src/parser.ts (+3 -1)')
  expect(ledger.facts()).toContain('Last check: `bun test test/parser.test.ts` exited with code 1.')
  expect(ledger.facts()).toContain('Files changed after that check, so run it again.')

  ledger.noteCommand(ran('bun test | tail -3', 0))
  expect(ledger.facts()).toContain('Last check: `bun test | tail -3` exited with code 0.\nThat exit code proves nothing.')
  ledger.noteCommand(ran('bun test', 0, { timedOut: true }))
  expect(ledger.facts()).toContain('Last check: `bun test` ran out of time.')
  ledger.noteCommand(ran('bun test', 0, { lastLine: ' 4 pass' }))
  expect(ledger.facts()).toContain('Last check: `bun test` exited with code 0. Its last line:  4 pass')
  expect(ledger.facts()).not.toContain('run it again')
  expect(ledger.facts()).not.toContain('proves nothing')
})

test('ISC-108: the changed files and the todos carry across turns and through a saved ledger', () => {
  const ledger = createLedger()
  ledger.beginTurn()
  ledger.noteFileChange('src/parser.ts', 'a\nb\n', 'a\nB\nc\n', 1)
  ledger.noteFileChange('made-then-removed.txt', null, 'x\n', 1)
  ledger.noteCommand(ran('bun test', 0))
  ledger.setTodos([{ text: 'cover the lexer', done: false }])
  ledger.beginTurn()
  ledger.noteFileChange('src/parser.ts', 'a\nB\nc\n', 'a\nB\nc\nd\n', 1)
  ledger.noteFileChange('made-then-removed.txt', 'x\n', null, 1)
  ledger.noteFileChange('src/lexer.ts', null, 'l\n', 2)

  const saved: unknown = JSON.parse(JSON.stringify(ledger.toJSON()))
  expect(saved).toEqual({
    todos: [{ text: 'cover the lexer', done: false }],
    files: [
      { path: 'src/parser.ts', created: false, deleted: false, added: 3, removed: 1 },
      { path: 'src/lexer.ts', created: true, deleted: false, added: 1, removed: 0 },
    ],
  })
  for (const restored of [createLedger(saved), ledger]) {
    restored.beginTurn()
    expect(restored.todos()).toEqual([{ text: 'cover the lexer', done: false }])
    expect(restored.facts()).toBe(
      ['Files changed in this session:', '- src/parser.ts (+3 -1)', '- src/lexer.ts (new, +1 -0)', 'No check has run in this turn.', 'Open todos:', '- cover the lexer'].join('\n'),
    )
    expect(close(restored)).toMatchObject({ files: [], check: NO_CHECK, todosOpen: 1 })
  }

  for (const broken of [null, 7, 'text', [], { todos: 'x', files: 3 }, { todos: [{ text: 1 }, null], files: [{ path: 'a' }, 'b'] }]) {
    const empty = createLedger(broken)
    expect(empty.todos()).toEqual([])
    expect(empty.facts()).toBe('No files changed in this session yet.\nNo check has run in this turn.')
  }
})

test('ISC-108: facts stays short however much changed', () => {
  const ledger = createLedger()
  ledger.beginTurn()
  for (let i = 0; i < 45; i++) ledger.noteFileChange(`src/file-${i}.ts`, null, 'x\n', 1)
  ledger.noteCommand(ran(`bun test ${'very-long-argument '.repeat(40)}`, 1, { lastLine: 'e'.repeat(900) }))
  const facts = ledger.facts()
  expect(facts.split('\n')).toHaveLength(33)
  expect(facts).toContain('- src/file-29.ts (new, +1 -0)\n- and 15 more\nLast check:')
  expect(facts.length).toBeLessThan(1600)
  ledger.setTodos([{ text: 'a todo', done: false }])
  expect(ledger.todos()).toEqual([{ text: 'a todo', done: false }])
  ledger.todos()[0]!.done = true
  expect(close(ledger).todosOpen).toBe(1)
})
