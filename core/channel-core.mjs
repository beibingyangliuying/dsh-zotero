// The channel logic both platform adapters share: the catalog, the program white list, the
// argument passing, the run itself, and the output shaping.
//
// WHY THIS FILE EXISTS
//
// DSH (dsh/plugin.js) and OpenCode (opencode/plugin.js) are two platform adapters over one set of
// sixteen command-line programs. Everything that is not about a platform - which programs exist,
// what the catalog says, how a call becomes an `execFile`, what a finished run looks like, how a
// stopped write is reported - lives here once. Each adapter keeps only its own registration shape,
// its own permission surface, and the one line that maps a platform call into `executeToolCall`.
//
// The Node lookup is here too, because the two platforms do not agree on what `process.execPath`
// is: the DSH kernel is Node, so `process.execPath` is the Node binary; the OpenCode server is a
// standalone executable (Bun) whose `process.execPath` is its own binary, not Node. The programs
// are Node scripts, so both adapters ask this module for a Node executable and get an honest
// failure when there is none, instead of spawning the wrong binary and calling that a program
// refusal.
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The package root, one level up from this module's `core/` directory. */
const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url))
const DEFAULT_TOOLS_DIR = join(PACKAGE_ROOT, 'tools')

/**
 * One program's public face: what it is for, and one command that actually works.
 *
 * `example` is the `args` array itself, one element per word, so the catalog prints a call a reader can
 * paste back verbatim. It was a single string once, printed inside `["..."]`: a multi-word value then
 * looked like one argument, and pasting it back answered `unrecognised argument '--search "seismic
 * risk" --limit 10'` - an example of the usage that the usage text refused.
 */
