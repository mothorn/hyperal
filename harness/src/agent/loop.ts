// The agent loop: the one owner of control flow. History lives in the session store, the wire format in the provider.
import { randomUUID } from 'node:crypto'
import { projectMessages } from '../context/project.ts'
import { composeSummary, planRelief, summaryMessages } from '../context/relief.ts'
import { collectReply } from '../provider/retry.ts'
import { changedSince, snapshotDirty } from '../session/gitstate.ts'
import { ProviderError } from '../types.ts'
import type { Budget, ChatRequest, Estimator, ModelReply, Outcome, Provider, ToolCall, ToolDef, ToolSchema, TurnReport } from '../types.ts'
import { repairToolCall } from './repair.ts'
import { runToolCalls, type Repeat, type RunDeps } from './toolrun.ts'

export interface LoopDeps extends Omit<RunDeps, 'offered' | 'tools'> {
  provider: Provider
  model: string
  tools: Map<string, ToolDef>
  // Tools this run adds on top of the session's saved list (web search, only when --web-search is on). They are never
  // written into the session, so a resumed session offers them only when its new run turns them on.
  liveTools?: ToolSchema[]
  estimator: Estimator
  budget: Budget
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

const SUMMARY_TOKENS = 700
const COMPACT_GAP = 3
const MAX_CUTS = 2

const NUDGES = {
  empty: 'Your last reply was empty. Reply with your answer, or call a tool.',
  cut: 'Your reply was cut off at the output limit. Take a smaller step: call one tool, or answer in fewer words.',
  check: "You changed files and haven't run a check since. Run the project's own check now and read the result, or say why none applies.",
  wrapUp: "You've used all the steps this turn allows. Don't call any more tools. Say what you did, what the last check showed, and what is left.",
} as const

const now = () => new Date().toISOString()
const isAbort = (error: unknown) => error instanceof Error && error.name === 'AbortError'

function frozenTools(deps: LoopDeps): ToolSchema[] {
  const live = deps.liveTools ?? []
  const added = new Set(live.map((schema) => schema.name))
  const head = deps.store.entries().find((entry) => entry.type === 'session')
  const saved = head?.type === 'session' ? head.tools : [...deps.tools.values()].map((tool) => tool.schema)
  return [...saved.filter((schema) => !added.has(schema.name)), ...live]
}

// Web search excerpts are read during the turn that fetched them and then dropped; the saved titles and links stay.
function dropEphemeral(deps: LoopDeps): void {
  for (const entry of deps.store.entries()) if (entry.type === 'tool' && entry.ephemeral !== undefined) delete entry.ephemeral
}

function request(deps: LoopDeps, messages: ChatRequest['messages'], tools: ToolSchema[], numPredict: number): ChatRequest {
  const { config } = deps
  return { model: deps.model, messages, tools, think: config.think, numCtx: config.contextTokens, numPredict, temperature: config.temperature, keepAlive: config.keepAlive }
}

function contextPct(deps: LoopDeps, tools: ToolSchema[]): number {
  return Math.round((100 * deps.estimator.estimate(projectMessages(deps.store.entries()), tools)) / deps.budget.window)
}

function say(deps: LoopDeps, text: string, level: 'info' | 'warn' = 'info'): void {
  deps.ui.handle({ type: 'note', level, text })
}

function synthetic(deps: LoopDeps, text: string): void {
  deps.store.append({ type: 'user', id: randomUUID(), text, synthetic: true, at: now() })
}

// Replaces everything before firstKeptId with a summary. The model writes it; when it can't, the ledger's own facts stand in.
async function compact(deps: LoopDeps, firstKeptId: string, signal: AbortSignal): Promise<void> {
  const entries = deps.store.entries()
  let written: string | null = null
  try {
    const reply = await collectReply(deps.provider, request(deps, summaryMessages(entries, firstKeptId, deps.budget, deps.estimator), [], SUMMARY_TOKENS), signal, {
      retries: 1,
      baseDelayMs: deps.config.retryBaseMs,
      sleep: deps.sleep,
    })
    written = reply.text.trim() || null
  } catch (error) {
    if (isAbort(error) || signal.aborted) throw error
  }
  const summary = composeSummary(written, entries, firstKeptId, deps.ledger.facts())
  deps.store.append({ type: 'compaction', summary, firstKeptId, at: now() })
  say(deps, written === null ? 'The context was nearly full and no summary could be written, so earlier steps were replaced by a list of the files and checks.' : 'The context was nearly full, so earlier steps were summarised.')
}

// Frees context at once, whatever the estimate says: /compact and the retry after a server overflow.
export async function forceRelief(deps: LoopDeps, signal: AbortSignal): Promise<boolean> {
  const tools = frozenTools(deps)
  const eager = { ...deps.budget, softLimit: 0 }
  for (let pass = 0; pass < 2; pass++) {
    const relief = planRelief(deps.store.entries(), tools, deps.estimator, eager)
    if (relief.kind === 'clear') deps.store.append({ type: 'clear', toolEntryIds: relief.toolEntryIds, at: now() })
    else if (relief.kind === 'compact') {
      await compact(deps, relief.firstKeptId, signal)
      return true
    }
  }
  return false
}

function finalText(reply: ModelReply): string {
  return reply.text.trim()
}

export async function runTurn(deps: LoopDeps, userText: string, signal: AbortSignal): Promise<TurnReport> {
  const { store, ui, ledger, config } = deps
  const tools = frozenTools(deps)
  const offered = tools.map((schema) => schema.name)
  const run: RunDeps = { ...deps, offered }
  const turn = store.entries().filter((entry) => entry.type === 'turn_start').length + 1
  const began = Date.now()

  store.append({ type: 'turn_start', turn, at: now() })
  store.append({ type: 'user', id: randomUUID(), text: userText, synthetic: false, at: now() })
  ledger.beginTurn()
  ledger.noteUser(userText)
  const before = await snapshotDirty(deps.workspace)

  let steps = 0
  let outcome = 'done' as Outcome
  let message: string | null = null
  const repeat: Repeat = { key: '', count: 0 }
  let lastCompact = Number.NEGATIVE_INFINITY
  let overflowed = false
  let empties = 0
  let cuts = 0
  let checked = false
  let answer = ''
  let wrapped = false

  const fail = (text: string, hint = ''): void => {
    outcome = 'error'
    message = hint ? `${text} ${hint}` : text
    ui.handle({ type: 'error', message: text, hint })
  }

  try {
    for (;;) {
      if (signal.aborted) throw new DOMException('cancelled', 'AbortError')
      const wrapUp = steps >= config.maxSteps
      if (wrapUp && !wrapped) {
        wrapped = true
        synthetic(deps, NUDGES.wrapUp)
      }

      for (let relief = planRelief(store.entries(), tools, deps.estimator, deps.budget); relief.kind !== 'none'; relief = planRelief(store.entries(), tools, deps.estimator, deps.budget)) {
        if (relief.kind === 'clear') {
          store.append({ type: 'clear', toolEntryIds: relief.toolEntryIds, at: now() })
          continue
        }
        if (steps - lastCompact < COMPACT_GAP) {
          fail("This step doesn't fit the context budget, even after a summary.", 'Start a new session, ask for a smaller step, or raise contextTokens in config.json if the model has room.')
          break
        }
        await compact(deps, relief.firstKeptId, signal)
        lastCompact = steps
      }
      if (outcome === 'error') break

      const messages = projectMessages(store.entries())
      let reply: ModelReply
      ui.handle({ type: 'thinking', active: true })
      try {
        reply = await collectReply(deps.provider, request(deps, messages, tools, config.outputTokens), signal, {
          retries: config.retries,
          baseDelayMs: config.retryBaseMs,
          sleep: deps.sleep,
          onEvent: (event) => {
            if (event.type === 'text') ui.handle({ type: 'text', delta: event.delta })
          },
          onRetry: (info) => {
            ui.handle({ type: 'discard' })
            say(deps, `${info.error.message} Trying again in ${Math.max(1, Math.round(info.waitMs / 1000))} s (${info.attempt} of ${config.retries}).`, 'warn')
          },
        })
      } catch (error) {
        if (error instanceof ProviderError && error.kind === 'overflow' && !overflowed) {
          overflowed = true
          ui.handle({ type: 'discard' })
          if (await forceRelief(deps, signal)) lastCompact = steps
          continue
        }
        throw error
      } finally {
        ui.handle({ type: 'thinking', active: false })
      }
      if (reply.promptTokens !== null) deps.estimator.calibrate(messages, tools, reply.promptTokens)

      let calls: ToolCall[] = reply.toolCalls.map((call) => ({ ...call, id: call.id || `call_${randomUUID().slice(0, 8)}` }))
      if (calls.length === 0 && !wrapUp) {
        const repaired = repairToolCall(reply.text, offered, () => `call_${randomUUID().slice(0, 8)}`)
        if (repaired) {
          calls = [repaired]
          ui.handle({ type: 'discard' })
        }
      }
      if (wrapUp) calls = []
      const text = calls.length && reply.toolCalls.length === 0 ? '' : reply.text
      store.append({ type: 'assistant', id: randomUUID(), text, toolCalls: calls, reason: reply.reason, promptTokens: reply.promptTokens, outputTokens: reply.outputTokens, at: now() })
      steps++

      if (wrapUp) {
        outcome = 'step-limit'
        message = `Stopped after ${config.maxSteps} steps. Say "continue" to go on.`
        answer = finalText(reply)
        break
      }

      if (calls.length === 0) {
        if (finalText(reply) === '') {
          if (++empties >= 2) {
            fail('The model sent two empty replies in a row.', 'Try again, or pick another model with --model.')
            break
          }
          synthetic(deps, NUDGES.empty)
          continue
        }
        empties = 0
        if (reply.reason === 'length' && cuts < MAX_CUTS) {
          cuts++
          synthetic(deps, NUDGES.cut)
          continue
        }
        if (ledger.needsCheck() && !checked) {
          checked = true
          synthetic(deps, NUDGES.check)
          continue
        }
        answer = finalText(reply)
        break
      }
      empties = 0

      const result = await runToolCalls(run, calls, { turn, step: steps, signal }, repeat)
      if (result.stuck) {
        outcome = 'stuck'
        message = 'The same call kept repeating, so the turn was stopped.'
        break
      }
    }
  } catch (error) {
    if (isAbort(error) || signal.aborted) {
      outcome = 'cancelled'
      message = null
    } else if (error instanceof ProviderError) fail(error.message, error.hint)
    else fail(`Something went wrong inside Asterow Workbench: ${error instanceof Error ? error.message : String(error)}.`, 'The session is saved, so you can continue it.')
  }

  dropEphemeral(deps)
  const otherChanged = await changedSince(deps.workspace, before).catch(() => [])
  if (answer !== '') ui.handle({ type: 'answer', text: answer })
  const report = ledger.report({ outcome, steps, durationMs: Date.now() - began, contextPct: contextPct(deps, tools), otherChanged, message })
  store.append({ type: 'turn_end', turn, outcome, report, ledger: ledger.toJSON(), at: now() })
  ui.handle({ type: 'done', report })
  return report
}
