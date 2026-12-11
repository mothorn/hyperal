import { dlopen, ptr } from 'bun:ffi'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readlinkSync, rmSync, writeSync } from 'node:fs'
import { constants, homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { LIMITS } from '../limits.ts'
import { buildProfile, realPath, sandboxExecPath, scrubEnv } from './sandbox.ts'
import type { SandboxOptions } from './sandbox.ts'

export type { SandboxOptions }

export interface CommandResult {
  // null when the harness stopped the command (time, memory, cancel).
  exitCode: number | null
  output: string
  spillPath: string | null
  timedOut: boolean
  overMemory: boolean
  aborted: boolean
  durationMs: number
  lastLine: string
}

export interface CommandOptions {
  command: string
  cwd: string
  timeoutMs: number
  memoryMb: number
  signal: AbortSignal
  sandbox: SandboxOptions | null
  spillDir: string
  maxChars: number
  env?: Record<string, string | undefined>
}

interface Proc {
  pid: number
  ppid: number
  pgid: number
  uid: number
  rssKb: number
  ageMs: number
}

const GRACE_MS = 2000
const SAMPLE_MS = 1000
const DEEP_EVERY = 5
const LAST_LINE_CHARS = 200
const PS_BUFFER = 32 * 1024 * 1024
const PROCFS = existsSync('/proc/self/environ')
const PROC_PIDUNIQIDENTIFIERINFO = 17

// Commands still running, each with what kills everything it started, so a harness that exits takes them along. Signals that end
// the process without an exit event (SIGHUP when the terminal closes, SIGTERM) have to go through process.exit to get here.
const running = new Map<number, () => void>()

export function killAll(): void {
  for (const kill of running.values()) kill()
}

process.on('exit', killAll)

interface Kin {
  id: bigint
  parent: bigint
  version: number
  parentVersion: number
}

interface Kernel {
  kin(pid: number): Kin | null
  confined(pid: number): boolean
}

// The kernel numbers every process once and records the number of its parent at fork time. A parent that dies leaves that record
// alone, so the children of a command stay recognisable after they leave its group, clear their environment and move away. But an
// orphan that execs after its parent died has that record overwritten with launchd's number (1). What an exec leaves alone is the
// version of its original parent's pid; versions only grow, so a parent whose version is newer than the command's own was started
// after the command began.
let kernel: Kernel | null | undefined
function kernelCalls(): Kernel | null {
  if (kernel !== undefined) return kernel
  kernel = null
  if (process.platform !== 'darwin') return kernel
  try {
    const proc = dlopen('/usr/lib/libproc.dylib', { proc_pidinfo: { args: ['i32', 'i32', 'u64', 'ptr', 'i32'], returns: 'i32' } }).symbols
    const system = dlopen('/usr/lib/libSystem.B.dylib', { sandbox_check: { args: ['i32', 'ptr', 'i32'], returns: 'i32' } }).symbols
    const buffer = new Uint8Array(64)
    const view = new DataView(buffer.buffer)
    kernel = {
      kin: (pid) =>
        proc.proc_pidinfo(pid, PROC_PIDUNIQIDENTIFIERINFO, 0n, ptr(buffer), buffer.length) >= 40
          ? { id: view.getBigUint64(16, true), parent: view.getBigUint64(24, true), version: view.getUint32(32, true), parentVersion: view.getUint32(36, true) }
          : null,
      confined: (pid) => system.sandbox_check(pid, null, 0) !== 0,
    }
  } catch {
    kernel = null
  }
  return kernel
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name)
  } catch {
    // already gone
  }
}

// "[[dd-]hh:]mm:ss", as ps prints the time since a process started.
function elapsedMs(text: string): number {
  const dash = text.indexOf('-')
  const days = dash < 0 ? 0 : Number(text.slice(0, dash))
  const seconds = text
    .slice(dash + 1)
    .split(':')
    .reduce((total, part) => total * 60 + Number(part), 0)
  return (days * 86400 + seconds) * 1000
}

function processTable(): Proc[] {
  const run = spawnSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,pgid=,uid=,rss=,etime='], { encoding: 'utf8', maxBuffer: PS_BUFFER })
  const table: Proc[] = []
  for (const line of (run.stdout ?? '').split('\n')) {
    const [pid, ppid, pgid, uid, rss, etime] = line.trim().split(/\s+/)
    if (etime === undefined) continue
    table.push({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), uid: Number(uid), rssKb: Number(rss), ageMs: elapsedMs(etime) })
  }
  return table
}

