import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig } from '../src/config.ts'
import { LIMITS, scale } from '../src/limits.ts'
import { ToolError } from '../src/types.ts'
import type { ToolContext, ToolOutcome } from '../src/types.ts'
import { boundText, cutLine } from '../src/tools/bound.ts'
import { readTool } from '../src/tools/read.ts'
import { createFileTracker } from '../src/tools/tracker.ts'

let ws: string
let notes: string[]

beforeEach(() => {
  ws = realpathSync(mkdtempSync(join(tmpdir(), 'asterow-read-')))
  notes = []
})

afterEach(() => {
  rmSync(ws, { recursive: true, force: true })
})

function context(contextTokens = 16384): ToolContext {
  const unused = () => {
    throw new Error('read must not call this')
  }
  return {
    workspace: ws,
    sessionDir: join(ws, '.session'),
    signal: new AbortController().signal,
    config: { ...defaultConfig({}), sandbox: false, contextTokens },
    files: createFileTracker(),
    checkpoints: { capture: unused, recordWrite: unused, diff: unused, undo: unused, lastTurnWithChanges: unused },
    ledger: { beginTurn: unused, noteUser: unused, noteRead: (rel) => void notes.push(rel), noteFileChange: unused, noteCommand: unused, setTodos: unused, todos: unused, needsCheck: unused, report: unused, facts: unused, toJSON: unused },
    turn: 1,
    step: 1,
  }
}

