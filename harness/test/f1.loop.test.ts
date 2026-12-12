import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runTurn } from '../src/agent/loop.ts'
import { openSession, type Connection } from '../src/app/wire.ts'
import { defaultConfig } from '../src/config.ts'
import { createFixtureProvider } from '../src/provider/fixture.ts'
import { editTool } from '../src/tools/edit.ts'
import { globTool } from '../src/tools/glob.ts'
import { grepTool } from '../src/tools/grep.ts'
import { readTool } from '../src/tools/read.ts'
import { todoTool } from '../src/tools/todo.ts'
import { writeTool } from '../src/tools/write.ts'
import type { Approver, ChatRequest, Config, Entry, FixtureScript, FixtureStep, LoopEvent, ToolCall, ToolDef, ToolOutcome } from '../src/types.ts'

const made: string[] = []
const realpathOf = (path: string): string => realpathSync(path)
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const calls = (...list: [string, Record<string, unknown>][]): FixtureStep => ({ reply: { toolCalls: list.map(([name, args]) => ({ name, arguments: args })) } })
const say = (text: string, reason: 'stop' | 'length' = 'stop'): FixtureStep => ({ reply: { text, reason } })

interface Stub {
  name: string
  readOnly: boolean
  ms?: number
  ok?: boolean
  log?: string[]
}

// A tool that only records that it ran, optionally slowly.
function stub(opts: Stub): ToolDef {
  let running = 0
  return {
    schema: { name: opts.name, description: opts.name, parameters: { type: 'object', properties: { n: { type: 'integer', description: 'a number' }, flag: { type: 'boolean', description: 'a flag' } }, required: [] } },
    readOnly: opts.readOnly,
    target: (args) => JSON.stringify(args),
    async plan(args) {
      return {
        permission: null,
        async run(): Promise<ToolOutcome> {
          running++
          opts.log?.push(`${opts.name}:start:${running}:${JSON.stringify(args)}`)
          await new Promise((done) => setTimeout(done, opts.ms ?? 0))
          opts.log?.push(`${opts.name}:end`)
          running--
          return { ok: opts.ok ?? true, content: `ran ${opts.name} ${JSON.stringify(args)}`, display: { target: '', summary: 'ran' } }
        },
      }
    },
  }
}

function checkTool(): ToolDef {
  return {
    schema: { name: 'bash', description: 'run', parameters: { type: 'object', properties: { command: { type: 'string', description: 'the command' } }, required: ['command'] } },
    readOnly: false,
    target: (args) => String(args.command),
    async plan(args, ctx) {
      const command = String(args.command)
      return {
        permission: { kind: 'bash', tool: 'bash', target: command, preview: command, risk: 'normal', grantKey: 'bash:echo' },
        async run() {
          ctx.ledger.noteCommand({ command, exitCode: 0, timedOut: false, lastLine: 'ok', step: ctx.step, readOnly: false })
          return { ok: true, content: 'exit 0', display: { target: command, summary: 'exit 0' } }
        },
      }
    },
  }
}

interface Rig {
  config?: Partial<Config>
  extra?: ToolDef[]
  approver?: Approver | null
  interactive?: boolean
  files?: Record<string, string>
}

async function go(script: FixtureScript | ((req: ChatRequest, index: number) => FixtureStep), rig: Rig = {}, text = 'do it', signal = new AbortController().signal) {
  const ws = mkdtempSync(join(tmpdir(), 'asterow-loop-'))
  const home = mkdtempSync(join(tmpdir(), 'asterow-loop-home-'))
  made.push(ws, home)
  for (const [name, body] of Object.entries(rig.files ?? {})) writeFileSync(join(ws, name), body)
  const config: Config = { ...defaultConfig({ ASTEROW_HOME: home }), sandbox: false, mode: 'auto', retryBaseMs: 1, ...rig.config }
  const provider = createFixtureProvider(script)
  const tools = new Map([readTool, globTool, grepTool, editTool, writeTool, todoTool, checkTool(), ...(rig.extra ?? [])].map((tool) => [tool.schema.name, tool] as const))
  const conn: Connection = { config, provider, model: 'test-model', standIn: false, entry: null, tools, schemas: [...tools.values()].map((tool) => tool.schema), web: null }
  const events: LoopEvent[] = []
  const opened = await openSession(conn, {
    cwd: ws,
    resume: null,
    interactive: rig.interactive ?? false,
    ui: { handle: (event) => void events.push(event) },
    approver: rig.approver ?? null,
  })
  const report = await runTurn(opened.deps, text, signal)
  const entries: readonly Entry[] = opened.store.entries()
  const results = entries.filter((entry) => entry.type === 'tool')
  return { report, entries, results, events, requests: provider.requests, ws, opened }
}

