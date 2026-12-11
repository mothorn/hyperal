import { afterEach, expect, test } from 'bun:test'
import { defaultConfig } from '../src/config.ts'
import { createDockerProvider, parseSize } from '../src/provider/docker.ts'
import { HINTS, collectReply } from '../src/provider/retry.ts'
import { ProviderError } from '../src/types.ts'
import type { ChatRequest, Provider, ProviderEvent, RetryInfo, ToolSchema } from '../src/types.ts'

// ---------- a mock Docker Model Runner on a free port ----------

type Send = (piece: string | Uint8Array) => void
// A streamed reply: send pieces, then return to end it or return 'drop' to cut the connection. `gone` resolves when the client leaves.
type Play = (send: Send, gone: Promise<void>) => Promise<'drop' | void>
type Answer = Play | { status: number; error: string; plain?: boolean } | 'hang'

interface Mock {
  host: string
  paths: string[]
  chats: Record<string, unknown>[]
  configures: Record<string, unknown>[]
  sent: { method: string; type: string | null; raw: string }[]
  // Requests the client closed while the mock was still answering.
  left: number
  // What another program's unload does: Docker Model Runner forgets every model's settings.
  forget: () => void
}

const MODEL = 'huggingface.co/unsloth/qwen3.5-9b-gguf:Q4_K_M'
const TEMPLATE = '{%- if tools %}<tools>{{ tools | tojson }}</tools>{%- endif %}{%- if enable_thinking is defined and enable_thinking is false %}<think></think>{%- endif %}'
const MODELS = [
  {
    id: 'sha256:bc93',
    tags: [MODEL],
    created: 1772460516,
    config: { format: 'gguf', quantization: 'MOSTLY_Q4_K_M', parameters: '8.95B', architecture: 'qwen35', size: '5.28GiB', gguf: { 'qwen35.context_length': '262144', 'tokenizer.chat_template': TEMPLATE }, context_size: 262144 },
  },
  { id: 'sha256:7f01', tags: ['hyperal-spark-1.0:131b'], created: 1772460600, config: { format: 'gguf', parameters: '131B', architecture: 'gemma4', size: '64GB', gguf: {} } },
]

const enc = new TextEncoder()
const cleanups: (() => unknown)[] = []

afterEach(async () => {
  for (const stop of cleanups.splice(0)) await stop()
})

function mockRunner(
  answer: (n: number) => Answer,
  meta: { models?: unknown; modelsStatus?: number; stored?: unknown; hang?: boolean } = {},
): Mock {
  let stored: unknown = meta.stored ?? []
  const mock: Mock = { host: '', paths: [], chats: [], configures: [], sent: [], left: 0, forget: () => void (stored = []) }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    development: false,
    async fetch(req) {
      const path = new URL(req.url).pathname
      mock.paths.push(`${req.method} ${path}`)
      let answered = false
      const gone = new Promise<void>((resolve) => {
        req.signal.addEventListener('abort', () => {
          if (!answered) mock.left++
          resolve()
        })
      })
      const whole = (body: unknown, status = 200) => {
        answered = true
        return Response.json(body, { status })
      }
      if (path !== '/engines/v1/chat/completions') {
        if (meta.hang) {
          await gone
          return new Response(null)
        }
        if (path === '/models') return whole(meta.models ?? MODELS, meta.modelsStatus)
        if (path === '/engines/_configure' && req.method === 'POST') {
          const body = JSON.parse(await req.text()) as Record<string, unknown>
          mock.configures.push(body)
          stored = [{ Backend: 'llama.cpp', Model: body.model, ModelID: 'sha256:bc93', Mode: 'completion', Config: { 'context-size': body['context-size'], keep_alive: `${body.keep_alive}0s` } }]
          answered = true
          return new Response(null, { status: 202 })
        }
        if (path === '/engines/_configure') return whole(stored)
        return whole({ error: 'no such path' }, 404)
      }
      const raw = await req.text()
      mock.sent.push({ method: req.method, type: req.headers.get('content-type'), raw })
      mock.chats.push(JSON.parse(raw) as Record<string, unknown>)
      const how = answer(mock.chats.length)
      if (how === 'hang') {
        await gone
        return new Response(null)
      }
      if (typeof how !== 'function') {
        answered = true
        return how.plain
          ? new Response(how.error, { status: how.status, headers: { 'content-type': 'text/plain; charset=utf-8' } })
          : Response.json({ error: { code: how.status, message: how.error, type: 'server_error' } }, { status: how.status })
      }
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          const end = await how((piece) => controller.enqueue(typeof piece === 'string' ? enc.encode(piece) : piece), gone)
          answered = true
          try {
            if (end === 'drop') controller.error(undefined)
            else controller.close()
          } catch {
            // the client left first and the stream is already closed
          }
        },
      })
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  mock.host = `http://127.0.0.1:${server.port}`
  cleanups.push(() => server.stop(true))
  return mock
}