export const CATALOG = [
  {
    program: 'zotero-read',
    purpose: "read the library: full-text search, one item or note, batch reads by key, every record of one item type, BM25 passages over the abstract, notes, full text and the owner's annotations, collections, item-type schema, change cursor, DOI lookup (widened by the registered title when the identifier matches nothing), reference reconciliation against BibTeX/JSON, and a zotero:// link for every record it prints",
    example: ['--search', 'seismic risk', '--limit', '10'],
  },
  {
    program: 'zotero-write',
    purpose: 'add one item by DOI, arXiv id, or item type + fields, or add a note; optionally filing it into a collection; --item-type beside --doi or --arxiv overrides the type the source would pick; a dry run unless --write is given',
    example: ['--doi', '10.1000/xyz', '--write'],
  },
  {
    program: 'zotero-edit',
    purpose: "change fields, the whole creator list, or tags on one or more items, or on many records each with its own values from a plan file; move one record to the trash (an attachment is erased for good, its stored file with it), restore trashed items, erase a trashed record and its files, rewrite a note, or delete library tags; a dry run unless --write is given",
    example: ['--item', 'ABCD1234', '--set', 'title=A new title', '--write'],
  },
  {
    program: 'zotero-remark',
    purpose: 'replace the single remark line of an item whose old value you must state; a dry run unless --write is given',
    example: ['--item', 'ABCD1234', '--new-line', 'rate: 2', '--expect-current', 'rate: 3', '--write'],
  },
  {
    program: 'zotero-collection',
    purpose: 'list, show, create, rename, delete or assign collections, and manage saved searches; every write is a dry run unless --write is given',
    example: ['--show', 'ABCD1234'],
  },
  {
    program: 'zotero-export',
    purpose: 'formatted citations, bibliographies and BibTeX/RIS/CSL-JSON/CSV exports, through the library own translators; --output writes to a file',
    example: ['--item', 'ABCD1234', '--format', 'bibtex'],
  },
  {
    program: 'zotero-pdf',
    purpose:
      'the attachment side: its outline, its text layer, or a page rendered to an image; a file without bookmarks answers with heading-shaped lines from its text, named as candidates; rungs are chosen one per call',
    example: ['--item', 'ABCD1234', '--extract'],
  },
  {
    program: 'zotero-ensure',
    purpose: 'make the library answer, or say why it will not: probes the local API and starts the application when it is not running',
    example: ['--wait', '30'],
  },
  {
    program: 'zotero-link-attachments',
    purpose: 'convert stored PDFs into linked files under a target directory; reports a destination outside the base attachment directory; a dry run unless --write is given',
    example: ['--target', 'D:\\Store'],
  },
  {
    program: 'zotero-attach',
    purpose: 'link one file to one item as a linked attachment without copying it, or copy it into the base attachment directory first with --into-base; a dry run unless --write is given',
    example: ['--item', 'ABCD1234', '--file', 'D:\\Store\\paper.pdf', '--write'],
  },
  {
    program: 'zotero-section-note',
    purpose:
      'one explanation note per top-level section: a coverage plan that names each section by the title the file itself carries, claim, rewrite, retire, and a manifest that writes many sections in one run; writes need --write',
    example: ['--item', 'ABCD1234'],
  },
  {
    program: 'arxiv',
    purpose: 'the preprint index: its own query syntax, records by id, Atom parsing that refuses to print an error feed as a record',
    example: ['--search', 'au:hinton', '--max', '10'],
  },
  {
    program: 'metadata',
    purpose: 'bibliographic REST over OpenAlex/Crossref/Unpaywall: identifiers, search, references, citations, open-access lookup, citation formatting, and a registry check that also quotes the deposited abstract',
    example: ['--doi', '10.1038/s41586-021-03819-2'],
  },
  {
    program: 'scholarly',
    purpose: 'discovery across arXiv/OpenAlex/Crossref/Semantic Scholar/PubMed/Europe PMC/DBLP with weighted RRF dedup and a library mark',
    example: ['--search', 'retrieval augmented generation', '--limit', '10'],
  },
  {
    program: 'scholarly-read',
    purpose: 'open-access full text by identifier: arXiv HTML, ar5iv, PMC JATS, or an open-access PDF, with outline and passage lookup',
    example: ['--id', '10.1038/s41586-021-03819-2', '--outline'],
  },
  {
    program: 'journal-rank',
    purpose: "one journal's provider reading (partition and rank), by journal name or DOI",
    example: ['--journal', 'Reliability Engineering & System Safety'],
  },
]

/** The tool description both platforms register, so the two registrations cannot drift apart. */
export const TOOL_DESCRIPTION =
  'The external-channel programs this package ships: the local reference library (search, read, write, notes, export) and five metadata channels (arXiv, bibliographic REST, discovery, open-access reading, journal ranking). ' +
  'Call with no arguments to list every program with its purpose and a working example. ' +
  'Call with `program` and `args` to run one; arguments go to the program directly, without a shell. ' +
  'Printing costs nothing here - no library is mounted and no tool is added per channel.'

/** The input schema both platforms register: `program` plus an argument array, nothing else. */
export const TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    program: {
      type: 'string',
      description: 'Program name without the .mjs extension, exactly as the list prints it. Omit to get the list.',
    },
    args: {
      type: 'array',
      items: { type: 'string' },
      description: 'Arguments for that program, one array element per shell word. No quoting is needed and none is removed.',
    },
  },
  additionalProperties: false,
}

/** The largest output one call returns. A program's own --limit is the cheaper cut; this is the backstop. */
const MAX_OUTPUT = 60_000

/**
 * How long one program may run.
 *
 * A read answers or fails within seconds, so a read that has not answered within a minute is hung and
 * should say so. The minute is not arbitrary: the longest network timeout a read runs internally is
 * 45 s (`scholarly-read`), and a tool budget shorter than the program's own would cut off the program's
 * own error and replace it with a vaguer one. A write is a different matter: it can sit on the
 * reference manager's authorization dialog, or on `--wait` for the reference manager to start, for as
 * long as its owner leaves it there. One budget for both meant the tool killed a write the user was
 * still deciding about, and reported it as exit 1 - which is the exact confusion the program's own
 * exit 3 exists to prevent.
 */
