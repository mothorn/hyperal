// Line input for the prompt when it isn't a terminal (a pipe, a file, or a terminal on only one side): lines come off one
// reader, the end of input reads as null, and an approval takes the first letter of the next line. In a terminal the
// interactive app reads raw keys instead (keys.ts, editor.ts).
import { createInterface } from 'node:readline'

export interface Input {
  readLine(prompt: string): Promise<string | null>
  // The key the line starts with, or "n" when it isn't one of `valid`.
  readKey(valid: string[]): Promise<string | null>
  close(): void
}

export function createInput(opts: { input: NodeJS.ReadStream; output: NodeJS.WriteStream }): Input {
  const { input, output } = opts
  const rl = createInterface({ input, terminal: false })
  const queued: string[] = []
  const waiting: ((line: string | null) => void)[] = []
  let ended = false
  rl.on('line', (line) => (waiting.shift() ?? ((value) => queued.push(value ?? '')))(line))
  rl.on('close', () => {
    ended = true
    for (const wake of waiting.splice(0)) wake(null)
  })
  const next = (): Promise<string | null> => {
    const line = queued.shift()
    if (line !== undefined) return Promise.resolve(line)
    if (ended) return Promise.resolve(null)
    return new Promise((resolve) => waiting.push(resolve))
  }
  return {
    async readLine(prompt) {
      output.write(prompt)
      return next()
    },
    async readKey(valid) {
      const line = await next()
      const key = (line ?? '').trim().slice(0, 1).toLowerCase()
      return valid.includes(key) ? key : valid.includes('n') ? 'n' : (valid[0] ?? '')
    },
    close: () => rl.close(),
  }
}
