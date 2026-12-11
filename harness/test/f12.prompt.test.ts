import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { BIN, scratchProject, startPty, type Pty } from '../scripts/pty.ts'
import { COMMANDS, commandChoices, findCommand, runSlash, type SlashActions } from '../src/app/slash.ts'
import { historyFile, loadHistory, saveHistory } from '../src/session/history.ts'
import type { FixtureScript, FixtureStep } from '../src/types.ts'
import { createEditor, layoutDraft } from '../src/ui/editor.ts'
import { createDecoder, type Key } from '../src/ui/keys.ts'
import { createRenderer } from '../src/ui/render.ts'

// These drive the real CLI in a pseudo-terminal, so each gets more than the default 5 seconds.
setDefaultTimeout(30_000)

const cleanup: (() => Promise<unknown> | void)[] = []
afterEach(async () => {
  for (const done of cleanup.splice(0)) await done()
})

const call = (name: string, args: Record<string, unknown>): FixtureStep => ({ reply: { toolCalls: [{ name, arguments: args }] } })
const say = (text: string): FixtureStep => ({ reply: { text } })
const decode = (...chunks: string[]): Key[] => {
  const decoder = createDecoder()
  const keys = chunks.flatMap((chunk) => decoder.feed(chunk))
  return [...keys, ...decoder.flush()]
}

interface Session {
  pty: Pty
  repo: string
  home: string
  log: string
  requests(): { messages: { role: string; content: string }[] }[]
}

async function open(fixture: FixtureScript, opts: { cols?: number; rows?: number; args?: string[]; repo?: string; home?: string } = {}): Promise<Session> {
  const project = scratchProject(fixture)
  const repo = opts.repo ?? project.repo
  const home = opts.home ?? project.home
  const log = join(dirname(project.repo), 'requests.jsonl')
  const pty = await startPty({ cwd: repo, env: { ...project.env, ASTEROW_HOME: home, ASTEROW_FIXTURE_LOG: log }, cols: opts.cols ?? 80, rows: opts.rows ?? 24, args: ['--no-sandbox', ...(opts.args ?? [])] })
  cleanup.push(async () => {
    await pty.close()
    rmSync(dirname(project.repo), { recursive: true, force: true })
  })
  await pty.waitFor((text) => text.includes('Ask anything') || text.includes('Sessions in this folder'), 10_000, 'the prompt')
  await pty.idle()
  const requests = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])
  return { pty, repo, home, log, requests }
}

const lastUser = (session: Session): string => {
  const sent = session.requests()
  const messages = sent[sent.length - 1]?.messages ?? []
  return [...messages].reverse().find((message) => message.role === 'user')?.content ?? ''
}

const live = (pty: Pty): string => {
  const rows = pty.screen()
  const rule = rows.findLastIndex((row) => /^[─-]{8,}$/.test(row.trim()))
  return rows.slice(rule + 1).join('\n')
}

// ---------- ISC-196 ----------

test('ISC-196: the picker, /help and the dispatcher read one command table', async () => {
  expect(commandChoices('/')!.choices.map((choice) => choice.value)).toEqual(COMMANDS.map((command) => command.name))
  expect(commandChoices('/mo')!.choices.map((choice) => choice.value).slice(0, 2)).toEqual(['/mode', '/model'])
  expect(commandChoices('/mode e')).toEqual({ argument: true, choices: [{ value: '/mode edits', label: 'edits' }] })
  expect(commandChoices('hello')).toBe(null)
  const calls: string[] = []
  const spy = new Proxy({} as SlashActions, { get: (_, name) => async (arg?: string) => void calls.push(`${String(name)}:${arg ?? ''}`) })
  for (const command of COMMANDS) {
    for (const name of [command.name, ...(command.aliases ?? [])]) {
      calls.length = 0
      const ran = await runSlash(spy, `${name} x`)
      expect(ran).toBe(command.name === '/exit' ? 'exit' : 'ran')
      if (command.name !== '/exit') expect(calls).toEqual([`${command.name.slice(1)}:${['/help', '/diff', '/undo', '/compact', '/status', '/clear'].includes(command.name) ? '' : 'x'}`])
    }
  }
  expect(await runSlash(spy, '/bogus')).toBe('unknown')
  expect(findCommand('/QUIT')?.name).toBe('/exit')
  const help = createRenderer({ write: () => {}, color: false, width: 80, live: false }).help(COMMANDS.map((command) => ({ name: command.name, args: command.args, summary: command.summary })))
  for (const command of COMMANDS) expect(help).toContain(command.summary)
})

