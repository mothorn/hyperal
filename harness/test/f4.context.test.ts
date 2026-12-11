import { expect, test } from 'bun:test'
import { defaultConfig } from '../src/config.ts'
import { createEstimator, makeBudget } from '../src/context/estimate.ts'
import { projectMessages } from '../src/context/project.ts'
import { SUMMARY_HEADINGS, composeSummary, planRelief, summaryMessages } from '../src/context/relief.ts'
import { LIMITS } from '../src/limits.ts'
import type { Budget, ChatMessage, Entry, Estimator, Relief, ToolSchema } from '../src/types.ts'

const AT = '2026-12-08T12:00:00.000Z'
const TOOLS: ToolSchema[] = [
  {
    name: 'read',
    description: 'Read a file from the workspace.',
    parameters: { type: 'object', properties: { file_path: { type: 'string', description: 'Path of the file' } }, required: ['file_path'] },
  },
]
const MODEL_SUMMARY = '## Goal\nGet the build green.\n## Next step\nRun the tests again.'
const FACTS = 'Files changed:\n- src/math.ts (+3 -1)\nLast check: bun test (exit code 1)\n'

interface Result {
  target: string
  content: string
  name?: string
  ok?: boolean
}

const budgetOf = (contextTokens: number, outputTokens: number): Budget => makeBudget({ ...defaultConfig({}), contextTokens, outputTokens })

// `chars` characters of line-shaped text that starts with its label.
const text = (label: string, chars: number) =>
  Array.from({ length: Math.ceil(chars / 30) + 1 }, (_, i) => `${label} line ${i}: const value = compute(${i})`)
    .join('\n')
    .slice(0, chars)

function newSession(system = 'You are a coding agent.') {
  const entries: Entry[] = [
    { type: 'session', v: 1, id: 's', cwd: '/work/project', model: 'test-model', createdAt: AT, system, tools: TOOLS },
    { type: 'turn_start', turn: 1, at: AT },
  ]
  let n = 0
  const user = (words: string, synthetic = false): string => {
    const id = `u${++n}`
    entries.push({ type: 'user', id, text: words, synthetic, at: AT })
    return id
  }
  const step = (words: string, results: Result[] = []): { id: string; results: string[] } => {
    const id = `a${++n}`
    const toolCalls = results.map((r, i) => ({ id: `${id}.${i}`, name: r.name ?? 'read', arguments: { file_path: r.target } }))
    entries.push({ type: 'assistant', id, text: words, toolCalls, reason: 'stop', promptTokens: null, outputTokens: null, at: AT })
    const ids = results.map((r, i) => {
      const tid = `t${++n}`
      entries.push({ type: 'tool', id: tid, callId: `${id}.${i}`, name: r.name ?? 'read', ok: r.ok ?? true, content: r.content, target: r.target, at: AT })
      return tid
    })
    return { id, results: ids }
  }
  return { entries, user, step }
}

function apply(entries: Entry[], relief: Relief, summary: string | null = MODEL_SUMMARY, facts = FACTS): void {
  if (relief.kind === 'clear') entries.push({ type: 'clear', toolEntryIds: relief.toolEntryIds, at: AT })
  if (relief.kind === 'compact') {
    entries.push({ type: 'compaction', summary: composeSummary(summary, entries, relief.firstKeptId, facts), firstKeptId: relief.firstKeptId, at: AT })
  }
}

const sizeOf = (messages: ChatMessage[], tools: ToolSchema[]) => JSON.stringify(tools).length + messages.reduce((n, m) => n + JSON.stringify(m).length, 0)
const sent = (messages: ChatMessage[]) => messages.map((m) => m.content).join('\n\u0000\n')
const entry = (entries: Entry[], id: string) => entries.find((e) => 'id' in e && e.id === id)!
// What a request would hold of the entries from `id` on, without the system message.
const tailFrom = (entries: Entry[], id: string) => projectMessages(entries.slice(entries.findIndex((e) => 'id' in e && e.id === id)))

function expectPaired(messages: ChatMessage[]): void {
  let open: string[] = []
  for (const m of messages) {
    if (m.role === 'tool') {
      expect(open.shift()).toBe(m.tool_call_id)
      continue
    }
    expect(open).toEqual([])
    open = m.role === 'assistant' ? (m.tool_calls ?? []).map((c) => c.id) : []
  }
  expect(open).toEqual([])
}