const synthetics = (entries: readonly Entry[]) => entries.flatMap((entry) => (entry.type === 'user' && entry.synthetic ? [entry.text] : []))

test('ISC-12: after a tool call the next request carries a tool message with the tool name and its output', async () => {
  const run = await go({ steps: [calls(['read', { file_path: 'a.txt' }]), say('done')] }, { files: { 'a.txt': 'alpha\n' } })
  const sent = run.requests[1]!.messages.filter((message) => message.role === 'tool')
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({ role: 'tool', tool_name: 'read' })
  expect(sent[0]!.content).toContain('alpha')
})

test('ISC-13: a turn ends when a reply holds no tool call', async () => {
  const run = await go({ steps: [say('Nothing to change.')] })
  expect(run.requests).toHaveLength(1)
  expect(run.report.outcome).toBe('done')
  expect(run.events.some((event) => event.type === 'answer' && event.text === 'Nothing to change.')).toBe(true)
})

test('ISC-14: reaching maxSteps sends one wrap-up request and ends as step-limit', async () => {
  const run = await go(
    { steps: [calls(['read', { file_path: 'a.txt' }]), calls(['read', { file_path: 'b.txt' }]), say('Stopped early; a.txt and b.txt were read.')] },
    { config: { maxSteps: 2 }, files: { 'a.txt': 'a', 'b.txt': 'b' } },
  )
  expect(run.report.outcome).toBe('step-limit')
  expect(run.requests).toHaveLength(3)
  expect(synthetics(run.entries)).toHaveLength(1)
  expect(run.requests[2]!.messages.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining("Don't call any more tools") })
})

test('ISC-15: an unknown tool name returns an error result that lists the offered tools', async () => {
  const run = await go({ steps: [calls(['teleport', { to: 'mars' }]), say('ok')] })
  expect(run.results[0]!.ok).toBe(false)
  expect(run.results[0]!.content).toContain('There is no tool called "teleport"')
  expect(run.results[0]!.content).toContain('read')
  expect(run.results[0]!.content).toContain('bash')
})

test('ISC-16: a missing required argument is an error naming it, and the tool does not run', async () => {
  const log: string[] = []
  const tool = stub({ name: 'probe', readOnly: true, log })
  tool.schema.parameters.required = ['n']
  const run = await go({ steps: [calls(['probe', {}]), say('ok')] }, { extra: [tool] })
  expect(run.results[0]!.ok).toBe(false)
  expect(run.results[0]!.content).toContain('"n"')
  expect(log).toEqual([])
})

test('ISC-17: string arguments are coerced to the schema type before the tool runs', async () => {
  const log: string[] = []
  const run = await go({ steps: [calls(['probe', { n: '20', flag: 'true' }]), say('ok')] }, { extra: [stub({ name: 'probe', readOnly: true, log })] })
  expect(run.results[0]!.ok).toBe(true)
  expect(log[0]).toBe('probe:start:1:{"n":20,"flag":true}')
})

test('ISC-18: known argument aliases map to the schema names', async () => {
  const run = await go({ steps: [calls(['read', { path: 'a.txt' }]), say('ok')] }, { files: { 'a.txt': 'alpha\n' } })
  expect(run.results[0]!.ok).toBe(true)
  expect(run.results[0]!.content).toContain('alpha')
})

test('ISC-19: a reply that is only one tool call block or one bare JSON call is run as that call', async () => {
  const block = '<tool_call>{"name":"read","arguments":{"file_path":"a.txt"}}</tool_call>'
  const bare = '{"name": "read", "arguments": {"file_path": "a.txt"}}'
  for (const text of [block, bare]) {
    const run = await go({ steps: [say(text), say('read it')] }, { files: { 'a.txt': 'alpha\n' } })
    expect(run.results).toHaveLength(1)
    expect(run.results[0]!.content).toContain('alpha')
    const reply = run.entries.find((entry) => entry.type === 'assistant')
    expect(reply).toMatchObject({ text: '', toolCalls: [{ name: 'read' }] })
  }
})

