// Runs the tests of one criterion: `bun harness/scripts/isc.ts ISC-12`.
// Fails when no test named "ISC-12:" exists, so a criterion can't pass on an empty filter.
import { resolve } from 'node:path'

const id = process.argv[2] ?? ''
if (!/^ISC-\d+$/.test(id)) {
  console.error('usage: bun harness/scripts/isc.ts ISC-<n>')
  process.exit(2)
}
const root = resolve(import.meta.dir, '..')
const run = Bun.spawnSync(['bun', 'test', '--timeout', '60000', '-t', `${id}:`], { cwd: root, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })
const text = run.stdout.toString() + run.stderr.toString()
const passed = Number(/^\s*(\d+) pass/m.exec(text)?.[1] ?? 0)
const failed = Number(/^\s*(\d+) fail/m.exec(text)?.[1] ?? 0)
if (run.exitCode === 0 && passed > 0 && failed === 0) {
  console.log(`${id}: ${passed} passed`)
  process.exit(0)
}
console.error(text.split('\n').slice(-40).join('\n'))
console.error(passed === 0 && failed === 0 ? `${id}: no test with this name ran` : `${id}: ${failed} failed, ${passed} passed`)
process.exit(1)