test('ISC-196: in a terminal, / opens the picker, typing narrows it, Tab completes, Enter runs and Esc closes', async () => {
  const session = await open({ steps: [] })
  const { pty } = session
  await pty.send('/')
  await pty.waitFor(() => live(pty).includes('/help') && live(pty).includes('list the commands'), 5000, 'the picker')
  await pty.send('st')
  await pty.waitFor(() => live(pty).includes('/status') && !live(pty).includes('/help'), 5000, 'the picker narrowed')
  await pty.send('\x1b')
  await pty.waitFor(() => !live(pty).includes('the model, the mode'), 5000, 'the picker closed')
  await pty.send('\x15/mo\t')
  await pty.waitFor(() => live(pty).includes('/mode ') && live(pty).includes('edits'), 5000, 'the mode choices')
  await pty.send('\x1b[B\r')
  await pty.waitFor((text) => text.includes('edits · sandbox'), 5000, 'the mode switched')
  await pty.send('/stat\r')
  await pty.waitFor((text) => /no session\s+started yet|context\s+used/.test(text), 5000, '/status')
})

// ---------- ISC-197 ----------

test('ISC-197: /resume picks among this folder\x27s sessions, newest first, filters by typing, and resumes the one chosen', async () => {
  const first = scratchProject({ steps: [say('First done.'), say('Second done.'), say('Elsewhere done.')] })
  const env = { ...process.env, ...first.env, NO_COLOR: '1' }
  const headless = (task: string, cwd: string) => Bun.spawnSync([BIN, '-p', task, '--no-sandbox'], { cwd, env, stdout: 'pipe', stderr: 'pipe' })
  const other = join(dirname(first.repo), 'other')
  mkdirSync(other)
  cleanup.push(() => rmSync(dirname(first.repo), { recursive: true, force: true }))
  writeFileSync(first.fixture, JSON.stringify({ steps: [say('First done.')] }))
  expect(headless('first task here', first.repo).exitCode).toBe(0)
  await Bun.sleep(1100)
  writeFileSync(first.fixture, JSON.stringify({ steps: [say('Second done.')] }))
  expect(headless('second task here', first.repo).exitCode).toBe(0)
  writeFileSync(first.fixture, JSON.stringify({ steps: [say('Elsewhere done.')] }))
  expect(headless('a task in another folder', other).exitCode).toBe(0)

  const session = await open({ steps: [say('Carrying on.')] }, { repo: first.repo, home: first.home })
  const { pty } = session
  await pty.send('/resume\r')
  await pty.waitFor(() => live(pty).includes('second task here') && live(pty).includes('first task here'), 5000, 'the session picker')
  const shown = live(pty)
  expect(shown.indexOf('second task here')).toBeLessThan(shown.indexOf('first task here'))
  expect(shown).not.toContain('another folder')
  expect(shown).toMatch(/1 prompt/)
  await pty.send('first')
  await pty.waitFor(() => !live(pty).includes('second task here'), 5000, 'the filter')
  await pty.send('\r')
  await pty.waitFor((text) => text.includes('Resumed session'), 5000, 'the resume')
  await pty.send('keep going\r')
  await pty.waitFor((text) => text.includes('Carrying on.'), 8000, 'the next reply')
  const messages = session.requests().at(-1)!.messages.map((message) => message.content)
  expect(messages).toContain('first task here')
  expect(messages).not.toContain('second task here')
  await pty.close()

  const picked = await open({ steps: [] }, { repo: first.repo, home: first.home, args: ['--resume'] })
  await picked.pty.waitFor(() => live(picked.pty).includes('Sessions in this folder'), 5000, 'the picker at start')
}, 40_000)

