#!/usr/bin/env bun
// Asterow's host check for the Mac Studio: one line per check (ok, no or pending), exit 1 unless every line is ok.
//   bun models/doctor.ts          the endpoint, Docker's llama.cpp, memory, disk, and verse and coda as models/asterow.json maps them
//   bun models/doctor.ts --live   also sends each model an algebra problem, an image and a tool call, and records the results
// Without --live it loads no model. Through an ssh tunnel (SERVING.md, "Reaching the Studio from another Mac") it checks the
// Studio's endpoint and models, and leaves memory, disk and Docker's llama.cpp to a run on the Studio itself.
import { lookup } from 'node:dns/promises'
import { existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs'
import { homedir, networkInterfaces, totalmem } from 'node:os'
import { join } from 'node:path'

const REPO = join(import.meta.dir, '..')
const DOCKER_LIB = '/Applications/Docker.app/Contents/Resources/model-runner/lib/libllama.1.0.0.dylib'
const GPU_SHARE = 0.74

type Status = 'ok' | 'no' | 'pending'
export type Line = { status: Status; name: string; text: string }
type Model = { name: string; runtimeId: string; aliases: string[]; legacyIds: string[]; capabilities: string[]; architecture: string; artifact?: { sizeGB?: { source: number; model: number; projector: number } } }
export type Registry = { endpoint: string; endpointSetting: string; contextSize: number; models: Record<string, Model> }
type Installed = { id: string; tags: string[]; config: Record<string, any> }
export type Options = {
  registry: Registry
  host: string
  local: boolean
  live: boolean
  libPath: string
  store: string
  totalMem: number
  wiredLimitMb: number
  freeDisk: number | null
  images: string
  timeoutMs: number
}

export function canonical(name: string): string {
  const plain = name.trim().toLowerCase().replace(/^hf\.co\//, 'huggingface.co/').replace(/^(index\.)?docker\.io\//, '').replace(/^(ai|library)\//, '')
  return plain.slice(plain.lastIndexOf('/') + 1).includes(':') ? plain : `${plain}:latest`
}

export function normalizeHost(value: string | undefined, fallback: string): string {
  const raw = (value || '').trim() || fallback
  return (/^https?:\/\//.test(raw) ? raw : `http://${raw}`).replace(/\/+$/, '')
}

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`

function listeners(port: number): string {
  try {
    return Bun.spawnSync(['lsof', '-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fc']).stdout.toString()
  } catch {
    return ''
  }
}

// False only when the endpoint is provably another machine: its host is none of this Mac's addresses, or ssh holds the
// local port (a tunnel). Anything unclear counts as this Mac. training/model_runner.py decides the same way.
export async function loadsHere(host: string, lsof: (port: number) => string = listeners): Promise<boolean> {
  let url: URL
  try {
    url = new URL(host)
  } catch {
    return true
  }
  const own = new Set(['0.0.0.0', '::', ...Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((i) => i.address))])
  let addresses: string[]
  try {
    addresses = (await lookup(url.hostname.replace(/^\[|\]$/g, ''), { all: true })).map((a) => a.address)
  } catch {
    return true
  }
  if (!addresses.some((a) => own.has(a) || a.startsWith('127.'))) return false
  const names = new Set(lsof(Number(url.port) || (url.protocol === 'https:' ? 443 : 80)).split('\n').filter((l) => l.startsWith('c')).map((l) => l.slice(1)))
  return !(names.size === 1 && names.has('ssh'))
}

const disk = (m: Model) => {
  const s = m.artifact?.sizeGB
  return s ? (s.source + 2 * (s.model + s.projector)) * 1e9 : 0
}

function parseSize(value: unknown): number | null {
  const m = /^\s*([\d.]+)\s*([KMGT]?)(i?)B\s*$/.exec(String(value ?? ''))
  if (!m) return null
  return Number(m[1]) * (m[3] ? 1024 : 1000) ** ' KMGT'.indexOf(m[2] || ' ')
}

async function get(host: string, path: string, timeoutMs: number, body?: unknown): Promise<any> {
  const res = await fetch(host + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`Model Runner said ${res.status} to ${path}: ${text.trim().slice(0, 200)}`)
  return text.trim() ? JSON.parse(text) : null
}

function layers(o: Options, id: string): { mediaType: string; digest: string; size: number }[] | null {
  const file = join(o.store, 'manifests/sha256', id.replace(/^sha256:/, ''))
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).layers : null
}

function template(o: Options, record: Installed, found: ReturnType<typeof layers>): string {
  const packaged = found?.find((l) => l.mediaType.includes('chat.template'))
  if (packaged) {
    const blob = join(o.store, 'blobs/sha256', packaged.digest.replace(/^sha256:/, ''))
    if (existsSync(blob)) return readFileSync(blob, 'utf8')
  }
  return String(record.config.gguf?.['tokenizer.chat_template'] ?? '')
}

function checkModel(o: Options, alias: string, m: Model, installed: Installed[]): { lines: Line[]; record: Installed | null } {
  const want = canonical(m.runtimeId)
  const record = installed.find((r) => r.tags.some((t) => canonical(t) === want)) ?? null
  if (!record) {
    const legacy = installed.flatMap((r) => r.tags).filter((t) => m.legacyIds.some((l) => canonical(l) === canonical(t)))
    const also = legacy.length ? ` ${legacy.join(', ')} is installed and still works by that name.` : ''
    return { lines: [{ status: 'pending', name: alias, text: `${m.name} (${m.runtimeId}) isn't installed yet. Build it with models/SERVING.md.${also}` }], record }
  }
  const c = record.config
  const gguf = c.gguf ?? {}
  const arch = String(c.architecture ?? gguf['general.architecture'] ?? '')
  const bf16 = /bf16/i.test(String(c.quantization ?? '')) || Number(gguf['general.file_type']) === 32
  const context = Number(c.context_size)
  const size = parseSize(c.size)
  const problems = [
    c.format !== 'gguf' && `it's ${c.format ?? 'an unknown format'}, not GGUF, so llama.cpp can't serve it`,
    arch !== m.architecture && `its architecture is ${arch || 'unknown'}, not ${m.architecture}`,
    !bf16 && `it's ${c.quantization ?? 'an unknown precision'}, not BF16`,
    !(context > 0) && `no context size is baked in, so it would load at its full trained window`,
    context > 0 && context !== o.registry.contextSize && `its baked context is ${context} tokens, not ${o.registry.contextSize}`,
  ].filter((p): p is string => typeof p === 'string')
  const fix = `Repackage it: docker model package --from ${m.runtimeId} --context-size ${o.registry.contextSize} ${m.runtimeId}`
  const lines: Line[] = [
    problems.length
      ? { status: 'no', name: alias, text: `${m.runtimeId}: ${problems.join('; ')}. ${problems.every((p) => p.includes('context')) ? fix : 'Rebuild it with models/SERVING.md.'}` }
      : { status: 'ok', name: alias, text: `${m.runtimeId}, ${arch}, BF16, ${size === null ? 'size unknown' : gb(size)}, ${context}-token context` },
  ]
  const found = layers(o, record.id)
  if (m.capabilities.includes('tools')) {
    const can = /\btools\b/.test(template(o, record, found))
    if (!can && found === null) lines.push({ status: 'pending', name: `${alias} tools`, text: "its GGUF's chat template doesn't mention tools, and this machine can't see whether one is packaged with it. Run the doctor on the Studio itself." })
    else lines.push({ status: can ? 'ok' : 'no', name: `${alias} tools`, text: can ? 'its chat template takes tools' : "its chat template doesn't mention tools, so tool calls won't reach it. Package it with the source's chat_template.jinja (--chat-template)." })
  }
  if (m.capabilities.includes('vision')) {
    if (found === null) lines.push({ status: 'pending', name: `${alias} vision`, text: "this machine can't see the model's files. Run the doctor on the Studio itself." })
    else if (found.some((l) => l.mediaType.includes('mmproj'))) lines.push({ status: 'ok', name: `${alias} vision`, text: `a vision projector is attached${o.live ? '' : '; --live sends it a real image'}` })
    else lines.push({ status: 'no', name: `${alias} vision`, text: 'image input is blocked: no vision projector (mmproj) is packaged with it. Package it with --mmproj (models/SERVING.md).' })
  }
  return { lines, record }
}

export function isFive(content: unknown): boolean {
  const numbers = String(content ?? '').match(/[-−]?\d+(?:\.\d+)?/g) ?? []
  return numbers.length === 1 && Number(numbers[0]!.replace('−', '-')) === 5
}

type Probe = { check: string; ok: boolean; ms: number; tokensPerSecond: number | null; answer: string }

async function ask(o: Options, model: string, messages: unknown[], extra: Record<string, unknown> = {}): Promise<{ message: any; ms: number; tps: number | null }> {
  const start = performance.now()
  const r = await get(o.host, '/engines/v1/chat/completions', o.timeoutMs, { model, messages, stream: false, temperature: 0, max_tokens: 256, chat_template_kwargs: { enable_thinking: false }, ...extra })
  const ms = Math.round(performance.now() - start)
  const tokens = Number(r?.usage?.completion_tokens)
  return { message: r?.choices?.[0]?.message ?? {}, ms, tps: tokens > 0 ? Math.round((tokens / ms) * 10000) / 10 : null }
}

async function probe(o: Options, m: Model): Promise<Probe[]> {
  const out: Probe[] = []
  const run = async (check: string, messages: unknown[], judge: (msg: any) => boolean, extra?: Record<string, unknown>) => {
    try {
      const { message, ms, tps } = await ask(o, m.runtimeId, messages, extra)
      out.push({ check, ok: judge(message), ms, tokensPerSecond: tps, answer: JSON.stringify(message.tool_calls ?? message.content ?? '').slice(0, 300) })
    } catch (error) {
      out.push({ check, ok: false, ms: 0, tokensPerSecond: null, answer: error instanceof Error ? error.message : String(error) })
    }
  }
  await run('algebra', [{ role: 'user', content: 'Solve for x: 3x + 7 = 22. Reply with only the number.' }], (msg) => isFive(msg.content))
  if (m.capabilities.includes('vision')) {
    const image = readFileSync(join(o.images, 'ada-lovelace.jpg')).toString('base64')
    await run('image', [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image}` } }, { type: 'text', text: 'What is the main headline on this page?' }] }], (msg) => /ada lovelace/i.test(String(msg.content ?? '')))
  }
  if (m.capabilities.includes('tools')) {
    const tools = [{ type: 'function', function: { name: 'get_weather', description: 'Current weather for a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }]
    await run('tool call', [{ role: 'user', content: "What's the weather in Paris right now?" }], (msg) => {
      const call = msg.tool_calls?.[0]?.function
      if (call?.name !== 'get_weather') return false
      try {
        return /paris/i.test(String(JSON.parse(call.arguments).city))
      } catch {
        return false
      }
    }, { tools })
  }
  return out
}

export async function diagnose(o: Options): Promise<{ lines: Line[]; code: number; results: Record<string, unknown> | null }> {
  const lines: Line[] = []
  let installed: Installed[] | null = null
  let version = ''
  try {
    const list = await get(o.host, '/models', o.timeoutMs)
    installed = (Array.isArray(list) ? list : []).map((r: any) => ({ id: String(r.id ?? ''), tags: Array.isArray(r.tags) ? r.tags.map(String) : [], config: r.config ?? {} }))
    version = (await get(o.host, '/version', o.timeoutMs).catch(() => null))?.version ?? ''
    lines.push({ status: 'ok', name: 'Endpoint', text: `Docker Model Runner answers at ${o.host}${version ? `, version ${version}` : ''}` })
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    const fix = o.local ? 'Open Docker Desktop and run: docker desktop enable model-runner --tcp=12434' : `Check that the Studio is awake, that its ssh tunnel is up, and that ${o.registry.endpointSetting} points at it.`
    lines.push({ status: 'no', name: 'Endpoint', text: `can't reach Docker Model Runner at ${o.host} (${why}). ${fix}` })
  }

  if (!o.local) lines.push({ status: 'pending', name: 'llama.cpp', text: `the endpoint is another machine; run the doctor on the Studio to check its Docker build` })
  else if (!existsSync(o.libPath)) lines.push({ status: 'no', name: 'llama.cpp', text: `Docker's llama.cpp isn't at ${o.libPath}. Install Docker Desktop.` })
  else {
    const lib = readFileSync(o.libPath)
    const archs = [...new Set(Object.values(o.registry.models).map((m) => m.architecture))]
    const missing = archs.filter((a) => !lib.includes(`\0${a}\0`))
    lines.push(missing.length
      ? { status: 'no', name: 'llama.cpp', text: `Docker's llama.cpp doesn't know ${missing.join(' or ')}. Update Docker Desktop.` }
      : { status: 'ok', name: 'llama.cpp', text: `Docker's llama.cpp knows ${archs.join(' and ')}` })
  }

  const records: [string, Model, Installed | null][] = []
  for (const [alias, m] of Object.entries(o.registry.models)) {
    if (!installed) {
      lines.push({ status: 'no', name: alias, text: `${m.runtimeId} can't be checked until Model Runner answers` })
      continue
    }
    const checked = checkModel(o, alias, m, installed)
    lines.push(...checked.lines)
    records.push([alias, m, checked.record])
  }

  if (o.local) {
    const gpu = o.wiredLimitMb > 0 ? o.wiredLimitMb * 1024 * 1024 : o.totalMem * GPU_SHARE
    const sizes = records.flatMap(([, , r]) => (r ? [parseSize(r.config.size) ?? 0] : []))
    const need = sizes.reduce((a, b) => a + b, 0)
    const limit = `${gb(gpu)} for the GPU${o.wiredLimitMb > 0 ? ` (iogpu.wired_limit_mb=${o.wiredLimitMb})` : ` (macOS default, estimated at ${Math.round(GPU_SHARE * 100)}% as measured on the Mac mini)`}`
    if (!sizes.length) lines.push({ status: 'pending', name: 'Memory', text: `${gb(o.totalMem)}, about ${limit}; nothing to load yet` })
    else lines.push({ status: need < gpu ? 'ok' : 'no', name: 'Memory', text: `${gb(o.totalMem)}, about ${limit}; installed models take ${gb(need)} before caches${need < gpu ? '' : '. Raise the limit: sudo sysctl iogpu.wired_limit_mb=<MB>'}` })
    if (o.freeDisk !== null) {
      // a model still to build takes its source, its GGUF build and Model Runner's copy at once, until SERVING.md step 7
      const pending = Object.entries(o.registry.models).filter(([alias]) => !records.some(([a, , r]) => a === alias && r)).map(([, m]) => m)
      const need = pending.reduce((sum, m) => sum + disk(m), 0)
      const free = `${gb(o.freeDisk)} free where Docker keeps models`
      if (!pending.length) lines.push({ status: 'ok', name: 'Disk', text: `${free}; every model is installed` })
      else lines.push({ status: need <= o.freeDisk ? 'ok' : 'no', name: 'Disk', text: `${free}; building ${pending.map((m) => m.name).join(' and ')} takes about ${gb(need)} (source, GGUF build and Model Runner's copy of each, until SERVING.md step 7)${need <= o.freeDisk ? '' : '. Free up space first.'}` })
    }
  }

  let results: Record<string, unknown> | null = null
  if (o.live && installed) {
    const models: Record<string, unknown> = {}
    for (const [alias, m, r] of records) {
      if (!r) continue
      const probes = await probe(o, m)
      for (const p of probes) lines.push({ status: p.ok ? 'ok' : 'no', name: `${alias} ${p.check}`, text: `${p.ok ? 'passed' : 'failed'} in ${(p.ms / 1000).toFixed(1)} s${p.tokensPerSecond ? `, ${p.tokensPerSecond} tokens/s` : ''}: ${p.answer.slice(0, 120)}` })
      models[alias] = { runtimeId: m.runtimeId, digest: r.id, size: r.config.size, quantization: r.config.quantization ?? null, architecture: r.config.architecture ?? null, contextSize: r.config.context_size ?? null, probes }
    }
    results = { ranAt: new Date().toISOString(), host: o.host, modelRunner: version || null, totalMemBytes: o.totalMem, wiredLimitMb: o.wiredLimitMb, models }
  }
  return { lines, code: lines.every((l) => l.status === 'ok') ? 0 : 1, results }
}

function sysctlMb(): number {
  try {
    const run = Bun.spawnSync(['sysctl', '-n', 'iogpu.wired_limit_mb'])
    return Number(run.stdout.toString().trim()) || 0
  } catch {
    return 0
  }
}

if (import.meta.main) {
  const registry: Registry = JSON.parse(readFileSync(join(import.meta.dir, 'asterow.json'), 'utf8'))
  const store = join(homedir(), '.docker/models')
  let freeDisk: number | null = null
  try {
    const fs = statfsSync(existsSync(store) ? store : homedir())
    freeDisk = fs.bavail * fs.bsize
  } catch {}
  const live = process.argv.includes('--live')
  const host = normalizeHost(process.env[registry.endpointSetting], registry.endpoint)
  const { lines, code, results } = await diagnose({
    registry,
    host,
    local: await loadsHere(host),
    live,
    libPath: DOCKER_LIB,
    store,
    totalMem: totalmem(),
    wiredLimitMb: sysctlMb(),
    freeDisk,
    images: join(REPO, 'training/test-images'),
    timeoutMs: live ? 900_000 : 10_000,
  })
  for (const l of lines) process.stdout.write(`${l.status.padEnd(7)} ${l.name.padEnd(13)} ${l.text}\n`)
  if (results) {
    const dir = join(REPO, 'studio/results')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `live-${String(results.ranAt).slice(0, 19).replace(/:/g, '')}Z.json`)
    writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`)
    process.stdout.write(`Saved ${file}\n`)
  }
  process.exit(code)
}
