#!/usr/bin/env node
// Every install pin, printed version and API version a guide shows must equal what the packages carry:
// the npm package version, the Python package version, and the API version the clients were generated from.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const read = (f) => readFileSync(join(root, f), 'utf8')
const npm = JSON.parse(read('typescript/package.json')).version
const py = /^version\s*=\s*"([^"]+)"/m.exec(read('python/pyproject.toml'))?.[1]
const api = /API_VERSION\s*=\s*'([^']+)'/.exec(read('typescript/src/generated/spec.ts'))?.[1] ?? /API_VERSION\s*=\s*"([^"]+)"/.exec(read('typescript/src/generated/spec.ts'))?.[1]
if (!py || !api) {
  console.error('check-pins: could not read the Python package version or the API version')
  process.exit(1)
}
if (npm !== py) {
  console.error(`check-pins: the npm package is ${npm} and the Python package is ${py}`)
  process.exit(1)
}

const FILES = ['README.md', 'typescript/README.md', 'python/README.md', 'docs/getting-started.md']
// [what it is, pattern with one capture per version, the versions the captures must equal]
// A pin is read whole, suffix and all, so `@0.2.6-rc.1` and `@0.2` are compared as written and fail.
const PIN = String.raw`(\d+(?:\.\d+)*(?:-[0-9A-Za-z.]*[0-9A-Za-z])?)`
const RULES = [
  ['npm install pin', new RegExp(String.raw`@temporalabs\/client@${PIN}`, 'g'), [npm]],
  ['Python install tag', new RegExp(String.raw`client-sdk\.git@v${PIN}`, 'g'), [py]],
  ['Python tag to keep', new RegExp('`@v' + PIN + '` tag', 'g'), [py]],
  ['printed API version (Node)', /API_VERSION\)\)"\s+# prints (\d+\.\d+\.\d+)/g, [api]],
  ['printed versions (Python)', /# prints (\d+\.\d+\.\d+) (\d+\.\d+\.\d+)/g, [py, api]],
  ['the API this release speaks', /speaks API `(\d+\.\d+\.\d+)`/g, [api]],
]

const wrong = []
const seen = new Map(RULES.map(([what]) => [what, 0]))
for (const file of FILES) {
  const text = read(file)
  for (const [what, re, want] of RULES) {
    for (const m of text.matchAll(re)) {
      seen.set(what, seen.get(what) + 1)
      want.forEach((w, i) => {
        if (m[i + 1] !== w) wrong.push(`${file}: ${what} says ${m[i + 1]}, expected ${w}`)
      })
    }
  }
}
for (const [what, n] of seen) if (n === 0) wrong.push(`no "${what}" found in any guide: the pattern or the guides changed`)
if (wrong.length) {
  console.error(`check-pins:\n  ${wrong.join('\n  ')}`)
  process.exit(1)
}
console.log(`check-pins: ${[...seen.values()].reduce((a, b) => a + b, 0)} pins and printed versions equal npm ${npm}, Python ${py}, API ${api}`)
