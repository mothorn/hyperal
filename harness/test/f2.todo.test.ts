import { expect, test } from 'bun:test'
import { defaultConfig } from '../src/config.ts'
import { createLedger } from '../src/session/ledger.ts'
import type { Ledger, ToolContext, ToolOutcome } from '../src/types.ts'
import { createFileTracker } from '../src/tools/tracker.ts'
import { parseTodos, todoTool } from '../src/tools/todo.ts'

function context(ledger: Ledger): ToolContext {
  const unused = () => {
    throw new Error('not expected in these tests')
  }
  return {
    workspace: '/nowhere',
    sessionDir: '/nowhere/.session',
    signal: new AbortController().signal,
    config: { ...defaultConfig({}), sandbox: false },
    files: createFileTracker(),
    checkpoints: { capture: unused, recordWrite: unused, diff: unused, undo: unused, lastTurnWithChanges: unused },
    ledger,
    turn: 1,
    step: 1,
  }
}

async function todo(ctx: ToolContext, items: string): Promise<ToolOutcome> {
  return (await todoTool.plan({ items }, ctx)).run()
}

test('ISC-68: todo stores the list it is given and returns it with a count of open items', async () => {
  const ledger = createLedger()
  const result = await todo(context(ledger), 'write the tests\n[x] read the spec\nship it')
  expect(result.ok).toBe(true)
  expect(result.content).toBe('2 of 3 items open.\n[ ] write the tests\n[x] read the spec\n[ ] ship it')
  expect(ledger.todos()).toEqual([
    { text: 'write the tests', done: false },
    { text: 'read the spec', done: true },
    { text: 'ship it', done: false },
  ])
  expect(result.display.target).toBe('3 items')
  expect(result.display.summary).toBe('2 open')
})

test('ISC-68: each call replaces the whole list, so a later call shows only what it sent', async () => {
  const ledger = createLedger()
  const ctx = context(ledger)
  await todo(ctx, 'one\ntwo\nthree')
  const second = await todo(ctx, '[x] one\n[x] two\nthree')
  expect(second.content).toBe('1 of 3 items open.\n[x] one\n[x] two\n[ ] three')
  expect(ledger.todos().filter((item) => item.done)).toHaveLength(2)
  const last = await todo(ctx, '[x] one\n[x] two\n[x] three')
  expect(last.content.split('\n')[0]).toBe('0 of 3 items open.')
  expect(ledger.facts()).not.toContain('Open todos')
})

test('ISC-68: an empty list clears the stored one, and one item is singular', async () => {
  const ledger = createLedger()
  const ctx = context(ledger)
  expect((await todo(ctx, 'only one')).content).toBe('1 of 1 item open.\n[ ] only one')
  expect((await todo(ctx, '')).content).toBe('The todo list is empty.')
  expect(ledger.todos()).toEqual([])
})

test('ISC-68: bullets, numbers, blank lines and spaced or capital checkboxes are understood', () => {
  expect(parseTodos('- [ ] a\n\n* [X] b\n1. c\n2) [x] d\n   [x]   e  \n• f\n[]g')).toEqual([
    { text: 'a', done: false },
    { text: 'b', done: true },
    { text: 'c', done: false },
    { text: 'd', done: true },
    { text: 'e', done: true },
    { text: 'f', done: false },
    { text: 'g', done: false },
  ])
})

test('ISC-68: a list longer than 50 items keeps the first 50 and says so', async () => {
  const ledger = createLedger()
  const result = await todo(context(ledger), Array.from({ length: 53 }, (_, i) => `item ${i + 1}`).join('\n'))
  expect(ledger.todos()).toHaveLength(50)
  expect(result.content.split('\n')[0]).toBe('50 of 50 items open.')
  expect(result.content.endsWith('[3 more items were dropped: the list holds 50. Keep it short.]')).toBe(true)
})

test('ISC-68: an item longer than 200 characters is cut, and the plan changes nothing before run', async () => {
  const ledger = createLedger()
  const ctx = context(ledger)
  const plan = await todoTool.plan({ items: `${'x'.repeat(300)}\nsecond` }, ctx)
  expect(plan.permission).toBeNull()
  expect(ledger.todos()).toEqual([])
  await plan.run()
  expect(ledger.todos()[0]?.text).toBe(`${'x'.repeat(200)}… [+100 chars]`)
  expect(ledger.todos()[1]?.text).toBe('second')
})

test('the todo schema takes one string, items', () => {
  expect(todoTool.readOnly).toBe(false)
  expect(Object.keys(todoTool.schema.parameters.properties)).toEqual(['items'])
  expect(todoTool.schema.parameters.required).toEqual(['items'])
  expect(todoTool.schema.description.length).toBeLessThanOrEqual(220)
})