const READ_TIMEOUT_MS = 60_000
const WRITE_TIMEOUT_MS = 300_000

/** The timeout this call gets: a write is any call that may change the library, or wait on it. */
export function timeoutFor(args) {
  return args.some((arg) => arg === '--write' || arg === '--wait') ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS
}

/** True when this call may change the library or wait on it - the write rule, in one place. */
export function isWriteCall(args) {
  return timeoutFor(Array.isArray(args) ? args : []) === WRITE_TIMEOUT_MS
}

/**
 * The programs a caller may run, read from disk so a program that lands here is callable the same day.
 *
 * Libraries are excluded on purpose: `zotero-local-api` and `scholarly-sources` are imported by other
 * programs and have no entry point of their own, so running one would produce an empty success.
 *
 * @param {string} [toolsDir] Defaults to the directory this package ships.
 */
export function programNames(toolsDir = DEFAULT_TOOLS_DIR) {
  try {
    return readdirSync(toolsDir)
      .filter((file) => file.endsWith('.mjs'))
      .map((file) => file.slice(0, -'.mjs'.length))
      .filter((name) => name !== 'zotero-local-api' && name !== 'scholarly-sources')
      .filter((name) => CATALOG.some((entry) => entry.program === name))
      .sort()
  } catch {
    return []
  }
}

/** The catalog as the text an agent reads when it calls the tool with no arguments. */
export function catalogText() {
  const lines = [
    'The external-channel programs this package ships. Call this tool again with `program` and `args` to run one.',
    '',
  ]
  for (const entry of CATALOG) {
    lines.push(`${entry.program}`)
    lines.push(`  ${entry.purpose}`)
    lines.push(`  e.g. args: ${JSON.stringify(entry.example)}`)
    lines.push('')
  }
  lines.push('Arguments are passed to the program directly, without a shell: one array element per shell word,')
  lines.push('no quoting, no globbing, no pipes. A program that writes is a dry run unless --write is in its args.')
  return lines.join('\n')
}

/** Cut one program's output down to what one result can carry, saying what was left out and where. */
export function clip(text, max = MAX_OUTPUT) {
  if (text.length <= max) return text
  const head = Math.floor(max * 0.7)
  const tail = Math.max(0, Math.floor(max * 0.15))
  const omitted = text.length - head - tail
  return [
    text.slice(0, head),
    `… [${omitted} characters omitted; narrow the query or use the program's own --limit/--offset] …`,
    text.slice(text.length - tail),
  ].join('\n')
}

/** What one finished run looks like to the agent. The exit code is printed because the programs give it meaning. */
export function formatRun(code, stdout, stderr) {
  const parts = [`exit ${code}`]
  if (stdout.length > 0) parts.push('', stdout.trimEnd())
  if (stderr.length > 0) parts.push('', '--- stderr ---', stderr.trimEnd())
  return clip(parts.join('\n'))
}

// --- the Node lookup -------------------------------------------------------------------------------
//
// The programs are Node scripts. The DSH kernel runs on Node, so `process.execPath` there is the
// Node binary. The OpenCode server is a standalone executable (a Bun-compiled binary): its
// `process.execPath` is the OpenCode binary itself, and running a `.mjs` program through it is an
// assumption, not a fact - the embedded runtime may or may not accept a script path, and the
// programs' lazy dependencies assume Node. So both adapters ask for a Node executable explicitly.

