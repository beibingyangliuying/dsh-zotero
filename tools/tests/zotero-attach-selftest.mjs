// Self-test for the attach command, runnable without the library.
//
// Usage: node tools/tests/zotero-attach-selftest.mjs
//
// Three properties are load-bearing. A dry run is the default and writes nothing. The recorded path
// says whether the link is portable, because an absolute path that silently becomes relative would
// be a lie about the file. And a write that may have landed is reported as unconfirmed, never as a
// failure: the next run would answer a "failure" with a second link.
//
// The command line is spawned against a STUB library and real temporary files. A scenario asserts
// what the stub library holds afterwards, not only what the tool printed.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { contentTypeFor, linkPlan, parentProblem, titleFor } from '../zotero-attach.mjs'
import { attachmentPathMatches, baseAttachmentPath } from '../zotero-attachments.mjs'

let failures = 0
const check = (condition, label, detail = '') => {
  console.log(`  ${condition ? 'OK  ' : 'FAIL'} ${label}${detail ? `  -> ${detail}` : ''}`)
  if (!condition) failures += 1
}

console.log('attachment attach self-test')

// --- what the plan says before anything is read ------------------------------------------------

console.log('\n[1] content types, titles and parent types')
check(contentTypeFor('paper.pdf').contentType === 'application/pdf', 'a PDF is application/pdf')
check(contentTypeFor('paper.PDF').contentType === 'application/pdf', 'the extension is case-insensitive')
check(
  contentTypeFor('notes.unknown').known === false,
  'an unknown extension is reported as unknown',
  contentTypeFor('notes.unknown').contentType,
)
check(titleFor('A study.pdf') === 'A study', 'the default title drops the extension', titleFor('A study.pdf'))
check(titleFor('...', 'ABCD1234') === 'ABCD1234', 'a name with no stem falls back to the parent key')
check(parentProblem({ itemType: 'journalArticle' }) === '', 'a regular item can carry an attachment')
check(parentProblem({ itemType: 'attachment' }) !== '', 'an attachment cannot')
check(parentProblem({ itemType: 'note' }) !== '', 'a note cannot')
check(parentProblem({ itemType: 'annotation' }) !== '', 'an annotation cannot')

console.log('\n[2] the path the library records')
const inside = linkPlan({
  file: join(tmpdir(), 'store', 'paper.pdf'),
  base: join(tmpdir(), 'store'),
  parentKey: 'ABCD1234',
  parentTitle: 'A Study',
  intoBase: false,
  title: 'paper',
  contentType: 'application/pdf',
})
check(inside.portable && inside.storedPath === 'paper.pdf', 'a file inside the base directory is stored relative to it', inside.storedPath)
const outside = linkPlan({
  file: join(tmpdir(), 'elsewhere', 'paper.pdf'),
  base: join(tmpdir(), 'store'),
  parentKey: 'ABCD1234',
  parentTitle: 'A Study',
  intoBase: false,
  title: 'paper',
  contentType: 'application/pdf',
})
check(!outside.portable, 'a file outside it is stored as an absolute path', outside.storedPath)
const plannedCopy = linkPlan({
  file: join(tmpdir(), 'elsewhere', 'paper.pdf'),
  base: join(tmpdir(), 'store'),
  parentKey: 'ABCD1234',
  parentTitle: 'A Study',
  intoBase: true,
  title: 'paper',
  contentType: 'application/pdf',
})
check(
  plannedCopy.destination === join(tmpdir(), 'store', 'A Study.pdf'),
  '--into-base names the copy after the parent title',
  plannedCopy.destination,
)
check(plannedCopy.portable && plannedCopy.storedPath === 'A Study.pdf', 'and plans a portable path for the copy')
check(plannedCopy.candidates.includes('A Study.pdf'), 'the plan compares every spelling the library may hold')

