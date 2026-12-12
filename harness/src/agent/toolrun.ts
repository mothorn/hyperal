// The one place a model's tool call is checked, authorised, run and recorded.
import { randomUUID } from 'node:crypto'
import { LIMITS, scale } from '../limits.ts'
import { addGrant, decide } from '../permission/policy.ts'
import { boundText } from '../tools/bound.ts'
import { normalizeToolName, prepareCall } from '../tools/validate.ts'
import { ToolError } from '../types.ts'
import type { Approver, CheckpointStore, Config, FileTracker, Ledger, LoopEvent, PermissionRequest, PolicyState, SessionStore, ToolCall, ToolContext, ToolDef, ToolOutcome, Ui } from '../types.ts'
import { redactSecrets } from '../util/redact.ts'

export interface RunDeps {
  tools: Map<string, ToolDef>
  offered: string[]
  config: Config
  workspace: string
  store: SessionStore
  files: FileTracker
  checkpoints: CheckpointStore
  ledger: Ledger
  policy: PolicyState
  approver: Approver | null
  ui: Ui
}

export interface Repeat {
  key: string
  count: number
}

const AVOID_REPEAT = 3
const GIVE_UP = 5

type Planned =
  | { kind: 'refuse'; call: ToolCall; name: string; content: string }
  | { kind: 'run'; call: ToolCall; name: string; tool: ToolDef; args: Record<string, unknown>; notes: string[] }

interface Settled {
  call: ToolCall
  name: string
  target: string
  ok: boolean
  content: string
  // Read by the model until the turn ends, never saved (ToolOutcome.ephemeral).
  ephemeral?: string
}

const firstLine = (text: string): string => text.split('\n').find((line) => line.trim() !== '')?.trim() ?? ''

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function plan(deps: RunDeps, calls: ToolCall[], repeat: Repeat): { planned: Planned[]; stuck: boolean } {
  let stuck = false
  const planned = calls.map((call): Planned => {
    const name = normalizeToolName(call.name, deps.offered)
    const key = `${name ?? call.name}${stable(call.arguments)}`
    repeat.count = key === repeat.key ? repeat.count + 1 : 1
    repeat.key = key
    if (stuck) return { kind: 'refuse', call, name: name ?? call.name, content: 'Skipped: the turn was stopped because the same call kept repeating.' }
    if (repeat.count >= GIVE_UP) {
      stuck = true
      return { kind: 'refuse', call, name: name ?? call.name, content: `Stopped: this exact call ran ${repeat.count} times in a row. The turn ends here.` }
    }
    if (repeat.count >= AVOID_REPEAT) {
      const content = `Not run: this exact call came ${repeat.count} times in a row. Change your approach: read something new, change the arguments, or explain what is blocking you.`
      return { kind: 'refuse', call, name: name ?? call.name, content }
    }
    if (name === null) return { kind: 'refuse', call, name: call.name, content: `There is no tool called "${call.name}". The tools are: ${deps.offered.join(', ')}.` }
    const tool = deps.tools.get(name)
    if (!tool) return { kind: 'refuse', call, name, content: `The tool "${name}" isn't available in this session. The tools are: ${deps.offered.join(', ')}.` }
    const prepared = prepareCall(tool.schema, call.arguments)
    if (!prepared.ok) return { kind: 'refuse', call, name, content: prepared.error }
    return { kind: 'run', call, name, tool, args: prepared.args, notes: prepared.notes }
  })
  return { planned, stuck }
}

// What the interface and the JSON stream receive of a step or a confirm card: what a command printed or was typed with can hold a token.
function scrubbed(event: LoopEvent): LoopEvent {
  if (event.type === 'step' && event.phase === 'end') {
    return { ...event, target: redactSecrets(event.target), summary: redactSecrets(event.summary), preview: redactSecrets(event.preview) }
  }
  if (event.type === 'step') return { ...event, target: redactSecrets(event.target) }
  if (event.type === 'confirm') return { ...event, request: { ...event.request, target: redactSecrets(event.request.target), preview: redactSecrets(event.request.preview) } }
  return event
}

function bounded(deps: RunDeps, text: string): string {
  return boundText(redactSecrets(text), scale(LIMITS.resultChars, deps.config.contextTokens)).text
}

function refused(request: PermissionRequest, reason: string | undefined): string {
  const why = reason?.trim()
  return `The user refused this ${request.tool} call${why ? ` and said: ${why}` : ''}. Don't repeat it as it was. Do what they asked, or ask them what they'd like instead.`
}

