import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { classifyCommand } from '../src/exec/classify.ts'
import { decide } from '../src/permission/policy.ts'
import type { Mode, PolicyState } from '../src/types.ts'

// planted: files named like options beside an ordinary one. clean: no such files, a link that leads outside, and a dot file.
let top: string
let planted: string
let clean: string
let outside: string

beforeAll(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), 'asterow-expansion-')))
  planted = join(top, 'planted')
  clean = join(top, 'clean')
  outside = join(top, 'outside')
  for (const dir of [planted, clean, outside, join(clean, 'src')]) mkdirSync(dir)
  for (const name of ['--pre=echo', '-delete', 'a.txt']) writeFileSync(join(planted, name), 'hello\n')
  for (const name of ['a.txt', 'src/b.ts', '.envrc', '.prettierrc']) writeFileSync(join(clean, name), 'hello\n')
  writeFileSync(join(outside, 'private.txt'), 'outside\n')
  symlinkSync(outside, join(clean, 'link'))
})

afterAll(() => {
  rmSync(top, { recursive: true, force: true })
})

function stateIn(mode: Mode): PolicyState {
  return { mode, interactive: true, allow: [], deny: [], grants: new Set() }
}

function verdict(command: string, ws: string, mode: Mode) {
  const { risk, grantKey } = classifyCommand(command, ws)
  return decide({ kind: 'bash', tool: 'bash', target: command, preview: command, risk, grantKey }, stateIn(mode))
}

const safe = (command: string, ws: string) => classifyCommand(command, ws).readOnly

test('ISC-214: beside files named --pre=echo and -delete, rg hello *, find . *, sort * and git diff * ask in ask mode and plan mode refuses them', () => {
  for (const command of ['rg hello *', 'find . *', 'sort *', 'git diff *']) {
    expect({ command, ...classifyCommand(command, planted) }).toMatchObject({ command, risk: 'normal', readOnly: false })
    expect({ command, action: verdict(command, planted, 'ask').action }).toEqual({ command, action: 'ask' })
    expect({ command, action: verdict(command, planted, 'edits').action }).toEqual({ command, action: 'ask' })
    const plan = verdict(command, planted, 'plan')
    expect({ command, action: plan.action }).toEqual({ command, action: 'deny' })
    if (plan.action === 'deny') expect(plan.reason).toContain('Plan mode is read-only')
  }
})

test('ISC-214: an unquoted glob that could expand to a name starting with - is never read-only where the program still reads options', () => {
  const commands = [
    'grep hello *',
    'cat *',
    'ls *',
    'head -n 1 ?.txt',
    'wc -l *.txt',
    'cat [a-]*',
    'git log *',
    'git show HEAD *',
    'find . -de*',
    'find . -- *',
    'rg --p?e=echo hello a.txt',
    'grep --inc*=*.txt -r hello .',
    'rg -g*.txt hello',
    'echo *',
    'echo -- *',
    'tree *',
    'grep -e -- *',
    'git log -p -- *',
    'cat a.txt | grep hello *',
  ]
  for (const command of commands) {
    for (const ws of [planted, clean]) expect({ command, ws: basename(ws), safe: safe(command, ws) }).toEqual({ command, ws: basename(ws), safe: false })
    expect({ command, action: verdict(command, planted, 'plan').action }).toEqual({ command, action: 'deny' })
  }
  for (const command of ['uniq *', 'uniq src/*.ts', 'uniq -c ./*', 'uniq a.txt -b', 'uniq -- a.txt -b', 'uniq a.txt out.txt']) {
    expect({ command, safe: safe(command, clean) }).toEqual({ command, safe: false })
  }
  for (const command of ['uniq a.txt', 'uniq -c a.txt', 'uniq -- a.txt']) expect({ command, safe: safe(command, clean) }).toEqual({ command, safe: true })
})

test('ISC-214: a glob that cannot start with -, one after a -- that ends the options, and a quoted glob stay read-only', () => {
  const commands = [
    'ls ./*',
    'ls src/*',
    'cat ./*.txt',
    'cat -- *',
    'rg hello -- *',
    'grep -n hello -- *',
    'git diff -- *',
    'git log --oneline -- ./*',
    'wc -l a.txt -- *',
    'find . -name "*.txt"',
    "find . -name '*'",
    'find ./* -type f',
    'grep -rn hello --include="*.txt" .',
    'grep --include=*.txt -r hello .',
    'echo "*"',
    "cat 'a'*",
  ]
  for (const command of commands) {
    expect({ command, ...classifyCommand(command, planted) }).toEqual({ command, risk: 'safe', grantKey: null, readOnly: true })
  }
  expect(safe('find . -name *', planted)).toBe(false)
  expect(safe('[ -f a.txt ] && echo yes', planted)).toBe(false)
  expect(classifyCommand('[ -f a.txt ] && echo yes', planted).risk).toBe('normal')
})

