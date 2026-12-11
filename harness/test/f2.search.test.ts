import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { defaultConfig } from '../src/config.ts'
import { LIMITS } from '../src/limits.ts'
import { ToolError } from '../src/types.ts'
import type { ToolContext, ToolDef, ToolOutcome } from '../src/types.ts'
import { globTool } from '../src/tools/glob.ts'
import { createGrepTool } from '../src/tools/grep.ts'
import { createFileTracker } from '../src/tools/tracker.ts'

let ws: string

beforeEach(() => {
  ws = realpathSync(mkdtempSync(join(tmpdir(), 'hyperal-search-')))
})

afterEach(() => {
  rmSync(ws, { recursive: true, force: true })
})

const hasGit = Bun.which('git') !== null
const hasRg = Bun.which('rg') !== null
const gitTest = hasGit ? test : test.skip

function context(contextTokens = 16384): ToolContext {
  const unused = () => {
    throw new Error('not expected in these tests')
  }
  return {
    workspace: ws,
    sessionDir: join(ws, '.session'),
    signal: new AbortController().signal,
    config: { ...defaultConfig({}), sandbox: false, contextTokens },
    files: createFileTracker(),
    checkpoints: { capture: unused, recordWrite: unused, diff: unused, undo: unused, lastTurnWithChanges: unused },
    ledger: {
      beginTurn: unused,
      noteUser: unused,
      noteRead: unused,
      noteFileChange: unused,
      noteCommand: unused,
      setTodos: unused,
      todos: unused,
      needsCheck: unused,
      report: unused,
      facts: unused,
      toJSON: unused,
    },
    turn: 1,
    step: 1,
  }
}

function initGit(): void {
  const init = Bun.spawnSync(['git', '-C', ws, 'init', '-q'], { stdout: 'ignore', stderr: 'ignore' })
  if (init.exitCode !== 0) throw new Error('git init failed')
}

