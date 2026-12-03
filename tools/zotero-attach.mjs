#!/usr/bin/env node
// Attach one file the owner already has to an item in the local Zotero library.
//
// Safety model:
//   * the DEFAULT is a dry run: it reads the parent, plans the link and prints it;
//   * `--write` is required to create anything;
//   * the file is LINKED where it is by default: nothing is copied. `--into-base` is the one flag
//     that copies, and it copies into Zotero's own base attachment directory, where the recorded
//     path can be relative and therefore portable;
//   * a parent that already links the same file is reported and left alone (exit 0), because a
//     second link to one file is the duplicate this command exists to refuse;
//   * the new attachment is read back after the write, and the index-drain note is saved, so the
//     library indexes the link without a restart.
//
// The record, path and index helpers live in ./zotero-attachments.mjs, shared with
// zotero-link-attachments.mjs; transport and the write gate live in ./zotero-local-api.mjs.
//
// Usage:
//   node tools/zotero-attach.mjs --item ABCDEFGH --file ./paper.pdf            # dry run
//   node tools/zotero-attach.mjs --item ABCDEFGH --file ./paper.pdf --write
//   node tools/zotero-attach.mjs --item ABCDEFGH --file ./scan.pdf --into-base --write
//   node tools/zotero-attach.mjs --item ABCDEFGH --file ./book.epub --title "Chapter 2" --write
//   node tools/zotero-attach.mjs --selftest
//
// Exit codes: 0 linked and read back, or already linked (nothing to do) | 1 refused, nothing linked
// (a copy prepared by --into-base can remain in the base directory) | 2 usage, a file that is not
// there, a parent that cannot carry an attachment, or a --into-base collision | 3 sent or written but
// unconfirmed: the attachment may exist, so read the parent before linking the same file again.
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { basename, dirname, extname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AUTHORIZE_TIMEOUT_MS, readItem, reportUnconfirmed } from './zotero-local-api.mjs'
import {
  baseAttachmentPath,
  createLinked,
  destinationFor,
  filesEqual,
  findLink,
  gate,
  hasSentWrite,
  isUnderDirectory,
  sanitizeFilename,
  storedPathFor,
  verifyLink,
  wakeIndexDrain,
} from './zotero-attachments.mjs'
import { UsageError, reportFailure, reportHelp, wantsHelp } from './refusal.mjs'

const USAGE =
  'usage: node tools/zotero-attach.mjs --item <parentKey> --file <path> [--title <title>] [--into-base]\n' +
  '                                   [--content-type <type>] [--no-wake] [--write]\n' +
  '       node tools/zotero-attach.mjs --selftest\n' +
  '       a dry run unless --write is given. The file is linked where it is; --into-base copies it\n' +
  '       into the base attachment directory first, where the link stays portable. --write creates\n' +
  '       one linked_file attachment. Exit 3 means it may exist: read the parent before linking again.'

/** The shape of a Zotero object key: eight characters, uppercase letters and digits. */
const KEY_SHAPE = /^[A-Z0-9]{8}$/

const argv = process.argv.slice(2)
const flag = (name) => argv.includes('--' + name)
const value = (name) => {
  const index = argv.indexOf('--' + name)
  return index === -1 ? null : (argv[index + 1] ?? null)
}

/** Which flags carry a value, and which are switches. */
const VALUE_FLAGS = new Set(['item', 'file', 'title', 'content-type'])
const SWITCH_FLAGS = new Set(['into-base', 'no-wake', 'write'])

/**
 * Refuse a command line this command does not take, before the library is read and before any dialog
 * can appear. A flag missing its value and an unknown flag are the same mistake to the reader.
 *
 * @param {string[]} args Command-line arguments.
 * @throws {UsageError} For an unknown flag, a stray argument, or a flag with no value.
 */
function checkArguments(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (!arg.startsWith('--')) throw new UsageError('unexpected argument ' + JSON.stringify(arg))
    const name = arg.slice(2)
    if (VALUE_FLAGS.has(name)) {
      const next = args[index + 1]
      if (next === undefined || next.startsWith('--')) throw new UsageError('--' + name + ' needs a value')
      index += 1
    } else if (!SWITCH_FLAGS.has(name)) {
      throw new UsageError('unrecognised argument ' + JSON.stringify(arg))
    }
  }
}

