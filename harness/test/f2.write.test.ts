import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig } from '../src/config.ts'
import { LIMITS } from '../src/limits.ts'
import { ToolError } from '../src/types.ts'
import type { ToolContext, ToolOutcome } from '../src/types.ts'
import { readTool } from '../src/tools/read.ts'
import { createFileTracker } from '../src/tools/tracker.ts'
import { writeTool } from '../src/tools/write.ts'

let ws: string
let log: string[]

beforeEach(() => {
  ws = realpathSync(mkdtempSync(join(tmpdir(), 'hyperal-write-')))
  log = []
})

afterEach(() => {
  rmSync(ws, { recursive: true, force: true })
})

function context(): ToolContext {
  const unused = () => {
    throw new Error('not expected in these tests')
  }
  const onDisk = (abs: string) => (existsSync(abs) ? JSON.stringify(readFileSync(abs, 'utf8')) : 'nothing')
  return {
    workspace: ws,
    sessionDir: join(ws, '.session'),
    signal: new AbortController().signal,
    config: { ...defaultConfig({}), sandbox: false },
    files: createFileTracker(),
    checkpoints: {
      capture: async (abs, turn) => void log.push(`capture ${abs.slice(ws.length + 1)} turn=${turn} disk=${onDisk(abs)}`),
      recordWrite: async (abs, turn, content) => void log.push(`recordWrite ${abs.slice(ws.length + 1)} turn=${turn} content=${JSON.stringify(content)} disk=${onDisk(abs)}`),
      diff: unused,
      undo: unused,
      lastTurnWithChanges: unused,
    },
    ledger: {
      beginTurn: unused,
      noteUser: unused,
      noteRead: () => {},
      noteFileChange: (rel, before, after, step) => void log.push(`ledger ${rel} step=${step} before=${JSON.stringify(before)} after=${JSON.stringify(after)}`),
      noteCommand: unused,
      setTodos: unused,
      todos: unused,
      needsCheck: unused,
      report: unused,
      facts: unused,
      toJSON: unused,
    },
    turn: 2,
    step: 5,
  }
}

