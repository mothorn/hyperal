// The harness's own facts about a turn: the files the file tools changed and the commands that ran.
// The closing report and the compaction facts are built from this, never from the model's words.

import type { CheckStatus, CommandRecord, FileChange, Ledger, TestFileNote, TodoItem } from '../types.ts'
import { diffLines, splitLines, unifiedDiff } from '../util/diff.ts'
import { redactSecrets } from '../util/redact.ts'

const NOOP = /^(true|:|echo)(\s|$)|^exit\s+0$/
const PIPEFAIL = /\bset\s+-\w*o\s+pipefail\b/
// What may follow `||` and still leave a failure standing: a command that can only fail.
const FAILS = /^(false|exit(\s+[1-9]\d*)?|return(\s+[1-9]\d*)?)$/
const NEGATED = /^!(\s|$)/
const BLOCK = /^(if|then|else|elif|fi|while|until|do|done|for|case|esac)(\s|$)/
const HOUSEKEEPING = /^(rm|rmdir|mkdir|touch|mv|cp|ln|chmod|chown|kill|pkill|sleep|cd|export|unset|set|source|git|echo|printf|cat|ls|find)$/
const CHECKISH = /^(test|tests|spec|check|lint|typecheck|tsc|build|verify|validate|pytest|jest|vitest|mocha|eslint|ruff|mypy|clippy|rspec|phpunit|make)$/
const SKIP = /\.skip\(|\.only\(|\bxit\(|\bxdescribe\(|\b(it|test)\.todo\(|@pytest\.mark\.skip|@unittest\.skip|\bt\.Skip(f|Now)?\(|#\[ignore/
const FACT_FILES = 30
const FACT_CHARS = 160

interface Part {
  // The operator in front of this command: '' for the first, ';' also for a line break.
  op: '' | ';' | '&' | '&&' | '||' | '|'
  text: string
}

// Splits a command line at its operators, leaving quotes and $( ) alone. Subshell brackets are stripped,
// so what they hold is judged like the rest.
function split(command: string): Part[] {
  const parts: Part[] = []
  let op: Part['op'] = ''
  let text = ''
  let quote = ''
  let depth = 0
  const cut = (next: Part['op']): void => {
    parts.push({ op, text: text.replace(/^[\s({]+|[\s)}]+$/g, '') })
    op = next
    text = ''
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    const next = command[i + 1]
    if (quote) {
      if (c === '\\' && quote !== "'") text += c + (command[++i] ?? '')
      else {
        if (c === quote) quote = ''
        text += c
      }
    } else if (c === '\\') text += c + (command[++i] ?? '')
    else if (c === "'" || c === '"' || c === '`') {
      quote = c
      text += c
    } else if (c === '$' && next === '(') {
      depth++
      text += '$('
      i++
    } else if (depth > 0) {
      if (c === '(') depth++
      else if (c === ')') depth--
      text += c
    } else if (c === ';' || c === '\n') cut(';')
    else if (c === '|' && next === '|') {
      cut('||')
      i++
    } else if (c === '|') {
      cut('|')
      if (next === '&') i++
    } else if (c === '&' && next === '&') {
      cut('&&')
      i++
    } else if (c === '&' && next !== '>' && command[i - 1] !== '>') cut('&')
    else text += c
  }
  cut('')
  return parts
}

// Whether an exit status of 0 says anything. It doesn't when the command can't fail (true, :, echo, exit 0),
// when a pipe or a background job hides the status, when a fallback such as `|| true`, `|| cat log` or `; true`
// replaces it, or when a `!`, an `if` or a loop turns the failure into a success.
export function checkTrust(command: string): { trusted: boolean; noop: boolean } {
  const all = split(command)
  const live = all.filter((part) => part.text)
  const last = live.slice(Math.max(0, live.findLastIndex((part) => part.op === ';')))
  const noop = live.every((part) => NOOP.test(part.text))
  const masked =
    all.some((part) => part.op === '&') ||
    (last.some((part) => part.op === '|') && !PIPEFAIL.test(command)) ||
    last.some((part) => (part.op === '||' && !FAILS.test(part.text)) || NEGATED.test(part.text) || BLOCK.test(part.text)) ||
    last.every((part) => NOOP.test(part.text))
  return { trusted: !noop && !masked, noop }
}

export function isTestFile(path: string): boolean {
  const folders = path.split('/')
  const name = folders.pop() ?? ''
  return /\.(test|spec)\./.test(name) || /^test_.*\.py$/.test(name) || /_test\.(py|go)$/.test(name) || folders.some((folder) => /^(tests?|__tests__)$/i.test(folder))
}

function judge(rec: CommandRecord): CheckStatus {
  const status = rec.timedOut || rec.exitCode !== 0 ? 'failed' : checkTrust(rec.command).trusted ? 'passed' : 'untrusted'
  return { status, command: redactSecrets(rec.command), exitCode: rec.exitCode, lastLine: redactSecrets(rec.lastLine) }
}

// Whether a command could be a check of the work, judged by what it runs rather than by the names it is given.
function looksLikeCheck(command: string): boolean {
  return split(command).some((part) => {
    const words = part.text.split(/\s+/).filter((word) => word && !word.startsWith('-') && !word.includes('='))
    if (!words.length || HOUSEKEEPING.test(words[0]!)) return false
    return words.slice(0, 3).some((word) => (word.split('/').pop() ?? '').split(/[:._-]/).some((piece) => CHECKISH.test(piece)))
  })
}

const squash = (command: string): string => command.replace(/\s+/g, ' ').trim()

function isTodo(value: unknown): value is TodoItem {
  const item = value as TodoItem | null
  return typeof item?.text === 'string' && typeof item.done === 'boolean'
}

function isFileChange(value: unknown): value is FileChange {
  const file = value as FileChange | null
  return (
    typeof file?.path === 'string' &&
    typeof file.created === 'boolean' &&
    typeof file.deleted === 'boolean' &&
    typeof file.added === 'number' &&
    typeof file.removed === 'number'
  )
}

const brief = (text: string): string => (text.length > FACT_CHARS ? `${text.slice(0, FACT_CHARS)}...` : text)

export function createLedger(saved?: unknown): Ledger {
  const state = (saved && typeof saved === 'object' ? saved : {}) as { todos?: unknown; files?: unknown }
  let todos: TodoItem[] = Array.isArray(state.todos) ? state.todos.filter(isTodo) : []
  // Changes of the turns that are over. The running turn's own changes are in `turn` until the next one begins.
  let earlier = new Map<string, FileChange>((Array.isArray(state.files) ? state.files.filter(isFileChange) : []).map((file) => [file.path, file]))
  let turn = new Map<string, { before: string | null; after: string | null }>()
  // The last command of this turn that isn't read-only, and whether a file changed after it.
  let check: CommandRecord | null = null
  let stale = false

  const turnChanges = (): FileChange[] =>
    [...turn]
      .filter(([, file]) => file.before !== file.after)
      .map(([path, file]) => {
        const diff = unifiedDiff(path, file.before, file.after)
        return { path, created: file.before === null, deleted: file.after === null, added: diff.added, removed: diff.removed }
      })

  const sessionChanges = (): FileChange[] => {
    const all = new Map(earlier)
    for (const now of turnChanges()) {
      const was = all.get(now.path)
      if (!was) all.set(now.path, now)
      else if (was.created && now.deleted) all.delete(now.path)
      else all.set(now.path, { path: now.path, created: was.created, deleted: now.deleted, added: was.added + now.added, removed: was.removed + now.removed })
    }
    return [...all.values()]
  }

  const testFiles = (otherChanged: string[]): TestFileNote[] => [
    ...[...turn]
      .filter(([path, file]) => file.before !== file.after && isTestFile(path))
      .map(([path, file]) => ({
        path,
        deleted: file.after === null,
        skipAdded: diffLines(splitLines(file.before ?? ''), splitLines(file.after ?? '')).some((line) => line.op === '+' && SKIP.test(line.line)),
      })),
    ...otherChanged.filter(isTestFile).map((path) => ({ path, deleted: false, skipAdded: false })),
  ]

  return {
    beginTurn() {
      earlier = new Map(sessionChanges().map((file) => [file.path, file]))
      turn = new Map()
      check = null
      stale = false
    },
    noteUser() {},
    noteRead() {},
    noteFileChange(relPath, before, after) {
      if (before === after) return
      const seen = turn.get(relPath)
      if (seen) seen.after = after
      else turn.set(relPath, { before, after })
      stale = true
    },
    noteCommand(rec) {
      if (rec.readOnly) return
      // A check that has not passed stands until the same check, or another one, runs again; a cleanup can't clear it.
      if (check && !stale && judge(check).status !== 'passed' && squash(rec.command) !== squash(check.command) && !looksLikeCheck(rec.command)) return
      check = rec
      stale = false
    },
    setTodos(items) {
      todos = items.map((item) => ({ text: item.text, done: item.done }))
    },
    todos: () => todos.map((item) => ({ ...item })),
    needsCheck: () => stale && [...turn.values()].some((file) => file.before !== file.after),
    report(input) {
      const otherChanged = input.otherChanged.filter((path) => !turn.has(path))
      return {
        outcome: input.outcome,
        steps: input.steps,
        durationMs: input.durationMs,
        contextPct: input.contextPct,
        files: turnChanges(),
        otherChanged,
        check: check && !stale ? judge(check) : { status: 'none', command: null, exitCode: null, lastLine: '' },
        testFiles: testFiles(otherChanged),
        todosOpen: todos.filter((item) => !item.done).length,
        message: input.message,
      }
    },
    facts() {
      const files = sessionChanges()
      const lines = files.length ? ['Files changed in this session:'] : ['No files changed in this session yet.']
      for (const file of files.slice(0, FACT_FILES)) {
        lines.push(`- ${file.path} (${file.created ? 'new, ' : file.deleted ? 'deleted, ' : ''}+${file.added} -${file.removed})`)
      }
      if (files.length > FACT_FILES) lines.push(`- and ${files.length - FACT_FILES} more`)
      if (!check) lines.push('No check has run in this turn.')
      else {
        const ended = check.timedOut ? 'ran out of time' : check.exitCode === null ? 'was stopped before it exited' : `exited with code ${check.exitCode}`
        let line = `Last check: \`${brief(redactSecrets(check.command))}\` ${ended}.`
        if (check.lastLine) line += ` Its last line: ${brief(redactSecrets(check.lastLine))}`
        lines.push(line)
        if (stale) lines.push('Files changed after that check, so run it again.')
        else if (judge(check).status === 'untrusted') lines.push('That exit code proves nothing. Run the check by itself, with no pipe or fallback.')
      }
      const open = todos.filter((item) => !item.done)
      if (open.length) lines.push('Open todos:', ...open.map((item) => `- ${item.text}`))
      return lines.join('\n')
    },
    toJSON: () => ({ todos, files: sessionChanges() }),
  }
}