/**
 * The media type each extension states. Zotero stores the type on the attachment record, and a wrong
 * one is what makes the reference manager treat a PDF as plain bytes, so a known extension is worth
 * naming rather than guessing.
 */
const CONTENT_TYPES = {
  pdf: 'application/pdf',
  html: 'text/html',
  htm: 'text/html',
  txt: 'text/plain',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt: 'application/vnd.oasis.opendocument.text',
  rtf: 'application/rtf',
  epub: 'application/epub+zip',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  zip: 'application/zip',
}

/**
 * Infer an attachment content type from the file extension.
 *
 * @param {string} file A file path.
 * @returns {{contentType: string, known: boolean}} The media type to store, and whether the
 *   extension determined it; an unknown extension falls back to application/octet-stream.
 */
export function contentTypeFor(file) {
  const extension = extname(String(file ?? '')).replace(/^\./, '').toLowerCase()
  const known = CONTENT_TYPES[extension]
  return known ? { contentType: known, known: true } : { contentType: 'application/octet-stream', known: false }
}

/** The default attachment title: the file name without its extension, as the filesystem allows it. */
export function titleFor(file, fallback = 'attachment') {
  const name = String(file ?? '')
  // A dotfile such as ".pdf" has no stem: basename and extname both name it whole, so the leading
  // dots are dropped and the name falls back rather than producing a title that is only an extension.
  return sanitizeFilename(basename(name, extname(name)).replace(/^\.+/, ''), fallback)
}

/**
 * Why an item cannot carry an attachment, or '' when it can.
 *
 * Zotero files attachments under regular items: an attachment or a note has no children, and filing
 * under one would either be rejected or land where nothing reads it.
 *
 * @param {{itemType?: string}} item An item data object.
 * @returns {string} The reason, or '' for a regular item.
 */
export function parentProblem(item) {
  const type = item?.itemType ?? ''
  if (type === 'attachment') return 'the item is itself an attachment; pass the regular item it hangs under'
  if (type === 'note') return 'the item is a note; notes carry no attachments'
  if (type === 'annotation') return 'the item is an annotation; annotations live under an attachment'
  return ''
}

/**
 * The plan for one attachment, before anything is written.
 *
 * @param {object} options
 * @param {string} options.file The file on this machine.
 * @param {string} options.base The base attachment directory, or '' when none is known.
 * @param {string} options.parentKey The item the attachment is filed under.
 * @param {string} options.parentTitle The parent title, used by --into-base to name the copy.
 * @param {boolean} options.intoBase Whether the file is copied into the base directory first.
 * @param {string} options.title The attachment title.
 * @param {string} options.contentType The media type to store.
 * @returns {object} The absolute file, the copy destination, the path to store, and every spelling the
 *   library may already hold for it.
 */
export function linkPlan({ file, base, parentKey, parentTitle, intoBase, title, contentType }) {
  const absoluteFile = resolve(file)
  const extension = extname(file).replace(/^\./, '') || 'bin'
  const destination = intoBase
    ? destinationFor({ targetDir: base, parentTitle, fallbackKey: parentKey, extension })
    : ''
  const target = resolve(intoBase ? destination : absoluteFile)
  const portable = base !== '' && isUnderDirectory(target, base)
  const storedPath = storedPathFor(target, base)
  // The library may hold the path either way - absolute, or relative to the base directory - so both
  // spellings are compared before a second link is created.
  const relativeForm = portable ? relative(resolve(base), target).split(sep).join('/') : ''
  const candidates = relativeForm ? [target, relativeForm] : [target]
  return { file: absoluteFile, destination, target, portable, storedPath, candidates, title, contentType }
}

/** Read the parent item, refusing a key the library does not have. */
async function readParent(key) {
  let parent
  try {
    parent = await readItem(key)
  } catch (error) {
    if (error?.status === 404) {
      throw new UsageError('no item ' + key + ' in this library; node tools/zotero-read.mjs --item ' + key + ' prints what is there')
    }
    throw error
  }
  const problem = parentProblem(parent)
  if (problem) throw new UsageError('item ' + key + ' cannot carry an attachment: ' + problem + '; pass the regular item it hangs under')
  return parent
}