// Eight steps, each reading one 3,000-character file: about 7,600 estimated tokens.
function eightReads() {
  const s = newSession()
  const task = s.user('Fix the failing test in src/math.ts.')
  const steps = Array.from({ length: 8 }, (_, i) => s.step(`Reading file ${i}.`, [{ target: `src/file${i}.ts`, content: text(`file${i}`, 3000) }]))
  return { ...s, task, steps }
}

// A long scripted session. Before every request the relief plan is applied until it reads 'none', the way the loop does.
function simulate(seed: number, budget: Budget, measured: boolean, watch: { request?: (r: ChatMessage[], e: Estimator) => void; relief?: (r: Relief, entries: Entry[], e: Estimator) => void }) {
  let state = seed
  const rnd = (n: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0
    return (state >>> 8) % n
  }
  const s = newSession(text('system prompt', 1500))
  const estimator = createEstimator()
  const seen = { clears: 0, compactions: 0, requests: 0 }
  s.user('Task 0: make the build pass.')
  for (let i = 1; i <= 90; i++) {
    for (let rounds = 0; ; rounds++) {
      const relief = planRelief(s.entries, TOOLS, estimator, budget)
      if (relief.kind === 'none') break
      expect(rounds).toBeLessThan(3)
      if (relief.kind === 'clear') seen.clears++
      else seen.compactions++
      watch.relief?.(relief, s.entries, estimator)
      apply(s.entries, relief)
    }
    const request = projectMessages(s.entries)
    seen.requests++
    watch.request?.(request, estimator)
    // The stand-in server counts four characters a token.
    if (measured) estimator.calibrate(request, TOOLS, Math.ceil(sizeOf(request, TOOLS) / 4))
    if (rnd(8) === 0) {
      s.step(text(`answer ${i}`, 80 + rnd(300)))
      s.user(`Task ${i}: the next thing, number ${rnd(1000)}.`)
    } else {
      const results = Array.from({ length: 1 + rnd(3) }, (_, k) => ({ target: `src/f${i}_${k}.ts`, content: text(`result ${i}.${k}`, 200 + rnd(2800)) }))
      s.step(text(`step ${i}`, 40 + rnd(300)), results)
    }
  }
  return seen
}

test('projectMessages turns entries into chat messages and sends nothing for the other entry types', () => {
  const s = newSession('SYSTEM PROMPT')
  s.user('Fix it.')
  const a = s.step('Looking.', [{ target: 'src/a.ts', content: 'file body' }])
  s.step('Done.')
  s.entries.push({ type: 'turn_end', turn: 1, outcome: 'done', report: null as never, ledger: null, at: AT })
  expect(projectMessages(s.entries)).toEqual([
    { role: 'system', content: 'SYSTEM PROMPT' },
    { role: 'user', content: 'Fix it.' },
    { role: 'assistant', content: 'Looking.', tool_calls: [{ id: `${a.id}.0`, name: 'read', arguments: { file_path: 'src/a.ts' } }] },
    { role: 'tool', content: 'file body', tool_name: 'read', tool_call_id: `${a.id}.0` },
    { role: 'assistant', content: 'Done.' },
  ])
})

test('projectMessages gives the same bytes for the same entries, and appending only appends', () => {
  const { entries, steps } = eightReads()
  entries.push({ type: 'clear', toolEntryIds: [steps[0]!.results[0]!], at: AT })
  const before = JSON.stringify(projectMessages(entries))
  expect(JSON.stringify(projectMessages(structuredClone(entries)))).toBe(before)
  const grown = [...entries, { type: 'user', id: 'later', text: 'One more thing.', synthetic: false, at: AT } satisfies Entry]
  expect(JSON.stringify(projectMessages(grown)).startsWith(before.slice(0, -1))).toBe(true)
})

test('projectMessages replaces everything before a compaction when its first kept entry is missing', () => {
  const s = newSession()
  s.user('Old words.')
  s.entries.push({ type: 'compaction', summary: 'SUMMARY', firstKeptId: 'no-such-entry', at: AT })
  s.user('New words.')
  expect(projectMessages(s.entries).map((m) => m.content)).toEqual(['You are a coding agent.', 'SUMMARY', 'New words.'])
})

