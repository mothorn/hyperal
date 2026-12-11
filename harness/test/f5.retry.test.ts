import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig } from '../src/config.ts'
import { createFixtureProvider, loadFixture } from '../src/provider/fixture.ts'
import { HINTS, collectReply, sleep } from '../src/provider/retry.ts'
import { ProviderError } from '../src/types.ts'
import type { ChatRequest, FixtureScript, FixtureStep, Provider, ProviderErrorKind, ProviderEvent, RetryInfo } from '../src/types.ts'

const request = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M',
  messages: [{ role: 'user', content: 'hi' }],
  tools: [],
  think: false,
  numCtx: 16384,
  numPredict: 4096,
  temperature: 0.2,
  keepAlive: '30m',
  ...over,
})

const live = () => new AbortController().signal
const fails = (kind: ProviderErrorKind, message = `scripted ${kind}`): FixtureStep => ({ error: { kind, message } })
const says = (text: string): FixtureStep => ({ reply: { text } })

// Stands in for the real wait: records what was asked for and returns at once.
function recorder() {
  const waits: number[] = []
  const retries: RetryInfo[] = []
  return {
    waits,
    retries,
    opts: {
      retries: 3,
      baseDelayMs: 1000,
      sleep: async (ms: number) => void waits.push(ms),
      onRetry: (info: RetryInfo) => void retries.push(info),
    },
  }
}

async function thrown(run: Promise<unknown>): Promise<Error> {
  try {
    await run
  } catch (err) {
    if (err instanceof Error) return err
    throw err
  }
  throw new Error('expected a rejection, and the call resolved')
}

function withDone(events: ProviderEvent[]): ProviderEvent[] {
  return [...events, { type: 'done', reason: 'stop', promptTokens: null, outputTokens: null }]
}

function providerOf(chat: Provider['chat']): Provider {
  return { id: 'inline', chat, listModels: async () => [], describeModel: async (name) => ({ name, sizeBytes: 0, contextLength: null, capabilities: [] }) }
}

test('ISC-120: a failing request is retried up to three more times with growing waits', async () => {
  const provider = createFixtureProvider({ steps: [fails('transient', 'first'), fails('transient', 'second'), fails('transient', 'third'), says('made it')] })
  const rec = recorder()
  const reply = await collectReply(provider, request(), live(), rec.opts)
  expect(reply.text).toBe('made it')
  expect(provider.requests).toHaveLength(4)
  expect(rec.waits).toEqual([1000, 2000, 4000])
  expect(rec.retries.map((r) => [r.attempt, r.waitMs, r.error.kind, r.error.message])).toEqual([
    [1, 1000, 'transient', 'first'],
    [2, 2000, 'transient', 'second'],
    [3, 4000, 'transient', 'third'],
  ])
})

test('ISC-120: after three retries the last failure is thrown and nothing more is sent', async () => {
  const provider = createFixtureProvider({ steps: ['one', 'two', 'three', 'four', 'five'].map((m) => fails('transient', m)) })
  const rec = recorder()
  const err = await thrown(collectReply(provider, request(), live(), rec.opts))
  expect(err).toBeInstanceOf(ProviderError)
  expect(err.message).toBe('four')
  expect(provider.requests).toHaveLength(4)
  expect(rec.waits).toEqual([1000, 2000, 4000])
})

test('ISC-120: an unreachable server is retried like a transient failure', async () => {
  const provider = createFixtureProvider({ steps: [fails('unreachable'), says('back')] })
  const rec = recorder()
  expect((await collectReply(provider, request(), live(), rec.opts)).text).toBe('back')
  expect(rec.retries.map((r) => r.error.kind)).toEqual(['unreachable'])
})

test('ISC-120: the wait doubles from the base and stops growing at 30 s', async () => {
  const provider = createFixtureProvider(() => fails('transient'))
  const rec = recorder()
  await thrown(collectReply(provider, request(), live(), { ...rec.opts, retries: 6, baseDelayMs: 4000 }))
  expect(rec.waits).toEqual([4000, 8000, 16000, 30000, 30000, 30000])
  expect(provider.requests).toHaveLength(7)
})

test('ISC-120: without an injected sleep the waits are real', async () => {
  const provider = createFixtureProvider({ steps: [fails('transient'), fails('transient'), says('ok')] })
  const started = performance.now()
  const reply = await collectReply(provider, request(), live(), { retries: 3, baseDelayMs: 40 })
  expect(reply.text).toBe('ok')
  expect(performance.now() - started).toBeGreaterThanOrEqual(115)
})

