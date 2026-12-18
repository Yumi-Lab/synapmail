#!/usr/bin/env node
/**
 * Bench of lot I2 (lane `search-index`): the indexer (`lib/searchIndexer.ts`) and the index
 * hooks of the mutation functions (`lib/imap.ts`), measured against a FAKE IMAP server on
 * the loopback (`scripts/lib/fake-imap.mjs`) and the lane's database. SYNTHETIC data only:
 * throwaway users and mailboxes, synthetic messages, all deleted in `finally`. No real
 * mailbox is ever reached — the account rows point at `127.0.0.1:<fake port>`.
 *
 * The PRODUCT code runs unchanged: `processSearchIndex()` is the function the scheduler
 * calls, the mutations are the exported functions every route and rule goes through.
 *
 *   A. FIRST PASS — every message of every folder gets a row; envelopes fetched by batches
 *      of INDEX_BATCH_SIZE (several FETCH commands for the big folder); cursors complete;
 *      a sample row carries the decoded accented subject, sender, recipients, flags, size,
 *      Message-ID, In-Reply-To, attachment NAMES; the screen status counts it all.
 *   B. NEVER THE BODY — no FETCH of the indexer asks `BODY[`, `BODY.PEEK[` or `RFC822`
 *      (other than `RFC822.SIZE` and the one `BODY.PEEK[HEADER.FIELDS (From To Cc)]`
 *      section); no column of `search_index` holds the synthetic body marker; the fetch
 *      item list is exactly the envelope set plus that section.
 *   C. RESUME — a cursor rewound to the middle makes the next round fetch only ABOVE it.
 *   D. INCREMENTAL — new messages arrive with one `UID last+1:*` and no `SEARCH ALL`.
 *   E. THE `n:*` QUIRK — a UID consumed then gone (uidNext advanced, nothing new): the
 *      server returns the last message anyway; the indexer rewrites nothing.
 *   F. RECONCILE — messages removed and flags flipped by "another client" are only seen
 *      once the reconcile is due: dead rows pruned, flags refreshed.
 *   G. UIDVALIDITY — a changed validity rebuilds the folder: new subjects, new cursor.
 *   H. FOLDER GONE — a folder missing from LIST loses its rows and its cursor.
 *   I. MUTATIONS BY SYNAPMAIL — delete / move / read / star / folder read / empty /
 *      delete folder / rename folder through `lib/imap.ts` update the index AT ONCE,
 *      before any round; an index write refused after the server's acceptance does not
 *      fail the mutation (logged, left to the reconcile).
 *   J. UNREACHABLE — a mailbox whose login is refused is recorded (`last_error`, status
 *      `error`) and does not stop the next mailbox of the same round; fixed, it clears.
 *   N. ENVELOPE WITHOUT THE ADDRESS — the server's ENVELOPE answers NIL for a `To`, `Cc`
 *      or `From` it could not parse (seen in production with `To: a@b.c⏎ <a@b.c>`) while
 *      the raw header carries the address: the row takes it from the raw header, decoded,
 *      and the message is found by its recipient / copy / sender; a raw header with no
 *      address at all is kept as its decoded text; the envelope wins when it has one.
 *      A malformed header mailparser reads only PARTLY (staging: `From: Name
 *      <a@gmail.com<0612345678<<>` — the address is lost, 33 messages the server found
 *      and the index did not) keeps its whole decoded text in `raw_addresses`, so the
 *      lost word is found; a header the envelope did parse stores no such text.
 *      Rows left short by the code before this are fetched again ONCE per generation
 *      (`ADDRESS_CATCH_UP_GENERATION`), by UID list — only those rows, never the folder —
 *      and not again on the next round.
 *   M. NUL IN A HEADER — a message whose subject, sender name, recipient names and
 *      attachment name carry U+0000 (seen in production: Postgres refuses `\u0000` in
 *      jsonb, the whole batch was rejected every round and the mailbox never advanced)
 *      is indexed without the character, found by the rest of its subject, the message
 *      after it is indexed too and the mailbox shows no error.
 *   K. DISABLE — switching off leaves zero rows; the next round opens no connection to it.
 *
 *   node --experimental-strip-types scripts/check-search-indexer.mjs
 *   node --experimental-strip-types scripts/check-search-indexer.mjs --negative
 *
 * NEGATIVE CONTROL (`--negative`): the indexer is loaded from a COPY of lib/searchIndexer.ts
 * where (1) the fetch query also asks for the message source, (2) the `uid > last_uid`
 * filter is removed, (3) U+0000 is no longer stripped from the rows and (4) the raw
 * address headers are no longer fetched. B, E, M and N MUST turn red. What it proves:
 * those arms are sensitive to a body fetch, to the quirk, to a NUL reaching Postgres and
 * to the envelope being trusted alone. What it does NOT prove: the other arms against
 * other builds.
 */
import './alias-resolver.mjs'
import crypto from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import bcrypt from 'bcryptjs'
import pg from 'pg'
import { startFakeImap } from './lib/fake-imap.mjs'

