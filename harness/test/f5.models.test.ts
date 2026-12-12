import { expect, test } from 'bun:test'
import { defaultConfig } from '../src/config.ts'
import { canonical, checkModelFits, checkOwnWindow, chooseModel, findModel, fitWindow, isAsterowName, modelLabel, notInstalled, own, requireTools, visibleModels } from '../src/provider/models.ts'
import { buildSystemPrompt } from '../src/prompt/system.ts'
import { loadRegistry, lookup, registryPath, type Registry } from '../src/provider/registry.ts'
import { ProviderError } from '../src/types.ts'
import type { ModelInfo, ModelSummary } from '../src/types.ts'

const GIB = 2 ** 30
const STAND_IN = 'hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M'

const model = (name: string, gb = 7.64): ModelSummary => ({ name, sizeBytes: gb * 1e9, parameterSize: '' })
const info = (over: Partial<ModelInfo> = {}): ModelInfo => ({ name: STAND_IN, sizeBytes: 7.64e9, contextLength: 262144, capabilities: ['completion', 'vision', 'tools', 'thinking'], ...over })

function failure(run: () => unknown): ProviderError {
  try {
    run()
  } catch (err) {
    if (err instanceof ProviderError) return err
    throw err
  }
  throw new Error('expected a ProviderError, and nothing was thrown')
}

test('ISC-126: a model over 11/16 of the memory is refused with both sizes in the message', () => {
  const share = defaultConfig({}).memoryShare
  expect(share).toBe(11 / 16)
  const err = failure(() => checkModelFits(info({ name: 'big:17b', sizeBytes: 17e9 }), 16 * GIB, share))
  expect(err.kind).toBe('fatal')
  expect(err.message).toContain('big:17b')
  expect(err.message).toContain('17.0 GB')
  expect(err.message).toContain('11.8 GB')
  expect(err.hint).toContain('--model')
})

test('ISC-126: the limit is exact: a model at 11/16 of the memory passes and one byte more is refused', () => {
  const total = 16 * GIB
  const limit = total * (11 / 16)
  expect(() => checkModelFits(info({ sizeBytes: limit }), total, 11 / 16)).not.toThrow()
  expect(failure(() => checkModelFits(info({ sizeBytes: limit + 1 }), total, 11 / 16)).kind).toBe('fatal')
  expect(() => checkModelFits(info(), total, 11 / 16)).not.toThrow()
})

test('ISC-126: the limit follows the machine: the same model fits where there is more memory', () => {
  const titan = info({ name: 'hyperal-titan-1.0:135b', sizeBytes: 114e9 })
  expect(failure(() => checkModelFits(titan, 16 * GIB, 11 / 16)).message).toContain('114.0 GB')
  expect(() => checkModelFits(titan, 512 * GIB, 11 / 16)).not.toThrow()
})

test('ISC-173: a model whose own window is bigger than the budget is flagged with the command that bakes the budget in', () => {
  const err = failure(() => checkOwnWindow(info({ name: 'huggingface.co/x/big:q4', contextLength: 262144 }), 16384))
  expect(err.kind).toBe('fatal')
  expect(err.message).toContain('262144-token window')
  expect(err.hint).toBe('Bake the 16384-token budget into it: docker model package --from huggingface.co/x/big:q4 --context-size 16384 huggingface.co/x/big:q4')
  for (const contextLength of [16384, 8192, null]) expect(() => checkOwnWindow(info({ contextLength }), 16384)).not.toThrow()
})

test('ISC-173: a model packaged with a smaller window runs at its own, and one too small for the reply reserve is refused', () => {
  expect(fitWindow(info({ contextLength: 8192 }), 16384, 4096)).toBe(8192)
  expect(fitWindow(info({ contextLength: 262144 }), 16384, 4096)).toBe(16384)
  expect(fitWindow(info({ contextLength: null }), 16384, 4096)).toBe(16384)
  const err = failure(() => fitWindow(info({ name: 'tiny:1b', contextLength: 4096 }), 16384, 4096))
  expect(err.message).toContain('tiny:1b reads only 4096 tokens')
  expect(err.hint).toContain('outputTokens')
})

test('ISC-127: a model without the tools capability is refused with a message saying so', () => {
  const err = failure(() => requireTools(info({ name: 'plain:1b', capabilities: ['completion', 'vision'] })))
  expect(err.kind).toBe('fatal')
  expect(err.message).toContain('plain:1b')
  expect(err.message).toContain("can't call tools")
  expect(err.hint).toContain('tools')
})