/** A file name that is a Node binary: `node`, `node.exe`, or a versioned `node20.exe`. */
const NODE_BASENAME = /^node(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i

/** The oldest Node the programs run on, matching `engines.node`. */
const MIN_NODE_MAJOR = 20

/** The environment variable that names a Node executable when nothing else can be found. */
export const NODE_ENV_VAR = 'ZOTERO_NODE'

/** The major version of a `process.versions.node`-shaped string, or 0 when it does not parse. */
export function nodeMajorFrom(text) {
  const match = /v?(\d+)\./.exec(String(text))
  return match === null ? 0 : Number(match[1])
}

/** True when `file` is named like a Node binary. Naming is not proof; the probe below is. */
export function looksLikeNode(file) {
  return typeof file === 'string' && file.length > 0 && NODE_BASENAME.test(basename(file))
}

/**
 * Ask one candidate whether it is a Node that runs the programs: its version, and the absolute path
 * of the binary it really is (a shim resolves to its target). Null when it is not, or too old.
 */
function probeNode(file) {
  try {
    const run = execFileSyncSafe(file)
    if (run === null) return null
    const [version, execPath] = run.split('\t')
    if (version === undefined || nodeMajorFrom(version) < MIN_NODE_MAJOR) return null
    return execPath?.trim() ? execPath.trim() : file
  } catch {
    return null
  }
}

function execFileSyncSafe(file) {
  // Synchronous on purpose: resolution happens once per server process and is cached, and the
  // callers are already asynchronous around it. A short timeout keeps a hung candidate from
  // hanging the first tool call.
  return execFileSync(file, ['-p', 'process.versions.node + "\\t" + process.execPath'], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  })
}

/** Candidate Node locations on Windows when PATH has none: the standard installs, in order. */
function windowsNodeCandidates(env) {
  const candidates = []
  const programFiles = env.ProgramFiles ?? 'C:\\Program Files'
  const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  candidates.push(join(programFiles, 'nodejs', 'node.exe'))
  candidates.push(join(programFilesX86, 'nodejs', 'node.exe'))
  if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'))
  if (env.APPDATA) candidates.push(join(env.APPDATA, 'nvm', 'node.exe'))
  return candidates
}

/**
 * Find a Node executable (major >= 20) to run the programs with.
 *
 * Order: `ZOTERO_NODE` when set (an invalid value fails loudly rather than silently falling back),
 * then the current process when it IS a Node that is new enough (the DSH kernel, and any Node-hosted
 * OpenCode), then `node` on PATH, then the standard Windows install locations. The answer is cached
 * per process; `probe` and `candidates` are injectable so a self-test can answer without a machine.
 *
 * @returns {string | null} The absolute path of a Node executable, or null when there is none.
 */
export function resolveNode({
  execPath = process.execPath,
  env = process.env,
  probe = probeNode,
  candidates = null,
} = {}) {
  const override = env[NODE_ENV_VAR]
  if (override !== undefined && override !== '') {
    const resolved = probe(override)
    return resolved === null ? null : resolved
  }
  if (looksLikeNode(execPath)) {
    // The current process is named like Node. Trust its own reported version when there is one
    // (a real Node says so); otherwise probe the binary.
    const reported = process.versions?.node
    if (reported !== undefined && nodeMajorFrom(reported) >= MIN_NODE_MAJOR) return execPath
    const resolved = probe(execPath)
    return resolved
  }
  const onPath = probe('node')
  if (onPath !== null) return onPath
  for (const candidate of candidates ?? (process.platform === 'win32' ? windowsNodeCandidates(env) : ['/usr/bin/node', '/usr/local/bin/node'])) {
    if (!existsSync(candidate)) continue
    const resolved = probe(candidate)
    if (resolved !== null) return resolved
  }
  return null
}

/** The cached resolution the adapters use: one probe per server process, never per call. */
let cachedNodePath
let cachedNodeResolved = false
function resolvedNodePath() {
  if (!cachedNodeResolved) {
    cachedNodePath = resolveNode()
    cachedNodeResolved = true
  }
  return cachedNodePath
}

/** Test seam: forget the cached resolution so the next call probes again. */
export function resetNodeCache() {
  cachedNodePath = undefined
  cachedNodeResolved = false
}

// --- the run ---------------------------------------------------------------------------------------

