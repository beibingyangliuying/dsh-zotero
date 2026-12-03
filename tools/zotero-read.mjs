#!/usr/bin/env node
// Read the owner's reference library: search it, inspect a record, and read an attachment's indexed
// text in slices. Read-only: this tool never writes, so it never asks for authorization.
//
// WHY THIS FILE EXISTS
//
// The reference library reached this preset through `mcp-zotero`, whose 35-tool surface (with its
// optional groups already off) cost 59,758 characters (~16,599 tokens) of prompt on EVERY request,
// and the DSH MCP client has no field that filters a server's tool list. The disciplines call a
// handful of those tools. This helper covers the reading half of that; the writing half is separate
// tools, each with its own gate.
//
// MEASURED TRAPS THIS FILE EXISTS TO HANDLE (all reproduced 2026-10-15 against Zotero 10.0.6)
//
//   * FULL TEXT IS KEYED BY THE ATTACHMENT, NOT THE RECORD. `/items/<parentKey>/fulltext` answers
//     HTTP 404. Reading a paper's text is therefore two steps - list the children, pick the
//     attachment, then fetch its text - and the tool reports WHICH attachment it read, because "which
//     file am I looking at" is part of the evidence.
//   * A FULL-TEXT SEARCH RETURNS MIXED ROWS. One `qmode=everything` query returned three `attachment`
//     rows (whose titles happened to be the paper titles), two `note` rows with EMPTY titles, and one
//     real record. Printing them as they arrive therefore shows duplicates and blank lines. Every row
//     is collapsed onto the record it belongs to, and the kind of each hit is stated.
//   * A HIT IN A FILE IS NOT A HIT IN THE RECORD. `qmode=everything` matches attachment text and note
//     bodies, so a record can answer a query its title, creators and year never mention - measured: a
//     search for a topic returned five records that only mention the term inside their PDFs. The tool
//     therefore prints where each record matched (`matchScope`), marks a record answered by a file row
//     `only : content`, and adds `also :` when the record's own fields carry the query after all - the
//     library never says why it matched, so no absence is ever inferred from a row kind.
//   * THERE IS NO "MATCHED WHERE" FIELD. The library reports the rows, not the reason. So this tool
//     says which row matched and which mode searched - never a claim the API did not make.
//   * `itemKey=a,b` IS NOT A PLAIN MULTI-GET. Asked for two keys, the library answered with six rows:
//     the two records AND their children. Every multi-get response is filtered back to the keys asked
//     for, or a record would silently acquire other people's children.
//   * `collections` IS A BARE STRING WHEN THERE IS ONE, AND `tags` IS `[{tag}]`. Both are normalised
//     in ./zotero-local-api.mjs, which is where the other tools read the same shapes.
//   * THE DEFAULT SEARCH MODE IS NOT FULL TEXT. `qmode=titleCreatorYear` searches titles, creators and
//     years only, so a paywalled paper the owner already holds looks absent (measured: 178 hits in
//     `everything` against 2 in the default). This tool therefore DEFAULTS TO `everything` and prints
//     the mode it used.
//
// Note for a human reading this by hand: the library answers HTTP/1.0, so use `curl.exe` rather than
// Invoke-WebRequest if you want to reproduce a call outside this tool.
//
// Usage:
//   node tools/zotero-read.mjs --search "contingencies" --limit 10
//   node tools/zotero-read.mjs --search "retrieval" --qmode titleCreatorYear --tag /done
//   node tools/zotero-read.mjs --item <itemKey>
//   node tools/zotero-read.mjs --fulltext <itemKey> --offset 0 --limit 12000
//   node tools/zotero-read.mjs --fulltext <itemKey> --grep "contingenc"
//   node tools/zotero-read.mjs --collections
//   node tools/zotero-read.mjs --collection <collectionKey>
//   node tools/zotero-read.mjs --collection <collectionKey> --screen [--screen-limit 300]
//   node tools/zotero-read.mjs --tags
//   node tools/zotero-read.mjs --items KEY1,KEY2,KEY3
//   node tools/zotero-read.mjs --match refs.bib --format bibtex
//   node tools/zotero-read.mjs --match - --format json < refs.json
//
// Exit codes: 0 answered | 1 the library could not answer, or the record has no such text | 2 usage.
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PERSONAL_LIBRARY,
  attachmentRef,
  changedItemsSince,
  childrenOf,
  filePathFrom,
  getJson,
  itemRef,
  itemTypeFields,
  itemTypes,
  libraryPrefix,
  libraryVersion,
  localRequest,
  locationKind,
  normalizeCollections,
  normalizeTags,
  parseLibrary,
  readItem,
  requireCollection,
  savedSearches,
  serverInfo,
  visibleText,
} from './zotero-local-api.mjs'
import { Refusal, UsageError, reportFailure, reportHelp, wantsHelp } from './refusal.mjs'

const QMODES = ['everything', 'titleCreatorYear']
/** The sort fields the library documents, and the direction it accepts. */
const SORT_FIELDS = ['dateModified', 'dateAdded', 'date', 'title', 'creator']
const SORT_DIRECTIONS = ['asc', 'desc']
/**
 * The sources one retrieval ranks.
 *
 * Annotations are the owner's own reading marks: a highlight and the comment beside it are evidence of
 * what the owner already judged worth keeping, so they rank beside the text rather than behind it.
 * They are fetched separately, because the plain children list of an attachment does not carry them
 * (measured 2026-11-26: `/items/<attachment>/children` answered 0 rows for a PDF holding five
 * annotations, while the same call with `?itemType=annotation` answered all five).
 */
const RETRIEVAL_SOURCES = ['abstract', 'notes', 'fulltext', 'annotations']
/** Word segmentation for BM25; locale-neutral, so a Chinese abstract is not one long token. */
const WORD_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'word' })
/** The library's own maximum page size for /items. */
const MAX_LIMIT = 100
const DEFAULT_LIMIT = 10
/** Characters of one attachment's text per read. Inside the shell tool's 16,000-character clip, so one slice arrives whole. */
const DEFAULT_READ_LIMIT = 12_000
/** A ceiling on `--limit` in fulltext mode, where the unit is characters rather than rows. */
const MAX_READ_LIMIT = 100_000
/** A type listing pages through the library, so it may print more than one page of 100. */
const DEFAULT_ENUMERATION_LIMIT = 100
const MAX_ENUMERATION_LIMIT = 1_000
/** How many keys one multi-get may ask for. */
const MULTI_GET_CHUNK = 50
const ATTACHMENT_PREFERENCE = ['application/pdf', 'application/epub+zip', 'text/html']
/** Rows per request when screening a whole collection. The library's own page size for /items. */
const SCREEN_PAGE = 100
/** Characters of one abstract per screened record. 100 records at 300 characters is ~30k, inside a
 *  single report; the default batch of a sweep is far smaller than that. */
const DEFAULT_SCREEN_LIMIT = 300
/** A ceiling on how many rows a screening pass will read, so a runaway collection stops loudly. */
const SCREEN_CAP = 2_000
/** Keys one `--items` call may read, matching the library's multi-get chunk. */
const BATCH_LIMIT = 50
/** Reference-file formats `--match` understands. */
const REFERENCE_FORMATS = ['bibtex', 'json']

/**
 * How many rows a plain `--collection` listing reads before it stops and says so.
 *
 * `--limit` counts RECORDS there, and this library's "04-2" collection answers 56 rows for 12 records,
 * so a row-sized page would show ten notes and no papers. Enough rows to find a few records, few enough
 * that a listing stays one or two requests; `--screen` is the pass that reads a whole collection.
 */
const LISTING_SCAN = 400
/** The file-side reader, named in a `fix` line only as an absolute, runnable path. */
const PDF_TOOL = fileURLToPath(new URL('./zotero-pdf.mjs', import.meta.url))
/** The two programs a missing reference is handed to, named the same way. */
const WRITE_TOOL = fileURLToPath(new URL('./zotero-write.mjs', import.meta.url))
const METADATA_TOOL = fileURLToPath(new URL('./metadata.mjs', import.meta.url))

/**
 * The URI Zotero itself registers for one item - the one a click opens.
 *
 * `itemRef` is this tool's own grammar for replaying a library API call
 * (`zotero://user/0/item/<key>`); Zotero's application scheme spells the library differently, and only
 * these forms select anything when clicked. A read prints both: the ref for a later write, this one
 * for the reader.
 *
 * @param {string} key The item key.
 * @param {{type: string, id: number}} [library] The library.
 * @returns {string} `zotero://select/library/items/<key>` or `zotero://select/groups/<id>/items/<key>`.
 */
export function itemUri(key, library = PERSONAL_LIBRARY) {
  return library.type === 'group'
    ? `zotero://select/groups/${library.id}/items/${key}`
    : `zotero://select/library/items/${key}`
}

/**
 * The URI that opens one attachment's file, at a page when one is known.
 *
 * @param {string} key The attachment key.
 * @param {number|null} page A 1-based page number, or null to open the file where it was left.
 * @param {{type: string, id: number}} [library] The library.
 * @returns {string} `zotero://open-pdf/library/items/<key>[?page=N]`.
 */
export function attachmentUri(key, page, library = PERSONAL_LIBRARY) {
  const base =
    library.type === 'group'
      ? `zotero://open-pdf/groups/${library.id}/items/${key}`
      : `zotero://open-pdf/library/items/${key}`
  return Number.isInteger(page) && page > 0 ? `${base}?page=${page}` : base
}

/**
 * What one search row IS, and which record it belongs to.
 *
 * @param {object} row A row as the library returns it.
 * @returns {{kind: 'item'|'attachment'|'note', key: string, parentKey: string, contentType: string, title: string, record: object|null}}
 *   `record` is the row's own `data` only when the row is a record; an attachment or a note belongs
 *   to the item it hangs on, and that item has to be fetched separately.
 */
export function classifyHit(row) {
  const data = row?.data ?? {}
  const kind = data.itemType === 'attachment' || data.itemType === 'note' ? data.itemType : 'item'
  return {
    kind,
    key: row.key,
    parentKey: kind === 'item' ? row.key : (data.parentItem ?? row.key),
    contentType: data.contentType ?? '',
    title: data.title ?? '',
    record: kind === 'item' ? data : null,
  }
}

/**
 * Collapse rows onto the records they belong to, preserving the order the library returned.
 *
 * @param {object[]} rows Search rows.
 * @returns {Array<{parentKey: string, record: object|null, sources: Array<{key: string, kind: string, contentType: string}>}>}
 *   One entry per record. Two rows about the same record are two `sources`, so a record matched both
 *   by its metadata and inside an attachment's text is still printed once.
 */
export function groupHits(rows) {
  const groups = new Map()
  for (const row of rows) {
    const hit = classifyHit(row)
    const group = groups.get(hit.parentKey) ?? { parentKey: hit.parentKey, record: null, sources: [] }
    group.sources.push({ key: hit.key, kind: hit.kind, contentType: hit.contentType })
    if (hit.record) group.record = hit.record
    groups.set(hit.parentKey, group)
  }
  return [...groups.values()]
}

/**
 * Where the rows that named a record matched, in the words a reader can act on.
 *
 * The library answers rows and no "matched because" field, so this states WHICH ROW came back, never a
 * reason the API gave. The distinction matters at the only question this tool is asked with a search: a
 * record answered by its own row matched somewhere in its metadata, while a record answered by an
 * attachment or note row matched inside a file. Neither says why, and a file row in particular does not
 * establish that the title, creators or year lack the query - only `metadataMentions` checks that, and
 * only to add a positive.
 *
 * @param {{sources: Array<{kind: string}>}} group One grouped record.
 * @returns {string} `'metadata'`, `'text'`, `'notes'`, or a `+`-joined combination of them.
 */
export function matchScope(group) {
  const kinds = new Set((group?.sources ?? []).map((source) => source.kind))
  const parts = [
    kinds.has('item') ? 'metadata' : '',
    kinds.has('note') ? 'notes' : '',
    kinds.has('attachment') ? 'text' : '',
  ].filter(Boolean)
  return parts.join('+') || 'unknown'
}

/**
 * Whether a record's own metadata carries the query, compared the way this file compares titles.
 *
 * This exists to stop a body hit from being read as a topical one: a record answered by a file or note
 * row is reported as such, and this says whether the record's own fields carry the same terms, so a
 * metadata hit that merely arrived as a file row is not mistaken for a hit in the file alone. A
 * mismatch prints nothing - the library's index can match a phrase this comparison does not, and
 * claiming "the title lacks it" from a miss would be exactly the over-claim this file avoids.
 *
 * @param {object|null} record The record the rows belong to.
 * @param {string} query What was searched for.
 * @returns {boolean} True when title, abstract, date or a creator's name carries the query.
 */
export function metadataMentions(record, query) {
  const needle = normalizeTitle(query)
  if (!needle || !record) return false
  const name = (creator) => creator?.name || [creator?.firstName, creator?.lastName].filter(Boolean).join(' ')
  const haystack = normalizeTitle(
    [record.title, record.abstractNote, record.date, ...(record.creators ?? []).map(name)].filter(Boolean).join(' '),
  )
  return haystack.includes(needle)
}

/**
 * The 4-digit year out of a date the library stores as free text.
 *
 * `data.date` is whatever the record says - "2012", "09/2019", "n.d.", or a full range - so slicing
 * its first four characters produces things like "09/2". The year is found, or reported as absent.
 *
 * @param {string} dateText The record's date field.
 * @returns {string} The year, or '' when the text holds none.
 */
export function yearOf(dateText) {
  return String(dateText ?? '').match(/(1[5-9]\d\d|20\d\d)/)?.[1] ?? ''
}

/**
 * The attachment a reading should use: the first of the preferred content types that exists.
 *
 * @param {object[]} children Child items as the library returns them.
 * @param {string[]} [preference] Content types in the order they should be tried.
 * @returns {{key: string, contentType: string, linkMode: string, title: string}|null} `null` when the
 *   record has no readable attachment at all - which the caller must report rather than guess around.
 */
export function pickAttachment(children, preference = ATTACHMENT_PREFERENCE) {
  const attachments = children.filter((child) => child?.data?.itemType === 'attachment')
  for (const contentType of preference) {
    const found = attachments.find((child) => child.data.contentType === contentType)
    if (found) {
      return {
        key: found.key,
        contentType: found.data.contentType,
        linkMode: found.data.linkMode ?? '',
        title: found.data.title ?? '',
      }
    }
  }
  return null
}

/**
 * Order collections into a tree by their own parent links.
 *
 * @param {object[]} rows Rows from `/collections`.
 * @returns {Array<{key: string, name: string, count: number, children: object[]}>} Roots, each with
 *   its descendants nested; a collection whose parent is missing is treated as a root rather than
 *   dropped.
 */
export function buildCollectionTree(rows) {
  const nodes = new Map(
    rows.map((row) => [
      row.key,
      { key: row.key, name: row.data?.name ?? '(unnamed)', count: row.meta?.numItems ?? 0, children: [] },
    ]),
  )
  const roots = []
  for (const row of rows) {
    const node = nodes.get(row.key)
    const parent = row.data?.parentCollection ? nodes.get(row.data.parentCollection) : undefined
    ;(parent ? parent.children : roots).push(node)
  }
  return roots
}