test('ISC-127: a model that lists tools is accepted', () => {
  expect(() => requireTools(info())).not.toThrow()
})

const REGISTRY: Registry = {
  path: 'models/asterow.json',
  models: [
    { alias: 'verse', name: 'Asterow Verse', runtimeId: 'asterow-field:31b-bf16', trainedId: 'asterow-verse-1.0:131b', aliases: ['field', 'spark'], legacyIds: ['asterow-field-1.0:131b', 'hyperal-spark-1.0:131b'], capabilities: ['text', 'tools', 'vision'] },
    { alias: 'coda', name: 'Asterow Coda', runtimeId: 'asterow-trace:35b-a3b-bf16', trainedId: 'asterow-coda-1.0:135b', aliases: ['trace', 'titan'], legacyIds: ['asterow-trace-1.0:135b', 'hyperal-titan-1.0:135b'], capabilities: ['text', 'tools', 'vision'] },
  ],
}
const TRACE = REGISTRY.models[1]!
const FIELD = REGISTRY.models[0]!

test('ISC-128: with no model named, Workbench runs coda: the trained model once installed, else the checkpoint, else an older trace or titan name', () => {
  const runtime = model('asterow-trace:35b-a3b-bf16', 111)
  const trained = model('asterow-coda-1.0:135b', 114)
  const legacy = model('hyperal-titan-1.0:135b', 114)
  const older = model('asterow-trace-1.0:135b', 114)
  expect(chooseModel({ requested: null, registry: REGISTRY, installed: [older, legacy] })).toEqual({ name: older.name, standIn: false, entry: TRACE })
  expect(chooseModel({ requested: null, registry: REGISTRY, installed: [model(STAND_IN), runtime] })).toEqual({ name: runtime.name, standIn: false, entry: TRACE })
  expect(chooseModel({ requested: null, registry: REGISTRY, installed: [runtime, trained] })).toEqual({ name: trained.name, standIn: false, entry: TRACE })
  expect(chooseModel({ requested: null, registry: REGISTRY, installed: [model(STAND_IN), legacy] })).toEqual({ name: legacy.name, standIn: false, entry: TRACE })
})

test('ISC-128: nothing is swapped in: with coda missing, the stand-in is not used and the error points to asterow doctor', () => {
  const err = failure(() => chooseModel({ requested: null, registry: REGISTRY, installed: [model(STAND_IN), model('asterow-field:31b-bf16')], host: 'http://studio.local:12434' }))
  expect(err.kind).toBe('model-not-found')
  expect(err.message).toContain('Asterow Coda (asterow-trace:35b-a3b-bf16)')
  expect(err.message).toContain('http://studio.local:12434')
  expect(err.hint).toContain('asterow doctor')
})

test('ISC-128: aliases, older aliases and listed IDs all resolve through the registry, and a name asked for wins', () => {
  const installed = [model('asterow-field:31b-bf16', 62), model('asterow-trace:35b-a3b-bf16', 111), model(STAND_IN)]
  for (const name of ['verse', 'VERSE', 'field', 'FIELD', 'spark', 'hyperal-spark-1.0:131b', 'asterow-field-1.0:131b', 'asterow-verse-1.0:131b']) expect(chooseModel({ requested: name, registry: REGISTRY, installed })).toEqual({ name: 'asterow-field:31b-bf16', standIn: false, entry: FIELD })
  for (const name of ['coda', 'trace', 'titan', 'asterow-trace-1.0:135b', 'asterow-coda-1.0:135b']) expect(chooseModel({ requested: name, registry: REGISTRY, installed }).name).toBe('asterow-trace:35b-a3b-bf16')
  expect(chooseModel({ requested: STAND_IN, registry: REGISTRY, installed })).toEqual({ name: STAND_IN, standIn: true, entry: null })
  expect(lookup(REGISTRY, 'gemma4:12b', canonical)).toBeUndefined()
})

