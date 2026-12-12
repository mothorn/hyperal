import { LIMITS } from '../limits.ts'
import type { ChatMessage, Entry } from '../types.ts'

export type MessageEntry = Extract<Entry, { type: 'user' | 'assistant' | 'tool' }>
export type ToolEntry = Extract<Entry, { type: 'tool' }>

export interface LiveView {
  system: string | null
  // The newest compaction's summary, standing in for everything before `live`.
  summary: string | null
  live: MessageEntry[]
  cleared: Set<string>
}

const isMessage = (e: Entry): e is MessageEntry => e.type === 'user' || e.type === 'assistant' || e.type === 'tool'

export function liveView(entries: readonly Entry[]): LiveView {
  let system: string | null = null
  let summary: string | null = null
  let from = 0
  const cleared = new Set<string>()
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!
    if (e.type === 'session') system ??= e.system
    else if (e.type === 'clear') for (const id of e.toolEntryIds) cleared.add(id)
    else if (e.type === 'compaction') {
      const kept = entries.findIndex((x) => isMessage(x) && x.id === e.firstKeptId)
      summary = e.summary
      from = kept >= 0 ? kept : i
    }
  }
  return { system, summary, live: entries.slice(from).filter(isMessage), cleared }
}

export function clearedStub(e: ToolEntry): string {
  const target = e.target.replace(/\s+/g, ' ').trim().slice(0, 120)
  const what = target ? `${e.name} ${target}` : e.name
  return `${LIMITS.clearedStub}: ${what}${e.ok ? '' : ' (it failed)'}. Run it again if you need the output.]`
}

export function entryMessage(e: MessageEntry, cleared: ReadonlySet<string>): ChatMessage {
  if (e.type === 'user') return { role: 'user', content: e.text }
  if (e.type === 'tool') return { role: 'tool', content: cleared.has(e.id) ? clearedStub(e) : (e.ephemeral ?? e.content), tool_name: e.name, tool_call_id: e.callId }
  return e.toolCalls.length ? { role: 'assistant', content: e.text, tool_calls: e.toolCalls } : { role: 'assistant', content: e.text }
}

// Pure: the same entries always give the same bytes, so the start of the prompt stays stable between requests.
export function projectMessages(entries: readonly Entry[]): ChatMessage[] {
  const { system, summary, live, cleared } = liveView(entries)
  const messages: ChatMessage[] = []
  if (system !== null) messages.push({ role: 'system', content: system })
  if (summary !== null) messages.push({ role: 'user', content: summary })
  for (const e of live) messages.push(entryMessage(e, cleared))
  return messages
}