/**
 * One slice of a long text, with what is left on either side.
 *
 * @param {string} content The whole text.
 * @param {{offset?: number, limit?: number}} [options] 0-based offset and slice length.
 * @returns {{text: string, from: number, to: number, total: number, nextOffset: number|null}} The
 *   slice and its position; `nextOffset` is null at the end of the text.
 */
export function sliceText(content, { offset = 0, limit = DEFAULT_READ_LIMIT } = {}) {
  const total = content.length
  const from = Math.max(0, Math.min(offset, total))
  const to = Math.min(total, from + Math.max(0, limit))
  return { text: content.slice(from, to), from, to, total, nextOffset: to < total ? to : null }
}

/**
 * Passages around a term, for the "read only what answers the question" rung of the reading ladder.
 *
 * @param {string} content The whole text.
 * @param {string} term What to look for, case-insensitively.
 * @param {{window?: number, max?: number}} [options] Characters of context on each side, and a cap on
 *   the number of passages.
 * @returns {Array<{index: number, excerpt: string}>} Matching passages, whitespace collapsed, in the
 *   order they appear.
 */
export function findPassages(content, term, { window = 200, max = 20 } = {}) {
  if (!term) return []
  const needle = term.toLowerCase()
  const haystack = content.toLowerCase()
  const passages = []
  let index = haystack.indexOf(needle)
  while (index !== -1 && passages.length < max) {
    const start = Math.max(0, index - window)
    const end = Math.min(content.length, index + needle.length + window)
    passages.push({ index, excerpt: content.slice(start, end).replace(/\s+/g, ' ') })
    index = haystack.indexOf(needle, index + needle.length)
  }
  return passages
}

/**
 * Where a note's own sections start.
 *
 * A section note is `<h2>`/`<h3>` blocks over `<p>` prose, and reading a 10k-character note whole to
 * find one section is the most expensive read this tool offers: measured, one 7th-section note was
 * 9,795 visible characters against 27 headings that name every part of it. The offsets are characters
 * of {@link visibleText}'s output, so they are usable as `--offset` with no conversion.
 *
 * Offsets are found by SEARCHING for each block's visible text in order, which stays correct however
 * the application rewrote the markup; the cost is that a heading whose text also occurs earlier in the
 * prose points at the earlier occurrence, so the listing is a map and `--grep` is the ruler.
 *
 * @param {string} html Note body as the library stores it.
 * @param {{maxHeadings?: number}} [options] Cap on the entries returned.
 * @returns {{text: string, kind: 'heading'|'paragraph', headings: Array<{level: number, text: string, offset: number, length: number}>, total: number}}
 *   The visible text, which rungs were found, and each one's offset and run length.
 */
export function noteHeadings(html, { maxHeadings = 120 } = {}) {
  const source = String(html ?? '')
  const text = visibleText(source)
  const scan = (pattern) => {
    const found = []
    let cursor = 0
    for (const match of source.matchAll(pattern)) {
      const label = visibleText(match[2])
      if (!label) continue
      const at = text.indexOf(label, cursor)
      if (at === -1) continue
      found.push({ group: match[1], text: label, offset: at })
      cursor = at + label.length
    }
    return found
  }
  let kind = 'heading'
  let blocks = scan(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi)
  if (blocks.length === 0) {
    // A note written as plain paragraphs has no headings; the paragraphs are then the sections, which
    // is still cheaper than the whole body and does not pretend to a structure the body has not got.
    kind = 'paragraph'
    blocks = scan(/<(p)[^>]*>([\s\S]*?)<\/\1>/gi)
  }
  const levelOf = (block) => (kind === 'heading' ? Number(block.group) : 0)
  const headings = blocks.map((block, index) => {
    let end = text.length
    for (let next = index + 1; next < blocks.length; next += 1) {
      if (kind === 'paragraph' || levelOf(blocks[next]) <= levelOf(block)) {
        end = blocks[next].offset
        break
      }
    }
    return { level: levelOf(block), text: block.text, offset: block.offset, length: Math.max(0, end - block.offset) }
  })
  return { text, kind, headings: headings.slice(0, maxHeadings), total: headings.length }
}


/**
 * Split text into the tokens BM25 scores.
 *
 * `Intl.Segmenter` is used rather than a whitespace split because the preset is domain-neutral: a
 * Chinese abstract has no spaces, and a whitespace tokenizer would treat a whole sentence as one term.
 * Punctuation and symbols carry no term, so they are dropped.
 *
 * @param {string} text Any text.
 * @returns {string[]} Lowercased word-like tokens, in order.
 */
export function tokenize(text) {
  const tokens = []
  for (const part of WORD_SEGMENTER.segment(String(text ?? '').toLowerCase())) {
    if (part.isWordLike) tokens.push(part.segment)
  }
  return tokens
}

/**
 * Split one long text into overlapping chunks a reader can cite by offset.
 *
 * The cut prefers a line, a sentence end or a space near the size limit, so a passage does not start
 * mid-word; the overlap keeps a sentence that straddles the cut retrievable from either side.
 *
 * @param {string} text The whole text.
 * @param {{size?: number, overlap?: number}} [options] Chunk size and overlap, in characters.
 * @returns {Array<{text: string, from: number, to: number}>} Chunks with their offsets in `text`.
 */
export function chunkText(text, { size = 1200, overlap = 200 } = {}) {
  const value = String(text ?? '')
  const chunks = []
  for (let from = 0; from < value.length; ) {
    let to = Math.min(value.length, from + Math.max(1, size))
    if (to < value.length) {
      const window = value.slice(from, to)
      const boundary = Math.max(window.lastIndexOf('\n'), window.lastIndexOf('. '), window.lastIndexOf(' '))
      if (boundary > Math.floor(window.length / 2)) to = from + boundary + 1
    }
    chunks.push({ text: value.slice(from, to), from, to })
    if (to >= value.length) break
    let next = Math.max(from + 1, to - Math.max(0, overlap))
    // Start the next chunk on a word boundary when one is close, so a passage does not begin
    // mid-word merely because the overlap landed there. The offset is adjusted with it.
    const space = value.indexOf(' ', next)
    if (space !== -1 && space < to) next = space + 1
    from = next
  }
  return chunks
}

/**
 * Rank passage candidates against a query with Okapi BM25.
 *
 * A candidate is any object with a `text`; the result is the same object plus a `score`, sorted by
 * score and stable within one call. A candidate with no query term scores nothing and is dropped, so
 * "no passage answers this" is an empty list rather than a weakly relevant one.
 *
 * @param {Array<{text: string, order?: number}>} documents The candidates.
 * @param {string} query The user's terms.
 * @param {{limit?: number, k1?: number, b?: number}} [options] Ranking knobs.
 * @returns {Array<object>} The matching candidates, best first, with `score`.
 */
export function rankPassages(documents, query, { limit = 4, k1 = 1.5, b = 0.75 } = {}) {
  const queryTokens = [...new Set(tokenize(query))]
  if (queryTokens.length === 0 || documents.length === 0) return []
  const lengths = documents.map((document) => tokenize(document.text).length)
  const averageLength = lengths.reduce((sum, length) => sum + length, 0) / documents.length || 1
  const documentFrequency = new Map()
  const frequencies = documents.map((document) => {
    const counts = new Map()
    for (const token of tokenize(document.text)) counts.set(token, (counts.get(token) ?? 0) + 1)
    for (const token of counts.keys()) documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1)
    return counts
  })
  const scored = documents.map((document, index) => {
    let score = 0
    for (const token of queryTokens) {
      const frequency = frequencies[index].get(token) ?? 0
      if (frequency === 0) continue
      const df = documentFrequency.get(token) ?? 0
      const idf = Math.log(1 + (documents.length - df + 0.5) / (df + 0.5))
      score += idf * ((frequency * (k1 + 1)) / (frequency + k1 * (1 - b + (b * lengths[index]) / averageLength)))
    }
    return { ...document, score }
  })
  return scored
    .filter((document) => document.score > 0)
    .sort((a, b) => b.score - a.score || (a.order ?? 0) - (b.order ?? 0))
    .slice(0, limit)
}

const USAGE =
  'usage: node tools/zotero-read.mjs --search "<query>" [--qmode everything|titleCreatorYear] [--limit N] [--tag TAG]\n' +
  '                                  [--sort FIELD] [--direction asc|desc] [--item-type TYPE] [--trash]\n' +
  '                                  # qmode=everything also matches a file\'s text and note bodies; such a hit is\n' +
  '                                  # marked "only : content": it shows the term is in the file, not in the metadata\n' +
  '       node tools/zotero-read.mjs --item-type <type> [--limit N] [--offset N] [--sort FIELD]\n' +
  '                                  # every record of one type: the filter alone, without a query. The\n' +
  '                                  # library leaves trashed records out of its type index, so the\n' +
  '                                  # listing is live records only.\n' +
  '       node tools/zotero-read.mjs --item <key> [--offset N] [--limit N] [--grep TERM | --headings]\n' +
'                                  [--paths]   # each attachment\'s resolved location, and whether its link is\n' +
'                                  # portable (inside Zotero\'s base attachment directory) or absolute\n' +
  '                                  # a note prints its body; --grep reads the paragraphs that mention a\n' +
  '                                  # term, --headings lists the note\'s own headings with their offsets\n' +
  '       node tools/zotero-read.mjs --fulltext <key> [--attachment <key>] [--offset N] [--limit N] [--grep TERM]\n' +
  '       node tools/zotero-read.mjs --retrieve <key> --query "<terms>" [--passages N]\n' +
  '                                  [--sources abstract,notes,fulltext,annotations]\n' +
  '                                  # annotations are the owner\'s highlights and the comments beside them;\n' +
  '                                  # every passage ends with the zotero:// link that opens it\n' +
  '       node tools/zotero-read.mjs --locate <key>   # the best attachment: a local path or a web URL\n' +
  '       node tools/zotero-read.mjs --collections | --collection <key> [--all-rows] | --tags\n' +
  '       node tools/zotero-read.mjs --changes [--since N]   # baseline, or what changed after a version\n' +
  '       node tools/zotero-read.mjs --item-types | --item-fields <type> | --saved-searches\n' +
  '       node tools/zotero-read.mjs --find-doi <doi>   # is that work already in this library?\n' +
  '       node tools/zotero-read.mjs --items <key,key,...>   # up to 50 records in one pass\n' +
  '       node tools/zotero-read.mjs --match <file|-> [--format bibtex|json]\n' +
  '                                  # which references are already here, and where they differ\n' +
  '       node tools/zotero-read.mjs --collection <key> --screen [--screen-limit N]\n' +
  '       [--library user:0|group:<id>] [--json]\n' +
  '       --find-doi answers by identifier, and a candidate whose DOI field is EMPTY is listed apart\n' +
  '       from one that carries a different DOI: neither confirms nor denies the work, so both are shown.\n' +
  '       When nothing carries the DOI, the one query that leaves the machine is made: the DOI is\n' +
  '       looked up at api.crossref.org for its registered title, and that title is searched instead\n' +
  '       (8 s, and a failure simply answers nothing) - an empty DOI field hides a held record often.\n' +
  '       --match prints, under each MISSING reference, the command that would fetch and create it - a\n' +
  '       dry run; add --write to the printed command to create the record.\n' +
  '       --limit counts ROWS for a search (at most 100, the library\'s page size) or a type listing (at\n' +
  '       most 1000, paging 100 at a time) and CHARACTERS for a\n' +
  '       read (default 12000, at most 100000). A note costs its own length on every read, so --headings\n' +
  '       and then --offset is the cheap way into one section of a long one.\n' +
  '       --json reports a record with its children\'s metadata only: a child note\'s stored body is left\n' +
  '       out (its length is in `noteCharacters`), so read that note with --item <noteKey> --json.\n' +
  '       --collection lists RECORDS, counting --limit in records and hiding the notes and attachments\n' +
  '       filed beside them; --all-rows lists every member of the collection instead.\n' +
  '       --screen enumerates a whole collection and prints one abstract per record; --screen-limit sets\n' +
  '       the characters printed per abstract (default 300). --limit does not apply to a screening pass.'

/**
 * Read the command line.
 *
 * @param {string[]} argv Arguments after the script name.
 * @returns {object} The requested mode and its options.
 * @throws {UsageError} On a usage error; the CLI turns that into exit code 2.
 */