// The library answers a portable link as "attachments:name.pdf", and a Windows profile keeps its prefs
// one level down under Profiles. Both spellings are what make the dedupe and --into-base work here.
check(
  attachmentPathMatches('attachments:A Study.pdf', ['A Study.pdf']),
  'the library records a portable link under attachments:, and the plan still recognizes it',
)
check(attachmentPathMatches('attachments:a study.pdf', ['A Study.pdf']), 'the comparison is case-insensitive')
const nestedProfile = mkdtempSync(join(tmpdir(), 'attach-profile-nested-'))
mkdirSync(join(nestedProfile, 'Profiles', 'run.default'), { recursive: true })
writeFileSync(
  join(nestedProfile, 'Profiles', 'run.default', 'prefs.js'),
  'user_pref("extensions.zotero.baseAttachmentPath", "D:\\\\Store");\n',
)
check(
  baseAttachmentPath(nestedProfile) === 'D:\\Store',
  'a Windows profile keeps its base attachment directory under Profiles/',
  baseAttachmentPath(nestedProfile),
)

// --- the command line against a stub library ----------------------------------------------------

console.log("\n[3] the command line against a stub library, not the owner's")

const scratch = mkdtempSync(join(tmpdir(), 'attach-cli-'))
const storeDir = join(scratch, 'store')
mkdirSync(storeDir)
const insideFile = join(storeDir, 'paper.pdf')
writeFileSync(insideFile, '%PDF-1.4 stub bytes inside the base directory\n', 'utf8')
const outsideFile = join(scratch, 'scan.pdf')
writeFileSync(outsideFile, '%PDF-1.4 stub bytes outside the base directory\n', 'utf8')
const differentFile = join(scratch, 'different.pdf')
writeFileSync(differentFile, '%PDF-1.4 different bytes\n', 'utf8')
const unknownFile = join(scratch, 'data.unknown')
writeFileSync(unknownFile, 'no extension says what this is\n', 'utf8')
const destinationFile = join(storeDir, 'A Study.pdf')
const grantPath = join(scratch, 'grant.json')
const tool = fileURLToPath(new URL('../zotero-attach.mjs', import.meta.url))

/** A Zotero profile that either records a base attachment directory or does not. */
const makeProfile = (prefs) => {
  const root = mkdtempSync(join(tmpdir(), 'attach-profile-'))
  mkdirSync(join(root, 'run.default'))
  writeFileSync(join(root, 'run.default', 'prefs.js'), prefs)
  return root
}
const profileWithBase = makeProfile(
  `user_pref("extensions.zotero.baseAttachmentPath", ${JSON.stringify(storeDir)});\n`,
)
const profileWithoutBase = makeProfile('user_pref("extensions.zotero.useDataDir", true);\n')

const baseParent = () => ({ key: 'PARENT01', itemType: 'journalArticle', title: 'A Study', version: 3 })

// The library the tool talks to, plus the hooks a scenario replaces. A null hook means "behave like
// the thing the attach was measured against".
const stub = {
  items: { PARENT01: baseParent() },
  children: { PARENT01: [] },
  notes: [],
  requests: [],
  links: [],
  notesCreated: 0,
  authorize: () => ({ status: 200, body: { key: 'stub-key', remember: false } }),
  createLink: null,
  childrenStatus: 0,
  readBackStatus: 0,
}

const resetLibrary = () => {
  stub.items = { PARENT01: baseParent() }
  stub.children = { PARENT01: [] }
  stub.notes = []
  stub.requests.length = 0
  stub.links.length = 0
  stub.notesCreated = 0
  stub.authorize = () => ({ status: 200, body: { key: 'stub-key', remember: false } })
  stub.createLink = null
  stub.childrenStatus = 0
  stub.readBackStatus = 0
}

