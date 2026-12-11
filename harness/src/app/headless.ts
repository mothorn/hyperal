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

const out = (text: string) => process.stdout.write(text)
const err = (text: string) => process.stderr.write(text)

export async function runHeadless(opts: HeadlessOptions): Promise<number> {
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
  try {
    const conn = await connect(opts.config)
    const opened = await openSession(conn, { cwd: opts.cwd, resume: opts.resume, interactive: false, ui, approver: null })
    run = { conn, opened }
  } catch (error) {
    const provider = error instanceof ProviderError
    const message = error instanceof Error ? error.message : String(error)
    const hint = provider ? error.hint : ''
    // A path in the message has to stay on one line, so the text isn't re-wrapped.
    if (opts.json) ui.handle({ type: 'error', message, hint })
    else err(`${sanitize(`${message} ${hint}`.trim())}\n`)
    return provider ? 1 : 2
  }

  ui.handle(startEvent(run.conn, run.opened.store.id, opts.cwd, run.opened.resumed))
  const abort = new AbortController()
  const stop = () => {
    abort.abort()
    setTimeout(() => process.exit(130), HARD_STOP_MS).unref()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  const report = await runTurn(run.opened.deps, opts.task, abort.signal)
  process.off('SIGINT', stop)
  process.off('SIGTERM', stop)
  if (!opts.json && answer !== '') out(`${sanitize(answer)}\n`)
  return EXIT[report.outcome]
}