test('ISC-214: a secret read still asks in every mode when a glob could make it more than a read or a path leads out, and is not read-only then', () => {
  writeFileSync(join(clean, 'key.pem'), 'x\n')
  try {
    for (const command of ['cat *.pem', 'cat *.pem -- x', 'cat *', 'cat key.pem l*/private.txt', 'cat key.pem link/../x', 'grep -f/etc/hosts x key.pem']) {
      expect({ command, ...classifyCommand(command, clean) }).toEqual({ command, risk: 'secret', grantKey: null, readOnly: false })
      for (const mode of ['ask', 'edits', 'plan', 'auto'] as const) expect({ command, mode, action: verdict(command, clean, mode).action }).toEqual({ command, mode, action: 'ask' })
    }
    expect(classifyCommand('cat ./*.pem', clean)).toEqual({ risk: 'secret', grantKey: null, readOnly: true })
  } finally {
    rmSync(join(clean, 'key.pem'))
  }
})

test('ISC-215: a value glued to a short option, a .. after a link, and a glob that matches through a link or matches .. are checked where they really lead', () => {
  const name = basename(outside)
  const out = [
    'grep -f/etc/hosts a.txt',
    `grep -f${outside}/private.txt a.txt`,
    'grep -f../outside/private.txt a.txt',
    'rg -f~/x hello',
    'head -c10 -n1/etc/hosts',
    `cat link/../${name}/private.txt`,
    `cat link/../../${basename(top)}/${name}/private.txt`,
    'cat ./l*/private.txt',
    'cat ./li?k/*',
    'cat ./[l]ink/private.txt',
    'cat ./.*/x',
    'cat a=~/x',
    'grep --file=../outside/private.txt a.txt',
  ]
  for (const command of out) {
    expect({ command, ...classifyCommand(command, clean) }).toMatchObject({ command, risk: 'normal', readOnly: false })
    expect({ command, action: verdict(command, clean, 'plan').action }).toEqual({ command, action: 'deny' })
  }
  for (const command of ['ls .*', 'ls ./.*']) {
    expect({ command, ...classifyCommand(command, planted) }).toMatchObject({ command, risk: 'normal', readOnly: false })
    expect({ command, ...classifyCommand(command, clean) }).toMatchObject({ command, risk: 'secret', readOnly: false })
  }
  for (const command of ['grep -rS hello .', 'grep -R hello .', 'rg -L hello .', 'rg --follow hello', 'find -L . -name x', 'find . -follow', 'tree -l', 'du -L .', 'ls -RL']) {
    expect({ command, safe: safe(command, clean) }).toEqual({ command, safe: false })
  }
  for (const command of ['grep -f.envrc a.txt', 'cat .envrc', 'cat ./.e*', 'head -n1 .envrc']) {
    expect({ command, risk: classifyCommand(command, clean).risk }).toEqual({ command, risk: 'secret' })
  }
  for (const command of ['head -n5 a.txt', 'cut -d/ -f1 a.txt', 'sort -t/ -k2 a.txt', 'git log --since=1/1/2020', 'ls -la', 'cat .p*', 'git log -n5 --format=%h/%s', 'tail -n+2 a.txt', 'git log -S/api/v1', 'grep -e/x/ a.txt', 'grep -r hello .', 'ls -R', 'ls -L src', 'du -sh .']) {
    expect({ command, safe: safe(command, clean) }).toEqual({ command, safe: true })
  }
})

test('ISC-216: an abbreviated, valued or clustered form of an option that writes or runs a program never makes a command read-only', () => {
  const commands = [
    'sort --out=x a.txt',
    'sort --outp x a.txt',
    'sort --compress-prog=sh a.txt',
    'git grep --open-files=echo hello',
    'git grep --op=echo hello',
    'git grep --open-files-in-pager=echo hello',
    'git grep -iOecho hello',
    'git diff --outp=x',
    'git log --ext=x',
    'file -bC -m magic',
    'file --compile -m magic',
    'tree -R',
    'tree -aR -L 2',
    'tree --out=x',
    'rg --pre=x hello',
    'rg --pre x hello',
    'rg --hostname-bin=x hello',
    'date --se=x',
  ]
  for (const command of commands) expect({ command, safe: safe(command, clean) }).toEqual({ command, safe: false })
  for (const command of ['sort -r a.txt', 'sort --reverse a.txt', 'git grep -i hello', 'git log --oneline', 'git log --no-ext-diff', 'file -b a.txt', 'tree -a', 'git diff --stat', 'date -u']) {
    expect({ command, safe: safe(command, clean) }).toEqual({ command, safe: true })
  }
})

