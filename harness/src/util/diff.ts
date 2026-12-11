// Line diff (Myers) and unified patches, shared by the edit preview, the checkpoints and the ledger.

export interface DiffOp {
  op: ' ' | '-' | '+'
  line: string
}

export interface DiffResult {
  patch: string
  added: number
  removed: number
}

const MAX_MIDDLE_LINES = 20000
const MAX_EDIT_DISTANCE = 200

export function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

export function diffLines(a: string[], b: string[]): DiffOp[] {
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const same = (line: string): DiffOp => ({ op: ' ', line })
  return [...a.slice(0, start).map(same), ...middle(a.slice(start, endA), b.slice(start, endB)), ...a.slice(endA).map(same)]
}

function replaceAll(a: string[], b: string[]): DiffOp[] {
  return [...a.map((line): DiffOp => ({ op: '-', line })), ...b.map((line): DiffOp => ({ op: '+', line }))]
}

function middle(a: string[], b: string[]): DiffOp[] {
  const n = a.length
  const m = b.length
  if (n === 0 || m === 0 || n + m > MAX_MIDDLE_LINES) return replaceAll(a, b)
  const max = n + m
  const off = max
  const v = new Int32Array(2 * max + 1)
  const trace: Int32Array[] = []
  let found = -1
  for (let d = 0; d <= Math.min(max, MAX_EDIT_DISTANCE) && found < 0; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!)
      let x = down ? v[off + k + 1]! : v[off + k - 1]! + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[off + k] = x
      if (x >= n && y >= m) {
        found = d
        break
      }
    }
  }
  if (found < 0) return replaceAll(a, b)
  const ops: DiffOp[] = []
  let x = n
  let y = m
  for (let d = found; d > 0; d--) {
    const before = trace[d]!
    const k = x - y
    const down = k === -d || (k !== d && before[off + k - 1]! < before[off + k + 1]!)
    const prevK = down ? k + 1 : k - 1
    const prevX = before[off + prevK]!
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      ops.push({ op: ' ', line: a[x - 1]! })
      x--
      y--
    }
    if (down) {
      ops.push({ op: '+', line: b[y - 1]! })
      y--
    } else {
      ops.push({ op: '-', line: a[x - 1]! })
      x--
    }
  }
  while (x > 0 && y > 0) {
    ops.push({ op: ' ', line: a[x - 1]! })
    x--
    y--
  }
  return ops.reverse()
}

// A unified patch of one file. `before` or `after` is null when the file did not or does not exist.
export function unifiedDiff(path: string, before: string | null, after: string | null, context = 3): DiffResult {
  const ops = diffLines(splitLines(before ?? ''), splitLines(after ?? ''))
  let added = 0
  let removed = 0
  for (const o of ops) {
    if (o.op === '+') added++
    else if (o.op === '-') removed++
  }
  if (added === 0 && removed === 0 && (before === null) === (after === null)) return { patch: '', added: 0, removed: 0 }
  const out = [`--- ${before === null ? '/dev/null' : `a/${path}`}`, `+++ ${after === null ? '/dev/null' : `b/${path}`}`]
  let oldLine = 1
  let newLine = 1
  let i = 0
  while (i < ops.length) {
    if (ops[i]!.op === ' ') {
      oldLine++
      newLine++
      i++
      continue
    }
    const from = Math.max(0, i - context)
    let end = i
    let quiet = 0
    while (end < ops.length && quiet <= context * 2) {
      quiet = ops[end]!.op === ' ' ? quiet + 1 : 0
      end++
    }
    let to = end
    while (to > i && ops[to - 1]!.op === ' ' && to - lastChange(ops, to) - 1 > context) to--
    const lead = i - from
    const hunk = ops.slice(from, to)
    const oldCount = hunk.filter((o) => o.op !== '+').length
    const newCount = hunk.filter((o) => o.op !== '-').length
    out.push(`@@ -${oldCount ? oldLine - lead : oldLine - lead - 1},${oldCount} +${newCount ? newLine - lead : newLine - lead - 1},${newCount} @@`)
    for (const o of hunk) out.push(o.op + o.line)
    for (const o of ops.slice(i, to)) {
      if (o.op !== '+') oldLine++
      if (o.op !== '-') newLine++
    }
    i = to
  }
  return { patch: out.join('\n') + '\n', added, removed }
}

function lastChange(ops: DiffOp[], before: number): number {
  for (let j = before - 1; j >= 0; j--) if (ops[j]!.op !== ' ') return j
  return -1
}