function environments(pids: number[]): Map<number, string> {
  const found = new Map<number, string>()
  if (PROCFS) {
    for (const pid of pids) {
      try {
        found.set(pid, readFileSync(`/proc/${pid}/environ`, 'utf8').replaceAll('\0', '\n'))
      } catch {
        // gone, or not ours to read
      }
    }
    return found
  }
  const asked = new Set(pids)
  const run = spawnSync('/bin/ps', ['-E', '-ww', '-o', 'pid=,command=', '-p', pids.join(',')], { encoding: 'utf8', maxBuffer: PS_BUFFER })
  let current: number | null = null
  for (const line of (run.stdout ?? '').split('\n')) {
    const pid = Number(/^\s*(\d+)\s/.exec(line)?.[1])
    if (asked.has(pid)) current = pid
    if (current !== null) found.set(current, `${found.get(current) ?? ''}\n${line}`)
  }
  return found
}

function workingDirs(pids: number[]): Map<number, string> {
  const found = new Map<number, string>()
  if (PROCFS) {
    for (const pid of pids) {
      try {
        found.set(pid, readlinkSync(`/proc/${pid}/cwd`))
      } catch {
        // gone, or not ours to read
      }
    }
    return found
  }
  const run = spawnSync('/usr/sbin/lsof', ['-nP', '-w', '-a', '-p', pids.join(','), '-d', 'cwd', '-Fpn'], { encoding: 'utf8', maxBuffer: PS_BUFFER })
  let current: number | null = null
  for (const line of (run.stdout ?? '').split('\n')) {
    if (line.startsWith('p')) current = Number(line.slice(1))
    else if (line.startsWith('n') && current !== null) found.set(current, line.slice(1))
  }
  return found
}

function lastLineOf(text: string): string {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i]!.split('\r').findLast((part) => part.trim() !== '') ?? '').trim()
    if (line !== '') return line.slice(0, LAST_LINE_CHARS)
  }
  return ''
}

const throughLastLine = (text: string): string => (text.lastIndexOf('\n') > 0 ? text.slice(0, text.lastIndexOf('\n') + 1) : text)
const fromFirstLine = (text: string): string => {
  const at = text.indexOf('\n')
  return at >= 0 && at < text.length - 1 ? text.slice(at + 1) : text
}

