import { afterEach, expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, brotliDecompressSync, constants as zlib } from 'node:zlib'

const here = import.meta.dir
const SCRIPT = join(here, '../scripts/make-brand.ts')
// The generator stays on the machine that draws the brand and is never committed (Aarav, 11 Dec), so its own tests run
// only where it is; the checks of the files it wrote run everywhere.
const local = existsSync(SCRIPT)
const BRAND = join(here, '../brand')
const MARK = join(BRAND, 'asterow-mark.svg')
const LOCKUP = join(BRAND, 'asterow-lockup.svg')
const TTF = join(BRAND, 'fonts/AsterowDisplay-Regular.ttf')
const WOFF2 = join(BRAND, 'fonts/AsterowDisplay-Regular.woff2')
const INK = '#4E3A70'

const made: string[] = []

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function run(script: string, ...args: string[]): { code: number; text: string } {
  const result = Bun.spawnSync(['bun', script, ...args], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })
  return { code: result.exitCode, text: result.stdout.toString() + result.stderr.toString() }
}

// The harness layout in a temporary folder: the script and a copy of every brand file, so a copy can be edited.
function mirror(): { script: string; brand: string } {
  const root = mkdtempSync(join(tmpdir(), 'asterow-brand-'))
  made.push(root)
  mkdirSync(join(root, 'harness/scripts'), { recursive: true })
  copyFileSync(SCRIPT, join(root, 'harness/scripts/make-brand.ts'))
  const copy = (from: string, to: string): void => {
    mkdirSync(to, { recursive: true })
    for (const name of readdirSync(from)) {
      if (statSync(join(from, name)).isDirectory()) copy(join(from, name), join(to, name))
      else copyFileSync(join(from, name), join(to, name))
    }
  }
  copy(BRAND, join(root, 'harness/brand'))
  return { script: join(root, 'harness/scripts/make-brand.ts'), brand: join(root, 'harness/brand') }
}

// ---------- a small sfnt reader ----------

interface Font {
  bytes: Uint8Array
  view: DataView
  tables: Map<string, { offset: number; length: number; checksum: number }>
}

function readFont(bytes: Uint8Array): Font {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const tables = new Map<string, { offset: number; length: number; checksum: number }>()
  for (let i = 0; i < view.getUint16(4); i++) {
    const at = 12 + 16 * i
    tables.set(String.fromCharCode(...bytes.subarray(at, at + 4)), { checksum: view.getUint32(at + 4), offset: view.getUint32(at + 8), length: view.getUint32(at + 12) })
  }
  return { bytes, view, tables }
}

function table(font: Font, tag: string): Uint8Array {
  const t = font.tables.get(tag)
  if (!t) throw new Error(`no ${tag} table`)
  return font.bytes.subarray(t.offset, t.offset + t.length)
}

function sum(bytes: Uint8Array): number {
  let total = 0
  for (let i = 0; i < bytes.length; i += 4) total = (total + (((bytes[i] ?? 0) << 24) | ((bytes[i + 1] ?? 0) << 16) | ((bytes[i + 2] ?? 0) << 8) | (bytes[i + 3] ?? 0))) >>> 0
  return total
}

function cmap(font: Font): Map<number, number> {
  const t = font.tables.get('cmap')!
  const v = font.view
  const out = new Map<number, number>()
  for (let i = 0; i < v.getUint16(t.offset + 2); i++) {
    const rec = t.offset + 4 + 8 * i
    if (v.getUint16(rec) !== 3 || v.getUint16(rec + 2) !== 1) continue
    const sub = t.offset + v.getUint32(rec + 4)
    expect(v.getUint16(sub)).toBe(4)
    const segs = v.getUint16(sub + 6) / 2
    const ends = sub + 14
    const starts = ends + 2 * segs + 2
    const deltas = starts + 2 * segs
    const ranges = deltas + 2 * segs
    for (let s = 0; s < segs; s++) {
      const end = v.getUint16(ends + 2 * s)
      const start = v.getUint16(starts + 2 * s)
      const delta = v.getUint16(deltas + 2 * s)
      const range = v.getUint16(ranges + 2 * s)
      for (let c = start; c <= end && c !== 0xffff; c++) {
        const gid = range === 0 ? (c + delta) & 0xffff : v.getUint16(ranges + 2 * s + range + 2 * (c - start))
        out.set(c, gid)
      }
    }
  }
  return out
}