async function read(args: Record<string, unknown>, ctx = context()): Promise<ToolOutcome> {
  const plan = await readTool.plan(args, ctx)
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

const numbered = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}\tline ${from + i}`).join('\n')

function fileOf(name: string, lines: number): void {
  writeFileSync(join(ws, name), Array.from({ length: lines }, (_, i) => `line ${i + 1}\n`).join(''))
}

test('ISC-41: read returns numbered lines and names the next offset', async () => {
  fileOf('long.txt', 450)
  const first = await read({ file_path: 'long.txt' })
  expect(first.ok).toBe(true)
  expect(first.content).toBe(`${numbered(1, 200)}\n[lines 201-450 not shown. Call read with offset=201 to continue.]`)
  expect(first.display).toEqual({ target: 'long.txt', summary: 'lines 1-200 of 450' })
})

test('ISC-41: offset and limit choose the window, and the last window carries no notice', async () => {
  fileOf('long.txt', 450)
  const middle = await read({ file_path: 'long.txt', offset: 201, limit: 100 })
  expect(middle.content).toBe(`${numbered(201, 300)}\n[lines 301-450 not shown. Call read with offset=301 to continue.]`)
  const end = await read({ file_path: 'long.txt', offset: 401 })
  expect(end.content).toBe(numbered(401, 450))
  const whole = await read({ file_path: 'long.txt', offset: 448, limit: 3 })
  expect(whole.content).toBe(numbered(448, 450))
  const clamped = await read({ file_path: 'long.txt', offset: 0, limit: 2 })
  expect(clamped.content).toBe(`${numbered(1, 2)}\n[lines 3-450 not shown. Call read with offset=3 to continue.]`)
})

test('ISC-41: a short file comes back whole, with or without a final newline', async () => {
  writeFileSync(join(ws, 'a.txt'), 'one\ntwo\n\nfour\n')
  writeFileSync(join(ws, 'b.txt'), 'one\ntwo')
  expect((await read({ file_path: 'a.txt' })).content).toBe('1\tone\n2\ttwo\n3\t\n4\tfour')
  const b = await read({ file_path: 'b.txt' })
  expect(b.content).toBe('1\tone\n2\ttwo')
  expect(b.display.summary).toBe('2 lines')
})

test('ISC-41: a read is noted for the ledger and stamped for the edit tools', async () => {
  fileOf('long.txt', 450)
  const ctx = context()
  await read({ file_path: join(ws, 'long.txt'), limit: 5 }, ctx)
  const stat = statSync(join(ws, 'long.txt'))
  expect(notes).toEqual(['long.txt'])
  expect(ctx.files.last(join(ws, 'long.txt'))).toEqual({ mtimeMs: stat.mtimeMs, size: stat.size })
})

test('ISC-42: read output stays under the cap whatever the file holds', async () => {
  const cap = scale(LIMITS.readChars, 16384)
  expect(cap).toBe(6000)
  writeFileSync(join(ws, 'many.txt'), 'short line\n'.repeat(50_000))
  writeFileSync(join(ws, 'wide.txt'), `${'w'.repeat(399)}\n`.repeat(300))
  writeFileSync(join(ws, 'one-line.txt'), 'x'.repeat(1_000_000))
  writeFileSync(join(ws, 'no-newlines.json'), `{"k":"${'v'.repeat(300_000)}","n":[${'1,'.repeat(100_000)}2]}`)
  writeFileSync(join(ws, 'emoji.txt'), `${'😀'.repeat(500)}\n`.repeat(200))
  for (const name of ['many.txt', 'wide.txt', 'one-line.txt', 'no-newlines.json', 'emoji.txt']) {
    for (const args of [{}, { limit: 1_000_000 }, { offset: 2, limit: 5000 }]) {
      const result = await read({ file_path: name, ...args }).catch((err) => ({ content: String(err.message) }))
      expect([name, result.content.length <= cap]).toEqual([name, true])
    }
  }
  const wide = await read({ file_path: 'wide.txt', limit: 1_000_000 })
  expect(wide.content.length).toBeGreaterThan(cap - 600)
  expect(wide.content).toEndWith('to continue.]')
})

test('ISC-42: the cap grows with the context window and stops at four times the base', async () => {
  writeFileSync(join(ws, 'wide.txt'), `${'w'.repeat(399)}\n`.repeat(300))
  const larger = await read({ file_path: 'wide.txt', limit: 1_000_000 }, context(32768))
  expect(larger.content.length).toBeGreaterThan(6000)
  expect(larger.content.length).toBeLessThanOrEqual(12000)
  const largest = await read({ file_path: 'wide.txt', limit: 1_000_000 }, context(1_000_000))
  expect(largest.content.length).toBeGreaterThan(12000)
  expect(largest.content.length).toBeLessThanOrEqual(24000)
})

test('ISC-42: boundText never returns more than its cap', () => {
  let seed = 11
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
  for (let round = 0; round < 400; round++) {
    const text = Array.from({ length: random(60) }, () => 'ab😀\n'.slice(0, 1 + random(4)).repeat(random(40))).join('')
    const max = random(300)
    const share = [undefined, 0, 1 / 3, 0.5, 1][random(5)]
    const bounded = boundText(text, max, share === undefined ? {} : { headShare: share })
    expect(bounded.text.length).toBeLessThanOrEqual(max)
    expect(bounded.cut).toBe(text.length > max)
    if (!bounded.cut) expect(bounded.text).toBe(text)
  }
})

test('ISC-42: boundText keeps the head, a marker with the count, and the tail', () => {
  const text = Array.from({ length: 1000 }, (_, i) => `row ${i + 1}`).join('\n')
  const headOnly = boundText(text, 200)
  expect(headOnly.text).toStartWith('row 1\nrow 2\n')
  expect(headOnly.text).toMatch(/\nrow \d+\n\[\.\.\. \d+ characters cut \.\.\.\]$/)
  const both = boundText(text, 300, { headShare: 1 / 3 })
  const [head, marker, ...tail] = both.text.split(/\n(?=\[)|(?<=\])\n/)
  expect(head).toStartWith('row 1\nrow 2\n')
  expect(tail.join('\n')).toEndWith('row 999\nrow 1000')
  const cut = Number(/\[\.\.\. (\d+) characters cut \.\.\.\]/.exec(marker ?? '')?.[1])
  expect(cut).toBe(text.length - (head ?? '').length - tail.join('\n').length)
  expect((head ?? '').length).toBeLessThan(tail.join('\n').length)
  expect(boundText('short', 200)).toEqual({ text: 'short', cut: false })
})

test('ISC-43: read cuts a line longer than 400 characters and marks the cut', async () => {
  writeFileSync(join(ws, 'long-line.txt'), `${'a'.repeat(400)}\n${'b'.repeat(401)}\n${'c'.repeat(1000)}\nshort\n`)
  const result = await read({ file_path: 'long-line.txt' })
  const rows = result.content.split('\n')
  expect(rows[0]).toBe(`1\t${'a'.repeat(400)}`)
  expect(rows[1]).toBe(`2\t${'b'.repeat(400)}… [+1 chars]`)
  expect(rows[2]).toBe(`3\t${'c'.repeat(400)}… [+600 chars]`)
  expect(rows[3]).toBe('4\tshort')
})

test('ISC-43: a very long line is cut the same way when it spans several read chunks', async () => {
  writeFileSync(join(ws, 'huge-line.txt'), `first\n${'z'.repeat(700_000)}\nlast\n`)
  const result = await read({ file_path: 'huge-line.txt' })
  expect(result.content).toBe(`1\tfirst\n2\t${'z'.repeat(400)}… [+699600 chars]\n3\tlast`)
})

test('ISC-43: cutLine leaves short lines alone and never splits a character pair', () => {
  expect(cutLine('short', 10)).toBe('short')
  expect(cutLine('exactly-10', 10)).toBe('exactly-10')
  expect(cutLine('exactly-10!', 10)).toBe('exactly-10… [+1 chars]')
  expect(cutLine('ab😀cd', 3)).toBe('ab… [+4 chars]')
})

test('ISC-44: read refuses a binary file in one line', async () => {
  writeFileSync(join(ws, 'image.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]))
  const big = new Uint8Array(20_000).fill(0x41)
  big[8000] = 0
  writeFileSync(join(ws, 'late-nul.bin'), big)
  for (const name of ['image.png', 'late-nul.bin']) {
    const ctx = context()
    const message = await refused(read({ file_path: name }, ctx))
    expect(message).toBe(`${name} is a binary file, so read can't show it.`)
    expect(message).not.toContain('\n')
    expect(ctx.files.last(join(ws, name))).toBeNull()
  }
  expect(notes).toEqual([])
})

