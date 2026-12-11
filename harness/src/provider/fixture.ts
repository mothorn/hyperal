import { appendFileSync, readFileSync } from 'node:fs'
import { defaultConfig } from '../config.ts'
import { ProviderError } from '../types.ts'
import type { ChatRequest, FixtureScript, FixtureStep, ModelInfo, ModelSummary, Provider, ProviderEvent } from '../types.ts'
import { findModel, notInstalled } from './models.ts'
import { defaultRegistryFile, loadRegistry } from './registry.ts'
import { HINTS, abortError, sleep } from './retry.ts'

type Script = FixtureScript | ((req: ChatRequest, index: number) => FixtureStep)

const STALL_TICK_MS = 60_000

export function loadFixture(path: string): FixtureScript {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    throw new Error(`Can't load the fixture ${path}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { steps?: unknown }).steps)) {
    throw new Error(`${path} isn't a fixture: it needs a "steps" list.`)
  }
  return parsed as FixtureScript
}

async function* play(script: Script, req: ChatRequest, index: number, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
  if (signal.aborted) throw abortError()
  const step: FixtureStep | undefined = typeof script === 'function' ? script(req, index) : script.steps[index]
  if (step === undefined) {
    throw new ProviderError('fatal', `The fixture has no step for request ${index + 1}.`, 'Add a step to the fixture, or end the task sooner.')
  }
  if (typeof step !== 'object' || step === null || !('reply' in step || 'error' in step || 'stall' in step)) {
    throw new ProviderError('fatal', `Fixture step ${index + 1} needs "reply", "error" or "stall".`, 'Fix that step in the fixture.')
  }
  if ('error' in step) throw new ProviderError(step.error.kind, step.error.message, HINTS[step.error.kind])
  if ('stall' in step) {
    // Holds the process open the way a pending request does, until it is cancelled.
    for (;;) await sleep(STALL_TICK_MS, signal)
  }
  if (step.delayMs) await sleep(step.delayMs, signal)
  const { reply } = step
  if (reply.thinking) yield { type: 'thinking', delta: reply.thinking }
  if (reply.text) yield { type: 'text', delta: reply.text }
  for (const chunk of reply.chunks ?? []) {
    if (reply.chunkDelayMs) await sleep(reply.chunkDelayMs, signal)
    yield { type: 'text', delta: chunk }
  }
  for (const [i, call] of (reply.toolCalls ?? []).entries()) {
    yield { type: 'tool_call', call: { id: call.id ?? `call_${index + 1}_${i + 1}`, name: call.name, arguments: structuredClone(call.arguments) } }
  }
  yield { type: 'done', reason: reply.reason ?? 'stop', promptTokens: reply.promptTokens ?? null, outputTokens: reply.outputTokens ?? null }
}

export function createFixtureProvider(script: Script, opts: { logPath?: string } = {}): Provider & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = []
  const scripted = typeof script === 'function' ? undefined : script.models
  // Unless the script lists its own, the scripted endpoint has the registry's models and the stand-in, as a ready Studio would.
  const registered = loadRegistry(defaultRegistryFile())?.models.map((model) => ({ name: model.runtimeId, sizeBytes: 1e9, parameterSize: '' })) ?? []
  const models: ModelSummary[] = scripted ?? [...registered, { name: defaultConfig().standIn, sizeBytes: 1e9, parameterSize: '' }]
  return {
    id: 'fixture',
    requests,
    chat(req, signal) {
      const sent = structuredClone(req)
      requests.push(sent)
      if (opts.logPath) appendFileSync(opts.logPath, `${JSON.stringify(sent)}\n`)
      return play(script, sent, requests.length - 1, signal)
    },
    async listModels() {
      return structuredClone(models)
    },
    async describeModel(name): Promise<ModelInfo> {
      const model = findModel(models, name)
      if (!model) throw notInstalled(name, models)
      return { name: model.name, sizeBytes: model.sizeBytes, contextLength: null, capabilities: ['completion', 'tools', 'thinking', 'vision'] }
    },
  }
}
