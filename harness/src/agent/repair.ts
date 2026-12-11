import { normalizeToolName } from '../tools/validate.ts'
import type { ToolCall } from '../types.ts'

const BLOCK = /^<tool_call>\s*([\s\S]*?)\s*<\/tool_call>$/

// A small model sometimes writes its tool call as text. Only a reply that is nothing but one call counts:
// the same shape inside a longer reply or a code fence is something the model is showing, not asking for.
export function repairToolCall(text: string, offered: string[], newId: () => string): ToolCall | null {
  const whole = text.trim()
  const inner = BLOCK.exec(whole)?.[1] ?? (whole.startsWith('{') && whole.endsWith('}') ? whole : null)
  if (inner === null) return null
  let value: unknown
  try {
    value = JSON.parse(inner)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { name, arguments: given } = value as { name?: unknown; arguments?: unknown }
  const known = typeof name === 'string' ? normalizeToolName(name, offered) : null
  if (known === null) return null
  let args: unknown = given ?? {}
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args)
    } catch {
      return null
    }
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return null
  return { id: newId(), name: known, arguments: args as Record<string, unknown> }
}
