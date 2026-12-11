export interface EnvFacts {
  cwd: string
  date: string
  platform: string
  gitBranch: string | null
  gitChanged: number | null
}

const OS_NAMES: Record<string, string> = { darwin: 'macOS', linux: 'Linux' }

export async function gatherEnv(cwd: string): Promise<EnvFacts> {
  const now = new Date()
  const two = (n: number) => String(n).padStart(2, '0')
  return {
    cwd,
    date: `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`,
    platform: `${OS_NAMES[process.platform] ?? process.platform} ${process.arch}`,
    ...(await gitFacts(cwd)),
  }
}

// One read-only git call. --no-optional-locks keeps it from rewriting the index, and the fsmonitor
// override stops a repository's own config from starting a program.
async function gitFacts(cwd: string): Promise<Pick<EnvFacts, 'gitBranch' | 'gitChanged'>> {
  const none = { gitBranch: null, gitChanged: null }
  try {
    const git = Bun.spawn(['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v2', '--branch'], {
      cwd,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: 5000,
    })
    const [out, code] = await Promise.all([new Response(git.stdout).text(), git.exited])
    if (code !== 0) return none
    const lines = out.split('\n').filter(Boolean)
    const header = (key: string) => lines.find((l) => l.startsWith(`# branch.${key} `))?.slice(`# branch.${key} `.length) ?? ''
    const head = header('head')
    return {
      gitBranch: head === '(detached)' ? `detached at ${header('oid').slice(0, 7)}` : head || null,
      gitChanged: lines.filter((l) => !l.startsWith('#')).length,
    }
  } catch {
    return none
  }
}
