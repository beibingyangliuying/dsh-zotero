#!/usr/bin/env node
// Self-test for the OpenCode V2 adapter and the shared channel core.
//
// WHY THESE CHECKS
//
// The DSH side has its own self-test (plugin-selftest.mjs); this one covers the OpenCode half and
// the parts the two platforms now share. What is load-bearing here:
//
//   - the V2 registration contract: a default export with `id` and `setup`, one tool named `zotero`,
//     registered through `ctx.tool.transform`, with the V2 input schema and a `{ content }` result;
//   - the catalog and the white list behave identically to the DSH side (no arguments lists; a name
//     that is not a program - including a path - is refused and the refusal names what is available);
//   - a write call goes through `ctx.permission.assert` before it runs, a read does not, and a
//     denial propagates instead of being swallowed;
//   - the run mechanics the programs depend on: exit codes, stdout/stderr shaping, output clipping,
//     read and write timeouts, cancellation via the platform signal, and argument arrays that reach
//     the program untouched (no shell) - through a directory path carrying spaces and Chinese;
//   - the Node lookup: the OpenCode server's `process.execPath` is NOT Node, so the resolver must
//     find a real Node (env override, PATH, standard install locations) and say so when there is none.
//
// Offline by construction: every run below uses a stub program in a scratch directory or the real
// read-only catalog path; no library, no network.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import plugin from '../../opencode/plugin.js'
import {
  catalogText,
  executeToolCall,
  isWriteCall,
  looksLikeNode,
  nodeMajorFrom,
  programNames,
  resolveNode,
} from '../../core/channel-core.mjs'

let failures = 0
const check = (condition, label, detail = '') => {
  console.log(`  ${condition ? 'OK  ' : 'FAIL'} ${label}${detail ? `  ${detail}` : ''}`)
  if (!condition) failures += 1
}

console.log('opencode adapter self-test')

// --- the V2 registration contract --------------------------------------------------------------------

const registered = []
const editor = {
  list: () => registered,
  get: (id) => registered.find((tool) => tool.name === id),
  namespace: () => {},
  add: (tool) => registered.push(tool),
  update: () => {},
  remove: () => {},
}
const permissionCalls = []
let denyWrite = false
const ctx = {
  tool: {
    transform: async (callback) => {
      callback(editor)
      return { dispose: async () => {} }
    },
  },
  permission: {
    assert: async (request) => {
      permissionCalls.push(request)
      if (denyWrite && request.action === 'zotero-write') throw new Error('denied by owner rule')
    },
  },
}

check(plugin.id === 'dsh-zotero', 'the plugin carries its id', String(plugin.id))
check(typeof plugin.setup === 'function', 'the plugin carries a V2 setup')
check(plugin.server === undefined, 'no V1 server() leak in the default export')

await plugin.setup(ctx)
const tool = registered[0] ?? {}
check(registered.length === 1, 'setup registers exactly one tool', `count=${registered.length}`)
check(tool.name === 'zotero', 'the tool carries the documented name', String(tool.name))
check(typeof tool.description === 'string' && tool.description.length > 200, 'the description explains the two call shapes')
check(tool.description.includes('no arguments'), 'the description says a call with no arguments lists the programs')
check(tool.input?.type === 'object' && tool.input?.properties?.program !== undefined, 'the V2 input schema carries `program`')
check(tool.input?.additionalProperties === false, 'unknown parameters are refused by the schema')
check(typeof tool.execute === 'function', 'the tool carries an executor')

const call = (input, { signal } = {}) =>
  tool.execute(input, { sessionID: 'ses_test', agent: 'build', messageID: 'msg_test', id: 'call_test', signal })

// --- the catalog and the white list --------------------------------------------------------------------

const listed = await call(undefined)
check(listed.content === catalogText(), 'a call with no program returns the catalog', typeof listed.content)
check(listed.content.includes('zotero-read') && listed.content.includes('journal-rank'), 'the catalog names the programs')

