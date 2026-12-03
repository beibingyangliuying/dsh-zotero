// Shared attachment layer for the two commands that write attachments: converting stored PDFs into
// linked files (zotero-link-attachments.mjs) and linking a file the owner already has
// (zotero-attach.mjs). Both write the same `linked_file` record against the same base attachment
// directory, so the record helpers, the path rules and the index wake-up live here.
//
// The write gate is created once, at import: "Always Allow" keeps the grant for the library rather
// than for one run, and one command may write more than once (the link, and the note that wakes the
// index drain). This module has no command line of its own.
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { APP_NAME, createdItemKey, createWriteGate, getJson, isWriteAccepted, mayHaveLanded } from './zotero-local-api.mjs'

/** Set immediately before a write is sent, so a failure after that point is never called a refusal. */
let writeAttempted = false

/** Whether this process has sent a write; a failure after it then reports an outcome unknown. */
export function hasSentWrite() {
  return writeAttempted
}

/** The marker that identifies the note the tools touch to wake the index drain. */
export const WAKE_NOTE_MARKER = 'Autoresearch index refresh'

/**
 * The write gate shared by both attachment commands. One conversion writes twice - it creates the
 * link and deletes the stored copy - and attaching a file also saves the wake note. "Always Allow"
 * ends the per-write asking for good: the grant is kept for this library, so the asking follows the
 * library rather than the run.
 */
export const gate = createWriteGate({
  appName: APP_NAME,
  onAuthorized: ({ remember }) => {
    if (remember) console.log('    (the owner chose Always Allow: the grant is kept for this library)')
  },
  onGrantDropped: () => console.log('    (the kept authorization was refused — asking again)'),
})

/** Strip what a filesystem rejects, and the trailing dots and spaces Windows drops anyway. */
export function sanitizeFilename(title, fallback = 'untitled') {
  const cleaned = String(title ?? '')
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
  return cleaned === '' ? fallback : cleaned
}

/** The destination path for one converted attachment. */
export function destinationFor({ targetDir, parentTitle, fallbackKey, extension = 'pdf' }) {
  const dir = String(targetDir ?? '').replace(/[\\/]+$/, '')
  return join(dir, `${sanitizeFilename(parentTitle, fallbackKey)}.${extension}`)
}

/** Whether two local files are byte-identical. Compares size first, then in 1 MiB chunks. */
export async function filesEqual(pathA, pathB) {
  const [a, b] = [statSync(pathA), statSync(pathB)]
  if (a.size !== b.size) return false
  if (a.size === 0) return true
  const chunkSize = 1024 * 1024
  for (let offset = 0; offset < a.size; offset += chunkSize) {
    const length = Math.min(chunkSize, a.size - offset)
    const [left, right] = await Promise.all([readChunk(pathA, offset, length), readChunk(pathB, offset, length)])
    if (!left.equals(right)) return false
  }
  return true
}

