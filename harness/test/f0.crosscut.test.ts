import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pkg from '../package.json' with { type: 'json' }

const root = resolve(import.meta.dir, '..')
const BIN = join(root, 'bin', 'asterow')

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* sources(path)
    else if (path.endsWith('.ts')) yield path
  }
}

async function sh(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn(args, { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1', ...env } })
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, code }
}

test('ISC-3: package.json declares no runtime dependencies and no source file imports one', () => {
  expect('dependencies' in pkg).toBe(false)
  for (const file of sources(join(root, 'src'))) {
    const specifiers = [...readFileSync(file, 'utf8').matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)].map((match) => match[1]!)
    for (const specifier of specifiers) expect(specifier.startsWith('.') || specifier.startsWith('node:') || specifier.startsWith('bun:')).toBe(true)
  }
})

test('ISC-7: check-publish finds no home path, user name, e-mail address or local-network address under harness/', async () => {
  const run = await sh([process.execPath, join(root, 'scripts', 'check-publish.ts')])
  expect(run.stdout).toContain('nothing to remove')
  expect(run.code).toBe(0)
})

test('ISC-160: every command in the README starts, and every flag and subcommand it names exists', async () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  const lines = [...readme.matchAll(/```sh\n([\s\S]*?)```/g)].flatMap((block) => block[1]!.split('\n')).map((line) => line.replace(/\s+#.*$/, '').trim()).filter(Boolean)
  expect(lines.length).toBeGreaterThan(4)
  const help = (await sh([BIN, '--help'])).stdout
  const home = mkdtempSync(join(tmpdir(), 'asterow-readme-'))
  try {
    for (const line of lines) {
      if (/^(bin\/)?(asterow|hyperal)\b/.test(line)) {
        for (const flag of line.match(/--[a-z-]+/g) ?? []) expect(help).toContain(flag)
        if (/^bin\/(asterow|hyperal) (--version|--help)$/.test(line)) {
          const run = await sh([join(root, line.split(' ')[0]!), ...line.split(' ').slice(1)], { ASTEROW_HOME: home })
          expect(run.code).toBe(0)
        }
      } else expect(line).toMatch(/^bun (test|run typecheck|scripts\/drive\.ts|scripts\/make-banner\.ts --check|scripts\/make-brand\.ts --check)$/)
    }
    for (const word of readme.match(/`(doctor|sessions|models|diff)`/g) ?? []) expect(help).toContain(word.replaceAll('`', ''))
    const run = await sh([BIN, 'sessions'], { ASTEROW_HOME: home })
    expect(run.code).toBe(0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('ISC-4: THIRD_PARTY.md carries an MIT copyright line for each of OpenCode, OpenClaw and Pi', () => {
  const text = readFileSync(join(root, 'THIRD_PARTY.md'), 'utf8')
  for (const line of [/MIT, Copyright \(c\) 2025 opencode/, /MIT, Copyright \(c\) 2026 OpenClaw Foundation/, /MIT, Copyright \(c\) Mario Zechner/]) expect(text).toMatch(line)
  expect(text).toContain('Permission is hereby granted, free of charge')
})