test('ISC-217: a glob, brace list or substitution that could become an option of rm, chmod, chown or chgrp, or the program, or git\'s clean, is danger', () => {
  const commands = [
    'rm *',
    'rm -i *.o',
    'rm -v ?.o',
    'chmod 644 *',
    'chown me *',
    'chgrp staff *',
    '/bin/r? -rf build',
    '/bin/[r]m -rf build',
    'env /bin/r? -rf build',
    'ls | xargs /bin/r? -rf',
    'timeout 5 /bin/r? -rf build',
    'find . -exec /bin/r? -rf {} \\;',
    'git cl*',
    'git -C . cl?an -fd',
    'bash -c "rm *"',
    'rm {-rf,x} build',
    'X=-rf; rm $X build',
    'chmod $MODE -- x',
    '/bin/{rm,true} -rf build',
    'git $(echo clean) -fdx',
    'git {cl,x}ean -n',
    'env -u HOME /bin/r? -rf build',
    'timeout -s KILL 5 /bin/r? -rf build',
    'exec -a name /bin/r? -rf build',
    'ls | xargs -I {} /bin/r? -rf {}',
    'stdbuf -o L /bin/r? -rf build',
    'env -u X $CMD -rf build',
    'git --git-dir .git cl* -fdx',
    'git --work-tree . cl* -fdx',
    'git --namespace x cl* -fdx',
    'git -p cl* -fdx',
  ]
  const modes: Mode[] = ['ask', 'edits', 'plan', 'auto']
  for (const command of commands) {
    expect({ command, ...classifyCommand(command, clean) }).toEqual({ command, risk: 'danger', grantKey: null, readOnly: false })
    for (const mode of modes) expect({ command, mode, action: verdict(command, clean, mode).action }).toEqual({ command, mode, action: mode === 'plan' ? 'deny' : 'ask' })
  }
  for (const command of ['rm -- *', 'rm ./*.o', 'rm a.txt', 'chmod +x ./*.sh', 'chmod 644 -- *', 'git log *', 'git diff -- *', '[ -f a.txt ] && echo yes', 'find . -name "*.o" -exec rm {} \\;', 'rm -- $X', 'rm x{a,b}', 'rm a.{o,tmp}', 'git log $X', 'echo {a,b}']) {
    expect({ command, risk: classifyCommand(command, clean).risk }).not.toEqual({ command, risk: 'danger' })
  }
})

test('ISC-218: the danger check reads a command line as bash does: a comment, a heredoc body, a function or a case branch hides nothing, and env -S and xargs count', () => {
  const commands = [
    "echo hi # don't\nrm -rf build",
    "cat <<END\n'\nEND\nrm -rf build",
    "cat <<-'END'\n\t'\n\tEND\nrm -rf build",
    'f() { rm -rf build; }; f',
    'function f { rm -rf build; }',
    'case x in x) rm -rf build;; esac',
    'env -S"rm -rf build"',
    'env --split-string="rm -rf build"',
    'ls | xargs rm',
    'find . -print0 | xargs -0 rm',
    'ls | xargs -I {} chmod 644 {}',
    'bash <<END\nls\nEND',
  ]
  for (const command of commands) expect({ command, risk: classifyCommand(command, clean).risk }).toEqual({ command, risk: 'danger' })
  for (const command of ['cat <<END\nrm -rf build\nEND', 'echo "a # b" # rm -rf build', 'ls | xargs rm --', 'ls | xargs -I {} rm -- {}', 'grep -rn "x)" src', 'env -i ls']) {
    expect({ command, risk: classifyCommand(command, clean).risk }).not.toEqual({ command, risk: 'danger' })
  }
  expect(classifyCommand('ls # a comment', clean)).toEqual({ risk: 'safe', grantKey: null, readOnly: true })
})

test('ISC-219: classifying a command line of a few kilobytes takes well under a second, and a glob too long or too wide to check asks', () => {
  const long = 'a/'.repeat(2000) + 'a'
  const inputs = [
    `cat ${long}`,
    `cat --x=${long}`,
    `cat "[[:${'['.repeat(1800)}"`,
    `cat '${'[a'.repeat(1800)}'`,
    `cat ./${'*a'.repeat(1000)}b`,
    `grep -e x ${'-'.repeat(300)}`,
    `find . -name '${'*a'.repeat(1500)}'`,
  ]
  for (const command of inputs) {
    const started = performance.now()
    classifyCommand(command, clean)
    expect({ command: command.slice(0, 40), fast: performance.now() - started < 500 }).toEqual({ command: command.slice(0, 40), fast: true })
  }
  expect(classifyCommand(`cat './${'*'.repeat(1100)}'`, clean)).toEqual({ risk: 'secret', grantKey: null, readOnly: false })
  expect(classifyCommand(`ls -${'x'.repeat(300)}`, clean).readOnly).toBe(false)
  const wide = join(top, 'wide')
  mkdirSync(wide)
  for (let i = 0; i <= 5000; i++) writeFileSync(join(wide, `f${i}`), '')
  expect(classifyCommand('cat ./*', wide)).toEqual({ risk: 'secret', grantKey: null, readOnly: false })
  expect(classifyCommand('cat ./f1*', wide)).toEqual({ risk: 'safe', grantKey: null, readOnly: true })
})
