import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig } from '../src/config.ts'
import { LIMITS } from '../src/limits.ts'
import { ToolError } from '../src/types.ts'
import type { TodoItem, ToolContext, ToolOutcome } from '../src/types.ts'
import { editTool } from '../src/tools/edit.ts'
import { readTool } from '../src/tools/read.ts'
import { createFileTracker } from '../src/tools/tracker.ts'

let ws: string
let log: string[]

beforeEach(() => {
  ws = realpathSync(mkdtempSync(join(tmpdir(), 'hyperal-edit-')))
  log = []
})

afterEach(() => {
  rmSync(ws, { recursive: true, force: true })
})

// The fakes record what the tool asks of the checkpoint store and the ledger, with the file's content at that moment.
function context(): ToolContext {
  const unused = () => {
    throw new Error('not expected in these tests')
  }
  const onDisk = (abs: string) => (existsSync(abs) ? JSON.stringify(readFileSync(abs, 'utf8')) : 'nothing')
  let todos: TodoItem[] = []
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
      setTodos: (items) => void (todos = items),
      todos: () => todos,
      needsCheck: unused,
      report: unused,
      facts: unused,
      toJSON: unused,
    },
    turn: 4,
    step: 9,
  }
}

async function seeded(name: string, content: string | Uint8Array): Promise<ToolContext> {
  writeFileSync(join(ws, name), content)
  const ctx = context()
  await (await readTool.plan({ file_path: name, limit: 1 }, ctx)).run()
  return ctx
}

