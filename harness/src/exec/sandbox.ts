import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

export interface SandboxOptions {
  workspace: string
  network: boolean
  readable: string[]
}

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

const TOOLCHAINS = [
  '.bun',
  '.cargo',
  '.rustup',
  '.nvm',
  '.pyenv',
  '.local',
  '.dotnet',
  '.luarocks',
  '.deno',
  'go',
  '.cache',
  'Library/Caches',
  'Library/Python',
  '.gitconfig',
  '.config/git',
]

export function scrubEnv(env: Record<string, string | undefined>): Record<string, string> {
  const kept: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(name)) kept[name] = value
  }
  return kept
}

// The path the kernel will see: links are resolved on the part that exists, the rest is appended.
export function realPath(path: string): string {
  const abs = resolve(path)
  try {
    return realpathSync(abs)
  } catch {
    const parent = dirname(abs)
    return parent === abs ? abs : join(realPath(parent), basename(abs))
  }
}

const quoted = (text: string): string => `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
const subpaths = (paths: string[]): string => paths.map((path) => `(subpath ${quoted(path)})`).join(' ')
const unique = (items: string[]): string[] => [...new Set(items)]

// The folder of the nearest enclosing repository when the workspace is a subfolder of it inside the home folder, so git can find its
// work tree and ignore files. The home folder itself never qualifies, and writes stay limited to the workspace.
function repoRoot(workspace: string, home: string): string | null {
  for (let dir = workspace; dir.startsWith(`${home}/`); dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir === workspace ? null : dir
  }
  return null
}

// A sandbox-exec profile for one command. Later rules win over earlier ones.
export function buildProfile(opts: SandboxOptions & { home: string; tmpDirs: string[] }): string {
  const home = realPath(opts.home)
  const workspace = realPath(opts.workspace)
  const tmp = unique(opts.tmpDirs.map(realPath))
  const toolchains = TOOLCHAINS.map((name) => join(opts.home, name)).filter((path) => existsSync(path))
  const repo = repoRoot(workspace, home)
  const readable = unique([workspace, ...tmp, ...(repo ? [repo] : []), ...[...opts.readable, ...toolchains].flatMap((path) => [resolve(path), realPath(path)])])
  const ancestors = new Set<string>()
  for (const path of readable) {
    for (let dir = dirname(path); dir === home || dir.startsWith(`${home}/`); dir = dirname(dir)) ancestors.add(dir)
  }
  const lines = ['(version 1)', '(allow default)']
  if (!opts.network) {
    lines.push('(deny network*)', '(deny mach-lookup (global-name "com.apple.mDNSResponder") (global-name "com.apple.dnssd.service"))')
  }
  lines.push(
    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name "com.apple.security.agent"))',
    '(deny mach-lookup (global-name-prefix "com.apple.siri.VoiceShortcuts") (global-name-prefix "com.apple.siriactionsd") (global-name-prefix "com.apple.shortcuts.") (global-name-prefix "com.apple.WorkflowKit"))',
    '(deny file-write*)',
    `(allow file-write* ${subpaths([workspace, ...tmp])} (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/tty") (regex #"^/dev/fd/") (literal "/dev/dtracehelper"))`,
    `(deny file-write* ${subpaths([join(workspace, '.git')])})`,
    `(deny file-read* ${subpaths([home])})`,
    `(allow file-read* ${subpaths(readable)})`,
  )
  if (ancestors.size > 0) lines.push(`(allow file-read-metadata ${[...ancestors].map((dir) => `(literal ${quoted(dir)})`).join(' ')})`)
  lines.push(
    '(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/osascript"))',
    '(deny appleevent-send)',
    '(deny signal)',
    '(allow signal (target same-sandbox))',
  )
  return lines.join('\n')
}

export interface SandboxStatus {
  available: boolean
  reason: string
}

// ASTEROW_SANDBOX_EXEC (or the older HYPERAL_SANDBOX_EXEC) points the sandbox at another binary, which is how tests make it unavailable.
export const sandboxExecPath = (): string => process.env.ASTEROW_SANDBOX_EXEC || process.env.HYPERAL_SANDBOX_EXEC || SANDBOX_EXEC

const probed = new Map<string, SandboxStatus>()

// Probed once per binary and process: the real profile shape around a command that does nothing.
export async function sandboxStatus(): Promise<SandboxStatus> {
  const path = sandboxExecPath()
  let found = probed.get(path)
  if (!found) {
    found = probe(path)
    probed.set(path, found)
  }
  return found
}

function probe(path: string): SandboxStatus {
  if (process.platform !== 'darwin') return { available: false, reason: 'the command sandbox only exists on macOS' }
  if (!existsSync(path)) return { available: false, reason: `${path} is missing` }
  const profile = buildProfile({ workspace: tmpdir(), network: false, readable: [], home: homedir(), tmpDirs: [tmpdir(), '/private/tmp'] })
  const run = spawnSync(path, ['-p', profile, '/usr/bin/true'], { encoding: 'utf8', timeout: 10_000 })
  if (run.status === 0) return { available: true, reason: 'sandbox-exec applied the profile' }
  const said = (run.error?.message ?? run.stderr ?? '').trim().split('\n')[0] ?? ''
  return { available: false, reason: said || `sandbox-exec exited with ${run.status ?? run.signal ?? 'no status'}` }
}