/** Resolve and validate the file named with --file. */
function readFileArgument(path) {
  const file = resolve(path)
  if (!existsSync(file)) throw new UsageError('the file does not exist: ' + file + ' (--file takes a path on this machine)')
  if (!statSync(file).isFile()) throw new UsageError('--file is not a regular file: ' + file)
  return file
}

async function main() {
  checkArguments(argv)
  const parentKey = value('item')
  const fileArgument = value('file')
  if (!parentKey) throw new UsageError('pass --item <parentKey>: the eight-character key of the item the file is filed under')
  if (!KEY_SHAPE.test(parentKey)) throw new UsageError('--item ' + JSON.stringify(parentKey) + ' is not an eight-character item key')
  if (!fileArgument) throw new UsageError('pass --file <path>: the file to link')

  const titleArgument = value('title')
  if (titleArgument !== null && titleArgument.trim() === '') throw new UsageError('--title needs a title')
  const contentTypeArgument = value('content-type')
  if (contentTypeArgument !== null) {
    const trimmed = contentTypeArgument.trim()
    if (trimmed === '' || !trimmed.includes('/') || trimmed.includes(' ')) {
      throw new UsageError('--content-type needs a media type such as application/pdf, got ' + JSON.stringify(contentTypeArgument))
    }
  }

  const file = readFileArgument(fileArgument)
  const intoBase = flag('into-base')
  const noWake = flag('no-wake')
  const apply = flag('write')

  const base = baseAttachmentPath()
  if (intoBase && base === '') {
    throw new UsageError(
      '--into-base needs the base attachment directory, and no Zotero profile records one ' +
        '(extensions.zotero.baseAttachmentPath); drop --into-base to link the file where it is',
    )
  }

  const title = titleArgument === null ? titleFor(file, parentKey) : sanitizeFilename(titleArgument, parentKey)
  const inferred = contentTypeFor(file)
  const contentType = contentTypeArgument === null ? inferred.contentType : contentTypeArgument.trim()

  const { id: serverId, version, kept } = await gate.open()
  console.log('[1] Zotero ' + version + ', server ' + serverId + ', base ' + (base || '(no base attachment directory in the profile)'))

  const parent = await readParent(parentKey)
  const parentTitle = parent.title ?? '(untitled)'
  console.log('[2] parent ' + parentKey + ' "' + parentTitle + '" (' + parent.itemType + ')')

  const plan = linkPlan({ file, base, parentKey, parentTitle, intoBase, title, contentType })

  // The parent may already link this file; the stored path is compared in every spelling the library
  // may hold, so an absolute path recorded earlier is not linked a second time.
  const existing = await findLink(parentKey, plan.candidates, { bestEffort: false })
  if (existing) {
    console.log('    already linked as ' + existing + ' - nothing was written.')
    if (!apply) console.log('\nDRY RUN — nothing was written. Re-run with --write to link the file.')
    return
  }

  let action = 'link'
  if (intoBase) {
    if (existsSync(plan.destination)) {
      const identical = plan.target === resolve(file) ? true : await filesEqual(file, plan.destination)
      if (!identical) {
        throw new UsageError(
          '--into-base would overwrite ' + plan.destination + ', which exists with different content; ' +
            'rename or delete that file, or drop --into-base to link ' + plan.file + ' where it is',
        )
      }
      action = 'reuse'
    } else {
      action = 'copy'
    }
  }

  console.log('[3] file      : ' + plan.file)
  console.log('    title     : ' + title)
  console.log('    content   : ' + contentType + (contentTypeArgument === null ? '' : ' (--content-type)'))
  if (contentTypeArgument === null && !inferred.known) {
    console.log('    warning   : the extension states no media type; pass --content-type if the library should store one')
  }
  if (action === 'copy') {
    console.log('    destination: ' + plan.destination + '  (--into-base: copied there before linking)')
  } else if (action === 'reuse') {
    console.log('    destination: ' + plan.destination + '  (--into-base: already holds identical bytes, reused)')
  }
  if (plan.portable) {
    console.log('    stored as : ' + plan.storedPath + '  (portable link: inside the base attachment directory)')
  } else {
    const reason = base === '' ? 'no base attachment directory is recorded' : 'outside the base attachment directory'
    console.log('    stored as : ' + plan.storedPath + '  (absolute path: ' + reason + ')')
    console.log('    note      : an absolute link stops resolving when the library is opened on another machine;')
    console.log('                --into-base copies the file into the base directory first')
  }

  if (!apply) {
    console.log('\nDRY RUN — nothing was written. Re-run with --write to link the file.')
    console.log('The write raises the owner authorization dialog unless a grant is already on file for this library.')
    return
  }

  console.log('\n[4] ' + (action === 'link' ? 'linking the file where it is' : 'copying the file into the base attachment directory'))
  let copied = false
  if (action === 'copy') {
    mkdirSync(dirname(plan.destination), { recursive: true })
    copyFileSync(file, plan.destination)
    copied = true
    console.log('    copied    : ' + file + ' -> ' + plan.destination)
  }
  // A copy is a real side effect made before the write: a failure after this point never means
  // "nothing happened", so every failure names the copy that was left behind.
  const copyNote = copied
    ? ' The copy made for --into-base stays at ' + plan.destination + ' and is not linked.'
    : ''
  console.log(
    kept
      ? '    writing under the authorization already on file - no dialog this time'
      : '    asking the reference manager for authorization - its dialog will appear',
  )
  if (!kept) console.log('    (the dialog waits up to ' + Math.round(AUTHORIZE_TIMEOUT_MS / 1000) + ' s for you to answer it)')

  let key
  try {
    // The record stores the absolute path of the file that was linked; the base directory rules are
    // what make the library show it as a portable link.
    key = await createLinked(parentKey, plan.target, contentType, title)
  } catch (error) {
    if (error.sent) {
      // The link may exist. Look before saying anything: a second create would make a second link.
      const found = await findLink(parentKey, plan.candidates).catch(() => null)
      process.exitCode = reportUnconfirmed({
        key: found ?? '',
        what: error.message,
        found:
          (found
            ? 'The parent now carries ' + found + ': that is the attachment, not a second one.'
            : 'No matching link is in the parent yet, but the request was sent: read the parent before linking again.') +
          copyNote,
      })
      return
    }
    if (copied) error.message += ' (the copy made for --into-base stays at ' + plan.destination + ' and is not linked)'
    throw error
  }
  console.log('[5] created linked attachment ' + key)

  let verified
  try {
    verified = await verifyLink(key, { parentKey, contentType })
  } catch (error) {
    process.exitCode = reportUnconfirmed({
      key,
      what: 'attachment ' + key + ' was created but could not be read back (' + error.message + ')',
      found: 'Read that item before linking the same file again.',
    })
    return
  }
  if (!verified) {
    process.exitCode = reportUnconfirmed({
      key,
      what: 'attachment ' + key + ' was created but does not read back as sent',
      found: 'Read that item before linking the same file again.',
    })
    return
  }
  console.log('    read back : ' + verified.linkMode + ' under ' + parentKey + ', ' + verified.contentType)

  if (noWake) {
    console.log('[6] --no-wake: open the reference manager once (Settings, or a restart) to index the new link')
  } else {
    try {
      const wake = await wakeIndexDrain()
      console.log(
        wake.status === 200
          ? '[6] index drain woken by ' + (wake.created ? 'creating' : 'updating') + ' note ' + wake.key +
            ': the new attachment is indexed within seconds while the reference manager is in the background'
          : '[6] could not wake the index drain (HTTP ' + wake.status + '): open the reference manager once, or restart it, to index the new link',
      )
    } catch (error) {
      // The link exists and was read back: a wake note that fails is a warning, not a failed attach.
      console.log('[6] the link is good, but the index wake note could not be saved (' + error.message + '); open the reference manager once to index it')
    }
  }

  console.log('\nATTACHED ' + key + ' under ' + parentKey + ': ' + title)
}