export function parseArgs(argv) {
  const options = {
    mode: '',
    value: '',
    qmode: 'everything',
    limit: DEFAULT_LIMIT,
    limitRaw: undefined,
    offset: 0,
    tags: [],
    attachment: '',
    grep: '',
    headings: false,
    paths: false,
    allRows: false,
    screen: false,
    screenLimit: DEFAULT_SCREEN_LIMIT,
    json: false,
    libraryRaw: '',
    library: PERSONAL_LIBRARY,
    sort: '',
    direction: '',
    itemType: '',
    trash: false,
    query: '',
    passages: 4,
    passagesGiven: false,
    sourcesRaw: '',
    sources: [...RETRIEVAL_SOURCES],
    since: null,
    sinceRaw: '',
    keys: [],
    format: '',
  }
  const integer = (name, raw, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
    const parsed = Number(raw)
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      throw new UsageError(`--${name} takes an integer between ${min} and ${max}, got '${raw}'`)
    }
    return parsed
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const next = argv[index + 1]
    switch (flag) {
      case '--search':
      case '--item':
      case '--fulltext':
      case '--locate':
      case '--retrieve':
      case '--collection':
      case '--find-doi':
      case '--item-fields':
      case '--items':
      case '--match':
        if (options.mode) throw new UsageError('pass one mode, not two')
        if (!next) throw new UsageError(`${flag} needs a value`)
        options.mode = flag.slice(2)
        options.value = next
        index += 1
        break
      case '--format':
        options.format = next ?? ''
        index += 1
        break
      case '--collections':
      case '--tags':
      case '--item-types':
      case '--saved-searches':
      case '--changes':
        if (options.mode) throw new UsageError('pass one mode, not two')
        options.mode = flag.slice(2)
        break
      case '--library':
        options.libraryRaw = next ?? ''
        index += 1
        break
      case '--sort':
        if (!SORT_FIELDS.includes(next)) throw new UsageError(`--sort takes one of ${SORT_FIELDS.join(', ')}, got '${next}'`)
        options.sort = next
        index += 1
        break
      case '--direction':
        if (!SORT_DIRECTIONS.includes(next)) {
          throw new UsageError(`--direction takes one of ${SORT_DIRECTIONS.join(', ')}, got '${next}'`)
        }
        options.direction = next
        index += 1
        break
      case '--item-type':
        if (!next) throw new UsageError('--item-type needs an item type (for example journalArticle)')
        options.itemType = next
        index += 1
        break
      case '--trash':
        options.trash = true
        break
      case '--since':
        options.since = integer('since', next, { min: 0 })
        options.sinceRaw = next
        index += 1
        break
      case '--query':
        options.query = next ?? ''
        index += 1
        break
      case '--passages':
        options.passages = integer('passages', next, { min: 1, max: 20 })
        options.passagesGiven = true
        index += 1
        break
      case '--sources':
        options.sourcesRaw = next ?? ''
        index += 1
        break
      case '--qmode':
        if (!QMODES.includes(next)) throw new UsageError(`--qmode takes one of ${QMODES.join(', ')}, got '${next}'`)
        options.qmode = next
        index += 1
        break
      case '--limit':
        // Validated after the mode is known: rows for a search, characters for a read.
        options.limitRaw = next
        index += 1
        break
      case '--offset':
        options.offset = integer('offset', next)
        index += 1
        break
      case '--tag':
        if (!next) throw new UsageError('--tag needs a tag')
        options.tags.push(next)
        index += 1
        break
      case '--attachment':
        options.attachment = next ?? ''
        index += 1
        break
      case '--grep':
        options.grep = next ?? ''
        index += 1
        break
      case '--headings':
        options.headings = true
        break
      case '--all-rows':
        options.allRows = true
        break
      case '--screen':
        options.screen = true
        break
      case '--screen-limit':
        options.screenLimit = integer('screen-limit', next, { min: 60, max: 2_000 })
        index += 1
        break
      case '--paths':
        options.paths = true
        break
      case '--json':
        options.json = true
        break
      default:
        throw new UsageError(`unrecognised argument '${flag}'`)
    }
  }
  if (!options.mode && options.itemType !== '') {
    // A type on its own is a question a reader asks constantly - "which attachments are web snapshots?",
    // "list the preprints" - and with `--search` the type is only a filter on a query. The mode is the
    // same flag without a query, so nothing has to be remembered beyond the flag itself.
    options.mode = 'items-of-type'
    options.value = options.itemType
  }
  if (!options.mode) throw new UsageError('pass one mode (--search, --item, --items, --fulltext, --retrieve, --locate, --collections, --collection, --tags, --changes, --item-types, --item-fields, --saved-searches, --find-doi, --match, --item-type <type> alone)')
  try {
    options.library = parseLibrary(options.libraryRaw)
  } catch (error) {
    throw new UsageError(error.message)
  }
  const searchOnly = options.sort !== '' || options.direction !== '' || options.itemType !== '' || options.trash
  if (searchOnly && options.mode !== 'search' && options.mode !== 'items-of-type') {
    throw new UsageError('--sort, --direction, --item-type and --trash apply to --search or to --item-type <type> alone')
  }
  if (options.mode === 'items-of-type' && options.trash) {
    // Measured on Zotero 10.0.8: `itemType=attachment&includeTrashed=1` answers 500 rows with the Trash
    // and 500 without it, while the library holds 5 trashed attachments. The type index leaves trashed
    // records out, so a flag that promised to add them would be a lie told by the tool, not the library.
    throw new UsageError(
      '--trash does not apply to --item-type: the library leaves trashed records out of its type index, so this listing cannot include them. Read a trashed record by key with --item <key>.',
    )
  }
  const retrievalOnly = options.query !== '' || options.passagesGiven || options.sourcesRaw !== ''
  if (options.mode === 'retrieve') {
    if (!options.query.trim()) throw new UsageError('--retrieve needs --query "<terms>"')
    if (options.sourcesRaw !== '') {
      const requested = options.sourcesRaw.split(',').map((source) => source.trim()).filter(Boolean)
      if (requested.length === 0) throw new UsageError(`--sources needs at least one of ${RETRIEVAL_SOURCES.join(', ')}`)
      for (const source of requested) {
        if (!RETRIEVAL_SOURCES.includes(source)) {
          throw new UsageError(`--sources takes ${RETRIEVAL_SOURCES.join(', ')}, got '${source}'`)
        }
      }
      options.sources = [...new Set(requested)]
    }
  } else if (retrievalOnly) {
    throw new UsageError('--query, --passages and --sources apply to --retrieve only')
  }
  if (options.sinceRaw !== '' && options.mode !== 'changes') {
    throw new UsageError('--since applies to --changes only')
  }
  if (options.screen && options.mode !== 'collection') {
    throw new UsageError('--screen applies to --collection <key> only')
  }
  if (options.paths && options.mode !== 'item') {
    // Narrow on purpose: --locate already answers for one record, and any listing would ask the
    // library once per attachment row - a cost the reader has not agreed to by asking for a list.
    throw new UsageError('--paths applies to --item only: --locate answers one record, and a listing would ask the library once per attachment row')
  }
  // A screening pass pages the collection itself, so a row limit on top of it would be a second,
  // conflicting notion of "how much of the collection". The character budget is `--screen-limit`.
  if (options.screen && options.limitRaw !== undefined) {
    throw new UsageError('--screen reads every row of the collection; set --screen-limit for the characters per abstract, not --limit')
  }
  if (options.allRows && options.mode !== 'collection') {
    throw new UsageError('--all-rows lists every member of a collection, so it applies to --collection <key> only')
  }
  if (options.allRows && options.screen) {
    throw new UsageError('--screen separates records from notes already, so --all-rows has nothing to add')
  }
  // Both `--grep` and `--headings` read a note's TEXT, which only a note has. The item a reader
  // probably means is the record, so the refusal names the command that would work - the silent no-op
  // these flags used to be is what made a 10k-character read look like the only option.
  if (options.headings && options.grep) {
    throw new UsageError(
      'pass --grep or --headings, not both: one reads the paragraphs around a term, the other lists where the sections start',
    )
  }
  if (options.headings && options.mode !== 'item') {
    throw new UsageError("--headings lists a note's own headings, so it applies to --item <noteKey> only")
  }
  // `--item` counts characters too, because a note's body is what an item read of a note returns.
  const reading = options.mode === 'fulltext' || options.mode === 'item'
  const listing = options.mode === 'items-of-type'
  options.limit = reading ? DEFAULT_READ_LIMIT : listing ? DEFAULT_ENUMERATION_LIMIT : DEFAULT_LIMIT
  if (options.limitRaw !== undefined) {
    options.limit = integer('limit', options.limitRaw, {
      min: 1,
      max: reading ? MAX_READ_LIMIT : listing ? MAX_ENUMERATION_LIMIT : MAX_LIMIT,
    })
  }
  if (options.format !== '' && options.mode !== 'match') {
    throw new UsageError('--format says how to read a --match file; it applies to --match only')
  }
  if (options.mode === 'items') {
    if (options.limitRaw !== undefined) {
      throw new UsageError('--items reads exactly the keys it is given; --limit does not apply')
    }
    if (options.offset !== 0 || options.grep !== '' || options.headings) {
      throw new UsageError('--items returns each record whole; --offset, --grep and --headings apply to one --item read')
    }
    options.keys = parseItemKeys(options.value)
  }
  if (options.mode === 'match') {
    if (options.format === '') options.format = /\.json$/i.test(options.value) ? 'json' : 'bibtex'
    if (!REFERENCE_FORMATS.includes(options.format)) {
      throw new UsageError(`--format takes ${REFERENCE_FORMATS.join(' or ')}, got '${options.format}'`)
    }
  }
  return options
}

/**
 * The item keys one `--items` call reads, deduplicated and validated.
 *
 * Keys are refused before a request is made: a typo would otherwise come back as one 404 among fifty
 * records, which reads like a missing paper rather than a bad argument.
 *
 * @param {string} raw The flag value, comma-separated.
 * @returns {string[]} Distinct keys in first-seen order.
 * @throws {UsageError} On an empty list, more than {@link BATCH_LIMIT} keys, or a key of the wrong shape.
 */
export function parseItemKeys(raw) {
  const keys = String(raw ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean)
  if (keys.length === 0) throw new UsageError('--items needs at least one item key')
  if (keys.length > BATCH_LIMIT) {
    throw new UsageError(`--items reads at most ${BATCH_LIMIT} keys at a time, got ${keys.length}`)
  }
  const malformed = keys.filter((key) => !/^[A-Z0-9]{8}$/.test(key))
  if (malformed.length > 0) {
    throw new UsageError(`not an item key: ${malformed.join(', ')} (a key is eight uppercase letters or digits)`)
  }
  return [...new Set(keys)]
}

/**
 * The rows of a multi-get that were actually asked for.
 *
 * Measured: `?itemKey=a,b` answers with the two records AND their children - asked for two keys, the
 * library returned six rows. Mapping that response unfiltered would attach another record's children
 * to this one, silently and only sometimes.
 *
 * @param {object[]} rows The response rows.
 * @param {string[]} keys The keys that were requested.
 * @returns {Map<string, object>} key -> `data`, for the requested keys only.
 */
export function selectRequested(rows, keys) {
  const wanted = new Set(keys)
  return new Map(rows.filter((row) => wanted.has(row.key)).map((row) => [row.key, row.data]))
}

/** A read that also reports the library's own total, which is the search scope the discipline records. */
async function paginatedJson(path) {
  const res = await localRequest('GET', path)
  if (res.status !== 200) throw new Error(`${path} answered ${res.status}: ${res.text.slice(0, 200)}`)
  return { rows: JSON.parse(res.text), total: Number(res.headers['total-results'] ?? 0) }
}

/** Records by key, asking for at most `MULTI_GET_CHUNK` at a time and keeping only what was asked for. */
async function recordsByKey(keys, library) {
  const records = new Map()
  for (let start = 0; start < keys.length; start += MULTI_GET_CHUNK) {
    const chunk = keys.slice(start, start + MULTI_GET_CHUNK)
    const rows = await getJson(`${libraryPrefix(library)}/items?itemKey=${chunk.join(',')}&format=json`)
    for (const [key, data] of selectRequested(rows, chunk)) records.set(key, data)
  }
  return records
}

/** Collection key -> name, for printing a record's filing in words rather than as bare keys. */
async function collectionNames(library) {
  const rows = await getJson(`${libraryPrefix(library)}/collections?format=json&limit=200`)
  return new Map(rows.map((row) => [row.key, row.data?.name ?? '(unnamed)']))
}

/**
 * The header every mode prints, so a report always says which library answered.
 *
 * `--json` is for a machine, so the header goes to stderr there and stdout stays parseable - the rule
 * the other helpers already follow (measured: `zotero-section-note.mjs --item <key> --json` answers
 * pure JSON), and a header line in front of it is what made every consumer strip the first line.
 *
 * @param {boolean} [json] Whether this run's stdout is machine-readable.
 */
async function printIdentity(json = false) {
  const info = await serverInfo()
  const write = json ? console.error : console.log
  write(`library : Zotero ${info.version} · server ${info.id}`)
}

function describeCreators(creators = []) {
  if (creators.length === 0) return 'none'
  const names = creators.map((c) => c.name ?? [c.firstName, c.lastName].filter(Boolean).join(' '))
  const shown = names.length <= 4 ? names : [...names.slice(0, 3), 'et al.']
  return `${names.length}  (${shown.join('; ')})`
}

/** The one-line author form a search result uses, so triage does not need a second read. */
export function shortCreators(creators = []) {
  const names = creators.map((creator) => creator?.name ?? creator?.lastName ?? '').filter(Boolean)
  if (names.length === 0) return ''
  if (names.length === 1) return names[0]
  if (names.length === 2) return `${names[0]} & ${names[1]}`
  return `${names[0]} et al.`
}

/**
 * The citation-relevant fields a record carries, keyed by the label a citation uses.
 *
 * The library stores different fields for different item types: a journal article carries
 * `publicationTitle`, a conference paper `proceedingsTitle`, a book `publisher`, a thesis `university`.
 * One label may therefore be filled from several fields; the first non-empty one wins.
 */
const CITATION_SOURCES = [
  ['venue', ['publicationTitle', 'proceedingsTitle', 'conferenceName', 'bookTitle', 'websiteTitle']],
  ['publisher', ['publisher', 'university', 'institution']],
  ['volume', ['volume']],
  ['issue', ['issue']],
  ['pages', ['pages']],
  ['edition', ['edition']],
  ['series', ['series', 'seriesTitle']],
  ['ISBN', ['ISBN']],
  ['ISSN', ['ISSN']],
  ['repository', ['repository']],
  ['archiveID', ['archiveID']],
]

/**
 * The citation fields present on one record.
 *
 * `abstractNote` is deliberately absent: it is library metadata, possibly edited by hand, and it is not
 * the paper's own abstract. The reading ladder reaches that through the indexed text instead.
 *
 * @param {object} [data] A record's `data`.
 * @returns {Record<string, string>} The present fields, by citation label.
 */
export function citationFields(data = {}) {
  const fields = {}
  for (const [label, sources] of CITATION_SOURCES) {
    const value = sources.map((source) => data[source]).find((entry) => typeof entry === 'string' && entry.trim() !== '')
    if (value) fields[label] = value.trim()
  }
  return fields
}

/**
 * The citation block one record prints: venue, publisher, volume/issue, pages and the type-specific
 * identifiers, each only when the record carries it.
 *
 * @param {object} [data] A record's `data`.
 * @returns {string[]} Lines already padded for the reader's label column.
 */
export function citationLines(data = {}) {
  const fields = citationFields(data)
  const lines = []
  for (const label of ['venue', 'publisher']) {
    if (fields[label]) lines.push(`${label.padEnd(11)}: ${fields[label]}`)
  }
  const volume = [fields.volume && `volume ${fields.volume}`, fields.issue && `issue ${fields.issue}`].filter(Boolean)
  if (volume.length > 0) lines.push(`volume     : ${volume.join(' · ')}`)
  if (fields.pages) lines.push(`pages      : ${fields.pages}`)
  for (const label of ['edition', 'series', 'ISBN', 'ISSN', 'repository', 'archiveID']) {
    if (fields[label]) lines.push(`${label.padEnd(11)}: ${fields[label]}`)
  }
  return lines
}

/**
 * How many lines of the owner's `extra` field a plain read prints before it says the rest is elsewhere.
 *
 * The field is hand-typed, so its length is not a property this preset controls. Every record measured
 * in the owner's library held under 500 characters, and a bound with a printed marker costs nothing when
 * it is never reached - while an unbounded print is a field a paste can make unreadable.
 */
const EXTRA_LINES_MAX = 12

/**
 * An item as `--json` reports it: its metadata and how long its stored body is, never the body itself.
 *
 * Measured on `DSPZ6AG3`: `--item --json` answered 13,916 characters, of which the record's own data was
 * under 1,400 - the rest was the stored HTML of its child notes. The same holds for a collection
 * listing, where a note row would otherwise carry its whole body. A caller that does want a body reads
 * that note directly with `--item <noteKey> --json`.
 *
 * @param {object} [data] One item's `data`.
 * @returns {object} That `data` without the stored note body, plus `noteCharacters` when it had one.
 */
export function itemForJson(data = {}) {
  const { note, ...rest } = data
  return note === undefined ? rest : { ...rest, noteCharacters: String(note).length }
}

/**
 * The owner's `extra` field, as printed lines.
 *
 * This is where the record keeps what its owner wrote about it rather than what the catalogue says:
 * `remark:` (his one-line digest, whose phrases a discipline drafts) and `rate:` (his own rating), plus
 * the translations and identifiers the reference manager imports. It used to be reachable only through
 * `--json`, which answered with the whole record plus every child note's stored body - tens of
 * thousands of characters for a field of a few dozen.
 *
 * @param {unknown} extra The record's `extra` value.
 * @param {{maxLines?: number}} [options] The bound, injected so the self-test can reach it.
 * @returns {string[]} Already padded for the reader's label column; empty when the field is blank.
 */