function familyName(font: Font): string | null {
  const t = font.tables.get('name')!
  const v = font.view
  const strings = t.offset + v.getUint16(t.offset + 4)
  for (let i = 0; i < v.getUint16(t.offset + 2); i++) {
    const rec = t.offset + 6 + 12 * i
    if (v.getUint16(rec) === 3 && v.getUint16(rec + 2) === 1 && v.getUint16(rec + 4) === 0x409 && v.getUint16(rec + 6) === 1) {
      const at = strings + v.getUint16(rec + 10)
      let s = ''
      for (let j = 0; j < v.getUint16(rec + 8); j += 2) s += String.fromCharCode(v.getUint16(at + j))
      return s
    }
  }
  return null
}

// ---------- an SVG path flattener for absolute M, L, Q, C, Z ----------

type Pt = [number, number]

function flatten(d: string): Pt[][] {
  const tokens = d.match(/[A-Za-z]|-?\d*\.?\d+/g) ?? []
  const out: Pt[][] = []
  let open: Pt[] = []
  let at = 0
  let cur: Pt = [0, 0]
  const n = (): number => Number(tokens[at++])
  while (at < tokens.length) {
    const cmd = tokens[at++]!
    if (cmd === 'M') {
      if (open.length) out.push(open)
      cur = [n(), n()]
      open = [cur]
    } else if (cmd === 'L') {
      cur = [n(), n()]
      open.push(cur)
    } else if (cmd === 'C') {
      const b: Pt = [n(), n()]
      const c: Pt = [n(), n()]
      const e: Pt = [n(), n()]
      const a = cur
      for (let i = 1; i <= 32; i++) {
        const t = i / 32
        const u = 1 - t
        open.push([u * u * u * a[0] + 3 * u * u * t * b[0] + 3 * u * t * t * c[0] + t * t * t * e[0], u * u * u * a[1] + 3 * u * u * t * b[1] + 3 * u * t * t * c[1] + t * t * t * e[1]])
      }
      cur = e
    } else if (cmd === 'Q') {
      const b: Pt = [n(), n()]
      const e: Pt = [n(), n()]
      const a = cur
      for (let i = 1; i <= 16; i++) {
        const t = i / 16
        const u = 1 - t
        open.push([u * u * a[0] + 2 * u * t * b[0] + t * t * e[0], u * u * a[1] + 2 * u * t * b[1] + t * t * e[1]])
      }
      cur = e
    } else if (cmd === 'Z') {
      out.push(open)
      open = []
    } else throw new Error(`unexpected path command ${cmd}`)
  }
  if (open.length) out.push(open)
  return out
}

function inside(polys: Pt[][], x: number, y: number): boolean {
  let wind = 0
  for (const poly of polys)
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]!
      const b = poly[(i + 1) % poly.length]!
      if (a[1] <= y && b[1] > y && (b[0] - a[0]) * (y - a[1]) - (x - a[0]) * (b[1] - a[1]) > 0) wind++
      else if (a[1] > y && b[1] <= y && (b[0] - a[0]) * (y - a[1]) - (x - a[0]) * (b[1] - a[1]) < 0) wind--
    }
  return wind !== 0
}

const markFile = (): { svg: string; d: string; box: number[] } => {
  const svg = readFileSync(MARK, 'utf8')
  return { svg, d: /\sd="([^"]*)"/.exec(svg)![1]!, box: /viewBox="([^"]+)"/.exec(svg)![1]!.split(/\s+/).map(Number) }
}