const names = programNames()
check(names.length === 16, 'sixteen entry programs are callable', `${names.length}`)
for (const expected of ['zotero-read', 'zotero-write', 'zotero-edit', 'zotero-remark', 'zotero-collection', 'zotero-export', 'zotero-pdf', 'zotero-ensure', 'zotero-link-attachments', 'zotero-attach', 'zotero-section-note', 'arxiv', 'metadata', 'scholarly', 'scholarly-read', 'journal-rank']) {
  check(names.includes(expected), `callable: ${expected}`)
}

const refusedPath = await call({ program: '../zotero-read' })
check(refusedPath.content.includes('no program named'), 'a path-shaped name is refused', refusedPath.content.split('\n')[0])
const refusedLibrary = await call({ program: 'zotero-local-api' })
check(refusedLibrary.content.includes('no program named'), 'a library name is refused, not silently run')
check(refusedLibrary.content.includes('zotero-read'), 'the refusal lists what is available')

// --- permissions: writes are gated, reads are not, a denial propagates ---------------------------------

const aborted = AbortSignal.abort()
await call({ program: 'zotero-write', args: ['--doi', '10.1000/xyz', '--write'] }, { signal: aborted })
check(permissionCalls.length === 1, 'a write call is put through permission.assert', `calls=${permissionCalls.length}`)
check(permissionCalls[0]?.action === 'zotero-write', 'the assert carries the zotero-write action', String(permissionCalls[0]?.action))
await call({ program: 'zotero-read', args: ['--limit', '1'] }, { signal: aborted })
check(permissionCalls.length === 1, 'a read call is not gated', `calls=${permissionCalls.length}`)
await call({ program: 'zotero-ensure', args: ['--wait', '30'] }, { signal: aborted })
check(permissionCalls.length === 2, 'a --wait call is treated as a write', `calls=${permissionCalls.length}`)

denyWrite = true
let denied = false
try {
  await call({ program: 'zotero-write', args: ['--write'] }, { signal: aborted })
} catch {
  denied = true
}
check(denied, 'a denied write propagates as an error, not as tool output')
denyWrite = false

// --- the run mechanics, against stub programs in a path with spaces and Chinese ------------------------

const scratch = mkdtempSync(join(tmpdir(), 'zotero-oc-'))
const toolsDir = join(scratch, '中文 目录', 'tools')
mkdirSync(toolsDir, { recursive: true })
const write = (name, body) => writeFileSync(join(toolsDir, `${name}.mjs`), body, 'utf8')

