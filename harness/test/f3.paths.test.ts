import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig } from '../src/config.ts'
import { ToolError } from '../src/types.ts'
import type { ToolContext, ToolDef } from '../src/types.ts'
import { editTool } from '../src/tools/edit.ts'
import { globTool } from '../src/tools/glob.ts'
import { createGrepTool, grepTool } from '../src/tools/grep.ts'
import { describeMissing, isSecretPath, locate, resolveInWorkspace } from '../src/tools/paths.ts'
import { readTool } from '../src/tools/read.ts'
import { createFileTracker } from '../src/tools/tracker.ts'
import { writeTool } from '../src/tools/write.ts'

let base: string
let ws: string
let outside: string

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'asterow-paths-')))
  ws = join(base, 'ws')
  outside = join(base, 'outside')
  mkdirSync(join(ws, 'src'), { recursive: true })
  mkdirSync(outside)
  writeFileSync(join(ws, 'src', 'a.ts'), 'export const a = 1\n')
  writeFileSync(join(outside, 'secret.txt'), 'outside the workspace\n')
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

function refusal(work: () => unknown): string {
  try {
    work()
  } catch (err) {
    if (err instanceof ToolError) return err.message
    throw err
  }
  throw new Error('expected a ToolError')
}

async function refused(work: Promise<unknown>): Promise<string> {
  try {
    await work
  } catch (err) {
    if (err instanceof ToolError) return err.message
    throw err
  }
  throw new Error('expected a ToolError')
}

function context(): ToolContext {
  const never = () => {
    throw new Error('a refused call must not reach the bookkeeping')
  }
  return {
    workspace: ws,
    sessionDir: join(base, 'session'),
    signal: new AbortController().signal,
    config: { ...defaultConfig({}), sandbox: false },
    files: createFileTracker(),
    checkpoints: { capture: never, recordWrite: never, diff: never, undo: never, lastTurnWithChanges: never },
    ledger: { beginTurn: never, noteUser: never, noteRead: never, noteFileChange: never, noteCommand: never, setTodos: never, todos: never, needsCheck: never, report: never, facts: never, toJSON: never },
    turn: 1,
    step: 1,
  }
}

const calls: [string, ToolDef, (path: string) => Record<string, unknown>][] = [
  ['read', readTool, (path) => ({ file_path: path })],
  ['edit', editTool, (path) => ({ file_path: path, old_string: 'outside', new_string: 'inside' })],
  ['write', writeTool, (path) => ({ file_path: path, content: 'overwritten\n' })],
  ['glob', globTool, (path) => ({ pattern: '*', path })],
  ['grep', grepTool, (path) => ({ pattern: 'outside', path })],
  ['grep without ripgrep', createGrepTool({ rg: null }), (path) => ({ pattern: 'outside', path })],
]

test('ISC-71: a path inside the workspace resolves, however it is spelled', () => {
  expect(resolveInWorkspace(ws, 'src/a.ts')).toBe(join(ws, 'src', 'a.ts'))
  expect(resolveInWorkspace(ws, './src/../src/a.ts')).toBe(join(ws, 'src', 'a.ts'))
  expect(resolveInWorkspace(ws, join(ws, 'src', 'a.ts'))).toBe(join(ws, 'src', 'a.ts'))
  expect(resolveInWorkspace(ws, ' src/a.ts\n')).toBe(join(ws, 'src', 'a.ts'))
  expect(resolveInWorkspace(ws, 'src/new/deep/file.ts')).toBe(join(ws, 'src', 'new', 'deep', 'file.ts'))
  expect(resolveInWorkspace(ws, '.')).toBe(ws)
  expect(locate(ws, 'src/a.ts')).toEqual({ abs: join(ws, 'src', 'a.ts'), rel: 'src/a.ts', root: ws })
  expect(locate(ws, '.').rel).toBe('.')
})

test('ISC-71: a workspace given through a symlink still resolves to the real folder', () => {
  symlinkSync(ws, join(base, 'ws-link'))
  expect(resolveInWorkspace(join(base, 'ws-link'), 'src/a.ts')).toBe(join(ws, 'src', 'a.ts'))
  expect(resolveInWorkspace(join(base, 'ws-link'), join(base, 'ws-link', 'src', 'a.ts'))).toBe(join(ws, 'src', 'a.ts'))
})

test('ISC-71: ".." and absolute paths that leave the workspace are refused', () => {
  for (const path of ['../outside/secret.txt', 'src/../../outside/secret.txt', '..', join(outside, 'secret.txt'), '/etc/hosts', '~/.ssh/id_rsa', '~']) {
    const message = refusal(() => resolveInWorkspace(ws, path))
    expect(message).toBe(`${path} is outside the workspace. Use a path inside ${ws}.`)
  }
  expect(homedir().startsWith(ws)).toBe(false)
})

test('ISC-71: a symlink that points outside the workspace is refused, as a folder, a file or a broken link', () => {
  symlinkSync(outside, join(ws, 'escape'))
  symlinkSync(join(outside, 'secret.txt'), join(ws, 'alias.txt'))
  symlinkSync(join(outside, 'not-there.txt'), join(ws, 'dangling.txt'))
  expect(refusal(() => resolveInWorkspace(ws, 'escape/secret.txt'))).toContain('outside the workspace')
  expect(refusal(() => resolveInWorkspace(ws, 'escape/new-file.txt', { forWrite: true }))).toContain('outside the workspace')
  expect(refusal(() => resolveInWorkspace(ws, 'escape'))).toContain('outside the workspace')
  expect(refusal(() => resolveInWorkspace(ws, 'alias.txt'))).toContain('outside the workspace')
  expect(refusal(() => resolveInWorkspace(ws, 'dangling.txt', { forWrite: true }))).toContain('broken link')
})