// A bare TCP listener, for what an HTTP handler cannot do: close a connection without a word. null closes; a string is sent first.
// The model settings are answered properly so that only the chat request meets the drop.
function rawMock(answer: (n: number) => string | null): { host: string; connections: () => number } {
  let n = 0
  const answeredOn = new WeakSet<object>()
  const stored = JSON.stringify([{ Model: MODEL, Config: { 'context-size': 16384, keep_alive: '30m0s' } }])
  const listener = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data(socket, data) {
        if (answeredOn.has(socket)) return
        answeredOn.add(socket)
        if (data.toString().startsWith('GET /engines/_configure')) {
          socket.write(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${stored.length}\r\nconnection: close\r\n\r\n${stored}`)
          socket.end()
          return
        }
        const reply = answer(++n)
        if (reply !== null) socket.write(reply)
        socket.end()
      },
    },
  })
  cleanups.push(() => listener.stop(true))
  return { host: `http://127.0.0.1:${listener.port}`, connections: () => n }
}

function closedPort(): string {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(null) })
  const host = `http://127.0.0.1:${server.port}`
  server.stop(true)
  return host
}

// ---------- what Docker Model Runner puts on the wire ----------

const event = (chunk: unknown) => `data: ${JSON.stringify(chunk)}\n\n`
const delta = (d: Record<string, unknown>, finish: string | null = null) => event({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: MODEL, choices: [{ index: 0, delta: d, finish_reason: finish }] })
const text = (content: string) => delta({ content })
const finish = (reason = 'stop') => delta({}, reason)
const usage = (over: Record<string, unknown> = {}) => event({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 367, completion_tokens: 52, total_tokens: 419, ...over } })
const DONE_LINE = 'data: [DONE]\n\n'
const end = (reason = 'stop', over: Record<string, unknown> = {}) => finish(reason) + usage(over) + DONE_LINE
const says =
  (...pieces: string[]): Play =>
  async (send) => {
    for (const piece of pieces) send(piece)
  }
const ok = (content = 'ok') => says(text(content), end())
const DONE: ProviderEvent = { type: 'done', reason: 'stop', promptTokens: 367, outputTokens: 52 }
// Already set to what request() asks for, so a test about the reply sees no settings written.
const READY = [{ Backend: 'llama.cpp', Model: MODEL, ModelID: 'sha256:bc93', Mode: 'completion', Config: { 'context-size': 16384, keep_alive: '30m0s' } }]

// ---------- the client under test ----------

const READ: ToolSchema = {
  name: 'read',
  description: 'Read a file.',
  parameters: {
    type: 'object',
    properties: { file_path: { type: 'string', description: 'Path of the file.' }, limit: { type: 'integer', description: 'Most lines to return.' } },
    required: ['file_path'],
  },
}

const request = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  model: MODEL,
  messages: [{ role: 'user', content: 'hi' }],
  tools: [READ],
  think: false,
  numCtx: 16384,
  numPredict: 4096,
  temperature: 0.2,
  keepAlive: '30m',
  ...over,
})

const client = (mock: { host: string }, clocks: { firstByteTimeoutMs?: number; idleTimeoutMs?: number } = {}): Provider =>
  createDockerProvider({ host: mock.host, firstByteTimeoutMs: 5000, idleTimeoutMs: 5000, ...clocks })

const ready = (answer: (n: number) => Answer, meta: Parameters<typeof mockRunner>[1] = {}) => mockRunner(answer, { stored: READY, ...meta })

const live = () => new AbortController().signal

async function all(stream: AsyncIterable<ProviderEvent>, into: ProviderEvent[] = []): Promise<ProviderEvent[]> {
  for await (const event of stream) into.push(event)
  return into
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

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const deadline = performance.now() + ms
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`still waiting after ${ms} ms`)
    await Bun.sleep(5)
  }
}

// collectReply with waits that are recorded, never slept.
function retrying(retries = 3) {
  const waits: number[] = []
  const infos: RetryInfo[] = []
  return { waits, infos, opts: { retries, baseDelayMs: 1000, sleep: async (ms: number) => void waits.push(ms), onRetry: (info: RetryInfo) => void infos.push(info) } }
}

// ---------- the request ----------

test('ISC-117: a request carries stream, the tool list, enable_thinking, max_tokens and temperature, after the model is set to the context budget and keep-alive', async () => {
  const cfg = defaultConfig({})
  const mock = mockRunner(() => ok())
  const messages: ChatRequest['messages'] = [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'hi' },
  ]
  await all(
    client(mock).chat(request({ messages, think: cfg.think, numCtx: cfg.contextTokens, numPredict: cfg.outputTokens, temperature: cfg.temperature, keepAlive: cfg.keepAlive }), live()),
  )
  expect(mock.paths).toEqual(['GET /engines/_configure', 'POST /engines/_configure', 'POST /engines/v1/chat/completions'])
  expect(mock.configures).toEqual([{ model: MODEL, 'context-size': cfg.contextTokens, keep_alive: cfg.keepAlive }])
  expect(mock.sent[0]).toMatchObject({ method: 'POST', type: 'application/json' })
  expect(mock.chats[0]).toEqual({
    model: MODEL,
    messages,
    tools: [{ type: 'function', function: READ }],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: cfg.outputTokens,
    temperature: cfg.temperature,
    chat_template_kwargs: { enable_thinking: false },
  })
  expect(cfg.contextTokens).toBe(16384)
  expect(cfg.outputTokens).toBe(4096)
})