export function runCommand(opts: CommandOptions): Promise<CommandResult> {
  const startedAt = Date.now()
  if (opts.signal.aborted) {
    return Promise.resolve({ exitCode: null, output: '', spillPath: null, timedOut: false, overMemory: false, aborted: true, durationMs: 0, lastLine: '' })
  }
  const id = randomBytes(8).toString('hex')
  const marker = `ASTEROW_CMD=${id}`
  const cwd = realPath(opts.cwd)
  const uid = process.getuid?.() ?? -1

  mkdirSync(opts.spillDir, { recursive: true, mode: 0o700 })
  const spillFile = join(opts.spillDir, `cmd-${id}.txt`)
  const spill = openSync(spillFile, 'w', 0o600)

  // stderr joins stdout inside the shell, so the two arrive in the order they were written.
  const shell = ['/bin/bash', '-c', 'exec /bin/bash -c "$1" 2>&1', 'bash', opts.command]
  const argv = opts.sandbox
    ? [sandboxExecPath(), '-p', buildProfile({ ...opts.sandbox, home: homedir(), tmpDirs: [tmpdir(), '/private/tmp'] }), ...shell]
    : shell

  return new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: opts.cwd,
      env: { ...scrubEnv(opts.env ?? process.env), ASTEROW_CMD: id },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const group = child.pid
    if (group === undefined) {
      child.once('error', (error) => {
        closeSync(spill)
        rmSync(spillFile, { force: true })
        reject(error)
      })
      return
    }
    // Numbers of the processes this command started, the command's own first.
    const lineage = new Set<bigint>()
    const calls = kernelCalls()
    const leader = calls?.kin(group)
    if (leader) lineage.add(leader.id)

    const headMax = Math.floor(opts.maxChars * LIMITS.bashHeadShare)
    const tailMax = Math.max(0, opts.maxChars - headMax)
    const decoder = new TextDecoder()
    let head = ''
    let tail = ''
    let dropped = 0
    let bytes = 0
    let written = 0
    const keep = (text: string): void => {
      const room = headMax - head.length
      if (room > 0) head += text.slice(0, room)
      tail += text.slice(Math.max(0, room))
      if (tail.length > tailMax) {
        dropped += tail.length - tailMax
        tail = tail.slice(tail.length - tailMax)
      }
    }
    const onData = (chunk: Buffer): void => {
      bytes += chunk.length
      if (written < LIMITS.spillMaxBytes) {
        const part = chunk.subarray(0, LIMITS.spillMaxBytes - written)
        written += writeSync(spill, part)
      }
      keep(decoder.decode(chunk, { stream: true }))
    }
    child.stdout!.on('data', onData)
    child.stderr!.on('data', onData)

    // Processes seen as part of this command, with the time each started.
    const tracked = new Map<number, number>()
    // Everything alive that this command started: its group, what those processes spawned, and, on a deep
    // look, anything carrying the marker or orphaned inside the command's folder. Only processes born after
    // the command began can qualify, so nothing that was already running is ever touched.
    const ours = (deep: boolean): Proc[] => {
      const now = Date.now()
      const table = processTable()
      const born = (proc: Proc): number => now - proc.ageMs
      const fresh = (proc: Proc): boolean => proc.ageMs <= now - startedAt + 1500
      const mine = new Set<number>()
      const harness = new Set<number>()
      const parents = new Map(table.map((proc) => [proc.pid, proc.ppid]))
      for (let pid: number | undefined = process.pid; pid !== undefined && pid > 1 && !harness.has(pid); pid = parents.get(pid)) harness.add(pid)
      const adopt = (): void => {
        for (let grew = true; grew; ) {
          grew = false
          for (const proc of table) {
            if (!mine.has(proc.pid) && mine.has(proc.ppid) && fresh(proc) && !harness.has(proc.pid)) {
              mine.add(proc.pid)
              grew = true
            }
          }
        }
      }
      for (const proc of table) {
        const seen = tracked.get(proc.pid)
        if (proc.pgid === group || (seen !== undefined && Math.abs(seen - born(proc)) < 3000)) mine.add(proc.pid)
      }
      // Whatever the kernel's records tie to the command: the children of its processes, seen or already gone, however far they moved.
      // A deep look at a sandboxed command also takes its orphans: born since it began, left by a parent that started after it did,
      // and confined. What launchd started, or anything older, is not taken. The parent's pid version is what shows this, since an
      // orphan that execs loses the parent's number. Without the sandbox nothing proves an orphan came from the command, so none is taken.
      const foreign = new Set<number>()
      const adoptKin = (deep: boolean): void => {
        if (!calls) return
        const young = table.filter((proc) => fresh(proc) && !harness.has(proc.pid))
        const seen = new Map<number, Kin | null>()
        const known = (pid: number): Kin | null => {
          if (!seen.has(pid)) seen.set(pid, calls.kin(pid))
          return seen.get(pid) ?? null
        }
        for (let grew = true; grew; ) {
          grew = false
          for (const proc of young) {
            const self = known(proc.pid)
            if (!self || !(mine.has(proc.pid) || lineage.has(self.id) || lineage.has(self.parent))) continue
            if (!mine.has(proc.pid) || !lineage.has(self.id)) {
              lineage.add(self.id)
              mine.add(proc.pid)
              grew = true
            }
          }
          if (deep && leader && opts.sandbox) {
            for (const proc of young) {
              const self = known(proc.pid)
              if (!mine.has(proc.pid) && !foreign.has(proc.pid) && proc.ppid === 1 && proc.uid === uid && self !== null && self.parentVersion >= leader.version && calls.confined(proc.pid)) {
                lineage.add(self.id)
                mine.add(proc.pid)
                grew = true
              }
            }
          }
          adopt()
        }
      }
      adopt()
      adoptKin(false)
      if (deep) {
        const strangers = table.filter((proc) => !mine.has(proc.pid) && proc.uid === uid && fresh(proc) && !harness.has(proc.pid))
        const envs = strangers.length > 0 ? environments(strangers.map((proc) => proc.pid)) : new Map<number, string>()
        const orphans: number[] = []
        for (const proc of strangers) {
          const env = envs.get(proc.pid) ?? ''
          if (env.includes(marker)) mine.add(proc.pid)
          else if (env.includes('ASTEROW_CMD=') || env.includes('HYPERAL_CMD=')) foreign.add(proc.pid)
          else if (proc.ppid === 1) orphans.push(proc.pid)
        }
        if (orphans.length > 0) {
          for (const [pid, dir] of workingDirs(orphans)) {
            if (dir === cwd || dir.startsWith(`${cwd}/`)) mine.add(pid)
          }
        }
        adopt()
        adoptKin(true)
      }
      const alive = table.filter((proc) => mine.has(proc.pid))
      for (const proc of alive) if (!tracked.has(proc.pid)) tracked.set(proc.pid, born(proc))
      return alive
    }

    let timedOut = false
    let overMemory = false
    let aborted = false
    let killTimer: ReturnType<typeof setTimeout> | null = null
    const signalAll = (name: NodeJS.Signals): void => {
      signal(-group, name)
      for (const proc of ours(false)) signal(proc.pid, name)
    }
    running.set(group, () => signalAll('SIGKILL'))
    const stop = (name: 'SIGTERM' | 'SIGKILL'): void => {
      signalAll(name)
      if (name === 'SIGTERM') killTimer ??= setTimeout(() => signalAll('SIGKILL'), GRACE_MS)
    }
    const timer = setTimeout(() => {
      timedOut = true
      stop('SIGTERM')
    }, opts.timeoutMs)
    const onAbort = (): void => {
      aborted = true
      stop('SIGTERM')
    }
    opts.signal.addEventListener('abort', onAbort, { once: true })
    let ticks = 0
    const sampler = setInterval(() => {
      const kb = ours(++ticks % DEEP_EVERY === 0).reduce((sum, proc) => sum + proc.rssKb, 0)
      if (kb / 1024 > opts.memoryMb) {
        overMemory = true
        stop('SIGKILL')
      }
    }, SAMPLE_MS)

    const closed = new Promise<void>((done) => child.once('close', () => done()))
    child.once('error', () => {
      // spawn failures are reported through the exit below; nothing to add here
    })
    child.once('exit', (code, killedBy) => {
      void (async () => {
        clearTimeout(timer)
        clearInterval(sampler)
        if (killTimer) clearTimeout(killTimer)
        opts.signal.removeEventListener('abort', onAbort)
        for (let round = 0; round < 3; round++) {
          signal(-group, 'SIGKILL')
          const left = ours(true)
          if (left.length === 0) break
          for (const proc of left) signal(proc.pid, 'SIGKILL')
          await Bun.sleep(40)
        }
        running.delete(group)
        await Promise.race([closed, Bun.sleep(500)])
        child.stdout!.destroy()
        child.stderr!.destroy()
        keep(decoder.decode())
        closeSync(spill)

        const stopped = timedOut || overMemory || aborted
        let exitCode = stopped ? null : code
        if (!stopped && code === null && killedBy) exitCode = 128 + (constants.signals[killedBy] ?? 0)
        let output = head + tail
        let spillPath: string | null = null
        if (dropped === 0) rmSync(spillFile, { force: true })
        else {
          spillPath = spillFile
          const where = bytes > written ? `its first ${Math.floor(written / 1024 / 1024)} MB are in ${spillFile}` : `the full output is in ${spillFile}`
          const note = (cut: number): string => `[... ${cut} characters cut; ${where} ...]\n`
          const room = Math.max(0, opts.maxChars - note(head.length + tail.length + dropped).length - 1)
          const headRoom = Math.floor(room * LIMITS.bashHeadShare)
          const start = throughLastLine(head.slice(0, headRoom))
          const end = fromFirstLine(tail.slice(Math.max(0, tail.length - (room - headRoom))))
          const cut = head.length + tail.length + dropped - start.length - end.length
          output = `${start}${start === '' || start.endsWith('\n') ? '' : '\n'}${note(cut)}${end}`
        }
        resolve({
          exitCode,
          output,
          spillPath,
          timedOut,
          overMemory,
          aborted,
          durationMs: Date.now() - startedAt,
          lastLine: lastLineOf(tail.trim() === '' ? head : tail),
        })
      })()
    })
  })
}
