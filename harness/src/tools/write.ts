import { dirname, relative } from 'node:path'
import { LIMITS } from '../limits.ts'
import { ToolError } from '../types.ts'
import type { ToolDef } from '../types.ts'
import { splitLines, unifiedDiff } from '../util/diff.ts'
import { cutLine } from './bound.ts'
import { locate, statOrNull } from './paths.ts'
import { megabytes, readForChange, sameStamp, stampOf, writeTracked } from './tracker.ts'

export const writeTool: ToolDef = {
  schema: {
    name: 'write',
    description: 'Create a file, or replace all of a file you have read. Parent folders are created. For a small change, use edit.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'File to write.' },
        content: { type: 'string', description: "The file's full new content." },
      },
      required: ['file_path', 'content'],
    },
  },
  readOnly: false,
  target: (args) => cutLine(String(args.file_path ?? ''), 120),
  async plan(args, ctx) {
    const at = locate(ctx.workspace, String(args.file_path ?? ''), { forWrite: true })
    const content = String(args.content ?? '')
    if (Buffer.byteLength(content) > LIMITS.editMaxBytes) {
      throw new ToolError(`That content is ${megabytes(Buffer.byteLength(content))}; write takes up to ${megabytes(LIMITS.editMaxBytes)}. Split it into smaller files.`)
    }
    const current = readForChange(ctx, at)
    if (!current) {
      let parent = dirname(at.abs)
      while (parent !== at.root && !statOrNull(parent)) parent = dirname(parent)
      if (!statOrNull(parent)?.isDirectory()) throw new ToolError(`${relative(at.root, parent)} is a file, so nothing can be created inside it. Pick another path.`)
    }
    const before = current ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(current.bytes) : null
    const lines = splitLines(content).length
    const count = `${lines} ${lines === 1 ? 'line' : 'lines'}`
    if (before === content) {
      return {
        permission: null,
        run: async () => ({ ok: true, content: `${at.rel} already holds exactly this content, so nothing changed.`, display: { target: at.rel, summary: 'unchanged' } }),
      }
    }
    const diff = unifiedDiff(at.rel, before, content)
    return {
      permission: { kind: 'edit', tool: 'write', target: at.rel, preview: diff.patch, risk: 'normal', grantKey: 'edit' },
      run: async () => {
        if (!sameStamp(stampOf(at.abs), current?.stamp ?? null)) {
          throw new ToolError(`${at.rel} changed while this write was waiting. Read it, then retry.`)
        }
        await writeTracked(ctx, at, before, content)
        return {
          ok: true,
          content: `${before === null ? 'Created' : 'Wrote'} ${at.rel} (${count}).`,
          display: { target: at.rel, summary: `+${diff.added} -${diff.removed}`, preview: diff.patch },
        }
      },
    }
  },
}
