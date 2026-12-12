import { readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { isSecretPath } from '../tools/paths.ts'
import type { Risk } from '../types.ts'
import { realPath } from './sandbox.ts'

export interface Classification {
  risk: Risk
  grantKey: string | null
  readOnly: boolean
}

interface Segment {
  text: string
  words: string[]
  // Per word, where the first unquoted glob or brace list sits (bash expands that word into other words), or -1.
  globs: number[]
  piped: boolean
}

const MAX_DEPTH = 4
const GLOB_LIMIT = 5000
const GLOB_ENTRIES = 50000
const GLOB_PART = 1024
const LONG_CLUSTER = 256
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

const READ_ONLY = new Set([
  'ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'file', 'stat', 'du', 'tree', 'which', 'date', 'rg', 'grep', 'find', 'sort',
  'uniq', 'cut', 'nl', 'diff', 'basename', 'dirname', 'realpath', 'echo', 'true', 'git',
])
const FIND_WRITES = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls'])
const GIT_PLAIN = new Set(['status', 'diff', 'log', 'show', 'blame', 'ls-files', 'rev-parse', 'describe', 'shortlog', 'grep'])
const GIT_BRANCH_FLAGS = new Set(['-a', '-r', '-v', '-vv', '--all', '--remotes', '--verbose', '--list', '--show-current'])
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])
const WRAPPERS = new Set(['env', 'nohup', 'time', 'command', 'exec', 'nice', 'xargs', 'sudo', 'doas', 'timeout', 'watch', 'builtin', 'stdbuf', 'caffeinate', 'setsid'])
const ALWAYS_DANGER = new Set(['sudo', 'doas', 'shutdown', 'reboot', 'halt', 'dd', 'killall', 'launchctl', 'diskutil'])
const WITH_SUBCOMMAND = new Set([
  'git', 'bun', 'bunx', 'npm', 'npx', 'pnpm', 'yarn', 'cargo', 'go', 'make', 'docker', 'python', 'python3', 'node', 'deno', 'ruby', 'perl',
])
const INLINE_FLAGS: Record<string, RegExp> = {
  python: /^-[a-zA-Z]*c/,
  python3: /^-[a-zA-Z]*c/,
  node: /^(-e|-p|--eval|--print)$/,
  deno: /^(-e|--eval)$/,
  bun: /^(-e|-p|--eval|--print)$/,
  perl: /^-[a-zA-Z]*e/,
  ruby: /^-[a-zA-Z]*e/,
  php: /^-r$/,
}
const SHELL_PROGRAM_FLAG = /^-[a-zA-Z]*c[a-zA-Z]*$/
const SOURCERS = new Set(['.', 'source'])
const FIND_RUNS = new Set(['-exec', '-execdir', '-ok', '-okdir'])
// Read-only commands that take every word after a lone -- as an operand. find, echo, tree, which, date and pwd are left out.
const END_OF_OPTIONS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'file', 'stat', 'du', 'rg', 'grep', 'sort', 'cut', 'nl', 'diff', 'basename', 'dirname', 'realpath', 'git'])
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '('])