test('ISC-117: the context size, keep-alive, max_tokens and the tool list follow the request, whatever it asks', async () => {
  const mock = mockRunner(() => ok())
  const grep: ToolSchema = { name: 'grep', description: 'Search.', parameters: { type: 'object', properties: { pattern: { type: 'string', description: 'What to find.' } }, required: ['pattern'] } }
  await all(client(mock).chat(request({ tools: [READ, grep], numCtx: 32768, numPredict: 2048, temperature: 0, keepAlive: '5m' }), live()))
  expect(mock.configures).toEqual([{ model: MODEL, 'context-size': 32768, keep_alive: '5m' }])
  expect(mock.chats[0]).toMatchObject({
    stream: true,
    max_tokens: 2048,
    temperature: 0,
    tools: [
      { type: 'function', function: READ },
      { type: 'function', function: grep },
    ],
  })
})

test('ISC-117: settings that already match are never written, because writing them reloads the model', async () => {
  const mock = ready(() => ok())
  const provider = client(mock)
  await all(provider.chat(request(), live()))
  await all(provider.chat(request(), live()))
  expect(mock.configures).toEqual([])
  expect(mock.paths).toEqual(['GET /engines/_configure', 'POST /engines/v1/chat/completions', 'GET /engines/_configure', 'POST /engines/v1/chat/completions'])
})

test('ISC-117: settings are read before every request and written again when the context changes or another program wiped them', async () => {
  const mock = mockRunner(() => ok())
  const provider = client(mock)
  await all(provider.chat(request(), live()))
  await all(provider.chat(request(), live()))
  await all(provider.chat(request({ numCtx: 8192 }), live()))
  mock.forget()
  await all(provider.chat(request({ numCtx: 8192 }), live()))
  expect(mock.configures.map((c) => c['context-size'])).toEqual([16384, 8192, 8192])
  expect(mock.paths.filter((p) => p === 'GET /engines/_configure')).toHaveLength(4)
})

test('ISC-117: settings stored under the canonical name match a request that spells it the Hugging Face way', async () => {
  const mock = ready(() => ok())
  await all(client(mock).chat(request({ model: 'hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M' }), live()))
  expect(mock.configures).toEqual([])
})

test('a request with no tools leaves the tools key out', async () => {
  const mock = ready(() => ok())
  await all(client(mock).chat(request({ tools: [] }), live()))
  expect(Object.keys(mock.chats[0]!)).toEqual(['model', 'messages', 'stream', 'stream_options', 'max_tokens', 'temperature', 'chat_template_kwargs'])
})

test('ISC-130: thinking is off on the wire unless the request turns it on', async () => {
  const cfg = defaultConfig({})
  expect(cfg.think).toBe(false)
  const mock = ready(() => ok())
  const provider = client(mock)
  await all(provider.chat(request({ think: cfg.think }), live()))
  await all(provider.chat(request({ think: true }), live()))
  expect(mock.chats.map((body) => body.chat_template_kwargs)).toEqual([{ enable_thinking: false }, { enable_thinking: true }])
  expect(mock.sent[0]!.raw).toContain('"enable_thinking":false')
})

test('ISC-119: a tool result is sent as a tool message with tool_call_id and name, after the call that asked for it', async () => {
  const mock = ready(() => ok())
  const messages: ChatRequest['messages'] = [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'What is in src/main.py?' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_ps58lvv5', name: 'read', arguments: { file_path: 'src/main.py' } }] },
    { role: 'tool', content: '1\tprint("hi")', tool_name: 'read', tool_call_id: 'call_ps58lvv5' },
    { role: 'assistant', content: 'It prints hi.' },
    { role: 'assistant', content: 'Nothing more.', tool_calls: [] },
  ]
  await all(client(mock).chat(request({ messages }), live()))
  expect(mock.chats[0]!.messages).toEqual([
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'What is in src/main.py?' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_ps58lvv5', type: 'function', function: { name: 'read', arguments: '{"file_path":"src/main.py"}' } }] },
    { role: 'tool', content: '1\tprint("hi")', name: 'read', tool_call_id: 'call_ps58lvv5' },
    { role: 'assistant', content: 'It prints hi.' },
    { role: 'assistant', content: 'Nothing more.' },
  ])
})

test('the same request goes out as the same bytes every time', async () => {
  const mock = ready(() => ok())
  const provider = client(mock)
  const req = request({ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '', tool_calls: [{ id: 'c1', name: 'read', arguments: { limit: 5, file_path: 'a' } }] }] })
  await all(provider.chat(req, live()))
  await all(provider.chat(structuredClone(req), live()))
  expect(mock.sent[1]!.raw).toBe(mock.sent[0]!.raw)
})

