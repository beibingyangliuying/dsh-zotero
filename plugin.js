// The one tool this package publishes: a door to the sixteen channel programs it ships.
//
// WHY A TOOL AND NOT A SKILL
//
// The programs are command-line programs, so a session can reach them through the shell. What a shell
// cannot do is TELL an agent they exist: nothing in a bare profile mentions this package, and until an
// agent knows a program's name it will not run it. A skill would solve that with a description that
// loads with every request anyway; a single tool does it with one schema that also runs the program, so
// the "discover then use" step is one call rather than a shell command the agent has to compose.
//
// WHAT IT DOES NOT DO
//
// It does not mount the library, does not keep state, and does not interpret a program's output. It
// spawns one program, returns what the program printed, and lets the agent read it - the programs own
// their own refusals and their own exit-code meanings.
import { execFile } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-zotero'

/** The tool registry this row contributes to. */
export const inject = ['tools']

const PACKAGE_ROOT = fileURLToPath(new URL('./', import.meta.url))

/**
 * One program's public face: what it is for, and one command that actually works.
 *
 * `example` is the `args` array itself, one element per word, so the catalog prints a call a reader can
 * paste back verbatim. It was a single string once, printed inside `["..."]`: a multi-word value then
 * looked like one argument, and pasting it back answered `unrecognised argument '--search "seismic
 * risk" --limit 10'` - an example of the usage that the usage text refused.
 */
const CATALOG = [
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
function timeoutFor(args) {
  return args.some((arg) => arg === '--write' || arg === '--wait') ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS
}

/**
 * The programs a caller may run, read from disk so a program that lands here is callable the same day.
 *
 * Libraries are excluded on purpose: `zotero-local-api` and `scholarly-sources` are imported by other
 * programs and have no entry point of their own, so running one would produce an empty success.
 */
export function programNames() {
  try {
    return readdirSync(join(PACKAGE_ROOT, 'tools'))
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

/** Run one program and resolve with what it printed; never rejects, because a refusal is a result. */
function runProgram(program, args, signal) {
  const file = join(PACKAGE_ROOT, 'tools', `${program}.mjs`)
  const timeout = timeoutFor(args)
  const writes = args.includes('--write')
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [file, ...args],
      { cwd: PACKAGE_ROOT, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true, signal },
      (error, stdout, stderr) => {
        if (error === null) return resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) })
        const timedOut = error.killed === true
        // A stopped write is not a failed write: it may have landed. Report it the way the programs
        // report that, exit 3, so the caller does not run the same write twice.
        const code = timedOut && writes ? 3 : typeof error.code === 'number' ? error.code : 1
        const note = timedOut
          ? `\n[the program was stopped after ${timeout / 1000} s]` +
            (writes ? ' It may have written already: read the record before running the write again.' : '')
          : ''
        resolve({ code, stdout: String(stdout), stderr: String(stderr) + note })
      },
    )
  })
}

export function apply(ctx) {
  ctx.tools.register({
    name: 'zotero',
    description:
      'The external-channel programs this package ships: the local reference library (search, read, write, notes, export) and five metadata channels (arXiv, bibliographic REST, discovery, open-access reading, journal ranking). ' +
      'Call with no arguments to list every program with its purpose and a working example. ' +
      'Call with `program` and `args` to run one; arguments go to the program directly, without a shell. ' +
      'Printing costs nothing here - no library is mounted and no tool is added per channel.',
    parameters: {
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
    },
    output: {
      schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      if (args.program === undefined) return { text: catalogText() }
      const available = programNames()
      if (!available.includes(args.program)) {
        return {
          text: `no program named "${args.program}". The available programs are:\n${available.join(', ')}\n\nCall this tool with no arguments for what each one does.`,
        }
      }
      const result = await runProgram(args.program, args.args ?? [], exec?.signal)
      return { text: formatRun(result.code, result.stdout, result.stderr) }
    },
  })
}
