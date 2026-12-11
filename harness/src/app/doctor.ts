// `asterow doctor`: one line for each thing Asterow Workbench needs. It reads the model list and the model's details, and loads nothing.
import { totalmem } from 'node:os'
import { sandboxStatus } from '../exec/sandbox.ts'
import { isLocalHost } from '../config.ts'
import { candidates, registryFor } from '../provider/registry.ts'
import { canonical, checkModelFits, checkOwnWindow, chooseModel, findModel, fitWindow, requireTools } from '../provider/models.ts'
import { ProviderError } from '../types.ts'
import type { Config } from '../types.ts'
import { makeProvider } from './wire.ts'

const out = (text: string) => process.stdout.write(text)

async function command(args: string[]): Promise<string | null> {
  try {
    const run = Bun.spawn(args, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
    const text = await new Response(run.stdout).text()
    return (await run.exited) === 0 ? (text.split('\n')[0] ?? '').trim() : null
  } catch {
    return null
  }
}

export async function doctor(config: Config, env: Record<string, string | undefined> = process.env): Promise<number> {
  let problems = 0
  const line = (ok: boolean, name: string, text: string) => {
    if (!ok) problems++
    out(`${ok ? 'ok' : 'no'}  ${name.padEnd(9)} ${text}\n`)
  }

  line(true, 'Bun', Bun.version)
  const git = await command(['git', '--version'])
  line(git !== null, 'Git', git ?? "not found. Install Git, because the agent reads the repository's state through it.")
  const rg = Bun.which('rg')
  line(true, 'ripgrep', rg ?? 'not found, so grep scans files itself and is slower')

  const provider = makeProvider(config, env)
  const registry = registryFor(config, env)
  let installed
  try {
    installed = await provider.listModels()
    const version = provider.id === 'docker' ? await fetch(`${config.modelHost}/version`).then((r) => r.json() as Promise<{ version?: string }>).catch(() => null) : null
    line(true, 'Docker', provider.id === 'fixture' ? 'a scripted model stands in for Model Runner' : `Model Runner reachable at ${config.modelHost}${version?.version ? `, version ${version.version}` : ''}`)
  } catch (error) {
    line(false, 'Docker', `${error instanceof Error ? error.message : String(error)} ${error instanceof ProviderError ? error.hint : ''}`.trim())
  }

  if (installed) {
    try {
      const chosen = chooseModel({ requested: config.model, registry, installed, host: config.modelHost })
      const info = await provider.describeModel(chosen.name)
      requireTools(info)
      if (provider.id !== 'fixture' && isLocalHost(config.modelHost)) checkModelFits(info, totalmem(), config.memoryShare)
      const window = fitWindow(info, config.contextTokens, config.outputTokens)
      if (provider.id !== 'fixture') checkOwnWindow(info, config.contextTokens)
      line(true, 'Model', `${chosen.name}${chosen.entry ? ` (${chosen.entry.name})` : chosen.standIn ? ' (not one of Asterow\'s, picked by name)' : ''}, can call tools${provider.id === 'fixture' || !isLocalHost(config.modelHost) ? '' : ', fits in memory'}, ${window}-token window`)
    } catch (error) {
      line(false, 'Model', `${error instanceof Error ? error.message : String(error)} ${error instanceof ProviderError ? error.hint : ''}`.trim())
    }
  } else line(false, 'Model', "can't be checked until Docker Model Runner answers")

  // One line for each alias in the registry: what it maps to, and whether that is on the endpoint. A missing one is
  // pending, not a fault of this machine, unless it is the model this run would use (the Model line says so).
  for (const entry of registry?.models ?? []) {
    const label = entry.name.replace(/^Asterow /, '')
    if (!installed) {
      out(`--  ${label.padEnd(9)} ${entry.runtimeId}: can't be checked until Docker Model Runner answers\n`)
      continue
    }
    const found = candidates(entry).map((id) => findModel(installed, id)).find(Boolean)
    if (!found) {
      out(`--  ${label.padEnd(9)} pending: ${entry.runtimeId} isn't installed at ${config.modelHost}\n`)
      continue
    }
    try {
      const info = await provider.describeModel(found.name)
      const tools = info.capabilities.includes('tools')
      const vision = info.capabilities.includes('vision')
      const wantsVision = entry.capabilities.includes('vision')
      const ok = tools && (!wantsVision || vision)
      out(`${ok ? 'ok' : 'no'}  ${label.padEnd(9)} ${found.name}${canonical(found.name) === canonical(entry.runtimeId) ? '' : ` for ${entry.runtimeId}`}, ${tools ? 'can call tools' : "can't call tools"}${wantsVision ? (vision ? ', reads images' : ', no vision projector') : ''}\n`)
      if (!ok) problems++
    } catch (error) {
      out(`no  ${label.padEnd(9)} ${error instanceof Error ? error.message : String(error)}\n`)
      problems++
    }
  }

  if (!config.sandbox) line(true, 'Sandbox', 'turned off for this run')
  else {
    const status = await sandboxStatus()
    line(status.available, 'Sandbox', status.available ? 'on' : `${status.reason} Commands won't run until you start with --no-sandbox.`)
  }
  return problems === 0 ? 0 : 1
}
