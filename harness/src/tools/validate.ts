import type { ParamType, ToolSchema } from '../types.ts'
import { cutLine } from './bound.ts'

export type PreparedCall = { ok: true; args: Record<string, unknown>; notes: string[] } | { ok: false; error: string }

// Other names models use for an argument, by folded spelling. Case, "_" and "-" variants need no entry.
const ARG_ALIASES = new Map(
  Object.entries({
    path: 'file_path',
    file: 'file_path',
    filename: 'file_path',
    oldstr: 'old_string',
    oldtext: 'old_string',
    newstr: 'new_string',
    newtext: 'new_string',
    cmd: 'command',
  }),
)

const TOOL_ALIASES = new Map(
  Object.entries({
    shell: 'bash',
    sh: 'bash',
    run: 'bash',
    execute: 'bash',
    cat: 'read',
    str_replace: 'edit',
  }),
)

const TYPE_WORDS: Record<ParamType, { is: string; fix: string }> = {
  string: { is: 'a string', fix: 'a quoted string' },
  integer: { is: 'an integer', fix: 'a whole number' },
  boolean: { is: 'a boolean', fix: 'true or false' },
}

const fold = (key: string) => key.toLowerCase().replace(/[_-]/g, '')

export function normalizeToolName(name: string, offered: string[]): string | null {
  const plain = name.trim().replace(/^functions\./i, '').toLowerCase()
  const find = (wanted: string | undefined) => offered.find((tool) => tool.toLowerCase() === wanted) ?? null
  return find(plain) ?? find(TOOL_ALIASES.get(plain))
}

export function prepareCall(schema: ToolSchema, rawArgs: unknown): PreparedCall {
  const tool = schema.name
  const props = schema.parameters.properties
  const required = new Set(schema.parameters.required)
  const usage = `Call ${tool} again with a JSON object holding ${schema.parameters.required.join(', ') || 'its arguments'}.`

  let raw = rawArgs ?? {}
  for (let i = 0; i < 2 && typeof raw === 'string'; i++) {
    if (raw.trim() === '') {
      raw = {}
      break
    }
    try {
      raw = JSON.parse(raw)
    } catch {
      return { ok: false, error: `The arguments for ${tool} aren't valid JSON. ${usage}` }
    }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: `The arguments for ${tool} aren't a JSON object. ${usage}` }

  const given = new Map<string, unknown>()
  const ignored: string[] = []
  const entries = Object.entries(raw)
  for (const [key, value] of entries) if (Object.hasOwn(props, key)) given.set(key, value)
  for (const [key, value] of entries) {
    if (Object.hasOwn(props, key)) continue
    const folded = fold(key)
    const target = Object.keys(props).find((name) => fold(name) === folded) ?? ARG_ALIASES.get(folded)
    if (target !== undefined && Object.hasOwn(props, target) && !given.has(target)) given.set(target, value)
    else ignored.push(key)
  }

  const args: Record<string, unknown> = {}
  for (const [name, param] of Object.entries(props)) {
    const value = given.get(name)
    const blank = value === undefined || value === null
    if (required.has(name) && blank) return { ok: false, error: `${tool} needs "${name}" (${param.type}). Call ${tool} again with ${name} set.` }
    if (blank || (value === '' && !required.has(name))) continue
    const coerced = coerce(value, param.type)
    if (coerced === undefined) {
      const words = TYPE_WORDS[param.type]
      return { ok: false, error: `"${name}" for ${tool} has to be ${words.is}, not ${cutLine(JSON.stringify(value) ?? String(value), 40)}. Call ${tool} again with ${words.fix} there.` }
    }
    args[name] = coerced
  }
  if (ignored.length === 0) return { ok: true, args, notes: [] }
  const names = ignored.map((key) => `"${key}"`).join(', ')
  return { ok: true, args, notes: [`${tool} doesn't take ${names}, so ${ignored.length === 1 ? 'it was' : 'they were'} ignored.`] }
}

function coerce(value: unknown, type: ParamType): string | number | boolean | undefined {
  if (type === 'string') return typeof value === 'string' ? value : undefined
  if (type === 'integer') {
    const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
    return typeof number === 'number' && Number.isInteger(number) ? number : undefined
  }
  if (typeof value === 'boolean') return value
  const word = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return word === 'true' ? true : word === 'false' ? false : undefined
}