test('ISC-104: the prompt room is the context budget minus the output reserve, with relief due at 80% of it', () => {
  const config = defaultConfig({})
  expect(makeBudget(config)).toEqual({ window: 16384, reserve: 4096, promptRoom: 12288, softLimit: 9830 })
  expect(budgetOf(8000, 2000)).toEqual({ window: 8000, reserve: 2000, promptRoom: 6000, softLimit: 4800 })
})

test('ISC-104: no relief is planned at the soft limit, and some relief is planned one token past it', () => {
  const { entries } = eightReads()
  const estimator = createEstimator()
  const tokens = estimator.estimate(projectMessages(entries), TOOLS)
  const at = (softLimit: number): Budget => ({ window: 20000, reserve: 2000, promptRoom: 18000, softLimit })
  expect(planRelief(entries, TOOLS, estimator, at(tokens)).kind).toBe('none')
  expect(planRelief(entries, TOOLS, estimator, at(tokens - 1)).kind).not.toBe('none')
})

for (const measured of [false, true]) {
  test(`ISC-104: over a long session every request stays inside the budget (${measured ? 'measured' : 'unmeasured'} estimate)`, () => {
    const budget = budgetOf(8000, 2000)
    const seen = simulate(measured ? 11 : 7, budget, measured, {
      request: (request, estimator) => {
        expect(estimator.estimate(request, TOOLS)).toBeLessThanOrEqual(budget.softLimit)
        expect(budget.softLimit).toBeLessThanOrEqual(budget.window - budget.reserve)
      },
      relief: (relief, entries, estimator) => {
        if (relief.kind !== 'compact') return
        expect(estimator.estimate(summaryMessages(entries, relief.firstKeptId, budget, estimator), [])).toBeLessThanOrEqual(budget.promptRoom)
      },
    })
    expect(seen.requests).toBe(90)
    expect(seen.clears).toBeGreaterThan(0)
    expect(seen.compactions).toBeGreaterThan(0)
  })
}

test('ISC-104: the summary request fits the prompt room whatever the session holds', () => {
  const budget = budgetOf(16384, 4096)
  const s = newSession()
  s.user(text('pasted log', 30000))
  s.step(text('long plan', 20000))
  for (let i = 0; i < 30; i++) s.step(`Step ${i}.`, [{ target: `src/big${i}.ts`, content: text(`big${i}`, 8000) }])
  s.step('NEWEST STEP', [{ target: 'src/last.ts', content: 'short' }])
  const kept = s.step('Kept.')
  const request = projectMessages(s.entries)
  const measured = createEstimator()
  measured.calibrate(request, TOOLS, Math.ceil(sizeOf(request, TOOLS) / 3))
  for (const estimator of [createEstimator(), measured]) {
    const messages = summaryMessages(s.entries, kept.id, budget, estimator)
    expect(estimator.estimate(messages, [])).toBeLessThanOrEqual(budget.promptRoom)
    expect(estimator.estimate(messages, [])).toBeGreaterThan(budget.promptRoom * 0.5)
    expect(messages.at(-1)!.content).toContain('NEWEST STEP')
    expect(messages.at(-1)!.content).toContain('## Next step')
  }
  const oneGiant = newSession()
  oneGiant.user(text('giant', 200000))
  const after = oneGiant.step('Kept.')
  const estimator = createEstimator()
  const messages = summaryMessages(oneGiant.entries, after.id, budget, estimator)
  expect(estimator.estimate(messages, [])).toBeLessThanOrEqual(budget.promptRoom)
  expect(messages.at(-1)!.content).toContain('left out to fit')
})

