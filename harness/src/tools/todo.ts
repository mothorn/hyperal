import type { TodoItem, ToolDef } from '../types.ts'
import { cutLine } from './bound.ts'

const MAX_ITEMS = 50
const ITEM_CHARS = 200

export const todoTool: ToolDef = {
  schema: {
    name: 'todo',
    description: 'Keep a task list for multi-step work. Send the whole list each time, one item per line; start a line with [x] once it is done.',
    parameters: {
      type: 'object',
      properties: {
        items: { type: 'string', description: 'One item per line; [x] marks a done item.' },
      },
      required: ['items'],
    },
  },
  readOnly: false,
  target: (args) => {
    const count = parseTodos(String(args.items ?? '')).length
    return `${count} ${count === 1 ? 'item' : 'items'}`
  },
  async plan(args, ctx) {
    const sent = parseTodos(String(args.items ?? ''))
    return {
      permission: null,
      run: async () => {
        ctx.ledger.setTodos(sent.slice(0, MAX_ITEMS))
        const stored = ctx.ledger.todos()
        const open = stored.filter((item) => !item.done).length
        const dropped = sent.length > MAX_ITEMS ? [`[${sent.length - MAX_ITEMS} more items were dropped: the list holds ${MAX_ITEMS}. Keep it short.]`] : []
        const head = stored.length === 0 ? 'The todo list is empty.' : `${open} of ${stored.length} ${stored.length === 1 ? 'item' : 'items'} open.`
        return {
          ok: true,
          content: [head, ...stored.map((item) => `${item.done ? '[x]' : '[ ]'} ${item.text}`), ...dropped].join('\n'),
          display: { target: `${stored.length} ${stored.length === 1 ? 'item' : 'items'}`, summary: `${open} open` },
        }
      },
    }
  },
}

// One item per line. A leading bullet or number is dropped; "[x]" marks the item done, "[ ]" or nothing leaves it open.
export function parseTodos(text: string): TodoItem[] {
  const items: TodoItem[] = []
  for (const line of text.split('\n')) {
    const match = /^\s*(?:[-*•]\s+|\d+[.)]\s+)?(?:\[([ xX]?)\]\s*)?(.*)$/.exec(line)
    const body = (match?.[2] ?? '').trim()
    if (body !== '') items.push({ text: cutLine(body, ITEM_CHARS), done: (match?.[1] ?? '').toLowerCase() === 'x' })
  }
  return items
}
