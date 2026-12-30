#!/usr/bin/env node
// Smoke the kernel contract after a DSH upgrade, in the three steps an owner actually walks.
//
// WHY A SCRIPT AND NOT A SELF-TEST
//
// Step 1 asks about the INSTALLED harness, not about this package: on a machine without DSH there is
// nothing to answer, and a SKIP there would mean "nobody checked" while looking green. So this check
// stays out of `npm test` and is run on purpose, once per kernel upgrade.
//
// WHAT EACH STEP PROVES, AND WHAT IT DOES NOT
//
//   1. engines.dsh accepts the running version - offline arithmetic on the declaration. It says the
//      bundle SHOULD load; only the harness says whether it did (plugin_manager list_bundles, then a
//      restart, because the tool table is fixed at boot).
//   2. The catalog still names every program on disk - a stale list is how an agent runs a program
//      that is gone.
//   3. One read-only program answers end to end - registration says nothing about whether a call
//      reaches the library. A closed library is a normal state, so that step SKIPs, like the suite does.
//
// Usage:
//   node tools/dev/smoke-kernel.mjs                      # version from `dsh --version`
//   node tools/dev/smoke-kernel.mjs --dsh-version 0.3.0-rc.1
//   node tools/dev/smoke-kernel.mjs --no-program         # steps 1-2 only
//
// Exit codes: 0 every check passed or skipped | 1 a check failed.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../../dsh/plugin.js'
import { programNames } from '../../core/channel-core.mjs'
import { libraryAnswers, libraryOrigin } from '../tests/live.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

let ok = 0
let failed = 0
let skipped = 0
const pass = (label, detail = '') => {
  ok += 1
  console.log(`  OK   ${label}${detail ? `  ${detail}` : ''}`)
}
const fail = (label, detail = '') => {
  failed += 1
  console.log(`  FAIL ${label}${detail ? `  ${detail}` : ''}`)
}
const skip = (label) => {
  skipped += 1
  console.log(`  SKIP ${label}`)
}

// --- step 1: does the declared range accept the running kernel? ------------------------------------
//
// DSH matches with SemVer and lets prereleases take part; an empty, invalid or `workspace:` range
// rejects every version. This models the comparators a plugin's range actually uses and gives up
// honestly (SKIP) on syntax it does not model, rather than guessing a verdict.

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function parseVersion(text) {
  const m = VERSION.exec(String(text).trim())
  if (m === null) return null
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] === undefined ? [] : m[4].split('.') }
}

function compareVersions(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (a.pre.length === 0 || b.pre.length === 0) {
    if (a.pre.length === b.pre.length) return 0
    return a.pre.length === 0 ? 1 : -1
  }
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) {
      const delta = +x - +y
      if (delta !== 0) return delta < 0 ? -1 : 1
    } else if (xn) return -1
    else if (yn) return 1
    else if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

const lower = (version) => ({ op: '>=', version })
/** The exclusive upper bound of a caret or tilde range: 0.4.0-0, so 0.4.0-almost does not sneak in. */
const below = (major, minor, patch) => ({ op: '<', version: { major, minor, patch, pre: [0] } })

function comparatorsFor(token) {
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(token)
  const operator = m[1] ?? '='
  const version = parseVersion(m[2])
  if (version === null) return null
  if (operator === '^') {
    const upper = version.major > 0
      ? below(version.major + 1, 0, 0)
      : version.minor > 0
        ? below(0, version.minor + 1, 0)
        : below(0, 0, version.patch + 1)
    return [lower(version), upper]
  }
  if (operator === '~') return [lower(version), below(version.major, version.minor + 1, 0)]
  return [{ op: operator, version }]
}