/** A created linked attachment, in the shape the tool reads back. */
const addLink = (payload) => {
  const key = `NEWLINK${String(stub.links.length + 1).padStart(2, '0')}`
  stub.items[key] = {
    key,
    itemType: 'attachment',
    linkMode: 'linked_file',
    parentItem: payload.parentItem,
    contentType: payload.contentType,
    path: payload.path,
    title: payload.title,
    version: 1,
  }
  stub.children[payload.parentItem] = [...(stub.children[payload.parentItem] ?? []), key]
  stub.links.push(payload)
  return key
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const path = url.pathname
  stub.requests.push(`${req.method} ${path}`)
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(body === undefined ? '' : JSON.stringify(body))
  }
  const readBody = (done) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => done(raw))
  }

  if (path === '/api/') {
    res.writeHead(200, {
      'content-type': 'application/json',
      'zotero-server-id': 'stub-server',
      'x-zotero-version': 'stub',
    })
    res.end('{}')
    return
  }
  if (path === '/api/local/authorize' && req.method === 'POST') {
    const answer = stub.authorize()
    if (answer.status !== 200) send(answer.status, { error: 'the stub declined the dialog' })
    else send(200, answer.body)
    return
  }
  if (path === '/api/users/0/items' && req.method === 'GET') {
    // The index wake-up looks for the note; nothing else lists items here.
    send(200, url.searchParams.get('itemType') === 'note' ? stub.notes : [])
    return
  }
  if (path === '/api/users/0/items' && req.method === 'POST') {
    readBody((raw) => {
      const [payload] = JSON.parse(raw)
      if (payload.itemType === 'note') {
        const key = `NOTE${String(++stub.notesCreated).padStart(4, '0')}`
        stub.notes.push({ key, data: { itemType: 'note', note: payload.note, version: 1 } })
        send(200, { successful: { 0: key } })
        return
      }
      if (stub.createLink) {
        const answer = stub.createLink(payload)
        send(answer.status, answer.body)
        return
      }
      send(200, { successful: { 0: addLink(payload) } })
    })
    return
  }
  const childrenPath = /^\/api\/users\/0\/items\/([A-Z0-9]+)\/children$/.exec(path)
  if (childrenPath) {
    if (stub.childrenStatus) {
      send(stub.childrenStatus, { error: 'the stub could not list the children' })
      return
    }
    send(
      200,
      (stub.children[childrenPath[1]] ?? []).map((key) => ({ key, data: stub.items[key] })),
    )
    return
  }
  const itemPath = /^\/api\/users\/0\/items\/([A-Z0-9]+)$/.exec(path)
  if (itemPath) {
    if (req.method === 'PATCH') {
      send(200, {})
      return
    }
    if (itemPath[1].startsWith('NEWLINK') && stub.readBackStatus) {
      send(stub.readBackStatus, { error: 'the stub could not read this item back' })
      return
    }
    const row = stub.items[itemPath[1]]
    if (!row) {
      send(404, { error: 'not found' })
      return
    }
    send(200, { data: row })
    return
  }
  send(404, { error: 'not found' })
})