// ---------- ISC-198 ----------

test('ISC-198: the keys that add a newline are told apart from Enter, which sends', () => {
  expect(decode('\r')).toEqual([{ kind: 'enter' }])
  for (const chunk of ['\n', '\x1b\r', '\x1b[13;2u', '\x1b[27;2;13~']) expect(decode(chunk)).toEqual([{ kind: 'newline' }])
  expect(decode('\x1b[13u')).toEqual([{ kind: 'enter' }])
  expect(decode('\x1b[A', '\x1bOB', '\x1b[1;3D', '\x1bf', '\x1b[H', '\x1b[4~', '\x1b[3~')).toEqual([
    { kind: 'up' },
    { kind: 'down' },
    { kind: 'left', word: true },
    { kind: 'right', word: true },
    { kind: 'home' },
    { kind: 'end' },
    { kind: 'delete' },
  ])
  expect(decode('\x1b[', 'B')).toEqual([{ kind: 'down' }])
  expect(decode('\x1b')).toEqual([{ kind: 'escape' }])
  expect(decode('\x1b\x15')).toEqual([{ kind: 'escape' }, { kind: 'ctrl', name: 'u' }])
  const editor = createEditor()
  editor.insert('one\ntwo words\nthree')
  expect(editor.up()).toBe(true)
  editor.home()
  editor.right(true)
  editor.insert('!')
  expect(editor.text).toBe('one\ntwo! words\nthree')
  expect(editor.up()).toBe(true)
  expect(editor.up()).toBe(false)
  editor.end()
  expect(editor.caret).toBe(3)
  expect(layoutDraft('abcdefgh\nij', 10, 4)).toEqual({ rows: ['abcd', 'efgh', 'ij'], row: 2, col: 1 })
})

test('ISC-198: in a terminal, Ctrl-J, Alt-Enter, Shift-Enter and a backslash before Enter add lines, and Enter sends them all', async () => {
  const session = await open({ steps: [say('Got four lines.')] })
  const { pty } = session
  await pty.send('one')
  await pty.send('\n')
  await pty.send('two')
  await pty.send('\x1b\r')
  await pty.send('three')
  await pty.send('\x1b[13;2u')
  await pty.send('four\\')
  await pty.send('\r')
  await pty.send('five')
  await pty.waitFor(() => live(pty).includes('five'), 5000, 'the draft')
  expect(live(pty)).toMatch(/one[\s\S]*two[\s\S]*three[\s\S]*four[\s\S]*five/)
  await pty.send('\r')
  await pty.waitFor((text) => text.includes('Got four lines.'), 8000, 'the reply')
  expect(lastUser(session)).toBe('one\ntwo\nthree\nfour\nfive')
})

// ---------- ISC-199 ----------

test('ISC-199: a bracketed paste goes in whole without sending, and a long one shows as one token but is sent in full', async () => {
  const session = await open({ steps: [say('Read the paste.'), say('Read the short one.')] })
  const { pty } = session
  const long = Array.from({ length: 6 }, (_, i) => `pasted line ${i + 1}`).join('\n')
  await pty.send(`look at this: \x1b[200~${long}\x1b[201~`)
  await pty.waitFor(() => live(pty).includes('[Pasted text #1 +6 lines]'), 5000, 'the paste token')
  expect(session.requests()).toHaveLength(0)
  await pty.send('\r')
  await pty.waitFor((text) => text.includes('Read the paste.'), 8000, 'the reply')
  expect(lastUser(session)).toBe(`look at this: ${long}`)
  await pty.send('\x1b[200~short\r\nsecond\x1b[201~')
  await pty.waitFor(() => live(pty).includes('second'), 5000, 'the short paste')
  expect(live(pty)).not.toContain('Pasted text')
  await pty.send('\r')
  await pty.waitFor((text) => text.includes('Read the short one.'), 8000, 'the second reply')
  expect(lastUser(session)).toBe('short\nsecond')
})

// ---------- ISC-200 ----------