// ageSeconds sets the modified time that far in the past, so "newest first" has something to order by.
function put(rel: string, content = 'x\n', ageSeconds = 0): void {
  const abs = join(ws, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
  const when = (Date.now() - ageSeconds * 1000) / 1000
  utimesSync(abs, when, when)
}

async function run(tool: ToolDef, args: Record<string, unknown>, ctx: ToolContext = context()): Promise<ToolOutcome> {
  return (await tool.plan(args, ctx)).run()
}

async function refused(work: Promise<unknown>): Promise<string> {
  try {
    await work
  } catch (err) {
    if (err instanceof ToolError) return err.message
    throw err
  }
  throw new Error('expected a ToolError')
}

const lines = (outcome: ToolOutcome) => outcome.content.split('\n')
const sorted = (outcome: ToolOutcome) => lines(outcome).sort()

// ---------- glob ----------

test('ISC-55: glob returns matching paths newest first', async () => {
  put('old.ts', 'x', 300)
  put('newest.ts', 'x', 10)
  put('mid.ts', 'x', 100)
  put('sub/older.ts', 'x', 200)
  put('readme.md', 'x', 1)
  const all = await run(globTool, { pattern: '**/*.ts' })
  expect(lines(all)).toEqual(['newest.ts', 'mid.ts', 'sub/older.ts', 'old.ts'])
  expect(all.display.summary).toBe('4 files')
  expect(lines(await run(globTool, { pattern: '*.ts', path: 'sub' }))).toEqual(['sub/older.ts'])
})

test('ISC-55: glob returns at most 100 paths and counts the rest, whichever are newest', async () => {
  for (let i = 0; i < 130; i++) put(`f${String(i).padStart(3, '0')}.ts`, 'x', 1000 - i)
  const out = lines(await run(globTool, { pattern: '**/*.ts' }))
  expect(out).toHaveLength(101)
  expect(out[0]).toBe('f129.ts')
  expect(out[99]).toBe('f030.ts')
  expect(out[100]).toBe('[30 more paths not shown. Narrow the pattern or set path.]')
  expect(out.slice(0, 100)).not.toContain('f029.ts')
})

test('ISC-55: exactly 100 paths carry no notice, and 101 say "1 more path"', async () => {
  for (let i = 0; i < 100; i++) put(`g${String(i).padStart(3, '0')}.ts`, 'x', 500 - i)
  const exact = await run(globTool, { pattern: '**/*.ts' })
  expect(lines(exact)).toHaveLength(100)
  expect(exact.content).not.toContain('not shown')
  put('g100.ts', 'x', 0)
  const over = lines(await run(globTool, { pattern: '**/*.ts' }))
  expect(over).toHaveLength(101)
  expect(over[0]).toBe('g100.ts')
  expect(over[100]).toBe('[1 more path not shown. Narrow the pattern or set path.]')
})

test('ISC-55: long paths are bounded by characters too, the count of the rest stays exact, and a larger window shows more', async () => {
  const long = (i: number) => `${'d'.repeat(80)}/file${String(i).padStart(3, '0')}.ts`
  for (let i = 0; i < 100; i++) put(long(i), 'x', 500 - i)
  const small = lines(await run(globTool, { pattern: '**/*.ts' }))
  const notice = small.at(-1) ?? ''
  const shown = small.length - 1
  expect(shown).toBeLessThan(100)
  expect(shown * 91).toBeLessThanOrEqual(LIMITS.globChars)
  expect(notice).toBe(`[${100 - shown} more paths not shown. Narrow the pattern or set path.]`)
  const large = lines(await run(globTool, { pattern: '**/*.ts' }, context(65536)))
  expect(large).toHaveLength(100)
})

test('ISC-55: a pattern without a slash matches at any depth, and an absolute pattern is taken relative to the folder', async () => {
  put('top.json', 'x', 5)
  put('a/b/deep.json', 'x', 4)
  put('a/b/deep.txt', 'x', 3)
  expect(sorted(await run(globTool, { pattern: '*.json' }))).toEqual(['a/b/deep.json', 'top.json'])
  expect(sorted(await run(globTool, { pattern: join(ws, 'a', '**', '*.json') }))).toEqual(['a/b/deep.json'])
  expect(await refused(run(globTool, { pattern: '  ' }))).toContain('pattern is empty')
  expect(await refused(run(globTool, { pattern: '*', path: 'nope' }))).toContain('nope')
})

gitTest('ISC-56: glob leaves out what Git ignores, and everything under .git', async () => {
  initGit()
  put('.gitignore', 'ignored/\n*.log\n', 9)
  put('src/a.ts', 'x', 8)
  put('src/debug.log', 'x', 7)
  put('ignored/b.ts', 'x', 6)
  put('sub/.gitignore', 'secret.ts\n', 5)
  put('sub/secret.ts', 'x', 4)
  put('sub/public.ts', 'x', 3)
  const everything = await run(globTool, { pattern: '**/*' })
  expect(sorted(everything)).toEqual(['.gitignore', 'src/a.ts', 'sub/.gitignore', 'sub/public.ts'])
  expect(everything.content).not.toContain('.git/')
  expect(everything.content).not.toContain('debug.log')
  const inGit = await run(globTool, { pattern: '.git/**' })
  expect(inGit.content).toContain('No files match .git/** in the workspace.')
  expect(inGit.content).not.toContain('.git/HEAD')
  expect(sorted(await run(globTool, { pattern: '*.ts' }))).toEqual(['src/a.ts', 'sub/public.ts'])
})

gitTest('ISC-56: files Git does not track yet are listed, and a miss says what is skipped', async () => {
  initGit()
  put('.gitignore', 'ignored/\n', 9)
  put('new.ts', 'x', 1)
  put('ignored/b.ts', 'x', 1)
  expect(lines(await run(globTool, { pattern: '*.ts' }))).toEqual(['new.ts'])
  const miss = await run(globTool, { pattern: '**/*.zzz' })
  expect(miss.ok).toBe(true)
  expect(miss.content).toContain('No files match **/*.zzz in the workspace.')
  expect(miss.content).toContain('files that Git ignores are skipped unless path points into their folder')
})

test('ISC-56: without a repository the usual dependency and build folders are skipped', async () => {
  for (const folder of ['node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target']) put(`${folder}/mod.js`, 'x', 5)
  put('src/keep.js', 'x', 4)
  put('.hidden/keep.js', 'x', 3)
  put('lib/node_modules/inner.js', 'x', 2)
  const found = await run(globTool, { pattern: '**/*.js' })
  expect(sorted(found)).toEqual(['.hidden/keep.js', 'src/keep.js'])
  const miss = await run(globTool, { pattern: '**/*.zzz' })
  expect(miss.content).toContain('folders such as node_modules, .venv, venv are skipped')
})

gitTest('ISC-57: glob with a path inside a Git-ignored folder still lists that folder\'s files', async () => {
  initGit()
  put('.gitignore', 'ignored/\n', 9)
  put('src/a.ts', 'x', 8)
  put('ignored/b.ts', 'x', 7)
  put('ignored/deep/c.ts', 'x', 6)
  put('ignored/deep/notes.md', 'x', 5)
  expect(sorted(await run(globTool, { pattern: '**/*.ts' }))).toEqual(['src/a.ts'])
  expect(sorted(await run(globTool, { pattern: '**/*.ts', path: 'ignored' }))).toEqual(['ignored/b.ts', 'ignored/deep/c.ts'])
  expect(lines(await run(globTool, { pattern: '*', path: 'ignored/deep' })).sort()).toEqual(['ignored/deep/c.ts', 'ignored/deep/notes.md'])
})

gitTest('ISC-57: a folder ignored by a pattern, not by name, is listed the same way, and .git still is not', async () => {
  initGit()
  put('.gitignore', 'out*\n', 9)
  put('output/r.txt', 'x', 8)
  put('output/.git/leak', 'x', 7)
  expect(lines(await run(globTool, { pattern: '**/*.txt', path: 'output' }))).toEqual(['output/r.txt'])
  expect((await run(globTool, { pattern: '**/*', path: 'output' })).content).not.toContain('leak')
  expect(await refused(run(globTool, { pattern: '*', path: 'output/r.txt' }))).toContain('is a file')
})

// ---------- grep ----------

const ENGINES: [string, string | null][] = [
  ['ripgrep', Bun.which('rg')],
  ['scan', null],
]

for (const [engine, rg] of ENGINES) {
  const t = engine === 'ripgrep' && !hasRg ? test.skip : test
  const grep = (args: Record<string, unknown>, ctx?: ToolContext) => run(createGrepTool({ rg }), args, ctx)

  t(`ISC-58: grep returns path:line: text matches (${engine})`, async () => {
    put('a.txt', 'first\n    indented needle here\nlast needle\n')
    put('sub/b.txt', 'nothing\nneedle\n')
    put('other.txt', 'no match at all\n')
    const out = await grep({ pattern: 'needle' })
    expect(lines(out)).toEqual(['a.txt:2: indented needle here', 'a.txt:3: last needle', 'sub/b.txt:2: needle'])
    expect(out.display.summary).toBe('3 matches')
    expect(lines(await grep({ pattern: 'needle', path: 'sub' }))).toEqual(['sub/b.txt:2: needle'])
    expect(lines(await grep({ pattern: 'needle', path: 'a.txt' }))).toEqual(['a.txt:2: indented needle here', 'a.txt:3: last needle'])
    expect(lines(await grep({ pattern: 'needle', glob: 'sub/*.txt' }))).toEqual(['sub/b.txt:2: needle'])
  })

  t(`ISC-58: grep returns at most 50 matches and counts the rest (${engine})`, async () => {
    put('a.txt', Array.from({ length: 80 }, (_, i) => `needle ${i + 1}`).join('\n') + '\n')
    put('b.txt', 'needle in b\n')
    const out = lines(await grep({ pattern: 'needle' }))
    expect(out).toHaveLength(51)
    expect(out[0]).toBe('a.txt:1: needle 1')
    expect(out[49]).toBe('a.txt:50: needle 50')
    expect(out[50]).toBe('[31 more matches not shown. Narrow the pattern, or set path or glob.]')
  })

  t(`ISC-58: exactly 50 matches carry no notice and 51 say "1 more match" (${engine})`, async () => {
    put('a.txt', Array.from({ length: 50 }, (_, i) => `needle ${i + 1}`).join('\n') + '\n')
    const exact = await grep({ pattern: 'needle' })
    expect(lines(exact)).toHaveLength(50)
    expect(exact.content).not.toContain('not shown')
    put('a.txt', Array.from({ length: 51 }, (_, i) => `needle ${i + 1}`).join('\n') + '\n')
    const over = lines(await grep({ pattern: 'needle' }))
    expect(over).toHaveLength(51)
    expect(over[50]).toBe('[1 more match not shown. Narrow the pattern, or set path or glob.]')
  })

  t(`ISC-58: a long matching line is cut at 300 characters and the whole result stays bounded (${engine})`, async () => {
    put('wide.txt', `needle${'x'.repeat(500)}\n`)
    const one = lines(await grep({ pattern: 'needle' }))
    expect(one).toEqual([`wide.txt:1: needle${'x'.repeat(LIMITS.grepLineChars - 6)}… [+206 chars]`])
    for (let i = 0; i < 40; i++) put(`w${i}.txt`, `needle${'y'.repeat(500)}\n`)
    const many = await grep({ pattern: 'needle' })
    expect(many.content.length).toBeLessThanOrEqual(LIMITS.grepChars)
    expect(lines(many).at(-1)).toMatch(/^\[\d+ more matches not shown\./)
  })

  t(`ISC-58: a miss says no matches and what was skipped (${engine})`, async () => {
    put('a.txt', 'hello\n')
    const out = await grep({ pattern: 'absent' })
    expect(out.ok).toBe(true)
    expect(out.content).toBe('No matches for absent in the workspace.')
    expect(out.display.summary).toBe('no matches')
  })

  t(`ISC-59: grep with an invalid pattern returns an error that says so (${engine})`, async () => {
    put('a.txt', 'f(x)\n')
    for (const bad of ['(unclosed', '[a-', '*start', 'a{2,1}']) {
      const message = await refused(grep({ pattern: bad }))
      expect(message).toContain("pattern isn't a valid regular expression")
      expect(message).toContain('Fix it')
    }
    expect(lines(await grep({ pattern: 'f\\(x\\)' }))).toEqual(['a.txt:1: f(x)'])
    expect(await refused(grep({ pattern: '' }))).toContain('pattern is empty')
  })
}

gitTest('ISC-58: both engines give the same answer on a repository with ignored, hidden and nested files', async () => {
  if (!hasRg) return
  initGit()
  put('.gitignore', 'ignored/\n*.log\n', 9)
  put('src/a.ts', 'const needle = 1\nconst NEEDLE = 2\n', 8)
  put('src/deep/b.ts', 'needle\n', 7)
  put('ignored/c.ts', 'needle\n', 6)
  put('x.log', 'needle\n', 5)
  put('.hidden/d.ts', 'needle\n', 4)
  put('notes.md', 'a needle in markdown\r\nsecond\r\n', 3)
  for (const args of [{ pattern: 'needle' }, { pattern: '(?i)needle' }, { pattern: 'needle', glob: '*.ts' }, { pattern: 'needle', path: 'src' }, { pattern: 'needle', path: 'ignored' }]) {
    const fast = await run(createGrepTool({ rg: Bun.which('rg') }), args)
    const slow = await run(createGrepTool({ rg: null }), args)
    expect(slow.content).toBe(fast.content)
  }
  expect(lines(await run(createGrepTool({ rg: null }), { pattern: 'needle' }))).toEqual([
    '.hidden/d.ts:1: needle',
    'notes.md:1: a needle in markdown',
    'src/a.ts:1: const needle = 1',
    'src/deep/b.ts:1: needle',
  ])
})

test('ISC-60: grep works without ripgrep: it scans the files, skipping binary and very large ones', async () => {
  const grep = createGrepTool({ rg: null })
  put('a.txt', 'one\nneedle\n')
  put('data.bin', Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01]).toString('latin1'))
  put('huge.txt', `needle\n${'z'.repeat(1024 * 1024 + 10)}\n`)
  put('sub/deep.txt', 'needle again\n')
  expect(lines(await run(grep, { pattern: 'needle' }))).toEqual(['a.txt:2: needle', 'sub/deep.txt:1: needle again'])
  expect(await refused(run(grep, { pattern: 'needle', path: 'huge.txt' }))).toContain('over 1 MB')
  expect(await refused(run(grep, { pattern: 'needle', path: 'data.bin' }))).toContain('binary file')
  expect(lines(await run(grep, { pattern: '(?i)NEEDLE AGAIN' }))).toEqual(['sub/deep.txt:1: needle again'])
})