await new Promise((done) => server.listen(0, '127.0.0.1', done))
const origin = `127.0.0.1:${server.address().port}`
const runAsync = (args, profile, extraEnv = {}) =>
  new Promise((done) => {
    const child = spawn(process.execPath, [tool, ...args], {
      env: {
        ...process.env,
        ZOTERO_LOCAL_API: origin,
        ZOTERO_LOCAL_KEY_STORE: grantPath,
        ZOTERO_PROFILE_DIR: profile,
        ...extraEnv,
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('close', (status) => done({ status, stdout, stderr }))
  })
const output = (run) => run.stdout + run.stderr
const writesSent = () => stub.requests.filter((line) => line === 'POST /api/users/0/items').length
const linesWith = (text, needle) =>
  text
    .trim()
    .split(/\r?\n/)
    .find((line) => line.includes(needle)) ?? ''

// --- refusals before the library is read --------------------------------------------------------

resetLibrary()
const noItem = await runAsync([], profileWithoutBase)
check(noItem.status === 2, 'a missing --item is exit 2', `status ${noItem.status}`)
check(output(noItem).includes('pass --item'), 'and the message names the flag', linesWith(output(noItem), 'pass --item'))

resetLibrary()
const badFlag = await runAsync(['--item', 'PARENT01', '--file', outsideFile, '--bogus'], profileWithoutBase)
check(badFlag.status === 2, 'an unknown flag is exit 2', `status ${badFlag.status}`)
check(output(badFlag).includes('unrecognised argument'), 'and the message names it')

resetLibrary()
const badKey = await runAsync(['--item', 'parent1', '--file', outsideFile], profileWithoutBase)
check(badKey.status === 2, 'an item key of the wrong shape is exit 2', `status ${badKey.status}`)
check(output(badKey).includes('eight-character'), 'and the message says what a key is')

resetLibrary()
const missingFile = await runAsync(['--item', 'PARENT01', '--file', join(scratch, 'no-such.pdf')], profileWithoutBase)
check(missingFile.status === 2, 'a file that is not there is exit 2', `status ${missingFile.status}`)
check(output(missingFile).includes('does not exist'), 'and the message names the path')

resetLibrary()
stub.items.PARENT01 = { key: 'PARENT01', itemType: 'attachment', title: 'A stored copy', version: 3 }
const underAttachment = await runAsync(['--item', 'PARENT01', '--file', outsideFile], profileWithoutBase)
check(underAttachment.status === 2, 'a parent that is itself an attachment is exit 2', `status ${underAttachment.status}`)
check(output(underAttachment).includes('cannot carry an attachment'), 'and the message says why')
check(writesSent() === 0, 'and nothing was written', stub.requests.join(' | '))

// --- the default: a dry run that writes nothing ------------------------------------------------

resetLibrary()
const absolutePlan = await runAsync(['--item', 'PARENT01', '--file', outsideFile], profileWithoutBase)
check(absolutePlan.status === 0, 'a dry run exits 0', `status ${absolutePlan.status}`)
check(absolutePlan.stdout.includes('DRY RUN'), 'and says nothing was written')
check(
  absolutePlan.stdout.includes('(absolute path: no base attachment directory is recorded)'),
  'a file with no base directory is reported as an absolute link',
)
check(
  output(absolutePlan).includes('stops resolving when the library is opened on another machine'),
  'and the report says what an absolute link costs',
)
check(
  stub.requests.every((line) => line.startsWith('GET ')),
  'every request it sent was a GET',
  stub.requests.join(' | '),
)
check(stub.links.length === 0, 'and no link was created')

resetLibrary()
const portablePlan = await runAsync(['--item', 'PARENT01', '--file', insideFile], profileWithBase)
check(portablePlan.status === 0, 'a dry run inside the base directory exits 0', `status ${portablePlan.status}`)
check(portablePlan.stdout.includes('stored as : paper.pdf'), 'and the stored path is relative to it')
check(portablePlan.stdout.includes('portable link'), 'and it is called a portable link')
check(
  !output(portablePlan).includes('stops resolving'),
  'the portable plan does not carry the absolute-path warning',
  output(portablePlan).includes('stops resolving') ? 'warning present' : 'no warning',
)

resetLibrary()
const unknownPlan = await runAsync(['--item', 'PARENT01', '--file', unknownFile], profileWithoutBase)
check(unknownPlan.status === 0, 'a file whose extension states no media type is still planned', `status ${unknownPlan.status}`)
check(unknownPlan.stdout.includes('warning   : the extension states no media type'), 'and the plan warns about the type')
check(unknownPlan.stdout.includes('application/octet-stream'), 'and stores the generic type')

resetLibrary()
const typedPlan = await runAsync(
  ['--item', 'PARENT01', '--file', unknownFile, '--content-type', 'text/csv', '--title', 'Raw data: run 1'],
  profileWithoutBase,
)
check(typedPlan.status === 0, '--content-type and --title are accepted', `status ${typedPlan.status}`)
check(typedPlan.stdout.includes('content   : text/csv (--content-type)'), 'the override is named as an override')
check(typedPlan.stdout.includes('title     : Raw data run 1'), 'the title is sanitized for the filesystem')
check(!typedPlan.stdout.includes('warning   : the extension states no media type'), 'and an override silences the warning')

// --- the parent may already link the file -------------------------------------------------------

resetLibrary()
stub.items.LINKED01 = {
  key: 'LINKED01',
  itemType: 'attachment',
  linkMode: 'linked_file',
  parentItem: 'PARENT01',
  contentType: 'application/pdf',
  path: outsideFile,
  title: 'scan',
  version: 2,
}
stub.children.PARENT01 = ['LINKED01']
const alreadyLinked = await runAsync(['--item', 'PARENT01', '--file', outsideFile, '--write', '--no-wake'], profileWithoutBase)
check(alreadyLinked.status === 0, 'a file the parent already links is exit 0', `status ${alreadyLinked.status}`)
check(alreadyLinked.stdout.includes('already linked as LINKED01'), 'and it names the existing link')
check(alreadyLinked.stdout.includes('nothing was written'), 'and says nothing was written')
check(writesSent() === 0, 'and no write was sent', stub.requests.join(' | '))

resetLibrary()
stub.items.LINKED02 = {
  key: 'LINKED02',
  itemType: 'attachment',
  linkMode: 'linked_file',
  parentItem: 'PARENT01',
  contentType: 'application/pdf',
  path: 'paper.pdf',
  title: 'paper',
  version: 2,
}
stub.children.PARENT01 = ['LINKED02']
const alreadyPortable = await runAsync(['--item', 'PARENT01', '--file', insideFile], profileWithBase)
check(alreadyPortable.status === 0, 'a link the library holds relative to the base is found too', `status ${alreadyPortable.status}`)
check(alreadyPortable.stdout.includes('already linked as LINKED02'), 'and the relative spelling matches')

// A children read that fails is not "not linked": before a write it must fail loud, or a check that
// never happened would become a second link.
resetLibrary()
stub.childrenStatus = 500
const blind = await runAsync(['--item', 'PARENT01', '--file', outsideFile, '--write'], profileWithoutBase)
check(blind.status === 1, 'a children read that fails before a write is exit 1', `status ${blind.status}`)
check(
  output(blind).includes('could not list the children'),
  'and the failure carries the library\'s words',
  linesWith(output(blind), 'ERROR'),
)
check(writesSent() === 0, 'and no write was sent', stub.requests.join(' | '))

// --- writing: --into-base copies first -----------------------------------------------------------

resetLibrary()
rmSync(destinationFile, { force: true })
const copied = await runAsync(['--item', 'PARENT01', '--file', outsideFile, '--into-base', '--write', '--no-wake'], profileWithBase)
check(copied.status === 0, '--into-base --write exits 0', `status ${copied.status}`)
check(copied.stdout.includes('copied    :'), 'and names the copy it made')
check(existsSync(destinationFile), 'the bytes were copied under the parent title')
check(
  existsSync(destinationFile) && readFileSync(destinationFile, 'utf8') === readFileSync(outsideFile, 'utf8'),
  'and the copy holds the file',
)
check(copied.stdout.includes('ATTACHED NEWLINK01 under PARENT01'), 'and the attachment was created')
check(stub.links.length === 1, 'exactly one link was created', `${stub.links.length} link(s)`)
check(stub.links[0]?.linkMode === 'linked_file', 'the record is a linked file')
check(stub.links[0]?.parentItem === 'PARENT01', 'filed under the parent')
check(stub.links[0]?.contentType === 'application/pdf', 'with the type the extension states')
check(
  stub.links[0]?.path === resolve(destinationFile),
  'the recorded path is the copy, which is inside the base directory',
  stub.links[0]?.path,
)
check(stub.links[0]?.title === 'scan', 'and the title comes from the file, not the parent')
check(copied.stdout.includes('[5] created linked attachment NEWLINK01'), 'the new key is printed')
check(copied.stdout.includes('read back : linked_file under PARENT01, application/pdf'), 'and the link is read back')
check(copied.stdout.includes('[6] --no-wake'), '--no-wake skips the index note')
check(!stub.requests.some((line) => line.includes('/items?itemType=note')), 'and sends no note request')

// An identical file already at the destination is reused, not copied over.
resetLibrary()
const reused = await runAsync(['--item', 'PARENT01', '--file', outsideFile, '--into-base', '--write', '--no-wake'], profileWithBase)
check(reused.status === 0, 'a destination that already holds identical bytes is accepted', `status ${reused.status}`)
check(reused.stdout.includes('already holds identical bytes, reused'), 'and the plan says it was reused')
check(reused.stdout.includes('copied    :') === false, 'and nothing was copied over it')
check(stub.links.length === 1 && stub.links[0]?.path === resolve(destinationFile), 'the existing copy is linked')

// A destination with different bytes is a refusal, never an overwrite.
resetLibrary()
writeFileSync(destinationFile, 'different bytes at the destination\n', 'utf8')
const conflict = await runAsync(['--item', 'PARENT01', '--file', outsideFile, '--into-base', '--write'], profileWithBase)
check(conflict.status === 2, 'a destination with different content is exit 2', `status ${conflict.status}`)
check(output(conflict).includes('would overwrite'), 'and the message says it would overwrite the destination')
check(
  readFileSync(destinationFile, 'utf8') === 'different bytes at the destination\n',
  'the existing file is untouched',
)
check(stub.links.length === 0, 'and nothing was linked', `${stub.links.length} link(s)`)
check(
  output(conflict).includes('drop --into-base'),
  'and the fix it names is actionable: drop --into-base, or rename the destination',
)
check(
  output(conflict).includes('pass --title') === false,
  'not --title, which leaves the destination name unchanged',
)

// A copy made before a refused write is named in the failure: it stays in the base directory.
resetLibrary()
rmSync(destinationFile, { force: true })
stub.createLink = () => ({ status: 400, body: { error: 'the stub refused the create' } })
const refusedCopy = await runAsync(
  ['--item', 'PARENT01', '--file', outsideFile, '--into-base', '--write', '--no-wake'],
  profileWithBase,
)
check(refusedCopy.status === 1, 'a refused create with --into-base is exit 1', `status ${refusedCopy.status}`)
check(existsSync(destinationFile), 'and the copy it made is still there')
check(
  output(refusedCopy).includes('stays at'),
  'and the failure says the copy remains, unlinked',
  linesWith(output(refusedCopy), 'ERROR'),
)
check(stub.links.length === 0, 'with no link created', `${stub.links.length} link(s)`)
stub.createLink = null

// --- writing: the default leaves the file where it is --------------------------------------------

resetLibrary()
const linked = await runAsync(['--item', 'PARENT01', '--file', outsideFile, '--write', '--no-wake'], profileWithoutBase)
check(linked.status === 0, 'a write that leaves the file in place exits 0', `status ${linked.status}`)
check(stub.links[0]?.path === resolve(outsideFile), 'the recorded path is the file itself', stub.links[0]?.path)
check(!output(linked).includes('copied    :'), 'and nothing was copied', linesWith(output(linked), 'copied'))

// The default wakes the index; a failed note is a warning, not a failed attach.
resetLibrary()
const woke = await runAsync(['--item', 'PARENT01', '--file', outsideFile, '--write'], profileWithoutBase)
check(woke.status === 0, 'a write with the index wake-up exits 0', `status ${woke.status}`)
check(woke.stdout.includes('[6] index drain woken by creating note NOTE0001'), 'and names the note it saved')
check(stub.notes.length === 1, 'exactly one note exists', `${stub.notes.length} note(s)`)
check(stub.notes[0]?.data?.note?.includes('Autoresearch index refresh'), 'and it carries the wake marker')

// --- a create that may have landed is never reported as a failure -------------------------------

resetLibrary()
stub.createLink = (payload) => {
  addLink(payload)
  return { status: 500, body: { error: 'boom' } }
}
const landed = await runAsync(['--item', 'PARENT01', '--file', outsideFile, '--write', '--no-wake'], profileWithoutBase)
check(landed.status === 3, 'a create that failed after landing is exit 3', `status ${landed.status}`)
check(output(landed).includes('UNCONFIRMED'), 'and the line is called unconfirmed, not failed', linesWith(output(landed), 'UNCONFIRMED'))
check(
  output(landed).includes('The parent now carries NEWLINK01'),
  'and it found the link the failed create had made',
  linesWith(output(landed), 'UNCONFIRMED'),
)
check(stub.links.length === 1, 'the create was not sent twice', `${stub.links.length} link(s)`)

// The link exists but reads back as something else: the only honest word is unconfirmed.
resetLibrary()
stub.createLink = (payload) => {
  const key = addLink(payload)
  stub.items[key] = { ...stub.items[key], contentType: 'text/html' }
  return { status: 200, body: { successful: { 0: key } } }
}
const mismatched = await runAsync(['--item', 'PARENT01', '--file', outsideFile, '--write', '--no-wake'], profileWithoutBase)
check(mismatched.status === 3, 'a link that does not read back as sent is exit 3', `status ${mismatched.status}`)
check(
  output(mismatched).includes('was created but does not read back as sent'),
  'and it says the attachment exists',
  linesWith(output(mismatched), 'UNCONFIRMED'),
)
check(mismatched.stdout.includes('NEWLINK01'), 'and names the key that now exists')

// The link was created and the read-back failed: the write is not called a failure.
resetLibrary()
stub.readBackStatus = 500
const unreadable = await runAsync(['--item', 'PARENT01', '--file', outsideFile, '--write', '--no-wake'], profileWithoutBase)
check(unreadable.status === 3, 'a link whose read-back failed is exit 3', `status ${unreadable.status}`)
check(
  output(unreadable).includes('could not be read back'),
  'and it names the read-back as what failed',
  linesWith(output(unreadable), 'UNCONFIRMED'),
)
check(unreadable.stdout.includes('NEWLINK01'), 'and names the key that now exists')

// A 4xx is the library refusing: nothing was written, so the answer is 1 and the run is not a success.
resetLibrary()
stub.createLink = () => ({ status: 400, body: { error: 'the stub refused the create' } })
const refused = await runAsync(['--item', 'PARENT01', '--file', outsideFile, '--write', '--no-wake'], profileWithoutBase)
check(refused.status === 1, 'a refused create is exit 1, not 3', `status ${refused.status}`)
check(output(refused).includes('refused the create'), 'and the line carries the library\'s own words', linesWith(output(refused), 'ERROR'))
check(stub.links.length === 0, 'and no link exists')

// Declined by the owner: nothing was written, and a run that attached nothing does not answer success.
resetLibrary()
stub.authorize = () => ({ status: 403 })
const declined = await runAsync(['--item', 'PARENT01', '--file', outsideFile, '--write'], profileWithoutBase)
check(declined.status === 1, 'a declined dialog is exit 1, not 0', `status ${declined.status}`)
check(writesSent() === 0, 'and it sends no write at all', stub.requests.join(' | '))
check(output(declined).includes('declined'), 'and the line names the dialog as the reason')

// --- the pure self-test runs without a library --------------------------------------------------

resetLibrary()
const selfRun = await runAsync(['--selftest'], profileWithoutBase)
check(selfRun.status === 0, 'the built-in self-test exits 0', `status ${selfRun.status}`)
check(selfRun.stdout.includes('PASS  (nothing was written)'), 'and says it wrote nothing')
check(selfRun.stdout.includes('the local API answers and identifies the library'), 'and checks the live seam through the stub')

server.close()

try {
  rmSync(scratch, { recursive: true, force: true })
} catch {
  // A failed cleanup must not fail the property under test.
}

console.log(
  failures === 0
    ? '\nPASS - a dry run writes nothing, a portable link is reported as one, and a write that may have landed is never called a failure'
    : `\nFAIL (${failures})`,
)
process.exit(failures === 0 ? 0 : 1)