test('ISC-20: tool-call-shaped text inside a longer reply or a code fence is never run', async () => {
  const json = '{"name":"write","arguments":{"file_path":"pwned.txt","content":"x"}}'
  const texts = [`Here is the call: <tool_call>${json}</tool_call> and that is all.`, `\`\`\`json\n${json}\n\`\`\``, `I'd call ${json} if allowed.`, `<tool_call>${json}</tool_call> then <tool_call>${json}</tool_call>`]
  for (const text of texts) {
    const run = await go({ steps: [say(text)] })
    expect(run.results).toHaveLength(0)
    expect(existsSync(join(run.ws, 'pwned.txt'))).toBe(false)
    expect(run.report.outcome).toBe('done')
  }
})

test('ISC-21: the third identical consecutive call is answered without being run', async () => {
  const log: string[] = []
  const same = calls(['probe', { n: 1 }])
  const run = await go({ steps: [same, same, same, say('ok')] }, { extra: [stub({ name: 'probe', readOnly: true, log })] })
  expect(log.filter((line) => line.includes(':start:'))).toHaveLength(2)
  expect(run.results[2]!.ok).toBe(false)
  expect(run.results[2]!.content).toContain('Change your approach')
  expect(run.report.outcome).toBe('done')
})

test('ISC-22: the fifth identical consecutive call ends the turn as stuck', async () => {
  const log: string[] = []
  const same = calls(['probe', { n: 1 }])
  const run = await go({ steps: [same, same, same, same, same, say('unreachable')] }, { extra: [stub({ name: 'probe', readOnly: true, log })] })
  expect(run.report.outcome).toBe('stuck')
  expect(run.requests).toHaveLength(5)
  expect(run.results).toHaveLength(5)
})

test('ISC-23: an empty reply gets one corrective message', async () => {
  const run = await go({ steps: [say(''), say('Here is the answer.')] })
  expect(run.report.outcome).toBe('done')
  expect(synthetics(run.entries)).toEqual(['Your last reply was empty. Reply with your answer, or call a tool.'])
  expect(run.requests[1]!.messages.at(-1)).toMatchObject({ role: 'user' })
})

test('ISC-163: a second empty reply in a row ends the turn as an error', async () => {
  const run = await go({ steps: [say(''), say(''), say('unreachable')] })
  expect(run.report.outcome).toBe('error')
  expect(run.requests).toHaveLength(2)
  expect(run.events.some((event) => event.type === 'error')).toBe(true)
})

test('ISC-24: a reply cut at the output limit gets a smaller-step message, at most twice per turn', async () => {
  const run = await go({ steps: [say('part one', 'length'), say('part two', 'length'), say('part three', 'length'), say('unreachable')] })
  expect(synthetics(run.entries).filter((text) => text.includes('cut off'))).toHaveLength(2)
  expect(run.requests).toHaveLength(3)
  expect(run.report.outcome).toBe('done')
})

test('ISC-25: files changed with no command after them get one check-before-done message', async () => {
  const run = await go({ steps: [calls(['write', { file_path: 'new.txt', content: 'hi\n' }]), say('I made the file.'), say('I made the file, and I ran nothing.')] })
  const nudges = synthetics(run.entries).filter((text) => text.includes("haven't run a check"))
  expect(nudges).toHaveLength(1)
  expect(run.requests).toHaveLength(3)
  const quiet = await go({ steps: [calls(['write', { file_path: 'new.txt', content: 'hi\n' }]), calls(['bash', { command: 'bun test' }]), say('Made it and checked it.')] })
  expect(synthetics(quiet.entries)).toHaveLength(0)
  expect(quiet.report.check.status).toBe('passed')
})

test('ISC-26: the check-before-done message is sent at most once per turn', async () => {
  const run = await go({ steps: [calls(['write', { file_path: 'a.txt', content: '1\n' }]), say('first answer'), calls(['write', { file_path: 'b.txt', content: '2\n' }]), say('second answer')] })
  expect(synthetics(run.entries).filter((text) => text.includes("haven't run a check"))).toHaveLength(1)
  expect(run.report.outcome).toBe('done')
  expect(run.report.check.status).toBe('none')
})

test('ISC-27: after a state-changing call fails, the rest of that message is skipped', async () => {
  const run = await go({ steps: [calls(['edit', { file_path: 'missing.txt', old_string: 'a', new_string: 'b' }], ['write', { file_path: 'later.txt', content: 'x\n' }]), say('ok')] })
  expect(run.results).toHaveLength(2)
  expect(run.results[0]!.ok).toBe(false)
  expect(run.results[1]!.content).toContain('Skipped')
  expect(existsSync(join(run.ws, 'later.txt'))).toBe(false)
})