export function extraLines(extra, { maxLines = EXTRA_LINES_MAX } = {}) {
  const text = String(extra ?? '')
  if (text.trim() === '') return []
  const lines = text.split(/\r?\n/)
  const shown = lines.length <= maxLines ? lines : lines.slice(0, maxLines)
  const out = [`extra      : ${shown[0]}`]
  for (const line of shown.slice(1)) out.push(`             ${line}`)
  if (shown.length < lines.length) {
    out.push(`             ... ${lines.length - shown.length} more line(s); --json keeps the whole field`)
  }
  return out
}

/**
 * Full-text indexing coverage, from the library's own two axes.
 * `complete` is true only when at least one axis was reported and every reported axis agrees: a text
 * file has chars and no pages, a PDF has both, and a response that reports neither is incomplete rather
 * than a guess.
 *
 * @param {object} [payload] The `/fulltext` body.
 * @returns {{indexedPages?: number, totalPages?: number, indexedChars?: number, totalChars?: number, complete: boolean}}
 *   The coverage.
 */
export function coverageOf(payload = {}) {
  const indexedPages = Number.isInteger(payload.indexedPages) ? payload.indexedPages : undefined
  const totalPages = Number.isInteger(payload.totalPages) ? payload.totalPages : undefined
  const indexedChars = Number.isInteger(payload.indexedChars) ? payload.indexedChars : undefined
  const totalChars = Number.isInteger(payload.totalChars) ? payload.totalChars : undefined
  const pages = indexedPages !== undefined && totalPages !== undefined ? indexedPages === totalPages : undefined
  const chars = indexedChars !== undefined && totalChars !== undefined ? indexedChars === totalChars : undefined
  const axes = [pages, chars].filter((value) => value !== undefined)
  return {
    ...(indexedPages !== undefined ? { indexedPages } : {}),
    ...(totalPages !== undefined ? { totalPages } : {}),
    ...(indexedChars !== undefined ? { indexedChars } : {}),
    ...(totalChars !== undefined ? { totalChars } : {}),
    complete: axes.length > 0 && axes.every(Boolean),
  }
}

/** Ask the library where an attachment's file is. The answer is a `file://` or a web location. */
async function attachmentLocation(key, library) {
  const res = await localRequest('GET', `${libraryPrefix(library)}/items/${key}/file`)
  const location = res.headers.location ?? ''
  if (!location) throw new Error(`the library did not hand over a path for ${key} (HTTP ${res.status})`)
  return location
}

/**
 * Where every attachment on one record actually is.
 *
 * One request per attachment, because the record's own `path` field is the link Zotero stored - a
 * base-directory-relative `attachments:<name>` or an absolute path - and only the file endpoint knows
 * what it resolves to on this machine. The transport serializes requests itself, so asking together
 * costs the same as asking in a row. An attachment that cannot answer keeps its own error: one broken
 * link must not cost the reader the whole record.
 *
 * @param {object[]} children The record's child items.
 * @param {{type: string, id: number}} library The library.
 * @returns {Promise<Map<string, object>>} One location per attachment key.
 */
async function attachmentLocations(children, library) {
  const found = new Map()
  const attachments = children.filter((child) => child?.data?.itemType === 'attachment')
  await Promise.all(
    attachments.map(async (child) => {
      try {
        const location = await attachmentLocation(child.key, library)
        if (locationKind(location) === 'url') {
          found.set(child.key, { kind: 'url', url: location })
          return
        }
        const path = filePathFrom(location)
        found.set(child.key, { kind: 'file', path, exists: path !== '' && existsSync(path) })
      } catch (error) {
        found.set(child.key, { kind: 'error', error: error.message })
      }
    }),
  )
  return found
}

/**
 * The line under a child row that says where its file is.
 *
 * Two facts belong together and are stored apart: the resolved path, which only the file endpoint
 * knows, and whether the link is portable (`attachments:<name>`, resolved against the base attachment
 * directory) or absolute (this machine only). Printed as one line so a reader cannot take the path
 * without also seeing which kind of link it came from - a path that only works here is worth knowing
 * before it is trusted.
 *
 * @param {object} childData The attachment's `data`.
 * @param {{kind: string, path?: string, url?: string, exists?: boolean, error?: string}} location
 *   What the library answered for that attachment's file.
 * @returns {string} An indented detail line, aligned under the child row it belongs to.
 */
export function attachmentPathLine(childData, location) {
  const indent = ' '.repeat(14)
  if (location.kind === 'error') return `${indent}file  : no location from the library (${location.error})`
  if (location.kind === 'url') return `${indent}url   : ${location.url}`
  if (!location.path) return `${indent}file  : the library answered a location that is not a file`
  const link = String(childData?.path ?? '').startsWith('attachments:')
    ? 'portable link'
    : 'absolute link, this machine only'
  const missing = location.exists ? '' : '   MISSING - the library points at a file that is not there'
  return `${indent}path  : ${location.path}   (${link})${missing}`
}

async function runSearch(options) {
  const params = new URLSearchParams({ q: options.value, limit: String(options.limit), format: 'json' })
  params.set('qmode', options.qmode)
  for (const tag of options.tags) params.append('tag', tag)
  if (options.sort) params.set('sort', options.sort)
  if (options.direction) params.set('direction', options.direction)
  if (options.itemType) params.set('itemType', options.itemType)
  if (options.trash) params.set('includeTrashed', '1')
  const { rows, total } = await paginatedJson(`${libraryPrefix(options.library)}/items?${params}`)
  const groups = groupHits(rows)
  const missing = groups.filter((group) => !group.record).map((group) => group.parentKey)
  const fetched = missing.length > 0 ? await recordsByKey(missing, options.library) : new Map()
  for (const group of groups) if (!group.record && fetched.has(group.parentKey)) group.record = fetched.get(group.parentKey)

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          query: options.value,
          qmode: options.qmode,
          tags: options.tags,
          library: options.library,
          sort: options.sort || undefined,
          direction: options.direction || undefined,
          itemType: options.itemType || undefined,
          includeTrashed: options.trash,
          total,
          hits: rows.length,
          contentOnly: groups.filter((group) => !matchScope(group).includes('metadata')).length,
          records: groups.map((group) => ({
            key: group.parentKey,
            ref: itemRef(group.parentKey, options.library),
            open: itemUri(group.parentKey, options.library),
            matchScope: matchScope(group),
            contentOnly: !matchScope(group).includes('metadata'),
            sources: group.sources,
            record: group.record,
          })),
        },
        null,
        2,
      ),
    )
    return
  }

  console.log(`query   : qmode=${options.qmode}  "${options.value}"${options.tags.length ? `  tags=${options.tags.join(',')}` : ''}`)
  const filters = [
    options.itemType ? `type=${options.itemType}` : '',
    options.sort ? `sort=${options.sort}${options.direction ? `/${options.direction}` : ''}` : '',
    options.trash ? 'trashed included' : '',
  ].filter(Boolean)
  if (filters.length > 0) console.log(`filter  : ${filters.join(' · ')}`)
  if (options.trash && options.qmode !== 'everything') {
    // Measured on Zotero 10.0.8: "IEEE" answers 113 rows with --trash and 113 without it, and a trashed
    // title answers 0 either way. The Trash is not in the title/creator index, so the flag is a no-op
    // there and saying "trashed included" would claim rows that are not in the answer.
    console.log('note    : titleCreatorYear answers the same with and without --trash on this build; the')
    console.log('          Trash is not in that index. qmode=everything is the mode that adds trashed rows.')
  }
  console.log(
    `scope   : total ${total} · rows ${rows.length} · records ${groups.length} · limit ${options.limit}` +
      (rows.length < total ? '  (the total is the library\'s, the rows are this page)' : ''),
  )
  if (options.qmode === 'everything') {
    console.log('mode    : everything also matches attachment text and notes; those rows are hits INSIDE a')
    console.log('          record, so they are shown here as one record with its sources, never as works.')
  } else {
    console.log('mode    : titleCreatorYear searches titles, creators and years only - a paper whose text')
    console.log('          contains the term but whose title does not will look absent. Say so if you report it.')
  }
  const contentOnly = groups.filter((group) => !matchScope(group).includes('metadata'))
  if (contentOnly.length > 0) {
    console.log(
      `content : ${contentOnly.length} of these were answered by a file or note row, not by the record's own row -`,
    )
    console.log('          what that shows is that the term is in the file, not that the title or authors carry')
    console.log('          it. The library never says why it matched, so results marked `only : content` below')
    console.log('          are "I hold this", not "this is about that".')
    console.log(
      `next    : node tools/zotero-read.mjs --search ${shellWord(options.value)} --qmode titleCreatorYear   # the narrower question: titles, creators, years`,
    )
  }
  if (groups.length === 0) {
    console.log('\n0 records - the query was answered and matched nothing. This is not a failure.')
    return
  }
  console.log('')
  groups.forEach((group, index) => {
    const record = group.record
    const year = yearOf(record?.date)
    const type = record?.itemType ?? 'unknown type'
    const title = record?.title || '(no title on this record)'
    console.log(`${index + 1}. ${group.parentKey}  ${year || '????'}  [${type}]  ${title}`)
    const authors = shortCreators(record?.creators)
    if (authors) console.log(`   by   : ${authors}`)
    const parts = group.sources.map((source) =>
      source.kind === 'item'
        ? 'metadata'
        : `${source.kind} ${source.key}${source.contentType ? ` (${source.contentType})` : ''}`,
    )
    console.log(`   hit  : ${parts.join(' · ')}`)
    console.log(`   open : ${itemUri(group.parentKey, options.library)}`)
    if (!matchScope(group).includes('metadata')) {
      console.log("   only : answered by its file's text, not by the record's own row - no claim about its title here")
      if (metadataMentions(record, options.value)) {
        console.log('   also : its title, abstract or creators carry the query too, so this is not a body-only hit')
      }
    }
  })
}

/**
 * One record, with a 404 turned into the one thing a reader can do about it.
 *
 * The transport cannot say this: a 404 also means "no such collection" to a write, and the remedy
 * differs. Here the key came from the reader, so the only next action is to find the record and read its
 * key - and no command is offered, because the search terms are the reader's. A `try` line with a
 * placeholder in it gets pasted and fails, which is worse than prose.
 */
export async function readItemOrRefuse(key, read = readItem) {
  try {
    return await read(key)
  } catch (error) {
    if (error.status !== 404) throw error
    throw new Refusal(`the library has no record under the key ${key} (404)`, {
      fix: 'a key is copied from a search result or from the item pane; search the record by its title or author, and read the key from that answer',
    })
  }
}

/**
 * Print the passages that mention a term: the "read only what answers the question" rung.
 *
 * One definition for both texts this tool searches, because the attachment's indexed text and a note's
 * body are searched the same way, and two printers would drift apart on the line that a reader trusts
 * to prove the term was looked for.
 *
 * @param {string} label The aligned label, e.g. `'term   '` - the leading field is padded to the mode.
 * @param {string} term What to look for, case-insensitively.
 * @param {string} content The text to search.
 * @param {string} subject What was searched, named in the "0 passages" line.
 * @returns {void}
 */
function printTermPassages(label, term, content, subject) {
  const passages = findPassages(content, term)
  console.log(`${label}: "${term}"  (case-insensitive, ${passages.length} passage(s), most 20; whitespace collapsed)`)
  if (passages.length === 0) {
    console.log(`\n0 passages - the term does not occur in ${subject}.`)
    return
  }
  console.log('')
  passages.forEach((passage, index) => console.log(`${index + 1}. @${passage.index}  ${passage.excerpt}`))
}

async function runItem(options) {
  const key = options.value
  const [data, children, names] = await Promise.all([
    readItemOrRefuse(key, (candidate) => readItem(candidate, { library: options.library })),
    childrenOf(key, { library: options.library }),
    collectionNames(options.library),
  ])
  const collections = normalizeCollections(data.collections)
  const picked = pickAttachment(children)
  // Asked for, not assumed: the answer costs one request per attachment, and every other mode that
  // starts from a record read would pay it without having asked.
  const locations = options.paths ? await attachmentLocations(children, options.library) : new Map()
  // A record has no body of its own, so a flag that reads text has nothing to read here. Said as a
  // usage error rather than ignored: the ignored version printed the whole record and looked like an
  // answer, which is how a read that costs 14k characters came to be the one people reached for.
  if ((options.grep !== '' || options.headings) && data.itemType !== 'note') {
    const flag = options.headings ? '--headings' : '--grep'
    const quoted = options.grep === '' ? '' : ` "${options.grep}"`
    throw new UsageError(
      `${flag} reads text, and ${key} is a ${data.itemType ?? 'record'}: it has no body of its own. ` +
        `Read its file with --fulltext ${key}${flag === '--grep' ? ` --grep${quoted}` : ''}, its abstract and ` +
        `notes with --retrieve ${key} --query "<terms>", or one note with --item <noteKey> ${flag}${quoted}`,
    )
  }
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          key,
          ref: itemRef(key, options.library),
          open: itemUri(key, options.library),
          library: options.library,
          citation: citationFields(data),
          data,
          children: children.map((child) => {
            const location = locations.get(child.key)
            return location ? { ...itemForJson(child.data), location } : itemForJson(child.data)
          }),
          fulltextSource: picked,
        },
        null,
        2,
      ),
    )
    return
  }
  console.log(`item       : ${key}  [${data.itemType}]  "${data.title ?? ''}"`)
  console.log(`ref        : ${itemRef(key, options.library)}`)
  console.log(`open       : ${itemUri(key, options.library)}`)
  console.log(`creators   : ${describeCreators(data.creators)}`)
  console.log(`date       : ${data.date ?? '(none)'}`)
  for (const line of citationLines(data)) console.log(line)
  if (data.DOI) console.log(`DOI        : ${data.DOI}`)
  if (data.url) console.log(`url        : ${data.url}`)
  console.log(`collections: ${collections.length === 0 ? 'none' : collections.map((c) => `${c} (${names.get(c) ?? 'unknown'})`).join(' · ')}`)
  console.log(`tags       : ${normalizeTags(data.tags).join(' · ') || 'none'}`)
  for (const line of extraLines(data.extra)) console.log(line)
  console.log(`version    : ${data.version}   (a write must send If-Unmodified-Since-Version: ${data.version})`)
  console.log(`children   : ${children.length}`)
  for (const child of children) {
    const childData = child.data ?? {}
    const marker = picked && child.key === picked.key ? '   <- --fulltext reads this' : ''
    console.log(
      `  ${(childData.itemType ?? '?').padEnd(11)} ${child.key}  ${(childData.contentType ?? '-').padEnd(16)} ${childData.linkMode ?? ''}${marker}`,
    )
    const location = locations.get(child.key)
    if (location) console.log(attachmentPathLine(childData, location))
  }
  if (!picked && children.length > 0) console.log('  (no PDF, EPUB or HTML attachment: nothing here can be read as text)')
  // A note IS its body. Printing only its metadata made an existing note unreadable, which left the
  // section-note discipline naming a ruler it could not open.
  if (data.itemType === 'note') {
    const note = visibleText(data.note ?? '')
    // Both flags answer a NOTE question, so they are answered before the `--json` branch: a flag that
    // is silently dropped by another flag is the same bug one level up.
    if (options.headings || options.grep !== '') {
      if (options.headings) {
        const outline = noteHeadings(data.note ?? '')
        if (options.json) {
          console.log(JSON.stringify({ key, kind: outline.kind, characters: outline.text.length, total: outline.total, headings: outline.headings }, null, 2))
          return
        }
        console.log(`note       : ${note.length} characters (visible text) · ${outline.total} ${outline.kind}(s)`)
        if (outline.total === 0) {
          console.log(`             no <h1>-<h6> and no <p> block: nothing to outline, read it whole with --item ${key}`)
          return
        }
        if (outline.total > outline.headings.length) {
          console.log(`             listing the first ${outline.headings.length}; --grep reaches the rest`)
        }
        console.log('outline    : @offset  lvl  title                                     +length')
        for (const heading of outline.headings) {
          const level = outline.kind === 'heading' ? `h${heading.level}` : 'p '
          const title = heading.text.length > 64 ? `${heading.text.slice(0, 61)}...` : heading.text
          console.log(`  @${String(heading.offset).padEnd(7)} ${level.padEnd(4)} ${title}  +${heading.length}`)
        }
        console.log('next       : read one with --offset <@offset> --limit <+length>, or --grep "<term>" for the paragraphs that mention it')
        return
      }
      if (options.json) {
        console.log(JSON.stringify({ key, term: options.grep, passages: findPassages(note, options.grep) }, null, 2))
        return
      }
      printTermPassages('term       ', options.grep, note, "this note's visible text")
      return
    }
    const slice = sliceText(note, { offset: options.offset, limit: options.limit })
    console.log(`note       : ${note.length} characters (visible text; --json keeps the stored HTML) · showing ${slice.from}-${slice.to}`)
    if (slice.nextOffset !== null) console.log(`             next: --offset ${slice.nextOffset}`)
    console.log('---')
    console.log(slice.text)
  }
}