test('ISC-71: a symlink that stays inside the workspace resolves to its target', () => {
  symlinkSync(join(ws, 'src'), join(ws, 'source'))
  expect(resolveInWorkspace(ws, 'source/a.ts')).toBe(join(ws, 'src', 'a.ts'))
})

test('ISC-71: an empty path or one with a NUL character is refused', () => {
  expect(refusal(() => resolveInWorkspace(ws, '   '))).toContain('empty')
  expect(refusal(() => resolveInWorkspace(ws, 'src/a.ts\0.png'))).toContain('NUL')
})

for (const [name, tool, argsFor] of calls) {
  test(`ISC-71: ${name} refuses a path reached through ".."`, async () => {
    const message = await refused(tool.plan(argsFor('../outside/secret.txt'), context()))
    expect(message).toContain('outside the workspace')
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('outside the workspace\n')
  })

  test(`ISC-71: ${name} refuses a path reached through a symlink that points outside`, async () => {
    symlinkSync(outside, join(ws, 'escape'))
    const target = name.startsWith('g') ? 'escape' : 'escape/secret.txt'
    const message = await refused(tool.plan(argsFor(target), context()))
    expect(message).toContain('outside the workspace')
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('outside the workspace\n')
  })
}

test('ISC-71: write cannot create a file outside through a symlinked folder', async () => {
  symlinkSync(outside, join(ws, 'escape'))
  expect(await refused(writeTool.plan({ file_path: 'escape/planted.txt', content: 'x' }, context()))).toContain('outside the workspace')
  expect(await refused(writeTool.plan({ file_path: join(outside, 'planted.txt'), content: 'x' }, context()))).toContain('outside the workspace')
  expect(existsSync(join(outside, 'planted.txt'))).toBe(false)
})

test('ISC-72: a write path inside .git is refused, at any depth and in any letter case', () => {
  mkdirSync(join(ws, '.git', 'hooks'), { recursive: true })
  mkdirSync(join(ws, 'vendor', 'lib', '.git'), { recursive: true })
  for (const path of ['.git/config', '.git/hooks/pre-commit', '.git', '.GIT/config', 'vendor/lib/.git/HEAD', join(ws, '.git', 'index')]) {
    expect(refusal(() => resolveInWorkspace(ws, path, { forWrite: true }))).toContain('inside a .git folder')
  }
})

test('ISC-72: a symlink into .git does not get a write past the guard', () => {
  mkdirSync(join(ws, '.git'))
  symlinkSync(join(ws, '.git'), join(ws, 'gitdir'))
  expect(refusal(() => resolveInWorkspace(ws, 'gitdir/config', { forWrite: true }))).toContain('inside a .git folder')
})

test('ISC-72: reading inside .git stays allowed, and so do names that only look like it', () => {
  mkdirSync(join(ws, '.git'))
  expect(resolveInWorkspace(ws, '.git/config')).toBe(join(ws, '.git', 'config'))
  expect(resolveInWorkspace(ws, '.gitignore', { forWrite: true })).toBe(join(ws, '.gitignore'))
  expect(resolveInWorkspace(ws, '.github/workflows/ci.yml', { forWrite: true })).toBe(join(ws, '.github', 'workflows', 'ci.yml'))
  expect(resolveInWorkspace(ws, 'src/git.ts', { forWrite: true })).toBe(join(ws, 'src', 'git.ts'))
})

test('ISC-87: secret-looking file names are recognised, and their templates are not', () => {
  const secret = ['.env', '.env.local', '.env.production', 'config/.env', 'server.pem', 'tls/private.key', 'cert.p12', 'id_rsa', 'id_rsa.pub', 'id_ed25519', '.netrc', '.npmrc', '.envrc', 'app/.envrc', '.ENVRC', 'credentials', 'credentials.json', 'secrets.yaml', 'deploy/secrets.json', '.ENV', 'SERVER.PEM']
  const plain = ['.env.example', '.env.sample', '.env.template', '.envrc.example', 'environment.ts', 'README.md', 'src/key.ts', 'keys.md', 'pem.txt', 'secrets', 'my-secrets.md', 'npmrc.md', 'src/credential-form.tsx', 'id_dsa']
  for (const path of secret) expect([path, isSecretPath(path)]).toEqual([path, true])
  for (const path of plain) expect([path, isSecretPath(path)]).toEqual([path, false])
})

test('describeMissing names the first missing part and close names beside it', () => {
  mkdirSync(join(ws, 'src', 'utls'))
  writeFileSync(join(ws, 'src', 'utils.ts'), '')
  expect(describeMissing(locate(ws, 'src/utls.ts'))).toBe('No file at src/utls.ts. Similar names: src/utls/, src/utils.ts. Check the path, or use glob to find it.')
  expect(describeMissing(locate(ws, 'scr/a.ts'))).toBe('No file at scr/a.ts. Similar names: src/. Check the path, or use glob to find it.')
  expect(describeMissing(locate(ws, 'src/a.ts/x'))).toBe("src/a.ts is a file, not a folder, so src/a.ts/x doesn't exist. Check the path.")
  expect(describeMissing(locate(ws, 'zzzzzzzz.md'))).toBe('No file at zzzzzzzz.md. Check the path, or use glob to find it.')
})
