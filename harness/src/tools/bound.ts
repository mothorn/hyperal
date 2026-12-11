const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff

// `fullLength` lets a caller that kept only the start of a long line still report its real length.
export function cutLine(line: string, max: number, fullLength = line.length): string {
  if (fullLength <= max) return line
  let end = Math.min(max, line.length)
  if (end > 0 && isHigh(line.charCodeAt(end - 1))) end--
  return `${line.slice(0, end)}… [+${fullLength - end} chars]`
}

// Keeps the start of `text` (and its end, when headShare is below 1) around a marker that says how much was cut.
// The result is never longer than maxChars.
export function boundText(text: string, maxChars: number, opts: { headShare?: number } = {}): { text: string; cut: boolean } {
  if (text.length <= maxChars) return { text, cut: false }
  const share = Math.min(1, Math.max(0, opts.headShare ?? 1))
  const marker = (cut: number) => `[... ${cut} characters cut ...]`
  const room = Math.max(0, maxChars - marker(text.length).length - 2)
  const headRoom = Math.floor(room * share)
  const head = headOf(text, headRoom)
  const tail = tailOf(text, room - headRoom)
  const parts = [head, marker(text.length - head.length - tail.length), tail].filter((part) => part !== '')
  return { text: parts.join('\n').slice(0, maxChars), cut: true }
}

function headOf(text: string, room: number): string {
  if (room <= 0) return ''
  if (text[room] === '\n') return text.slice(0, room)
  const lineEnd = text.lastIndexOf('\n', room - 1)
  if (lineEnd >= room * 0.75) return text.slice(0, lineEnd)
  return text.slice(0, isHigh(text.charCodeAt(room - 1)) ? room - 1 : room)
}

function tailOf(text: string, room: number): string {
  if (room <= 0) return ''
  const start = text.length - room
  if (text[start - 1] === '\n') return text.slice(start)
  const lineEnd = text.indexOf('\n', start)
  if (lineEnd !== -1 && lineEnd - start <= room * 0.25) return text.slice(lineEnd + 1)
  return text.slice(isLow(text.charCodeAt(start)) ? start + 1 : start)
}