write('arxiv', 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n')
write('metadata', 'process.stderr.write("the record is not there\\n"); process.exit(3)\n')
write('scholarly', 'process.stdout.write("x".repeat(200_000))\n')
write('journal-rank', 'await new Promise((done) => setTimeout(done, 5_000))\n')
write('zotero-read', 'await new Promise((done) => setTimeout(done, 5_000))\n')

const run = (input, options = {}) =>
  executeToolCall(input, { toolsDir, nodePath: process.execPath, ...options }).then((result) => ({ content: result.text }))

const echoed = await run({ program: 'arxiv', args: ['--search', 'seismic risk', '--limit', '10', 'a"b', '*.mjs', '中文|pipe'] })
check(echoed.content.startsWith('exit 0'), 'a stub program runs and reports its exit code', echoed.content.split('\n')[0])
let echoedArgs = null
try {
  echoedArgs = JSON.parse(echoed.content.replace('exit 0\n\n', ''))
} catch {
  echoedArgs = null
}
check(
  echoedArgs !== null && JSON.stringify(echoedArgs) === JSON.stringify(['--search', 'seismic risk', '--limit', '10', 'a"b', '*.mjs', '中文|pipe']),
  'arguments reach the program untouched, without a shell',
  echoed.content.split('\n').pop(),
)

const failed = await run({ program: 'metadata' })
check(failed.content.startsWith('exit 3'), 'a failing program reports its own exit code', failed.content.split('\n')[0])
check(failed.content.includes('--- stderr ---') && failed.content.includes('the record is not there'), 'stderr is marked apart from stdout')

const clipped = await run({ program: 'scholarly' })
check(clipped.content.includes('characters omitted'), 'a long output is cut and says what was left out')
check(clipped.content.length < 62_000, 'and the cut stays inside the budget', `${clipped.content.length} chars`)

const readTimeout = await run({ program: 'journal-rank' }, { timeouts: { readMs: 300, writeMs: 300 } })
check(readTimeout.content.includes('the program was stopped after 0.3 s'), 'a hung read is stopped and says so', readTimeout.content.split('\n').pop())
check(!readTimeout.content.includes('may have written'), 'a stopped read is not reported as a possible write')

const writeTimeout = await run({ program: 'journal-rank', args: ['--write'] }, { timeouts: { readMs: 300, writeMs: 300 } })
check(writeTimeout.content.startsWith('exit 3'), 'a stopped write reports exit 3, the programs\' "unconfirmed"', writeTimeout.content.split('\n')[0])
check(writeTimeout.content.includes('may have written already'), 'and says to read before running it again')

const controller = new AbortController()
const cancelled = run({ program: 'zotero-read' }, { signal: controller.signal })
setTimeout(() => controller.abort(), 150)
const cancelledText = (await cancelled).content
check(cancelledText.includes('the program was stopped'), 'cancelling the call stops the program', cancelledText.split('\n').pop())

const writeController = new AbortController()
const cancelledWrite = run({ program: 'journal-rank', args: ['--write'] }, { signal: writeController.signal, timeouts: { readMs: 5_000, writeMs: 5_000 } })
setTimeout(() => writeController.abort(), 150)
const cancelledWriteText = (await cancelledWrite).content
check(cancelledWriteText.startsWith('exit 3'), 'a cancelled write reports exit 3, unconfirmed rather than failed', cancelledWriteText.split('\n')[0])
check(cancelledWriteText.includes('may have written already'), 'and says to read before running it again')

const preAborted = await run({ program: 'journal-rank' }, { signal: AbortSignal.abort(), timeouts: { readMs: 300, writeMs: 300 } })
check(typeof preAborted.content === 'string', 'an already-aborted call settles instead of hanging')

// --- the Node lookup ------------------------------------------------------------------------------------

check(isWriteCall(['--write']) && isWriteCall(['--wait', '30']), 'the write rule sees --write and --wait')
check(!isWriteCall(['--limit', '10']), 'a plain read is not a write')

check(looksLikeNode('C:\\Program Files\\nodejs\\node.exe'), 'node.exe is named like Node')
check(looksLikeNode('node20.exe'), 'a versioned node is named like Node')
check(!looksLikeNode('opencode.exe'), 'the OpenCode binary is not named like Node')
check(!looksLikeNode('bun.exe'), 'bun is not named like Node')
check(nodeMajorFrom('v26.15.0') === 26 && nodeMajorFrom('20.0.0') === 20 && nodeMajorFrom('garbage') === 0, 'version parsing reads the major')

const override = resolveNode({ env: { ZOTERO_NODE: process.execPath }, execPath: join(scratch, 'opencode.exe') })
check(override === process.execPath, 'ZOTERO_NODE wins over a non-Node execPath')
const badOverride = resolveNode({ env: { ZOTERO_NODE: join(scratch, 'no-such-node.exe') }, execPath: process.execPath })
check(badOverride === null, 'an invalid ZOTERO_NODE fails loudly instead of falling back')
const self = resolveNode({ execPath: process.execPath, env: {} })
check(self === process.execPath, 'a Node host answers with its own execPath, without a probe')
const onPath = resolveNode({ execPath: join(scratch, 'opencode.exe'), env: {} })
if (onPath === null) {
  console.log('  SKIP the PATH lookup - no node on PATH on this machine')
} else {
  check(nodeMajorFrom(String(process.version)) >= 20 && looksLikeNode(onPath), 'a non-Node execPath falls back to a real Node on PATH', onPath)
}

const noNode = await executeToolCall({ program: 'arxiv', args: [] }, { toolsDir, nodePath: null })
check(noNode.text.includes('no Node.js'), 'a missing Node is reported, not spawned blindly', noNode.text.split('\n')[0])

console.log(`\n${failures === 0 ? 'PASS' : `FAIL (${failures})`}`)
process.exitCode = failures === 0 ? 0 : 1