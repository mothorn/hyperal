import { expect, test } from 'bun:test'
import type { ToolSchema } from '../src/types.ts'
import { editTool } from '../src/tools/edit.ts'
import { globTool } from '../src/tools/glob.ts'
import { readTool } from '../src/tools/read.ts'
import { normalizeToolName, prepareCall } from '../src/tools/validate.ts'

const bash: ToolSchema = {
  name: 'bash',
  description: 'Run a command.',
  parameters: { type: 'object', properties: { command: { type: 'string', description: 'c' }, timeout: { type: 'integer', description: 't' } }, required: ['command'] },
}

function args(schema: ToolSchema, raw: unknown): Record<string, unknown> {
  const prepared = prepareCall(schema, raw)
  if (!prepared.ok) throw new Error(`expected the call to pass: ${prepared.error}`)
  return prepared.args
}

function error(schema: ToolSchema, raw: unknown): string {
  const prepared = prepareCall(schema, raw)
  if (prepared.ok) throw new Error(`expected the call to fail, got ${JSON.stringify(prepared.args)}`)
  return prepared.error
}

test('ISC-16: a missing required argument is named in the error', () => {
  expect(error(readTool.schema, {})).toBe('read needs "file_path" (string). Call read again with file_path set.')
  expect(error(readTool.schema, { offset: 3 })).toContain('"file_path"')
  expect(error(readTool.schema, { file_path: null })).toContain('"file_path"')
  expect(error(readTool.schema, undefined)).toContain('"file_path"')
  expect(error(readTool.schema, '')).toContain('"file_path"')
})

test('ISC-16: the first missing argument, in schema order, is the one named', () => {
  expect(error(editTool.schema, { file_path: 'a.ts' })).toContain('"old_string"')
  expect(error(editTool.schema, { file_path: 'a.ts', old_string: 'x' })).toContain('"new_string"')
  expect(error(editTool.schema, { new_string: 'y' })).toContain('"file_path"')
  expect(prepareCall(editTool.schema, { file_path: 'a.ts', old_string: 'x', new_string: '' }).ok).toBe(true)
})

test('ISC-16: a wrong type is an error that names the argument and says what to send', () => {
  expect(error(readTool.schema, { file_path: 'a.ts', offset: 'ten' })).toBe('"offset" for read has to be an integer, not "ten". Call read again with a whole number there.')
  expect(error(readTool.schema, { file_path: 'a.ts', limit: 2.5 })).toContain('"limit"')
  expect(error(readTool.schema, { file_path: 12 })).toContain('has to be a string')
  expect(error(readTool.schema, { file_path: ['a.ts'] })).toContain('"file_path"')
  expect(error(editTool.schema, { file_path: 'a', old_string: 'b', new_string: 'c', replace_all: 'maybe' })).toContain('true or false')
})

test('ISC-16: arguments that are not a JSON object are refused with the names to send', () => {
  expect(error(editTool.schema, '{"file_path": "a.ts", ')).toBe("The arguments for edit aren't valid JSON. Call edit again with a JSON object holding file_path, old_string, new_string.")
  expect(error(readTool.schema, [1, 2])).toContain("aren't a JSON object")
  expect(error(readTool.schema, 7)).toContain("aren't a JSON object")
  expect(error(readTool.schema, '"just a string"')).toContain('Call read again with a JSON object holding file_path.')
  expect(error(readTool.schema, 'true')).toContain("aren't a JSON object")
})

test('ISC-17: strings are coerced to the integer or boolean the schema asks for', () => {
  expect(args(readTool.schema, { file_path: 'a.ts', offset: '20', limit: ' 5 ' })).toEqual({ file_path: 'a.ts', offset: 20, limit: 5 })
  expect(args(editTool.schema, { file_path: 'a', old_string: 'b', new_string: 'c', replace_all: 'true' }).replace_all).toBe(true)
  expect(args(editTool.schema, { file_path: 'a', old_string: 'b', new_string: 'c', replace_all: 'False' }).replace_all).toBe(false)
  expect(args(bash, { command: 'ls', timeout: '3000' })).toEqual({ command: 'ls', timeout: 3000 })
})

