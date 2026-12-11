import type { Budget, ChatMessage, Config, Estimator, ToolSchema } from '../types.ts'

const CHARS_PER_TOKEN = 3.5
// Text added since the last measured request is counted with this margin on top.
const UNMEASURED_MARGIN = 1.2
const SOFT_SHARE = 0.8

export function makeBudget(config: Config): Budget {
  const promptRoom = config.contextTokens - config.outputTokens
  return { window: config.contextTokens, reserve: config.outputTokens, promptRoom, softLimit: Math.floor(promptRoom * SOFT_SHARE) }
}

function pieces(messages: ChatMessage[], tools: ToolSchema[]): string[] {
  return [JSON.stringify(tools), ...messages.map((m) => JSON.stringify(m))]
}

const total = (parts: string[]) => parts.reduce((n, p) => n + p.length, 0)

export function createEstimator(): Estimator {
  let base: { tokens: number; chars: number; parts: Map<string, number> } | null = null
  return {
    estimate(messages, tools) {
      const parts = pieces(messages, tools)
      if (!base) return Math.ceil(total(parts) / CHARS_PER_TOKEN)
      const unseen = new Map(base.parts)
      let known = 0
      let added = 0
      for (const p of parts) {
        const left = unseen.get(p) ?? 0
        if (left > 0) {
          unseen.set(p, left - 1)
          known += p.length
        } else added += p.length
      }
      // The whole measured request is still there: its count stands as it is. Otherwise what is left of it keeps its measured rate.
      const measured = known === base.chars ? base.tokens : (base.tokens * known) / base.chars
      return Math.ceil(measured + (added / CHARS_PER_TOKEN) * UNMEASURED_MARGIN)
    },
    calibrate(messages, tools, promptTokens) {
      const parts = pieces(messages, tools)
      const chars = total(parts)
      // A count under an eighth of the characters is a prompt the server cut or only partly counted
      // (NoCap's agent track measured both), so it can't be the base.
      if (!Number.isFinite(promptTokens) || promptTokens < chars / 8) return
      const counts = new Map<string, number>()
      for (const p of parts) counts.set(p, (counts.get(p) ?? 0) + 1)
      base = { tokens: promptTokens, chars, parts: counts }
    },
  }
}