test('ISC-120: zero retries means one attempt', async () => {
  const provider = createFixtureProvider({ steps: [fails('transient'), says('never')] })
  const rec = recorder()
  await thrown(collectReply(provider, request(), live(), { ...rec.opts, retries: 0 }))
  expect(provider.requests).toHaveLength(1)
  expect(rec.waits).toEqual([])
})

test('ISC-122: a model-not-found failure is thrown on the first attempt', async () => {
  const provider = createFixtureProvider({ steps: [fails('model-not-found', 'no such model'), says('never')] })
  const rec = recorder()
  const err = await thrown(collectReply(provider, request(), live(), rec.opts))
  expect(err).toMatchObject({ kind: 'model-not-found', message: 'no such model' })
  expect(provider.requests).toHaveLength(1)
  expect(rec.retries).toEqual([])
})

test('a fatal or an overflow failure is thrown on the first attempt', async () => {
  for (const kind of ['fatal', 'overflow'] as const) {
    const provider = createFixtureProvider({ steps: [fails(kind), says('never')] })
    const rec = recorder()
    expect(await thrown(collectReply(provider, request(), live(), rec.opts))).toMatchObject({ kind })
    expect(provider.requests).toHaveLength(1)
    expect(rec.waits).toEqual([])
  }
})

test('an error that is not a provider failure is thrown as it is', async () => {
  const bug = new TypeError('a bug in the caller')
  let calls = 0
  const provider = providerOf(async function* () {
    calls++
    throw bug
  })
  expect(await thrown(collectReply(provider, request(), live(), recorder().opts))).toBe(bug)
  expect(calls).toBe(1)
})

test('the reply gathers text, thinking, tool calls and the counts, and every event reaches onEvent in order', async () => {
  const provider = createFixtureProvider({
    steps: [
      {
        reply: {
          thinking: 'look first',
          text: 'Reading it.',
          toolCalls: [
            { id: 'call_ps58lvv5', name: 'read', arguments: { file_path: 'src/main.py' } },
            { name: 'grep', arguments: { pattern: 'TODO' } },
          ],
          reason: 'length',
          promptTokens: 367,
          outputTokens: 52,
        },
      },
    ],
  })
  const seen: ProviderEvent[] = []
  const reply = await collectReply(provider, request(), live(), { retries: 0, baseDelayMs: 1, onEvent: (e) => void seen.push(e) })
  expect(reply).toEqual({
    text: 'Reading it.',
    thinking: 'look first',
    toolCalls: [
      { id: 'call_ps58lvv5', name: 'read', arguments: { file_path: 'src/main.py' } },
      { id: 'call_1_2', name: 'grep', arguments: { pattern: 'TODO' } },
    ],
    reason: 'length',
    promptTokens: 367,
    outputTokens: 52,
  })
  expect(seen.map((e) => e.type)).toEqual(['thinking', 'text', 'tool_call', 'tool_call', 'done'])
})

test('what a failed attempt streamed is not part of the reply', async () => {
  let calls = 0
  const provider = providerOf(async function* () {
    calls++
    yield { type: 'text', delta: 'par' }
    yield { type: 'tool_call', call: { id: `c${calls}`, name: 'read', arguments: {} } }
    if (calls === 1) throw new ProviderError('transient', 'cut', HINTS.transient)
    yield { type: 'text', delta: 'tial' }
    yield* withDone([])
  })
  const order: string[] = []
  const reply = await collectReply(provider, request(), live(), {
    retries: 3,
    baseDelayMs: 1,
    sleep: async () => {},
    onEvent: (e) => void order.push(e.type === 'text' ? e.delta : e.type),
    onRetry: () => void order.push('RETRY'),
  })
  expect(reply.text).toBe('partial')
  expect(reply.toolCalls.map((c) => c.id)).toEqual(['c2'])
  expect(order).toEqual(['par', 'tool_call', 'RETRY', 'par', 'tool_call', 'tial', 'done'])
})

test('a stream that ends without a done event is a transient failure', async () => {
  let calls = 0
  const provider = providerOf(async function* () {
    calls++
    yield { type: 'text', delta: 'half' }
  })
  const rec = recorder()
  const err = await thrown(collectReply(provider, request(), live(), { ...rec.opts, retries: 2 }))
  expect(err).toMatchObject({ kind: 'transient' })
  expect(calls).toBe(3)
})

test('a signal that is already aborted rejects with AbortError and sends nothing', async () => {
  const provider = createFixtureProvider({ steps: [says('never')] })
  const err = await thrown(collectReply(provider, request(), AbortSignal.abort(), recorder().opts))
  expect(err.name).toBe('AbortError')
  expect(provider.requests).toHaveLength(0)
})