/**
 * A title as matching compares it: markup, braces, accents, case and punctuation removed.
 *
 * Two catalogues spell the same paper differently ("Attention Is All You Need" vs "Attention is all
 * you need."), so exact string equality would call a held paper missing. Everything that survives is
 * a letter or a digit, which also keeps a Chinese title one comparable string.
 *
 * @param {string} value Any title.
 * @returns {string} The comparison form, `''` for no title.
 */
export function normalizeTitle(value) {
  return String(value ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[{}]/g, '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** The index of the delimiter that closes `openIndex`, or `-1`. Escaped characters are skipped. */
function matchingDelimiter(text, openIndex, openChar, closeChar) {
  let depth = 0
  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\\') {
      index += 1
      continue
    }
    if (char === openChar) depth += 1
    else if (char === closeChar) {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/** Split on top-level commas: a comma inside `{...}` or `"..."` is part of a value, not a separator. */
function splitTopLevel(body) {
  const parts = []
  let depth = 0
  let quoted = false
  let start = 0
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]
    if (char === '\\') {
      index += 1
      continue
    }
    if (quoted) {
      if (char === '"') quoted = false
      continue
    }
    if (char === '"') quoted = true
    else if (char === '{') depth += 1
    else if (char === '}') depth -= 1
    else if (char === ',' && depth === 0) {
      parts.push(body.slice(start, index))
      start = index + 1
    }
  }
  parts.push(body.slice(start))
  return parts
}

/** Strip one layer of BibTeX value syntax: `{...}`, `"..."`, or bare text; inner braces are kept. */
function unbraceBibtexValue(value) {
  let text = String(value ?? '').trim()
  for (;;) {
    if (text.startsWith('{') && matchingDelimiter(text, 0, '{', '}') === text.length - 1) {
      text = text.slice(1, -1).trim()
      continue
    }
    if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
      text = text.slice(1, -1).trim()
      continue
    }
    break
  }
  return text.replace(/[{}]/g, '').replace(/\s+/g, ' ').trim()
}

/**
 * The entries of a BibTeX file, parsed without a dependency.
 *
 * Only what a reference match needs is read: the citation key, the entry type, and every field as
 * brace-stripped text. `@comment`, `@preamble` and `@string` are skipped rather than reported as
 * malformed entries, because a `.bib` file may legitimately start with them.
 *
 * @param {string} text The file's contents.
 * @returns {{entries: Array<{id: string, type: string, fields: Record<string, string>}>, problems: string[]}}
 *   The entries in file order, and what could not be parsed.
 */