// ---------- the reply ----------

test('ISC-118: text, thinking and tool calls with their ids are parsed from the server-sent events', async () => {
  const mock = ready(() =>
    says(
      delta({ role: 'assistant', content: null }),
      delta({ reasoning_content: 'The user wants ' }),
      delta({ reasoning_content: 'the file.' }),
      text('Let me '),
      text('look.'),
      delta({ tool_calls: [{ index: 0, id: 'call_ps58lvv5', type: 'function', function: { name: 'read', arguments: '{"file_' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: 'path":"src/main.py"}' } }] }),
      delta({ tool_calls: [{ index: 1, id: 'call_x7k2m9qa', type: 'function', function: { name: 'grep', arguments: '{"pattern":"TODO",' } }] }),
      delta({ tool_calls: [{ index: 1, function: { arguments: '"path":"src"}' } }] }),
      end('tool_calls'),
    ),
  )
  expect(await all(client(mock).chat(request(), live()))).toEqual([
    { type: 'thinking', delta: 'The user wants ' },
    { type: 'thinking', delta: 'the file.' },
    { type: 'text', delta: 'Let me ' },
    { type: 'text', delta: 'look.' },
    { type: 'tool_call', call: { id: 'call_ps58lvv5', name: 'read', arguments: { file_path: 'src/main.py' } } },
    { type: 'tool_call', call: { id: 'call_x7k2m9qa', name: 'grep', arguments: { pattern: 'TODO', path: 'src' } } },
    DONE,
  ])
  expect(mock.left).toBe(0)
})

test('ISC-118: a tool call that arrives without an id is given one, different for each call', async () => {
  const mock = ready(() =>
    says(
      delta({
        tool_calls: [
          { index: 0, function: { name: 'read', arguments: '{"file_path":"a"}' } },
          { index: 1, function: { name: 'read', arguments: '{"file_path":"b"}' } },
        ],
      }),
      end('tool_calls'),
    ),
  )
  const calls = (await all(client(mock).chat(request(), live()))).flatMap((e) => (e.type === 'tool_call' ? [e.call] : []))
  expect(calls.map((c) => [c.name, c.arguments])).toEqual([
    ['read', { file_path: 'a' }],
    ['read', { file_path: 'b' }],
  ])
  expect(calls[0]!.id).toMatch(/^call_\w{4,}$/)
  expect(calls[1]!.id).toMatch(/^call_\w{4,}$/)
  expect(calls[0]!.id).not.toBe(calls[1]!.id)
})