test('ISC-200: Up and Down step through this folder\x27s earlier prompts, kept across sessions in an owner-only file', async () => {
  const session = await open({ steps: [say('One.'), say('Two.')] })
  await session.pty.send('first prompt\r')
  await session.pty.waitFor((text) => text.includes('One.'), 8000, 'the first reply')
  await session.pty.send('second prompt\r')
  await session.pty.waitFor((text) => text.includes('Two.'), 8000, 'the second reply')
  await session.pty.close()
  const file = historyFile(session.home, session.repo)
  expect(loadHistory(file)).toEqual(['first prompt', 'second prompt'])
  expect(statSync(file).mode & 0o777).toBe(0o600)

  const again = await open({ steps: [] }, { repo: session.repo, home: session.home })
  const { pty } = again
  await pty.send('unsent draft')
  await pty.send('\x1b[A')
  await pty.waitFor(() => live(pty).includes('second prompt'), 5000, 'the newest prompt')
  await pty.send('\x1b[A')
  await pty.waitFor(() => live(pty).includes('first prompt'), 5000, 'the older prompt')
  await pty.send('\x1b[B\x1b[B')
  await pty.waitFor(() => live(pty).includes('unsent draft'), 5000, 'the draft back')
  saveHistory(file, 'second prompt')
  expect(loadHistory(file)).toEqual(['first prompt', 'second prompt'])
}, 30_000)

// ---------- ISC-201 ----------

test('ISC-201: at the prompt Ctrl-C clears a draft, and on an empty one a second Ctrl-C leaves', async () => {
  const { pty } = await open({ steps: [] })
  await pty.send('half a thought')
  await pty.waitFor(() => live(pty).includes('half a thought'), 5000, 'the draft')
  await pty.send('\x03')
  await pty.waitFor(() => live(pty).includes('Ask anything'), 5000, 'the cleared draft')
  await pty.send('\x03')
  await pty.waitFor(() => live(pty).includes('Ctrl-C again'), 5000, 'the hint')
  await pty.send('\x03')
  expect(await Promise.race([pty.exited, Bun.sleep(4000).then(() => 'still running')])).toBe(0)
})

test('ISC-201: Esc twice clears a draft and Up brings it back; Esc closes a picker without touching the draft', async () => {
  const { pty } = await open({ steps: [] })
  await pty.send('keep this')
  await pty.send('\x1b')
  await pty.waitFor(() => live(pty).includes('Esc again'), 5000, 'the first Esc')
  await pty.send('\x1b')
  await pty.waitFor(() => live(pty).includes('Ask anything'), 5000, 'the cleared draft')
  await pty.send('\x1b[A')
  await pty.waitFor(() => live(pty).includes('keep this'), 5000, 'the draft from history')
})

test('ISC-201: while a turn runs keys write the next draft, Enter queues it, and it is sent when the turn ends', async () => {
  const session = await open({ steps: [{ reply: { chunks: ['Working ', 'on ', 'it ', 'slowly.'], chunkDelayMs: 400 } }, say('Queued one answered.')] })
  const { pty } = session
  await pty.send('start something\r')
  await pty.waitFor(() => live(pty).includes('esc stops'), 5000, 'the turn running')
  await pty.send('and then this')
  await pty.waitFor(() => live(pty).includes('and then this'), 5000, 'the draft during the turn')
  await pty.send('\r')
  await pty.waitFor(() => live(pty).includes('queued'), 5000, 'the queued row')
  await pty.waitFor((text) => text.includes('Queued one answered.'), 10_000, 'the queued message sent')
  expect(lastUser(session)).toBe('and then this')
})

test('ISC-201: Esc during a turn stops it, and a queued message comes back to the draft instead of being sent', async () => {
  const session = await open({ steps: [{ stall: true } as FixtureStep] })
  const { pty } = session
  await pty.send('wait forever\r')
  await pty.waitFor(() => live(pty).includes('esc stops'), 5000, 'the turn running')
  await pty.send('next thing\r')
  await pty.waitFor(() => live(pty).includes('queued'), 5000, 'the queued row')
  await pty.send('\x1b')
  await pty.waitFor((text) => text.includes('Stopped'), 8000, 'the stop')
  await pty.waitFor(() => live(pty).includes('next thing') && !live(pty).includes('queued'), 5000, 'the draft back')
  expect(session.requests()).toHaveLength(1)
})