test('ISC-17: values already of the right type pass through untouched', () => {
  expect(args(readTool.schema, { file_path: '20', offset: 20 })).toEqual({ file_path: '20', offset: 20 })
  expect(args(editTool.schema, { file_path: 'a', old_string: 'true', new_string: '7', replace_all: true })).toEqual({ file_path: 'a', old_string: 'true', new_string: '7', replace_all: true })
})

test('ISC-17: an optional argument sent as null or as an empty string counts as not sent', () => {
  expect(args(readTool.schema, { file_path: 'a.ts', offset: null, limit: '' })).toEqual({ file_path: 'a.ts' })
  expect(args(globTool.schema, { pattern: '*.ts', path: '' })).toEqual({ pattern: '*.ts' })
})

test('ISC-17: arguments sent as a JSON string are parsed first', () => {
  expect(args(readTool.schema, '{"file_path": "a.ts", "offset": "3"}')).toEqual({ file_path: 'a.ts', offset: 3 })
  expect(args(readTool.schema, JSON.stringify(JSON.stringify({ file_path: 'a.ts' })))).toEqual({ file_path: 'a.ts' })
})

test('ISC-18: path, filePath, file and filename all mean file_path', () => {
  for (const alias of ['path', 'filePath', 'file', 'filename', 'file-path', 'FILE_PATH']) {
    expect(args(readTool.schema, { [alias]: 'src/a.ts' })).toEqual({ file_path: 'src/a.ts' })
  }
})

test('ISC-18: the other spellings of old_string, new_string, replace_all and command are mapped', () => {
  const want = { file_path: 'a.ts', old_string: 'x', new_string: 'y', replace_all: true }
  expect(args(editTool.schema, { filePath: 'a.ts', oldString: 'x', newString: 'y', replaceAll: true })).toEqual(want)
  expect(args(editTool.schema, { path: 'a.ts', old_str: 'x', new_str: 'y', replaceAll: 'true' })).toEqual(want)
  expect(args(editTool.schema, { file: 'a.ts', oldText: 'x', newText: 'y', replace_all: true })).toEqual(want)
  expect(args(bash, { cmd: 'ls -la' })).toEqual({ command: 'ls -la' })
})

test('ISC-18: an alias never replaces an argument the schema has under that very name', () => {
  expect(args(globTool.schema, { pattern: '*.ts', path: 'src' })).toEqual({ pattern: '*.ts', path: 'src' })
  const both = prepareCall(readTool.schema, { path: 'wrong.ts', file_path: 'right.ts' })
  expect(both).toEqual({ ok: true, args: { file_path: 'right.ts' }, notes: ['read doesn\'t take "path", so it was ignored.'] })
})

test('unknown arguments are dropped and named in a note', () => {
  const prepared = prepareCall(readTool.schema, { file_path: 'a.ts', encoding: 'utf8', mode: 'r', toString: 1 })
  expect(prepared).toEqual({ ok: true, args: { file_path: 'a.ts' }, notes: ['read doesn\'t take "encoding", "mode", "toString", so they were ignored.'] })
  expect(prepareCall(readTool.schema, { file_path: 'a.ts' })).toEqual({ ok: true, args: { file_path: 'a.ts' }, notes: [] })
})

test('normalizeToolName finds an offered tool by case, prefix or alias', () => {
  const offered = ['read', 'edit', 'write', 'bash', 'glob', 'grep', 'todo']
  expect(normalizeToolName('read', offered)).toBe('read')
  expect(normalizeToolName('Read', offered)).toBe('read')
  expect(normalizeToolName(' GREP ', offered)).toBe('grep')
  expect(normalizeToolName('functions.edit', offered)).toBe('edit')
  expect(normalizeToolName('functions.Shell', offered)).toBe('bash')
  for (const alias of ['shell', 'sh', 'run', 'execute']) expect(normalizeToolName(alias, offered)).toBe('bash')
  expect(normalizeToolName('cat', offered)).toBe('read')
  expect(normalizeToolName('str_replace', offered)).toBe('edit')
})

test('normalizeToolName returns null for a tool that is not offered', () => {
  expect(normalizeToolName('delete_everything', ['read', 'bash'])).toBeNull()
  expect(normalizeToolName('shell', ['read', 'edit'])).toBeNull()
  expect(normalizeToolName('cat', ['bash'])).toBeNull()
  expect(normalizeToolName('constructor', ['read'])).toBeNull()
  expect(normalizeToolName('', ['read'])).toBeNull()
})