export async function runToolCalls(
  deps: RunDeps,
  calls: ToolCall[],
  at: { turn: number; step: number; signal: AbortSignal },
  repeat: Repeat,
): Promise<{ stuck: boolean }> {
  const { planned, stuck } = plan(deps, calls, repeat)
  const show = (event: LoopEvent): void => deps.ui.handle(scrubbed(event))
  let approvals: Promise<unknown> = Promise.resolve()
  const approve = (request: PermissionRequest) => {
    const answer = approvals.then(async () => {
      show({ type: 'confirm', request })
      return deps.approver!.ask(request)
    })
    approvals = answer.catch(() => undefined)
    return answer
  }

  const ctx: ToolContext = {
    workspace: deps.workspace,
    sessionDir: deps.store.dir,
    signal: at.signal,
    config: deps.config,
    files: deps.files,
    checkpoints: deps.checkpoints,
    ledger: deps.ledger,
    turn: at.turn,
    step: at.step,
  }

  const invoke = async (item: Extract<Planned, { kind: 'run' }>): Promise<ToolOutcome> => {
    const work = await item.tool.plan(item.args, ctx)
    const request = work.permission
    if (request) {
      const verdict = decide(request, deps.policy)
      if (verdict.action === 'deny') return { ok: false, content: verdict.reason, display: { target: request.target, summary: firstLine(verdict.reason) } }
      if (verdict.action === 'ask') {
        if (!deps.approver) {
          const content = "This needs the user's approval, and nobody is here to give it. Pick another way, or tell the user what you'd have done."
          return { ok: false, content, display: { target: request.target, summary: 'needs approval' } }
        }
        const answer = await approve(request)
        if (answer.answer === 'no') return { ok: false, content: refused(request, answer.reason), display: { target: request.target, summary: 'refused by the user' } }
        if (answer.answer === 'always' && request.grantKey !== null) addGrant(deps.policy, request)
      }
    }
    return work.run()
  }

  const settle = async (item: Planned, skipped: string | null): Promise<Settled> => {
    if (item.kind === 'refuse') {
      show({ type: 'step', phase: 'end', call: item.call, target: '', ok: false, summary: firstLine(item.content), preview: item.content, durationMs: 0 })
      return { call: item.call, name: item.name, target: '', ok: false, content: item.content }
    }
    let target = ''
    try {
      target = item.tool.target(item.args)
    } catch {
      target = ''
    }
    const note = skipped ?? (at.signal.aborted ? 'Cancelled by the user before this call ran.' : null)
    if (note !== null) {
      show({ type: 'step', phase: 'end', call: item.call, target, ok: false, summary: firstLine(note), preview: note, durationMs: 0 })
      return { call: item.call, name: item.name, target, ok: false, content: note }
    }
    show({ type: 'step', phase: 'begin', call: item.call, target })
    const began = Date.now()
    let outcome: ToolOutcome
    try {
      outcome = await invoke(item)
    } catch (error) {
      const message = error instanceof ToolError ? error.message : `${item.name} failed: ${error instanceof Error ? error.message : String(error)}`
      outcome = { ok: false, content: message, display: { target, summary: firstLine(message) } }
    }
    let content = bounded(deps, outcome.content)
    if (item.notes.length) content += `\n${item.notes.join(' ')}`
    const shown = outcome.display.target || target
    show({
      type: 'step',
      phase: 'end',
      call: item.call,
      target: shown,
      ok: outcome.ok,
      summary: outcome.display.summary,
      preview: outcome.display.preview ?? (outcome.ok ? '' : content),
      durationMs: Date.now() - began,
    })
    const ephemeral = outcome.ephemeral === undefined ? undefined : bounded(deps, outcome.ephemeral)
    return { call: item.call, name: item.name, target: shown, ok: outcome.ok, content, ...(ephemeral === undefined ? {} : { ephemeral }) }
  }

  const record = (done: Settled): void => {
    const at = new Date().toISOString()
    const ephemeral = done.ephemeral === undefined ? {} : { ephemeral: done.ephemeral }
    deps.store.append({ type: 'tool', id: randomUUID(), callId: done.call.id, name: done.name, ok: done.ok, content: done.content, target: done.target, at, ...ephemeral })
  }

  const readOnly = (item: Planned | undefined): boolean => item?.kind === 'run' && item.tool.readOnly
  let skip: string | null = null
  for (let i = 0; i < planned.length; ) {
    const item = planned[i]!
    if (readOnly(item)) {
      let end = i
      while (readOnly(planned[end])) end++
      for (let from = i; from < end; from += 4) {
        const group = planned.slice(from, Math.min(end, from + 4))
        for (const done of await Promise.all(group.map((one) => settle(one, skip)))) record(done)
      }
      i = end
      continue
    }
    const done = await settle(item, skip)
    record(done)
    if (!done.ok && item.kind === 'run') skip = `Skipped: an earlier call in this message (${item.name}) failed, so this one didn't run. Look at that failure, then call again if it is still needed.`
    i++
  }
  return { stuck }
}