test('ISC-128: without a registry, an installed asterow-<name>-<number> or hyperal- model is chosen, the coding one first, and nothing else', () => {
  expect(chooseModel({ requested: null, registry: null, installed: [model(STAND_IN), model('hyperal-spark-1.0:131b'), model('hyperal-titan-1.0:135b')] }).name).toBe('hyperal-titan-1.0:135b')
  expect(chooseModel({ requested: null, registry: null, installed: [model('asterow-verse-1.0:131b'), model('asterow-coda-1.0:135b')] }).name).toBe('asterow-coda-1.0:135b')
  expect(chooseModel({ requested: null, registry: null, installed: [model('asterow-fast-1.0')] }).name).toBe('asterow-fast-1.0')
  expect(() => chooseModel({ requested: null, registry: null, installed: [model('asterow-field:31b-bf16')] })).toThrow()
  const err = failure(() => chooseModel({ requested: null, registry: null, installed: [model(STAND_IN), model('gemma4:12b')] }))
  expect(err.kind).toBe('model-not-found')
  expect(err.hint).toContain('--model')
})

test('the registry beside the harness maps verse and coda, and the older field, trace, spark and titan, to the same Model Runner IDs', () => {
  const registry = loadRegistry(registryPath(null, {}))
  expect(registry).not.toBeNull()
  const coda = lookup(registry, 'coda', canonical)!
  const verse = lookup(registry, 'verse', canonical)!
  expect(coda.runtimeId).toBe('asterow-trace:35b-a3b-bf16')
  expect(verse.runtimeId).toBe('asterow-field:31b-bf16')
  for (const name of ['trace', 'titan', 'asterow-trace-1.0:135b', 'hyperal-titan-1.0:135b', 'asterow-coda-1.0:135b']) expect(lookup(registry, name, canonical)?.alias).toBe('coda')
  for (const name of ['field', 'spark', 'asterow-field-1.0:131b', 'hyperal-spark-1.0:131b', 'asterow-verse-1.0:131b']) expect(lookup(registry, name, canonical)?.alias).toBe('verse')
  expect(loadRegistry('/nowhere/asterow.json')).toBeNull()
  expect(modelLabel('asterow-trace:35b-a3b-bf16', coda)).toBe('Asterow Coda')
  expect(modelLabel('asterow-field:31b-bf16', verse)).toBe('Asterow Verse')
  expect(modelLabel('hyperal-spark-1.0:131b')).toBe('Hyperal Spark 1.0')
})

test('a requested model that is not installed is refused with the installed names', () => {
  const err = failure(() => chooseModel({ requested: 'nope:1b', registry: REGISTRY, installed: [model(STAND_IN), model('gemma4:12b')] }))
  expect(err.kind).toBe('model-not-found')
  expect(err.message).toContain('nope:1b')
  expect(err.message).toContain(STAND_IN)
  expect(err.message).toContain('gemma4:12b')
  expect(err.hint).toContain('docker model pull nope:1b')
})

test('names match the way Docker Model Runner stores them: hf.co as huggingface.co, any case, ai/ optional, no tag as :latest', () => {
  const stored = model('huggingface.co/unsloth/qwen3.5-9b-gguf:Q4_K_M')
  const installed = [model('ai/llama3.2:latest'), stored]
  expect(chooseModel({ requested: 'llama3.2', registry: null, installed }).name).toBe('ai/llama3.2:latest')
  expect(chooseModel({ requested: STAND_IN, registry: null, installed })).toEqual({ name: stored.name, standIn: true, entry: null })
  expect(findModel(installed, 'HF.CO/unsloth/Qwen3.5-9B-GGUF:q4_k_m')).toBe(stored)
  expect(findModel(installed, 'docker.io/ai/llama3.2')?.name).toBe('ai/llama3.2:latest')
  expect(findModel(installed, 'hf.co/unsloth/Qwen3.5-9B-GGUF')).toBeUndefined()
  expect(findModel([model('localhost:5000/team/tiny')], 'localhost:5000/team/tiny:latest')?.name).toBe('localhost:5000/team/tiny')
})

test('notInstalled says so when nothing is installed and stays quiet when the list is unknown', () => {
  expect(notInstalled('a:1b', []).message).toBe('Docker Model Runner has no model named a:1b, and no other model is installed.')
  expect(notInstalled('a:1b', null).message).toBe('Docker Model Runner has no model named a:1b.')
})

