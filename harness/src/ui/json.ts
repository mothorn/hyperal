import type { Ui } from '../types.ts'

// One JSON object per line. The turn's end is the `result` line a script reads the outcome from.
export function createJsonRenderer(write: (s: string) => void): Ui {
  return {
    handle(event) {
      const line = JSON.stringify(event.type === 'done' ? { type: 'result', outcome: event.report.outcome, report: event.report } : event)
      // JSON.stringify leaves DEL, the C1 controls, the line separators and the bidi overrides raw; a terminal may act on them.
      write(`${line.replace(/[\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)}\n`)
    },
  }
}