test('ISC-105: past the soft limit, the tool results older than the newest four are cleared in one batch', () => {
  const { entries, steps } = eightReads()
  const estimator = createEstimator()
  const budget = budgetOf(10000, 2000)
  expect(estimator.estimate(projectMessages(entries), TOOLS)).toBeGreaterThan(budget.softLimit)

  const relief = planRelief(entries, TOOLS, estimator, budget)
  expect(relief).toEqual({ kind: 'clear', toolEntryIds: steps.slice(0, 4).map((s) => s.results[0]!) })
  apply(entries, relief)

  const results = projectMessages(entries).filter((m) => m.role === 'tool')
  expect(results.slice(0, 4).every((m) => m.content.startsWith(LIMITS.clearedStub))).toBe(true)
  expect(results.slice(4).map((m) => m.content)).toEqual([4, 5, 6, 7].map((i) => text(`file${i}`, 3000)))
  expect(estimator.estimate(projectMessages(entries), TOOLS)).toBeLessThanOrEqual(budget.promptRoom * 0.7)
  expect(planRelief(entries, TOOLS, estimator, budget)).toEqual({ kind: 'none' })
})

test('ISC-105: a cleared result is one line that names the tool and its target and says to run it again', () => {
  const s = newSession()
  s.user('Check the tests.')
  const a = s.step('Running.', [
    { name: 'bash', target: 'bun test\n  --bail', content: text('test output', 2000), ok: false },
    { name: 'grep', target: 'TODO', content: text('matches', 2000) },
  ])
  s.entries.push({ type: 'clear', toolEntryIds: a.results, at: AT })
  const [failed, fine] = projectMessages(s.entries).filter((m) => m.role === 'tool')
  expect(failed).toEqual({
    role: 'tool',
    content: `${LIMITS.clearedStub}: bash bun test --bail (it failed). Run it again if you need the output.]`,
    tool_name: 'bash',
    tool_call_id: `${a.id}.0`,
  })
  expect(fine!.content).toBe(`${LIMITS.clearedStub}: grep TODO. Run it again if you need the output.]`)
  expect(fine!.content).not.toContain('\n')
})

test('ISC-105: a result that is already cleared, or no longer than its stub, is left out of the next batch', () => {
  const { entries, steps, step } = eightReads()
  const estimator = createEstimator()
  entries.push({ type: 'clear', toolEntryIds: [steps[0]!.results[0]!], at: AT })
  const small = step('A small one.', [{ target: 'src/tiny.ts', content: 'export {}' }])
  for (let i = 0; i < 4; i++) step(`More ${i}.`, [{ target: `src/more${i}.ts`, content: text(`more${i}`, 3000) }])
  const relief = planRelief(entries, TOOLS, estimator, budgetOf(14000, 2000))
  expect(relief).toEqual({ kind: 'clear', toolEntryIds: steps.slice(1).map((s) => s.results[0]!) })
  expect(relief.kind === 'clear' && relief.toolEntryIds.includes(small.results[0]!)).toBe(false)
})

test('ISC-106: when clearing is not enough, the plan is a compaction that keeps the newest stretch that fits', () => {
  const { entries, steps } = eightReads()
  const estimator = createEstimator()
  const budget = budgetOf(7000, 2000)
  const relief = planRelief(entries, TOOLS, estimator, budget)
  expect(relief).toEqual({ kind: 'compact', firstKeptId: steps[7]!.id })
  expect(estimator.estimate(tailFrom(entries, steps[7]!.id), [])).toBeLessThanOrEqual(budget.promptRoom * 0.35)
  expect(estimator.estimate(tailFrom(entries, steps[6]!.id), [])).toBeGreaterThan(budget.promptRoom * 0.35)

  const roomier = budgetOf(7600, 2000)
  expect(planRelief(entries, TOOLS, estimator, roomier)).toEqual({ kind: 'compact', firstKeptId: steps[6]!.id })
  expect(estimator.estimate(tailFrom(entries, steps[5]!.id), [])).toBeGreaterThan(roomier.promptRoom * 0.35)
})