// ---------- ISC-202, ISC-103, ISC-166 ----------

const READ = call('read', { file_path: 'src/stats.ts' })
const EDIT = call('edit', { file_path: 'src/stats.ts', old_string: '(values.length - 1)', new_string: 'values.length' })

async function card(session: Session): Promise<void> {
  await session.pty.waitFor(() => /Allow\?/.test(session.pty.screen().join('\n')), 8000, 'the card')
}

test('ISC-202: keys typed before the card, keys in its first 300 ms, arrows and pastes never answer it', async () => {
  const session = await open({ steps: [{ reply: { chunks: ['Reading first.'], chunkDelayMs: 300, toolCalls: [{ name: 'read', arguments: { file_path: 'src/stats.ts' } }] } }, EDIT, say('Edited.')] })
  const { pty, repo } = session
  await pty.send('fix it\r')
  await pty.send('yyy')
  await card(session)
  await pty.send('y')
  await pty.send('\x1b[A\x1b[200~y\x1b[201~')
  await Bun.sleep(400)
  await pty.send('\x1b[200~y\x1b[201~\x1b[B')
  await pty.idle(150)
  expect(pty.screen().join('\n')).toContain('Allow?')
  expect(readFileSync(join(repo, 'src/stats.ts'), 'utf8')).toContain('(values.length - 1)')
  await pty.send('y')
  await pty.waitFor((text) => text.includes('Edited.'), 8000, 'the edit')
  expect(readFileSync(join(repo, 'src/stats.ts'), 'utf8')).toContain('/ values.length')
})

test('ISC-103: Esc at the card answers no at once without asking why, and the turn is stopped', async () => {
  const session = await open({ steps: [READ, EDIT, say('Never reached.')] })
  await session.pty.send('fix it\r')
  await card(session)
  await Bun.sleep(350)
  await session.pty.send('\x1b')
  await session.pty.waitFor((text) => text.includes('Stopped'), 8000, 'the stop')
  expect(session.pty.lines().join('\n')).not.toContain('What should Asterow do instead')
  expect(session.pty.lines().join('\n')).toMatch(/refused/)
})

test('ISC-103: n at the card asks what to do instead, and the reason reaches the model', async () => {
  const session = await open({ steps: [READ, EDIT, say('Understood.')] })
  await session.pty.send('fix it\r')
  await card(session)
  await Bun.sleep(350)
  await session.pty.send('n')
  await session.pty.waitFor(() => live(session.pty).includes('What should Asterow do instead'), 5000, 'the reason prompt')
  await session.pty.send('use the other file\r')
  await session.pty.waitFor((text) => text.includes('Understood.'), 8000, 'the reply')
  expect(JSON.stringify(session.requests().at(-1))).toContain('use the other file')
})

test('ISC-166: an arrow key at the card is not an answer', async () => {
  const session = await open({ steps: [READ, EDIT, say('Edited.')] })
  await session.pty.send('fix it\r')
  await card(session)
  await Bun.sleep(350)
  await session.pty.send('\x1b[A')
  await session.pty.idle(200)
  expect(session.pty.screen().join('\n')).toContain('Allow?')
  await session.pty.send('y')
  await session.pty.waitFor((text) => text.includes('Edited.'), 8000, 'the edit')
})

// ---------- ISC-203 ----------

test('ISC-203: the card shows the whole command wrapped to the terminal, and what doesn\x27t fit the height is counted and shown by d', async () => {
  const long = `mkdir -p ${Array.from({ length: 30 }, (_, i) => `part${i}`).join(' ')}`
  const lines = Array.from({ length: 40 }, (_, i) => `touch line${i}`).join('\n')
  const session = await open({ steps: [call('bash', { command: long }), call('bash', { command: lines }), say('Done here.')] }, { cols: 50, rows: 30 })
  const { pty } = session
  await pty.send('go\r')
  await card(session)
  const screen = pty.screen().join(' ').replace(/[│\s]+/g, ' ')
  expect(screen).toContain('part0')
  expect(screen).toContain('part29')
  await Bun.sleep(350)
  await pty.send('y')
  await pty.waitFor(() => pty.screen().join('\n').includes('more lines'), 8000, 'the counted rest')
  await Bun.sleep(350)
  await pty.send('d')
  await pty.waitFor((text) => text.includes('touch line39'), 5000, 'the whole command above the card')
  await pty.send('n')
  await pty.idle()
  await pty.send('\r')
  await pty.waitFor((text) => text.includes('Done here.'), 8000, 'the end')
}, 30_000)

