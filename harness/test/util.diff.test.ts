import { expect, test } from 'bun:test'
import { diffLines, splitLines, unifiedDiff } from '../src/util/diff.ts'

function apply(a: string[], b: string[]): { a: string[]; b: string[] } {
  const ops = diffLines(a, b)
  return { a: ops.filter((o) => o.op !== '+').map((o) => o.line), b: ops.filter((o) => o.op !== '-').map((o) => o.line) }
}

test('diffLines reproduces both sides for random edits', () => {
  let seed = 7
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
  for (let round = 0; round < 300; round++) {
    const a = Array.from({ length: rnd(40) }, () => `line ${rnd(12)}`)
    const b = a.slice()
    for (let e = rnd(8); e > 0; e--) {
      const at = rnd(b.length + 1)
      if (rnd(2)) b.splice(at, rnd(3), `new ${rnd(9)}`)
      else b.splice(at, 1)
    }
    const got = apply(a, b)
    expect(got.a).toEqual(a)
    expect(got.b).toEqual(b)
  }
})

test('diffLines falls back to a full replacement for very different files', () => {
  const a = Array.from({ length: 400 }, (_, i) => `a${i}`)
  const b = Array.from({ length: 400 }, (_, i) => `b${i}`)
  const got = apply(a, b)
  expect(got.a).toEqual(a)
  expect(got.b).toEqual(b)
})

test('unifiedDiff counts lines and numbers its hunks', () => {
  const before = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'].join('\n') + '\n'
  const after = before.replace('five', 'FIVE').replace('ten\n', 'ten\neleven\n')
  const d = unifiedDiff('f.txt', before, after)
  expect(d.added).toBe(2)
  expect(d.removed).toBe(1)
  expect(d.patch).toContain('--- a/f.txt\n+++ b/f.txt\n@@ -2,9 +2,10 @@')
  expect(d.patch).toContain('-five\n+FIVE\n')
  expect(d.patch.endsWith(' ten\n+eleven\n')).toBe(true)
})

test('unifiedDiff handles created, deleted and unchanged files', () => {
  expect(unifiedDiff('n.txt', null, 'a\nb\n')).toEqual({ patch: '--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1,2 @@\n+a\n+b\n', added: 2, removed: 0 })
  expect(unifiedDiff('n.txt', 'a\n', null).patch).toBe('--- a/n.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-a\n')
  expect(unifiedDiff('n.txt', 'same\n', 'same\n')).toEqual({ patch: '', added: 0, removed: 0 })
  expect(splitLines('a\n\nb')).toEqual(['a', '', 'b'])
})

test('unifiedDiff splits distant changes into separate hunks', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `l${i + 1}`)
  const changed = lines.slice()
  changed[2] = 'X'
  changed[35] = 'Y'
  const d = unifiedDiff('f', lines.join('\n') + '\n', changed.join('\n') + '\n')
  expect(d.patch.match(/^@@/gm)?.length).toBe(2)
  expect(d.patch).toContain('@@ -1,6 +1,6 @@')
  expect(d.patch).toContain('@@ -33,7 +33,7 @@')
})