// Rasterises the mark into a size x size grid of ink (coverage of at least half a pixel), fitted and centred like an icon.
function raster(d: string, box: number[], size: number): boolean[][] {
  const polys = flatten(d)
  const [bx, by, bw, bh] = box as [number, number, number, number]
  const scale = size / Math.max(bw, bh)
  const ox = (size - bw * scale) / 2
  const oy = (size - bh * scale) / 2
  const grid: boolean[][] = []
  for (let row = 0; row < size; row++) {
    const line: boolean[] = []
    for (let col = 0; col < size; col++) {
      let hits = 0
      for (let sy = 0; sy < 4; sy++)
        for (let sx = 0; sx < 4; sx++) {
          const x = bx + (col + (sx + 0.5) / 4 - ox) / scale
          const y = by + (row + (sy + 0.5) / 4 - oy) / scale
          if (inside(polys, x, y)) hits++
        }
      line.push(hits >= 8)
    }
    grid.push(line)
  }
  return grid
}

// ---------- ISC-174 ----------

test.skipIf(!local)('ISC-174: make-brand --check exits 0 for the stored brand files, which are what the script writes', () => {
  const check = run(SCRIPT, '--check')
  expect(check.text).toContain('match')
  expect(check.code).toBe(0)
}, 60_000)

test.skipIf(!local)('ISC-174: make-brand --check exits 1 and names the file and the fix when a brand file was edited by hand', () => {
  for (const name of ['asterow-mark.svg', 'README.md', 'fonts/AsterowDisplay-Regular.ttf']) {
    const copy = mirror()
    const path = join(copy.brand, name)
    const bytes = new Uint8Array(readFileSync(path))
    const at = Math.floor(bytes.length / 2)
    bytes[at] = bytes[at]! ^ 1
    writeFileSync(path, bytes)
    const check = run(copy.script, '--check')
    expect(check.code).toBe(1)
    expect(check.text).toContain(`brand/${name}`)
    expect(check.text).toContain('bun scripts/make-brand.ts')
  }
  const missing = mirror()
  rmSync(join(missing.brand, 'specimen.html'))
  expect(run(missing.script, '--check').code).toBe(1)
}, 60_000)

test.skipIf(!local)('ISC-174: the WOFF2 is checked by its decompressed tables, so another Brotli build passes and a changed table fails', () => {
  const file = new Uint8Array(readFileSync(WOFF2))
  const v = new DataView(file.buffer, file.byteOffset, file.byteLength)
  const dirEnd = woffDirectoryEnd(file)
  const tables = brotliDecompressSync(file.subarray(dirEnd, dirEnd + v.getUint32(20)))
  const rebuild = (data: Uint8Array): Uint8Array => {
    const again = brotliCompressSync(data, { params: { [zlib.BROTLI_PARAM_QUALITY]: 4 } })
    const out = new Uint8Array(pad(dirEnd + again.length))
    out.set(file.subarray(0, dirEnd))
    out.set(again, dirEnd)
    const w = new DataView(out.buffer)
    w.setUint32(8, out.length)
    w.setUint32(20, again.length)
    return out
  }
  const recompressed = rebuild(tables)
  expect(recompressed.length).not.toBe(file.length)
  const ok = mirror()
  writeFileSync(join(ok.brand, 'fonts/AsterowDisplay-Regular.woff2'), recompressed)
  expect(run(ok.script, '--check').code).toBe(0)

  const changed = new Uint8Array(tables)
  changed[changed.length - 3] = changed[changed.length - 3]! ^ 1
  const bad = mirror()
  writeFileSync(join(bad.brand, 'fonts/AsterowDisplay-Regular.woff2'), rebuild(changed))
  const check = run(bad.script, '--check')
  expect(check.code).toBe(1)
  expect(check.text).toContain('brand/fonts/AsterowDisplay-Regular.woff2')
}, 60_000)

test.skipIf(!local)('ISC-174: writing the brand files is deterministic: a fresh run writes the stored files byte for byte', () => {
  const copy = mirror()
  rmSync(copy.brand, { recursive: true })
  expect(run(copy.script).code).toBe(0)
  for (const name of ['asterow-mark.svg', 'asterow-lockup.svg', 'fonts/AsterowDisplay-Regular.ttf', 'fonts/AsterowDisplay-Regular.woff2', 'specimen.html', 'README.md'])
    expect(Buffer.compare(readFileSync(join(copy.brand, name)), readFileSync(join(BRAND, name)))).toBe(0)
}, 60_000)

