import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pkg from '../package.json' with { type: 'json' }
import { buildSystemPrompt } from '../src/prompt/system.ts'
import { buildTools } from '../src/tools/index.ts'
import { defaultConfig } from '../src/config.ts'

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

test('ISC-5: no folder extracted from the leaked Claude Code archive exists in the project or beside it', () => {
  for (const dir of [root, resolve(root, '..')]) {
    const extracted = readdirSync(dir).filter((name) => /^claude-code/i.test(name) && statSync(join(dir, name)).isDirectory())
    expect({ dir, extracted }).toEqual({ dir, extracted: [] })
  }
})

// OpenCode's MIT source, kept next to the project on Aarav's Mac only, so a public checkout skips this.
const OPENCODE = resolve(root, '..', 'opencode-dev.zip')

test.skipIf(!existsSync(OPENCODE))('ISC-9: no run of 12 words in the system prompt or the tool descriptions appears in OpenCode\'s prompt, tool or text files', () => {
  const runs = (text: string): string[] => {
    const words = text.toLowerCase().match(/[a-z0-9']+/g) ?? []
    return words.slice(0, Math.max(0, words.length - 11)).map((_, i) => words.slice(i, i + 12).join(' '))
  }
  const listing = Bun.spawnSync(['unzip', '-Z1', OPENCODE]).stdout.toString().split('\n')
  const theirs = listing.filter((name) => /\.txt$/.test(name) || (/\/(tool|prompt|system-prompt|session)\//.test(name) && /\.(ts|md|txt)$/.test(name)))
  expect(theirs.length).toBeGreaterThan(20)
  const seen = new Set<string>()
  for (let i = 0; i < theirs.length; i += 200) {
    const text = Bun.spawnSync(['unzip', '-p', OPENCODE, ...theirs.slice(i, i + 200)]).stdout.toString()
    for (const run of runs(text)) seen.add(run)
  }
  expect(seen.size).toBeGreaterThan(100_000)
  const env = { cwd: '/work/project', date: '2026-12-11', platform: 'macOS arm64', gitBranch: 'main', gitChanged: 0 }
  const tools = [...buildTools({ ...defaultConfig({ ASTEROW_HOME: '/nowhere' }), tools: null }).values()]
  const ours = [
    buildSystemPrompt({ model: 'some-model', env, instructions: null }),
    ...tools.flatMap((tool) => [tool.schema.description, ...Object.values(tool.schema.parameters.properties ?? {}).map((property) => String((property as { description?: string }).description ?? ''))]),
  ].join('\n')
  const shared = runs(ours).filter((run) => seen.has(run))
  expect(shared).toEqual([])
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
    for (const raw of lines) {
      // Web search setup: the key comes from the Keychain into Workbench's environment, never onto its command line.
      const line = raw.replace(/^BRAVE_API_KEY="\$\(security find-generic-password -s brave-search-api -w\)" /, '')
      if (/^security add-generic-password -a "\$USER" -s brave-search-api -w$/.test(line)) continue
      if (line === 'bun install --frozen-lockfile --cwd mcp/brave') {
        expect(existsSync(join(root, 'mcp', 'brave', 'bun.lock'))).toBe(true)
        continue
      }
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