test('an abort while the model is silent rejects with AbortError', async () => {
  const provider = createFixtureProvider({ steps: [{ stall: true }, says('never')] })
  const ctl = new AbortController()
  const rec = recorder()
  const started = performance.now()
  setTimeout(() => ctl.abort(), 40)
  const err = await thrown(collectReply(provider, request(), ctl.signal, rec.opts))
  expect(err.name).toBe('AbortError')
  expect(performance.now() - started).toBeLessThan(2000)
  expect(provider.requests).toHaveLength(1)
  expect(rec.retries).toEqual([])
})

test('an abort during the wait rejects with AbortError and ends the retries', async () => {
  const provider = createFixtureProvider({ steps: [fails('transient'), says('never')] })
  const ctl = new AbortController()
  const started = performance.now()
  setTimeout(() => ctl.abort(), 40)
  const err = await thrown(collectReply(provider, request(), ctl.signal, { retries: 3, baseDelayMs: 20_000 }))
  expect(err.name).toBe('AbortError')
  expect(performance.now() - started).toBeLessThan(2000)
  expect(provider.requests).toHaveLength(1)
})

test('a failure that arrives once the signal is aborted is reported as the abort, with no retry', async () => {
  const ctl = new AbortController()
  const provider = providerOf(async function* () {
    ctl.abort()
    throw new ProviderError('transient', 'the connection dropped', HINTS.transient)
  })
  const rec = recorder()
  expect((await thrown(collectReply(provider, request(), ctl.signal, rec.opts))).name).toBe('AbortError')
  expect(rec.retries).toEqual([])
})

test('an abort is honoured even when an injected sleep ignores it', async () => {
  const provider = createFixtureProvider({ steps: [fails('transient'), says('never')] })
  const ctl = new AbortController()
  const err = await thrown(collectReply(provider, request(), ctl.signal, { retries: 3, baseDelayMs: 1, sleep: async () => ctl.abort() }))
  expect(err.name).toBe('AbortError')
  expect(provider.requests).toHaveLength(1)
})

test('sleep resolves after its time and rejects at once when aborted', async () => {
  const started = performance.now()
  await sleep(30, live())
  expect(performance.now() - started).toBeGreaterThanOrEqual(28)
  const ctl = new AbortController()
  setTimeout(() => ctl.abort(), 20)
  const again = performance.now()
  expect((await thrown(sleep(20_000, ctl.signal))).name).toBe('AbortError')
  expect(performance.now() - again).toBeLessThan(2000)
  expect((await thrown(sleep(20_000, AbortSignal.abort()))).name).toBe('AbortError')
})

test('fixture: each chat call takes the next step and records the request as it was sent', async () => {
  const provider = createFixtureProvider({ steps: [says('one'), says('two')] })
  const req = request()
  const first = await collectReply(provider, req, live(), recorder().opts)
  req.messages.push({ role: 'assistant', content: first.text }, { role: 'user', content: 'more' })
  const second = await collectReply(provider, req, live(), recorder().opts)
  expect([first.text, second.text]).toEqual(['one', 'two'])
  expect(first).toMatchObject({ thinking: '', toolCalls: [], reason: 'stop', promptTokens: null, outputTokens: null })
  expect(provider.requests.map((r) => r.messages.length)).toEqual([1, 3])
  expect(provider.requests[0]).toEqual(request())
})

test('fixture: when the steps run out the request fails as fatal, naming the request', async () => {
  const provider = createFixtureProvider({ steps: [says('only')] })
  await collectReply(provider, request(), live(), recorder().opts)
  const rec = recorder()
  const err = await thrown(collectReply(provider, request(), live(), rec.opts))
  expect(err).toMatchObject({ kind: 'fatal' })
  expect(err.message).toContain('request 2')
  expect(rec.retries).toEqual([])
})

test('fixture: a scripted error carries the hint for its kind', async () => {
  for (const kind of ['transient', 'overflow', 'model-not-found', 'unreachable', 'fatal'] as const) {
    const provider = createFixtureProvider({ steps: [fails(kind, 'What happened.')] })
    const err = await thrown(collectReply(provider, request(), live(), { retries: 0, baseDelayMs: 1 }))
    expect(err).toMatchObject({ kind, message: 'What happened.', hint: HINTS[kind] })
  }
})

test('fixture: a function script gets the request and its index', async () => {
  const provider = createFixtureProvider((req, index) => says(`${index}:${req.messages.length}:${req.model}`))
  const a = await collectReply(provider, request(), live(), recorder().opts)
  const b = await collectReply(provider, request({ model: 'other:1b', messages: [] }), live(), recorder().opts)
  expect([a.text, b.text]).toEqual(['0:1:hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M', '1:0:other:1b'])
})

