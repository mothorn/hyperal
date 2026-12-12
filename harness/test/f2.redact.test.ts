import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runToolCalls } from '../src/agent/toolrun.ts'
import type { RunDeps } from '../src/agent/toolrun.ts'
import { defaultConfig } from '../src/config.ts'
import { createLedger } from '../src/session/ledger.ts'
import type { Entry, LoopEvent } from '../src/types.ts'
import { grepTool } from '../src/tools/grep.ts'
import { readTool } from '../src/tools/read.ts'
import { createFileTracker } from '../src/tools/tracker.ts'
import { redactSecrets } from '../src/util/redact.ts'

const alnum = (length: number, seed = 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW1xY') => seed.repeat(Math.ceil(length / seed.length)).slice(0, length)

// Built from pieces so this file holds no string a secret scanner would flag.
const TOKENS: [string, string][] = [
  ['a GitHub personal token', `gh${'p'}_${alnum(36)}`],
  ['a GitHub OAuth token', `gh${'o'}_${alnum(36)}`],
  ['a GitHub user token', `gh${'u'}_${alnum(36)}`],
  ['a GitHub server token', `gh${'s'}_${alnum(36)}`],
  ['a GitHub fine-grained token', `github${'_pat_'}${alnum(22)}_${alnum(40)}`],
  ['a Hugging Face token', `hf${'_'}${alnum(34)}`],
  ['an OpenAI key', `sk${'-'}${alnum(48)}`],
  ['an OpenAI project key', `sk${'-proj-'}${alnum(40)}_${alnum(10)}`],
  ['an Anthropic key', `sk${'-ant-'}api03-${alnum(60)}`],
  ['an AWS access key id', `AK${'IA'}${'ABCDEFGH01234567'}`],
  ['a Slack bot token', `xox${'b'}-1234567890-0987654321-${alnum(24)}`],
]

for (const [name, token] of TOKENS) {
  test(`ISC-69: ${name} is replaced by [REDACTED]`, () => {
    expect(redactSecrets(token)).toBe('[REDACTED]')
    expect(redactSecrets(`before ${token} after`)).toBe('before [REDACTED] after')
    expect(redactSecrets(`TOKEN=${token}\nnext line`)).toBe('TOKEN=[REDACTED]\nnext line')
    expect(redactSecrets(`"key": "${token}",`)).toBe('"key": "[REDACTED]",')
  })
}

test('ISC-69: every token in a text is replaced, not only the first', () => {
  const [, first] = TOKENS[0] as [string, string]
  const [, second] = TOKENS[5] as [string, string]
  expect(redactSecrets(`${first} ${second}\n${first}`)).toBe('[REDACTED] [REDACTED]\n[REDACTED]')
})

const PEM_BODY = `${alnum(64)}\n${alnum(64, 'Zz9Yy8Xx7Ww6Vv5Uu4')}\n${alnum(24)}==`

for (const kind of ['RSA PRIVATE KEY', 'PRIVATE KEY', 'OPENSSH PRIVATE KEY', 'EC PRIVATE KEY', 'ENCRYPTED PRIVATE KEY']) {
  test(`ISC-69: the ${kind} block is replaced whole`, () => {
    const block = `-----BEGIN ${kind}-----\n${PEM_BODY}\n-----END ${kind}-----`
    expect(redactSecrets(`cat key.pem\n${block}\n$ done`)).toBe('cat key.pem\n[REDACTED]\n$ done')
  })
}

test('ISC-69: a private-key block whose end was cut off loses the key material that follows its header', () => {
  const out = redactSecrets(`-----BEGIN RSA PRIVATE KEY-----\n${PEM_BODY}\n`)
  expect(out.startsWith('[REDACTED]')).toBe(true)
  expect(out).not.toContain(alnum(20))
  expect(out).not.toContain('PRIVATE KEY')
})

test('ISC-69: a public key or a certificate is not a secret and stays', () => {
  const cert = `-----BEGIN CERTIFICATE-----\n${PEM_BODY}\n-----END CERTIFICATE-----`
  const pub = `-----BEGIN PUBLIC KEY-----\n${PEM_BODY}\n-----END PUBLIC KEY-----`
  expect(redactSecrets(cert)).toBe(cert)
  expect(redactSecrets(pub)).toBe(pub)
})

test('ISC-69: ordinary text, hashes, UUIDs and look-alike names pass through unchanged', () => {
  const sha1 = 'da39a3ee5e6b4b0d3255bfef95601890afd80709'
  const sha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  const ordinary = [
    'src/tools/read.ts:41: export const readTool = {',
    `commit ${sha1}`,
    `sha256:${sha256}`,
    randomUUID(),
    'npm install sk-learn',
    'the sk-short-key-name is fine',
    'hf_short',
    'ghp_tooshort',
    'github_pat_x',
    'AKIA-not-a-key and AKIAABCDEFGH0123456 (15 chars)',
    `AKIA${'ABCDEFGH01234567'}X`,
    'xoxo hugs and kisses',
    'import { sk } from "./sk-config.ts"',
    'SELECT * FROM users WHERE id = 42;',
    '-----BEGIN-----',
    'x'.repeat(200),
    'ünïcödé 日本語 text',
    '',
  ]
  for (const text of ordinary) expect(redactSecrets(text)).toBe(text)
})

test('ISC-69: a long text with one token in the middle loses only the token', () => {
  const [, token] = TOKENS[2] as [string, string]
  const filler = 'line of ordinary output with numbers 12345 and words\n'.repeat(500)
  expect(redactSecrets(`${filler}export KEY=${token}\n${filler}`)).toBe(`${filler}export KEY=[REDACTED]\n${filler}`)
})

test('ISC-69: a token inside a tool result never reaches the session file or the model', async () => {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), 'asterow-redact-')))
  try {
    const [, hf] = TOKENS[5] as [string, string]
    const [, aws] = TOKENS[9] as [string, string]
    writeFileSync(join(ws, 'notes.txt'), `first line\nHF_TOKEN=${hf}\naws ${aws} end\n`)
    const unused = () => {
      throw new Error('not expected in this test')
    }
    const entries: Entry[] = []
    const events: LoopEvent[] = []
    const deps: RunDeps = {
      tools: new Map([['read', readTool], ['grep', grepTool]]),
      offered: ['read', 'grep'],
      config: { ...defaultConfig({}), sandbox: false },
      workspace: ws,
      store: { id: 'test', dir: join(ws, '.session'), cwd: ws, append: (entry) => void entries.push(entry), entries: () => entries },
      files: createFileTracker(),
      checkpoints: { capture: unused, recordWrite: unused, diff: unused, undo: unused, lastTurnWithChanges: unused },
      ledger: createLedger(),
      policy: { mode: 'ask', interactive: false, allow: [], deny: [], grants: new Set() },
      approver: null,
      ui: { handle: (event) => void events.push(event) },
    }
    const calls = [
      { id: 'c1', name: 'read', arguments: { file_path: 'notes.txt' } },
      { id: 'c2', name: 'grep', arguments: { pattern: 'TOKEN|aws' } },
    ]
    await runToolCalls(deps, calls, { turn: 1, step: 1, signal: new AbortController().signal }, { key: '', count: 0 })
    const stored = entries.filter((entry) => entry.type === 'tool')
    expect(stored).toHaveLength(2)
    for (const entry of stored) {
      expect(entry.content).toContain('[REDACTED]')
      expect(entry.content).not.toContain(hf)
      expect(entry.content).not.toContain(aws)
    }
    expect(JSON.stringify(entries)).not.toContain(hf)
    expect(JSON.stringify(events)).not.toContain(hf)
    expect(stored[0]?.content).toContain('first line')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})
