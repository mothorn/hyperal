import { ProviderError } from '../types.ts'
import type { ChatMessage, ChatRequest, ModelInfo, ModelSummary, Provider, ProviderEvent, StopReason, ToolCall } from '../types.ts'
import { canonical, findModel, notInstalled } from './models.ts'
import { HINTS, abortError } from './retry.ts'

// Docker Model Runner: its own API for models and settings, and an OpenAI-style chat API served by llama.cpp.
// Listing, describing and configuring never wait on a model load, so those calls get a short clock of their own.
const META_TIMEOUT_MS = 10_000
const OVERFLOW = /context (length|window|size)|prompt (is )?too long|exceed\w*.{0,40}(context|window)/i
// On a Mac, llama.cpp reports a GPU that ran out of memory only as "Compute error."
const MEMORY = /out of memory|more system memory|not enough memory|insufficient memory|failed to allocate|cannot allocate|compute error/i
const UNITS: Record<string, number> = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 2 ** 10, mib: 2 ** 20, gib: 2 ** 30, tib: 2 ** 40 }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const span = (ms: number) => (ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`)

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// "5.28GiB" → bytes; null when it isn't a size.
export function parseSize(text: unknown): number | null {
  const m = typeof text === 'string' ? /^\s*(\d+(?:\.\d+)?)\s*([kmgt]?i?b)\s*$/i.exec(text) : null
  const unit = m ? UNITS[m[2]!.toLowerCase()] : undefined
  return m && unit ? Math.round(Number(m[1]) * unit) : null
}

// Go durations ("30m0s") and the short forms people write ("30m") compare as milliseconds.
function durationMs(text: unknown): number | null {
  if (typeof text !== 'string') return null
  if (/^-?\d+$/.test(text.trim())) return Number(text) < 0 ? -1 : Number(text) * 1000
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)]
  if (!parts.length || parts.map((p) => p[0]).join('') !== text.trim()) return null
  return parts.reduce((sum, [, n, unit]) => sum + Number(n) * ({ ms: 1, s: 1e3, m: 6e4, h: 36e5 } as Record<string, number>)[unit!]!, 0)
}

function wireMessage(m: ChatMessage): Record<string, unknown> {
  if (m.role === 'tool') return { role: m.role, content: m.content, name: m.tool_name, tool_call_id: m.tool_call_id }
  if (m.role !== 'assistant' || !m.tool_calls?.length) return { role: m.role, content: m.content }
  return {
    role: m.role,
    content: m.content,
    tool_calls: m.tool_calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })),
  }
}

// The context window and keep-alive live in the model's settings (see configure), not in the request.
function wire(req: ChatRequest): Record<string, unknown> {
  return {
    model: req.model,
    messages: req.messages.map(wireMessage),
    ...(req.tools.length ? { tools: req.tools.map((t) => ({ type: 'function', function: t })) } : {}),
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: req.numPredict,
    temperature: req.temperature,
    chat_template_kwargs: { enable_thinking: req.think },
  }
}

function argumentsOf(text: string): Record<string, unknown> {
  const value = parse(text.trim() || '{}')
  return isRecord(value) ? value : {}
}

async function* lines(pieces: AsyncIterable<string>): AsyncGenerator<string> {
  let rest = ''
  for await (const piece of pieces) {
    const parts = (rest + piece).split('\n')
    rest = parts.pop() ?? ''
    yield* parts
  }
  if (rest) yield rest
}

// What the server said, from a JSON error body ({"error": "…"} or {"error": {"message": "…"}}) or plain text.
function said(raw: string | Record<string, unknown>): string {
  const body = typeof raw === 'string' ? parse(raw) : raw
  const error = isRecord(body) ? body.error : undefined
  const told = typeof error === 'string' ? error : isRecord(error) && typeof error.message === 'string' ? error.message : typeof raw === 'string' ? raw : JSON.stringify(raw)
  return told.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().replace(/\.+$/, '').slice(0, 300) || 'no details'
}

// `status` is null for an error that arrived inside a reply that had already started.
function serverError(text: string, status: number | null): ProviderError {
  if (OVERFLOW.test(text)) return new ProviderError('overflow', `The request didn't fit the model's context window (${text}).`, HINTS.overflow)
  if (MEMORY.test(text)) {
    return new ProviderError('fatal', `The model ran out of memory (${text}).`, 'Pick a smaller model with --model, or lower contextTokens in config.json.')
  }
  if (status === null) return new ProviderError('transient', `Docker Model Runner broke off the reply with an error (${text}).`, HINTS.transient)
  if (status >= 500) return new ProviderError('transient', `Docker Model Runner answered with HTTP ${status} (${text}).`, HINTS.transient)
  return new ProviderError('fatal', `Docker Model Runner refused the request with HTTP ${status} (${text}).`, /think/i.test(text) ? 'Run it again without --think.' : HINTS.fatal)
}

export function createDockerProvider(opts: { host: string; firstByteTimeoutMs: number; idleTimeoutMs: number }): Provider {
  const metaMs = Math.min(opts.firstByteTimeoutMs, META_TIMEOUT_MS)
  const dropped = () => new ProviderError('transient', 'The connection to Docker Model Runner dropped before the reply was finished.', HINTS.transient)
  const strange = () => new ProviderError('fatal', `The server at ${opts.host} didn't answer like Docker Model Runner.`, 'Check MODEL_RUNNER_HOST, then try again.')

  // One request, its reply yielded as text. `firstMs` bounds the wait for the first byte and `idleMs` every gap after it;
  // leaving the generator, for any reason, closes the connection.
  async function* receive(path: string, body: unknown, signal: AbortSignal | undefined, firstMs: number, idleMs: number): AsyncGenerator<string> {
    const ctl = new AbortController()
    const stop = () => ctl.abort()
    let late: ProviderError | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    const arm = (ms: number, message: string, hint: string) => {
      timer = setTimeout(() => {
        late = new ProviderError('transient', message, hint)
        stop()
      }, ms)
    }
    const fail = (otherwise: ProviderError): never => {
      throw signal?.aborted ? abortError() : (late ?? otherwise)
    }
    if (signal?.aborted) stop()
    else signal?.addEventListener('abort', stop, { once: true })
    arm(firstMs, `Docker Model Runner didn't start answering within ${span(firstMs)}.`, 'Try again, or raise firstByteTimeoutMs in config.json if the model needs longer to load.')
    try {
      const res = await fetch(opts.host + path, {
        ...(body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        signal: ctl.signal,
        timeout: false,
      }).catch((err: unknown) =>
        fail(isRecord(err) && err.code === 'ECONNRESET' ? dropped() : new ProviderError('unreachable', `Can't reach Docker Model Runner at ${opts.host}.`, HINTS.unreachable)),
      )
      if (!res.ok) {
        const text = said(await res.text().catch(() => fail(dropped())))
        const model = isRecord(body) && typeof body.model === 'string' ? body.model : null
        if (res.status !== 404 || !model) throw serverError(text, res.status)
        const installed = await listModels(signal).catch((err: unknown) => {
          if (err instanceof ProviderError) return null
          throw err
        })
        throw notInstalled(model, installed)
      }
      if (!res.body) return
      const decoder = new TextDecoder()
      const reader = res.body.getReader()
      for (;;) {
        const { done, value } = await reader.read().catch(() => fail(dropped()))
        clearTimeout(timer)
        if (done) return
        yield decoder.decode(value, { stream: true })
        arm(idleMs, `Docker Model Runner went quiet for ${span(idleMs)} in the middle of a reply.`, 'Try again, or raise idleTimeoutMs in config.json if the model is this slow.')
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      stop()
    }
  }

  async function json(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    let text = ''
    for await (const piece of receive(path, body, signal, metaMs, metaMs)) text += piece
    return parse(text)
  }

  async function records(signal?: AbortSignal): Promise<{ summary: ModelSummary; config: Record<string, unknown> }[]> {
    const list = await json('/models', undefined, signal)
    if (!Array.isArray(list)) throw strange()
    // A model with no name left (a repackaged or re-pulled one) has no tags field at all, and nothing can ask for it.
    return list.flatMap((m: unknown) => {
      if (!isRecord(m)) throw strange()
      const names = Array.isArray(m.tags) ? m.tags.filter((t): t is string => typeof t === 'string') : []
      if (!names.length) return []
      const config = isRecord(m.config) ? m.config : null
      const sizeBytes = parseSize(config?.size)
      if (!config || sizeBytes === null) throw strange()
      const parameterSize = typeof config.parameters === 'string' ? config.parameters : ''
      return names.map((name) => ({ summary: { name, sizeBytes, parameterSize }, config }))
    })
  }

  async function listModels(signal?: AbortSignal): Promise<ModelSummary[]> {
    return (await records(signal)).map((r) => r.summary)
  }

  // Only GGUF models show their chat template; a model's template is what decides whether it can call tools.
  async function describeModel(name: string, signal?: AbortSignal): Promise<ModelInfo> {
    const all = await records(signal)
    const found = findModel(
      all.map((r) => r.summary),
      name,
    )
    const config = all.find((r) => r.summary === found)?.config
    if (!found || !config) throw notInstalled(name, all.map((r) => r.summary))
    const gguf = isRecord(config.gguf) ? config.gguf : {}
    const length = Number(config.context_size ?? Object.entries(gguf).find(([key]) => key.endsWith('.context_length'))?.[1])
    const template = typeof gguf['tokenizer.chat_template'] === 'string' ? gguf['tokenizer.chat_template'] : ''
    return {
      name: found.name,
      sizeBytes: found.sizeBytes,
      contextLength: Number.isFinite(length) && length > 0 ? length : null,
      capabilities: [
        ...(config.format === 'gguf' ? ['completion'] : []),
        ...(/\btools\b/.test(template) ? ['tools'] : []),
        ...(/enable_thinking|<think>|reasoning_content/.test(template) ? ['thinking'] : []),
      ],
    }
  }

  // Docker Model Runner keeps the context size and keep-alive as the model's settings and reloads a loaded model whenever
  // they are written, so they are written only when they differ. Any program's unload wipes them, so they are read before
  // every request. Without a context size, llama.cpp would load the model at
  // its full trained window (262,144 tokens for Qwen3.5), which ran this 16 GB Mac's GPU out of memory.
  async function configure(req: ChatRequest, signal: AbortSignal): Promise<void> {
    const stored = await json('/engines/_configure', undefined, signal)
    if (!Array.isArray(stored)) throw strange()
    const entry = stored.find((s: unknown) => isRecord(s) && typeof s.Model === 'string' && canonical(s.Model) === canonical(req.model))
    const config = isRecord(entry) && isRecord(entry.Config) ? entry.Config : {}
    if (config['context-size'] !== req.numCtx || durationMs(config.keep_alive) !== durationMs(req.keepAlive)) {
      await json('/engines/_configure', { model: req.model, 'context-size': req.numCtx, keep_alive: req.keepAlive }, signal)
    }
  }

  async function* chat(req: ChatRequest, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
    if (signal.aborted) throw abortError()
    await configure(req, signal)
    const calls: { id: string; name: string; args: string }[] = []
    let reason: StopReason = 'stop'
    let promptTokens: number | null = null
    let outputTokens: number | null = null
    function* flush(): Generator<ProviderEvent> {
      for (const c of calls.splice(0)) if (c) yield { type: 'tool_call', call: { id: c.id || `call_${crypto.randomUUID().slice(0, 8)}`, name: c.name, arguments: argumentsOf(c.args) } }
    }
    for await (const raw of lines(receive('/engines/v1/chat/completions', wire(req), signal, opts.firstByteTimeoutMs, opts.idleTimeoutMs))) {
      const line = raw.replace(/\r$/, '')
      if (!line || line.startsWith(':') || /^(event|id|retry)(:|$)/.test(line)) continue
      if (!line.startsWith('data:')) break
      const data = line.slice(5).trim()
      if (data === '[DONE]') {
        yield* flush()
        yield { type: 'done', reason, promptTokens, outputTokens }
        return
      }
      const chunk = parse(data)
      if (!isRecord(chunk)) break
      if (chunk.error !== undefined) throw serverError(said(chunk), null)
      if (isRecord(chunk.usage)) {
        const count = (value: unknown) => (typeof value === 'number' ? value : null)
        promptTokens = count(chunk.usage.prompt_tokens)
        outputTokens = count(chunk.usage.completion_tokens)
      }
      const choice = Array.isArray(chunk.choices) && isRecord(chunk.choices[0]) ? chunk.choices[0] : {}
      const delta = isRecord(choice.delta) ? choice.delta : {}
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) yield { type: 'thinking', delta: delta.reasoning_content }
      if (typeof delta.content === 'string' && delta.content) yield { type: 'text', delta: delta.content }
      for (const part of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        if (!isRecord(part)) continue
        const fn = isRecord(part.function) ? part.function : {}
        const at = typeof part.index === 'number' ? part.index : calls.length
        const call = (calls[at] ??= { id: '', name: '', args: '' })
        if (typeof part.id === 'string' && part.id) call.id = part.id
        if (typeof fn.name === 'string' && !call.name) call.name = fn.name
        if (typeof fn.arguments === 'string') call.args += fn.arguments
        else if (isRecord(fn.arguments)) call.args = JSON.stringify(fn.arguments)
      }
      if (typeof choice.finish_reason === 'string') {
        reason = choice.finish_reason === 'length' ? 'length' : 'stop'
        yield* flush()
      }
    }
    throw new ProviderError('transient', 'The reply from Docker Model Runner broke off before it was finished.', HINTS.transient)
  }

  return { id: 'docker', chat, listModels, describeModel }
}