test('ISC-44: text is not mistaken for binary', async () => {
  const far = new Uint8Array(20_000).fill(0x41)
  far[9000] = 0
  writeFileSync(join(ws, 'nul-after-8k.txt'), far)
  writeFileSync(join(ws, 'utf8.txt'), 'naïve café 日本語 😀\n')
  expect((await read({ file_path: 'nul-after-8k.txt' })).ok).toBe(true)
  expect((await read({ file_path: 'utf8.txt' })).content).toBe('1\tnaïve café 日本語 😀')
})

test('ISC-45: read on a missing path names up to three similar files', async () => {
  mkdirSync(join(ws, 'src'))
  for (const name of ['utils.ts', 'util.ts', 'utils.js', 'utilz.ts', 'utils2.ts', 'server.ts']) writeFileSync(join(ws, 'src', name), '')
  const message = await refused(readTool.plan({ file_path: 'src/utls.ts' }, context()))
  expect(message).toStartWith('No file at src/utls.ts. Similar names: ')
  const names = /Similar names: (.*?)\. Check/.exec(message)?.[1]?.split(', ') ?? []
  expect(names.length).toBe(3)
  expect(names[0]).toBe('src/utils.ts')
  for (const name of names) expect(['src/utils.ts', 'src/util.ts', 'src/utilz.ts', 'src/utils2.ts', 'src/utils.js']).toContain(name)
  expect(message).not.toContain('server.ts')
})