/** True/false when this check models the range, null when it does not. */
function satisfies(version, range) {
  const target = parseVersion(version)
  if (target === null) return null
  const text = String(range).trim()
  if (text === '' || text.startsWith('workspace:')) return false
  for (const alternative of text.split('||')) {
    const tokens = alternative.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return false
    const comparators = []
    for (const token of tokens) {
      if (token === '*' || token === 'x' || token === 'X') continue
      const expanded = comparatorsFor(token)
      if (expanded === null) return null
      comparators.push(...expanded)
    }
    const holds = comparators.every(({ op, version: bound }) => {
      const order = compareVersions(target, bound)
      if (op === '>=') return order >= 0
      if (op === '>') return order > 0
      if (op === '<=') return order <= 0
      if (op === '<') return order < 0
      return order === 0
    })
    if (holds) return true
  }
  return false
}

/** The running kernel's version: the flag, then the environment, then the CLI, then the install on disk. */
function findDshVersion() {
  const explicit = process.argv.indexOf('--dsh-version')
  if (explicit !== -1 && process.argv[explicit + 1] !== undefined) return process.argv[explicit + 1]
  if (process.env.DSH_VERSION) return process.env.DSH_VERSION
  if (process.env.APPDATA) {
    try {
      const installed = join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
      return JSON.parse(readFileSync(installed, 'utf8')).version
    } catch {
      // Not a global install; fall through to the CLI.
    }
  }
  // A .cmd shim needs a shell, and passing args through one of those is deprecated: ask cmd.exe directly.
  const printed = spawnSync('cmd.exe', ['/d', '/s', '/c', 'dsh --version'], { encoding: 'utf8' })
  const version = (printed.stdout ?? '').match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)
  return version === null ? undefined : version[0]
}

const flag = (name) => {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}
// --range asks the same question about a candidate declaration before it is written down.
const engines = flag('--range') ?? pkg.engines?.dsh
const version = findDshVersion()

console.log(`kernel smoke${version === undefined ? '' : ` (dsh ${version})`}`)

if (engines === undefined) {
  skip('package.json declares no engines.dsh; any kernel accepts this plugin')
} else if (version === undefined) {
  skip(`no DSH version found; pass --dsh-version to check ${engines}`)
} else {
  const accepted = satisfies(version, engines)
  if (accepted === null) skip(`engines.dsh "${engines}" uses a syntax this check does not model; read it by hand`)
  else if (accepted) pass(`engines.dsh "${engines}" accepts ${version}`)
  else fail(`engines.dsh "${engines}" rejects ${version}`, 'the harness reports incompatible-version and the tool never appears')
}

// --- step 2: does the catalog still name the programs that exist? -----------------------------------

const registered = []
apply({ tools: { register: (tool) => registered.push(tool) } })
const tool = registered[0]
if (tool === undefined) {
  fail('apply registers the zotero tool')
} else {
  const catalog = await tool.execute({}, {})
  const named = (catalog.text.match(/e\.g\. args:/g) ?? []).length
  const onDisk = programNames()
  const missing = onDisk.filter((name) => !catalog.text.includes(`\n${name}\n`))
  if (named === onDisk.length && missing.length === 0) pass('the catalog lists every program on disk', `${named} programs`)
  else fail('the catalog lists every program on disk', `catalog ${named}, on disk ${onDisk.length}, unnamed: ${missing.join(', ') || 'none'}`)
}

// --- step 3: does one read-only program answer end to end? -----------------------------------------

if (process.argv.includes('--no-program')) {
  skip('the program run was not requested (--no-program)')
} else if (tool === undefined) {
  skip('the program run needs the registered tool')
} else if (!(await libraryAnswers())) {
  skip(`no library answers on ${libraryOrigin()}; start Zotero and run this again`)
} else {
  // A type listing is the one read every library answers: it needs neither a query term nor a key.
  const result = await tool.execute({ program: 'zotero-read', args: ['--item-type', 'journalArticle', '--limit', '1'] }, {})
  const first = result.text.split('\n')[0]
  if (/^exit 0\b/.test(first)) pass('zotero-read answers a read-only query', first)
  else fail('zotero-read answers a read-only query', first)
}

console.log(`\n${ok} ok, ${failed} failed, ${skipped} skipped`)
process.exit(failed > 0 ? 1 : 0)
