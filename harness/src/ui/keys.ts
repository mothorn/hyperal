// Raw terminal input turned into keys: text, editing keys, a bracketed paste, and the terminal's own replies.
// A sequence cut between two reads is kept until the rest arrives; a lone Esc is told apart by the caller's short wait.

export type Key =
  | { kind: 'text'; text: string }
  | { kind: 'paste'; text: string }
  | { kind: 'enter' }
  // Ctrl-J, Alt-Enter, and Shift-Enter where the terminal reports it.
  | { kind: 'newline' }
  | { kind: 'backspace'; word?: boolean }
  | { kind: 'delete' }
  | { kind: 'left' | 'right'; word?: boolean }
  | { kind: 'up' | 'down' | 'home' | 'end' }
  | { kind: 'tab' }
  | { kind: 'shift-tab' }
  | { kind: 'escape' }
  | { kind: 'ctrl'; name: string }
  // A reply the terminal sent, like its background colour (OSC 11).
  | { kind: 'reply'; text: string }
  | { kind: 'unknown'; raw: string }

const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'

const CTRL: Record<string, string> = {
  '\x01': 'a',
  '\x02': 'b',
  '\x03': 'c',
  '\x04': 'd',
  '\x05': 'e',
  '\x06': 'f',
  '\x0b': 'k',
  '\x0c': 'l',
  '\x0e': 'n',
  '\x0f': 'o',
  '\x10': 'p',
  '\x12': 'r',
  '\x14': 't',
  '\x15': 'u',
  '\x17': 'w',
  '\x19': 'y',
  '\x1a': 'z',
}

function csi(body: string): Key {
  const final = body.slice(-1)
  const params = body.slice(0, -1).split(';')
  const mod = Number(params[1] ?? 1)
  // Alt (3) or Ctrl (5) with an arrow moves by words.
  const word = mod === 3 || mod === 5 || mod === 9
  switch (final) {
    case 'A':
      return { kind: 'up' }
    case 'B':
      return { kind: 'down' }
    case 'C':
      return { kind: 'right', word }
    case 'D':
      return { kind: 'left', word }
    case 'H':
      return { kind: 'home' }
    case 'F':
      return { kind: 'end' }
    case 'Z':
      return { kind: 'shift-tab' }
    case 'u': {
      // The kitty keyboard protocol: 13 is Enter; a modifier other than none makes it a newline.
      const [code, modifier] = [Number(params[0]), Number(params[1] ?? 1)]
      if (code === 13) return modifier > 1 ? { kind: 'newline' } : { kind: 'enter' }
      if (code === 27) return { kind: 'escape' }
      return { kind: 'unknown', raw: `\x1b[${body}` }
    }
    case '~': {
      const [code, modifier, key] = params.map(Number)
      if (code === 27 && key === 13) return modifier! > 1 ? { kind: 'newline' } : { kind: 'enter' }
      if (code === 1 || code === 7) return { kind: 'home' }
      if (code === 4 || code === 8) return { kind: 'end' }
      if (code === 3) return { kind: 'delete' }
      return { kind: 'unknown', raw: `\x1b[${body}` }
    }
    default:
      return { kind: 'unknown', raw: `\x1b[${body}` }
  }
}

export interface Decoder {
  feed(chunk: string): Key[]
  // True when the input so far ends in a lone Esc that may still start a sequence.
  waiting(): boolean
  // Give up waiting: a lone Esc is the Escape key.
  flush(): Key[]
}

export function createDecoder(): Decoder {
  let buffer = ''
  let paste: string | null = null

  function take(): Key[] {
    const keys: Key[] = []
    let text = ''
    const push = (key: Key) => {
      if (text) keys.push({ kind: 'text', text })
      text = ''
      keys.push(key)
    }
    while (buffer.length) {
      if (paste !== null) {
        const end = buffer.indexOf(PASTE_END)
        if (end < 0) {
          // Keep a possible start of the end marker for the next read.
          const keep = [...Array(PASTE_END.length).keys()].reverse().find((n) => n > 0 && buffer.endsWith(PASTE_END.slice(0, n))) ?? 0
          paste += buffer.slice(0, buffer.length - keep)
          buffer = buffer.slice(buffer.length - keep)
          break
        }
        paste += buffer.slice(0, end)
        buffer = buffer.slice(end + PASTE_END.length)
        push({ kind: 'paste', text: paste.replace(/\r\n?/g, '\n') })
        paste = null
        continue
      }
      const char = buffer[0]!
      if (char === '\x1b') {
        if (buffer.length === 1) break
        if (buffer.startsWith(PASTE_START)) {
          if (text) keys.push({ kind: 'text', text })
          text = ''
          buffer = buffer.slice(PASTE_START.length)
          paste = ''
          continue
        }
        const next = buffer[1]!
        if (next === '[') {
          const found = /^\x1b\[([0-?]*[ -/]*[@-~])/.exec(buffer)
          if (!found) {
            if (/^\x1b\[[0-?]*[ -/]*$/.test(buffer)) break
            push({ kind: 'escape' })
            buffer = buffer.slice(1)
            continue
          }
          push(csi(found[1]!))
          buffer = buffer.slice(found[0].length)
          continue
        }
        if (next === 'O') {
          if (buffer.length < 3) break
          const map: Record<string, Key> = { A: { kind: 'up' }, B: { kind: 'down' }, C: { kind: 'right' }, D: { kind: 'left' }, H: { kind: 'home' }, F: { kind: 'end' } }
          push(map[buffer[2]!] ?? { kind: 'unknown', raw: buffer.slice(0, 3) })
          buffer = buffer.slice(3)
          continue
        }
        if (next === ']' || next === 'P' || next === '_' || next === '^') {
          const end = /\x07|\x1b\\/.exec(buffer.slice(2))
          if (!end) break
          push({ kind: 'reply', text: buffer.slice(0, 2 + end.index + end[0].length) })
          buffer = buffer.slice(2 + end.index + end[0].length)
          continue
        }
        // Alt (Meta) with a key. Esc before another control key is the Escape key, and that key is read on its own.
        if (next < ' ' && next !== '\r' && next !== '\n' && next !== '\b') {
          push({ kind: 'escape' })
          buffer = buffer.slice(1)
          continue
        }
        buffer = buffer.slice(2)
        if (next === '\r' || next === '\n') push({ kind: 'newline' })
        else if (next === '\x7f' || next === '\b') push({ kind: 'backspace', word: true })
        else if (next === 'b') push({ kind: 'left', word: true })
        else if (next === 'f') push({ kind: 'right', word: true })
        else if (next === '\x1b') {
          push({ kind: 'escape' })
          buffer = `\x1b${buffer}`
        } else push({ kind: 'unknown', raw: `\x1b${next}` })
        continue
      }
      buffer = buffer.slice(char.length)
      if (char === '\r') push({ kind: 'enter' })
      else if (char === '\n') push({ kind: 'newline' })
      else if (char === '\x7f' || char === '\b') push({ kind: 'backspace' })
      else if (char === '\t') push({ kind: 'tab' })
      else if (CTRL[char]) push({ kind: 'ctrl', name: CTRL[char]! })
      else if (char < ' ') push({ kind: 'unknown', raw: char })
      else text += char
    }
    if (text) keys.push({ kind: 'text', text })
    return keys
  }

  return {
    feed(chunk) {
      buffer += chunk
      return take()
    },
    waiting: () => paste === null && buffer === '\x1b',
    flush() {
      if (paste === null && buffer === '\x1b') {
        buffer = ''
        return [{ kind: 'escape' }]
      }
      return []
    },
  }
}