async function write(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolOutcome> {
  return (await writeTool.plan(args, ctx)).run()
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

const text = (name: string) => readFileSync(join(ws, name), 'utf8')

test('ISC-54: write creates missing parent folders and reports the lines written', async () => {
  const result = await write(context(), { file_path: 'a/b/c/new.txt', content: 'one\ntwo\nthree\n' })
  expect(result.ok).toBe(true)
  expect(result.content).toBe('Created a/b/c/new.txt (3 lines).')
  expect(text('a/b/c/new.txt')).toBe('one\ntwo\nthree\n')
})

test('ISC-54: the line count ignores a final newline and says "1 line" for one line', async () => {
  const ctx = context()
  expect((await write(ctx, { file_path: 'x/one.txt', content: 'only' })).content).toBe('Created x/one.txt (1 line).')
  expect((await write(ctx, { file_path: 'x/two.txt', content: 'a\nb' })).content).toBe('Created x/two.txt (2 lines).')
  expect((await write(ctx, { file_path: 'x/empty.txt', content: '' })).content).toBe('Created x/empty.txt (0 lines).')
  expect(text('x/empty.txt')).toBe('')
})

test('ISC-54: planning creates nothing, and the plan asks for an edit permission with the diff', async () => {
  const ctx = context()
  const plan = await writeTool.plan({ file_path: 'deep/er/file.txt', content: 'hi\n' }, ctx)
  expect(existsSync(join(ws, 'deep'))).toBe(false)
  expect(log).toEqual([])
  expect(plan.permission).toMatchObject({ kind: 'edit', tool: 'write', target: 'deep/er/file.txt', risk: 'normal', grantKey: 'edit' })
  expect(plan.permission?.preview).toContain('+++ b/deep/er/file.txt')
  expect(plan.permission?.preview).toContain('+hi\n')
})

test('ISC-54: the checkpoint is taken before the folders and file exist, and the ledger hears about it after', async () => {
  const ctx = context()
  await write(ctx, { file_path: 'sub/new.txt', content: 'x\n' })
  expect(log).toEqual([
    'capture sub/new.txt turn=2 disk=nothing',
    'recordWrite sub/new.txt turn=2 content="x\\n" disk="x\\n"',
    'ledger sub/new.txt step=5 before=null after="x\\n"',
  ])
})

test('ISC-54: an existing file has to be read first, and is then replaced', async () => {
  writeFileSync(join(ws, 'old.txt'), 'old\n')
  const ctx = context()
  expect(await refused(writeTool.plan({ file_path: 'old.txt', content: 'new\n' }, ctx))).toBe("old.txt hasn't been read in this session. Call read on it first, then try again.")
  expect(text('old.txt')).toBe('old\n')
  await (await readTool.plan({ file_path: 'old.txt' }, ctx)).run()
  const result = await write(ctx, { file_path: 'old.txt', content: 'new\nlines\n' })
  expect(result.content).toBe('Wrote old.txt (2 lines).')
  expect(text('old.txt')).toBe('new\nlines\n')
  expect(log.at(-1)).toBe('ledger old.txt step=5 before="old\\n" after="new\\nlines\\n"')
})

test('ISC-54: a file that changed since it was read, or a path under a plain file, is refused', async () => {
  writeFileSync(join(ws, 'old.txt'), 'old\n')
  writeFileSync(join(ws, 'plain.txt'), 'x')
  const ctx = context()
  await (await readTool.plan({ file_path: 'old.txt' }, ctx)).run()
  writeFileSync(join(ws, 'old.txt'), 'someone else was here\n')
  expect(await refused(writeTool.plan({ file_path: 'old.txt', content: 'new\n' }, ctx))).toContain('changed on disk since it was last read')
  expect(await refused(writeTool.plan({ file_path: 'plain.txt/inside.txt', content: 'x' }, ctx))).toContain('is a file, so nothing can be created inside it')
  expect(existsSync(join(ws, 'plain.txt', 'inside.txt'))).toBe(false)
})

test('ISC-54: writing the content a file already holds changes nothing and asks nothing', async () => {
  writeFileSync(join(ws, 'same.txt'), 'same\n')
  const ctx = context()
  await (await readTool.plan({ file_path: 'same.txt' }, ctx)).run()
  const plan = await writeTool.plan({ file_path: 'same.txt', content: 'same\n' }, ctx)
  expect(plan.permission).toBeNull()
  expect((await plan.run()).content).toBe('same.txt already holds exactly this content, so nothing changed.')
  expect(log).toEqual([])
})

test('ISC-158: write refuses content over 2 MB, and a file already over 2 MB', async () => {
  const ctx = context()
  const huge = 'x'.repeat(LIMITS.editMaxBytes + 1)
  expect(await refused(writeTool.plan({ file_path: 'huge.txt', content: huge }, ctx))).toContain('write takes up to 2.0 MB')
  expect(existsSync(join(ws, 'huge.txt'))).toBe(false)
  mkdirSync(join(ws, 'd'))
  writeFileSync(join(ws, 'd', 'big.txt'), huge)
  await (await readTool.plan({ file_path: 'd/big.txt', limit: 1 }, ctx)).run()
  expect(await refused(writeTool.plan({ file_path: 'd/big.txt', content: 'small\n' }, ctx))).toContain('the file tools change files up to 2.0 MB')
  expect(text('d/big.txt')).toBe(huge)
})

test('the write schema takes file_path and content', () => {
  expect(writeTool.readOnly).toBe(false)
  expect(Object.keys(writeTool.schema.parameters.properties)).toEqual(['file_path', 'content'])
  expect(writeTool.schema.parameters.required).toEqual(['file_path', 'content'])
  expect(writeTool.schema.description.length).toBeLessThanOrEqual(220)
})