/**
 * Run one program and resolve with what it printed; never rejects, because a refusal is a result.
 *
 * @param {string} program Whitelisted program name, without `.mjs`.
 * @param {string[]} args One array element per shell word; no shell is involved.
 * @param {object} [options]
 * @param {string} [options.toolsDir] Where the programs live; defaults to the shipped directory.
 * @param {string} [options.nodePath] The Node executable to run them with; resolved once when absent.
 * @param {AbortSignal} [options.signal] Stops the program when the platform stops the call.
 * @param {object} [options.timeouts] Test seam: `{ readMs, writeMs }` overrides of the budgets.
 */
export function runProgram(program, args, { toolsDir = DEFAULT_TOOLS_DIR, nodePath, signal, timeouts } = {}) {
  const file = join(toolsDir, `${program}.mjs`)
  const node = nodePath ?? resolvedNodePath()
  const timeout = timeouts
    ? (isWriteCall(args) ? timeouts.writeMs : timeouts.readMs)
    : timeoutFor(args)
  const writes = args.includes('--write')
  return new Promise((resolve) => {
    execFile(
      node,
      [file, ...args],
      { cwd: dirnameOf(toolsDir), timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true, signal },
      (error, stdout, stderr) => {
        if (error === null) return resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) })
        // Two ways a run is stopped without finishing: the timeout budget ran out (Node marks the
        // child killed), or the platform cancelled the call (the signal aborts and Node reports
        // ABORT_ERR, without the killed flag). Both are "stopped", not "failed".
        const timedOut = error.killed === true
        const stopped = timedOut || signal?.aborted === true
        // A stopped write is not a failed write: it may have landed. Report it the way the programs
        // report that, exit 3, so the caller does not run the same write twice.
        const code = stopped && writes ? 3 : typeof error.code === 'number' ? error.code : 1
        const note = stopped
          ? `\n[the program was stopped${timedOut ? ` after ${timeout / 1000} s` : ' by the caller'}]` +
            (writes ? ' It may have written already: read the record before running the write again.' : '')
          : ''
        resolve({ code, stdout: String(stdout), stderr: String(stderr) + note })
      },
    )
  })
}

function dirnameOf(toolsDir) {
  // The programs run with the package root as their working directory, exactly as before the split:
  // a program's relative paths (and its `tools/owner` snippet references) keep resolving.
  return resolve(toolsDir, '..')
}

/**
 * One tool call, end to end: catalog when there is no program, a refusal for a name that is not a
 * program, and a run for a name that is. Never rejects - a refusal is a result.
 *
 * @param {{ program?: string, args?: string[] }} input
 * @param {object} [options]
 * @param {string} [options.toolsDir] Where the programs live.
 * @param {string} [options.nodePath] The Node executable; resolved once when absent.
 * @param {AbortSignal} [options.signal] Platform cancellation.
 * @param {object} [options.timeouts] Test seam budgets.
 * @returns {Promise<{ text: string }>} The text the platform returns to the model.
 */
export async function executeToolCall(input, { toolsDir = DEFAULT_TOOLS_DIR, nodePath, signal, timeouts } = {}) {
  if (input?.program === undefined) return { text: catalogText() }
  const available = programNames(toolsDir)
  if (!available.includes(input.program)) {
    return {
      text: `no program named "${input.program}". The available programs are:\n${available.join(', ')}\n\nCall this tool with no arguments for what each one does.`,
    }
  }
  let node = nodePath
  if (node === undefined) node = resolvedNodePath()
  if (node === null) {
    return {
      text:
        `no Node.js (>= ${MIN_NODE_MAJOR}) found to run the programs. Set ${NODE_ENV_VAR} to a Node executable, ` +
        'or install Node.js and put it on PATH.',
    }
  }
  const result = await runProgram(input.program, input.args ?? [], { toolsDir, nodePath: node, signal, timeouts })
  return { text: formatRun(result.code, result.stdout, result.stderr) }
}