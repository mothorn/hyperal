import { ProviderError } from '../types.ts'
import type { ModelInfo, ModelSummary } from '../types.ts'
import { candidates, DEFAULT_ALIAS, lookup, type Registry, type RegistryModel } from './registry.ts'

// Asterow's own models, and those named before the rename.
const OWN = ['asterow-', 'hyperal-']

// Docker Model Runner stores hf.co/Org/Repo as huggingface.co/org/repo, keeps Docker Hub models under ai/, reads a name
// with no tag as ":latest", and matches names without regard to case.
export function canonical(name: string): string {
  const plain = name
    .trim()
    .toLowerCase()
    .replace(/^hf\.co\//, 'huggingface.co/')
    .replace(/^(index\.)?docker\.io\//, '')
    .replace(/^(ai|library)\//, '')
  return plain.slice(plain.lastIndexOf('/') + 1).includes(':') ? plain : `${plain}:latest`
}

const base = (name: string) => name.slice(name.lastIndexOf('/') + 1)
export const own = (name: string) => OWN.some((prefix) => base(name).startsWith(prefix))

export function findModel<T extends { name: string }>(installed: T[], name: string): T | undefined {
  return installed.find((m) => canonical(m.name) === canonical(name))
}

// `installed` is null when the list could not be fetched.
export function notInstalled(name: string, installed: ModelSummary[] | null): ProviderError {
  const names = installed?.map((m) => m.name) ?? []
  const have = names.length ? `; installed: ${names.join(', ')}` : installed ? ', and no other model is installed' : ''
  return new ProviderError('model-not-found', `Docker Model Runner has no model named ${name}${have}.`, `Pass --model with an installed name, or run "docker model pull ${name}".`)
}

export interface Chosen {
  name: string
  // A model that isn't one of Asterow's: it runs, but is never told it is Asterow's.
  standIn: boolean
  // The registry entry it was chosen through, like trace.
  entry: RegistryModel | null
}

// The model a run uses. A name or alias that was asked for, else the registry's default (trace), else one of Asterow's
// own models already installed. Nothing is ever swapped in: a missing model is an error that says how to look into it.
export function chooseModel(input: { requested: string | null; registry: Registry | null; installed: ModelSummary[]; host?: string }): Chosen {
  const { requested, registry, installed } = input
  const where = input.host ? ` at ${input.host}` : ''
  const wanted = requested ?? (registry ? DEFAULT_ALIAS : null)
  if (wanted) {
    const entry = lookup(registry, wanted, canonical)
    if (entry) {
      for (const id of candidates(entry)) {
        const found = findModel(installed, id)
        if (found) return { name: found.name, standIn: false, entry }
      }
      throw new ProviderError(
        'model-not-found',
        `${entry.name} (${entry.runtimeId}) isn't installed on Docker Model Runner${where}${requested ? '' : ', and Workbench uses it unless another model is named'}.`,
        `Run "asterow doctor" to see what is installed, or pass --model with an installed name.`,
      )
    }
    const asked = findModel(installed, wanted)
    if (!asked) throw notInstalled(wanted, installed)
    return { name: asked.name, standIn: !own(asked.name), entry: null }
  }
  const ours = installed.filter((m) => own(m.name))
  const coder = ours.find((m) => /titan|trace/.test(base(m.name))) ?? ours[0]
  if (coder) return { name: coder.name, standIn: false, entry: null }
  throw new ProviderError('model-not-found', `No model was named and no Asterow model is installed${where}.`, 'Pass --model with an installed name, or run "asterow doctor".')
}

export function visibleModels(installed: ModelSummary[]): ModelSummary[] {
  const ours = installed.filter((m) => own(m.name))
  return ours.length ? ours : installed
}

const gb = (bytes: number) => (bytes / 1e9).toFixed(1)

export function checkModelFits(info: ModelInfo, totalMemBytes: number, share: number): void {
  const limit = totalMemBytes * share
  if (info.sizeBytes <= limit) return
  throw new ProviderError(
    'fatal',
    `${info.name} is ${gb(info.sizeBytes)} GB, over the ${gb(limit)} GB this machine allows a model (${Math.round(share * 100)}% of its memory).`,
    'Pick a smaller model with --model.',
  )
}

// A model packaged with a smaller window than the budget runs at its own.
export function fitWindow(info: ModelInfo, contextTokens: number, outputTokens: number): number {
  const window = info.contextLength === null ? contextTokens : Math.min(contextTokens, info.contextLength)
  if (window > outputTokens) return window
  throw new ProviderError(
    'fatal',
    `${info.name} reads only ${window} tokens at a time, no more than the ${outputTokens} kept for its reply.`,
    'Lower outputTokens in config.json, or pick another model with --model.',
  )
}

// A model whose own window is bigger than the budget loads at that window whenever Docker Model Runner has no settings for it,
// and any unload wipes them: at 262,144 tokens a 9B model ran this 16 GB Mac's GPU out of memory.
export function checkOwnWindow(info: ModelInfo, contextTokens: number): void {
  if (info.contextLength === null || info.contextLength <= contextTokens) return
  throw new ProviderError(
    'fatal',
    `${info.name} loads at its full ${info.contextLength}-token window whenever Docker Model Runner has no settings for it, which any unload wipes.`,
    `Bake the ${contextTokens}-token budget into it: docker model package --from ${info.name} --context-size ${contextTokens} ${info.name}`,
  )
}

export function requireTools(info: ModelInfo): void {
  if (info.capabilities.includes('tools')) return
  throw new ProviderError(
    'fatal',
    `${info.name} can't call tools, and Asterow Workbench works through tool calls.`,
    'Pick a model whose chat template supports tools, as most instruct models on Hugging Face do.',
  )
}

// The name a model goes by: its registry name (Asterow Trace), or for an own model the registry doesn't list, its brand
// and words (asterow-field-1.0 is Asterow Field 1.0, an older hyperal-spark-1.0 is Hyperal Spark 1.0).
export function modelLabel(name: string, entry: RegistryModel | null = null): string {
  if (entry) return entry.name
  if (!own(name)) return name
  const prefix = OWN.find((start) => base(name).startsWith(start))!
  const words = (base(name).slice(prefix.length).split(':')[0] ?? '').split('-').filter(Boolean)
  const brand = prefix === 'asterow-' ? 'Asterow' : 'Hyperal'
  return [brand, ...words.map((w) => w.charAt(0).toUpperCase() + w.slice(1))].join(' ')
}
