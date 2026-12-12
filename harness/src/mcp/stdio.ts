// The smallest MCP client Workbench needs: start one server over stdio, list its tools, call one, close it.
// Messages are JSON-RPC 2.0, one per line, as the MCP stdio transport defines them.
import pkg from '../../package.json' with { type: 'json' }

export const PROTOCOL_VERSION = '2025-06-18'

export interface McpTool {
  name: string
  description: string
  inputSchema: { properties?: Record<string, unknown>; required?: string[] }
}

export interface McpContent {
  type: string
  text?: string
}

export interface McpResult {
  isError: boolean
  content: McpContent[]
}

export interface McpServerInfo {
  name: string
  version: string
}

export interface McpClient {
  readonly server: McpServerInfo
  listTools(): Promise<McpTool[]>
  callTool(name: string, args: Record<string, unknown>, opts: { signal: AbortSignal; timeoutMs: number }): Promise<McpResult>
  close(): Promise<void>
}

export class McpError extends Error {
  constructor(
    public kind: 'start' | 'timeout' | 'cancelled' | 'stopped' | 'protocol',
    message: string,
  ) {
    super(message)
    this.name = 'McpError'
  }
}

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
}

const STDERR_KEEP = 2000

export async function startMcp(opts: { command: string[]; env: Record<string, string>; cwd: string; startTimeoutMs?: number }): Promise<McpClient> {
  let child: Bun.Subprocess<'pipe', 'pipe', 'pipe'>
  try {
    child = Bun.spawn(opts.command, { cwd: opts.cwd, env: opts.env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  } catch (error) {
    throw new McpError('start', `The search server couldn't start: ${error instanceof Error ? error.message : String(error)}`)
  }
  // Whatever way Workbench ends, the server goes with it.
  const reap = () => child.kill('SIGKILL')
  process.on('exit', reap)
  let stderr = ''
  let exited: number | null = null
  let nextId = 1
  const pending = new Map<number, Pending>()
  const tail = () => stderr.trim().split('\n').slice(-3).join(' ').slice(0, 400)

  const fail = (error: Error) => {
    for (const waiting of pending.values()) waiting.reject(error)
    pending.clear()
  }

  void (async () => {
    const decoder = new TextDecoder()
    for await (const chunk of child.stderr) stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-STDERR_KEEP)
  })().catch(() => {})

  const write = (message: unknown): void => {
    if (exited !== null) return
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`)
      child.stdin.flush()
    } catch {
      // A closed pipe shows up as the exit below.
    }
  }

  const onMessage = (message: { id?: number | string; method?: string; result?: unknown; error?: { message?: string } }): void => {
    if (message.method !== undefined) {
      // A request from the server: answer ping, refuse the rest. Notifications (logging) need no answer.
      if (message.id !== undefined) write(message.method === 'ping' ? { jsonrpc: '2.0', id: message.id, result: {} } : { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Not supported by this client' } })
      return
    }
    if (typeof message.id !== 'number') return
    const waiting = pending.get(message.id)
    if (!waiting) return
    pending.delete(message.id)
    if (message.error) waiting.reject(new McpError('protocol', message.error.message ?? 'The search server returned an error.'))
    else waiting.resolve(message.result)
  }

  void (async () => {
    const decoder = new TextDecoder()
    let buffer = ''
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true })
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const line = buffer.slice(0, at).trim()
        buffer = buffer.slice(at + 1)
        if (!line) continue
        try {
          onMessage(JSON.parse(line))
        } catch {
          // A line that isn't JSON-RPC is noise from the server, not a reply.
        }
      }
    }
  })().catch(() => {})

  void child.exited.then((code) => {
    exited = code
    process.off('exit', reap)
    fail(new McpError('stopped', `The search server stopped (exit ${code})${tail() ? `: ${tail()}` : ''}.`))
  })

  const request = (method: string, params: unknown, signal?: AbortSignal, timeoutMs = 30_000): Promise<unknown> => {
    if (exited !== null) return Promise.reject(new McpError('stopped', `The search server isn't running (exit ${exited})${tail() ? `: ${tail()}` : ''}.`))
    if (signal?.aborted) return Promise.reject(new McpError('cancelled', 'Cancelled before it was sent.'))
    const id = nextId++
    return new Promise((resolve, reject) => {
      const cancel = (error: McpError) => {
        if (!pending.delete(id)) return
        write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: error.message } })
        reject(error)
      }
      const timer = setTimeout(() => cancel(new McpError('timeout', `No answer within ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs)
      const onAbort = () => cancel(new McpError('cancelled', 'Cancelled by the user.'))
      signal?.addEventListener('abort', onAbort, { once: true })
      const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      pending.set(id, {
        resolve: (value) => (done(), resolve(value)),
        reject: (error) => (done(), reject(error)),
      })
      write({ jsonrpc: '2.0', id, method, params })
    })
  }

  let closing: Promise<void> | null = null
  const close = (): Promise<void> => {
    closing ??= (async () => {
      try {
        child.stdin.end()
      } catch {}
      const quit = (ms: number) => Promise.race([child.exited.then(() => true), Bun.sleep(ms).then(() => false)])
      if (await quit(1500)) return
      child.kill('SIGTERM')
      if (await quit(1000)) return
      child.kill('SIGKILL')
      await child.exited
    })()
    return closing
  }

  let server: McpServerInfo
  try {
    const init = (await request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'asterow-workbench', version: pkg.version } }, undefined, opts.startTimeoutMs ?? 15_000)) as {
      serverInfo?: { name?: string; version?: string }
    }
    server = { name: init?.serverInfo?.name ?? 'unknown', version: init?.serverInfo?.version ?? 'unknown' }
    write({ jsonrpc: '2.0', method: 'notifications/initialized' })
  } catch (error) {
    await close()
    const why = error instanceof Error ? error.message : String(error)
    throw new McpError('start', `The search server didn't start: ${why}`)
  }

  return {
    server,
    async listTools() {
      const tools: McpTool[] = []
      let cursor: string | undefined
      for (let page = 0; page < 20; page++) {
        const result = (await request('tools/list', cursor ? { cursor } : {})) as { tools?: McpTool[]; nextCursor?: string }
        tools.push(...(result?.tools ?? []))
        cursor = result?.nextCursor
        if (!cursor) break
      }
      return tools
    },
    async callTool(name, args, { signal, timeoutMs }) {
      const result = (await request('tools/call', { name, arguments: args }, signal, timeoutMs)) as { isError?: boolean; content?: McpContent[] }
      return { isError: result?.isError === true, content: Array.isArray(result?.content) ? result.content : [] }
    },
    close,
  }
}