export function parseBibtex(text) {
  const source = String(text ?? '')
  const entries = []
  const problems = []
  let cursor = 0
  while (cursor < source.length) {
    const at = source.indexOf('@', cursor)
    if (at === -1) break
    const head = /^@([A-Za-z]+)\s*([{(])/.exec(source.slice(at))
    if (head === null) {
      cursor = at + 1
      continue
    }
    const type = head[1].toLowerCase()
    const openChar = head[2]
    const closeChar = openChar === '{' ? '}' : ')'
    const openIndex = at + head[0].length - 1
    const end = matchingDelimiter(source, openIndex, openChar, closeChar)
    if (end === -1) {
      problems.push(`unterminated @${type} starting at offset ${at}`)
      break
    }
    const body = source.slice(openIndex + 1, end)
    cursor = end + 1
    if (type === 'comment' || type === 'preamble' || type === 'string') continue
    const parts = splitTopLevel(body)
    const id = (parts.shift() ?? '').trim()
    const fields = {}
    for (const part of parts) {
      const equals = part.indexOf('=')
      if (equals === -1) continue
      const name = part.slice(0, equals).trim().toLowerCase()
      if (name === '') continue
      fields[name] = unbraceBibtexValue(part.slice(equals + 1))
    }
    entries.push({ id, type, fields })
  }
  return { entries, problems }
}

/** Author surnames as BibTeX writes them: `Last, First` before the comma, `First Last` after the words. */
function bibtexAuthors(field) {
  return String(field ?? '')
    .split(/\s+and\s+/i)
    .map((name) => name.trim())
    .filter((name) => name !== '' && name.toLowerCase() !== 'others')
    .map((name) => {
      const comma = name.indexOf(',')
      if (comma !== -1) return name.slice(0, comma).trim()
      const words = name.split(/\s+/)
      return words[words.length - 1]
    })
}

/** One reference in the shape `--match` compares, from a BibTeX entry. */
export function referenceFromEntry(entry) {
  const fields = entry.fields ?? {}
  const year = String(fields.year ?? fields.date ?? '').match(/\d{4}/)?.[0] ?? ''
  return {
    id: entry.id || fields.doi || fields.title || '(no key)',
    doi: sameDoi(fields.doi ?? ''),
    title: fields.title ?? '',
    year,
    authors: bibtexAuthors(fields.author ?? fields.editor ?? ''),
  }
}

/**
 * References from a JSON file: an array, `{references: [...]}`, or one object.
 *
 * The accepted field names are the ones reference managers and citation exports actually use, so a
 * caller does not have to reshape a Zotero or CSL export first. Unknown keys are ignored.
 *
 * @param {string} text The file's contents.
 * @returns {{references: object[], problems: string[]}} The usable references, and rows that carried no
 *   title and no DOI.
 * @throws {SyntaxError} When the file is not JSON.
 */
export function parseReferenceJson(text) {
  const parsed = JSON.parse(text)
  const rows = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.references)
      ? parsed.references
      : [parsed]
  const references = []
  const problems = []
  for (const [index, row] of rows.entries()) {
    const title = String(row?.title ?? row?.Title ?? '').trim()
    const doi = sameDoi(row?.doi ?? row?.DOI ?? '')
    if (title === '' && doi === '') {
      problems.push(`row ${index + 1} has neither a title nor a DOI`)
      continue
    }
    const rawAuthors = row?.authors ?? row?.author ?? row?.creators ?? []
    const authors = (Array.isArray(rawAuthors) ? rawAuthors : [rawAuthors])
      .map((author) => {
        if (typeof author === 'string') return author.split(',')[0].trim()
        return String(author?.family ?? author?.lastName ?? author?.name ?? '').trim()
      })
      .filter(Boolean)
    const year = String(row?.year ?? row?.date ?? row?.issued ?? '').match(/\d{4}/)?.[0] ?? ''
    references.push({
      id: String(row?.id ?? row?.citekey ?? row?.citationKey ?? row?.key ?? doi ?? title),
      doi,
      title,
      year,
      authors,
    })
  }
  return { references, problems }
}

/** The citation-relevant difference between a reference and the record the library holds. */
export function referenceDiff(reference, data = {}) {
  const diffs = []
  if (reference.doi && sameDoi(data.DOI) !== sameDoi(reference.doi)) {
    diffs.push({ field: 'DOI', reference: reference.doi, library: data.DOI ?? '' })
  }
  if (reference.title && normalizeTitle(reference.title) !== normalizeTitle(data.title)) {
    diffs.push({ field: 'title', reference: reference.title, library: data.title ?? '' })
  }
  if (reference.year && reference.year !== (yearOf(data.date) || '')) {
    diffs.push({ field: 'year', reference: reference.year, library: yearOf(data.date) || '' })
  }
  if (reference.authors.length > 0) {
    const held = (data.creators ?? [])
      .filter((creator) => creator?.creatorType === 'author')
      .map((creator) => String(creator?.lastName ?? creator?.name ?? '').trim())
      .filter(Boolean)
    const sameFirst = (held[0] ?? '').toLowerCase() === reference.authors[0].toLowerCase()
    if (!sameFirst || held.length !== reference.authors.length) {
      diffs.push({ field: 'authors', reference: reference.authors.join('; '), library: held.join('; ') })
    }
  }
  return diffs
}

/** Exact normalized-title matches; when there are none, a long title that is a prefix of the other. */
export function titleMatches(reference, candidates) {
  const wanted = normalizeTitle(reference.title)
  if (wanted === '') return []
  const exact = candidates.filter((candidate) => normalizeTitle(candidate.data?.title) === wanted)
  if (exact.length > 0) return exact
  return candidates.filter((candidate) => {
    const held = normalizeTitle(candidate.data?.title)
    if (held === '') return false
    const shorter = held.length <= wanted.length ? held : wanted
    const longer = shorter === held ? wanted : held
    return shorter.length >= 20 && longer.startsWith(shorter)
  })
}

/** Candidate records ordered by shared title tokens, for naming what a missing reference resembles. */
export function nearestCandidates(reference, candidates, { limit = 3 } = {}) {
  const tokens = new Set(normalizeTitle(reference.title).split(' ').filter(Boolean))
  return candidates
    .map((candidate) => {
      const held = new Set(normalizeTitle(candidate.data?.title).split(' ').filter(Boolean))
      let shared = 0
      for (const token of tokens) if (held.has(token)) shared += 1
      return { ...candidate, shared }
    })
    .filter((candidate) => candidate.shared > 0)
    .sort((a, b) => b.shared - a.shared)
    .slice(0, limit)
}

/** The rows a reference is looked up by: its DOI first, then its title in the cheap search mode. */
async function referenceCandidates(reference, options) {
  const found = new Map()
  const collect = (rows) => {
    for (const row of rows) {
      const type = row.data?.itemType
      if (type === 'note' || type === 'attachment') continue
      if (!found.has(row.key)) found.set(row.key, { key: row.key, data: row.data ?? {} })
    }
  }
  if (reference.doi !== '') {
    const params = new URLSearchParams({ q: reference.doi, qmode: 'everything', format: 'json', limit: '10' })
    const { rows } = await paginatedJson(`${libraryPrefix(options.library)}/items?${params}`)
    collect(rows)
  }
  if (reference.title !== '') {
    const params = new URLSearchParams({
      q: reference.title,
      qmode: 'titleCreatorYear',
      format: 'json',
      limit: String(options.limit),
    })
    const { rows } = await paginatedJson(`${libraryPrefix(options.library)}/items?${params}`)
    collect(rows)
  }
  return [...found.values()]
}

function loadReferences(options) {
  const source = options.value
  let text
  try {
    text = source === '-' ? readFileSync(0, 'utf8') : readFileSync(source, 'utf8')
  } catch (error) {
    throw new Refusal(`cannot read the reference file '${source}': ${error.message}`, {
      fix: 'pass a readable path, or - to read the references from standard input',
    })
  }
  return options.format === 'json' ? parseReferenceJson(text) : parseBibtex(text)
}

/**
 * One word as a shell would take it: bare when it is unremarkable, single-quoted otherwise.
 *
 * @param {string} text
 * @returns {string} `text`, quoted if a shell could split or expand it.
 */
function shellWord(text) {
  return /^[A-Za-z0-9._~:@+,/=-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`
}

/**
 * The command that would settle one missing reference, or nothing when this tool cannot name one.
 *
 * A MISSING line names what the library did not hold; it used to stop there, leaving the reader to
 * compose the next call from the usage block. The two programs that answer it are named by absolute
 * path, so the line can be copied as it stands - and the create command is a DRY RUN unless `--write`
 * is added, because a reference-list reconciliation must not write by accident.
 *
 * @param {{doi?: string, title?: string}} reference One reference from the file.
 * @param {string} [library] The library `--match` was pointed at.
 * @returns {string} A runnable command, or `''` when the write tools cannot reach that library.
 */
export function referenceCreateCommand(reference, library = PERSONAL_LIBRARY) {
  if (library !== PERSONAL_LIBRARY) return ''
  if (reference.doi) return `node "${WRITE_TOOL}" --doi ${shellWord(reference.doi)}`
  if (reference.title) return `node "${METADATA_TOOL}" --search ${shellWord(reference.title)}`
  return ''
}

/**
 * Every reference of one file, answered against the library: held, ambiguous, or missing.
 *
 * A DOI that the library holds is a match even when the record's title is spelled differently; a
 * title match is only claimed on normalized equality (or a long prefix), and two equal candidates are
 * reported as ambiguous rather than one of them being picked.
 */
async function runMatch(options) {
  const loaded = loadReferences(options)
  const references =
    options.format === 'json'
      ? loaded.references
      : loaded.entries.map((entry) => referenceFromEntry(entry))
  if (references.length === 0) {
    throw new Refusal(`no references found in '${options.value}'`, {
      fix: `the file parsed as ${options.format} but held no entry; check that it is a ${options.format} file`,
    })
  }
  const matched = []
  const ambiguous = []
  const missing = []
  for (const reference of references) {
    const candidates = await referenceCandidates(reference, options)
    const byDoi = reference.doi === '' ? [] : candidates.filter((candidate) => sameDoi(candidate.data.DOI) === reference.doi)
    const hits = byDoi.length > 0 ? byDoi : titleMatches(reference, candidates)
    if (hits.length === 1) {
      matched.push({
        reference,
        key: hits[0].key,
        ref: itemRef(hits[0].key, options.library),
        diffs: referenceDiff(reference, hits[0].data),
      })
    } else if (hits.length > 1) {
      ambiguous.push({
        reference,
        candidates: hits.map(({ key, data }) => ({
          key,
          ref: itemRef(key, options.library),
          title: data.title ?? '',
          year: yearOf(data.date) || '',
          doi: data.DOI ?? '',
        })),
      })
    } else {
      missing.push({
        reference,
        nearest: nearestCandidates(reference, candidates).map(({ key, data }) => ({
          key,
          title: data.title ?? '',
          year: yearOf(data.date) || '',
          doi: data.DOI ?? '',
        })),
        next: referenceCreateCommand(reference, options.library),
      })
    }
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          source: options.value === '-' ? '(stdin)' : options.value,
          format: options.format,
          total: references.length,
          matched,
          ambiguous,
          missing,
          problems: loaded.problems,
        },
        null,
        2,
      ),
    )
    return
  }

  console.log(`source  : ${options.value === '-' ? '(stdin)' : options.value}  · ${options.format}`)
  console.log(
    `result  : ${references.length} reference(s) · ${matched.length} matched · ${ambiguous.length} ambiguous · ${missing.length} missing`,
  )
  for (const problem of loaded.problems) console.log(`problem : ${problem}`)
  const withDiffs = matched.filter((entry) => entry.diffs.length > 0)
  matched.forEach((entry, index) => {
    const title = entry.reference.title || '(no title)'
    console.log(`${index + 1}. MATCHED  ${entry.key}  ${title}`)
    for (const diff of entry.diffs) {
      console.log(`   diff  : ${diff.field}: reference "${diff.reference}" vs library "${diff.library}"`)
    }
  })
  for (const entry of ambiguous) {
    console.log(`? AMBIGUOUS  ${entry.reference.id}  ${entry.reference.title || '(no title)'} · ${entry.candidates.length} candidates`)
    for (const candidate of entry.candidates) {
      console.log(`   - ${candidate.key}  ${candidate.year || '????'}  ${candidate.title}`)
    }
  }
  for (const entry of missing) {
    console.log(`- MISSING    ${entry.reference.id}  ${entry.reference.title || '(no title)'}`)
    if (entry.reference.doi) console.log(`   doi   : ${entry.reference.doi}`)
    for (const candidate of entry.nearest) {
      console.log(`   near  : ${candidate.key}  ${candidate.year || '????'}  ${candidate.title}`)
    }
    if (entry.next) console.log(`   next  : ${entry.next}`)
  }
  if (missing.length > 0 && options.library !== PERSONAL_LIBRARY) {
    console.log(`   note  : --library ${options.library} is not the personal library, and the write tools target the personal one only`)
  }
  if (missing.some((entry) => entry.next)) {
    console.log('next    : the command under MISSING is a dry run that fetches the record; add --write to create it.')
  }
  console.log(
    `summary : ${matched.length} held${withDiffs.length > 0 ? ` (${withDiffs.length} with field differences)` : ''}, ` +
      `${ambiguous.length} ambiguous, ${missing.length} missing - the library answered every lookup.`,
  )
}

/**
 * Several records by key in one pass, one request per fifty keys.
 *
 * A key that answers 404 is reported among the results rather than aborting the batch: the caller
 * asked for many keys, and one stale one must not hide the other forty-nine.
 */
async function runItems(options) {
  const results = []
  for (const key of options.keys) {
    try {
      results.push({ key, ok: true, data: await readItem(key, { library: options.library }) })
    } catch (error) {
      if (error.status === undefined) throw error
      results.push({ key, ok: false, status: error.status, error: error.message })
    }
  }
  const read = results.filter((entry) => entry.ok)
  const failed = results.filter((entry) => !entry.ok)
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          library: options.library,
          requested: options.keys.length,
          read: read.length,
          items: results.map((entry) =>
            entry.ok
              ? {
                  key: entry.key,
                  ok: true,
                  ref: itemRef(entry.key, options.library),
                  open: itemUri(entry.key, options.library),
                  citation: citationFields(entry.data),
                  data: entry.data,
                }
              : { key: entry.key, ok: false, status: entry.status, error: entry.error },
          ),
        },
        null,
        2,
      ),
    )
    return
  }
  console.log(`items   : ${options.keys.length} key(s) asked · ${read.length} read · ${failed.length} missing`)
  results.forEach((entry, index) => {
    if (!entry.ok) {
      console.log(`${index + 1}. ${entry.key}  MISSING (${entry.status})  ${entry.error}`)
      return
    }
    const data = entry.data
    console.log(`${index + 1}. ${entry.key}  ${yearOf(data.date) || '????'}  [${data.itemType ?? 'unknown'}]  ${data.title || '(no title)'}`)
    const authors = shortCreators(data.creators)
    if (authors) console.log(`   by   : ${authors}`)
    console.log(`   open : ${itemUri(entry.key, options.library)}`)
    const citation = citationFields(data)
    const venue = citation.venue ?? citation.publisher ?? ''
    if (venue) console.log(`   venue: ${venue}`)
    if (data.DOI) console.log(`   DOI  : ${data.DOI}`)
    const tags = normalizeTags(data.tags)
    if (tags.length > 0) console.log(`   tags : ${tags.join(' · ')}`)
  })
}

async function runFulltext(options) {
  const key = options.value
  const library = options.library
  const record = await readItemOrRefuse(key, (candidate) => readItem(candidate, { library }))
  // `zotero-pdf` reads a record's attachment, so a command that works as printed names the record,
  // not the attachment key the reader happened to pass.
  const recordKey = record.parentItem ?? key
  let attachmentKey = options.attachment
  let source = null
  let children = []
  if (!attachmentKey) {
    if (record.itemType === 'attachment') {
      attachmentKey = key
      source = { key, contentType: record.contentType ?? '', linkMode: record.linkMode ?? '', title: record.title ?? '' }
    } else {
      children = await childrenOf(key, { library })
      const picked = pickAttachment(children)
      if (!picked) {
        throw new Refusal(
          `record ${key} has no PDF, EPUB or HTML attachment to read` +
            (children.length ? ` (its ${children.length} child item(s) are none of those)` : ' (it has no children)'),
          {
            fix: 'attach the file to the record in the library; the indexed text is keyed by the attachment, so there is nothing to read until one exists',
          },
        )
      }
      attachmentKey = picked.key
      source = picked
    }
  } else {
    const attachment = await readItem(attachmentKey, { library })
    source = {
      key: attachmentKey,
      contentType: attachment.contentType ?? '',
      linkMode: attachment.linkMode ?? '',
      title: attachment.title ?? '',
    }
  }

  const res = await localRequest('GET', `${libraryPrefix(library)}/items/${attachmentKey}/fulltext?format=json`)
  if (res.status === 404) {
    throw new Refusal(`the library has no indexed text for attachment ${attachmentKey} (404)`, {
      fix: 'the index is not the file: read the attachment itself, which needs no index',
      command: `node "${PDF_TOOL}" --item ${recordKey} --extract`,
    })
  }
  if (res.status !== 200) throw new Error(`fulltext answered ${res.status}: ${res.text.slice(0, 200)}`)
  const body = JSON.parse(res.text)
  const content = body.content ?? ''
  const coverage = coverageOf(body)
  const others = children.filter((child) => child.key !== attachmentKey)
  const slice = sliceText(content, { offset: options.offset, limit: options.limit })

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          key,
          ref: itemRef(key, library),
          open: attachmentUri(attachmentKey, null, library),
          attachmentRef: attachmentRef(attachmentKey, library),
          source,
          coverage,
          indexedPages: body.indexedPages,
          totalPages: body.totalPages,
          characters: content.length,
          from: slice.from,
          to: slice.to,
          nextOffset: slice.nextOffset,
          truncated: options.grep ? false : slice.nextOffset !== null,
          sourcesSkipped: [],
          text: options.grep ? undefined : slice.text,
          passages: options.grep ? findPassages(content, options.grep) : undefined,
        },
        null,
        2,
      ),
    )
    return
  }

  console.log(`item   : ${key}  "${record.title ?? ''}"`)
  console.log(`ref    : ${itemRef(key, library)}`)
  console.log(`open   : ${attachmentUri(attachmentKey, null, library)}`)
  console.log(`source : attachment ${source.key}  ${source.contentType || 'unknown type'}  ${source.linkMode}`)
  if (others.length > 0) {
    console.log(
      `         other children: ${others.map((child) => `${child.data?.itemType} ${child.key}${child.data?.contentType ? ` ${child.data.contentType}` : ''}`).join(' · ')}`,
    )
  }
  console.log(`text   : ${content.length} characters · ${body.indexedPages ?? '?'} of ${body.totalPages ?? '?'} indexed pages`)
  // Which rung answered, and what it can be trusted for. The line matters most when the answer is
  // EMPTY: an attachment the library never indexed reports about the index rather than about the
  // paper, and the two read identically from the text alone (protocol §6, `INV-CTX-1`).
  console.log(`rung   : (1) the library's indexed text - cheapest, and the rung that can be missing or stale.`)
  console.log(`         An empty text here is a statement about the index. tools/zotero-pdf.mjs reads the`)
  console.log(`         others: (2) the file's own text layer, (3) its table of contents, (4) the page as an image.`)
  if (content === '') {
    console.log(`next   : nothing is indexed for this attachment. Read the file itself with:`)
    console.log(`         node "${PDF_TOOL}" --item ${recordKey} --extract`)
  }

  if (options.grep) {
    printTermPassages('term   ', options.grep, content, "this attachment's indexed text")
    return
  }

  console.log(
    `slice  : showing ${slice.total === 0 ? '0' : slice.from + 1}-${slice.to} of ${slice.total}` +
      (slice.nextOffset === null ? '   (end of text)' : `    next: --offset ${slice.nextOffset}`),
  )
  console.log(`\n${slice.text}`)
}

/**
 * Where an item's best attachment actually is.
 *
 * This is the escalation path for a PDF the library has not indexed: it hands back a path or a URL, and
 * says which environment the path belongs to. A missing file is reported as missing rather than as a
 * path the reader may trust.
 */
async function runLocate(options) {
  const key = options.value
  const library = options.library
  const record = await readItemOrRefuse(key, (candidate) => readItem(candidate, { library }))
  let attachment = null
  if (record.itemType === 'attachment') {
    attachment = { key, contentType: record.contentType ?? '', linkMode: record.linkMode ?? '', title: record.title ?? '' }
  } else {
    attachment = pickAttachment(await childrenOf(key, { library }))
  }
  if (!attachment) {
    throw new Refusal(`record ${key} has no PDF, EPUB or HTML attachment`, {
      fix: 'attach the file to the record in the library; a record without one has no file to locate',
    })
  }
  const location = await attachmentLocation(attachment.key, library)
  const kind = locationKind(location)
  const path = kind === 'file' ? filePathFrom(location) : ''
  if (kind === 'file' && path === '') {
    throw new Error(`the library answered a location that is neither a file nor a URL: ${location}`)
  }
  const exists = kind === 'file' ? existsSync(path) : null
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ref: itemRef(key, library),
          attachmentRef: attachmentRef(attachment.key, library),
          attachment,
          kind,
          ...(kind === 'file' ? { path, exists } : { url: location }),
        },
        null,
        2,
      ),
    )
    return
  }
  console.log(`item       : ${key}  "${record.title ?? ''}"`)
  console.log(`attachment : ${attachment.key}  ${attachment.contentType || 'unknown type'}  ${attachment.linkMode}`)
  console.log(`kind       : ${kind}`)
  if (kind === 'file') {
    console.log(`path       : ${path}`)
    console.log(`exists     : ${exists ? 'yes' : 'NO - the library points at a file that is not there'}`)
  } else {
    console.log(`url        : ${location}`)
  }
}

/**
 * Every annotation on one attachment, paged.
 *
 * `/items/<attachment>/children` answers 0 rows for a file that carries annotations - only the
 * `itemType=annotation` filter returns them (measured 2026-11-26 on Zotero 10.0.8). The endpoint caps
 * a page at 100, so the caller gets all of them, not the first page.
 *
 * @param {string} key The attachment key.
 * @param {{library?: {type: string, id: number}}} [options] The library.
 * @returns {Promise<object[]>} The annotation records' data.
 */
export async function annotationsOf(key, { library = PERSONAL_LIBRARY } = {}) {
  const marks = []
  for (let start = 0; ; start += 100) {
    const { rows, total } = await paginatedJson(
      `${libraryPrefix(library)}/items/${key}/children?itemType=annotation&limit=100&start=${start}&format=json`,
    )
    marks.push(...rows.map((row) => row.data ?? row))
    if (rows.length < 100) break
    if (total > 0 && marks.length >= total) break
  }
  return marks.filter((mark) => mark.itemType === 'annotation')
}

/** The 1-based page an annotation sits on, read from its stored position; null when it cannot be read. */
export function annotationPage(position) {
  try {
    const parsed = JSON.parse(String(position ?? ''))
    return Number.isInteger(parsed.pageIndex) ? parsed.pageIndex + 1 : null
  } catch {
    return null
  }
}

/**
 * Rank the abstract, the notes and the indexed full text against one question.
 *
 * Every passage keeps its source: which attachment or note it came from, and its offsets in that
 * source. Full text is chunked with overlap so a sentence across a cut is still retrievable. A source
 * the item does not have is reported in `sourcesSkipped`, never silently treated as "nothing relevant".
 */