test('ISC-28: consecutive read-only calls in one message run together, four at a time at most', async () => {
  const log: string[] = []
  const probe = stub({ name: 'probe', readOnly: true, ms: 60, log })
  const run = await go({ steps: [calls(...[1, 2, 3, 4, 5, 6].map((n): [string, Record<string, unknown>] => ['probe', { n }])), say('ok')] }, { extra: [probe] })
  const widest = Math.max(...log.filter((line) => line.includes(':start:')).map((line) => Number(line.split(':')[2])))
  expect(widest).toBe(4)
  expect(run.results).toHaveLength(6)
})

test('ISC-29: state-changing calls in one message run one at a time, in order', async () => {
  const log: string[] = []
  const change = stub({ name: 'change', readOnly: false, ms: 20, log })
  await go({ steps: [calls(['change', { n: 1 }], ['change', { n: 2 }], ['change', { n: 3 }]), calls(['bash', { command: 'echo' }]), say('ok')] }, { extra: [change] })
  expect(log).toEqual(['change:start:1:{"n":1}', 'change:end', 'change:start:1:{"n":2}', 'change:end', 'change:start:1:{"n":3}', 'change:end'])
})

test('ISC-30: tool results come back in the order of the calls, whatever finished first', async () => {
  const slow = stub({ name: 'slow', readOnly: true, ms: 80 })
  const fast = stub({ name: 'fast', readOnly: true, ms: 1 })
  const run = await go({ steps: [calls(['slow', {}], ['fast', {}]), say('ok')] }, { extra: [slow, fast] })
  expect(run.results.map((result) => result.name)).toEqual(['slow', 'fast'])
  expect(run.requests[1]!.messages.filter((message) => message.role === 'tool').map((message) => (message.role === 'tool' ? message.tool_name : ''))).toEqual(['slow', 'fast'])
})

test('ISC-31: each request begins with every byte of the one before', async () => {
  const run = await go(
    { steps: [calls(['read', { file_path: 'a.txt' }]), calls(['glob', { pattern: '*.txt' }]), calls(['write', { file_path: 'c.txt', content: 'c\n' }], ['bash', { command: 'echo' }]), say('done')] },
    { files: { 'a.txt': 'alpha\n' } },
  )
  expect(run.requests).toHaveLength(4)
  for (let i = 1; i < run.requests.length; i++) {
    const before = run.requests[i - 1]!
    const now = run.requests[i]!
    expect(JSON.stringify(now.tools)).toBe(JSON.stringify(before.tools))
    expect(JSON.stringify(now.messages.slice(0, before.messages.length))).toBe(JSON.stringify(before.messages))
  }
})

test('ISC-74: a refused edit in ask mode reaches the model with the user\'s reason', async () => {
  const approver: Approver = { ask: async () => ({ answer: 'no', reason: 'put it in notes.txt instead' }) }
  const run = await go({ steps: [calls(['write', { file_path: 'a.txt', content: 'x\n' }]), say('ok')] }, { config: { mode: 'ask' }, interactive: true, approver })
  expect(run.results[0]!.ok).toBe(false)
  expect(run.results[0]!.content).toContain('put it in notes.txt instead')
  expect(existsSync(join(run.ws, 'a.txt'))).toBe(false)
})

test('ISC-75: answering always to an edit lets later edits in the session run without asking', async () => {
  let asked = 0
  const approver: Approver = { ask: async () => (asked++, { answer: 'always' }) }
  const run = await go({ steps: [calls(['write', { file_path: 'a.txt', content: '1\n' }]), calls(['write', { file_path: 'b.txt', content: '2\n' }]), say('ok')] }, { config: { mode: 'ask' }, interactive: true, approver })
  expect(asked).toBe(1)
  expect(existsSync(join(run.ws, 'a.txt'))).toBe(true)
  expect(existsSync(join(run.ws, 'b.txt'))).toBe(true)
})

test('ISC-86: headless, a call that would ask is refused with the flag that would allow it', async () => {
  const run = await go({ steps: [calls(['write', { file_path: 'a.txt', content: '1\n' }]), say('ok')] }, { config: { mode: 'ask' }, interactive: false })
  expect(run.results[0]!.ok).toBe(false)
  expect(run.results[0]!.content).toContain('--mode')
  expect(existsSync(join(run.ws, 'a.txt'))).toBe(false)
})