test('fixture: tool call arguments are fresh objects on every reply', async () => {
  const args = { file_path: 'a.ts', limit: '20' }
  const provider = createFixtureProvider(() => ({ reply: { toolCalls: [{ name: 'read', arguments: args }] } }))
  const first = await collectReply(provider, request(), live(), recorder().opts)
  first.toolCalls[0]!.arguments.limit = 20
  const second = await collectReply(provider, request(), live(), recorder().opts)
  expect(second.toolCalls[0]).toEqual({ id: 'call_2_1', name: 'read', arguments: { file_path: 'a.ts', limit: '20' } })
  expect(args.limit).toBe('20')
})

test('fixture: a delayed reply waits, and the wait can be cancelled', async () => {
  const provider = createFixtureProvider({ steps: [{ reply: { text: 'slow' }, delayMs: 40 }, { reply: { text: 'never' }, delayMs: 20_000 }] })
  const started = performance.now()
  expect((await collectReply(provider, request(), live(), recorder().opts)).text).toBe('slow')
  expect(performance.now() - started).toBeGreaterThanOrEqual(38)
  const ctl = new AbortController()
  setTimeout(() => ctl.abort(), 20)
  expect((await thrown(collectReply(provider, request(), ctl.signal, recorder().opts))).name).toBe('AbortError')
})

test('fixture: a request under an aborted signal fails with AbortError before any event', async () => {
  const provider = createFixtureProvider({ steps: [says('never')] })
  const seen: ProviderEvent[] = []
  const run = (async () => {
    for await (const event of provider.chat(request(), AbortSignal.abort())) seen.push(event)
  })()
  expect((await thrown(run)).name).toBe('AbortError')
  expect(seen).toEqual([])
})

test('fixture: a step that is none of reply, error or stall fails as fatal with its number', async () => {
  const provider = createFixtureProvider({ steps: [{ replay: { text: 'typo' } } as unknown as FixtureStep] })
  const err = await thrown(collectReply(provider, request(), live(), recorder().opts))
  expect(err).toMatchObject({ kind: 'fatal' })
  expect(err.message).toContain('step 1')
})

test('fixture: with logPath every request is appended as one JSON line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hyperal-f5-'))
  try {
    const logPath = join(dir, 'requests.jsonl')
    const provider = createFixtureProvider({ steps: [says('one'), says('two')] }, { logPath })
    await collectReply(provider, request(), live(), recorder().opts)
    await collectReply(provider, request({ messages: [{ role: 'user', content: 'line\nbreak' }] }), live(), recorder().opts)
    const lines = readFileSync(logPath, 'utf8').split('\n')
    expect(lines).toHaveLength(3)
    expect(lines[2]).toBe('')
    expect(lines.slice(0, 2).map((l) => JSON.parse(l))).toEqual(provider.requests)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fixture: loadFixture reads a script file and refuses a file that is not one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hyperal-f5-'))
  try {
    const good = join(dir, 'good.json')
    const script: FixtureScript = {
      steps: [says('from a file'), fails('transient'), { stall: true }],
      models: [{ name: 'hyperal-titan-1.0:135b', sizeBytes: 2e9, parameterSize: '135B' }],
    }
    writeFileSync(good, JSON.stringify(script))
    expect(loadFixture(good)).toEqual(script)
    const noSteps = join(dir, 'no-steps.json')
    writeFileSync(noSteps, JSON.stringify([says('a bare list')]))
    expect(() => loadFixture(noSteps)).toThrow('needs a "steps" list')
    const broken = join(dir, 'broken.json')
    writeFileSync(broken, '{ "steps": [')
    expect(() => loadFixture(broken)).toThrow(broken)
    expect(() => loadFixture(join(dir, 'missing.json'))).toThrow('missing.json')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fixture: unless the script lists others, the scripted endpoint has field, trace and the stand-in', async () => {
  const standIn = defaultConfig({}).standIn
  const plain = createFixtureProvider({ steps: [] })
  expect((await plain.listModels()).map((m) => m.name)).toEqual(['asterow-field:31b-bf16', 'asterow-trace:35b-a3b-bf16', standIn])
  expect(await plain.describeModel(standIn)).toMatchObject({ name: standIn, capabilities: expect.arrayContaining(['tools']) })
  const own = createFixtureProvider({ steps: [], models: [{ name: 'hyperal-titan-1.0:135b', sizeBytes: 2e9, parameterSize: '135B' }] })
  expect(await own.listModels()).toEqual([{ name: 'hyperal-titan-1.0:135b', sizeBytes: 2e9, parameterSize: '135B' }])
  expect(await own.describeModel('hyperal-titan-1.0:135b')).toMatchObject({ sizeBytes: 2e9 })
  const err = await thrown(own.describeModel(standIn))
  expect(err).toMatchObject({ kind: 'model-not-found' })
  expect(err.message).toContain('hyperal-titan-1.0:135b')
})