function readChunk(path, offset, length) {
  return new Promise((resolveChunk, reject) => {
    const chunks = []
    const stream = createReadStream(path, { start: offset, end: offset + length - 1 })
    stream.on('data', (chunk) => chunks.push(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolveChunk(Buffer.concat(chunks)))
  })
}

/**
 * Create one linked attachment under a parent item.
 *
 * A failure that might have carried the request marks `error.sent`, so the caller searches for the
 * link instead of reporting a failure the next run would answer with a second link. A 4xx is the
 * library refusing, which is a different answer: nothing exists to look for.
 */
export async function createLinked(parentKey, storedPath, contentType, title) {
  writeAttempted = true
  const res = await gate.write('POST', '/api/users/0/items', [
    { itemType: 'attachment', parentItem: parentKey, linkMode: 'linked_file', contentType, path: storedPath, title },
  ])
  const body = res.status === 200 ? JSON.parse(res.text) : null
  const key = createdItemKey(body)
  if (key) return key
  const error = new Error(
    res.status === 200 ? 'create reported no success' : `create answered ${res.status}: ${res.text.slice(0, 300)}`,
  )
  if (isWriteAccepted(res.status) || mayHaveLanded(res.status)) error.sent = true
  error.status = res.status
  throw error
}

/**
 * The linked attachment a parent record now carries for one of the paths a plan may use, if any.
 *
 * The stored path is compared in both forms the library may hold - absolute and relative to the base
 * directory - with either separator and without case, because a file inside the base directory is
 * stored as a portable relative path.
 *
 * A failed children read is not evidence of "not linked": before a write that answer would create a
 * second link from a check that never happened, so the caller asks for `bestEffort: false` there. The
 * paths that run after a write keep the lenient default, because their own exit code already says the
 * outcome is unconfirmed.
 *
 * @param {string} parentKey The item the attachment would be filed under.
 * @param {string|Array<string>} paths One path, or every spelling the plan may have used.
 * @param {{bestEffort?: boolean}} [options] When `bestEffort` is true (the default) a failed children
 *   read means "not linked"; false rethrows it.
 * @returns {Promise<string|null>} The attachment key, or null.
 */
export async function findLink(parentKey, paths, { bestEffort = true } = {}) {
  const candidates = Array.isArray(paths) ? paths : [paths]
  let children
  try {
    children = await getJson(`/api/users/0/items/${parentKey}/children?format=json`)
  } catch (error) {
    if (bestEffort) return null
    throw error
  }
  if (!Array.isArray(children)) return null
  const hit = children.find(
    (child) => child.data?.linkMode === 'linked_file' && attachmentPathMatches(child.data?.path, candidates),
  )
  return hit ? hit.key : null
}

/** Read the new attachment back and check it says what was sent. Returns the item or undefined. */
export async function verifyLink(key, { parentKey, contentType }) {
  const item = await getJson(`/api/users/0/items/${key}`)
  const data = item?.data ?? {}
  return data.linkMode === 'linked_file' && data.parentItem === parentKey && data.contentType === contentType
    ? data
    : undefined
}

/**
 * Wake the library's full-text index drain by saving one note.
 *
 * A note save flags the note stale, and the app registers its background index drain when that
 * happens. Without this, an attachment created through the API is never indexed until the app is
 * restarted, because the drain is otherwise only registered when a startup pass finds work.
 *
 * The note is kept and reused: the next run updates it instead of creating another.
 */
export async function wakeIndexDrain() {
  const notes = await getJson('/api/users/0/items?itemType=note&limit=500&format=json')
  const existing = notes.find((note) => String(note.data?.note ?? '').includes(WAKE_NOTE_MARKER))
  const body = `<p>${WAKE_NOTE_MARKER} - safe to delete; one save of a note is what makes the library index attachments it did not create itself. Updated ${new Date().toISOString()}.</p>`
  if (existing) {
    const res = await gate.write('PATCH', `/api/users/0/items/${existing.key}`, { note: body }, {
      'If-Unmodified-Since-Version': String(existing.version),
    })
    return { key: existing.key, created: false, status: res.status }
  }
  const res = await gate.write('POST', '/api/users/0/items', [{ itemType: 'note', note: body }])
  if (res.status !== 200) return { key: null, created: false, status: res.status }
  const parsed = JSON.parse(res.text)
  return { key: createdItemKey(parsed), created: true, status: res.status }
}

/** Where Zotero keeps its profiles on this platform, as far as it can be guessed without the app. */
function defaultProfileRoot() {
  if (process.env.ZOTERO_PROFILE_DIR) return process.env.ZOTERO_PROFILE_DIR
  if (process.env.APPDATA) return join(process.env.APPDATA, 'Zotero', 'Zotero')
  if (process.env.HOME) return join(process.env.HOME, 'Library', 'Application Support', 'Zotero')
  return ''
}

/**
 * Zotero's linked-attachment base directory, when a profile records one.
 *
 * A linked file stored as an absolute path resolves only on this machine, so a link outside the base
 * directory is the one that breaks when the library is copied elsewhere. The local API exposes no
 * preference endpoint (`/api/users/0/settings` answers `{}`), so this reads the profile's `prefs.js`
 * when it is there and says nothing when it is not: an unknown base is not a finding.
 *
 * @param {string} [profileRoot] The directory holding `Profiles/<name>/prefs.js`; defaults to this platform's.
 * @returns {string} The configured directory, or '' when none could be read.
 */
export function baseAttachmentPath(profileRoot = defaultProfileRoot()) {
  if (!profileRoot || !existsSync(profileRoot)) return ''
  // The caller may name the directory that holds the profiles, or the application data directory one
  // level above it: Zotero keeps profiles under <app data>/Zotero/Zotero/Profiles/<name>/prefs.js on
  // Windows and under .../Zotero/Profiles/<name>/prefs.js on macOS.
  const roots = [profileRoot, join(profileRoot, 'Profiles')].filter((dir) => existsSync(dir))
  const names = []
  for (const root of roots) {
    try {
      for (const name of readdirSync(root)) names.push(join(root, name))
    } catch {
      // A root that cannot be listed is not a finding; the other root may still answer.
    }
  }
  for (const dir of names) {
    const file = join(dir, 'prefs.js')
    if (!existsSync(file)) continue
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const found = /user_pref\("extensions\.zotero\.baseAttachmentPath"\s*,\s*("(?:[^"\\]|\\.)*")\s*\)/.exec(text)
    if (!found) continue
    try {
      const value = JSON.parse(found[1])
      if (value) return value
    } catch {
      // A prefs line that is not a JSON string is not a base path; keep looking.
    }
  }
  return ''
}

/**
 * Whether a path sits inside a directory, compared the way this platform's filesystem compares.
 *
 * @param {string} file An absolute path.
 * @param {string} directory An absolute directory, or '' for "unknown", which answers true.
 * @returns {boolean} True when `file` is inside `directory`.
 */
export function isUnderDirectory(file, directory) {
  if (!directory) return true
  const clean = (text) => resolve(text).replace(/\\/g, '/').replace(/\/+$/, '')
  const inside = clean(directory)
  const target = clean(file)
  if (process.platform === 'win32') {
    return target.toLowerCase() === inside.toLowerCase() || target.toLowerCase().startsWith(`${inside.toLowerCase()}/`)
  }
  return target === inside || target.startsWith(`${inside}/`)
}

/** Compare an attachment path the way the library holds it: either separator, case-insensitive. */
export function normalizeAttachmentPath(path) {
  // Zotero answers a portable path with the internal prefix the app uses for it
  // ("attachments:name.pdf"); that prefix is not part of the path to compare.
  return String(path ?? '')
    .replace(/^attachments:/i, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

/** Whether a stored attachment path names one of the paths a plan may use. */
export function attachmentPathMatches(storedPath, candidates) {
  const stored = normalizeAttachmentPath(storedPath)
  if (!stored) return false
  return candidates.some((candidate) => normalizeAttachmentPath(candidate) === stored)
}

/**
 * The path Zotero should store for an attachment: a portable path relative to the base attachment
 * directory when the file sits inside it, and the absolute path otherwise.
 *
 * @param {string} file An absolute path to the file that would be linked.
 * @param {string} base The base attachment directory, or '' when none is known.
 * @returns {string} The path to store in the `linked_file` record.
 */
export function storedPathFor(file, base) {
  if (base && isUnderDirectory(file, base)) {
    const portable = relative(resolve(base), resolve(file)).replace(/\\/g, '/')
    if (portable !== '' && !portable.startsWith('..')) return portable
  }
  return resolve(file)
}