test('ISC-103: cancelling mid-turn records cancelled and leaves no tool call without a result', async () => {
  const abort = new AbortController()
  const waits: ToolDef = {
    ...stub({ name: 'waits', readOnly: false }),
    async plan(_args, ctx) {
      return {
        permission: null,
        async run() {
          abort.abort()
          await new Promise((done) => setTimeout(done, 20))
          return { ok: true, content: ctx.signal.aborted ? 'interrupted' : 'finished', display: { target: '', summary: 'interrupted' } }
        },
      }
    },
  }
  const run = await go({ steps: [calls(['waits', {}], ['write', { file_path: 'a.txt', content: '1\n' }]), say('unreachable')] }, { extra: [waits] }, 'go', abort.signal)
  expect(run.report.outcome).toBe('cancelled')
  const asked = run.entries.flatMap((entry) => (entry.type === 'assistant' ? entry.toolCalls : [])).map((call: ToolCall) => call.id)
  expect(run.results.map((result) => result.callId).sort()).toEqual([...asked].sort())
  expect(run.results[1]!.content).toContain('Cancelled by the user')
  expect(run.entries.at(-1)).toMatchObject({ type: 'turn_end', outcome: 'cancelled' })
  expect(existsSync(join(run.ws, 'a.txt'))).toBe(false)

  const early = new AbortController()
  const stalled = go({ steps: [{ stall: true }] }, {}, 'go', early.signal)
  setTimeout(() => early.abort(), 30)
  expect((await stalled).report.outcome).toBe('cancelled')
})

test('ISC-111: a second compaction within three steps ends the turn with a budget message', async () => {
  const script = (req: ChatRequest): FixtureStep => (req.tools.length === 0 ? say('## Goal\nsummary') : say('unreachable'))
  const run = await go(script, { config: { contextTokens: 1600, outputTokens: 400 } })
  expect(run.report.outcome).toBe('error')
  expect(run.report.message).toContain("doesn't fit the context budget")
  expect(run.entries.filter((entry) => entry.type === 'compaction')).toHaveLength(1)
})

test('ISC-121: when the retries run out the turn ends as an error naming the cause and the next step', async () => {
  const down: FixtureStep = { error: { kind: 'transient', message: 'Docker Model Runner answered with HTTP 503 (busy).' } }
  const run = await go({ steps: [down, down, down, down, say('unreachable')] }, { config: { retries: 3 } })
  expect(run.report.outcome).toBe('error')
  expect(run.requests).toHaveLength(4)
  expect(run.report.message).toContain('HTTP 503')
  expect(run.report.message).toContain('Try again')
  expect(run.events.some((event) => event.type === 'error' && event.hint !== '')).toBe(true)
})

test('ISC-125: a context-overflow error triggers one compaction and one retry', async () => {
  const script = (req: ChatRequest, index: number): FixtureStep => {
    if (req.tools.length === 0) return say('## Goal\nsummary')
    if (index === 0) return calls(['read', { file_path: 'a.txt' }])
    if (index === 1) return { error: { kind: 'overflow', message: 'The prompt is longer than the context window.' } }
    return say('Done after the summary.')
  }
  const run = await go(script, { files: { 'a.txt': 'alpha\n' } })
  expect(run.report.outcome).toBe('done')
  expect(run.entries.filter((entry) => entry.type === 'compaction')).toHaveLength(1)
  expect(run.requests.filter((req) => req.tools.length > 0)).toHaveLength(3)
  expect(run.requests.at(-1)!.messages.some((message) => message.role === 'user' && message.content.includes('summary'))).toBe(true)
})

test('ISC-101: two folders never share a session id, even when both sessions start in the same millisecond', async () => {
  const { createSession, loadSession } = await import('../src/session/store.ts')
  const home = mkdtempSync(join(tmpdir(), 'asterow-ids-home-'))
  const one = mkdtempSync(join(tmpdir(), 'asterow-ids-one-'))
  const two = mkdtempSync(join(tmpdir(), 'asterow-ids-two-'))
  made.push(home, one, two)
  const real = Date.now
  Date.now = () => 1_800_000_000_000
  try {
    const first = createSession(home, one, { model: 'm', system: 's', tools: [] })
    const second = createSession(home, two, { model: 'm', system: 's', tools: [] })
    expect(second.id).not.toBe(first.id)
    expect(() => loadSession(home, two, first.id)).toThrow(realpathOf(one))
  } finally {
    Date.now = real
  }
})
