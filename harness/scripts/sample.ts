// The representative task: a small project with one failing test, and the scripted model that fixes it.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FixtureScript } from '../src/types.ts'

export const TASK = 'The test in src/stats.test.ts fails. Find the cause, fix it, and run the tests to prove it.'

const BUGGY = `export function average(values: number[]): number {
  if (values.length === 0) return 0
  return values.reduce((sum, value) => sum + value, 0) / (values.length - 1)
}
`

const TESTS = `import { expect, test } from 'bun:test'
import { average } from './stats.ts'

test('average of three numbers', () => {
  expect(average([2, 4, 6])).toBe(4)
})

test('average of nothing is 0', () => {
  expect(average([])).toBe(0)
})
`

function git(dir: string, ...args: string[]): void {
  const run = Bun.spawnSync(['git', '-c', 'user.name=sample', '-c', 'user.email=sample.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdout: 'ignore', stderr: 'pipe' })
  if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.stderr.toString()}`)
}

export function buildSampleRepo(dir: string): void {
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{ "name": "sample", "private": true, "type": "module" }\n')
  writeFileSync(join(dir, 'src', 'stats.ts'), BUGGY)
  writeFileSync(join(dir, 'src', 'stats.test.ts'), TESTS)
  git(dir, 'init', '-q')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'start')
}

// Search, read, a wrong edit, a failing run, the right edit, a passing run, the answer.
export function sampleScript(): FixtureScript {
  const call = (name: string, args: Record<string, unknown>) => ({ reply: { toolCalls: [{ name, arguments: args }] } })
  return {
    steps: [
      call('grep', { pattern: 'average' }),
      call('read', { file_path: 'src/stats.ts' }),
      call('edit', { file_path: 'src/stats.ts', old_string: '(values.length - 1)', new_string: '(values.length + 1)' }),
      call('bash', { command: 'bun test' }),
      call('edit', { file_path: 'src/stats.ts', old_string: '(values.length + 1)', new_string: 'values.length' }),
      call('bash', { command: 'bun test' }),
      { reply: { text: 'Fixed `average` in `src/stats.ts`: it divided by one less than the number of values. `bun test` passes now.' } },
    ],
  }
}