// ---------- ISC-204 ----------

test('ISC-204: /details lists the last turn\x27s steps, /details <n> and Ctrl-O print one in full from the session file', async () => {
  const session = await open({ steps: [call('read', { file_path: 'src/stats.ts' }), call('grep', { pattern: 'average' }), say('Looked.')] })
  const { pty } = session
  await pty.send('look\r')
  await pty.waitFor((text) => text.includes('Looked.'), 8000, 'the turn')
  await pty.send('/details\r')
  await pty.waitFor((text) => /1 ● read\s+src\/stats\.ts/.test(text) && /2 ● grep/.test(text), 5000, 'the list')
  await pty.send('/details 1\r')
  await pty.waitFor((text) => text.includes('values.reduce'), 5000, 'the full read')
  await pty.send('\x0f')
  await pty.waitFor((text) => /grep average/.test(text), 5000, 'Ctrl-O')
})

// ---------- ISC-205 ----------

test('ISC-205: /model with no name picks among the models Docker Model Runner lists', async () => {
  const models = [
    { name: 'hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M', sizeBytes: 5e9, parameterSize: '9B' },
    { name: 'ai/smollm2:360M-Q4_K_M', sizeBytes: 3e8, parameterSize: '360M' },
  ]
  const session = await open({ steps: [], models }, { args: ['--model', 'hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M'] })
  const { pty } = session
  await pty.send('/model\r')
  await pty.waitFor(() => live(pty).includes('Installed models') && live(pty).includes('ai/smollm2:360M-Q4_K_M'), 5000, 'the model picker')
  await pty.send('smol\r')
  await pty.waitFor((text) => text.includes('Switched to ai/smollm2:360M-Q4_K_M'), 5000, 'the switch')
})

// ---------- ISC-206 and ISC-207 ----------

test('ISC-206: the footer shows the model, mode and context while idle, the time and how to stop while busy, and the keys while a card waits', async () => {
  const session = await open({ steps: [{ reply: { chunks: ['Thinking it through.'], chunkDelayMs: 600, toolCalls: [{ name: 'read', arguments: { file_path: 'src/stats.ts' } }] } }, EDIT, say('Fine.')] })
  const { pty } = session
  const footer = () => pty.screen().filter((row) => row.trim() !== '').pop() ?? ''
  expect(footer()).toMatch(/asterow-trace:35b-a3b-bf16 · ask/)
  await pty.send('go\r')
  await pty.waitFor(() => /working \d+ s · esc stops/.test(footer()), 5000, 'the busy footer')
  await card(session)
  await pty.waitFor(() => footer().includes('waiting for your answer'), 5000, 'the card footer')
  await Bun.sleep(350)
  await pty.send('y')
  await pty.waitFor((text) => text.includes('Fine.'), 8000, 'the end')
  await pty.waitFor(() => /ask · \d+% context/.test(footer()), 5000, 'the idle footer with context')
})

test('ISC-207: Shift-Tab steps through ask, edits and plan, never into auto', async () => {
  const { pty } = await open({ steps: [] }, { args: ['--mode', 'auto'] })
  const modes: string[] = []
  for (let i = 0; i < 4; i++) {
    await pty.send('\x1b[Z')
    await pty.idle(150)
    modes.push(/· (ask|edits|plan|auto) ·/.exec(pty.lines().filter((row) => row.includes('sandbox')).pop() ?? '')?.[1] ?? '')
  }
  expect(modes).toEqual(['ask', 'edits', 'plan', 'ask'])
})