async function runRetrieve(options) {
  const { library, value: key, query } = options
  const record = await readItemOrRefuse(key, (candidate) => readItem(candidate, { library }))
  const wanted = new Set(options.sources)
  const documents = []
  const skipped = []
  let attachment = null
  let coverage = null
  let order = 0

  const push = (document) => documents.push({ ...document, order: order++ })

  if (wanted.has('abstract') && record.abstractNote) {
    const text = visibleText(record.abstractNote)
    if (text) push({ source: 'abstract', sourceRef: itemRef(key, library), offsets: { from: 0, to: text.length }, text })
  }

  if (wanted.has('notes')) {
    if (record.itemType === 'note') {
      const text = visibleText(record.note ?? '')
      if (text) push({ source: 'note', sourceRef: itemRef(key, library), offsets: { from: 0, to: text.length }, text })
    } else {
      const notes = (await childrenOf(key, { library })).filter((child) => child.data?.itemType === 'note')
      for (const note of notes) {
        const text = visibleText(note.data?.note ?? '')
        for (const chunk of chunkText(text)) {
          push({
            source: 'note',
            sourceRef: itemRef(note.key, library),
            offsets: { from: chunk.from, to: chunk.to },
            text: chunk.text,
          })
        }
      }
    }
  }

  // One children request answers both questions below. Annotations are collected from EVERY
  // attachment, not from the one full text would pick: the owner's marks sit on whichever file the
  // owner read, and a record holding a PDF and an EPUB can carry marks on either.
  let childrenPromise = null
  const childrenOnce = () =>
    (childrenPromise ??=
      record.itemType === 'attachment' ? Promise.resolve([]) : childrenOf(key, { library }))

  if (wanted.has('fulltext')) {
    attachment =
      record.itemType === 'attachment'
        ? { key, contentType: record.contentType ?? '', linkMode: record.linkMode ?? '', title: record.title ?? '' }
        : pickAttachment(await childrenOnce())
    if (!attachment) {
      skipped.push('fulltext')
    } else {
      const res = await localRequest('GET', `${libraryPrefix(library)}/items/${attachment.key}/fulltext?format=json`)
      if (res.status === 404) {
        skipped.push('fulltext')
      } else if (res.status !== 200) {
        throw new Error(`fulltext answered ${res.status}: ${res.text.slice(0, 200)}`)
      } else {
        const body = JSON.parse(res.text)
        coverage = coverageOf(body)
        for (const chunk of chunkText(body.content ?? '')) {
          push({
            source: 'fulltext',
            sourceRef: attachmentRef(attachment.key, library),
            attachmentRef: attachmentRef(attachment.key, library),
            offsets: { from: chunk.from, to: chunk.to },
            text: chunk.text,
          })
        }
      }
    }
  }

  // An annotation is short enough to be one document: the highlighted sentence and, when the owner
  // wrote one, the comment - both in the same passage, because a comment without its quote is a remark
  // about nothing a reader can find again. The page and the file it sits in travel with the passage.
  if (wanted.has('annotations')) {
    const files =
      record.itemType === 'attachment'
        ? [{ key }]
        : (await childrenOnce())
            .filter((child) => child.data?.itemType === 'attachment')
            .map((child) => ({ key: child.key }))
    for (const file of files) {
      for (const mark of await annotationsOf(file.key, { library })) {
        const selected = String(mark.annotationText ?? '').trim()
        const comment = String(mark.annotationComment ?? '').trim()
        const text = [selected, comment ? `comment: ${comment}` : ''].filter(Boolean).join('\n')
        if (text === '') continue
        push({
          source: 'annotation',
          sourceRef: attachmentRef(file.key, library),
          offsets: { from: 0, to: text.length },
          text,
          pageLabel: mark.annotationPageLabel || '',
          annotationType: mark.annotationType ?? '',
          open: attachmentUri(file.key, annotationPage(mark.annotationPosition), library),
        })
      }
    }
  }

  const matches = rankPassages(documents, query, { limit: documents.length })
  const evidence = matches.slice(0, options.passages).map((document) => ({
    ...document,
    score: Number(document.score.toFixed(4)),
    open: document.open ?? itemUri(key, library),
  }))
  const truncated = matches.length > evidence.length
  if (wanted.has('abstract') && !documents.some((document) => document.source === 'abstract')) skipped.push('abstract')
  if (wanted.has('notes') && !documents.some((document) => document.source === 'note')) skipped.push('notes')
  if (wanted.has('annotations') && !documents.some((document) => document.source === 'annotation')) {
    skipped.push('annotations')
  }
  const counts = {
    abstract: documents.filter((document) => document.source === 'abstract').length,
    notes: documents.filter((document) => document.source === 'note').length,
    fulltext: documents.filter((document) => document.source === 'fulltext').length,
    annotations: documents.filter((document) => document.source === 'annotation').length,
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ref: itemRef(key, library),
          open: itemUri(key, library),
          query,
          sources: [...wanted],
          attachmentRef: attachment ? attachmentRef(attachment.key, library) : undefined,
          coverage,
          counts,
          evidence,
          truncated,
          sourcesSkipped: skipped,
        },
        null,
        2,
      ),
    )
    return
  }

  console.log(`item   : ${key}  "${record.title ?? ''}"`)
  console.log(`ref    : ${itemRef(key, library)}`)
  console.log(`query  : "${query}"`)
  console.log(
    `sources: ${[...wanted].join(' · ')}  (abstract ${counts.abstract} · notes ${counts.notes} chunk(s) · fulltext ${counts.fulltext} chunk(s) · annotations ${counts.annotations})`,
  )
  if (coverage) {
    console.log(
      `covered: ${coverage.indexedPages ?? '?'} of ${coverage.totalPages ?? '?'} indexed pages` +
        (coverage.complete ? '  complete' : '  INCOMPLETE'),
    )
  }
  if (skipped.length > 0) {
    console.log(`skipped: ${skipped.join(', ')} - the item does not provide it`)
    if (skipped.includes('fulltext')) {
      console.log(`         read the file itself with: node "${PDF_TOOL}" --item ${record.parentItem ?? key} --extract`)
    }
  }
  if (evidence.length === 0) {
    console.log('\n0 passages - the sources were searched and none matched the query. This is not a failure.')
    return
  }
  console.log('')
  evidence.forEach((document, index) => {
    // A passage says where to read it: an annotation opens the PDF at its page, everything else
    // selects the record.
    const page = document.pageLabel ? ` page ${document.pageLabel}` : ''
    console.log(
      `${index + 1}. [${document.source}${page} ${document.sourceRef} @${document.offsets.from}-${document.offsets.to}]  score ${document.score}  ·  ${document.open}`,
    )
    console.log(document.text.trim())
    console.log('')
  })
  if (truncated) console.log(`truncated : showing ${evidence.length} of ${matches.length} matching passages; raise --passages.`)
}

/**
 * A DOI as the library and a resolver write it: lowercased, without a resolver prefix or whitespace.
 *
 * @param {string} value A DOI in any of the forms a reader copies.
 * @returns {string} The normalized DOI.
 */
export function sameDoi(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^doi:\s*/, '')
    .replace(/^https?:\/\/(dx\.)?doi\.org\//, '')
}

/**
 * The candidates a DOI search turned up, split by what their own DOI field says.
 *
 * A DOI search is a text search, so the answer is filtered: a record whose title merely contains the
 * string is not the work with that identifier. But a record whose DOI field is EMPTY is not refuted by
 * that comparison either - and treating it as refuted is how this mode once answered "not in this
 * library" about a record that was right there, holding the work under a DOI nobody had filled in yet.
 *
 * @param {Array<{key: string, ref: string, title: string, itemType: string, doi: string}>} listed
 *   The candidates, with their DOI field as the record spells it.
 * @param {string} target A DOI in {@link sameDoi}'s form.
 * @returns {{matches: object[], withoutDoi: object[], otherDoi: object[]}} Records carrying the DOI,
 *   records with no DOI at all, and records carrying a different one.
 */
export function doiCandidates(listed, target) {
  const bare = (entry) => sameDoi(entry.doi)
  return {
    matches: listed.filter((entry) => bare(entry) !== '' && bare(entry) === target),
    withoutDoi: listed.filter((entry) => bare(entry) === ''),
    otherDoi: listed.filter((entry) => bare(entry) !== '' && bare(entry) !== target),
  }
}

/** The rows a text search returns, and how many the library says match in total. */
async function textSearchRows(term, qmode, limit, library) {
  const params = new URLSearchParams({ q: term, qmode, format: 'json', limit: String(limit) })
  return paginatedJson(`${libraryPrefix(library)}/items?${params}`)
}

/** The records a text search answered with, with the DOI field as the record spells it. */
async function listedCandidates(rows, library) {
  const groups = groupHits(rows)
  const missing = groups.filter((group) => !group.record).map((group) => group.parentKey)
  const fetched = missing.length > 0 ? await recordsByKey(missing, library) : new Map()
  for (const group of groups) if (!group.record && fetched.has(group.parentKey)) group.record = fetched.get(group.parentKey)
  return groups
    .filter((group) => group.record !== undefined && group.record !== null)
    .map((group) => ({
      key: group.parentKey,
      ref: itemRef(group.parentKey, library),
      title: group.record?.title ?? '',
      itemType: group.record?.itemType ?? '',
      doi: String(group.record?.DOI ?? '').trim(),
    }))
}

const CROSSREF_WORKS = 'https://api.crossref.org/works'
const REGISTRY_TITLE_TIMEOUT_MS = 8_000

/**
 * The title the registry records for a DOI, or '' when the registry cannot be asked.
 *
 * A miss, a timeout and an unreachable network all answer '', because the caller uses this only to
 * widen a search: a library answer must not become a refusal because Crossref was slow.
 *
 * @param {string} doi The DOI, in any of the forms a reader copies.
 * @param {{timeoutMs?: number}} [options] How long to wait for the registry.
 * @returns {Promise<string>} The registered title, or ''.
 */
