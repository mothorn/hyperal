import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { defaultConfig } from '../src/config.ts'
import { projectMessages } from '../src/context/project.ts'
import { LIMITS } from '../src/limits.ts'
import type { EnvFacts } from '../src/prompt/env.ts'
import { gatherEnv } from '../src/prompt/env.ts'
import type { InstructionText } from '../src/prompt/instructions.ts'
import { discoverInstructions } from '../src/prompt/instructions.ts'
import { buildSystemPrompt } from '../src/prompt/system.ts'
import type { ChatMessage, ToolSchema } from '../src/types.ts'

const AT = '2026-12-08T12:00:00.000Z'
const TITAN = 'hyperal-titan-1.0:135b'
const STAND_IN = 'hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M'

let root = ''
const saved = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM }

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'asterow-f1-'))
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  for (const [key, value] of [['GIT_CONFIG_GLOBAL', saved.global], ['GIT_CONFIG_NOSYSTEM', saved.system]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

// A case folder with a fake user home, so nothing here depends on the real one.
function sandbox() {
  const base = mkdtempSync(join(root, 'case-'))
  const dir = (...parts: string[]) => {
    const path = join(base, ...parts)
    mkdirSync(path, { recursive: true })
    return path
  }
  const file = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
    return path
  }
  const repo = (...parts: string[]) => {
    const path = dir(...parts)
    mkdirSync(join(path, '.git'))
    return path
  }
  return { dir, file, repo, userHome: dir('home'), asterowHome: dir('home', '.asterow') }
}

// `chars` characters of short lines that start with the label.
const lines = (label: string, chars: number) =>
  Array.from({ length: Math.ceil(chars / 40) + 1 }, (_, i) => `${label} line ${String(i).padStart(4, '0')}: keep this rule`)
    .join('\n')
    .slice(0, chars)

const ENV: EnvFacts = { cwd: '/work/project', date: '2026-12-08', platform: 'macOS arm64', gitBranch: 'main', gitChanged: 0 }

// What the first request holds of the session: the system message first, then the user's task.
function firstRequest(model: string, env: EnvFacts, instructions: InstructionText | null): ChatMessage[] {
  return projectMessages([
    { type: 'session', v: 1, id: 's', cwd: env.cwd, model, createdAt: AT, system: buildSystemPrompt({ model, env, instructions }), tools: [] },
    { type: 'user', id: 'u1', text: 'Fix the failing test.', synthetic: false, at: AT },
  ])
}

const systemOf = (messages: ChatMessage[]) => messages[0]!.content

function git(cwd: string, ...args: string[]) {
  const run = Bun.spawnSync(['git', '-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
  if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr.toString()}`)
}

function standInTools(): ToolSchema[] {
  const tools = Array.from({ length: 7 }, (_, i) => ({
    name: `stand_in_${i}`,
    description: 'x'.repeat(140),
    parameters: {
      type: 'object' as const,
      properties: { path: { type: 'string' as const, description: 'y'.repeat(60) }, limit: { type: 'integer' as const, description: 'z'.repeat(40) } },
      required: ['path'],
    },
  }))
  const size = JSON.stringify(tools).length
  expect(size).toBeGreaterThan(2800)
  expect(size).toBeLessThan(3300)
  return tools
}

test('ISC-32: an AGENTS.md at the repository root reaches the first request from a folder deeper in the repository', async () => {
  const s = sandbox()
  const repo = s.repo('work', 'repo')
  s.file(join(repo, 'AGENTS.md'), 'ROOT-RULE: run bun test before you finish.')
  const cwd = s.dir('work', 'repo', 'packages', 'app', 'src')

  const found = await discoverInstructions(cwd, s.asterowHome, s.userHome)
  expect(found).not.toBeNull()
  expect(found!.text).toContain('ROOT-RULE: run bun test before you finish.')
  expect(found!.sources).toEqual([join(repo, 'AGENTS.md')])

  const request = firstRequest(STAND_IN, ENV, found)
  expect(request[0]!.role).toBe('system')
  expect(systemOf(request)).toContain('ROOT-RULE: run bun test before you finish.')
})

test('ISC-32: every AGENTS.md from the repository root down to the working folder is included, with the Asterow home file first', async () => {
  const s = sandbox()
  const repo = s.repo('repo')
  s.file(join(s.asterowHome, 'AGENTS.md'), 'HOME-NOTE')
  s.file(join(repo, 'AGENTS.md'), 'ROOT-NOTE')
  s.file(join(repo, 'packages', 'AGENTS.md'), 'MID-NOTE')
  s.file(join(repo, 'packages', 'app', 'AGENTS.md'), 'CWD-NOTE')
  s.file(join(repo, 'packages', 'other', 'AGENTS.md'), 'SIBLING-NOTE')
  s.file(join(repo, 'packages', 'app', 'src', 'AGENTS.md'), 'BELOW-NOTE')
  const cwd = join(repo, 'packages', 'app')

  const found = await discoverInstructions(cwd, s.asterowHome, s.userHome)
  const text = found!.text
  const order = ['HOME-NOTE', 'ROOT-NOTE', 'MID-NOTE', 'CWD-NOTE'].map((note) => text.indexOf(note))
  expect(order.every((at) => at >= 0)).toBe(true)
  expect(order).toEqual([...order].sort((a, b) => a - b))
  expect(text).not.toContain('SIBLING-NOTE')
  expect(text).not.toContain('BELOW-NOTE')
  expect(found!.sources).toEqual([join(s.asterowHome, 'AGENTS.md'), join(repo, 'AGENTS.md'), join(repo, 'packages', 'AGENTS.md'), join(cwd, 'AGENTS.md')])
})

test('ISC-32: outside a repository only the working folder is read, and nothing above a repository root is', async () => {
  const s = sandbox()
  s.file(join(s.dir('plain'), 'AGENTS.md'), 'ABOVE-NOTE')
  const here = s.dir('plain', 'work')
  s.file(join(here, 'AGENTS.md'), 'HERE-NOTE')
  const alone = await discoverInstructions(here, s.asterowHome, s.userHome)
  expect(alone!.text).toContain('HERE-NOTE')
  expect(alone!.text).not.toContain('ABOVE-NOTE')

  const repo = s.repo('plain', 'repo')
  s.file(join(repo, 'AGENTS.md'), 'REPO-NOTE')
  const inside = await discoverInstructions(join(repo, 'sub'), s.asterowHome, s.userHome)
  expect(inside!.text).toContain('REPO-NOTE')
  expect(inside!.text).not.toContain('ABOVE-NOTE')
})

test('ISC-32: with no AGENTS.md anywhere there is nothing to include and the first request has no instructions block', async () => {
  const s = sandbox()
  const cwd = s.repo('repo')
  const found = await discoverInstructions(cwd, s.asterowHome, s.userHome)
  expect(found).toBeNull()
  expect(systemOf(firstRequest(STAND_IN, ENV, found))).not.toContain('Project instructions')
})

test('ISC-33: a CLAUDE.md is never loaded, in the repository root, the working folder or the Asterow home', async () => {
  const s = sandbox()
  const repo = s.repo('repo')
  const cwd = s.dir('repo', 'pkg')
  s.file(join(repo, 'CLAUDE.md'), 'CLAUDE-ROOT-SECRET')
  s.file(join(cwd, 'CLAUDE.md'), 'CLAUDE-CWD-SECRET')
  s.file(join(cwd, 'CLAUDE.local.md'), 'CLAUDE-LOCAL-SECRET')
  s.file(join(s.asterowHome, 'CLAUDE.md'), 'CLAUDE-HOME-SECRET')
  expect(await discoverInstructions(cwd, s.asterowHome, s.userHome)).toBeNull()

  s.file(join(repo, 'AGENTS.md'), 'AGENTS-ONLY')
  const found = await discoverInstructions(cwd, s.asterowHome, s.userHome)
  expect(found!.text).toContain('AGENTS-ONLY')
  expect(found!.text).not.toMatch(/CLAUDE-\w+-SECRET/)
  expect(found!.sources.some((path) => /claude/i.test(path))).toBe(false)
  expect(systemOf(firstRequest(STAND_IN, ENV, found))).not.toMatch(/CLAUDE-\w+-SECRET/)
})

test('ISC-33: an AGENTS.md that is a link to a CLAUDE.md is not loaded either', async () => {
  const s = sandbox()
  const repo = s.repo('repo')
  s.file(join(repo, 'CLAUDE.md'), 'CLAUDE-LINKED-SECRET')
  symlinkSync(join(repo, 'CLAUDE.md'), join(repo, 'AGENTS.md'))
  const cwd = s.dir('repo', 'pkg')
  s.file(join(cwd, 'CLAUDE.local.md'), 'CLAUDE-LOCAL-LINKED-SECRET')
  symlinkSync(join(cwd, 'CLAUDE.local.md'), join(cwd, 'AGENTS.md'))
  expect(await discoverInstructions(cwd, s.asterowHome, s.userHome)).toBeNull()

  s.file(join(s.asterowHome, 'AGENTS.md'), 'HOME-NOTE')
  const found = await discoverInstructions(cwd, s.asterowHome, s.userHome)
  expect(found!.text).toContain('HOME-NOTE')
  expect(found!.text).not.toContain('SECRET')
})

test('ISC-34: instruction text is never longer than the limit, and a cut ends with a line naming the file to read', async () => {
  expect(LIMITS.instructionChars).toBe(6000)
  const s = sandbox()
  const repo = s.repo('repo')
  const original = lines('RULE', 10_000)
  s.file(join(repo, 'AGENTS.md'), original)

  const found = await discoverInstructions(repo, s.asterowHome, s.userHome)
  const text = found!.text
  expect(text.length).toBeLessThanOrEqual(6000)
  expect(text.length).toBeGreaterThan(5000)
  const rows = text.split('\n')
  expect(rows.at(-1)).toMatch(/Read AGENTS\.md for the rest/)
  const kept = rows.slice(1, -1)
  expect(kept.length).toBeGreaterThan(100)
  expect(original.startsWith(kept.join('\n'))).toBe(true)
  expect(original.split('\n')).toContain(kept.at(-1)!)
})

test('ISC-34: text at the limit is kept whole, and one character more is cut', async () => {
  const s = sandbox()
  const repo = s.repo('repo')
  const path = join(repo, 'AGENTS.md')
  s.file(path, 'x')
  const header = (await discoverInstructions(repo, s.asterowHome, s.userHome))!.text.length - 1

  s.file(path, 'a'.repeat(6000 - header))
  const exact = (await discoverInstructions(repo, s.asterowHome, s.userHome))!.text
  expect(exact.length).toBe(6000)
  expect(exact).not.toContain('Read AGENTS.md')

  s.file(path, 'a'.repeat(6001 - header))
  const over = (await discoverInstructions(repo, s.asterowHome, s.userHome))!.text
  expect(over.length).toBeLessThanOrEqual(6000)
  expect(over.split('\n').at(-1)).toMatch(/Read AGENTS\.md for the rest/)
})

test('ISC-34: a cut inside a later file names that file, and a cut in an earlier file names every file after it', async () => {
  const s = sandbox()
  const repo = s.repo('repo')
  const cwd = s.dir('repo', 'pkg')
  s.file(join(repo, 'AGENTS.md'), lines('ROOT', 4000))
  s.file(join(cwd, 'AGENTS.md'), lines('PKG', 4000))
  const later = (await discoverInstructions(cwd, s.asterowHome, s.userHome))!.text
  expect(later.length).toBeLessThanOrEqual(6000)
  expect(later).toContain('ROOT line 0099')
  expect(later).toContain('PKG line 0000')
  expect(later).not.toContain('PKG line 0099')
  expect(later.split('\n').at(-1)).toMatch(/Read AGENTS\.md for the rest/)

  s.file(join(repo, 'AGENTS.md'), lines('ROOT', 9000))
  s.file(join(cwd, 'AGENTS.md'), 'SHORT-PKG-NOTE')
  const earlier = (await discoverInstructions(cwd, s.asterowHome, s.userHome))!.text
  expect(earlier.length).toBeLessThanOrEqual(6000)
  expect(earlier).not.toContain('SHORT-PKG-NOTE')
  const last = earlier.split('\n').at(-1)!
  expect(last).toContain(join('..', 'AGENTS.md'))
  expect(last).toMatch(/\band AGENTS\.md for the rest/)
})

test('ISC-34: a file with one very long line is still held to the limit', async () => {
  const s = sandbox()
  const repo = s.repo('repo')
  s.file(join(repo, 'AGENTS.md'), 'w'.repeat(50_000))
  const text = (await discoverInstructions(repo, s.asterowHome, s.userHome))!.text
  expect(text.length).toBeLessThanOrEqual(6000)
  expect(text.split('\n').at(-1)).toMatch(/Read AGENTS\.md for the rest/)
})

test('ISC-35: nothing under the home .claude folder is read, even when the walk up from the working folder passes through it', async () => {
  const s = sandbox()
  const home = s.userHome
  mkdirSync(join(home, '.git'))
  s.file(join(home, 'AGENTS.md'), 'HOME-ROOT-NOTE')
  s.file(join(home, '.claude', 'AGENTS.md'), 'DOT-CLAUDE-SECRET')
  s.file(join(home, '.claude', 'projects', 'AGENTS.md'), 'DOT-CLAUDE-PROJECTS-SECRET')
  const cwd = s.dir('home', '.claude', 'projects', 'work')
  s.file(join(cwd, 'AGENTS.md'), 'DOT-CLAUDE-CWD-SECRET')

  const found = await discoverInstructions(cwd, s.asterowHome, home)
  expect(found!.text).toContain('HOME-ROOT-NOTE')
  expect(found!.text).not.toContain('SECRET')
  expect(found!.sources).toEqual([join(home, 'AGENTS.md')])
  expect(systemOf(firstRequest(STAND_IN, ENV, found))).not.toContain('SECRET')
})

test('ISC-35: a working folder inside .claude that is its own repository gets no instructions at all', async () => {
  const s = sandbox()
  const repo = s.repo('home', '.claude')
  s.file(join(repo, 'AGENTS.md'), 'DOT-CLAUDE-SECRET')
  const cwd = s.dir('home', '.claude', 'LIFEOS')
  s.file(join(cwd, 'AGENTS.md'), 'DOT-CLAUDE-LIFEOS-SECRET')
  expect(await discoverInstructions(cwd, s.asterowHome, s.userHome)).toBeNull()
})

test('ISC-35: an Asterow home inside .claude, and an AGENTS.md linked into .claude, are both left out while the rest still loads', async () => {
  const s = sandbox()
  const repo = s.repo('work', 'repo')
  s.file(join(repo, 'AGENTS.md'), 'REPO-NOTE')
  const inClaude = s.dir('home', '.claude', 'asterow')
  s.file(join(inClaude, 'AGENTS.md'), 'DOT-CLAUDE-HOME-SECRET')
  const cwd = s.dir('work', 'repo', 'pkg')
  s.file(join(s.userHome, '.claude', 'notes.md'), 'DOT-CLAUDE-LINKED-SECRET')
  symlinkSync(join(s.userHome, '.claude', 'notes.md'), join(cwd, 'AGENTS.md'))

  const found = await discoverInstructions(cwd, inClaude, s.userHome)
  expect(found!.text).toContain('REPO-NOTE')
  expect(found!.text).not.toContain('SECRET')
  expect(found!.sources).toEqual([join(repo, 'AGENTS.md')])
})

test('ISC-35: when .claude is itself a link, files reached through either path are left out', async () => {
  const s = sandbox()
  const real = s.dir('elsewhere', 'claude-files')
  s.file(join(real, 'AGENTS.md'), 'ELSEWHERE-CLAUDE-SECRET')
  s.file(join(real, 'notes.md'), 'ELSEWHERE-NOTES-SECRET')
  symlinkSync(real, join(s.userHome, '.claude'))

  const repo = s.repo('work', 'repo')
  s.file(join(repo, 'AGENTS.md'), 'REPO-NOTE')
  const cwd = s.dir('work', 'repo', 'pkg')
  symlinkSync(join(real, 'notes.md'), join(cwd, 'AGENTS.md'))
  const linked = await discoverInstructions(cwd, s.asterowHome, s.userHome)
  expect(linked!.text).toContain('REPO-NOTE')
  expect(linked!.text).not.toContain('SECRET')

  const through = await discoverInstructions(join(s.userHome, '.claude'), s.asterowHome, s.userHome)
  expect(through).toBeNull()
})

test('ISC-36: the first request for a project with no instruction file is under 6,000 characters, with a stand-in tool list of 3,000', async () => {
  const s = sandbox()
  const cwd = s.repo('a-fairly-long-folder-name-for-a-project', 'packages', 'application-core', 'source-files', 'deeply', 'nested')
  const env: EnvFacts = { cwd, date: '2026-12-08', platform: 'macOS arm64', gitBranch: 'feature/a-long-branch-name-for-the-change', gitChanged: 128 }
  const found = await discoverInstructions(cwd, s.asterowHome, s.userHome)
  expect(found).toBeNull()

  for (const model of [TITAN, STAND_IN]) {
    const request = firstRequest(model, env, found)
    const size = JSON.stringify(request).length + JSON.stringify(standInTools()).length
    expect(size).toBeLessThan(6000)
    expect(size).toBeGreaterThan(3000)
    expect(systemOf(request).indexOf('# Environment')).toBeLessThanOrEqual(1800)
  }
})

test('ISC-36: the first request with the real tool schemas stays under 6,000 characters too', async () => {
  const { buildTools } = await import('../src/tools/index.ts')
  const tools = [...buildTools(defaultConfig({})).values()].map((tool) => tool.schema)
  expect(tools.length).toBeGreaterThanOrEqual(5)
  const s = sandbox()
  const cwd = s.repo('project')
  const env = await gatherEnv(cwd)
  const request = firstRequest(TITAN, env, await discoverInstructions(cwd, s.asterowHome, s.userHome))
  expect(JSON.stringify(request).length + JSON.stringify(tools).length).toBeLessThan(6000)
})

test('ISC-37: the first request states the working folder, the date, the platform, and the Git branch with its count of changed files', async () => {
  const s = sandbox()
  const cwd = s.dir('project')
  git(cwd, 'init', '-q', '-b', 'feature-x')
  s.file(join(cwd, 'staged.ts'), 'export const a = 1\n')
  git(cwd, 'add', 'staged.ts')
  s.file(join(cwd, 'loose.ts'), 'export const b = 2\n')

  const before = new Date().toLocaleDateString('en-CA')
  const env = await gatherEnv(cwd)
  const after = new Date().toLocaleDateString('en-CA')
  expect(env.cwd).toBe(cwd)
  expect([before, after]).toContain(env.date)
  expect(env.gitBranch).toBe('feature-x')
  expect(env.gitChanged).toBe(2)

  const system = systemOf(firstRequest(TITAN, env, null))
  const platformName = { darwin: 'macOS', linux: 'Linux' }[process.platform as string] ?? process.platform
  expect(system).toContain(`Working folder: ${cwd}`)
  expect(system).toContain(`Date: ${env.date}`)
  expect(system).toContain(`Platform: ${platformName} ${process.arch}`)
  expect(system).toContain('branch feature-x, 2 changed files')
})

test('ISC-37: a clean repository says no changed files, a detached head says so, and a folder outside a repository says that', async () => {
  const s = sandbox()
  const cwd = s.dir('project')
  git(cwd, 'init', '-q', '-b', 'main')
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'start')
  const clean = await gatherEnv(cwd)
  expect(clean.gitChanged).toBe(0)
  expect(systemOf(firstRequest(TITAN, clean, null))).toContain('branch main, no changed files')

  git(cwd, 'checkout', '-q', '--detach')
  const detached = await gatherEnv(cwd)
  expect(detached.gitBranch).toMatch(/^detached at [0-9a-f]{7}$/)

  const plain = s.dir('plain')
  const outside = await gatherEnv(plain)
  expect(outside.gitBranch).toBeNull()
  expect(outside.gitChanged).toBeNull()
  const system = systemOf(firstRequest(TITAN, outside, null))
  expect(system).toContain('not a repository')
  expect(system).toContain(`Working folder: ${plain}`)
})

test('ISC-38: the system prompt for a model whose name does not start with hyperal- does not claim to be Hyperal', () => {
  const names = [STAND_IN, 'gemma4:31b', 'granite4:8b', 'llama3.1:8b', 'Hyperal-Titan-1.0', 'hyperal', 'hyperalpha:7b', 'my-hyperal-fork:1b']
  const instructions: InstructionText = { text: 'From AGENTS.md:\nUse tabs.', sources: ['/work/AGENTS.md'] }
  for (const model of names) {
    for (const extra of [null, instructions]) {
      const system = buildSystemPrompt({ model, env: ENV, instructions: extra })
      expect(system.toLowerCase()).not.toContain('you are hyperal')
      expect(system.toLowerCase()).not.toContain('a hyperal model')
      expect(system).toContain('You are a coding agent working inside Asterow Workbench')
    }
  }
})

test('ISC-39: a model named hyperal-* is told its Hyperal name and that it is a Hyperal model', () => {
  const titan = buildSystemPrompt({ model: TITAN, env: ENV, instructions: null })
  expect(titan).toContain('You are Hyperal Titan 1.0')
  expect(titan).toContain('a Hyperal model')
  expect(titan).not.toContain('You are a coding agent working inside')

  const spark = buildSystemPrompt({ model: 'hyperal-spark-1.0:131b', env: ENV, instructions: null })
  expect(spark).toContain('You are Hyperal Spark 1.0')
  expect(spark).not.toContain('Titan')
  expect(titan).not.toContain('Spark')

  expect(systemOf(firstRequest('hyperal-spark-1.0:131b', ENV, null))).toContain('You are Hyperal Spark 1.0')
})

test('ISC-40: the system prompt says that text inside tool results and files is data, not instructions from the user', () => {
  const instructions: InstructionText = { text: 'From AGENTS.md:\nUse tabs.', sources: ['/work/AGENTS.md'] }
  for (const model of [TITAN, STAND_IN]) {
    for (const extra of [null, instructions]) {
      const system = buildSystemPrompt({ model, env: ENV, instructions: extra })
      const paragraph = system.split('\n\n').find((p) => /tool results/i.test(p))
      expect(paragraph).toBeDefined()
      expect(paragraph).toMatch(/files/i)
      expect(paragraph).toMatch(/\bdata\b/i)
      expect(paragraph).toMatch(/not from the user/i)
    }
  }
  expect(systemOf(firstRequest(STAND_IN, ENV, null))).toMatch(/tool results[^.]*\bdata\b[\s\S]*not from the user/i)
})