test('ISC-129: once an Asterow model (asterow-<name>-<number>, a registry ID) or an older hyperal- model is installed, only those are listed', () => {
  const installed = [model(STAND_IN), model('hyperal-spark-1.0:131b', 64), model('gemma4:12b'), model('asterow-trace:35b-a3b-bf16', 114), model('asterow-fast-1.0', 4)]
  expect(visibleModels(installed, REGISTRY).map((m) => m.name)).toEqual(['hyperal-spark-1.0:131b', 'asterow-trace:35b-a3b-bf16', 'asterow-fast-1.0'])
})

test('ISC-129: until then every installed model is listed', () => {
  const installed = [model(STAND_IN), model('gemma4:12b'), model('not-hyperal-x:1b')]
  expect(visibleModels(installed)).toEqual(installed)
  expect(visibleModels([])).toEqual([])
})

test('modelLabel turns a hyperal- name into its display name and leaves any other name alone', () => {
  expect(modelLabel('hyperal-spark-1.0:131b')).toBe('Hyperal Spark 1.0')
  expect(modelLabel('hyperal-titan-1.0:135b')).toBe('Hyperal Titan 1.0')
  expect(modelLabel('hyperal-1.0-fast')).toBe('Hyperal 1.0 Fast')
  expect(modelLabel(STAND_IN)).toBe(STAND_IN)
  expect(modelLabel('not-hyperal-spark:1b')).toBe('not-hyperal-spark:1b')
  expect(modelLabel('ai/hyperal-titan-1.0:135b')).toBe('Hyperal Titan 1.0')
})

// ---------- ISC-220 and ISC-221: any asterow-<name>-<number> model is an Asterow model ----------

test('ISC-220: a model named asterow-<name>-<number>, whatever its path or tag, counts as an Asterow model, is told its name and is not a stand-in; asterow-<name> alone is not', () => {
  for (const name of ['asterow-fast-1.0', 'asterow-fast-1.0:latest', 'huggingface.co/mothorn/asterow-fast-1.0:Q8_0', 'ai/asterow-verse-1.0:131b', 'asterow-coda-1.0:135b', 'asterow-studywick-2', 'asterow-fast-mini-1.2.3']) {
    expect(isAsterowName(name)).toBe(true)
    expect(own(name)).toBe(true)
  }
  for (const name of ['asterow-fast', 'asterow-1.0-fast', 'asterow-field:31b-bf16', 'my-asterow-fast-1.0', 'Asterow-Fast-1.0', STAND_IN, 'gemma4:12b']) expect(isAsterowName(name)).toBe(false)
  expect(own('asterow-field:31b-bf16')).toBe(false)
  expect(own('asterow-field:31b-bf16', REGISTRY)).toBe(true)
  expect(modelLabel('asterow-fast-1.0')).toBe('Asterow Fast 1.0')
  expect(modelLabel('huggingface.co/mothorn/asterow-fast-1.0:Q8_0')).toBe('Asterow Fast 1.0')
  const env = { cwd: '/work', date: '2026-12-11', platform: 'darwin', gitBranch: null, gitChanged: null }
  expect(buildSystemPrompt({ model: 'asterow-fast-1.0', env, instructions: null })).toContain('You are Asterow Fast 1.0, an Asterow model')
  expect(buildSystemPrompt({ model: 'asterow-fast:latest', env, instructions: null })).toContain('You are a coding agent working inside Asterow Workbench')
  expect(chooseModel({ requested: 'asterow-fast-1.0', registry: REGISTRY, installed: [model('asterow-fast-1.0', 4)] })).toEqual({ name: 'asterow-fast-1.0', standIn: false, entry: null })
  expect(chooseModel({ requested: 'asterow-fast:latest', registry: REGISTRY, installed: [model('asterow-fast:latest', 4)] }).standIn).toBe(true)
})

test('ISC-221: with coda missing and no model named, the error names the installed Asterow models and the --model that runs one, and none is run', () => {
  const err = failure(() => chooseModel({ requested: null, registry: REGISTRY, installed: [model(STAND_IN), model('asterow-fast-1.0', 4)] }))
  expect(err.kind).toBe('model-not-found')
  expect(err.message).toContain('Asterow Coda')
  expect(err.hint).toContain('Installed Asterow models: asterow-fast-1.0')
  expect(err.hint).toContain('--model asterow-fast-1.0')
  const none = failure(() => chooseModel({ requested: null, registry: REGISTRY, installed: [model(STAND_IN)] }))
  expect(none.hint).not.toContain('Installed Asterow models')
})