async function edit(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolOutcome> {
  const plan = await editTool.plan(args, ctx)
  return plan.run()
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
const CALC = 'export function add(a, b) {\n  return a - b\n}\n\nexport function twice(n) {\n  return n * 2\n}\n'

test('ISC-46: edit replaces a unique exact match and reports the changed line', async () => {
  const ctx = await seeded('calc.js', CALC)
  const result = await edit(ctx, { file_path: 'calc.js', old_string: 'return a - b', new_string: 'return a + b' })
  expect(result.ok).toBe(true)
  expect(result.content).toBe('Edited calc.js: line 2 changed.')
  expect(text('calc.js')).toBe(CALC.replace('a - b', 'a + b'))
  expect(result.display.target).toBe('calc.js')
  expect(result.display.summary).toBe('+1 -1')
  expect(result.display.preview).toContain('-  return a - b\n+  return a + b\n')
})

test('ISC-46: the reported range covers every line the new text occupies', async () => {
  const ctx = await seeded('calc.js', CALC)
  const grown = await edit(ctx, { file_path: 'calc.js', old_string: '  return n * 2\n', new_string: '  const doubled = n * 2\n  console.log(doubled)\n  return doubled\n' })
  expect(grown.content).toBe('Edited calc.js: lines 6-8 changed.')
  const removed = await edit(ctx, { file_path: 'calc.js', old_string: '  console.log(doubled)\n', new_string: '' })
  expect(removed.content).toBe('Edited calc.js: line 7 changed.')
  expect(text('calc.js')).toBe(CALC.replace('  return n * 2\n', '  const doubled = n * 2\n  return doubled\n'))
})

test('ISC-46: nothing changes on disk before run, and the plan carries the permission request with a diff', async () => {
  const ctx = await seeded('calc.js', CALC)
  const plan = await editTool.plan({ file_path: 'calc.js', old_string: 'return a - b', new_string: 'return a + b' }, ctx)
  expect(text('calc.js')).toBe(CALC)
  expect(log).toEqual([])
  expect(plan.permission).toEqual({
    kind: 'edit',
    tool: 'edit',
    target: 'calc.js',
    preview: '--- a/calc.js\n+++ b/calc.js\n@@ -1,5 +1,5 @@\n export function add(a, b) {\n-  return a - b\n+  return a + b\n }\n \n export function twice(n) {\n',
    risk: 'normal',
    grantKey: 'edit',
  })
})

test('ISC-46: the checkpoint is taken before the write, and the ledger hears about it after', async () => {
  const ctx = await seeded('calc.js', 'a\nb\n')
  await edit(ctx, { file_path: 'calc.js', old_string: 'b', new_string: 'c' })
  expect(log).toEqual([
    'capture calc.js turn=4 disk="a\\nb\\n"',
    'recordWrite calc.js turn=4 content="a\\nc\\n" disk="a\\nc\\n"',
    'ledger calc.js step=9 before="a\\nb\\n" after="a\\nc\\n"',
  ])
  const stat = statSync(join(ws, 'calc.js'))
  expect(ctx.files.last(join(ws, 'calc.js'))).toEqual({ mtimeMs: stat.mtimeMs, size: stat.size })
  const again = await edit(ctx, { file_path: 'calc.js', old_string: 'c', new_string: 'd' })
  expect(again.content).toBe('Edited calc.js: line 2 changed.')
})

test('ISC-47: several matches without replace_all change nothing and list the lines', async () => {
  const body = 'let x = 0\nx = x + 1\nprint(x)\nx = x + 1\nprint(x)\nx = x + 1\n'
  const ctx = await seeded('loop.py', body)
  const message = await refused(editTool.plan({ file_path: 'loop.py', old_string: 'x = x + 1', new_string: 'x += 1' }, ctx))
  expect(message).toBe('old_string matches 3 places in loop.py (lines 2, 4, 6), so nothing changed. Add surrounding lines to pick one, or set replace_all to true.')
  expect(text('loop.py')).toBe(body)
  expect(log).toEqual([])
})

test('ISC-47: replace_all changes every match and reports the count with the range', async () => {
  const ctx = await seeded('loop.py', 'let x = 0\nx = x + 1\nprint(x)\nx = x + 1\nprint(x)\nx = x + 1\n')
  const result = await edit(ctx, { file_path: 'loop.py', old_string: 'x = x + 1', new_string: 'x += 1', replace_all: true })
  expect(result.content).toBe('Edited loop.py: 3 replacements, lines 2-6.')
  expect(text('loop.py')).toBe('let x = 0\nx += 1\nprint(x)\nx += 1\nprint(x)\nx += 1\n')
})

test('ISC-47: a long list of matches is cut after ten line numbers', async () => {
  const ctx = await seeded('many.txt', 'same\n'.repeat(14))
  const message = await refused(editTool.plan({ file_path: 'many.txt', old_string: 'same', new_string: 'other' }, ctx))
  expect(message).toContain('matches 14 places in many.txt (lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 4 more)')
})

test('ISC-48: old_string that differs only in trailing whitespace still matches', async () => {
  const ctx = await seeded('notes.md', '# Title  \n\nFirst line\t\nSecond line\nThird line   \n')
  const result = await edit(ctx, { file_path: 'notes.md', old_string: 'First line\nSecond line   \nThird line\n', new_string: 'One line\n' })
  expect(result.content).toBe('Edited notes.md: line 3 changed.')
  expect(text('notes.md')).toBe('# Title  \n\nOne line\n')
})

test('ISC-48: old_string that differs only in typographic quotes or dashes still matches', async () => {
  const ctx = await seeded('copy.txt', 'She said “it’s fine” — twice.\nNothing else.\n')
  const result = await edit(ctx, { file_path: 'copy.txt', old_string: 'She said "it\'s fine" - twice.', new_string: 'She said nothing.' })
  expect(result.ok).toBe(true)
  expect(text('copy.txt')).toBe('She said nothing.\nNothing else.\n')
  const other = await seeded('plain.txt', 'const s = "a" - 1\n')
  await edit(other, { file_path: 'plain.txt', old_string: 'const s = “a” – 1', new_string: 'const s = 2' })
  expect(text('plain.txt')).toBe('const s = 2\n')
})

test('ISC-48: an exact match is preferred to a loose one, and a loose match has to be unique', async () => {
  const ctx = await seeded('mixed.txt', 'value = 1  \nvalue = 1\nvalue = 10\n')
  const exact = await edit(ctx, { file_path: 'mixed.txt', old_string: 'value = 1\nvalue = 10', new_string: 'value = 2\nvalue = 20' })
  expect(exact.content).toBe('Edited mixed.txt: lines 2-3 changed.')
  expect(text('mixed.txt')).toBe('value = 1  \nvalue = 2\nvalue = 20\n')

  const twice = await seeded('twice.txt', 'key: “a”\nkey: “a”\n')
  const message = await refused(editTool.plan({ file_path: 'twice.txt', old_string: 'key: "a"', new_string: 'key: "b"' }, twice))
  expect(message).toContain('matches 2 places in twice.txt (lines 1, 2)')
  expect(text('twice.txt')).toBe('key: “a”\nkey: “a”\n')
})

test('ISC-48: blanks dropped from the end of old_string stand for the end of the line', async () => {
  const ctx = await seeded('ends.txt', 'count = 10\ncount = 1\n')
  const result = await edit(ctx, { file_path: 'ends.txt', old_string: 'count = 1  ', new_string: 'count = 2' })
  expect(result.content).toBe('Edited ends.txt: line 2 changed.')
  expect(text('ends.txt')).toBe('count = 10\ncount = 2\n')
})

test('ISC-49: a miss changes nothing and shows the closest lines with their numbers', async () => {
  const ctx = await seeded('calc.js', CALC)
  const message = await refused(editTool.plan({ file_path: 'calc.js', old_string: 'export function add(a, b) {\n    return a-b;\n}', new_string: 'export function add(a, b) {\n  return a + b\n}' }, ctx))
  expect(message).toBe("old_string isn't in calc.js, so nothing changed. The closest lines:\n1\texport function add(a, b) {\n2\t  return a - b\n3\t}\nCopy the text to replace from these lines exactly.")
  expect(text('calc.js')).toBe(CALC)
  expect(log).toEqual([])
})

test('ISC-49: a single misquoted line still finds its nearest line', async () => {
  const ctx = await seeded('calc.js', CALC)
  const message = await refused(editTool.plan({ file_path: 'calc.js', old_string: '  return n * 3', new_string: '  return n * 4' }, ctx))
  expect(message).toContain('The closest lines:\n6\t  return n * 2\n')
})

test('ISC-49: the closest lines are at most 12, each cut at 200 characters', async () => {
  const lines = Array.from({ length: 40 }, (_, i) => `entry number ${i + 1} ${'=' .repeat(i === 4 ? 300 : 3)}`)
  const ctx = await seeded('list.txt', `${lines.join('\n')}\n`)
  const wanted = lines.slice(2, 30).map((line) => line.replace(/=+/, '==='))
  wanted[0] = 'entry number three'
  const message = await refused(editTool.plan({ file_path: 'list.txt', old_string: wanted.join('\n'), new_string: 'gone' }, ctx))
  const shown = message.split('\n').filter((line) => /^\d+\t/.test(line))
  expect(shown.length).toBe(12)
  expect(shown[0]).toStartWith('3\tentry number 3')
  expect(shown[2]).toBe(`5\tentry number 5 ${'='.repeat(185)}… [+115 chars]`)
  expect(shown[11]).toStartWith('14\tentry number 14')
})

test('ISC-49: with nothing close in the file, the result says to read it again', async () => {
  const ctx = await seeded('calc.js', CALC)
  const message = await refused(editTool.plan({ file_path: 'calc.js', old_string: 'SELECT * FROM users WHERE id = ?', new_string: 'SELECT 1' }, ctx))
  expect(message).toBe("old_string isn't in calc.js, so nothing changed. Read the file again and copy the text to replace exactly.")
})

test('ISC-49: old_string copied with the line numbers read prints is called out', async () => {
  const ctx = await seeded('calc.js', CALC)
  const message = await refused(editTool.plan({ file_path: 'calc.js', old_string: '1\texport function add(a, b) {\n2\t  return a - b', new_string: 'x' }, ctx))
  expect(message).toContain('line numbers that read prints')
})

test('ISC-50: edit reports "already applied" when new_string is there and old_string is not', async () => {
  const ctx = await seeded('calc.js', CALC)
  const args = { file_path: 'calc.js', old_string: '  return a - b\n', new_string: '  return a + b\n' }
  await edit(ctx, args)
  const after = text('calc.js')
  const message = await refused(editTool.plan(args, ctx))
  expect(message).toBe("old_string isn't in calc.js, but new_string is, at line 2: this edit looks already applied. Read the file before changing it again.")
  expect(text('calc.js')).toBe(after)
})

test('ISC-50: a new_string without a letter or digit never counts as already applied', async () => {
  const ctx = await seeded('calc.js', CALC)
  const message = await refused(editTool.plan({ file_path: 'calc.js', old_string: 'return a - b;', new_string: '}' }, ctx))
  expect(message).not.toContain('already applied')
  expect(message).toContain('The closest lines:\n2\t  return a - b\n')
})

test('ISC-51: edit on a file that was not read in this session is refused', async () => {
  writeFileSync(join(ws, 'calc.js'), CALC)
  const message = await refused(editTool.plan({ file_path: 'calc.js', old_string: 'return a - b', new_string: 'return a + b' }, context()))
  expect(message).toBe("calc.js hasn't been read in this session. Call read on it first, then try again.")
  expect(text('calc.js')).toBe(CALC)
})

test('ISC-52: edit on a file that changed on disk since it was read is refused', async () => {
  const ctx = await seeded('calc.js', CALC)
  writeFileSync(join(ws, 'calc.js'), `${CALC}// the user added this\n`)
  const message = await refused(editTool.plan({ file_path: 'calc.js', old_string: 'return a - b', new_string: 'return a + b' }, ctx))
  expect(message).toBe('calc.js changed on disk since it was last read. Read it again, then retry.')
  expect(text('calc.js')).toBe(`${CALC}// the user added this\n`)

  await (await readTool.plan({ file_path: 'calc.js' }, ctx)).run()
  expect((await edit(ctx, { file_path: 'calc.js', old_string: 'return a - b', new_string: 'return a + b' })).ok).toBe(true)
})

test('ISC-52: a change of the same size is still caught by its timestamp', async () => {
  const ctx = await seeded('calc.js', CALC)
  writeFileSync(join(ws, 'calc.js'), CALC.replace('a - b', 'a * b'))
  utimesSync(join(ws, 'calc.js'), new Date(), new Date(Date.now() + 5000))
  const message = await refused(editTool.plan({ file_path: 'calc.js', old_string: 'twice', new_string: 'double' }, ctx))
  expect(message).toContain('changed on disk since it was last read')
})

test('ISC-52: a file that changes between the plan and the run is left alone', async () => {
  const ctx = await seeded('calc.js', CALC)
  const plan = await editTool.plan({ file_path: 'calc.js', old_string: 'return a - b', new_string: 'return a + b' }, ctx)
  writeFileSync(join(ws, 'calc.js'), `${CALC}// edited while the question was open\n`)
  expect(await refused(plan.run())).toBe('calc.js changed while this edit was waiting. Read it again, then retry.')
  expect(text('calc.js')).toBe(`${CALC}// edited while the question was open\n`)
  expect(log).toEqual([])
})

test('ISC-53: edit keeps CRLF line endings, in the lines it adds too', async () => {
  const ctx = await seeded('dos.txt', 'one\r\ntwo\r\nthree\r\n')
  const result = await edit(ctx, { file_path: 'dos.txt', old_string: 'two\n', new_string: 'two\ntwo and a half\n' })
  expect(result.content).toBe('Edited dos.txt: lines 2-3 changed.')
  expect(text('dos.txt')).toBe('one\r\ntwo\r\ntwo and a half\r\nthree\r\n')
  await edit(ctx, { file_path: 'dos.txt', old_string: 'one', new_string: 'zero\none' })
  expect(text('dos.txt')).toBe('zero\r\none\r\ntwo\r\ntwo and a half\r\nthree\r\n')
  expect(result.display.preview).not.toContain('\r')
})

test('ISC-53: edit keeps LF files LF, even when the arguments carry CRLF', async () => {
  const ctx = await seeded('unix.txt', 'one\ntwo\nthree\n')
  await edit(ctx, { file_path: 'unix.txt', old_string: 'one\r\ntwo', new_string: 'uno\r\ndos' })
  expect(text('unix.txt')).toBe('uno\ndos\nthree\n')
})

test('ISC-53: in a file with mixed endings, untouched lines keep their bytes', async () => {
  const ctx = await seeded('mixed.txt', 'a\r\nb\nc\r\nd\n')
  await edit(ctx, { file_path: 'mixed.txt', old_string: 'b\nc', new_string: 'B\nC' })
  expect(text('mixed.txt')).toBe('a\r\nB\nC\r\nd\n')
  await edit(ctx, { file_path: 'mixed.txt', old_string: 'd', new_string: 'd\ne' })
  expect(text('mixed.txt')).toBe('a\r\nB\nC\r\nd\r\ne\n')
})

test('ISC-53: a byte-order mark survives an edit', async () => {
  const ctx = await seeded('bom.txt', '﻿first\nsecond\n')
  await edit(ctx, { file_path: 'bom.txt', old_string: 'first', new_string: 'FIRST' })
  expect([...readFileSync(join(ws, 'bom.txt')).subarray(0, 8)]).toEqual([0xef, 0xbb, 0xbf, 0x46, 0x49, 0x52, 0x53, 0x54])
})

test('ISC-158: edit refuses a file larger than 2 MB', async () => {
  const big = `needle\n${'x'.repeat(79)}\n`.repeat(1) + `${'x'.repeat(79)}\n`.repeat(Math.ceil(LIMITS.editMaxBytes / 80))
  const ctx = await seeded('big.txt', big)
  expect(Buffer.byteLength(big)).toBeGreaterThan(LIMITS.editMaxBytes)
  const message = await refused(editTool.plan({ file_path: 'big.txt', old_string: 'needle', new_string: 'pin' }, ctx))
  expect(message).toBe('big.txt is 2.0 MB; the file tools change files up to 2.0 MB. Use bash for a file this large.')
  expect(text('big.txt').startsWith('needle\n')).toBe(true)
  expect(log).toEqual([])
})

test('ISC-158: edit refuses to grow a file past 2 MB', async () => {
  const ctx = await seeded('grow.txt', `needle\n${'y'.repeat(1024 * 1024)}\n`)
  const message = await refused(editTool.plan({ file_path: 'grow.txt', old_string: 'needle', new_string: 'z'.repeat(1024 * 1024 + 16) }, ctx))
  expect(message).toContain('past 2.0 MB')
  expect(statSync(join(ws, 'grow.txt')).size).toBe(1024 * 1024 + 8)
})

test('edit refuses empty or unchanged text, a missing file, a folder and bytes that are not UTF-8', async () => {
  const ctx = await seeded('calc.js', CALC)
  expect(await refused(editTool.plan({ file_path: 'calc.js', old_string: '', new_string: 'x' }, ctx))).toContain('old_string is empty')
  expect(await refused(editTool.plan({ file_path: 'calc.js', old_string: 'same', new_string: 'same' }, ctx))).toContain('are the same')
  expect(await refused(editTool.plan({ file_path: 'calk.js', old_string: 'a', new_string: 'b' }, ctx))).toBe('No file at calk.js. Similar names: calc.js. Check the path, or use glob to find it. To create a file, use write.')
  expect(await refused(editTool.plan({ file_path: '.', old_string: 'a', new_string: 'b' }, ctx))).toBe('. is a folder. Pass the path of a file.')
  const latin = await seeded('latin1.txt', new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]))
  expect(await refused(editTool.plan({ file_path: 'latin1.txt', old_string: 'caf', new_string: 'tea' }, latin))).toContain("isn't UTF-8 text")
  expect([...readFileSync(join(ws, 'latin1.txt'))]).toEqual([0x63, 0x61, 0x66, 0xe9, 0x0a])
})

test('the edit schema takes file_path, old_string, new_string and replace_all', () => {
  expect(editTool.readOnly).toBe(false)
  expect(Object.keys(editTool.schema.parameters.properties)).toEqual(['file_path', 'old_string', 'new_string', 'replace_all'])
  expect(editTool.schema.parameters.required).toEqual(['file_path', 'old_string', 'new_string'])
  expect(editTool.schema.description.length).toBeLessThanOrEqual(220)
  expect(editTool.target({ file_path: 'src/a.ts', old_string: 'a', new_string: 'b' })).toBe('src/a.ts')
})