const pad = (n: number): number => (n + 3) & ~3

function woffDirectoryEnd(file: Uint8Array): number {
  const v = new DataView(file.buffer, file.byteOffset, file.byteLength)
  let at = 48
  for (let i = 0; i < v.getUint16(12); i++) {
    const flags = file[at++]!
    if ((flags & 0x3f) === 63) at += 4
    while (file[at++]! & 0x80);
    const tag = flags >> 6
    const known = flags & 0x3f
    if ((known === 10 || known === 11) && tag !== 3) while (file[at++]! & 0x80);
  }
  return at
}

// ---------- ISC-175 ----------

test('ISC-175: the mark is one path with one flat fill #4E3A70, written in absolute M, L, C and Z with two decimals', () => {
  const { svg, d } = markFile()
  expect(svg.match(/<path\b/g)).toHaveLength(1)
  expect(svg.match(/fill="[^"]*"/g)).toEqual([`fill="${INK}"`])
  expect(svg).not.toMatch(/transform|<g\b|<use\b|gradient|stroke=/i)
  const commands = d.match(/[A-Za-z]/g) ?? []
  expect(new Set(commands)).toEqual(new Set(['M', 'L', 'C', 'Z']))
  expect(commands[0]).toBe('M')
  expect(commands.at(-1)).toBe('Z')
  for (const value of d.match(/-?\d*\.?\d+/g) ?? []) expect(value).toMatch(/^-?\d+\.\d{2}$/)
})

test('ISC-175: the viewBox fits the mark with a small even margin on all four sides', () => {
  const { d, box } = markFile()
  const [bx, by, bw, bh] = box as [number, number, number, number]
  const pts = flatten(d).flat()
  const xs = pts.map((p) => p[0])
  const ys = pts.map((p) => p[1])
  const margins = [Math.min(...xs) - bx, Math.min(...ys) - by, bx + bw - Math.max(...xs), by + bh - Math.max(...ys)]
  for (const m of margins) {
    expect(m).toBeGreaterThan(0)
    expect(m).toBeLessThan(0.08 * Math.max(bw, bh))
    expect(Math.abs(m - margins[0]!)).toBeLessThan(0.05)
  }
})

// ---------- ISC-176 ----------

test('ISC-176: rasterised at 16 by 16 the doorway still opens to the bottom edge between two ink legs, under an ink arch', () => {
  const { d, box } = markFile()
  const grid = raster(d, box, 16)
  const art = grid.map((row) => row.map((ink) => (ink ? '#' : '.')).join('')).join('\n')
  const bottom = grid.findLastIndex((row) => row.some(Boolean))
  expect(bottom).toBeGreaterThanOrEqual(13)
  const runs = (row: boolean[]): [number, number][] => {
    const out: [number, number][] = []
    row.forEach((ink, i) => {
      if (ink && (i === 0 || !row[i - 1])) out.push([i, i])
      if (ink) out[out.length - 1]![1] = i
    })
    return out
  }
  const legs = runs(grid[bottom]!)
  expect(legs, art).toHaveLength(2)
  const door = Array.from({ length: legs[1]![0] - legs[0]![1] - 1 }, (_, i) => legs[0]![1] + 1 + i)
  expect(door.length, art).toBeGreaterThanOrEqual(2)
  // The doorway leans forward with the mark, so follow its gap up the rows until the arch closes over it.
  let height = 0
  let row = bottom
  while (row >= 0 && runs(grid[row]!).length === 2) {
    height++
    row--
  }
  expect(height, art).toBeGreaterThanOrEqual(5)
  expect(row, art).toBeGreaterThanOrEqual(1)
  expect(runs(grid[row]!), art).toHaveLength(1)
  expect(grid.slice(0, row + 1).some((line) => line.some(Boolean)), art).toBe(true)
})

test('ISC-176: the same raster check fails for a mark whose doorway is closed, so it measures the doorway', () => {
  const { d, box } = markFile()
  // Keep the outline up to the foot of the front leg, then close straight back along the baseline over the doorway.
  const commands = d.trim().split(/\s*(?=[MLCZ])/)
  const floor = Math.max(...flatten(d).flat().map((p) => p[1]))
  const foot = commands.findIndex((c, i) => i > 0 && c.startsWith('L') && Math.abs(Number(c.split(/\s+/)[2]) - floor) < 0.01)
  expect(foot).toBeGreaterThan(0)
  const closed = [...commands.slice(0, foot + 1), 'Z'].join(' ')
  const grid = raster(closed, box, 16)
  const bottom = grid.findLastIndex((row) => row.some(Boolean))
  const inkRuns = grid[bottom]!.filter((ink, i, row) => ink && (i === 0 || !row[i - 1])).length
  expect(inkRuns).toBe(1)
})

// ---------- ISC-177 ----------

const REQUIRED = [...Array.from({ length: 0x7f - 0x20 }, (_, i) => 0x20 + i), 0xa0, 0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x2026, 0x2022]

test('ISC-177: the TTF parses, maps all printable ASCII and the extras, and every non-space glyph has outlines', () => {
  const font = readFont(new Uint8Array(readFileSync(TTF)))
  expect(font.view.getUint32(0)).toBe(0x00010000)
  for (const tag of ['OS/2', 'cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'name', 'post']) expect(font.tables.has(tag)).toBe(true)
  const map = cmap(font)
  const head = table(font, 'head')
  const longLoca = new DataView(head.buffer, head.byteOffset).getInt16(50) === 1
  expect(longLoca).toBe(true)
  const loca = table(font, 'loca')
  const lv = new DataView(loca.buffer, loca.byteOffset, loca.byteLength)
  const glyf = table(font, 'glyf')
  const gv = new DataView(glyf.buffer, glyf.byteOffset, glyf.byteLength)
  const numGlyphs = new DataView(table(font, 'maxp').buffer, table(font, 'maxp').byteOffset).getUint16(4)
  expect(lv.getUint32(0)).toBe(0)
  expect(lv.getUint32(4) - lv.getUint32(0)).toBeGreaterThan(0)
  for (const code of REQUIRED) {
    const gid = map.get(code)
    expect(gid, `U+${code.toString(16)}`).toBeDefined()
    expect(gid!).toBeGreaterThan(0)
    expect(gid!).toBeLessThan(numGlyphs)
    const start = lv.getUint32(4 * gid!)
    const size = lv.getUint32(4 * gid! + 4) - start
    if (code === 0x20 || code === 0xa0) expect(size).toBe(0)
    else {
      expect(size, `U+${code.toString(16)} has no outline`).toBeGreaterThan(10)
      expect(gv.getInt16(start)).toBeGreaterThan(0)
    }
  }
})

test('ISC-177: the TTF is installable and named Asterow Display, and every checksum is right', () => {
  const bytes = new Uint8Array(readFileSync(TTF))
  const font = readFont(bytes)
  const os2 = table(font, 'OS/2')
  const ov = new DataView(os2.buffer, os2.byteOffset, os2.byteLength)
  expect(ov.getUint16(0)).toBe(4)
  expect(ov.getUint16(4)).toBe(500)
  expect(ov.getUint16(8)).toBe(0)
  expect(String.fromCharCode(...os2.subarray(58, 62))).toBe('ASTR')
  expect(ov.getUint16(62) & 0xc0).toBe(0xc0)
  expect(familyName(font)).toBe('Asterow Display')
  for (const [tag, t] of font.tables) {
    const data = Uint8Array.from(bytes.subarray(t.offset, t.offset + t.length))
    if (tag === 'head') data.fill(0, 8, 12)
    expect(sum(data), tag).toBe(t.checksum)
  }
  expect(sum(bytes)).toBe(0xb1b0afba)
})

// ---------- ISC-178 ----------

test('ISC-178: the WOFF2 is a wOF2 file whose one Brotli stream decompresses to tables byte-equal to the TTF', () => {
  const file = new Uint8Array(readFileSync(WOFF2))
  const v = new DataView(file.buffer, file.byteOffset, file.byteLength)
  expect(String.fromCharCode(...file.subarray(0, 4))).toBe('wOF2')
  expect(v.getUint32(4)).toBe(0x00010000)
  expect(v.getUint32(8)).toBe(file.length)
  expect(file.length % 4).toBe(0)
  const ttf = readFont(new Uint8Array(readFileSync(TTF)))
  const known = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern']
  let at = 48
  const entries: { tag: string; length: number }[] = []
  for (let i = 0; i < v.getUint16(12); i++) {
    const flags = file[at++]!
    const tag = (flags & 0x3f) === 63 ? String.fromCharCode(...file.subarray(at, (at += 4))) : known[flags & 0x3f]!
    let length = 0
    let byte: number
    do {
      byte = file[at++]!
      length = length * 128 + (byte & 0x7f)
    } while (byte & 0x80)
    expect(flags >> 6, tag).toBe(tag === 'glyf' || tag === 'loca' ? 3 : 0)
    entries.push({ tag, length })
  }
  expect(entries.map((e) => e.tag)).toEqual([...ttf.tables.keys()].sort())
  const tables = new Uint8Array(brotliDecompressSync(file.subarray(at, at + v.getUint32(20))))
  let offset = 0
  for (const e of entries) {
    expect(Buffer.compare(tables.subarray(offset, offset + e.length), table(ttf, e.tag)), e.tag).toBe(0)
    offset += e.length
  }
  expect(offset).toBe(tables.length)
  expect(v.getUint32(16)).toBe(12 + 16 * entries.length + entries.reduce((s, e) => s + pad(e.length), 0))
})

// ---------- ISC-179 ----------

test('ISC-179: the lockup is the mark and the wordmark as paths in #4E3A70, with no text and no font reference', () => {
  const svg = readFileSync(LOCKUP, 'utf8')
  expect(svg).not.toMatch(/<text\b|<tspan\b|font-family|@font-face|<style\b|<use\b|<image\b|\.woff|\.ttf/i)
  expect(svg).toMatch(/<path id="mark" fill="#4E3A70" d="M /)
  const word = /<g id="wordmark">([\s\S]*?)<\/g>/.exec(svg)
  expect(word).not.toBeNull()
  const letters = [...word![1]!.matchAll(/<path id="letter-([A-Za-z])" fill="([^"]+)" d="([^"]+)"/g)]
  expect(letters.map((m) => m[1]).join('')).toBe('Asterow')
  for (const m of letters) {
    expect(m[2]).toBe(INK)
    expect(m[3]!.length).toBeGreaterThan(40)
  }
  expect(new Set(svg.match(/fill="[^"]*"/g))).toEqual(new Set([`fill="${INK}"`]))
  expect(svg.match(/<path\b/g)).toHaveLength(8)
})

test('ISC-179: the reversed lockup is the same paths in lavender #C3B2EF, for dark surfaces', () => {
  const light = readFileSync(LOCKUP, 'utf8')
  const dark = readFileSync(join(BRAND, 'asterow-lockup-reversed.svg'), 'utf8')
  expect(dark).toBe(light.replaceAll('fill="#4E3A70"', 'fill="#C3B2EF"'))
  expect(dark).not.toContain('#4E3A70')
  expect(dark).not.toMatch(/<text\b|font-family/)
})

// ---------- ISC-212 and ISC-213: the 11 Dec details ----------

test('ISC-212: the crown rises in one straight cut, leaving the round shoulder on its tangent, to a sharp corner over the front leg', () => {
  const { d, box } = markFile()
  expect(flatten(d)).toHaveLength(1)
  const tokens = d.match(/[A-Za-z]|-?\d*\.?\d+/g)!
  const steps: { cmd: string; pts: Pt[] }[] = []
  for (let i = 0; i < tokens.length; ) {
    const cmd = tokens[i++]!
    const n = cmd === 'C' ? 3 : cmd === 'Z' ? 0 : 1
    const pts: Pt[] = []
    for (let k = 0; k < n; k++) pts.push([Number(tokens[i++]), Number(tokens[i++])])
    steps.push({ cmd, pts })
  }
  const ends = steps.map((step) => step.pts.at(-1))
  const top = Math.min(...ends.filter(Boolean).map((p) => p![1]))
  const at = ends.findIndex((p) => p?.[1] === top)
  // The highest point is a line's end, past the middle of the mark, with a curve right before the line.
  expect(steps[at]!.cmd).toBe('L')
  expect(steps[at - 1]!.cmd).toBe('C')
  const tip = ends[at]!
  expect(tip[0]).toBeGreaterThan(box[0]! + 0.8 * box[2]!)
  const [, c2, from] = steps[at - 1]!.pts as [Pt, Pt, Pt]
  const angle = (a: Pt, b: Pt): number => Math.atan2(b[1] - a[1], b[0] - a[0])
  const turn = (x: number): number => Math.abs(Math.atan2(Math.sin(x), Math.cos(x)))
  // On the shoulder's tangent: the cut leaves the curve in the direction the curve was already going.
  expect(turn(angle(c2, from) - angle(from, tip))).toBeLessThan(0.02)
  // A sharp corner: the cut and the front edge meet at well under a right angle.
  const next = ends[at + 1]!
  expect(turn(angle(tip, from) - angle(tip, next))).toBeLessThan((65 * Math.PI) / 180)
})

test('ISC-212: the small banner keeps both legs with the doorway between them', async () => {
  const { BANNER } = await import(join(here, '../src/ui/banner.generated.ts'))
  for (const rows of [BANNER.small.unicode, BANNER.wide.unicode] as string[][]) {
    const feet = rows.at(-1)!.trimEnd()
    expect(feet.split(/\s+/).filter(Boolean).length, rows.join('\n')).toBe(2)
  }
})

const letter = (id: string): { d: string; box: number[] } => {
  const d = new RegExp(`id="${id}"[^>]*\\sd="([^"]*)"`).exec(readFileSync(LOCKUP, 'utf8'))![1]!
  const pts = flatten(d).flat()
  const xs = pts.map((p) => p[0])
  const ys = pts.map((p) => p[1])
  return { d, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)] }
}

test('ISC-213: the bar of the e steps up toward the front: its back half sits lower than its front half', () => {
  const { d, box } = letter('letter-e')
  const size = 120
  const grid = raster(d, [box[0]!, box[1]!, box[3]!, box[3]!], size)
  const width = Math.round((box[2]! / box[3]!) * size)
  const bar = (col: number): number => {
    const runs: [number, number][] = []
    grid.forEach((row, y) => {
      if (row[col] && (y === 0 || !grid[y - 1]![col])) runs.push([y, y])
      if (row[col]) runs[runs.length - 1]![1] = y
    })
    const middle = runs.map(([a, b]) => (a + b) / 2).sort((a, b) => Math.abs(a - size / 2) - Math.abs(b - size / 2))
    return middle[0]!
  }
  const offset = Math.round((size - width) / 2)
  expect(bar(offset + Math.round(width * 0.25)) - bar(offset + Math.round(width * 0.7))).toBeGreaterThan(size * 0.04)
})

test('ISC-213: the top of the t is cut on a slant that rises toward the front', () => {
  const { d, box } = letter('letter-t')
  // The stem above the crossbar: its highest point on each side of its middle is the cut's back and front corner.
  const stem = flatten(d).flat().filter((p) => p[1] < box[1]! + 0.15 * box[3]!)
  const xs = stem.map((p) => p[0])
  const middle = (Math.min(...xs) + Math.max(...xs)) / 2
  const highest = (side: Pt[]): number => Math.min(...side.map((p) => p[1]))
  const drop = highest(stem.filter((p) => p[0] < middle)) - highest(stem.filter((p) => p[0] > middle))
  expect(drop).toBeGreaterThan(0.2 * (Math.max(...xs) - Math.min(...xs)))
})