/**
 * Read-only checks: the planning seams, and - when a library is reachable - its identity. Nothing is
 * written. A library that is not running is skipped rather than failed: this command is offline-capable
 * for everything except the write it is asked for.
 */
export async function selftest() {
  let failures = 0
  const check = (condition, label, detail = '') => {
    if (!condition) failures += 1
    console.log('  ' + (condition ? 'OK  ' : 'FAIL') + ' ' + label + (detail ? '  -> ' + detail : ''))
  }

  console.log('[1] content types and titles')
  check(contentTypeFor('paper.pdf').contentType === 'application/pdf', 'a PDF is application/pdf')
  check(contentTypeFor('paper.PDF').contentType === 'application/pdf', 'the extension is case-insensitive')
  check(contentTypeFor('notes.unknown').known === false, 'an unknown extension is reported as unknown', contentTypeFor('notes.unknown').contentType)
  check(titleFor('A study.pdf') === 'A study', 'the title is the file name without its extension', titleFor('A study.pdf'))
  check(titleFor('...', 'ABCD1234') === 'ABCD1234', 'a name with no stem falls back to the parent key', titleFor('...', 'ABCD1234'))
  check(titleFor('.pdf', 'ABCD1234') === 'pdf', 'a dotfile keeps the part after its dots', titleFor('.pdf', 'ABCD1234'))

  console.log('[2] parent types')
  check(parentProblem({ itemType: 'journalArticle' }) === '', 'a regular item can carry an attachment')
  check(parentProblem({ itemType: 'attachment' }) !== '', 'an attachment cannot')
  check(parentProblem({ itemType: 'note' }) !== '', 'a note cannot')

  console.log('[3] path planning')
  const inside = linkPlan({ file: '/data/store/paper.pdf', base: '/data/store', parentKey: 'ABCD1234', parentTitle: 'A Study', intoBase: false, title: 'A Study', contentType: 'application/pdf' })
  check(inside.portable && inside.storedPath === 'paper.pdf', 'a file inside the base directory is stored relative to it', inside.storedPath)
  const outside = linkPlan({ file: '/elsewhere/paper.pdf', base: '/data/store', parentKey: 'ABCD1234', parentTitle: 'A Study', intoBase: false, title: 'A Study', contentType: 'application/pdf' })
  check(!outside.portable, 'a file outside it is stored as an absolute path', outside.storedPath)
  const copied = linkPlan({ file: '/elsewhere/paper.pdf', base: '/data/store', parentKey: 'ABCD1234', parentTitle: 'A Study', intoBase: true, title: 'A Study', contentType: 'application/pdf' })
  check(copied.target === resolve('/data/store', 'A Study.pdf'), '--into-base plans the copy under the parent title', copied.destination)
  check(copied.portable && copied.storedPath === 'A Study.pdf', 'and plans a portable path for the copy', copied.storedPath)
  check(copied.candidates.includes(copied.storedPath), 'the plan compares both spellings the library may hold')

  let live = null
  try {
    live = await gate.open()
  } catch (error) {
    console.log('  SKIP the local API is not reachable, so the live seam is not checked (' + String(error.message).slice(0, 120) + ')')
  }
  if (live) check(Boolean(live.id), 'the local API answers and identifies the library', 'Zotero ' + live.version)

  console.log('\n' + (failures === 0 ? 'PASS' : 'FAIL (' + failures + ')') + '  (nothing was written)')
  return failures
}

// Only act when this file IS the command: the unit self-test imports the pure functions above, and an
// import must not start talking to a running reference manager.
const isEntryPoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntryPoint && wantsHelp(argv)) {
  process.exitCode = reportHelp(USAGE)
} else if (isEntryPoint) {
  if (flag('selftest')) {
    process.exit((await selftest()) === 0 ? 0 : 1)
  } else {
    try {
      await main()
    } catch (error) {
      const code = reportFailure(error, { usage: USAGE })
      // A write that may have landed is unconfirmed. A definite 4xx is the library refusing, which is
      // exit 1: nothing exists to read back, and calling it unconfirmed would teach the next run to
      // look for an attachment that was never created.
      const outcomeUnknown = error.sent === true || (error.status === undefined && !error.refused)
      process.exitCode =
        code === 1 && hasSentWrite() && outcomeUnknown
          ? reportUnconfirmed({
              what: 'a write was sent and then the connection failed: OUTCOME UNKNOWN',
              found: 'The attachment may exist. Read the parent item before linking the file again.',
            })
          : code
    }
  }
}
