import { existsSync, readFileSync } from 'node:fs'
import { homedir, totalmem } from 'node:os'
import { join } from 'node:path'
import type { Config, Mode } from './types.ts'

const MODES: Mode[] = ['ask', 'edits', 'plan', 'auto']

export function defaultConfig(env: Record<string, string | undefined> = process.env): Config {
  const ramMb = Math.floor(totalmem() / 1024 / 1024)
  return {
    home: resolveHome(env),
    modelHost: normalizeHost(env.MODEL_RUNNER_HOST),
    model: env.ASTEROW_MODEL || env.HYPERAL_MODEL || null,
    standIn: 'hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M',
    registry: null,
    contextTokens: 16384,
    outputTokens: 4096,
    temperature: 0.2,
    think: false,
    keepAlive: '30m',
    maxSteps: 40,
    retries: 3,
    retryBaseMs: 1000,
    firstByteTimeoutMs: 300_000,
    idleTimeoutMs: 120_000,
    mode: 'ask',
    sandbox: true,
    network: false,
    permissions: { allow: [], deny: [] },
    bashTimeoutMs: 120_000,
    bashMaxTimeoutMs: 600_000,
    bashMemoryMb: Math.min(4096, Math.floor(ramMb / 4)),
    tools: null,
    sessionsKept: 30,
    memoryShare: 11 / 16,
    webSearch: false,
  }
}

// ASTEROW_HOME, then the older HYPERAL_HOME, then ~/.asterow. A ~/.hyperal folder from Hyperal Code 0.1 is used where it
// is, sessions, history and config.json included, until a ~/.asterow exists.
export function resolveHome(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  if (env.ASTEROW_HOME) return env.ASTEROW_HOME
  if (env.HYPERAL_HOME) return env.HYPERAL_HOME
  const fresh = join(home, '.asterow')
  const old = join(home, '.hyperal')
  return !existsSync(fresh) && existsSync(old) ? old : fresh
}

// Whether the endpoint is this machine: the memory check only means something for a model loaded here.
export function isLocalHost(host: string): boolean {
  try {
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(new URL(host).hostname)
  } catch {
    return true
  }
}

export function normalizeHost(value: string | undefined): string {
  const raw = (value || '').trim()
  if (!raw) return 'http://127.0.0.1:12434'
  const withScheme = /^https?:\/\//.test(raw) ? raw : `http://${raw}`
  return withScheme.replace(/\/+$/, '')
}

// Defaults, then <home>/config.json, then flags. A broken config file is an error the user should see.
export function loadConfig(overrides: Partial<Config> = {}, env: Record<string, string | undefined> = process.env): Config {
  const base = defaultConfig(env)
  const file = readConfigFile(join(overrides.home ?? base.home, 'config.json'))
  const merged: Config = { ...base, ...file, ...stripUndefined(overrides) }
  merged.permissions = {
    allow: [...(file.permissions?.allow ?? []), ...(overrides.permissions?.allow ?? [])],
    deny: [...(file.permissions?.deny ?? []), ...(overrides.permissions?.deny ?? [])],
  }
  if (!MODES.includes(merged.mode)) throw new Error(`Unknown mode "${merged.mode}". Use ask, edits, plan or auto.`)
  if (typeof merged.webSearch !== 'boolean') throw new Error('webSearch in config.json has to be true or false.')
  if (merged.outputTokens >= merged.contextTokens) throw new Error('outputTokens has to be smaller than contextTokens.')
  return merged
}

function readConfigFile(path: string): Partial<Config> {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return {}
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Partial<Config>
  } catch {
    // fall through to the error below
  }
  throw new Error(`${path} isn't valid JSON. Fix it or delete it.`)
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}