gitTest('ISC-60: the scan skips what Git ignores, unless path points at it', async () => {
  const grep = createGrepTool({ rg: null })
  initGit()
  put('.gitignore', 'ignored/\n', 9)
  put('a.txt', 'needle\n')
  put('ignored/b.txt', 'needle\n')
  expect(lines(await run(grep, { pattern: 'needle' }))).toEqual(['a.txt:1: needle'])
  expect(lines(await run(grep, { pattern: 'needle', path: 'ignored' }))).toEqual(['ignored/b.txt:1: needle'])
})

test('ISC-60: a ripgrep that cannot start falls back to the scan', async () => {
  put('a.txt', 'needle\n')
  const out = await run(createGrepTool({ rg: join(ws, 'no-such-ripgrep') }), { pattern: 'needle' })
  expect(lines(out)).toEqual(['a.txt:1: needle'])
})

test('ISC-60: the shipped grep tool finds matches when no ripgrep is on PATH', async () => {
  const bin = join(ws, 'bin')
  mkdirSync(bin)
  symlinkSync(process.execPath, join(bin, 'bun'))
  const git = Bun.which('git')
  if (git) symlinkSync(git, join(bin, 'git'))
  put('work/a.txt', 'one\nneedle\n')
  const script = `
    import { grepTool } from ${JSON.stringify(join(import.meta.dir, '../src/tools/grep.ts'))}
    const ctx = { workspace: process.env.WORK, signal: new AbortController().signal, config: { contextTokens: 16384 } }
    const out = await (await grepTool.plan({ pattern: 'needle' }, ctx)).run()
    console.log(JSON.stringify({ rg: Bun.which('rg'), content: out.content }))
  `
  const child = Bun.spawnSync([join(bin, 'bun'), '-e', script], { env: { PATH: bin, WORK: join(ws, 'work'), HOME: ws }, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 })
  expect(child.stderr.toString()).toBe('')
  expect(JSON.parse(child.stdout.toString())).toEqual({ rg: null, content: 'a.txt:2: needle' })
})

test('the glob and grep schemas stay small and take the documented fields', () => {
  const grep = createGrepTool({ rg: null })
  expect(Object.keys(globTool.schema.parameters.properties)).toEqual(['pattern', 'path'])
  expect(Object.keys(grep.schema.parameters.properties)).toEqual(['pattern', 'path', 'glob'])
  expect(globTool.schema.parameters.required).toEqual(['pattern'])
  expect(grep.schema.parameters.required).toEqual(['pattern'])
  for (const tool of [globTool, grep]) {
    expect(tool.readOnly).toBe(true)
    expect(tool.schema.description.length).toBeLessThanOrEqual(220)
  }
})
