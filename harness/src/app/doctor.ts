// `asterow doctor`: one line for each thing Asterow Workbench needs. It reads the model list and the model's details, and loads nothing.
import { totalmem } from 'node:os'
import { sandboxStatus } from '../exec/sandbox.ts'
import { isLocalHost } from '../config.ts'
import { candidates, registryFor } from '../provider/registry.ts'
import { canonical, checkModelFits, checkOwnWindow, chooseModel, findModel, fitWindow, requireTools } from '../provider/models.ts'
import { ProviderError } from '../types.ts'
import type { Config } from '../types.ts'
import { checkBrave, WEB_TOOLS } from '../web/brave.ts'
import { startMcp } from '../mcp/stdio.ts'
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

  // Web search: each thing Brave's server needs, and whether it starts and offers its tools. No search is ever sent, so
  // this costs nothing. Its lines count as problems only when this run turns web search on.
  const brave = await checkBrave(env)
  const webLine = (ok: boolean, name: string, text: string) => (config.webSearch ? line(ok, name, text) : out(`${ok ? 'ok' : '--'}  ${name.padEnd(9)} ${text}\n`))
  if (!config.webSearch) out(`--  ${'Web'.padEnd(9)} off for this run: start with --web-search to let the model search with Brave\n`)
  for (const check of brave.lines) webLine(check.ok, check.name, check.text)
  if (brave.launch) {
    try {
      const client = await startMcp(brave.launch)
      try {
        const offered = (await client.listTools()).map((tool) => tool.name)
        const usable = WEB_TOOLS.filter((name) => offered.includes(name))
        webLine(usable.length > 0, 'Search', usable.length ? `${client.server.name} ${client.server.version} started and offers ${usable.join(' and ')} (no search was sent)` : `the server started but offers neither ${WEB_TOOLS.join(' nor ')}`)
      } finally {
        await client.close()
      }
    } catch (error) {
      webLine(false, 'Search', error instanceof Error ? error.message : String(error))
    }
  }
  return problems === 0 ? 0 : 1
}