for (const file of ['../.env', '../.env.local']) {
  const path = new URL(file, import.meta.url)
  if (!existsSync(path)) continue
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim()
  }
}
const NEGATIVE = process.argv.includes('--negative')
const harness = msg => { console.error(`HARNESS: ${msg}`); process.exit(2) }
for (const k of ['DATABASE_URL', 'ENCRYPTION_KEY']) if (!process.env[k]) harness(`${k} is not set`)

const failures = []
const check = (label, ok, detail = '') => {
  if (ok) { console.log(`  ok   ${label}`); return }
  console.error(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`)
  failures.push(label)
}
let unhandled = 0
process.on('unhandledRejection', err => { unhandled += 1; console.error('unhandled:', err) })

// After `alias-resolver`, never before: a STATIC import resolves before the hook is set.
const { encrypt } = await import('../lib/encrypt.ts')
const { getSearchIndexStatus, searchIndexFolders, setSearchIndexEnabled } = await import('../lib/searchIndex.ts')
const imapLib = await import('../lib/imap.ts')

// The indexer under test: the real module, or a copy with the body fetched and the quirk filter removed.
const INDEXER_URL = new URL('../lib/searchIndexer.ts', import.meta.url)
let indexerHref = INDEXER_URL.href
let tmp = null
if (NEGATIVE) {
  let source = readFileSync(INDEXER_URL, 'utf8')
  const query = /size: true,\n  headers: \[\.\.\.RAW_ADDRESS_HEADERS\],\n/
  const filter = /^.*uid <= afterUid.*\n/m
  const nul = /\.replace\(\/\\u0000\/g, ''\)/
  if (!query.test(source) || !filter.test(source) || !nul.test(source)) harness('cannot find the fetch query, the quirk filter or the NUL stripping in lib/searchIndexer.ts')
  source = source
    .replace(query, 'size: true, source: true,\n')
    .replace(filter, '')
    .replace(nul, '')
    .replace(/from '\.\/(\w+)'/g, (_, mod) => `from '${new URL(`../lib/${mod}.ts`, import.meta.url).href}'`)
    .replace(/^import \{ simpleParser, type AddressObject, type ParsedMail \} from 'mailparser'$/m, `import { simpleParser } from '${import.meta.resolve('mailparser')}'`)
  tmp = mkdtempSync(join(tmpdir(), 'sidx-negative-'))
  const file = join(tmp, 'searchIndexer.ts')
  writeFileSync(file, source)
  indexerHref = pathToFileURL(file).href
}
const { processSearchIndex, ADDRESS_CATCH_UP_GENERATION, INDEX_BATCH_SIZE, RAW_ADDRESS_HEADERS } = await import(indexerHref)
/** The one header section the indexer may ask: the raw address fields, nothing of the body. */
const HEADER_SECTION = `BODY.PEEK[HEADER.FIELDS (${RAW_ADDRESS_HEADERS.join(' ')})]`

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const sql = async (text, values = []) => (await pool.query(text, values)).rows
const created = { users: [] }
const tag = crypto.randomBytes(4).toString('hex')
const BODY_MARKER = 'SYNTHETIC-BODY'

const makeUser = async name => {
  const [user] = await sql(
    `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, 'user') RETURNING id`,
    [`bench-sidx2-${name}-${tag}@bench.invalid`, `bench indexer ${name}`, await bcrypt.hash(crypto.randomBytes(12).toString('hex'), 10)]
  )
  created.users.push(user.id)
  return user.id
}
/** A mailbox that reaches the FAKE server only. Cascades away with its user. */
const makeMailbox = async (userId, name, { port, user, pass }) => {
  const [row] = await sql(
    `INSERT INTO email_accounts (user_id, name, email, imap_host, imap_port, imap_secure,
       smtp_host, smtp_port, smtp_secure, username, password_encrypted)
     VALUES ($1,$2,$3,'127.0.0.1',$4,false,'smtp.bench.invalid',587,false,$5,$6) RETURNING id, imap_host, imap_port, imap_secure, username, password_encrypted`,
    [userId, `sidx2-${name}-${tag}`, `sidx2-${name}-${tag}@bench.invalid`, port, user, encrypt(pass)]
  )
  return row
}
const toConfig = row => ({
  id: row.id, imapHost: row.imap_host, imapPort: row.imap_port, imapSecure: row.imap_secure,
  username: row.username, passwordEncrypted: row.password_encrypted,
})

const count = async (accountId, folder) =>
  Number((await sql(`SELECT COUNT(*) AS n FROM search_index WHERE account_id = $1 ${folder ? 'AND folder = $2' : ''}`, folder ? [accountId, folder] : [accountId]))[0].n)
const cursor = async (accountId, folder) =>
  (await sql('SELECT * FROM search_index_folders WHERE account_id = $1 AND folder = $2', [accountId, folder]))[0]
const row = async (accountId, folder, uid) =>
  (await sql('SELECT * FROM search_index WHERE account_id = $1 AND folder = $2 AND uid = $3', [accountId, folder, uid]))[0]
/** The commands the fake server received since `from`. */
const since = (imap, from) => imap.log.slice(from)
const fetches = lines => lines.filter(l => /^\S+ UID FETCH /.test(l))
const bodyAsked = lines => lines.filter(l => /\bBODY\[|\bBODY\.PEEK\[|\bRFC822(?!\.SIZE)/.test(l.split(HEADER_SECTION).join('')))

const BIG = INDEX_BATCH_SIZE * 2 + 137 // three batches, the last one partial
const imap = await startFakeImap({ folders: { INBOX: {}, Archive: {}, 'Old Mail': {}, Sent: { specialUse: '\\Sent' } } })
for (let i = 1; i <= BIG; i++) {
  imap.append('INBOX', {
    subject: i === 7 ? 'Facture n°7 — été à Zürich' : `Message ${i}`,
    from: i === 7 ? { name: 'Édith Bench', address: 'edith@bench.invalid' } : undefined,
    to: i === 7 ? [{ name: 'Jean Dupont', address: 'jean@bench.invalid' }, { name: '', address: 'bare@bench.invalid' }] : undefined,
    cc: i === 7 ? [{ name: 'Copie Carbone', address: 'cc@bench.invalid' }] : undefined,
    attachments: i === 7 ? ['facture.pdf', 'Résumé été.docx'] : i % 50 === 0 ? ['report.pdf'] : [],
    flags: i % 3 === 0 ? ['\\Seen'] : i === 7 ? ['\\Flagged'] : [],
    inReplyTo: i === 7 ? '<parent-6@bench.invalid>' : null,
    date: new Date(Date.UTC(2026, 0, 1 + (i % 300), 9, 0, 0)),
    size: 1000 + i,
  })
}
for (let i = 1; i <= 10; i++) imap.append('Archive', { subject: `Archived ${i}` })
for (let i = 1; i <= 4; i++) imap.append('Old Mail', { subject: `Old ${i}` })
for (let i = 1; i <= 6; i++) imap.append('Sent', { subject: `Sent ${i}`, flags: ['\\Seen'] })
const TOTAL = BIG + 10 + 4 + 6

const userId = await makeUser('owner')
let account, broken
try {
  // ── A + B. first pass ───────────────────────────────────────────────────────────────
  account = await makeMailbox(userId, 'main', imap)
  await setSearchIndexEnabled(account.id, true)
  let mark = imap.log.length
  await processSearchIndex()
  let lines = since(imap, mark)

  console.log('A. first pass')
  check(`A1 every message has a row (${TOTAL})`, await count(account.id) === TOTAL, `rows=${await count(account.id)}`)
  const inboxFetches = fetches(lines).filter(l => / UID FETCH \d+:\d+ /.test(l))
  check(`A2 the big folder was fetched by batches of ${INDEX_BATCH_SIZE} (3 ranged FETCH for ${BIG} messages)`,
    inboxFetches.filter(l => { const [, a, b] = l.match(/FETCH (\d+):(\d+)/); return b - a + 1 <= INDEX_BATCH_SIZE }).length >= 3
      && !inboxFetches.some(l => { const [, a, b] = l.match(/FETCH (\d+):(\d+)/); return b - a + 1 > INDEX_BATCH_SIZE }),
    inboxFetches.join('\n'))
  const c1 = await cursor(account.id, 'INBOX')
  check('A3 the INBOX cursor is complete, at the last UID, with the message count', c1?.complete === true && Number(c1.last_uid) === BIG && c1.message_count === BIG && c1.reconciled_at !== null,
    JSON.stringify(c1))
  check('A4 every folder cursor is complete (4)', Number((await sql('SELECT COUNT(*) AS n FROM search_index_folders WHERE account_id = $1 AND complete', [account.id]))[0].n) === 4)
  const r7 = await row(account.id, 'INBOX', 7)
  check('A5 the sample row carries the decoded accented subject and sender', r7?.subject === 'Facture n°7 — été à Zürich' && r7.from_name === 'Édith Bench' && r7.from_address === 'edith@bench.invalid', JSON.stringify(r7))
  check('A6 recipients and copies as header text', r7?.to_text === 'Jean Dupont <jean@bench.invalid>, bare@bench.invalid' && r7.cc_text === 'Copie Carbone <cc@bench.invalid>', JSON.stringify({ to: r7?.to_text, cc: r7?.cc_text }))
  check('A7 attachment NAMES from the structure, has_attachments, size, Message-ID, In-Reply-To, date, flags',
    r7?.attachment_names === 'facture.pdf, Résumé été.docx' && r7.has_attachments === true && r7.size === 1007
      && r7.message_id === '<synthetic-7@bench.invalid>' && r7.in_reply_to === '<parent-6@bench.invalid>'
      && new Date(r7.date).toISOString() === '2026-01-08T09:00:00.000Z' && r7.is_read === false && r7.is_starred === true,
    JSON.stringify(r7))
  const r9 = await row(account.id, 'INBOX', 9)
  check('A8 a plain read message: read, not starred, no attachment', r9?.is_read === true && r9.is_starred === false && r9.has_attachments === false && r9.attachment_names === '', JSON.stringify(r9))
  const st = await getSearchIndexStatus(account.id)
  check('A9 the screen status counts it all', st.enabled && st.indexed === TOTAL && st.total === TOTAL && st.foldersComplete === 4 && st.foldersPending === 0 && st.syncedAt && st.error === null, JSON.stringify(st))

  console.log('B. never the body')
  check('B1 no FETCH asked for a body, a section other than the address headers, or RFC822 (other than .SIZE)', bodyAsked(lines).length === 0, bodyAsked(lines).slice(0, 3).join('\n'))
  const items = [...new Set(fetches(lines).map(l => l.replace(/^.*FETCH \S+ /, '')))]
  check('B2 the fetch item list is exactly the envelope set plus the raw address headers', items.length === 1 && items[0] === `(UID FLAGS BODYSTRUCTURE ENVELOPE INTERNALDATE RFC822.SIZE ${HEADER_SECTION})`, items.join(' | '))
  const leaked = await sql(`SELECT uid FROM search_index WHERE account_id = $1 AND to_jsonb(search_index)::text ILIKE $2`, [account.id, `%${BODY_MARKER}%`])
  check('B3 no column of search_index holds the synthetic body', leaked.length === 0, `${leaked.length} row(s)`)

  // ── C. resume ───────────────────────────────────────────────────────────────────────
  console.log('C. resume after an interruption')
  const MID = INDEX_BATCH_SIZE + 100
  await sql('UPDATE search_index_folders SET complete = false, last_uid = $3 WHERE account_id = $1 AND folder = $2', [account.id, 'INBOX', MID])
  await sql('DELETE FROM search_index WHERE account_id = $1 AND folder = $2 AND uid > $3', [account.id, 'INBOX', MID])
  mark = imap.log.length
  await processSearchIndex()
  lines = since(imap, mark)
  const resumed = fetches(lines).filter(l => / UID FETCH \d+:\d+ /.test(l))
  check(`C1 only UIDs above the cursor (${MID}) were fetched`, resumed.length > 0 && resumed.every(l => Number(l.match(/FETCH (\d+):/)[1]) > MID), resumed.join('\n'))
  check('C2 the rows are back and the cursor complete again', await count(account.id, 'INBOX') === BIG && (await cursor(account.id, 'INBOX')).complete === true)

  // ── D. incremental ─────────────────────────────────────────────────────────────────
  console.log('D. incremental round')
  const fresh = [1, 2, 3].map(n => imap.append('INBOX', { subject: `Fresh ${n}` }))
  mark = imap.log.length
  await processSearchIndex()
  lines = since(imap, mark)
  check('D1 the three new messages have rows', (await Promise.all(fresh.map(m => row(account.id, 'INBOX', m.uid)))).every((r, i) => r?.subject === `Fresh ${i + 1}`))
  check(`D2 one FETCH of UID ${BIG + 1}:* for INBOX, no SEARCH ALL (reconcile not due)`,
    fetches(lines).filter(l => l.includes(`UID FETCH ${BIG + 1}:*`)).length === 1 && !lines.some(l => / UID SEARCH ALL$/.test(l)),
    lines.filter(l => /FETCH|SEARCH/.test(l)).join('\n'))
  const c2 = await cursor(account.id, 'INBOX')
  check('D3 the cursor moved to the last new UID', Number(c2.last_uid) === fresh[2].uid && c2.message_count === BIG + 3, JSON.stringify(c2))

  // ── E. the n:* quirk ────────────────────────────────────────────────────────────────
  console.log('E. UID n:* above the highest UID')
  const ghost = imap.append('INBOX', { subject: 'ghost' })
  imap.folders.INBOX.messages.splice(imap.folders.INBOX.messages.indexOf(ghost), 1) // consumed then gone
  const lastBefore = await row(account.id, 'INBOX', fresh[2].uid)
  mark = imap.log.length
  await processSearchIndex()
  lines = since(imap, mark)
  const lastAfter = await row(account.id, 'INBOX', fresh[2].uid)
  check(`E1 the indexer did send UID ${ghost.uid}:* (uidNext had moved)`, fetches(lines).some(l => l.includes(`UID FETCH ${ghost.uid}:*`)), fetches(lines).join('\n'))
  check('E2 the last message the server returned anyway was NOT rewritten (indexed_at unchanged), no extra row',
    new Date(lastBefore.indexed_at).getTime() === new Date(lastAfter.indexed_at).getTime() && await count(account.id, 'INBOX') === BIG + 3 && Number((await cursor(account.id, 'INBOX')).last_uid) === fresh[2].uid,
    `${new Date(lastBefore.indexed_at).toISOString()} -> ${new Date(lastAfter.indexed_at).toISOString()}`)

  // ── F. reconcile ───────────────────────────────────────────────────────────────────
  console.log('F. reconcile (another client moved and flagged)')
  const gone = [11, 12, 13, 14, 15]
  for (const uid of gone) { const m = imap.folders.INBOX.messages.find(x => x.uid === uid); imap.folders.INBOX.messages.splice(imap.folders.INBOX.messages.indexOf(m), 1) }
  imap.folders.INBOX.messages.find(x => x.uid === 20).flags.add('\\Seen')
  imap.folders.INBOX.messages.find(x => x.uid === 9).flags.delete('\\Seen')
  imap.folders.INBOX.messages.find(x => x.uid === 21).flags.add('\\Flagged')
  await processSearchIndex()
  check('F1 not due yet: dead rows and stale flags are still there', await count(account.id, 'INBOX') === BIG + 3 && (await row(account.id, 'INBOX', 20)).is_read === false)
  await sql(`UPDATE search_index_folders SET reconciled_at = NOW() - INTERVAL '2 days' WHERE account_id = $1 AND folder = 'INBOX'`, [account.id])
  mark = imap.log.length
  await processSearchIndex()
  lines = since(imap, mark)
  check('F2 due: the five dead rows are pruned', await count(account.id, 'INBOX') === BIG + 3 - 5 && !(await row(account.id, 'INBOX', 13)))
  check('F3 due: flags refreshed (20 read, 9 unread, 21 starred)', (await row(account.id, 'INBOX', 20)).is_read === true && (await row(account.id, 'INBOX', 9)).is_read === false && (await row(account.id, 'INBOX', 21)).is_starred === true)
  check('F4 the reconcile is three UID SEARCHes (ALL, SEEN, FLAGGED), no envelope refetch', ['ALL', 'SEEN', 'FLAGGED'].every(k => lines.some(l => l.endsWith(`UID SEARCH ${k}`))) && !lines.some(l => /UID FETCH \d+:\d+ /.test(l)), lines.filter(l => /SEARCH|FETCH/.test(l)).join('\n'))
  check('F5 the folder is stamped reconciled now', Date.now() - new Date((await cursor(account.id, 'INBOX')).reconciled_at).getTime() < 60_000)
  check('F6 no body asked by the incremental and reconcile rounds either', bodyAsked(since(imap, 0)).length === 0)

  // ── G. UIDVALIDITY ─────────────────────────────────────────────────────────────────
  console.log('G. UIDVALIDITY changed')
  const archive = imap.folders.Archive
  archive.uidValidity += 1
  archive.messages = archive.messages.map(m => ({ ...m, subject: `Rebuilt ${m.uid}` }))
  mark = imap.log.length
  await processSearchIndex()
  lines = since(imap, mark)
  check('G1 the folder was rebuilt: new subjects, same count', await count(account.id, 'Archive') === 10 && (await row(account.id, 'Archive', 3))?.subject === 'Rebuilt 3')
  const cA = await cursor(account.id, 'Archive')
  check('G2 the cursor carries the new validity and refetched from UID 1', Number(cA.uid_validity) === archive.uidValidity && fetches(lines).some(l => l.includes('UID FETCH 1:10 ')), JSON.stringify(cA))

  // ── H. folder gone ─────────────────────────────────────────────────────────────────
  console.log('H. folder gone from LIST')
  imap.removeFolder('Old Mail')
  await processSearchIndex()
  check('H1 its rows and cursor are gone', await count(account.id, 'Old Mail') === 0 && !(await cursor(account.id, 'Old Mail')))
  check('H2 the other folders are untouched', await count(account.id) === BIG + 3 - 5 + 10 + 6)

  // ── I. mutations by SynapMail ─────────────────────────────────────────────────────
  console.log('I. mutations through lib/imap.ts update the index at once')
  const cfg = toConfig(account)
  await imapLib.deleteMessagesBulk(cfg, 'INBOX', ['30', '31'])
  check('I1 bulk delete: both rows gone before any round', !(await row(account.id, 'INBOX', 30)) && !(await row(account.id, 'INBOX', 31)))
  await imapLib.moveMessage(cfg, 'INBOX', '32', 'Archive')
  check('I2 unit move: the source row gone (destination arrives with the next round)', !(await row(account.id, 'INBOX', 32)) && await count(account.id, 'Archive') === 10)
  await imapLib.markReadBulk(cfg, 'INBOX', ['40', '41'], true)
  await imapLib.markRead(cfg, 'INBOX', '42', false)
  check('I3 read flags: bulk true, unit false', (await row(account.id, 'INBOX', 40)).is_read && (await row(account.id, 'INBOX', 41)).is_read && (await row(account.id, 'INBOX', 42)).is_read === false)
  await imapLib.setFlagBulk(cfg, 'INBOX', ['43'], 'red')
  await imapLib.markStarred(cfg, 'INBOX', '7', false)
  check('I4 star flags: set by colour, cleared by unit', (await row(account.id, 'INBOX', 43)).is_starred && (await row(account.id, 'INBOX', 7)).is_starred === false)
  await imapLib.markFolderRead(cfg, 'INBOX')
  check('I5 mark folder read: zero unread row left', Number((await sql('SELECT COUNT(*) AS n FROM search_index WHERE account_id = $1 AND folder = $2 AND NOT is_read', [account.id, 'INBOX']))[0].n) === 0)
  await imapLib.emptyFolder(cfg, 'Sent')
  check('I6 empty folder: rows and cursor gone', await count(account.id, 'Sent') === 0 && !(await cursor(account.id, 'Sent')))
  await imapLib.renameFolder(cfg, 'Archive', 'Archive2')
  check('I7 rename folder: the old name has no row and no cursor', await count(account.id, 'Archive') === 0 && !(await cursor(account.id, 'Archive')))
  await processSearchIndex()
  check('I8 the next round indexes the new name and the moved message', await count(account.id, 'Archive2') === 11 && (await cursor(account.id, 'Archive2'))?.complete === true)
  await imapLib.deleteFolder(cfg, 'Archive2')
  check('I9 delete folder: rows and cursor gone', await count(account.id, 'Archive2') === 0 && !(await cursor(account.id, 'Archive2')))
  await processSearchIndex()
  check('I10 after a round, the index equals what the server holds', await count(account.id) === imap.folders.INBOX.messages.length + imap.folders.Sent.messages.length)
  // The server accepted the write, then the index refuses it: the mutation is still a success for the caller.
  await sql(`CREATE OR REPLACE FUNCTION bench_sidx_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'bench: index unwritable'; END $$`)
  await sql('CREATE TRIGGER bench_sidx_refuse BEFORE UPDATE ON search_index FOR EACH ROW EXECUTE FUNCTION bench_sidx_refuse()')
  let thrown = null
  try { await imapLib.markReadBulk(cfg, 'INBOX', ['44'], false) } catch (err) { thrown = err } finally {
    await sql('DROP TRIGGER IF EXISTS bench_sidx_refuse ON search_index')
    await sql('DROP FUNCTION IF EXISTS bench_sidx_refuse()')
  }
  const server44 = imap.folders.INBOX.messages.find(m => m.uid === 44)
  check('I11 an index write refused after the server accepted the flag does not fail the mutation (logged, left to the reconcile)',
    thrown === null && !server44.flags.has('\\Seen') && (await row(account.id, 'INBOX', 44)).is_read === true,
    `thrown=${thrown?.message ?? null} serverSeen=${server44?.flags.has('\\Seen')} indexRead=${(await row(account.id, 'INBOX', 44))?.is_read}`)

  // ── J. unreachable mailbox ─────────────────────────────────────────────────────────
  console.log('J. an unreachable mailbox does not stop the others')
  broken = await makeMailbox(userId, 'broken', { ...imap, pass: 'not-the-password' })
  await sql(`UPDATE email_accounts SET created_at = NOW() - INTERVAL '1 day' WHERE id = $1`, [broken.id]) // visited FIRST
  await setSearchIndexEnabled(broken.id, true)
  const more = imap.append('INBOX', { subject: 'after the broken one' })
  await processSearchIndex()
  const stBroken = await getSearchIndexStatus(broken.id)
  check(`J1 the refused login is recorded for the screen in the server's words`, stBroken.error === 'Authentication failed' && stBroken.indexed === 0, JSON.stringify(stBroken))
  check('J2 the next mailbox of the same round was still indexed', (await row(account.id, 'INBOX', more.uid))?.subject === 'after the broken one')
  await sql('UPDATE email_accounts SET password_encrypted = $2 WHERE id = $1', [broken.id, encrypt(imap.pass)])
  await processSearchIndex()
  check('J3 once reachable, the error clears and the rows arrive', (await getSearchIndexStatus(broken.id)).error === null && await count(broken.id) > 0)

  // ── N. the server's envelope dropped an address ────────────────────────────────────
  console.log('N. an address header the server\'s ENVELOPE left empty')
  const FOLDED = 'folded.recipient@bench.invalid'
  const nTo = imap.append('INBOX', { subject: 'envelope lost the To', envelopeEmpty: ['to'],
    to: [{ name: '', address: FOLDED }], rawHeaders: { To: `${FOLDED}\r\n <${FOLDED}>` } })
  const nCc = imap.append('INBOX', { subject: 'envelope lost the Cc', envelopeEmpty: ['cc'],
    cc: [{ name: 'Copie Repliée', address: 'folded.copy@bench.invalid' }] })
  const nFrom = imap.append('INBOX', { subject: 'envelope lost the From', envelopeEmpty: ['from'],
    from: { name: 'Éric Replié', address: 'folded.sender@bench.invalid' } })
  const nText = imap.append('INBOX', { subject: 'To header without any address', envelopeEmpty: ['to'],
    to: [{ name: 'Liste Interne', address: '' }], rawHeaders: { To: '=?UTF-8?B?TGlzdGUgSW50ZXJuZQ==?=' } })
  const nEnv = imap.append('INBOX', { subject: 'envelope wins over the raw header',
    to: [{ name: 'Env Elope', address: 'env@bench.invalid' }], rawHeaders: { To: 'raw-only@bench.invalid' } })
  await processSearchIndex()
  const foundBy = async (term, uid) => (await searchIndexFolders(account.id, ['INBOX'], [term])).get('INBOX').messages.some(m => Number(m.uid) === uid)
  const rTo = await row(account.id, 'INBOX', nTo.uid)
  check('N1 To lost by the envelope: the row carries the raw header address and the message is found by it',
    rTo?.to_text === FOLDED && await foundBy('folded.recipient', nTo.uid), JSON.stringify({ to: rTo?.to_text }))
  const rCc = await row(account.id, 'INBOX', nCc.uid)
  check('N2 Cc lost by the envelope: decoded name and address from the raw header, found by the address',
    rCc?.cc_text === 'Copie Repliée <folded.copy@bench.invalid>' && await foundBy('folded.copy', nCc.uid), JSON.stringify({ cc: rCc?.cc_text }))
  const rFrom = await row(account.id, 'INBOX', nFrom.uid)
  check('N3 From lost by the envelope: name and address from the raw header, found by the address',
    rFrom?.from_name === 'Éric Replié' && rFrom.from_address === 'folded.sender@bench.invalid' && await foundBy('folded.sender', nFrom.uid),
    JSON.stringify({ name: rFrom?.from_name, address: rFrom?.from_address }))
  const rText = await row(account.id, 'INBOX', nText.uid)
  check('N4 a raw To with no address at all is kept as its decoded text and found by it',
    rText?.to_text === 'Liste Interne' && await foundBy('liste interne', nText.uid), JSON.stringify({ to: rText?.to_text }))
  const rEnv = await row(account.id, 'INBOX', nEnv.uid)
  check('N5 the envelope wins when it carries an address (raw header ignored, no raw text stored)',
    rEnv?.to_text === 'Env Elope <env@bench.invalid>' && rEnv.raw_addresses === '', JSON.stringify({ to: rEnv?.to_text, raw: rEnv?.raw_addresses }))
  // The three malformed From headers measured on the staging (web forms), anonymised: the
  // server's envelope is NIL, mailparser keeps the name and takes what follows the LAST `<`
  // as the address — the real address, with its domain, is gone from the parsed columns.
  const PHONE = 'AAAA AAAA <aaaa@gmail.invalid<0612345678<<>'
  const FOLDED_PHONE = "Aaaa aaaa <aaa.aaa@gmail.invalid<0612345678<9 aaa aa a'aaaaa Aaaaaa<12345>"
  const ENCODED_PHONE = 'Aaaa Aaaé <aaa99@gmail.invalid<0612345678<999 aaa>'
  const nPhone = imap.append('INBOX', { subject: 'web form, phone after the address', envelopeEmpty: ['from'], rawHeaders: { From: PHONE } })
  const nFoldedPhone = imap.append('INBOX', { subject: 'web form, folded', envelopeEmpty: ['from'],
    rawHeaders: { From: "Aaaa aaaa <aaa.aaa@gmail.invalid<0612345678<9 aaa\r\n aa a'aaaaa Aaaaaa<12345>" } })
  const nEncodedPhone = imap.append('INBOX', { subject: 'web form, encoded name', envelopeEmpty: ['from'],
    rawHeaders: { From: '=?UTF-8?Q?Aaaa_Aaa=C3=A9?= <aaa99@gmail.invalid<0612345678<999 aaa>' } })
  await processSearchIndex()
  const rPhone = await row(account.id, 'INBOX', nPhone.uid)
  check('N9 a malformed From the parser reads partly: name and leftover address for the display, the whole header text kept, found by the lost domain',
    rPhone?.from_name === 'AAAA AAAA' && rPhone.from_address === '0612345678<<' && rPhone.raw_addresses === PHONE
      && await foundBy('gmail', nPhone.uid) && await foundBy('aaaa@gmail.invalid', nPhone.uid),
    JSON.stringify({ name: rPhone?.from_name, address: rPhone?.from_address, raw: rPhone?.raw_addresses }))
  const rFoldedPhone = await row(account.id, 'INBOX', nFoldedPhone.uid)
  check('N10 the same, folded over two lines: the text is unfolded and the lost address is found',
    rFoldedPhone?.raw_addresses === FOLDED_PHONE && await foundBy('aaa.aaa@gmail', nFoldedPhone.uid), JSON.stringify({ raw: rFoldedPhone?.raw_addresses }))
  const rEncodedPhone = await row(account.id, 'INBOX', nEncodedPhone.uid)
  check('N11 the same, RFC 2047 name: the text is decoded, found by the decoded name and by the lost address',
    rEncodedPhone?.raw_addresses === ENCODED_PHONE && await foundBy('aaaé', nEncodedPhone.uid) && await foundBy('aaa99@gmail', nEncodedPhone.uid),
    JSON.stringify({ raw: rEncodedPhone?.raw_addresses }))
  // Rows written by the code before this one, folder stamped by the previous generation:
  // recipient and sender empty (generation 1's own criterion), the three web forms with
  // their raw text not kept — plus the address-less `To` of N4, which has no `@` either.
  await sql(`UPDATE search_index SET to_text = '', from_address = '' WHERE account_id = $1 AND folder = 'INBOX' AND uid = ANY($2::bigint[])`, [account.id, [nTo.uid, nFrom.uid]])
  await sql(`UPDATE search_index SET raw_addresses = '' WHERE account_id = $1 AND folder = 'INBOX' AND uid = ANY($2::bigint[])`, [account.id, [nPhone.uid, nFoldedPhone.uid, nEncodedPhone.uid]])
  await sql(`UPDATE search_index_folders SET address_catch_up_generation = $2 WHERE account_id = $1 AND folder = 'INBOX'`, [account.id, ADDRESS_CATCH_UP_GENERATION - 1])
  const stale = [nTo.uid, nFrom.uid, nText.uid, nPhone.uid, nFoldedPhone.uid, nEncodedPhone.uid].sort((a, b) => a - b)
  mark = imap.log.length
  await processSearchIndex()
  lines = since(imap, mark)
  const listFetches = fetches(lines).filter(l => / UID FETCH \d+(,\d+)+ /.test(l))
  check(`N6 the catch-up fetched exactly the ${stale.length} short rows, by list, no ranged refetch; the rows are filled again; the folder is stamped with the generation`,
    listFetches.length === 1 && listFetches[0].includes(`UID FETCH ${stale.join(',')} `) && !fetches(lines).some(l => / UID FETCH \d+:\d+ /.test(l))
      && (await row(account.id, 'INBOX', nTo.uid)).to_text === FOLDED && (await row(account.id, 'INBOX', nFrom.uid)).from_address === 'folded.sender@bench.invalid'
      && (await row(account.id, 'INBOX', nPhone.uid)).raw_addresses === PHONE && await foundBy('gmail', nFoldedPhone.uid)
      && Number((await cursor(account.id, 'INBOX')).address_catch_up_generation) === ADDRESS_CATCH_UP_GENERATION,
    fetches(lines).join('\n'))
  mark = imap.log.length
  await processSearchIndex()
  check('N7 the next round does not fetch them again', !fetches(since(imap, mark)).some(l => / UID FETCH \d+(,\d+)+ /.test(l)), fetches(since(imap, mark)).join('\n'))
  check('N8 still no body asked, across every round', bodyAsked(since(imap, 0)).length === 0, bodyAsked(since(imap, 0)).slice(0, 3).join('\n'))

  // ── M. NUL in a header ─────────────────────────────────────────────────────────────
  console.log('M. a header carrying U+0000')
  const NUL = '\u0000'
  const nulMsg = imap.append('INBOX', {
    subject: `Devis${NUL} n°77 ${NUL}urgent`,
    from: { name: `Ser${NUL}vice`, address: 'service@bench.invalid' },
    to: [{ name: `Jean${NUL} Dupont`, address: 'jean@bench.invalid' }],
    cc: [{ name: `Co${NUL}pie`, address: 'cc@bench.invalid' }],
    attachments: [`devis${NUL}.pdf`],
  })
  const afterNul = imap.append('INBOX', { subject: 'after the NUL one' })
  await processSearchIndex()
  const rNul = await row(account.id, 'INBOX', nulMsg.uid)
  check('M1 the message is indexed, every text field without the NUL character',
    rNul?.subject === 'Devis n°77 urgent' && rNul.from_name === 'Service' && rNul.to_text === 'Jean Dupont <jean@bench.invalid>'
      && rNul.cc_text === 'Copie <cc@bench.invalid>' && rNul.attachment_names === 'devis.pdf',
    JSON.stringify(rNul ?? null))
  const hits = await searchIndexFolders(account.id, ['INBOX'], ['n°77', 'urgent'])
  check('M2 it is found by the rest of its subject', hits.get('INBOX').messages.some(m => Number(m.uid) === nulMsg.uid), JSON.stringify([...hits.get('INBOX').messages.map(m => m.uid)]))
  check('M3 the batch went through: the message after it is indexed too', (await row(account.id, 'INBOX', afterNul.uid))?.subject === 'after the NUL one')
  const stNul = await getSearchIndexStatus(account.id)
  check('M4 the mailbox shows no error and its cursor moved past both', stNul.error === null && Number((await cursor(account.id, 'INBOX')).last_uid) === afterNul.uid, JSON.stringify({ error: stNul.error, cursor: await cursor(account.id, 'INBOX') }))

  // ── K. disable ─────────────────────────────────────────────────────────────────────
  console.log('K. disabling')
  await setSearchIndexEnabled(account.id, false)
  check('K1 zero rows, zero cursor at once', await count(account.id) === 0 && Number((await sql('SELECT COUNT(*) AS n FROM search_index_folders WHERE account_id = $1', [account.id]))[0].n) === 0)
  mark = imap.log.length
  await processSearchIndex()
  lines = since(imap, mark)
  check('K2 the next round opens ONE login (the still-enabled mailbox), none for the disabled one', lines.filter(l => / LOGIN /.test(l)).length === 1 && await count(account.id) === 0, lines.filter(l => / LOGIN /.test(l)).join('\n'))

  check('L. no unhandled rejection escaped', unhandled === 0, `${unhandled}`)
} finally {
  if (created.users.length) await sql('DELETE FROM users WHERE id = ANY($1::uuid[])', [created.users])
  await pool.end()
  await imap.close()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
}

if (NEGATIVE) {
  const expected = ['B1', 'E2', 'M1', 'N1', 'N2', 'N3', 'N4', 'N6', 'N9', 'N10', 'N11']
  const fell = expected.filter(id => failures.some(f => f.startsWith(id)))
  if (fell.length === expected.length) { console.log(`\nnegative control: ${failures.length} assertion(s) turned red, as expected (${fell.join(', ')})`); process.exit(0) }
  console.error(`\nSILENT NEGATIVE CONTROL: expected ${expected.join(', ')} to fall, got ${failures.join(', ') || 'nothing'}`)
  process.exit(1)
}
if (failures.length) { console.error(`\n${failures.length} failure(s)`); process.exit(1) }
console.log('\nsearch indexer: OK')
