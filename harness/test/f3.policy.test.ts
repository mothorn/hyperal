import { expect, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { classifyCommand, isOpaque, splitCommand } from '../src/exec/classify.ts'
import { addGrant, decide } from '../src/permission/policy.ts'
import type { Mode, PermissionRequest, PolicyState } from '../src/types.ts'

const ws = realpathSync(tmpdir())
const MODES: Mode[] = ['ask', 'edits', 'plan', 'auto']

function state(mode: Mode, extra: Partial<PolicyState> = {}): PolicyState {
  return { mode, interactive: true, allow: [], deny: [], grants: new Set(), ...extra }
}

function bash(command: string): PermissionRequest {
  const { risk, grantKey } = classifyCommand(command, ws)
  return { kind: 'bash', tool: 'bash', target: command, preview: command, risk, grantKey }
}

const edit = (target: string): PermissionRequest => ({ kind: 'edit', tool: 'edit', target, preview: '', risk: 'normal', grantKey: 'edit' })
const read = (target: string, secret = false): PermissionRequest => ({
  kind: 'read',
  tool: 'read',
  target,
  preview: '',
  risk: secret ? 'secret' : 'safe',
  grantKey: null,
})
const action = (req: PermissionRequest, s: PolicyState) => decide(req, s).action

test('ISC-76: in edits mode file edits run without asking while a command that is not read-only still asks', () => {
  const s = state('edits')
  expect(decide(edit('src/a.ts'), s)).toEqual({ action: 'allow' })
  expect(decide({ ...edit('src/new.ts'), tool: 'write' }, s)).toEqual({ action: 'allow' })
  expect(decide(bash('bun test'), s)).toEqual({ action: 'ask' })
  expect(decide(bash('mkdir out'), s)).toEqual({ action: 'ask' })
  expect(decide(bash('git status'), s)).toEqual({ action: 'allow' })
  expect(decide(edit('src/a.ts'), state('ask'))).toEqual({ action: 'ask' })
  expect(decide(edit('src/a.ts'), state('auto'))).toEqual({ action: 'allow' })
})

test('ISC-77: in plan mode every edit, write or command that is not read-only is refused as read-only', () => {
  const s = state('plan', { allow: ['edit:*', 'bash:*'], grants: new Set(['edit', 'bash:bun test', 'bash:mkdir']) })
  const refused = [edit('src/a.ts'), { ...edit('src/new.ts'), tool: 'write' }, bash('bun test'), bash('mkdir out'), bash('touch x'), bash('git commit -m x'), { ...bash('rm -rf out'), risk: 'danger' as const, grantKey: null }]
  for (const req of refused) {
    const verdict = decide(req, s)
    expect({ target: req.target, action: verdict.action }).toEqual({ target: req.target, action: 'deny' })
    expect(verdict.action === 'deny' && verdict.reason).toMatch(/read-only/)
  }
  expect(decide(bash('git diff'), s)).toEqual({ action: 'allow' })
  expect(decide(bash('ls src'), s)).toEqual({ action: 'allow' })
  expect(decide(read('src/a.ts'), s)).toEqual({ action: 'allow' })
})

test('ISC-82: answering always stores the grant, and the same command prefix then runs again without asking', () => {
  const s = state('ask')
  const first = bash('bun test src/a.test.ts')
  expect(decide(first, s)).toEqual({ action: 'ask' })
  addGrant(s, first)
  expect(decide(bash('bun test src/other.test.ts'), s)).toEqual({ action: 'allow' })
  expect(decide(bash('bun run build'), s)).toEqual({ action: 'ask' })
  expect(decide(bash('bun test; node evil.js'), s)).toEqual({ action: 'ask' })
  expect(decide(bash('bun test && rm -rf build'), s)).toEqual({ action: 'ask' })
  expect(decide(bash('bun test $(echo x)'), s)).toEqual({ action: 'ask' })

  const compound = bash('cd src && bun run build')
  expect(decide(compound, s)).toEqual({ action: 'ask' })
  addGrant(s, compound)
  expect(decide(bash('cd lib && bun run build'), s)).toEqual({ action: 'allow' })
  expect(decide(bash('cd lib && node evil.js'), s)).toEqual({ action: 'ask' })

  const file = edit('src/a.ts')
  expect(decide(file, s)).toEqual({ action: 'ask' })
  addGrant(s, file)
  expect(decide(edit('src/b.ts'), s)).toEqual({ action: 'allow' })

  const none = bash('python3 -c "print(1)"')
  expect(none.grantKey).toBeNull()
  addGrant(s, none)
  expect([...s.grants].sort()).toEqual(['bash:bun run', 'bash:bun test', 'bash:cd', 'edit'])
})

test('ISC-84: an allow rule lets a matching command run without asking, and a rule for one command never covers the rest of a line', () => {
  const s = state('ask', { allow: ['bash:bun test*', 'edit:src/*', 'read:.env.local'] })
  expect(decide(bash('bun test'), s)).toEqual({ action: 'allow' })
  expect(decide(bash('bun test src/a.test.ts --timeout 5000'), s)).toEqual({ action: 'allow' })
  expect(decide(bash('bun run build'), s)).toEqual({ action: 'ask' })
  expect(decide(bash('bun testing'), s)).toEqual({ action: 'allow' })
  expect(decide(bash('bun test && node evil.js'), s)).toEqual({ action: 'ask' })
  expect(decide(bash('bun test; node evil.js'), s)).toEqual({ action: 'ask' })
  expect(decide(bash('bun test | node evil.js'), s)).toEqual({ action: 'ask' })
  expect(decide(bash('bun test $(node evil.js)'), s)).toEqual({ action: 'ask' })
  expect(decide(bash('bun test `node evil.js`'), s)).toEqual({ action: 'ask' })
  expect(decide(bash('bun test\nnode evil.js'), s)).toEqual({ action: 'ask' })
  expect(decide(bash('bun test && bun test src/b.test.ts'), s)).toEqual({ action: 'allow' })
  expect(decide(edit('src/deep/a.ts'), s)).toEqual({ action: 'allow' })
  expect(decide(edit('lib/a.ts'), s)).toEqual({ action: 'ask' })
  expect(decide(read('.env.local', true), s)).toEqual({ action: 'allow' })
  expect(decide(read('.env', true), s)).toEqual({ action: 'ask' })
  expect(decide(bash('rm -rf build'), state('ask', { allow: ['bash:rm*'] }))).toEqual({ action: 'ask' })
  expect(decide(bash('bun test (x)'), state('ask', { allow: ['bash:bun test (x)'] }))).toEqual({ action: 'allow' })
})

test('ISC-85: a deny rule wins over an allow rule, a grant, a safe command and auto mode', () => {
  const auto = state('auto', { allow: ['bash:*', 'edit:*'], deny: ['bash:rm*', 'bash:git push*', 'bash:cat .env*', 'edit:*.lock'] })
  const refused = [bash('rm file.txt'), bash('git push origin main'), bash('cd x && git push'), bash('ls && rm a'), bash('cat .env.example'), edit('bun.lock')]
  for (const req of refused) {
    const verdict = decide(req, auto)
    expect({ target: req.target, action: verdict.action }).toEqual({ target: req.target, action: 'deny' })
    expect(verdict.action === 'deny' && verdict.reason).toMatch(/deny rule/)
  }
  expect(decide(bash('bun test'), auto)).toEqual({ action: 'allow' })
  expect(decide(edit('src/a.ts'), auto)).toEqual({ action: 'allow' })

  const granted = state('edits', { allow: ['edit:*'], deny: ['edit:src/secret/*'], grants: new Set(['edit']) })
  expect(action(edit('src/secret/a.ts'), granted)).toBe('deny')
  expect(action(edit('src/a.ts'), granted)).toBe('allow')
  expect(action(read('notes.md'), state('auto', { deny: ['read:*.md'] }))).toBe('deny')
  expect(action(bash('rm -rf build'), state('ask', { deny: ['bash:rm*'] }))).toBe('deny')
})

test('ISC-86: in headless mode a call that would ask is refused with a result naming the flag that would allow it', () => {
  const headless = (mode: Mode): PolicyState => state(mode, { interactive: false })
  const reason = (req: PermissionRequest, s: PolicyState): string => {
    const verdict = decide(req, s)
    expect(verdict.action).toBe('deny')
    return verdict.action === 'deny' ? verdict.reason : ''
  }
  const editReason = reason(edit('src/a.ts'), headless('ask'))
  expect(editReason).toContain('--mode edits')
  expect(editReason).toContain('--mode auto')
  expect(editReason).toContain('config.json')
  expect(editReason).toContain('edit:src/a.ts')

  const commandReason = reason(bash('bun test src/a.test.ts'), headless('edits'))
  expect(commandReason).toContain('--mode auto')
  expect(commandReason).toContain('bash:bun test*')

  expect(reason(bash('bun -e "1"'), headless('ask'))).toContain('--mode auto')
  expect(reason(bash('rm -rf build'), headless('auto'))).toMatch(/person has to approve/)
  expect(reason(read('.env', true), headless('auto'))).toContain('read:.env')

  expect(decide(edit('src/a.ts'), headless('edits'))).toEqual({ action: 'allow' })
  expect(decide(bash('bun test'), headless('auto'))).toEqual({ action: 'allow' })
  expect(decide(bash('git status'), headless('ask'))).toEqual({ action: 'allow' })
  expect(decide(bash('bun test'), state('ask', { interactive: false, allow: ['bash:bun test*'] }))).toEqual({ action: 'allow' })
  expect(reason(bash('bun test'), headless('plan'))).toMatch(/read-only/)
})

test('ISC-87: reading a file whose name marks it as a secret asks first in every mode, and an ordinary read does not', () => {
  for (const mode of MODES) {
    const s = state(mode, { allow: ['edit:*', 'bash:*'], grants: new Set(['edit', 'bash:cat']) })
    expect({ mode, action: action(read('.env', true), s) }).toEqual({ mode, action: 'ask' })
    expect({ mode, action: action(read('src/a.ts'), s) }).toEqual({ mode, action: 'allow' })
  }
  expect(action(read('.env', true), state('auto', { interactive: false }))).toBe('deny')
})

test('ISC-84: command lines are split on operators outside quotes, and substitution is opaque', () => {
  expect(splitCommand('cd a && bun test | tail -5; echo "x && y"\nls')).toEqual(['cd a', 'bun test', 'tail -5', 'echo "x && y"', 'ls'])
  expect(splitCommand('bun test 2>&1 | tail')).toEqual(['bun test 2>&1', 'tail'])
  expect(isOpaque('bun test $(ls)')).toBe(true)
  expect(isOpaque('bun test `ls`')).toBe(true)
  expect(isOpaque('diff <(ls) x')).toBe(true)
  expect(isOpaque('bun test "a b" $HOME')).toBe(false)
})
