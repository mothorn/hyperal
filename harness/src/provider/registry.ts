// Asterow's model registry, models/asterow.json at the project root: the aliases verse and coda, the exact Docker Model
// Runner ID each runs, the ID of the model trained later, and the older names that still mean it. It is runtime data,
// read when Workbench starts, so a new model or ID is a change to that file and not to this code.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export interface RegistryModel {
  alias: string
  name: string
  runtimeId: string
  trainedId: string | null
  aliases: string[]
  legacyIds: string[]
  capabilities: string[]
}

export interface Registry {
  path: string
  models: RegistryModel[]
}

// Workbench's own model, Asterow Coda, used when nothing else is asked for.
export const DEFAULT_ALIAS = 'coda'

// The registry beside the harness in this repository, unless the config or ASTEROW_REGISTRY names another.
export function registryPath(configured: string | null | undefined, env: Record<string, string | undefined> = process.env): string {
  return configured || env.ASTEROW_REGISTRY || resolve(import.meta.dir, '..', '..', '..', 'models', 'asterow.json')
}

// null when there is no registry file: the harness then runs any model it is given and has no aliases.
export function loadRegistry(path: string): Registry | null {
  if (!existsSync(path)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error(`${path} isn't valid JSON. Fix it, or point ASTEROW_REGISTRY at another registry.`)
  }
  const models = (parsed as { models?: Record<string, Record<string, unknown>> }).models
  if (!models || typeof models !== 'object') throw new Error(`${path} has no "models" table.`)
  const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
  return {
    path,
    models: Object.entries(models).map(([alias, entry]) => {
      if (typeof entry.runtimeId !== 'string') throw new Error(`${path}: "${alias}" has no runtimeId.`)
      return {
        alias,
        name: typeof entry.name === 'string' ? entry.name : alias,
        runtimeId: entry.runtimeId,
        trainedId: typeof entry.trainedId === 'string' ? entry.trainedId : null,
        aliases: list(entry.aliases),
        legacyIds: list(entry.legacyIds),
        capabilities: list(entry.capabilities),
      }
    }),
  }
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

// The registry entry a name means: its alias or an older alias, or any ID it lists.
export function lookup(registry: Registry | null, name: string, canonical: (id: string) => string): RegistryModel | undefined {
  if (!registry) return undefined
  return registry.models.find(
    (model) =>
      same(model.alias, name) ||
      model.aliases.some((alias) => same(alias, name)) ||
      [model.runtimeId, model.trainedId, ...model.legacyIds].some((id) => id !== null && canonical(id) === canonical(name)),
  )
}

// The IDs an alias may run, in order: the model trained for it once it exists, the configured checkpoint, older names.
export function candidates(model: RegistryModel): string[] {
  return [model.trainedId, model.runtimeId, ...model.legacyIds].filter((id): id is string => id !== null)
}

export function registryFor(config: { registry?: string | null }, env: Record<string, string | undefined> = process.env): Registry | null {
  return loadRegistry(registryPath(config.registry, env))
}

export const defaultRegistryFile = (): string => join(resolve(import.meta.dir, '..', '..', '..'), 'models', 'asterow.json')
