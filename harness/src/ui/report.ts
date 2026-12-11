// The closing report of a turn. Every line comes from the TurnReport, which the harness builds from its ledger.
import type { Outcome, TurnReport } from '../types.ts'
import { clip, clipStart, firstLine, oneLine, type Piece, width, wrap, wrapPieces } from './sanitize.ts'
import { card, type Theme } from './theme.ts'

const OUTCOME: Record<Outcome, string> = {
  done: 'Done.',
  'step-limit': 'Stopped at the step limit.',
  stuck: 'Stopped: the same step kept repeating.',
  error: 'Stopped on an error.',
  cancelled: 'Stopped.',
}

const LABEL = 9
const LISTED = 8

export function duration(ms: number): string {
  if (ms >= 50 && ms < 950) return `${(ms / 1000).toFixed(1)} s`
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} s`
  return `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} s` : ''}`
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`

const pad = (text: string, columns: number): string => text + ' '.repeat(Math.max(0, columns - width(text)))

// A card when the terminal has room for one; under 40 columns, plain rows with each label on its own line.
export function renderReport(report: TurnReport, theme: Theme, columns = 80): string {
  const boxed = columns >= 40
  const inner = boxed ? Math.min(columns, 85) - 5 : Math.max(12, columns - 1)
  const room = boxed ? inner - LABEL : inner - 2
  const rows: string[] = []
  const section = (label: string, lines: string[]): void => {
    if (!boxed) {
      rows.push(theme.faint(label))
      for (const line of lines) rows.push(`  ${line}`)
      return
    }
    lines.forEach((line, i) => rows.push(`${theme.faint(pad(i === 0 ? label : '', LABEL))}${line}`))
  }

  const changed = report.files.length + report.otherChanged.length
  const extra: string[] = []
  if (report.outcome === 'done' && changed === 0) extra.push(' No files changed.')
  if (report.todosOpen > 0) extra.push(` ${plural(report.todosOpen, 'to-do')} still open.`)
  const headline: Piece<'outcome'>[] = [
    { text: OUTCOME[report.outcome], tag: 'outcome' },
    { text: extra.join(''), tag: undefined },
  ]
  const strong = report.outcome === 'done' || report.outcome === 'cancelled' ? theme.bold : theme.fail
  for (const row of wrapPieces(headline, inner)) rows.push(row.map((piece) => (piece.tag ? strong(piece.text) : piece.text)).join(''))
  if (report.message) for (const row of wrap(oneLine(report.message), inner).slice(0, 4)) rows.push(theme.sub(row))

  if (changed > 0) {
    const files = report.files.map((file) => ({
      path: oneLine(file.path),
      added: `+${file.added}`,
      removed: `-${file.removed}`,
      note: file.deleted ? 'deleted' : file.created ? 'new' : '',
    }))
    const counts = Math.max(0, ...files.map((file) => file.added.length + 1 + file.removed.length))
    const notes = Math.max(0, ...files.map((file) => file.note.length))
    const paths = Math.min(Math.max(0, ...files.map((file) => width(file.path))), Math.max(8, room - counts - 2 - (notes ? notes + 2 : 0)))
    const lines = files.map((file) => {
      const tally = pad(`${theme.pass(file.added)} ${theme.fail(file.removed)}`, counts)
      return `${pad(clipStart(file.path, paths), paths)}  ${file.note ? `${tally}  ${theme.faint(file.note)}` : tally.trimEnd()}`
    })
    if (report.otherChanged.length) {
      const named = report.otherChanged.slice(0, LISTED).map(oneLine).join(', ')
      const rest = report.otherChanged.length - LISTED
      for (const row of wrap(`by a command: ${named}${rest > 0 ? `, +${rest} more` : ''}`, room)) lines.push(theme.sub(row))
    }
    section('CHANGES', lines)
  }

  const check = report.check
  if (check.status === 'none') {
    if (changed > 0) section('CHECK', [`${theme.fail(theme.glyph.hollow)} no check ran after the last change`])
  } else {
    const verdict =
      check.status === 'passed'
        ? theme.pass(`${theme.glyph.done} passed`)
        : check.status === 'failed'
          ? theme.fail(`${theme.glyph.fail} failed`)
          : `${theme.fail(theme.glyph.hollow)} ran, but its result can't be trusted`
    const lead = `${verdict}${theme.faint(theme.glyph.sep)}${check.exitCode === null ? 'no exit code' : `exit ${check.exitCode}`}`
    const command = oneLine(check.command ?? '')
    const beside = room - width(lead) - theme.glyph.sep.length
    const lines = !command ? [lead] : beside >= Math.min(width(command), 16) ? [`${lead}${theme.faint(theme.glyph.sep)}${clip(command, beside)}`] : [lead, clip(command, room)]
    const last = firstLine(check.lastLine)
    if (last) lines.push(theme.faint(clip(last, room)))
    section('CHECK', lines)
  }

  if (report.testFiles.length) {
    const paths = Math.min(Math.max(...report.testFiles.map((file) => width(oneLine(file.path)))), Math.max(12, room - 30))
    section(
      'TESTS',
      report.testFiles.map((file) => {
        const flags = [...(file.deleted ? ['deleted'] : []), ...(file.skipAdded ? ['skip marker added'] : [])]
        return `${pad(clipStart(oneLine(file.path), paths), paths)}  ${flags.length ? theme.fail(flags.join(', ')) : theme.sub('changed')}`
      }),
    )
  }

  section('CONTEXT', [theme.faint([`${Math.round(report.contextPct)}% used`, plural(report.steps, 'step'), duration(report.durationMs)].join(theme.glyph.sep))])
  if (report.files.length) rows.push(theme.faint(`/diff to review${theme.glyph.sep}/undo to take it back`))
  return boxed ? card(theme, rows.map((row) => clip(row, inner, theme.glyph.more)), 0) : `${rows.map((row) => clip(row, inner, theme.glyph.more)).join('\n')}\n`
}
