import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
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
  piped: boolean
}

const MAX_DEPTH = 4
const GLOB_LIMIT = 5000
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
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '('])

// Splits a command on unquoted &&, ||, ;, |, & and newlines, and unquotes the words of each part the way bash does.
function scan(command: string): Segment[] {
  const segments: Segment[] = []
  let words: string[] = []
  let word = ''
  let inWord = false
  let quote: '"' | "'" | null = null
  let start = 0
  let piped = false
  const endWord = (): void => {
    if (inWord) words.push(word)
    word = ''
    inWord = false
  }
  const endSegment = (end: number, nextPiped: boolean): void => {
    endWord()
    const text = command.slice(start, end).trim()
    if (text !== '') segments.push({ text, words, piped })
    words = []
    piped = nextPiped
  }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote) {
      if (ch === quote) quote = null
      else if (quote === '"' && ch === '\\' && i + 1 < command.length) {
        i++
        if (command[i] !== '\n') word += command[i]
      } else word += ch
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
    } else if (ch === '&' && (command[i - 1] === '>' || command[i - 1] === '<' || command[i + 1] === '>')) {
      word += ch
      inWord = true
    } else if (ch === '\n' || ch === ';' || ch === '|' || ch === '&') {
      const doubled = ((ch === '|' || ch === '&') && command[i + 1] === ch) || (ch === '|' && command[i + 1] === '&')
      endSegment(i, ch === '|' && command[i + 1] !== '|')
      if (doubled) i++
      start = i + 1
    } else {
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

// ---------- danger ----------

function isForceOrRecursive(flag: string): boolean {
  return /^-[a-zA-Z]*[rRf]/.test(flag) || flag === '--recursive' || flag === '--force' || flag === '--no-preserve-root'
}

function hasDanger(segments: Segment[], depth: number): boolean {
  if (depth > MAX_DEPTH) return true
  return segments.some((segment) => segmentDanger(segment, depth))
}

function segmentDanger(segment: Segment, depth: number): boolean {
  const words = [...segment.words]
  let first = 0
  for (; first < words.length; first++) {
    const word = words[first]!
    if (ASSIGNMENT.test(word) || KEYWORDS.has(word)) continue
    if (/^[({]./.test(word)) words[first] = word.replace(/^[({]+/, '')
    break
  }
  const head = words[first]
  if (head === undefined || /[$`]/.test(head)) return head !== undefined
  const name = base(head)
  const wide = WRAPPERS.has(name) || SHELLS.has(name) || SOURCERS.has(name) || name === 'find' || name === 'eval'
  for (let at = first; at < (wide ? words.length : first + 1); at++) {
    if (wordDanger(words, at, segment, depth)) return true
  }
  return false
}

// The word a wrapper such as env or timeout goes on to run: the first one that is not a flag, an assignment or a number.
function wrapped(words: string[], at: number): string | undefined {
  return words.slice(at + 1).find((word) => !word.startsWith('-') && !ASSIGNMENT.test(word) && !/^\d+(\.\d+)?[smhd]?$/.test(word))
}

function wordDanger(words: string[], at: number, segment: Segment, depth: number): boolean {
  const name = base(words[at]!)
  const rest = words.slice(at + 1)
  if (ALWAYS_DANGER.has(name) || name.startsWith('mkfs')) return true
  if (WRAPPERS.has(name) && /[$`]/.test(wrapped(words, at) ?? '')) return true
  if (name === 'rm') return rest.some(isForceOrRecursive)
  if (name === 'git') return rest.includes('clean')
  if (name === 'chmod' || name === 'chown' || name === 'chgrp') return rest.some((arg) => /^-[a-zA-Z]*R/.test(arg) || arg === '--recursive')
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

// A glob counts as naming a secret when any file it would match does; too many matches count as yes.
function globNamesSecret(pattern: string, root: string): boolean {
  const relPattern = isAbsolute(pattern) ? relative(root, pattern) : pattern
  const dot = relPattern.split('/').some((part) => part.startsWith('.'))
  let seen = 0
  try {
    for (const hit of new Bun.Glob(relPattern.replaceAll('**', '*')).scanSync({ cwd: root, dot, onlyFiles: false })) {
      if (isSecretPath(hit) || ++seen > GLOB_LIMIT) return true
    }
  } catch {
    return true
  }
  return false
}

// out: leads outside the workspace. secret: names a secret, as typed or where it really leads. ok: neither.
type Reach = 'ok' | 'secret' | 'out'

function reach(value: string, root: string): Reach {
  if (value === '' || value === '-') return 'ok'
  if (value.startsWith('~') && value !== '~' && !value.startsWith('~/')) return 'out'
  const expanded = value === '~' || value.startsWith('~/') ? join(homedir(), value.slice(1)) : value
  const real = realPath(resolve(root, expanded))
  if (!inside(real, root)) return 'out'
  const names = value.includes(':') ? [value, value.slice(value.lastIndexOf(':') + 1)] : [value]
  if (names.some(isSecretPath) || isSecretPath(relative(root, real))) return 'secret'
  return !/[*?[]/.test(value) || !globNamesSecret(value, root) ? 'ok' : 'secret'
}

function argumentsReach(args: string[], root: string): Reach {
  let worst: Reach = 'ok'
  for (const arg of args) {
    const equals = arg.indexOf('=')
    if (arg.startsWith('-') && equals < 0) continue
    const found = reach(arg.startsWith('-') ? arg.slice(equals + 1) : arg, root)
    if (found === 'out') return found
    if (found === 'secret') worst = found
  }
  return worst
}

function gitReadOnly(args: string[]): boolean {
  let at = 0
  while (args[at] === '--no-pager' || args[at] === '--no-optional-locks') at++
  const sub = args[at]
  const rest = args.slice(at + 1)
  const banned = (arg: string): boolean =>
    arg === '-c' || arg === '-C' || arg === '--ext-diff' || arg === '--open-files-in-pager' || arg.startsWith('-O') ||
    ['--git-dir', '--work-tree', '--exec-path', '--output'].some((flag) => arg.startsWith(flag))
  if (sub === undefined || rest.some(banned)) return false
  if (GIT_PLAIN.has(sub)) return true
  if (sub === 'branch') return rest.every((arg) => GIT_BRANCH_FLAGS.has(arg))
  if (sub === 'remote') return rest.length === 0 || (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--verbose'))
  if (sub === 'stash') return rest[0] === 'list'
  if (sub === 'tag') return rest.length === 0 || rest[0] === '-l' || rest[0] === '--list'
  return false
}

function commandReadOnly(name: string, args: string[]): boolean {
  const flags = args.filter((arg) => arg.startsWith('-'))
  switch (name) {
    case 'git':
      return gitReadOnly(args)
    case 'find':
      return !args.some((arg) => FIND_WRITES.has(arg))
    case 'sort':
      return !flags.some((arg) => /^-[a-zA-Z]*o/.test(arg) || arg.startsWith('--output') || arg.startsWith('--compress-program'))
    case 'tree':
      return !flags.some((arg) => /^-[a-zA-Z]*o/.test(arg) || arg.startsWith('--output'))
    case 'date':
      return !flags.some((arg) => /^-[a-zA-Z]*s/.test(arg) || arg === '--set')
    case 'rg':
      return !flags.some((arg) => arg.startsWith('--pre') || arg.startsWith('--hostname-bin'))
    case 'file':
      return !flags.includes('-C')
    case 'uniq':
      return args.filter((arg) => !arg.startsWith('-')).length <= 1
    default:
      return true
  }
}

// no: not read-only. secret: read-only, but a file it names is a secret. safe: read-only.
function readOnlyReach(command: string, segments: Segment[], workspace: string): 'no' | 'secret' | 'safe' {
  if (/[$`<>(){}\n\r]/.test(command) || /(?<!&)&(?!&)/.test(command)) return 'no'
  if (segments.length === 0) return 'no'
  const root = realPath(workspace)
  let secret = false
  for (const segment of segments) {
    const [head, ...args] = segment.words
    if (head === undefined || !READ_ONLY.has(head) || !commandReadOnly(head, args)) return 'no'
    const found = argumentsReach(args, root)
    if (found === 'out') return 'no'
    if (found === 'secret') secret = true
  }
  return secret ? 'secret' : 'safe'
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
  if (reading !== 'no') return { risk: reading === 'safe' ? 'safe' : 'secret', grantKey: null, readOnly: true }
  return { risk: 'normal', grantKey: grantKeyFor(command, segments), readOnly: false }
}