test('ISC-45: the suggestions fit the mistake: letter case, extension, or a misspelt folder', async () => {
  mkdirSync(join(ws, 'docs'))
  writeFileSync(join(ws, 'README.md'), '')
  writeFileSync(join(ws, 'docs', 'guide.md'), '')
  writeFileSync(join(ws, 'config.json'), '')
  expect(await refused(readTool.plan({ file_path: 'config.yaml' }, context()))).toContain('Similar names: config.json.')
  expect(await refused(readTool.plan({ file_path: 'dosc/guide.md' }, context()))).toContain('Similar names: docs/.')
  expect(await refused(readTool.plan({ file_path: 'nothing-like-it.xyz' }, context()))).toBe('No file at nothing-like-it.xyz. Check the path, or use glob to find it.')
})

test('ISC-87: reading a secret-named file yields a permission request', async () => {
  mkdirSync(join(ws, 'deploy'))
  for (const name of ['.env', '.env.local', 'deploy/server.pem', 'id_rsa', 'deploy/id_ed25519', 'credentials.json']) {
    writeFileSync(join(ws, name), 'TOKEN=abc\n')
    const plan = await readTool.plan({ file_path: name }, context())
    expect(plan.permission).toEqual({ kind: 'read', tool: 'read', target: name, preview: '', risk: 'secret', grantKey: null })
  }
  const approved = await readTool.plan({ file_path: '.env' }, context())
  expect((await approved.run()).content).toBe('1\tTOKEN=abc')
})

test('ISC-87: ordinary files, templates and folders need no permission', async () => {
  mkdirSync(join(ws, 'secrets.d'))
  for (const name of ['notes.txt', '.env.example', '.env.sample', 'keys.md']) {
    writeFileSync(join(ws, name), 'x\n')
    expect((await readTool.plan({ file_path: name }, context())).permission).toBeNull()
  }
  expect((await readTool.plan({ file_path: 'secrets.d' }, context())).permission).toBeNull()
})

test('read shows CRLF files without the carriage returns and drops a byte-order mark', async () => {
  writeFileSync(join(ws, 'dos.txt'), '﻿one\r\ntwo\r\n\r\nfour')
  expect((await read({ file_path: 'dos.txt' })).content).toBe('1\tone\n2\ttwo\n3\t\n4\tfour')
})

test('read reports an empty file and an offset past the end', async () => {
  writeFileSync(join(ws, 'empty.txt'), '')
  fileOf('ten.txt', 10)
  expect((await read({ file_path: 'empty.txt' })).content).toBe('[empty.txt is empty.]')
  const ctx = context()
  expect(await refused(read({ file_path: 'ten.txt', offset: 11 }, ctx))).toBe('ten.txt has 10 lines, so offset 11 is past its end. Call read with a smaller offset.')
  expect(ctx.files.last(join(ws, 'ten.txt'))).toBeNull()
})

test('read lists a folder, folders first, within the listing cap', async () => {
  mkdirSync(join(ws, 'pkg', 'sub'), { recursive: true })
  writeFileSync(join(ws, 'pkg', 'b.ts'), '')
  writeFileSync(join(ws, 'pkg', 'a.ts'), '')
  const listing = await read({ file_path: 'pkg' })
  expect(listing.content).toBe('pkg is a folder with 3 entries.\nsub/\na.ts\nb.ts')
  expect(notes).toEqual([])
  mkdirSync(join(ws, 'many'))
  for (let i = 0; i < 150; i++) writeFileSync(join(ws, 'many', `file-${String(i).padStart(3, '0')}.txt`), '')
  const many = (await read({ file_path: 'many' })).content.split('\n')
  expect(many.length).toBe(102)
  expect(many[101]).toBe('[50 more not shown. Use glob with path set to this folder to find files in it.]')
})

test('the read schema stays small and takes file_path, offset and limit', () => {
  expect(readTool.readOnly).toBe(true)
  expect(Object.keys(readTool.schema.parameters.properties)).toEqual(['file_path', 'offset', 'limit'])
  expect(readTool.schema.parameters.required).toEqual(['file_path'])
  expect(readTool.schema.description.length).toBeLessThanOrEqual(220)
  expect(readTool.target({ file_path: 'src/a.ts', offset: 201 })).toBe('src/a.ts:201')
  expect(readTool.target({ file_path: 'src/a.ts' })).toBe('src/a.ts')
})