test('ISC-118: tool arguments that are not a JSON object become no arguments, for the tool check to report', async () => {
  const mock = ready(() => says(delta({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"file_path": "a' } }] }), end('tool_calls')))
  const calls = (await all(client(mock).chat(request(), live()))).flatMap((e) => (e.type === 'tool_call' ? [e.call] : []))
  expect(calls).toEqual([{ id: 'c1', name: 'read', arguments: {} }])
})

test('ISC-118: events split across network chunks, even inside a character, come out whole', async () => {
  const body = enc.encode(
    delta({ reasoning_content: 'réfléchir… 😀' }) +
      text('héllo 😀 wörld — ') +
      text('fin') +
      delta({ tool_calls: [{ index: 0, id: 'call_ab12cd34', function: { name: 'write', arguments: JSON.stringify({ file_path: 'é.txt', content: 'naïve 😀\n' }) } }] }) +
      end('tool_calls'),
  )
  const mock = ready(() => async (send) => {
    for (let at = 0; at < body.length; at += 5) {
      send(body.slice(at, at + 5))
      await Bun.sleep(1)
    }
  })
  expect(await all(client(mock).chat(request(), live()))).toEqual([
    { type: 'thinking', delta: 'réfléchir… 😀' },
    { type: 'text', delta: 'héllo 😀 wörld — ' },
    { type: 'text', delta: 'fin' },
    { type: 'tool_call', call: { id: 'call_ab12cd34', name: 'write', arguments: { file_path: 'é.txt', content: 'naïve 😀\n' } } },
    DONE,
  ])
})

test('ISC-118: CRLF line ends, comments and other event fields are read like plain lines', async () => {
  const mock = ready(() => says(': keep-alive\r\n\r\n', 'event: message\r\n', text('hi').replace(/\n/g, '\r\n'), end()))
  expect(await all(client(mock).chat(request(), live()))).toEqual([{ type: 'text', delta: 'hi' }, DONE])
})

test('ISC-118: a reply cut at the output limit ends with reason length', async () => {
  const mock = ready(() => says(text('def main('), end('length', { completion_tokens: 4096 })))
  expect(await all(client(mock).chat(request(), live()))).toEqual([
    { type: 'text', delta: 'def main(' },
    { type: 'done', reason: 'length', promptTokens: 367, outputTokens: 4096 },
  ])
})

test('ISC-118: the token counts are null when the server leaves them out', async () => {
  const mock = ready(() => says(text('hi'), finish(), DONE_LINE))
  expect((await all(client(mock).chat(request(), live()))).at(-1)).toEqual({ type: 'done', reason: 'stop', promptTokens: null, outputTokens: null })
})

test('ISC-118: a last line with no newline after it is still read', async () => {
  const mock = ready(() => says(text('hi'), finish(), usage(), 'data: [DONE]'))
  expect(await all(client(mock).chat(request(), live()))).toEqual([{ type: 'text', delta: 'hi' }, DONE])
})

test('ISC-118: the reply is over at [DONE], without waiting for the server to hang up', async () => {
  const mock = ready(() => async (send, gone) => {
    send(text('hi') + end() + text('too late'))
    await gone
  })
  expect(await all(client(mock).chat(request(), live()))).toEqual([{ type: 'text', delta: 'hi' }, DONE])
  await until(() => mock.left === 1)
})

// ---------- failures ----------

test('ISC-120: an HTTP 503 is retried, and the reply that follows is the one returned', async () => {
  const mock = ready((n) => (n === 1 ? { status: 503, error: 'server busy, please try again' } : ok('second try')))
  const retry = retrying()
  const reply = await collectReply(client(mock), request(), live(), retry.opts)
  expect(reply.text).toBe('second try')
  expect(mock.chats).toHaveLength(2)
  expect(retry.infos.map((i) => [i.attempt, i.waitMs, i.error.kind])).toEqual([[1, 1000, 'transient']])
  expect(retry.infos[0]!.error.message).toContain('503')
  expect(retry.infos[0]!.error.message).toContain('server busy')
})

test('ISC-120: a server that keeps failing gets three more attempts with growing waits, then the failure is thrown', async () => {
  const mock = ready(() => ({ status: 500, error: 'boom' }))
  const retry = retrying()
  const err = await thrown(collectReply(client(mock), request(), live(), retry.opts))
  expect(err).toMatchObject({ kind: 'transient', hint: HINTS.transient })
  expect(mock.chats).toHaveLength(4)
  expect(retry.waits).toEqual([1000, 2000, 4000])
})

test('ISC-120: a stream that ends without [DONE] is retried', async () => {
  const mock = ready((n) => (n === 1 ? says(text('half a rep')) : ok('whole')))
  const retry = retrying()
  const reply = await collectReply(client(mock), request(), live(), retry.opts)
  expect(reply.text).toBe('whole')
  expect(mock.chats).toHaveLength(2)
  expect(retry.infos[0]!.error).toMatchObject({ kind: 'transient' })
  expect(retry.infos[0]!.error.message).toContain('broke off')
})

test('ISC-120: a connection dropped in the middle of a reply is retried', async () => {
  const mock = ready((n) =>
    n === 1
      ? async (send) => {
          send(text('half a rep'))
          await Bun.sleep(20)
          return 'drop'
        }
      : ok('whole'),
  )
  const retry = retrying()
  const reply = await collectReply(client(mock), request(), live(), retry.opts)
  expect(reply.text).toBe('whole')
  expect(mock.chats).toHaveLength(2)
  expect(retry.infos[0]!.error).toMatchObject({ kind: 'transient' })
  expect(retry.infos[0]!.error.message).toContain('dropped')
})

test('ISC-120: a connection dropped before any reply is retried as transient, not as a missing server', async () => {
  const mock = rawMock((n) => (n === 1 ? null : `HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n${text('after the drop')}${end()}`))
  const retry = retrying()
  const reply = await collectReply(client(mock), request(), live(), retry.opts)
  expect(reply.text).toBe('after the drop')
  expect(mock.connections()).toBe(2)
  expect(retry.infos.map((i) => i.error.kind)).toEqual(['transient'])
})

test('ISC-120: a server that is not there is unreachable, retried, and the advice is to turn on Docker Model Runner', async () => {
  const host = closedPort()
  const retry = retrying(2)
  const err = await thrown(collectReply(client({ host }), request(), live(), retry.opts))
  expect(err).toMatchObject({ kind: 'unreachable', hint: HINTS.unreachable })
  expect(err.message).toContain(host)
  expect(HINTS.unreachable).toContain('docker desktop enable model-runner --tcp=12434')
  expect(retry.waits).toEqual([1000, 2000])
})

test("ISC-122: an unknown model fails on the first attempt with the installed models listed, from Docker Model Runner's plain-text 404", async () => {
  const mock = mockRunner(() => ({ status: 404, error: `error while getting model: get model '"nope:1b"': model not found\n`, plain: true }))
  const retry = retrying()
  const err = await thrown(collectReply(client(mock), request({ model: 'nope:1b' }), live(), retry.opts))
  expect(err).toMatchObject({ kind: 'model-not-found' })
  expect(err.message).toContain('nope:1b')
  expect(err.message).toContain(MODEL)
  expect(err.message).toContain('hyperal-spark-1.0:131b')
  expect((err as ProviderError).hint).toContain('docker model pull nope:1b')
  expect(mock.chats).toHaveLength(1)
  expect(retry.infos).toEqual([])
})

test('ISC-122: it is still model-not-found, and still not retried, when the installed list cannot be fetched', async () => {
  const mock = ready(() => ({ status: 404, error: 'model not found', plain: true }), { modelsStatus: 500 })
  const retry = retrying()
  const err = await thrown(collectReply(client(mock), request({ model: 'nope:1b' }), live(), retry.opts))
  expect(err).toMatchObject({ kind: 'model-not-found', message: 'Docker Model Runner has no model named nope:1b.' })
  expect(mock.chats).toHaveLength(1)
})

test('ISC-123: a reply that goes quiet for the idle limit is aborted as a transient failure', async () => {
  const mock = ready(() => async (send, gone) => {
    send(text('partial'))
    await gone
  })
  const seen: ProviderEvent[] = []
  const started = performance.now()
  const err = await thrown(all(client(mock, { idleTimeoutMs: 150 }).chat(request(), live()), seen))
  const took = performance.now() - started
  expect(err).toMatchObject({ kind: 'transient' })
  expect(err.message).toContain('went quiet for 150 ms')
  expect(seen).toEqual([{ type: 'text', delta: 'partial' }])
  expect(took).toBeGreaterThanOrEqual(140)
  expect(took).toBeLessThan(3000)
  await until(() => mock.left === 1)
})

test('ISC-123: no byte within the first-byte limit is a transient failure too', async () => {
  const mock = ready(() => 'hang')
  const started = performance.now()
  const err = await thrown(all(client(mock, { firstByteTimeoutMs: 150 }).chat(request(), live())))
  const took = performance.now() - started
  expect(err).toMatchObject({ kind: 'transient' })
  expect(err.message).toContain("didn't start answering within 150 ms")
  expect(took).toBeGreaterThanOrEqual(140)
  expect(took).toBeLessThan(3000)
  await until(() => mock.left === 1)
})

test('ISC-123: the first-byte limit also covers a reply that opens and then sends nothing', async () => {
  const mock = ready(() => async (_send, gone) => {
    await gone
  })
  const started = performance.now()
  const err = await thrown(all(client(mock, { firstByteTimeoutMs: 150 }).chat(request(), live())))
  expect(err).toMatchObject({ kind: 'transient' })
  expect(err.message).toContain("didn't start answering")
  expect(performance.now() - started).toBeLessThan(3000)
})

test('ISC-123: a slow reply that keeps sending is not cut', async () => {
  const words = ['one ', 'two ', 'three ', 'four ', 'five ', 'six ', 'seven ', 'eight ', 'nine ', 'ten']
  const mock = ready(() => async (send) => {
    for (const word of words) {
      await Bun.sleep(60)
      send(text(word))
    }
    send(end())
  })
  const started = performance.now()
  const reply = await collectReply(client(mock, { firstByteTimeoutMs: 400, idleTimeoutMs: 400 }), request(), live(), { retries: 0, baseDelayMs: 1 })
  expect(reply.text).toBe(words.join(''))
  expect(performance.now() - started).toBeGreaterThan(500)
})

test('ISC-123: the time a caller takes between events is not counted as silence', async () => {
  const mock = ready(() => async (send) => {
    send(text('one '))
    await Bun.sleep(50)
    send(text('two'))
    await Bun.sleep(50)
    send(end())
  })
  let seen = ''
  for await (const event of client(mock, { idleTimeoutMs: 150 }).chat(request(), live())) {
    if (event.type !== 'text') continue
    seen += event.delta
    if (event.delta === 'one ') await Bun.sleep(400)
  }
  expect(seen).toBe('one two')
})

test('ISC-123: an idle abort is retried like any transient failure', async () => {
  const mock = ready((n) =>
    n === 1
      ? async (send, gone) => {
          send(text('stuck'))
          await gone
        }
      : ok('unstuck'),
  )
  const retry = retrying()
  const reply = await collectReply(client(mock, { idleTimeoutMs: 100 }), request(), live(), retry.opts)
  expect(reply.text).toBe('unstuck')
  expect(retry.infos.map((i) => i.error.kind)).toEqual(['transient'])
})

test('ISC-124: cancelling a reply in progress closes the HTTP request to Docker Model Runner', async () => {
  const mock = ready(() => async (send, gone) => {
    send(text('partial'))
    await gone
  })
  const ctl = new AbortController()
  const seen: ProviderEvent[] = []
  const run = all(client(mock).chat(request(), ctl.signal), seen)
  await until(() => seen.length === 1)
  expect(mock.left).toBe(0)
  ctl.abort()
  expect((await thrown(run)).name).toBe('AbortError')
  await until(() => mock.left === 1)
})

test('ISC-124: cancelling while still waiting for the first byte closes the request', async () => {
  const mock = ready(() => 'hang')
  const ctl = new AbortController()
  const run = all(client(mock).chat(request(), ctl.signal))
  await until(() => mock.chats.length === 1)
  expect(mock.left).toBe(0)
  ctl.abort()
  expect((await thrown(run)).name).toBe('AbortError')
  await until(() => mock.left === 1)
})

test('ISC-124: a caller that stops reading closes the request', async () => {
  const mock = ready(() => async (send, gone) => {
    send(text('partial'))
    await gone
  })
  for await (const event of client(mock).chat(request(), live())) {
    expect(event).toEqual({ type: 'text', delta: 'partial' })
    break
  }
  await until(() => mock.left === 1)
})

test('ISC-124: cancelling through collectReply closes the request and ends the retries', async () => {
  const mock = ready(() => async (send, gone) => {
    send(text('partial'))
    await gone
  })
  const ctl = new AbortController()
  const retry = retrying()
  const run = collectReply(client(mock), request(), ctl.signal, { ...retry.opts, onEvent: () => ctl.abort() })
  expect((await thrown(run)).name).toBe('AbortError')
  await until(() => mock.left === 1)
  expect(mock.chats).toHaveLength(1)
  expect(retry.infos).toEqual([])
})

test('ISC-124: nothing is sent under a signal that is already aborted', async () => {
  const mock = ready(() => ok())
  expect((await thrown(all(client(mock).chat(request(), AbortSignal.abort())))).name).toBe('AbortError')
  expect(mock.paths).toEqual([])
})

test("the server's refusal of a prompt over the window is an overflow failure, thrown at once", async () => {
  const refusals = [
    'request (20010 tokens) exceeds the available context size (16384 tokens), try increasing it',
    'the request exceeds the available context size, try increasing it',
    'prompt too long; exceeded max context length by 4 tokens',
    'input exceeds the context window of this model',
  ]
  const mock = ready((n) => ({ status: 400, error: refusals[n - 1] ?? 'unexpected request' }))
  for (const refusal of refusals) {
    const retry = retrying()
    const err = await thrown(collectReply(client(mock), request(), live(), retry.opts))
    expect(err).toMatchObject({ kind: 'overflow', hint: HINTS.overflow })
    expect(err.message).toContain(refusal.slice(0, 40))
    expect(retry.infos).toEqual([])
  }
  expect(mock.chats).toHaveLength(refusals.length)
})

test('an error event about the context inside a reply is an overflow failure as well', async () => {
  const mock = ready(() => says(text('so far'), event({ error: { code: 400, message: 'the request exceeds the available context size', type: 'exceed_context_size_error' } })))
  expect(await thrown(all(client(mock).chat(request(), live())))).toMatchObject({ kind: 'overflow' })
})

test('running out of memory is fatal, even as an HTTP 500 or a "Compute error." event, and the advice is a smaller model or context', async () => {
  for (const answer of [{ status: 500, error: 'failed to allocate buffer of size 11.2 GiB' }, says(event({ error: { code: 500, message: 'Compute error.', type: 'server_error' } }))]) {
    const mock = ready(() => answer)
    const retry = retrying()
    const err = (await thrown(collectReply(client(mock), request(), live(), retry.opts))) as ProviderError
    expect(err).toMatchObject({ kind: 'fatal' })
    expect(err.message).toMatch(/11\.2 GiB|Compute error/)
    expect(err.hint).toContain('smaller model')
    expect(err.hint).toContain('contextTokens')
    expect(mock.chats).toHaveLength(1)
  }
})

test('any other error event inside a reply is transient and retried', async () => {
  const mock = ready((n) => (n === 1 ? says(text('so far'), event({ error: { code: 500, message: 'llama-server exited: signal 9', type: 'server_error' } })) : ok('again')))
  const retry = retrying()
  expect((await collectReply(client(mock), request(), live(), retry.opts)).text).toBe('again')
  expect(retry.infos[0]!.error).toMatchObject({ kind: 'transient' })
  expect(retry.infos[0]!.error.message).toContain('llama-server exited')
})

test('a line that is not an event breaks the reply off as transient', async () => {
  const mock = ready(() => says(text('so far'), '<html>502 Bad Gateway</html>\n', end()))
  const seen: ProviderEvent[] = []
  const err = await thrown(all(client(mock).chat(request(), live()), seen))
  expect(err).toMatchObject({ kind: 'transient' })
  expect(seen).toEqual([{ type: 'text', delta: 'so far' }])
})

test('an event whose data is not JSON breaks the reply off as transient', async () => {
  const mock = ready(() => says(text('so far'), 'data: {"choices": [\n\n', end()))
  expect(await thrown(all(client(mock).chat(request(), live())))).toMatchObject({ kind: 'transient' })
})

test('any other refusal is fatal and carries what the server said', async () => {
  const mock = ready(() => ({ status: 400, error: 'tools param requires --jinja flag' }))
  const retry = retrying()
  const err = await thrown(collectReply(client(mock), request(), live(), retry.opts))
  expect(err).toMatchObject({ kind: 'fatal', hint: HINTS.fatal })
  expect(err.message).toContain('HTTP 400')
  expect(err.message).toContain('requires --jinja')
  expect(mock.chats).toHaveLength(1)
})

test('a model that cannot think is fatal with the advice to drop --think', async () => {
  const mock = ready(() => ({ status: 400, error: 'this model does not support thinking' }))
  const err = (await thrown(all(client(mock).chat(request({ think: true }), live())))) as ProviderError
  expect(err).toMatchObject({ kind: 'fatal' })
  expect(err.hint).toContain('--think')
})

test('control characters in what the server said never reach the message', async () => {
  const mock = ready(() => ({ status: 400, error: 'bad\u001b[31m request\r\n\u0007now.' }))
  const err = await thrown(all(client(mock).chat(request(), live())))
  expect(err.message).toBe('Docker Model Runner refused the request with HTTP 400 (bad [31m request now).')
})

// ---------- the model list ----------

test('parseSize reads the sizes Docker Model Runner prints', () => {
  expect(parseSize('5.28GiB')).toBe(Math.round(5.28 * 2 ** 30))
  expect(parseSize('64GB')).toBe(64e9)
  expect(parseSize('512 MiB')).toBe(512 * 2 ** 20)
  expect(parseSize('7B')).toBe(7)
  expect(parseSize('big')).toBeNull()
  expect(parseSize(undefined)).toBeNull()
})

test('listModels maps /models to every tag with its size and parameter count', async () => {
  const mock = ready(() => ok())
  expect(await client(mock).listModels()).toEqual([
    { name: MODEL, sizeBytes: Math.round(5.28 * 2 ** 30), parameterSize: '8.95B' },
    { name: 'hyperal-spark-1.0:131b', sizeBytes: 64e9, parameterSize: '131B' },
  ])
  expect(mock.paths).toEqual(['GET /models'])
})

test('a model with no name left, which Docker Model Runner lists without a tags field, is skipped', async () => {
  const untagged = { id: 'sha256:0ld', created: 1, config: { format: 'gguf', parameters: '8.95B', size: '5.28GiB', context_size: 262144 } }
  const mock = ready(() => ok(), { models: [untagged, ...MODELS] })
  expect((await client(mock).listModels()).map((m) => m.name)).toEqual([MODEL, 'hyperal-spark-1.0:131b'])
})

test('describeModel reads the context length and, from the chat template, tools and thinking, in one request', async () => {
  const mock = ready(() => ok())
  expect(await client(mock).describeModel('hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M')).toEqual({
    name: MODEL,
    sizeBytes: Math.round(5.28 * 2 ** 30),
    contextLength: 262144,
    capabilities: ['completion', 'tools', 'thinking'],
  })
  expect(mock.paths).toEqual(['GET /models'])
})

test('describeModel reports no context length or tools when the model shows no template', async () => {
  const mock = ready(() => ok())
  expect(await client(mock).describeModel('hyperal-spark-1.0:131b')).toEqual({ name: 'hyperal-spark-1.0:131b', sizeBytes: 64e9, contextLength: null, capabilities: ['completion'] })
})

test('describeModel refuses a model that is not installed, listing what is', async () => {
  const mock = ready(() => ok())
  const err = await thrown(client(mock).describeModel('nope:1b'))
  expect(err).toMatchObject({ kind: 'model-not-found' })
  expect(err.message).toContain(MODEL)
  expect(mock.paths).toEqual(['GET /models'])
})

test('a server that does not answer like Docker Model Runner is reported as that', async () => {
  for (const models of [{ hello: 'world' }, [{ tags: ['x:1b'], config: {} }]]) {
    const mock = ready(() => ok(), { models })
    const err = (await thrown(client(mock).listModels())) as ProviderError
    expect(err).toMatchObject({ kind: 'fatal' })
    expect(err.message).toContain(mock.host)
    expect(err.hint).toContain('MODEL_RUNNER_HOST')
  }
})

test('listing models on a port with no server is unreachable', async () => {
  const host = closedPort()
  const err = await thrown(client({ host }).listModels())
  expect(err).toMatchObject({ kind: 'unreachable', hint: HINTS.unreachable })
  expect(err.message).toContain(host)
})

test('a model list that never comes is cut by its own short clock, and can be cancelled', async () => {
  const mock = ready(() => ok(), { hang: true })
  const started = performance.now()
  expect(await thrown(client(mock, { firstByteTimeoutMs: 150 }).listModels())).toMatchObject({ kind: 'transient' })
  expect(performance.now() - started).toBeLessThan(3000)
  await until(() => mock.left === 1)
  const ctl = new AbortController()
  const run = client(mock).listModels(ctl.signal)
  await until(() => mock.paths.length === 2)
  ctl.abort()
  expect((await thrown(run)).name).toBe('AbortError')
  await until(() => mock.left === 2)
})
