// The subcommands that don't start a session: sessions, models and diff.
import { dirname } from 'node:path'
import { visibleModels } from '../provider/models.ts'
import { registryFor } from '../provider/registry.ts'
import { createCheckpointStore } from '../session/checkpoint.ts'
import { listSessions } from '../session/store.ts'
import { createRenderer } from '../ui/render.ts'
import { sanitize } from '../ui/sanitize.ts'
import { themeFor } from '../ui/theme.ts'
import { ProviderError } from '../types.ts'
import type { Config, FileDiff, SessionMeta } from '../types.ts'
import { makeProvider } from './wire.ts'

const out = (text: string) => process.stdout.write(text)

const stamp = (iso: string): string => {
  const at = new Date(iso)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`
}

export function sessionsCommand(config: Config, cwd: string): number {
  const found = listSessions(config.home, cwd)
  if (found.length === 0) {
    out(`No sessions in ${cwd} yet.\n`)
    return 0
  }
  for (const meta of found) out(`${meta.id}  ${stamp(meta.createdAt)}  ${sanitize(meta.firstPrompt) || '(no prompt)'}${meta.interrupted ? '  (unfinished)' : ''}\n`)
  return 0
}

export function patchOf(diffs: FileDiff[]): string {
  return diffs.map((file) => file.patch.trimEnd()).join('\n')
}

export function showDiff(diffs: FileDiff[], write: (text: string) => void = out): void {
  write(createRenderer({ write, theme: themeFor(process.env, Boolean(process.stdout.isTTY)), width: () => process.stdout.columns || 80, live: false }).diff(patchOf(diffs)))
}

// The newest session someone typed into: one opened and left empty doesn't hide the work before it.
export function newestSession(config: Config, cwd: string): SessionMeta | undefined {
  const found = listSessions(config.home, cwd)
  return found.find((meta) => meta.firstPrompt) ?? found[0]
}

export async function diffCommand(config: Config, cwd: string): Promise<number> {
  const newest = newestSession(config, cwd)
  if (!newest) {
    out(`No sessions in ${cwd} yet, so there's nothing to show.\n`)
    return 0
  }
  const diffs = await createCheckpointStore(dirname(newest.path), cwd).diff('session')
  if (diffs.length === 0) out(`The newest session (${newest.id}) hasn't changed any files.\n`)
  else showDiff(diffs)
  return 0
}

export async function modelsCommand(config: Config): Promise<number> {
  try {
    for (const model of visibleModels(await makeProvider(config).listModels(), registryFor(config))) out(`${[model.name, `${(model.sizeBytes / 1e9).toFixed(1)} GB`, model.parameterSize].filter(Boolean).join("  ")}\n`)
    return 0
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)} ${error instanceof ProviderError ? error.hint : ""}\n`.replace(" \n", "\n"))
    return 1
  }
}