export async function registryTitleOf(doi, { timeoutMs = REGISTRY_TITLE_TIMEOUT_MS } = {}) {
  const path = String(doi)
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')
  try {
    const response = await fetch(`${CROSSREF_WORKS}/${path}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return ''
    const body = await response.json()
    const value = body?.message?.title
    const title = Array.isArray(value) ? value[0] : value
    return String(title ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[.:;,]$/, '')
  } catch {
    return ''
  }
}

/**
 * The candidate list after a second search widened it, with the three buckets recounted.
 *
 * A work the library holds may be reachable by title but not by DOI (an empty DOI field), so the
 * widened list is merged by key before it is recounted: one record must not appear twice.
 *
 * @param {Array<{key: string, title: string, itemType: string, doi: string}>} listed Candidates already found.
 * @param {Array<{key: string, title: string, itemType: string, doi: string}>} extra Candidates a wider search added.
 * @param {string} target The DOI asked for, as sameDoi() renders it.
 * @returns {{listed: Array<object>, matches: Array<object>, withoutDoi: Array<object>, otherDoi: Array<object>}}
 */
export function mergedCandidates(listed, extra, target) {
  const known = new Set(listed.map((entry) => entry.key))
  const merged = listed.concat(extra.filter((entry) => !known.has(entry.key)))
  return { listed: merged, ...doiCandidates(merged, target) }
}

/** The items in this library that carry the DOI asked for, and the candidates that cannot be settled. */
async function runFindDoi(options) {
  const target = sameDoi(options.value)
  if (target === '') throw new UsageError('--find-doi needs a DOI')
  const doiSearch = await textSearchRows(options.value, 'everything', options.limit, options.library)
  const doiListed = await listedCandidates(doiSearch.rows, options.library)
  let listed = doiListed.slice()
  let { matches, withoutDoi, otherDoi } = doiCandidates(listed, target)

  // A DOI is only one way a library can hold a work. A record whose DOI field was never filled in
  // does not contain the string, so the search above cannot reach it - and reporting "not found"
  // about a record sitting in the library under a half-filled entry is exactly the mistake this
  // mode must not make. Ask the registry what the work is called, then look that title up.
  let byTitle = null
  if (matches.length === 0) {
    const title = await registryTitleOf(target)
    if (title !== '') {
      const titleSearch = await textSearchRows(title, 'titleCreatorYear', options.limit, options.library)
      const extra = await listedCandidates(titleSearch.rows, options.library)
      byTitle = { title, found: extra.filter((entry) => !listed.some((known) => known.key === entry.key)).length }
      ;({ listed, matches, withoutDoi, otherDoi } = mergedCandidates(listed, extra, target))
    }
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          doi: target,
          library: options.library,
          searched: doiSearch.total,
          titleLookup: byTitle,
          matches,
          withoutDoi,
          otherDoi,
        },
        null,
        2,
      ),
    )
    return
  }
  console.log(`doi     : ${target}`)
  console.log(`searched: ${doiListed.length} of ${doiSearch.total} candidate(s) from the DOI text search`)
  console.log(
    `carries : ${matches.length} with that DOI · ${withoutDoi.length} with no DOI field · ${otherDoi.length} with a different DOI`,
  )
  if (byTitle !== null) {
    console.log(
      `by title: no record carries that DOI, so the registry title "${byTitle.title}" was searched instead${
        byTitle.found === 0 ? ' - and it found nothing either' : ` (${byTitle.found} more candidate(s))`
      }`,
    )
  }
  for (const match of matches) console.log(`match   : ${match.key}  ${match.ref}  ${match.itemType}  ${match.title}`)
  if (withoutDoi.length > 0) {
    console.log('')
    console.log('no DOI  : the DOI field of these records is empty, so the identifier cannot confirm or deny them:')
    for (const entry of withoutDoi) console.log(`          ${entry.key}  ${entry.ref}  ${entry.itemType}  ${entry.title}`)
  }
  if (otherDoi.length > 0) {
    console.log('')
    console.log('other   : these carry a DOI other than the one asked; a typo on either side is the usual cause:')
    for (const entry of otherDoi) console.log(`          ${entry.key}  ${entry.doi}  ${entry.title}`)
  }
  if (matches.length === 0) {
    console.log('')
    // The hedge and the pointer answer different questions, so a no-DOI candidate must not replace
    // "cannot prove absence" with "is probably this one": both sentences are printed.
    console.log(
      'NOT FOUND by identifier - this is not a failure, and not proof of absence.' +
        (withoutDoi.length > 0 ? ' The records under "no DOI" above are what it could still be: read one.' : ''),
    )
    if (withoutDoi.length === 0) {
      console.log(
        listed.length === 0
          ? 'The text search found no candidate at all.'
          : 'The candidates above are what a text search turned up; read one to settle it.',
      )
    }
  }
  console.log('hint    : --item <key> reads one; --match <file> answers a whole reference list, by DOI or title.')
}

/** What changed in the library since a version, or the baseline a later call can diff from. */
async function runChanges(options) {
  const library = options.library
  const current = await libraryVersion(library)
  if (current.version === 0) {
    throw new Refusal('this build reports no library version, so no diff can be attributed to one snapshot', {
      fix: 'read the library directly; the changes cursor needs Zotero 10, which reports Last-Modified-Version',
    })
  }
  if (options.since === null) {
    if (options.json) {
      console.log(
        JSON.stringify(
          { library, serverId: current.serverId, version: current.version, since: null, changed: [], total: 0 },
          null,
          2,
        ),
      )
      return
    }
    console.log(`server  : ${current.serverId}`)
    console.log(`version : ${current.version}`)
    console.log(`cursor  : pass --since ${current.version} on the next call to see what changed after this reading`)
    return
  }

  const diff = await changedItemsSince(options.since, library)
  if (diff.unsupported) {
    throw new Refusal(`this build cannot diff from version ${options.since}`, {
      fix: 'take a baseline with --changes, then pass the version it prints',
    })
  }
  const changed = diff.keys.map((key) => ({ key, ref: itemRef(key, library) }))
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          library,
          serverId: diff.serverId || current.serverId,
          version: diff.version,
          since: options.since,
          total: diff.total,
          changed,
        },
        null,
        2,
      ),
    )
    return
  }
  console.log(`server  : ${diff.serverId || current.serverId}`)
  console.log(`since   : ${options.since}`)
  console.log(`version : ${diff.version}`)
  console.log(`changed : ${diff.total} top-level item(s)${changed.length < diff.total ? ` (listing ${changed.length})` : ''}`)
  for (const entry of changed) console.log(`  ${entry.key}  ${entry.ref}`)
  console.log(`next    : --since ${diff.version}`)
}

/** The item types this build serves, sorted. */
async function runItemTypes(options) {
  const rows = await itemTypes()
  const types = rows
    .map((row) => ({ itemType: row?.itemType ?? row?.name ?? '', localized: row?.localized ?? '' }))
    .filter((row) => row.itemType !== '')
    .sort((a, b) => a.itemType.localeCompare(b.itemType))
  if (options.json) {
    console.log(JSON.stringify({ total: types.length, itemTypes: types }, null, 2))
    return
  }
  console.log(`item types: ${types.length}`)
  for (const type of types) console.log(`${type.itemType}${type.localized ? `  (${type.localized})` : ''}`)
}

/** The fields and creator types one item type accepts. */
async function runItemFields(options) {
  const type = options.value
  const fields = await itemTypeFields(type)
  if (fields === null) {
    throw new Refusal(`this build does not expose the field schema for ${type} (404)`, {
      fix: 'the editable-field whitelist remains the only check on this build; try a known field instead',
    })
  }
  const creators = await getJson(`/api/itemTypeCreatorTypes?itemType=${encodeURIComponent(type)}`).catch(() => [])
  const names = fields.map((row) => row?.field).filter(Boolean).sort()
  const creatorTypes = (Array.isArray(creators) ? creators : [])
    .map((row) => row?.creatorType)
    .filter(Boolean)
    .sort()
  if (options.json) {
    console.log(JSON.stringify({ itemType: type, fields: names, creatorTypes }, null, 2))
    return
  }
  console.log(`item type : ${type}`)
  console.log(`fields    : ${names.join(' · ')}`)
  console.log(`creators  : ${creatorTypes.join(' · ') || '(none reported)'}`)
}

/** The saved searches filed in one library. */
async function runSavedSearches(options) {
  const rows = await savedSearches(options.library)
  const searches = (Array.isArray(rows) ? rows : []).map((row) => ({
    key: row?.key ?? '',
    name: row?.data?.name ?? row?.name ?? '(unnamed)',
  }))
  if (options.json) {
    console.log(JSON.stringify({ library: options.library, total: searches.length, savedSearches: searches }, null, 2))
    return
  }
  console.log(`saved searches: ${searches.length}`)
  for (const search of searches) console.log(`${search.key}  ${search.name}`)
}

async function runCollections(options) {
  const { rows, total } = await paginatedJson(`${libraryPrefix(options.library)}/collections?format=json&limit=200`)
  const tree = buildCollectionTree(rows)
  if (options.json) {
    console.log(JSON.stringify({ total, collections: tree }, null, 2))
    return
  }
  console.log(`collections: ${total} in ${tree.length} root(s); the number after the key is its item count`)
  const walk = (nodes, depth) => {
    for (const node of nodes) {
      console.log(`${'  '.repeat(depth)}${node.key}  ${String(node.count).padStart(5)}  ${node.name}`)
      walk(node.children, depth + 1)
    }
  }
  walk(tree, 0)
}

/**
 * One collection's members, as records unless `--all-rows` asks for every member.
 *
 * A note filed in a collection is a member in its own right, so the rows arrive mixed and nothing is
 * collapsed onto a parent - but a listing of papers is what a reader wants, and measured, "+04-2"
 * answers 56 rows for its 12 records: a row-sized page of ten showed ten notes and no papers. So
 * `--limit` counts RECORDS, and the notes and attachments are counted and named rather than printed.
 *
 * @param {object} options The parsed command line.
 * @returns {Promise<void>} Prints the listing.
 */
async function runCollectionItems(options) {
  await requireCollection(options.value, { library: options.library })
  const base = `${libraryPrefix(options.library)}/collections/${options.value}/items?format=json`
  const shown = []
  let records = 0
  let scanned = 0
  let total = 0
  for (let start = 0; start < LISTING_SCAN; start += SCREEN_PAGE) {
    const page = await paginatedJson(`${base}&limit=${SCREEN_PAGE}&start=${start}`)
    total = page.total
    for (const row of page.rows) {
      scanned += 1
      const itemType = row.data?.itemType
      if (!options.allRows && (itemType === 'note' || itemType === 'attachment')) continue
      records += 1
      if (shown.length < options.limit) shown.push(row)
    }
    if (scanned >= total || shown.length >= options.limit) break
  }
  const complete = scanned >= total
  const hidden = scanned - records
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          collection: options.value,
          total,
          scanned,
          complete,
          records: options.allRows ? undefined : records,
          hidden: options.allRows ? undefined : hidden,
          shown: shown.length,
          items: shown.map((row) => itemForJson(row.data ?? {})),
        },
        null,
        2,
      ),
    )
    return
  }
  console.log(
    `collection: ${options.value} · ${total} row(s)${complete ? '' : ` · ${scanned} read`}` +
      (options.allRows ? '' : ` · ${records} record(s) · ${hidden} note/attachment hidden`),
  )
  if (shown.length === 0) {
    console.log(`\n0 ${options.allRows ? 'items' : 'records'} in this collection.`)
    return
  }
  console.log('')
  shown.forEach((row, index) => {
    const data = row.data ?? {}
    const label = `[${data.itemType ?? 'unknown type'}]`
    const year = yearOf(data.date) || '????'
    const title = data.title || (data.itemType === 'note' ? '(a note - read it in the application)' : '(no title)')
    const parent = data.parentItem ? `   parent ${data.parentItem}` : ''
    console.log(`${index + 1}. ${row.key}  ${year}  ${label}  ${title}${parent}`)
  })
  // A listing that silently stops reads as "this is the collection". Measured: one collection reported
  // 34 items in the tree and the default page listed 10 of them.
  if (!complete || shown.length < records) {
    console.log('')
    const what = options.allRows ? 'row(s)' : 'record(s)'
    console.log(
      `truncated : showing ${shown.length} of ${records} ${what}` +
        (complete ? '' : `, read from the first ${scanned} of ${total} rows`) +
        ' - the rest are NOT listed. Raise --limit' +
        (options.allRows ? '.' : ', or use --screen to read the whole collection.'),
    )
  }
}

/**
 * Every row of one collection, paged.
 *
 * Measured 2026-10-19 against this library: `start` IS honoured (`start=5` and `start=12` answered
 * different rows), so a collection larger than one page can be enumerated rather than truncated. A
 * parent collection does NOT include its subcollections' items — asked for one whose children held
 * items, the endpoint answered total 0 — so a pass that wants a subtree has to name each collection.
 *
 * @param {string} key A collection key.
 * @returns {Promise<{rows: object[], total: number, complete: boolean, collection: object}>} Rows in
 *   library order, the library's own total, whether every one of them was read, and the collection
 *   itself - read once here so naming it costs no second request.
 */
async function collectionRows(key, library = PERSONAL_LIBRARY) {
  const collection = await requireCollection(key, { library })
  const rows = []
  let total = 0
  for (let start = 0; start < SCREEN_CAP; start += SCREEN_PAGE) {
    const page = await paginatedJson(
      `${libraryPrefix(library)}/collections/${key}/items?format=json&limit=${SCREEN_PAGE}&start=${start}`,
    )
    total = page.total
    rows.push(...page.rows)
    if (page.rows.length < SCREEN_PAGE || rows.length >= total) break
  }
  return { rows, total, complete: rows.length >= total, collection }
}

/**
 * A collection's rows as a screening pass: every record once, with its abstract cut to a fixed length.
 *
 * A note filed in a collection is a member in its own right, so the rows arrive mixed and the pass
 * separates them rather than collapsing a note onto "its" record — a screening pass judges records, and
 * a note has no abstract to judge by.
 *
 * @param {object[]} rows Rows as the collection endpoint returns them.
 * @param {{limit?: number}} [options] Characters of abstract kept per record.
 * @returns {{records: Array<{key: string, year: string, itemType: string, title: string, excerpt: string, characters: number}>,
 *   skipped: {note: number, attachment: number}, budget: number, withAbstract: number}} The records in
 *   library order, what was skipped, the characters of abstract text the pass will print, and how many
 *   records carry one.
 */
export function screenRows(rows, { limit = DEFAULT_SCREEN_LIMIT } = {}) {
  const skipped = { note: 0, attachment: 0 }
  const records = []
  for (const row of rows) {
    const data = row.data ?? {}
    const type = data.itemType
    if (type === 'note' || type === 'attachment') {
      skipped[type] += 1
      continue
    }
    const abstract = visibleText(data.abstractNote ?? '')
    const excerpt = abstract.length > limit ? `${abstract.slice(0, limit)}…` : abstract
    records.push({
      key: row.key,
      year: yearOf(data.date) || '????',
      itemType: type ?? 'unknown',
      title: data.title || '(no title)',
      excerpt,
      characters: excerpt.length,
    })
  }
  return {
    records,
    skipped,
    budget: records.reduce((sum, record) => sum + record.characters, 0),
    withAbstract: records.filter((record) => record.excerpt !== '').length,
  }
}

/**
 * One collection as a screening pass: every record once, with its abstract cut to a fixed length.
 *
 * The pass says what it read and what it skipped, and claims nothing about an attachment: whether a
 * record has readable text needs its children, which is the reading round's errand, not this one's.
 */
async function runCollectionScreening(options) {
  const { rows, total, complete, collection } = await collectionRows(options.value, options.library)
  const name = collection?.name ?? ''
  const { records, skipped, budget, withAbstract } = screenRows(rows, { limit: options.screenLimit })

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          collection: { key: options.value, name },
          total,
          rows: rows.length,
          complete,
          skipped,
          budget,
          records,
        },
        null,
        2,
      ),
    )
    return
  }

  console.log(
    `collection : ${options.value}  "${name}"  · total ${total} rows · showing 1-${rows.length}` +
      (complete ? '' : '   INCOMPLETE'),
  )
  console.log(
    `records    : ${records.length} of ${rows.length} rows are records; ${skipped.note} note(s), ${skipped.attachment} attachment(s) skipped`,
  )
  console.log(`abstracts  : ${withAbstract}/${records.length} have one`)
  console.log(`budget     : ~${budget.toLocaleString('en-US')} characters of abstract text`)
  if (!complete) {
    console.log(
      `incomplete : the pass stopped at ${rows.length} of ${total} rows (cap ${SCREEN_CAP}); this is NOT the whole collection`,
    )
  }
  if (records.length === 0) {
    console.log('\n0 records in this collection.')
    return
  }
  console.log('')
  records.forEach((record, index) => {
    console.log(
      `${String(index + 1).padStart(2)}. ${record.key}  ${record.year}  ${record.itemType}  ${record.title}`,
    )
    console.log(`    abs: ${record.excerpt || '(no abstract)'}`)
  })
  console.log('')
  console.log(
    'not claimed : whether a record has a readable attachment - that needs its children, which this pass does not read.',
  )
}

/**
 * Every record of one item type, in pages of the library's own maximum.
 *
 * The rows are the library's list rows (key + data), not search hits: an attachment carries its
 * `linkMode`, `contentType` and `parentItem` only here, which is exactly what telling a stored PDF
 * from an imported web snapshot needs.
 *
 * @param {object} options Parsed flags; `value` is the item type, the rest filter or page it.
 * @returns {Promise<void>} Prints the listing, or `--json`'s object.
 */
async function runItemsOfType(options) {
  const records = []
  let total = 0
  while (records.length < options.limit) {
    const want = Math.min(MAX_LIMIT, options.limit - records.length)
    const params = new URLSearchParams({
      itemType: options.value,
      limit: String(want),
      start: String(options.offset + records.length),
      format: 'json',
    })
    if (options.sort) params.set('sort', options.sort)
    if (options.direction) params.set('direction', options.direction)
    const { rows, total: reported } = await paginatedJson(`${libraryPrefix(options.library)}/items?${params}`)
    total = reported
    records.push(...rows)
    if (rows.length < want) break
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          itemType: options.value,
          library: options.library,
          total,
          offset: options.offset,
          shown: records.length,
          records: records.map((row) => ({
            key: row.key,
            ref: itemRef(row.key, options.library),
            record: row.data,
          })),
        },
        null,
        2,
      ),
    )
    return
  }

  const filters = [options.sort ? `sort=${options.sort}${options.direction ? `/${options.direction}` : ''}` : ''].filter(Boolean)
  console.log(`type    : ${options.value}`)
  if (filters.length > 0) console.log(`filter  : ${filters.join(' · ')}`)
  console.log(
    `scope   : total ${total} · shown ${records.length} · offset ${options.offset} · limit ${options.limit}` +
      (records.length < total ? `  (the total is the library's, the rows are this page)` : ''),
  )
  if (records.length === 0) {
    console.log(`\n0 records of type '${options.value}'. This is an answer, not a failure.`)
    return
  }
  if (options.offset + records.length < total) {
    console.log(
      `next    : node tools/zotero-read.mjs --item-type ${options.value} --offset ${options.offset + records.length} --limit ${options.limit}   # the next page`,
    )
  }
  console.log('')
  records.forEach((row, index) => {
    const record = row.data ?? {}
    const year = yearOf(record.date)
    console.log(
      `${options.offset + index + 1}. ${row.key}  ${year || '????'}  [${record.itemType ?? options.value}]  ${record.title || '(no title on this record)'}`,
    )
    const authors = shortCreators(record.creators)
    if (authors) console.log(`   by   : ${authors}`)
    const filing = [
      record.parentItem ? `filed under ${record.parentItem}` : '',
      record.linkMode ?? '',
      record.contentType ?? '',
    ].filter(Boolean)
    if (filing.length > 0) console.log(`   file : ${filing.join('  ')}`)
    if (record.deleted) console.log('   state: in the Trash')
  })
}

async function runTags(options) {
  const { rows, total } = await paginatedJson(`${libraryPrefix(options.library)}/tags?format=json&limit=100`)
  const tags = rows.map((row) => ({
    tag: row.tag,
    count: row.meta?.numItems ?? 0,
    automatic: row.meta?.type === 1,
  }))
  if (options.json) {
    console.log(JSON.stringify({ total, tags }, null, 2))
    return
  }
  console.log(`tags    : ${total} in the library, showing ${tags.length}, most used first`)
  for (const entry of [...tags].sort((a, b) => b.count - a.count)) {
    console.log(`${String(entry.count).padStart(5)}  ${entry.automatic ? '[auto]' : '      '} ${entry.tag}`)
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  await printIdentity(options.json)
  if (options.library.type !== 'user' || options.library.id !== 0) {
    const write = options.json ? console.error : console.log
    write(`shelf   : ${options.library.type}:${options.library.id}`)
  }
  const modes = {
    search: runSearch,
    item: runItem,
    fulltext: runFulltext,
    retrieve: runRetrieve,
    locate: runLocate,
    collections: runCollections,
    collection: options.screen ? runCollectionScreening : runCollectionItems,
    tags: runTags,
    changes: runChanges,
    'item-types': runItemTypes,
    'item-fields': runItemFields,
    'saved-searches': runSavedSearches,
    'find-doi': runFindDoi,
    items: runItems,
    match: runMatch,
    'items-of-type': runItemsOfType,
  }
  await modes[options.mode](options)
}

// NOT `await main()`. This module is a command, and the self-test imports its pure functions; a
// pending top-level await here would leave an importable module mid-evaluation.
const isEntryPoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntryPoint && wantsHelp(process.argv.slice(2))) {
  process.exitCode = reportHelp(USAGE)
} else if (isEntryPoint) {
  main().catch((error) => {
    process.exitCode = reportFailure(error, { usage: USAGE })
  })
}
