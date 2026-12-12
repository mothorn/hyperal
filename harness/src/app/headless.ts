// `asterow -p "task"`: one turn with no prompt. Progress goes to stderr and the final answer to stdout, or with --json the events do.
import { runTurn } from '../agent/loop.ts'
import { createJsonRenderer } from '../ui/json.ts'
import { createRenderer } from '../ui/render.ts'
import { sanitize } from '../ui/sanitize.ts'
import { themeFor } from '../ui/theme.ts'
import { ProviderError } from '../types.ts'
import type { Config, LoopEvent, Outcome, Ui } from '../types.ts'
import { connect, openSession, startEvent } from './wire.ts'

export interface HeadlessOptions {
  config: Config
  cwd: string
  task: string
  json: boolean
  resume: string | null
}

const EXIT: Record<Outcome, number> = { done: 0, 'step-limit': 3, stuck: 3, error: 1, cancelled: 130 }
const HARD_STOP_MS = 2500
// A reader that closed the pipe (`asterow -p … --json | head -1`) gets what POSIX tools give it: a quiet stop, 128 + SIGPIPE.
export const PIPE_CLOSED = 141

export async function runHeadless(opts: HeadlessOptions): Promise<number> {
  const abort = new AbortController()
  let closed = false
  const gone = (error: unknown): boolean => {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'EPIPE') return false
    closed = true
    abort.abort()
    return true
  }
  const writer = (stream: NodeJS.WriteStream) => {
    stream.on('error', (error) => {
      if (!gone(error)) throw error
    })
    return (text: string): void => {
      if (closed) return
      try {
        stream.write(text)
      } catch (error) {
        if (!gone(error)) throw error
      }
    }
  }
  const out = writer(process.stdout)
  const err = writer(process.stderr)
  let answer = ''
  const shown: Ui = opts.json
    ? createJsonRenderer(out)
    : createRenderer({ write: err, theme: themeFor(process.env, Boolean(process.stderr.isTTY)), width: () => process.stderr.columns || 80, live: false })
  const ui: Ui = {
    handle(event: LoopEvent) {
      if (event.type === 'answer') answer = event.text
      if (!opts.json && (event.type === 'text' || event.type === 'answer' || event.type === 'thinking')) return
      shown.handle(event)
    },
  }

  let run
  let conn: Awaited<ReturnType<typeof connect>> | null = null
  try {
    conn = await connect(opts.config)
    const opened = await openSession(conn, { cwd: opts.cwd, resume: opts.resume, interactive: false, ui, approver: null })
    run = { conn, opened }
  } catch (error) {
    await conn?.web?.close()
    const provider = error instanceof ProviderError
    const message = error instanceof Error ? error.message : String(error)
    const hint = provider ? error.hint : ''
    // A path in the message has to stay on one line, so the text isn't re-wrapped.
    if (opts.json) ui.handle({ type: 'error', message, hint })
    else err(`${sanitize(`${message} ${hint}`.trim())}\n`)
    return provider ? 1 : 2
  }

  ui.handle(startEvent(run.conn, run.opened.store.id, opts.cwd, run.opened.resumed))
  const stop = () => {
    abort.abort()
    setTimeout(() => process.exit(130), HARD_STOP_MS).unref()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  const report = await runTurn(run.opened.deps, opts.task, abort.signal)
  process.off('SIGINT', stop)
  process.off('SIGTERM', stop)
  await run.conn.web?.close()
  if (!opts.json && answer !== '') out(`${sanitize(answer)}\n`)
  return closed ? PIPE_CLOSED : EXIT[report.outcome]
}