test('ISC-106: after a compaction the request holds the summary in place of the older messages', () => {
  const { entries, steps } = eightReads()
  const estimator = createEstimator()
  const budget = budgetOf(7000, 2000)
  const relief = planRelief(entries, TOOLS, estimator, budget)
  apply(entries, relief)

  const request = projectMessages(entries)
  expect(request.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
  expect(request[1]!.content.startsWith('Earlier messages in this session were replaced by this summary')).toBe(true)
  expect(request[1]!.content).toContain(MODEL_SUMMARY)
  expect(request[2]).toMatchObject({ role: 'assistant', content: 'Reading file 7.' })
  expect(request[3]!.content).toBe(text('file7', 3000))
  expect(sent(request)).not.toContain('file3 line 0')
  expect(sent(request)).not.toContain('Reading file 6.')
  expect(estimator.estimate(request, TOOLS)).toBeLessThanOrEqual(budget.softLimit)
  expect(entry(entries, steps[0]!.id)).toBeDefined()
})

test('ISC-106: the summary request shows the older conversation with tool results cut, and asks for the fixed headings', () => {
  const s = newSession()
  s.user('Fix the failing test in src/math.ts.')
  s.step('I will read the test first.', [{ target: 'test/math.test.ts', content: `HEAD-OF-FILE\n${text('middle', 5000)}\nTAIL-OF-FILE` }])
  s.user('You changed files without running a check. Run one now.', true)
  s.step('Running the tests.', [{ name: 'bash', target: 'bun test', content: 'error: expected 4, got 5', ok: false }])
  const kept = s.step('KEPT STEP TEXT', [{ target: 'src/kept.ts', content: 'KEPT RESULT' }])
  s.entries.push({ type: 'clear', toolEntryIds: [], at: AT })

  const messages = summaryMessages(s.entries, kept.id, budgetOf(16384, 4096), createEstimator())
  expect(messages.map((m) => m.role)).toEqual(['system', 'user'])
  expect(messages.some((m) => m.role === 'assistant' && m.tool_calls)).toBe(false)
  const [system, ask] = messages.map((m) => m.content) as [string, string]
  expect(system).toContain("don't call tools")

  expect(ask).toContain('[User]\nFix the failing test in src/math.ts.')
  expect(ask).toContain('[Assistant]\nI will read the test first.\n- called read {"file_path":"test/math.test.ts"}')
  expect(ask).toContain('[Harness note]\nYou changed files without running a check.')
  expect(ask).toContain('[Result of bash bun test, failed]\nerror: expected 4, got 5')
  expect(ask).not.toContain('KEPT STEP TEXT')
  expect(ask).not.toContain('KEPT RESULT')

  const shown = ask.slice(ask.indexOf('[Result of read test/math.test.ts]'), ask.indexOf('[Harness note]'))
  expect(shown).toContain('HEAD-OF-FILE')
  expect(shown).toContain('TAIL-OF-FILE')
  expect(shown).toMatch(/\[\.\.\. \d+ characters left out \.\.\.\]/)
  expect(shown.length).toBeGreaterThan(1100)
  expect(shown.length).toBeLessThan(1400)

  const positions = SUMMARY_HEADINGS.map((h) => ask.lastIndexOf(`## ${h}\n`))
  expect(SUMMARY_HEADINGS).toEqual(['Goal', 'Constraints', 'Done', 'In progress', 'Open issues', 'Key facts', 'Next step'])
  expect(positions.every((p, i) => p > ask.indexOf('End of the record.') && (i === 0 || p > positions[i - 1]!))).toBe(true)
})

test('ISC-106: a summary request that is too long drops the oldest tool results first', () => {
  const s = newSession()
  s.user('Read everything.')
  for (let i = 0; i < 70; i++) s.step(`Reading ${i}.`, [{ target: `src/file${i}.ts`, content: text(`body${i}`, 1100) }])
  const kept = s.step('Kept.')
  const budget = budgetOf(16384, 4096)
  const estimator = createEstimator()
  const ask = summaryMessages(s.entries, kept.id, budget, estimator).at(-1)!.content
  expect(estimator.estimate(summaryMessages(s.entries, kept.id, budget, estimator), [])).toBeLessThanOrEqual(budget.promptRoom)
  expect(ask).toContain('[Result of read src/file0.ts]\n[output left out]')
  expect(ask).not.toContain('body0 line 0')
  expect(ask).toContain('body69 line 0')
  expect(ask).toContain('Reading 0.')
  expect(ask).not.toContain('The oldest part of the record was left out')
})

test('ISC-106: a later compaction carries the earlier summary into the summary request and then replaces it', () => {
  const { entries, step } = eightReads()
  const estimator = createEstimator()
  const budget = budgetOf(7000, 2000)
  apply(entries, planRelief(entries, TOOLS, estimator, budget), '## Goal\nFIRST SUMMARY')
  for (let i = 0; i < 6; i++) step(`Later step ${i}.`, [{ target: `src/later${i}.ts`, content: text(`later${i}`, 3000) }])

  const second = planRelief(entries, TOOLS, estimator, budget)
  expect(second.kind).toBe('compact')
  if (second.kind !== 'compact') return
  const ask = summaryMessages(entries, second.firstKeptId, budget, estimator).at(-1)!.content
  expect(ask).toContain('[Summary of the work before this record]\nEarlier messages in this session')
  expect(ask).toContain('FIRST SUMMARY')
  expect(ask).toContain('Later step 0.')
  expect(ask).not.toContain('Reading file 2.')

  apply(entries, second, '## Goal\nSECOND SUMMARY')
  const request = projectMessages(entries)
  expect(request.filter((m) => m.content.startsWith('Earlier messages in this session'))).toHaveLength(1)
  expect(sent(request)).toContain('SECOND SUMMARY')
  expect(sent(request)).not.toContain('FIRST SUMMARY')
  expectPaired(request)
})

test('ISC-106: when not even the newest step fits, that one step is kept whole', () => {
  const s = newSession()
  s.user('Read the three big files.')
  for (let i = 0; i < 4; i++) s.step(`Early step ${i}.`, [{ target: `src/early${i}.ts`, content: text(`early${i}`, 2500) }])
  const big = s.step('Reading all three.', [0, 1, 2].map((i) => ({ target: `src/big${i}.ts`, content: text(`big${i}`, 3000) })))
  const estimator = createEstimator()
  const budget = budgetOf(7000, 2000)
  expect(estimator.estimate(tailFrom(s.entries, big.id), [])).toBeGreaterThan(budget.promptRoom * 0.35)
  expect(planRelief(s.entries, TOOLS, estimator, budget)).toEqual({ kind: 'compact', firstKeptId: big.id })
})

test('ISC-106: when the whole conversation would fit the kept share, only the newest step or the newest user message is kept', () => {
  const s = newSession(text('very long system prompt', 12000))
  s.user('First task.')
  s.step('Step one.', [{ target: 'src/a.ts', content: text('a', 300) }])
  const last = s.step('Step two.', [{ target: 'src/b.ts', content: text('b', 300) }])
  const estimator = createEstimator()
  const budget = budgetOf(5000, 1000)
  expect(estimator.estimate(projectMessages(s.entries).slice(1), [])).toBeLessThan(budget.promptRoom * 0.35)
  expect(planRelief(s.entries, TOOLS, estimator, budget)).toEqual({ kind: 'compact', firstKeptId: last.id })

  s.step('All done.')
  const next = s.user('Second task.')
  expect(planRelief(s.entries, TOOLS, estimator, budget)).toEqual({ kind: 'compact', firstKeptId: next })
})

test('ISC-107: after a compaction every message the user typed is still in the request word for word', () => {
  const typed = [
    'Fix the failing test in src/math.ts.\n  Keep the public API as it is: do not rename `add`.\n\nUse tabs\tnot spaces, and keep "quotes" and \\backslashes\\.',
    'Also update the README, please. 日本語もそのまま。',
    'One last thing:   trailing spaces stay   ',
  ]
  const nudge = 'You changed files without running a check. Run one now.'
  const s = newSession()
  const estimator = createEstimator()
  const budget = budgetOf(7000, 2000)
  const allThere = () => {
    const request = projectMessages(s.entries)
    for (const words of typed.slice(0, said)) expect(request.some((m) => m.role === 'user' && m.content.includes(words))).toBe(true)
    return request
  }
  let said = 0
  const say = (words: string) => (said++, s.user(words))

  say(typed[0]!)
  for (let i = 0; i < 6; i++) s.step(`Turn one, step ${i}.`, [{ target: `src/one${i}.ts`, content: text(`one${i}`, 3000) }])
  s.user(nudge, true)
  s.step('First task finished.')
  say(typed[1]!)
  for (let i = 0; i < 6; i++) s.step(`Turn two, step ${i}.`, [{ target: `src/two${i}.ts`, content: text(`two${i}`, 3000) }])

  const first = planRelief(s.entries, TOOLS, estimator, budget)
  expect(first.kind).toBe('compact')
  apply(s.entries, first)
  const summary = allThere()[1]!.content
  expect(summary).toContain("## The user's own words")
  expect(summary).toContain(`Message 1:\n${typed[0]}\n\nMessage 2:\n${typed[1]}`)
  expect(summary).not.toContain(nudge)

  s.step('Second task finished.')
  say(typed[2]!)
  for (let i = 0; i < 6; i++) s.step(`Turn three, step ${i}.`, [{ target: `src/three${i}.ts`, content: text(`three${i}`, 3000) }])
  const second = planRelief(s.entries, TOOLS, estimator, budget)
  expect(second.kind).toBe('compact')
  apply(s.entries, second)
  expect(allThere().filter((m) => m.content.includes(typed[0]!))).toHaveLength(1)
})

test('ISC-107: a user message at or after the first kept entry stays its own message and is not copied into the summary', () => {
  const s = newSession()
  s.user('Before.')
  s.step('Answer.')
  const kept = s.user('From here on.')
  const summary = composeSummary(MODEL_SUMMARY, s.entries, kept, '')
  expect(summary).toContain('Message 1:\nBefore.')
  expect(summary).not.toContain('From here on.')
  s.entries.push({ type: 'compaction', summary, firstKeptId: kept, at: AT })
  expect(projectMessages(s.entries).map((m) => m.content)).toEqual(['You are a coding agent.', summary, 'From here on.'])
})

test("ISC-108: after a compaction the request carries the ledger's files and last check exactly as given", () => {
  const { entries } = eightReads()
  apply(entries, planRelief(entries, TOOLS, createEstimator(), budgetOf(7000, 2000)), MODEL_SUMMARY, FACTS)
  const summary = projectMessages(entries)[1]!.content
  expect(summary).toContain(FACTS)
  expect(summary).toContain('src/math.ts (+3 -1)')
  expect(summary).toContain('bun test (exit code 1)')
  expect(summary.indexOf("## From the harness's record")).toBeGreaterThan(summary.indexOf("## The user's own words"))
  expect(composeSummary(MODEL_SUMMARY, entries, 'u1', '  \n')).not.toContain("harness's record")
})

test('ISC-109: clearing keeps every tool call with a result that still names its call', () => {
  const { entries } = eightReads()
  const before = projectMessages(entries)
  apply(entries, planRelief(entries, TOOLS, createEstimator(), budgetOf(10000, 2000)))
  const after = projectMessages(entries)
  expectPaired(after)
  expect(after.map((m) => (m.role === 'tool' ? [m.tool_name, m.tool_call_id] : m))).toEqual(before.map((m) => (m.role === 'tool' ? [m.tool_name, m.tool_call_id] : m)))
  expect(after.filter((m) => m.role === 'tool' && m.content.startsWith(LIMITS.clearedStub))).toHaveLength(4)
})

test('ISC-109: a compaction starts at a user or assistant entry, even when a tool result alone would fit', () => {
  const s = newSession()
  s.user('Read two files.')
  for (let i = 0; i < 5; i++) s.step(`Step ${i}.`, [{ target: `src/s${i}.ts`, content: text(`s${i}`, 2500) }])
  const pair = s.step('Two at once.', [
    { target: 'src/huge.ts', content: text('huge', 6000) },
    { target: 'src/small.ts', content: text('small', 400) },
  ])
  const estimator = createEstimator()
  const budget = budgetOf(7000, 2000)
  expect(estimator.estimate(tailFrom(s.entries, pair.results[1]!), [])).toBeLessThan(budget.promptRoom * 0.35)
  const relief = planRelief(s.entries, TOOLS, estimator, budget)
  expect(relief).toEqual({ kind: 'compact', firstKeptId: pair.id })
  apply(s.entries, relief)
  expectPaired(projectMessages(s.entries))
})

for (const seed of [1, 2, 3, 4, 5]) {
  test(`ISC-109: no relief in a long session parts a tool call from its result (seed ${seed})`, () => {
    const budget = budgetOf(6000 + seed * 700, 1500)
    const seen = simulate(seed, budget, seed % 2 === 0, {
      relief: (relief, entries) => {
        if (relief.kind === 'compact') expect(['user', 'assistant']).toContain(entry(entries, relief.firstKeptId).type)
      },
      request: (request) => expectPaired(request),
    })
    expect(seen.clears + seen.compactions).toBeGreaterThan(5)
    expect(seen.compactions).toBeGreaterThan(0)
  })
}

test("ISC-110: without a model summary the compaction text is built from the harness's own record", () => {
  for (const missing of [null, '', '  \n ']) {
    const { entries } = eightReads()
    const relief = planRelief(entries, TOOLS, createEstimator(), budgetOf(7000, 2000))
    apply(entries, relief, missing, FACTS)
    const request = projectMessages(entries)
    const summary = request[1]!.content
    expect(summary.split('\n\n').slice(0, 2)).toEqual([
      'Earlier messages in this session were replaced by this summary to save context. Carry on from it.',
      "No summary could be written, so the facts below come from the harness's own record.",
    ])
    expect(summary).toContain('Message 1:\nFix the failing test in src/math.ts.')
    expect(summary).toContain(FACTS)
    expect(request.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
    expectPaired(request)
  }
  expect(composeSummary(MODEL_SUMMARY, eightReads().entries, 'a2', FACTS)).not.toContain('No summary could be written')
})

test('ISC-112: before any measurement the estimate is the characters of the request over 3.5', () => {
  const { entries } = eightReads()
  const request = projectMessages(entries)
  const chars = sizeOf(request, TOOLS)
  expect(chars).toBeGreaterThan(24000)
  expect(createEstimator().estimate(request, TOOLS)).toBe(Math.ceil(chars / 3.5))
})

test("ISC-112: after a measurement the server's count is the base, and only what was added is estimated", () => {
  const { entries, user } = eightReads()
  const estimator = createEstimator()
  const measured = projectMessages(entries)
  estimator.calibrate(measured, TOOLS, 5000)
  expect(estimator.estimate(measured, TOOLS)).toBe(5000)

  user('And now the README.')
  const grown = projectMessages(entries)
  const added = JSON.stringify(grown.at(-1)).length
  expect(estimator.estimate(grown, TOOLS)).toBe(5000 + Math.ceil((added / 3.5) * 1.2))
  expect(estimator.estimate(grown, TOOLS)).not.toBe(createEstimator().estimate(grown, TOOLS))

  const again = [...grown, grown.at(-1)!]
  expect(estimator.estimate(again, TOOLS)).toBe(5000 + Math.ceil(((2 * added) / 3.5) * 1.2))

  estimator.calibrate(grown, TOOLS, 5033)
  expect(estimator.estimate(grown, TOOLS)).toBe(5033)
})

test('ISC-112: when measured messages are cleared, what is left keeps its measured rate', () => {
  const { entries, steps } = eightReads()
  const estimator = createEstimator()
  const measured = projectMessages(entries)
  const chars = sizeOf(measured, TOOLS)
  estimator.calibrate(measured, TOOLS, 6000)

  entries.push({ type: 'clear', toolEntryIds: [steps[0]!.results[0]!], at: AT })
  const cleared = projectMessages(entries)
  const gone = JSON.stringify(measured[3]).length
  const stub = JSON.stringify(cleared[3]).length
  expect(measured[3]!.role).toBe('tool')
  expect(estimator.estimate(cleared, TOOLS)).toBe(Math.ceil((6000 * (chars - gone)) / chars + (stub / 3.5) * 1.2))
  expect(estimator.estimate(cleared, TOOLS)).toBeLessThan(6000 - 600)
})

test("ISC-112: a count the prompt can't have is not taken as the base", () => {
  const { entries } = eightReads()
  const request = projectMessages(entries)
  const chars = sizeOf(request, TOOLS)
  const estimator = createEstimator()
  for (const bogus of [57, 0, -1, Number.NaN, Math.floor(chars / 8) - 1]) {
    estimator.calibrate(request, TOOLS, bogus)
    expect(estimator.estimate(request, TOOLS)).toBe(Math.ceil(chars / 3.5))
  }
  estimator.calibrate(request, TOOLS, Math.ceil(chars / 8))
  expect(estimator.estimate(request, TOOLS)).toBe(Math.ceil(chars / 8))
  estimator.calibrate(request, TOOLS, 57)
  expect(estimator.estimate(request, TOOLS)).toBe(Math.ceil(chars / 8))
})
