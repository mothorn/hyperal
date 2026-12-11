import { ProviderError } from '../types.ts'
import type { ChatRequest, ModelReply, Provider, ProviderErrorKind, ProviderEvent, RetryInfo, ToolCall } from '../types.ts'

const MAX_WAIT_MS = 30_000
const RETRIED: ProviderErrorKind[] = ['transient', 'unreachable']

// The next step for the user, by kind of failure. A ProviderError's message says what happened; its hint is one of these or a closer one.
export const HINTS: Record<ProviderErrorKind, string> = {
  transient: 'Try again in a moment, and restart Docker Desktop if it keeps happening.',
  overflow: 'Start a new session, or raise contextTokens in config.json if the model has room.',
  'model-not-found': 'Pass --model with an installed name, or get the model with "docker model pull".',
  unreachable: 'Open Docker Desktop and turn on Model Runner with "docker desktop enable model-runner --tcp=12434", then try again.',
  fatal: 'Run "asterow doctor" to check the setup.',
}

export function abortError(): DOMException {
  return new DOMException('The request was cancelled.', 'AbortError')
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError())
    const cancel = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel)
      resolve()
    }, ms)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

async function attempt(provider: Provider, req: ChatRequest, signal: AbortSignal, onEvent?: (e: ProviderEvent) => void): Promise<ModelReply> {
  let text = ''
  let thinking = ''
  const toolCalls: ToolCall[] = []
  for await (const event of provider.chat(req, signal)) {
    onEvent?.(event)
    if (event.type === 'text') text += event.delta
    else if (event.type === 'thinking') thinking += event.delta
    else if (event.type === 'tool_call') toolCalls.push(event.call)
    else return { text, thinking, toolCalls, reason: event.reason, promptTokens: event.promptTokens, outputTokens: event.outputTokens }
  }
  throw new ProviderError('transient', 'The model stopped before its reply was finished.', HINTS.transient)
}

// One whole reply. Each retry starts the request again, so `onRetry` is the caller's cue to drop what `onEvent` showed of the failed one.
export async function collectReply(
  provider: Provider,
  req: ChatRequest,
  signal: AbortSignal,
  opts: {
    retries: number
    baseDelayMs: number
    onEvent?: (e: ProviderEvent) => void
    onRetry?: (info: RetryInfo) => void
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  },
): Promise<ModelReply> {
  const wait = opts.sleep ?? sleep
  for (let failed = 0; ; failed++) {
    if (signal.aborted) throw abortError()
    try {
      return await attempt(provider, req, signal, opts.onEvent)
    } catch (err) {
      if (signal.aborted) throw abortError()
      if (!(err instanceof ProviderError) || !RETRIED.includes(err.kind) || failed >= opts.retries) throw err
      const waitMs = Math.min(MAX_WAIT_MS, opts.baseDelayMs * 2 ** failed)
      opts.onRetry?.({ attempt: failed + 1, waitMs, error: err })
      await wait(waitMs, signal)
    }
  }
}
