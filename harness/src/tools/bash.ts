import { join } from 'node:path'
import { classifyCommand } from '../exec/classify.ts'
import { runCommand } from '../exec/run.ts'
import type { CommandResult } from '../exec/run.ts'
import { sandboxStatus } from '../exec/sandbox.ts'
import { LIMITS, scale } from '../limits.ts'
import { ToolError } from '../types.ts'
import type { ToolContext, ToolDef, ToolOutcome } from '../types.ts'
import { cutLine } from './bound.ts'

const PREVIEW_LINES = 5

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

export const bashTool: ToolDef = {
  schema: {
    name: 'bash',
    description:
      "Runs a shell command in the workspace root. Each call starts fresh, so cd and exports don't carry over. It stops at a time limit, and there is no network unless the user turned it on.",
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The command line to run.' },
        timeout: { type: 'integer', description: 'Seconds to wait before stopping it.' },
      },
      required: ['command'],
    },
  },
  readOnly: false,
  target: (args) => cutLine(oneLine(String(args.command ?? '')), 120),
  async plan(args, ctx) {
    const command = typeof args.command === 'string' ? args.command : ''
    if (command.trim() === '') throw new ToolError('The command is empty. Call bash again with the command to run.')
    if (ctx.config.sandbox) {
      const status = await sandboxStatus()
      if (!status.available) {
        throw new ToolError(
          `The command was not run: the sandbox isn't available (${status.reason}). Tell the user that starting asterow with --no-sandbox runs commands without it.`,
        )
      }
    }
    const { risk, grantKey, readOnly } = classifyCommand(command, ctx.workspace)
    return {
      permission: { kind: 'bash', tool: 'bash', target: command, preview: command, risk, grantKey },
      run: () => execute(command, readOnly, args.timeout, ctx),
    }
  },
}

async function execute(command: string, readOnly: boolean, timeoutArg: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const asked = typeof timeoutArg === 'number' && Number.isFinite(timeoutArg) && timeoutArg > 0 ? timeoutArg * 1000 : ctx.config.bashTimeoutMs
  const timeoutMs = Math.min(asked, ctx.config.bashMaxTimeoutMs)
  const spillDir = join(ctx.sessionDir, 'output')
  const result = await runCommand({
    command,
    cwd: ctx.workspace,
    timeoutMs,
    memoryMb: ctx.config.bashMemoryMb,
    signal: ctx.signal,
    sandbox: ctx.config.sandbox ? { workspace: ctx.workspace, network: ctx.config.network, readable: [spillDir] } : null,
    spillDir,
    maxChars: scale(LIMITS.bashChars, ctx.config.contextTokens),
  })
  ctx.ledger.noteCommand({
    command,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    lastLine: result.lastLine,
    step: ctx.step,
    readOnly,
  })

  const body = result.output.trim() === '' ? '(no output)' : result.output.trimEnd()
  const preview = result.output
    .trimEnd()
    .split('\n')
    .slice(-PREVIEW_LINES)
    .map((line) => cutLine(line, 160))
    .join('\n')
  return {
    ok: result.exitCode === 0,
    content: `${verdict(result, timeoutMs, ctx.config.bashMaxTimeoutMs, ctx.config.bashMemoryMb)}\n${body}`,
    display: { target: cutLine(oneLine(command), 120), summary: summary(result, timeoutMs), preview },
  }
}

function verdict(result: CommandResult, timeoutMs: number, maxMs: number, memoryMb: number): string {
  if (result.timedOut) {
    return `exit none: stopped at the ${timeoutMs / 1000} s time limit. Call bash again with a larger timeout (up to ${maxMs / 1000} s) if it needs longer.`
  }
  if (result.overMemory) return `exit none: stopped because it used more than ${memoryMb} MB of memory. Try a smaller input or a lighter command.`
  if (result.aborted) return 'exit none: cancelled before it finished.'
  return `exit ${result.exitCode}`
}

function summary(result: CommandResult, timeoutMs: number): string {
  if (result.timedOut) return `stopped at ${timeoutMs / 1000} s`
  if (result.overMemory) return 'stopped: over the memory limit'
  if (result.aborted) return 'cancelled'
  return `exit ${result.exitCode}, ${(result.durationMs / 1000).toFixed(1)} s`
}