// Splits a command on unquoted &&, ||, ;, |, & and newlines, and unquotes the words of each part the way bash does. A comment and
// the body of a heredoc are skipped, as bash skips them.
function scan(command: string): Segment[] {
  const segments: Segment[] = []
  let words: string[] = []
  let globs: number[] = []
  let word = ''
  let glob = -1
  let bracket = -1
  let brace = -1
  let listed = false
  let inWord = false
  let quote: '"' | "'" | null = null
  let start = 0
  let piped = false
  let heredocs: { end: string; tabs: boolean }[] = []
  const endWord = (): void => {
    if (inWord) {
      words.push(word)
      globs.push(glob)
    }
    word = ''
    glob = -1
    bracket = -1
    brace = -1
    listed = false
    inWord = false
  }
  // A [ is a glob only once a ] closes it in the same word.
  const closes = (ch: string): void => {
    if (ch === ']' && bracket >= 0 && (glob < 0 || bracket < glob)) glob = bracket
  }
  const endSegment = (end: number, nextPiped: boolean): void => {
    endWord()
    const text = command.slice(start, end).trim()
    if (text !== '') segments.push({ text, words, globs, piped })
    words = []
    globs = []
    piped = nextPiped
  }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote) {
      if (ch === quote) quote = null
      else if (quote === '"' && ch === '\\' && i + 1 < command.length) {
        i++
        if (command[i] !== '\n') word += command[i]
      } else {
        closes(ch)
        word += ch
      }
      continue
    }
    if (ch === '\\' && command[i + 1] === '\n') {
      i++
    } else if (ch === '\\' && i + 1 < command.length) {
      word += command[++i]
      inWord = true
    } else if (ch === "'" || ch === '"') {
      quote = ch
      inWord = true
    } else if (ch === ' ' || ch === '\t' || ch === '\r') {
      endWord()
    } else if (ch === '#' && !inWord) {
      while (i + 1 < command.length && command[i + 1] !== '\n') i++
    } else if (ch === '&' && (command[i - 1] === '>' || command[i - 1] === '<' || command[i + 1] === '>')) {
      word += ch
      inWord = true
    } else if (ch === '\n' || ch === ';' || ch === '|' || ch === '&') {
      const doubled = ((ch === '|' || ch === '&') && command[i + 1] === ch) || (ch === '|' && command[i + 1] === '&')
      endSegment(i, ch === '|' && command[i + 1] !== '|')
      if (doubled) i++
      if (ch === '\n') {
        for (const { end, tabs } of heredocs) {
          for (let line = i + 1; ; ) {
            const stop = command.indexOf('\n', line) < 0 ? command.length : command.indexOf('\n', line)
            i = stop
            if ((tabs ? command.slice(line, stop).replace(/^\t+/, '') : command.slice(line, stop)) === end || stop >= command.length) break
            line = stop + 1
          }
        }
        heredocs = []
      }
      start = i + 1
    } else {
      if (ch === '<' && command[i + 1] === '<' && command[i - 1] !== '<' && command[i + 2] !== '<') {
        const opened = /^<<(-?)[ \t]*((?:[^\s;|&<>()'"\\]|'[^']*'|"[^"]*"|\\.)+)/.exec(command.slice(i))
        if (opened) heredocs.push({ end: opened[2]!.replace(/['"\\]/g, ''), tabs: opened[1] === '-' })
      }
      if ((ch === '*' || ch === '?') && glob < 0) glob = word.length
      if (ch === '[' && bracket < 0) bracket = word.length
      closes(ch)
      // A brace list ({a,b} or {1..3}) expands too; {} and {a} stay as typed.
      if (ch === '{' && brace < 0) brace = word.length
      else if (brace >= 0 && (ch === ',' || (ch === '.' && word.endsWith('.')))) listed = true
      else if (ch === '}' && listed && (glob < 0 || brace < glob)) glob = brace
      word += ch
      inWord = true
    }
  }
  endSegment(command.length, false)
  return segments
}

export function splitCommand(command: string): string[] {
  return scan(command).map((segment) => segment.text)
}

// True when part of the command runs from text this scan cannot see into.
export function isOpaque(command: string): boolean {
  return /`|\$\(|<\(|>\(/.test(command)
}

const base = (word: string): string => basename(word)

// Text this scan cannot read the program of: it holds a substitution, or it is a lone expansion.
const unreadable = (text: string): boolean => isOpaque(text) || text.startsWith('$')

// ---------- expansion ----------

const STAR = '\0*'
const ONE = '\0?'

// The end of the bracket expression that opens at `at`, or -1 when no ] closes it (bash then takes the [ as a plain character).
function bracketEnd(chars: string[], at: number): number {
  let j = at + 1
  if (chars[j] === '!' || chars[j] === '^') j++
  if (chars[j] === ']') j++
  for (; j < chars.length; j++) {
    if (chars[j] === ']') return j
    const kind = chars[j + 1]
    if (chars[j] === '[' && kind !== undefined && ':=.'.includes(kind)) {
      // A class name is short ([:alpha:]); past that the [ is an ordinary member.
      for (let k = j + 2; k + 1 < chars.length && k < j + 16; k++) {
        if (chars[k] === kind && chars[k + 1] === ']') {
          j = k + 1
          break
        }
      }
    }
  }
  return -1
}

// A glob as tokens: any run, any one character (? or a whole bracket expression, which matches at most what any character does),
// or a literal character. Quoting is gone by now, so a quoted * counts as a glob too, which only ever matches more. Once one [ has
// no closing ], no later one has either.
function globTokens(pattern: string): string[] {
  const chars = [...pattern]
  const tokens: string[] = []
  let closable = true
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!
    const end = ch === '[' && closable ? bracketEnd(chars, i) : -1
    if (ch === '[' && end < 0) closable = false
    if (ch === '*') tokens.push(STAR)
    else if (ch === '?') tokens.push(ONE)
    else if (end > 0) {
      tokens.push(ONE)
      i = end
    } else tokens.push(ch)
  }
  return tokens
}

// Whether a glob's tokens match a name, in time bounded by their lengths whatever the pattern.
function globMatch(tokens: string[], name: string): boolean {
  const chars = [...name]
  let p = 0
  let n = 0
  let star = -1
  let mark = 0
  while (n < chars.length) {
    if (p < tokens.length && tokens[p] !== STAR && (tokens[p] === ONE || tokens[p] === chars[n])) {
      p++
      n++
    } else if (p < tokens.length && tokens[p] === STAR) {
      star = p++
      mark = n
    } else if (star >= 0) {
      p = star + 1
      n = ++mark
    } else return false
  }
  while (tokens[p] === STAR) p++
  return p === tokens.length
}

// The paths bash expands a glob to, one part at a time: a part with no glob character is taken as typed, and only a part that starts
// with a dot matches dot names, . and .. included. Links are followed as bash follows them. Null past the limits.
function expandGlob(pattern: string, root: string): string[] | null {
  const absolute = pattern.startsWith('/')
  let found = [{ typed: absolute ? '/' : '', dir: absolute ? '/' : `${root}/` }]
  let entries = 0
  for (const part of pattern.split('/')) {
    if (part === '') continue
    if (!/[*?[]/.test(part)) {
      found = found.map((at) => ({ typed: `${at.typed}${part}/`, dir: `${at.dir}${part}/` }))
      continue
    }
    if (part.length > GLOB_PART) return null
    const tokens = globTokens(part)
    const next: typeof found = []
    for (const at of found) {
      let names: string[]
      try {
        names = readdirSync(at.dir)
      } catch {
        continue
      }
      if (part.startsWith('.')) names.push('.', '..')
      for (const name of names) {
        if (++entries > GLOB_ENTRIES) return null
        if (name.startsWith('.') && !part.startsWith('.')) continue
        if (!globMatch(tokens, name)) continue
        if (next.push({ typed: `${at.typed}${name}/`, dir: `${at.dir}${name}/` }) > GLOB_LIMIT) return null
      }
    }
    found = next
  }
  return found.map((at) => at.typed.slice(0, -1) || '/')
}

// A word bash could turn into one starting with -, which the program would read as an option: a glob or brace list that can
// start one, or a substitution, whose result is also split into words. A glob after the = of a long option (--include=*.ts)
// only changes that option's value.
function mayBeOption(word: string, glob: number): boolean {
  if (/[$`]/.test(word)) return true
  if (glob < 0 || (glob > 0 && !word.startsWith('-'))) return false
  const equals = word.indexOf('=')
  return glob === 0 || !word.startsWith('--') || equals < 0 || equals > glob
}

// Where options end: at the first lone -- that no option before it could take as its value.
function optionsEnd(args: string[]): number {
  for (let i = 0; i < args.length; i++) if (args[i] === '--' && (i === 0 || !args[i - 1]!.startsWith('-'))) return i
  return args.length
}

// True when a glob in the arguments could hand the program an option it was not seen to get.
function globOption(args: string[], globs: number[], endsOptions: boolean): boolean {
  const end = endsOptions ? optionsEnd(args) : args.length
  return args.some((arg, i) => i < end && mayBeOption(arg, globs[i] ?? -1))
}

// ---------- danger ----------

function isForceOrRecursive(flag: string): boolean {
  return /^-[a-zA-Z]*[rRf]/.test(flag) || flag === '--recursive' || flag === '--force' || flag === '--no-preserve-root'
}

function hasDanger(segments: Segment[], depth: number): boolean {
  if (depth > MAX_DEPTH) return true
  return segments.some((segment) => segmentDanger(segment, depth))
}

// A command starts a segment, and also follows a keyword or a word ending in ), as in a case branch (x) rm …) or a function (f() {).
function segmentDanger(segment: Segment, depth: number): boolean {
  const words = [...segment.words]
  return words.some((_, at) => (at === 0 || KEYWORDS.has(words[at - 1]!) || words[at - 1]!.endsWith(')')) && commandDanger(words, at, segment, depth))
}

function commandDanger(words: string[], from: number, segment: Segment, depth: number): boolean {
  let first = from
  for (; first < words.length; first++) {
    const word = words[first]!
    if (ASSIGNMENT.test(word) || KEYWORDS.has(word)) continue
    if (/^[({]./.test(word)) words[first] = word.replace(/^[({]+/, '')
    break
  }
  const head = words[first]
  if (head === undefined) return false
  if (/[$`]/.test(head) || segment.globs[first]! >= 0) return true
  const name = base(head)
  const wide = WRAPPERS.has(name) || SHELLS.has(name) || SOURCERS.has(name) || name === 'find' || name === 'eval'
  for (let at = first; at < (wide ? words.length : first + 1); at++) {
    if (wordDanger(words, at, segment, depth)) return true
    if (name === 'find' && FIND_RUNS.has(words[at]!) && segment.globs[at + 1]! >= 0) return true
  }
  return false
}

// Where the word a wrapper such as env or timeout goes on to run may sit: past flags, assignments and numbers, the first word that
// doesn't follow a flag, and every word before it that does, since that flag may or may not take a value.
function wrapped(words: string[], at: number): number[] {
  const found: number[] = []
  for (let i = at + 1; i < words.length; i++) {
    const word = words[i]!
    if (word.startsWith('-') || ASSIGNMENT.test(word) || /^\d+(\.\d+)?[smhd]?$/.test(word)) continue
    found.push(i)
    if (!words[i - 1]!.startsWith('-')) break
  }
  return found
}

// The command line env -S (or --split-string) splits into words and runs, or null when there is none.
function splitString(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg.startsWith('--split-string')) return arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : (args[i + 1] ?? '')
    if (/^-[a-zA-Z]*S/.test(arg)) return arg.slice(arg.indexOf('S') + 1) || (args[i + 1] ?? '')
  }
  return null
}

// True when git's subcommand could become clean through a substitution, a brace list or a glob. A word after a flag may be that
// flag's value (--git-dir x) or the subcommand itself, so each is checked up to the first word that doesn't follow a flag.
function gitSubcommandGlob(args: string[], globs: number[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg.startsWith('-')) continue
    if (/[$`]/.test(arg) || (globs[i]! >= 0 && (arg.includes('{') || globMatch(globTokens(arg), 'clean')))) return true
    if (i === 0 || !args[i - 1]!.startsWith('-')) return false
  }
  return false
}

function wordDanger(words: string[], at: number, segment: Segment, depth: number): boolean {
  const name = base(words[at]!)
  const rest = words.slice(at + 1)
  const restGlobs = segment.globs.slice(at + 1)
  if (ALWAYS_DANGER.has(name) || name.startsWith('mkfs')) return true
  if (WRAPPERS.has(name) && wrapped(words, at).some((i) => /[$`]/.test(words[i]!) || segment.globs[i]! >= 0)) return true
  if (name === 'env') {
    const program = splitString(rest)
    if (program !== null && (unreadable(program) || hasDanger(scan(program), depth + 1))) return true
  }
  // xargs adds words read from its input, which can start with - too, unless a -- comes first.
  const fed = words.slice(0, at).some((word) => base(word) === 'xargs') && optionsEnd(rest) === rest.length
  if (name === 'rm') return rest.some(isForceOrRecursive) || globOption(rest, restGlobs, true) || fed
  if (name === 'git') return rest.includes('clean') || gitSubcommandGlob(rest, restGlobs)
  if (name === 'chmod' || name === 'chown' || name === 'chgrp') {
    return rest.some((arg) => /^-[a-zA-Z]*R/.test(arg) || arg === '--recursive') || globOption(rest, restGlobs, true) || fed
  }
  if (name === 'eval') return rest.length > 0 && (unreadable(rest.join(' ')) || hasDanger(scan(rest.join(' ')), depth + 1))
  if (SOURCERS.has(name)) return rest.some(unreadable)
  if (SHELLS.has(name)) {
    if (segment.piped) return true
    if (rest.some((arg) => arg.startsWith('<(') || arg.startsWith('<<'))) return true
    const flag = rest.findIndex((arg) => SHELL_PROGRAM_FLAG.test(arg))
    const program = flag >= 0 ? rest[flag + 1] : undefined
    return program !== undefined && (unreadable(program) || hasDanger(scan(program), depth + 1))
  }
  return false
}

// ---------- read-only ----------

function inside(path: string, root: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

// Where a path typed in a command leads, resolved part by part as the kernel does: a link is followed before the .. after it.
// Past the first part that doesn't exist the rest is taken as typed, since the kernel would stop there.
function physical(root: string, path: string): string {
  let at = path.startsWith('/') ? '/' : root
  let missing = false
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') at = dirname(at)
    else if (missing) at = join(at, part)
    else {
      try {
        at = realpathSync(join(at, part))
      } catch {
        at = join(at, part)
        missing = true
      }
    }
  }
  return at
}

// out: leads outside the workspace. secret: names a secret, as typed or where it really leads.
interface Reach {
  out: boolean
  secret: boolean
}

const NONE: Reach = { out: false, secret: false }
const join2 = (a: Reach, b: Reach): Reach => ({ out: a.out || b.out, secret: a.secret || b.secret })

function pathReach(value: string, root: string): Reach {
  if (value === '' || value === '-') return NONE
  if (value.startsWith('~') && value !== '~' && !value.startsWith('~/')) return { out: true, secret: false }
  const real = physical(root, value === '~' || value.startsWith('~/') ? join(homedir(), value.slice(1)) : value)
  const names = value.includes(':') ? [value, value.slice(value.lastIndexOf(':') + 1)] : [value]
  return { out: !inside(real, root), secret: names.some(isSecretPath) || isSecretPath(relative(root, real)) }
}

// A glob reaches whatever it would match, each match checked where it really leads; past the limits it could be anything.
function reach(value: string, root: string): Reach {
  let found = pathReach(value, root)
  if (!/[*?[]/.test(value)) return found
  const hits = expandGlob(value, root)
  if (hits === null) return { out: true, secret: true }
  for (const hit of hits) found = join2(found, pathReach(hit, root))
  return found
}

// Short options whose glued value is text, never a path: a delimiter (cut -d/, sort -t/), a pattern (grep -e/x/), a pickaxe string
// (git log -S/api).
const GLUED_TEXT: Record<string, RegExp> = { cut: /^-d/, sort: /^-t/, grep: /^-e/, rg: /^-e/, git: /^-[SG]/ }

// Every path an argument may name. The argument itself and what follows the = of a long option or an assignment are expanded as
// globs; each tail of a cluster of short options is taken as typed, since a value can be glued to any of its letters (-f/etc/hosts)
// and no program expands it.
function argumentsReach(name: string, args: string[], root: string): Reach {
  let found = NONE
  for (const arg of args) {
    const short = arg.startsWith('-') && !arg.startsWith('--')
    if (short && arg.length > LONG_CLUSTER) return { out: true, secret: false }
    const equals = arg.indexOf('=')
    const valued = equals > 0 && (arg.startsWith('--') || (!short && ASSIGNMENT.test(arg)))
    for (const path of valued ? [arg, arg.slice(equals + 1)] : [arg]) found = join2(found, reach(path, root))
    if (short && !GLUED_TEXT[name]?.test(arg)) {
      const chars = [...arg]
      for (let i = 1; i < chars.length; i++) found = join2(found, pathReach(chars.slice(i).join(''), root))
    }
  }
  return found
}

// A long option that is, or abbreviates, one of the named ones: getopt_long and git take any unambiguous start of a name.
function longFlag(arg: string, names: string[]): boolean {
  const name = arg.split('=')[0]!
  return name.startsWith('--') && name.length > 2 && names.some((full) => full.startsWith(name) || name.startsWith(full))
}

function gitReadOnly(args: string[]): boolean {
  let at = 0
  while (args[at] === '--no-pager' || args[at] === '--no-optional-locks') at++
  const sub = args[at]
  const rest = args.slice(at + 1)
  const banned = (arg: string): boolean =>
    arg === '-c' || arg === '-C' || /^-[^-]*O/.test(arg) ||
    longFlag(arg, ['--ext-diff', '--open-files-in-pager', '--output', '--git-dir', '--work-tree', '--exec-path'])
  if (sub === undefined || rest.some(banned)) return false
  if (GIT_PLAIN.has(sub)) return true
  if (sub === 'branch') return rest.every((arg) => GIT_BRANCH_FLAGS.has(arg))
  if (sub === 'remote') return rest.length === 0 || (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--verbose'))
  if (sub === 'stash') return rest[0] === 'list'
  if (sub === 'tag') return rest.length === 0 || rest[0] === '-l' || rest[0] === '--list'
  return false
}

// How many words uniq takes as files: every word from its first operand (or from after --) on, since it stops reading options
// there; a second one is where it writes.
function operands(args: string[]): number {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') return args.length - i - 1
    if (args[i] === '-' || !args[i]!.startsWith('-')) return args.length - i
  }
  return 0
}

// A command is read-only here only when no flag makes it write, run a program, or follow links out of the workspace while it walks.
function commandReadOnly(name: string, args: string[]): boolean {
  const flags = args.filter((arg) => arg.startsWith('-'))
  switch (name) {
    case 'git':
      return gitReadOnly(args)
    case 'find':
      return !args.some((arg) => FIND_WRITES.has(arg) || arg === '-follow' || (/^-[HLPEXdsx]+$/.test(arg) && arg.includes('L')))
    case 'sort':
      return !flags.some((arg) => /^-[a-zA-Z]*o/.test(arg) || longFlag(arg, ['--output', '--compress-program']))
    case 'tree':
      return !flags.some((arg) => /^-[a-zA-Z]*[oRl]/.test(arg) || longFlag(arg, ['--output', '--followlinks']))
    case 'date':
      return !flags.some((arg) => /^-[a-zA-Z]*s/.test(arg) || longFlag(arg, ['--set']))
    case 'rg':
      return !flags.some((arg) => /^-[a-zA-Z]*L/.test(arg) || longFlag(arg, ['--pre', '--hostname-bin', '--follow']))
    case 'file':
      return !flags.some((arg) => /^-[a-zA-Z]*C/.test(arg) || longFlag(arg, ['--compile']))
    case 'uniq':
      return operands(args) <= 1
    case 'grep':
      return !flags.some((arg) => /^-[a-zA-Z]*[SR]/.test(arg) || longFlag(arg, ['--dereference-recursive']))
    case 'ls':
      return !(flags.some((arg) => /^-[a-zA-Z]*L/.test(arg)) && flags.some((arg) => /^-[a-zA-Z]*R/.test(arg)))
    case 'du':
      return !flags.some((arg) => /^-[a-zA-Z]*L/.test(arg) || longFlag(arg, ['--dereference']))
    default:
      return true
  }
}

// True when bash's expansion of a word could change what the command does: a glob that could become an option (anywhere for a
// command that doesn't take --, find included), or any glob for uniq, whose second file is its output.
function expansionChanges(name: string, args: string[], globs: number[]): boolean {
  if (name === 'uniq') return globs.some((at) => at >= 0)
  return globOption(args, globs, END_OF_OPTIONS.has(name))
}

// Null: not made of read-only commands. Otherwise changed: bash's expansion of a word could make it do something else; out: a path
// leads outside the workspace; secret: a file it names is a secret.
function readOnlyReach(command: string, segments: Segment[], workspace: string): (Reach & { changed: boolean }) | null {
  if (/[$`<>(){}\n\r]/.test(command) || /(?<!&)&(?!&)/.test(command)) return null
  if (segments.length === 0) return null
  const root = realPath(workspace)
  let changed = false
  let found = NONE
  for (const segment of segments) {
    const [head, ...args] = segment.words
    if (head === undefined || !READ_ONLY.has(head) || !commandReadOnly(head, args)) return null
    if (expansionChanges(head, args, segment.globs.slice(1))) changed = true
    found = join2(found, argumentsReach(head, args, root))
  }
  return { ...found, changed }
}

// ---------- standing grants ----------

function grantPart(words: string[]): string | null {
  const head = words[0]
  if (head === undefined || ASSIGNMENT.test(head)) return null
  const name = base(head)
  if (WRAPPERS.has(name) || SHELLS.has(name) || name === 'eval') return null
  if (words.slice(1).some((word) => INLINE_FLAGS[name]?.test(word))) return null
  if (name === 'find' && words.some((word) => FIND_WRITES.has(word))) return null
  const second = words[1]
  if (!WITH_SUBCOMMAND.has(name) || second === undefined) return `bash:${head}`
  if (second.startsWith('-')) {
    const module = words[2]
    return (name === 'python' || name === 'python3') && second === '-m' && module !== undefined ? `bash:${head} -m ${module}` : null
  }
  return `bash:${head} ${second}`
}

function grantKeyFor(command: string, segments: Segment[]): string | null {
  const quiet = command.replace(/\s*(?:&>|[0-9]?>)\s*\/dev\/null/g, '').replace(/\s*[0-9]>&[0-9]/g, '')
  if (segments.length === 0 || /[`$<>(){}\n\r]/.test(quiet)) return null
  const parts: string[] = []
  for (const segment of segments) {
    const part = grantPart(segment.words)
    if (part === null) return null
    parts.push(part)
  }
  return parts.join(' && ')
}

export function classifyCommand(command: string, workspace: string): Classification {
  const segments = scan(command)
  if (hasDanger(segments, 0)) return { risk: 'danger', grantKey: null, readOnly: false }
  const reading = readOnlyReach(command, segments, workspace)
  // A secret read asks in every mode, also when a glob could make it more than a read or a path leads out; it is not read-only then.
  if (reading?.secret) return { risk: 'secret', grantKey: null, readOnly: !reading.changed && !reading.out }
  if (reading && !reading.changed && !reading.out) return { risk: 'safe', grantKey: null, readOnly: true }
  return { risk: 'normal', grantKey: grantKeyFor(command, segments), readOnly: false }
}
