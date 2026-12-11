// The terminal as Asterow Workbench uses it: finished output is printed once and scrolls away like any program's, and a small
// live area at the bottom (what is running, the reply being written, an approval card, the draft and the footer) is
// redrawn in place. Only the live area is ever erased, so scrollback is never cleared or printed twice.
//
// A resize is handled here, from the rows as they were drawn: terminals re-wrap a row that no longer fits (xterm.js,
// iTerm2, Terminal.app, kitty, WezTerm and Ghostty all do), so the live area's old height at the new width is known, the
// cursor goes back to its top, and the area is drawn again for the new size. Rows are kept a column short of the width,
// and the real cursor sits hidden at the start of the last row, so neither a full row nor the cursor's own column can
// make that arithmetic wrong.
import { clip, width } from './sanitize.ts'

export interface Size {
  columns: number
  rows: number
}

export interface Screen {
  readonly live: boolean
  size(): Size
  // Finished text, printed above the live area. It is completed to whole lines.
  commit(text: string): void
  // What the live area shows, built for the size it will be drawn at. null empties it.
  setLive(render: ((size: Size) => string[]) | null): void
  // Draw the live area again, after its content changed.
  refresh(): void
  // The terminal was resized (SIGWINCH): redraw for the new size once it settles.
  resized(): void
  // Leave the live area empty and the cursor visible, below the last finished line.
  close(): void
}

const SYNC_ON = '\x1b[?2026h'
const SYNC_OFF = '\x1b[?2026l'
const HIDE = '\x1b[?25l'
const SHOW = '\x1b[?25h'

export interface ScreenOptions {
  write: (text: string) => void
  live: boolean
  size: () => Size
  // How long resizes have to stop before the redraw; a drag sends many.
  settleMs?: number
}

// Rows a line of `taken` columns fills at `columns`, once the terminal has re-wrapped it.
export const heightAt = (taken: number, columns: number): number => Math.max(1, Math.ceil(taken / Math.max(1, columns)))

export function createScreen(opts: ScreenOptions): Screen {
  const settleMs = opts.settleMs ?? 40
  let render: ((size: Size) => string[]) | null = null
  // The widths of the live rows on screen now; the cursor is at the start of the last one.
  let drawn: number[] | null = null
  // The rows and width of the last frame drawn, so a refresh that would draw the same frame writes nothing.
  let last = ''
  let hidden = false
  let settling: ReturnType<typeof setTimeout> | null = null
  let held = ''
  let closed = false

  const current = (): Size => {
    const size = opts.size()
    return { columns: Math.max(1, Math.floor(size.columns) || 80), rows: Math.max(2, Math.floor(size.rows) || 24) }
  }

  // Back to the top of the live area as drawn, at `columns`, and erase from there down.
  function erase(columns: number): string {
    last = ''
    if (!drawn) return ''
    let up = 0
    for (const taken of drawn.slice(0, -1)) up += heightAt(taken, columns)
    drawn = null
    return `\r${up ? `\x1b[${up}A` : ''}\x1b[J`
  }

  function draw(size: Size): string {
    if (!render || closed) return ''
    const room = Math.max(1, size.columns - 1)
    let rows = render(size).flatMap((row) => row.split('\n')).map((row) => (width(row) > room ? clip(row, room) : row))
    if (rows.length > size.rows - 1) rows = rows.slice(rows.length - (size.rows - 1))
    if (!rows.length) return ''
    drawn = rows.map(width)
    last = `${size.columns}x${size.rows}\n${rows.join('\n')}`
    const cursor = hidden ? '' : ((hidden = true), HIDE)
    return `${cursor}${rows.join('\r\n')}\r`
  }

  const send = (text: string): void => {
    if (text) opts.write(`${SYNC_ON}${text}${SYNC_OFF}`)
  }

  const lines = (text: string): string => {
    const whole = text.endsWith('\n') || text === '' ? text : `${text}\n`
    return whole.replace(/\r?\n/g, '\r\n')
  }

  return {
    live: opts.live,
    size: current,
    commit(text) {
      if (text === '') return
      if (!opts.live) return opts.write(text.endsWith('\n') ? text : `${text}\n`)
      if (settling) {
        held += lines(text)
        return
      }
      const size = current()
      send(`${erase(size.columns)}${lines(text)}${draw(size)}`)
    },
    setLive(next) {
      render = next
      this.refresh()
    },
    refresh() {
      if (!opts.live || settling || closed) return
      const size = current()
      const before = last
      const shown = drawn
      const next = `${erase(size.columns)}${draw(size)}`
      if (before !== '' && before === last && shown !== null) {
        drawn = shown
        return
      }
      send(next)
    },
    resized() {
      if (!opts.live || closed) return
      if (settling) clearTimeout(settling)
      settling = setTimeout(() => {
        settling = null
        const size = current()
        const out = `${erase(size.columns)}${held}${draw(size)}`
        held = ''
        send(out)
      }, settleMs)
      settling.unref?.()
    },
    close() {
      if (closed) return
      if (settling) {
        clearTimeout(settling)
        settling = null
      }
      const size = current()
      const out = `${erase(size.columns)}${held}${hidden ? SHOW : ''}`
      held = ''
      closed = true
      if (opts.live) send(out)
    },
  }
}
