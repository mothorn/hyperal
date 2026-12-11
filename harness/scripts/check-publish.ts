// Scans harness/ for what must not be published: the home folder path, the account's user name, an e-mail address, a local-network address.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join, relative, resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const SKIP = new Set(['node_modules', '.evidence', '.git'])
const lan = `${['10', '0', '0'].join('.')}.`
const user = userInfo().username
const rules: { what: string; test: (line: string) => boolean }[] = [
  { what: 'the home folder path', test: (line) => line.includes(homedir()) },
  { what: 'the account user name', test: (line) => user.length > 2 && line.toLowerCase().includes(user.toLowerCase()) },
  { what: 'an e-mail address', test: (line) => /[\w.%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/.test(line) },
  { what: 'a local-network address', test: (line) => line.includes(lan) },
]

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* files(path)
    else yield path
  }
}

let hits = 0
for (const path of files(root)) {
  const bytes = readFileSync(path)
  if (bytes.includes(0)) continue
  bytes
    .toString('utf8')
    .split('\n')
    .forEach((line, i) => {
      for (const rule of rules) {
        if (!rule.test(line)) continue
        hits++
        console.log(`${relative(root, path)}:${i + 1}: ${rule.what}`)
      }
    })
}
console.log(hits === 0 ? 'check-publish: nothing to remove.' : `check-publish: ${hits} hit${hits === 1 ? '' : 's'}. Replace each with an invented value.`)
process.exit(hits === 0 ? 0 : 1)
