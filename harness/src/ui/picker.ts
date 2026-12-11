// A list to pick from at the prompt: slash commands, sessions, models, modes. Typing narrows it, Up and Down move,
// Enter or Tab picks, Esc closes. It is drawn as rows in the live area under the draft.
import { clip, width } from './sanitize.ts'
import type { Theme } from './theme.ts'

export interface Choice<T> {
  value: T
  label: string
  detail?: string
  // Text the filter also searches, such as a session's id.
  keywords?: string
  mark?: string
}

export interface Picker<T> {
  readonly title: string
  query: string
  selected: number
  choices(): Choice<T>[]
  move(by: number): void
  current(): Choice<T> | undefined
  rows(theme: Theme, columns: number, height: number): string[]
}

// Labels that start with the query come first, then those that contain it; within each, the given order holds.
export function narrow<T>(items: Choice<T>[], query: string): Choice<T>[] {
  const q = query.trim().toLowerCase()
  if (!q) return items
  const starts: Choice<T>[] = []
  const contains: Choice<T>[] = []
  for (const item of items) {
    const label = item.label.toLowerCase()
    const all = `${label} ${(item.detail ?? '').toLowerCase()} ${(item.keywords ?? '').toLowerCase()}`
    if (label.startsWith(q)) starts.push(item)
    else if (all.includes(q)) contains.push(item)
  }
  return [...starts, ...contains]
}

export function createPicker<T>(title: string, items: Choice<T>[], opts: { query?: string; filter?: boolean; empty?: string } = {}): Picker<T> {
  const picker: Picker<T> = {
    title,
    query: opts.query ?? '',
    selected: 0,
    choices: () => (opts.filter === false ? items : narrow(items, picker.query)),
    move(by) {
      const count = picker.choices().length
      if (count === 0) return
      picker.selected = (picker.selected + by + count) % count
    },
    current: () => picker.choices()[Math.min(picker.selected, picker.choices().length - 1)],
    rows(theme, columns, height) {
      const g = theme.glyph
      const list = picker.choices()
      if (picker.selected >= list.length) picker.selected = Math.max(0, list.length - 1)
      const room = Math.max(10, columns - 1)
      const show = Math.max(1, Math.min(list.length, height - 2))
      const first = Math.min(Math.max(0, picker.selected - Math.floor(show / 2)), Math.max(0, list.length - show))
      const out = [theme.faint(clip(`${title}${list.length > show ? `  ${picker.selected + 1} of ${list.length}` : ''}`, room, g.more))]
      if (!list.length) out.push(`  ${theme.faint(opts.empty ?? 'Nothing matches.')}`)
      const labelRoom = Math.min(Math.max(...list.map((item) => width(item.label)), 8), Math.floor(room * 0.55))
      for (let i = first; i < first + show && i < list.length; i++) {
        const item = list[i]!
        const on = i === picker.selected
        const lead = on ? theme.accent(g.pointer) : ' '
        const label = clip(item.label, labelRoom, g.more)
        const mark = item.mark ? ` ${item.mark}` : ''
        const detailRoom = room - 2 - labelRoom - 2 - width(mark)
        const detail = item.detail && detailRoom >= 6 ? `  ${theme.faint(clip(item.detail, detailRoom, g.more))}` : ''
        const name = on ? theme.bold(label) : label
        out.push(`${lead} ${name}${' '.repeat(Math.max(0, labelRoom - width(label)))}${detail}${mark}`)
      }
      return out
    },
  }
  return picker
}
