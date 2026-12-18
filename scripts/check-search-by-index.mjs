#!/usr/bin/env node
/**
 * Bench of lot I3 (lane `search-index`): the search route answers from the local index
 * for the complete folders of an indexed mailbox, and must give the SAME answer as the
 * IMAP path. Measured against a FAKE IMAP server on the loopback (`scripts/lib/fake-imap.mjs`),
 * the lane's database and the live dev server (`SYNAPMAIL_TEST_URL`) — real HTTP requests
 * on a real session, the product code unchanged. SYNTHETIC data only: throwaway users and
 * mailboxes, synthetic messages, all deleted in `finally`.
 *
 *   A. EQUIVALENCE — the same queries (several terms, accents, case, substrings, a two-
 *      character term, a quoted phrase, each of the four contract fields, no match) on the
 *      three scopes and both renderings (one JSON, `stream=1`), BEFORE the index exists
 *      (pure IMAP) and AFTER one indexing round: same ordered UIDs, same `total`, same
 *      message fields. The indexed answer says so (`index.folders`, `fields` + attachments).
 *   B. CONNECTIONS — an indexed `scope=all` opens ONE search connection (the tails of the
 *      inbox and the sent folder, `UID n:*`), none for the other folders; `scope=folder`
 *      on a complete folder is one bounded SEARCH on it.
 *   C. ATTACHMENT NAMES — a term found only in an attachment name is found by the index
 *      and not by IMAP; nothing else changes (A).
 *   D. FRESHNESS — a message added after the round to the inbox / the sent folder / the
 *      folder asked for is found at once; one added to another folder waits for the next
 *      round (documented), then is found.
 *   E. THE `n:*` QUIRK — with the cursor at the last UID, the tail search still names the
 *      last message: it is not rendered twice, `total` matches IMAP.
 *   F. MUTATIONS BY THE API — delete (unit, bulk), move (bulk), read (unit, bulk), star
 *      (unit): the next search has no dead UID and the right flags, with no round between.
 *   H. MIXED — a folder flipped back to its first pass is searched on the server, unbounded,
 *      beside the complete ones served by the index; the answer still equals IMAP.
 *   G. SPEED — 200 000 synthetic rows: a two-term search under 300 ms by the index; a
 *      two-character term measured (no trigram, printed); the same query with the planner
 *      forbidden to use any index as the reference.
 *
 *   node --experimental-strip-types scripts/check-search-by-index.mjs
 *   node --experimental-strip-types scripts/check-search-by-index.mjs --negative
 *
 * NEGATIVE CONTROL (`--negative`): after the indexing round, the index is CORRUPTED by
 * hand — one matching inbox row deleted, one row's read flag flipped — the way a stale
 * index would be. A MUST turn red on the affected queries. What it proves: the comparison
 * is real, UID by UID and flag by flag. What it does NOT prove: anything about the other
 * arms against other builds.
 */
import './alias-resolver.mjs'
import crypto from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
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
const { SYNAPMAIL_TEST_URL: BASE, DATABASE_URL: DB_URL } = process.env
for (const [k, v] of Object.entries({ SYNAPMAIL_TEST_URL: BASE, DATABASE_URL: DB_URL, ENCRYPTION_KEY: process.env.ENCRYPTION_KEY })) {
  if (!v) harness(`${k} is not set`)
}

const failures = []
const check = (label, ok, detail = '') => {
  if (ok) { console.log(`  ok   ${label}`); return }
  console.error(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`)
  failures.push(label)
}

// After `alias-resolver`, never before: a STATIC import resolves before the hook is set.
const { encrypt } = await import('../lib/encrypt.ts')
const { setSearchIndexEnabled, searchIndexFolders } = await import('../lib/searchIndex.ts')
const { SEARCH_INDEX_FIELD_SQL, SEARCH_INDEX_ATTACHMENTS_SQL, SEARCH_INDEX_FIELDS } = await import('../lib/searchIndexFields.ts')
const { SEARCH_FIELDS, SEARCH_RESULT_LIMIT, parseQuery } = await import('../lib/search.ts')
const { processSearchIndex } = await import('../lib/searchIndexer.ts')
const imapLib = await import('../lib/imap.ts')

const pool = new pg.Pool({ connectionString: DB_URL })
const sql = async (text, values = []) => (await pool.query(text, values)).rows
const created = { users: [] }
const tag = crypto.randomBytes(4).toString('hex')

// ── HTTP on the live dev server ───────────────────────────────────────────────────────
const call = async (path, { method = 'GET', cookie, body } = {}) => {
  const headers = { cookie }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${BASE}${path}`, { method, headers, redirect: 'manual', body: body !== undefined ? JSON.stringify(body) : undefined })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* NDJSON or not JSON */ }
  return { status: res.status, text, json, type: res.headers.get('content-type') ?? '' }
}
const login = async (email, password) => {
  const csrfRes = await fetch(`${BASE}/api/auth/csrf`)
  const csrfCookie = (csrfRes.headers.getSetCookie?.() ?? []).map(c => c.split(';')[0]).join('; ')
  const { csrfToken } = await csrfRes.json()
  const loginRes = await fetch(`${BASE}/api/auth/callback/credentials`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: csrfCookie },
    body: new URLSearchParams({ csrfToken, email, password, json: 'true' }),
  })
  const cookie = [csrfCookie, ...(loginRes.headers.getSetCookie?.() ?? []).map(c => c.split(';')[0])].join('; ')
  if (!/session-token/.test(cookie)) harness(`credentials login refused for ${email} (${loginRes.status})`)
  return cookie
}
const makeUser = async name => {
  const email = `bench-sidx3-${name}-${tag}@bench.invalid`
  const password = crypto.randomBytes(12).toString('hex')
  const [user] = await sql(
    `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, 'user') RETURNING id`,
    [email, `bench search by index ${name}`, await bcrypt.hash(password, 10)]
  )
  created.users.push(user.id)
  return { id: user.id, email, password }
}
/** A mailbox that reaches the FAKE server only (or nobody: `.invalid`). Cascades away with its user. */
const makeMailbox = async (userId, name, { host = '127.0.0.1', port = 993, user = 'nobody', pass = 'bench-not-a-real-secret' }) => {
  const [row] = await sql(
    `INSERT INTO email_accounts (user_id, name, email, imap_host, imap_port, imap_secure,
       smtp_host, smtp_port, smtp_secure, username, password_encrypted)
     VALUES ($1,$2,$3,$4,$5,false,'smtp.bench.invalid',587,false,$6,$7) RETURNING id, imap_host, imap_port, imap_secure, username, password_encrypted`,
    [userId, `sidx3-${name}-${tag}`, `sidx3-${name}-${tag}@bench.invalid`, host, port, user, encrypt(pass)]
  )
  return row
}
const toConfig = row => ({
  id: row.id, imapHost: row.imap_host, imapPort: row.imap_port, imapSecure: row.imap_secure,
  username: row.username, passwordEncrypted: row.password_encrypted,
})

// ── the search, as the product renders it ─────────────────────────────────────────────
/** One search over HTTP; a stream is accumulated into the same `{ messages, total, ... }` shape. */
const search = async (cookie, accountId, q, { scope, folder, stream } = {}) => {
  const params = new URLSearchParams({ q, account: accountId })
  if (scope) params.set('scope', scope)
  if (folder) params.set('folder', folder)
  if (stream) params.set('stream', '1')
  const res = await call(`/api/messages/search?${params}`, { cookie })
  if (res.status !== 200) harness(`search ${params} -> ${res.status} ${res.text.slice(0, 200)}`)
  if (!stream) return res.json
  if (!res.type.startsWith('application/x-ndjson')) harness(`stream=1 answered ${res.type}`)
  const lines = res.text.split('\n').filter(Boolean).map(l => JSON.parse(l))
  const chunks = lines.filter(l => Array.isArray(l.messages))
  const seen = new Set()
  const messages = []
  for (const m of chunks.flatMap(c => c.messages)) {
    const key = `${m.accountId}/${m.folder}/${m.uid}`
    if (seen.has(key)) continue
    seen.add(key)
    messages.push(m)
  }
  messages.sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
  return {
    messages,
    total: chunks.reduce((s, c) => s + c.total, 0),
    fields: [...new Set(chunks.flatMap(c => c.fields))],
    index: { folders: Math.max(0, ...chunks.map(c => c.index?.folders ?? 0)) },
    chunks,
  }
}
/** What an answer says, in a comparable shape: ordered keys, total, and the fields of each hit. */
const shape = answer => ({
  keys: answer.messages.map(m => `${m.folder}/${m.uid}`),
  total: answer.total,
  hits: answer.messages.map(m => ({
    key: `${m.folder}/${m.uid}`, subject: m.subject, messageId: m.messageId, date: m.date,
    from: `${m.from.name} <${m.from.address}>`, to: m.to.map(a => `${a.name} <${a.address}>`).join(', '),
    isRead: m.isRead, isStarred: m.isStarred, hasAttachments: m.hasAttachments, flag: m.flag,
  })),
})
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const diff = (a, b) => {
  const onlyA = a.keys.filter(k => !b.keys.includes(k)); const onlyB = b.keys.filter(k => !a.keys.includes(k))
  const fieldDiffs = a.hits.filter((h, i) => b.hits[i] && !same(h, b.hits[i])).map(h => `${h.key}: ${JSON.stringify(h)} vs ${JSON.stringify(b.hits.find(x => x.key === h.key))}`)
  return `imap-only ${a.keys.length}/${a.total} vs indexed ${b.keys.length}/${b.total}; only imap: [${onlyA}] only index: [${onlyB}]; order/fields: ${fieldDiffs.slice(0, 2).join(' | ') || (same(a.keys, b.keys) ? 'same' : `imap ${a.keys.join(',')} vs index ${b.keys.join(',')}`)}`
}
/** The pure IMAP path of the library (no plan): the reference once the index exists. */
const imapReference = async (cfg, folders, q) => {
  const { messages, total } = await imapLib.searchMessagesIn(cfg, folders, parseQuery(q))
  messages.sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
  return { messages: messages.slice(0, SEARCH_RESULT_LIMIT), total }
}
/** Connections of the fake server that carried a header SEARCH (the search workers, never the indexer). */
const searchConnections = (imap, from) => imap.connections.slice(from).filter(c => c.lines.some(l => / UID SEARCH .*\bOR\b/.test(l)))
const searchesOn = lines => lines.filter(l => / UID SEARCH /.test(l))

// ── synthetic mailbox ─────────────────────────────────────────────────────────────────
const imap = await startFakeImap({ folders: { INBOX: {}, Sent: { specialUse: '\\Sent' }, Archive: {}, Projects: {} } })
const people = [
  { name: 'Édith Bench', address: 'edith@bench.invalid' },
  { name: 'Zoë Müller', address: 'zoe.mueller@bench.invalid' },
  { name: 'jean dupont', address: 'jean@bench.invalid' },
  { name: 'ACME Billing', address: 'billing@acme.invalid' },
  { name: '', address: 'bare@bench.invalid' },
]
const subjects = [
  'Facture n°7 — été à Zürich', 'Invoice 2026-01 ACME', 'Re: devis projet Alpha', 'Compte rendu réunion',
  'FACTURE acompte', 'Weekly digest', 'Été indien à Paris', 'Alpha release notes', 'Pièce jointe seule',
]
let n = 0
const seedFolder = (folder, count, offset) => {
  for (let i = 0; i < count; i++) {
    n += 1
    const p = people[(i + offset) % people.length]
    imap.append(folder, {
      subject: subjects[(i + offset) % subjects.length],
      from: p,
      to: [people[(i + offset + 1) % people.length], people[(i + offset + 2) % people.length]],
      cc: i % 4 === 0 ? [people[(i + offset + 3) % people.length]] : [],
      attachments: i % 7 === 0 ? ['report.pdf'] : [],
      flags: i % 3 === 0 ? ['\\Seen'] : i % 5 === 0 ? ['\\Flagged'] : [],
      date: new Date(Date.UTC(2026, 0, 1, 0, n, 0)), // distinct dates: the order is total
      size: 1000 + n,
    })
  }
}
seedFolder('INBOX', 60, 0)
seedFolder('Sent', 20, 1)
seedFolder('Archive', 30, 2)
seedFolder('Projects', 15, 3)
// Found by its attachment name only: no other field carries `releve-2026`.
const onlyByAttachment = imap.append('INBOX', { subject: 'Pièce jointe seule', from: people[4], to: [people[0]], attachments: ['releve-2026.pdf'], date: new Date(Date.UTC(2026, 0, 2, 0, 0, 0)) })

const QUERIES = [
  ['facture', 'subject, case-insensitive'],
  ['ÉTÉ', 'accents and case'],
  ['zür', 'accented substring of a name'],
  ['dupont alpha', 'two terms, from + subject'],
  ['ac', 'two-character term'],
  ['"été à"', 'quoted phrase'],
  ['billing@acme', 'to / cc address'],
  ['bare@bench', 'nameless address'],
  ['nothing-here-at-all', 'no match'],
]
const SCOPES = [
  { label: 'folder INBOX', opts: {} },
  { label: 'folder Archive', opts: { folder: 'Archive' } },
  { label: 'all', opts: { scope: 'all' } },
  { label: 'all+stream', opts: { scope: 'all', stream: true } },
  { label: 'accounts', opts: { scope: 'accounts' } },
  { label: 'accounts+stream', opts: { scope: 'accounts', stream: true } },
]

const owner = await makeUser('owner')
const cookie = await login(owner.email, owner.password)
let account, cfg
try {
  account = await makeMailbox(owner.id, 'main', imap)
  cfg = toConfig(account)

  // ── A. equivalence ──────────────────────────────────────────────────────────────────
  console.log('A. equivalence: pure IMAP before the index, the index after one round')
  const before = new Map()
  for (const [q] of QUERIES) for (const s of SCOPES) before.set(`${q}|${s.label}`, await search(cookie, account.id, q, s.opts))
  const anyBefore = before.get('facture|all')
  check('A0 before the index, the answer says no folder came from it and the four contract fields', anyBefore.index?.folders === 0 && same(anyBefore.fields, SEARCH_FIELDS), JSON.stringify({ index: anyBefore.index, fields: anyBefore.fields }))

  await setSearchIndexEnabled(account.id, true)
  await processSearchIndex()
  const complete = await sql('SELECT folder FROM search_index_folders WHERE account_id = $1 AND complete', [account.id])
  check('A1 one round indexed the four folders completely', complete.length === 4, complete.map(r => r.folder).join(','))
  if (NEGATIVE) {
    // A stale index: one matching inbox row gone, one read flag wrong.
    await sql(`DELETE FROM search_index WHERE account_id = $1 AND folder = 'INBOX' AND uid = (SELECT MIN(uid) FROM search_index WHERE account_id = $1 AND folder = 'INBOX' AND subject ILIKE '%facture%')`, [account.id])
    await sql(`UPDATE search_index SET is_read = NOT is_read WHERE account_id = $1 AND folder = 'Archive' AND uid = (SELECT MIN(uid) FROM search_index WHERE account_id = $1 AND folder = 'Archive' AND subject ILIKE '%alpha%')`, [account.id])
  }

  let compared = 0
  for (const [q, why] of QUERIES) {
    const results = []
    for (const s of SCOPES) {
      const a = before.get(`${q}|${s.label}`)
      const b = await search(cookie, account.id, q, s.opts)
      compared += 1
      const ok = same(shape(a), shape(b))
      if (!ok) results.push(`${s.label}: ${diff(shape(a), shape(b))}`)
      else results.push(`${s.label}: ${b.messages.length}/${b.total}`)
      if (q === 'facture' && s.label === 'all') {
        check('A3 the indexed answer names the index and adds the attachment field', b.index?.folders === 4 && same(b.fields, SEARCH_INDEX_FIELDS), JSON.stringify({ index: b.index, fields: b.fields }))
      }
      if (q === 'facture' && s.label === 'all+stream') {
        check('A4 each streamed chunk carries its own fields and the index coverage', b.chunks.length === 4 && b.chunks.every(c => c.index?.folders === 4 && same(c.fields, SEARCH_INDEX_FIELDS)), JSON.stringify(b.chunks.map(c => [c.folder, c.index, c.fields])))
      }
    }
    const red = results.filter(r => / vs /.test(r))
    check(`A2 "${q}" (${why}) — same UIDs, order, total and fields on ${SCOPES.length} scopes`, red.length === 0, red.join('\n       ') || results.join(' ; '))
    if (red.length === 0) console.log(`       ${results.join(' ; ')}`)
  }
  const nonEmpty = QUERIES.filter(([q]) => (before.get(`${q}|all`)?.total ?? 0) > 0).length
  check(`A5 ${compared} comparisons, ${nonEmpty}/${QUERIES.length} queries with matches before the index (the bench is not comparing empty answers)`, compared === QUERIES.length * SCOPES.length && nonEmpty >= 7)

  // ── B. connections ──────────────────────────────────────────────────────────────────
  console.log('B. what the server is still asked')
  let mark = imap.log.length
  let from = imap.connections.length
  await search(cookie, account.id, 'facture', { scope: 'all' })
  let conns = searchConnections(imap, from)
  let lines = imap.log.slice(mark)
  const tails = searchesOn(lines)
  check('B1 scope=all on a fully indexed mailbox opens ONE search connection', conns.length === 1, `${conns.length} connection(s)`)
  check('B2 it searches the tails of the inbox and the sent folder only (`UID n:*`), never the other folders',
    tails.length === 2 && tails.every(l => / UID \d+:\*/.test(l)) && lines.some(l => /SELECT "?INBOX"?/.test(l)) && lines.some(l => /SELECT "?Sent"?/.test(l)) && !lines.some(l => /SELECT "?(Archive|Projects)"?/.test(l)),
    lines.filter(l => /SELECT|SEARCH/.test(l)).join('\n       '))
  mark = imap.log.length; from = imap.connections.length
  await search(cookie, account.id, 'alpha', { folder: 'Archive' })
  lines = imap.log.slice(mark)
  check('B3 scope=folder on a complete folder is one connection, one bounded SEARCH on that folder',
    searchConnections(imap, from).length === 1 && searchesOn(lines).length === 1 && / UID \d+:\*/.test(searchesOn(lines)[0]) && lines.some(l => /SELECT "?Archive"?/.test(l)),
    lines.filter(l => /SELECT|SEARCH/.test(l)).join('\n       '))
  mark = imap.log.length; from = imap.connections.length
  await search(cookie, account.id, 'dupont alpha', { scope: 'all' })
  // The tails are empty here, so the first term already stops the folder (no second SEARCH).
  check('B4 two terms on empty tails: one SEARCH per fresh folder (the first term stops it), still one connection', searchConnections(imap, from).length === 1 && searchesOn(imap.log.slice(mark)).length === 2, searchesOn(imap.log.slice(mark)).join('\n       '))

  // ── C. attachment names ─────────────────────────────────────────────────────────────
  console.log('C. attachment names: a superset of the IMAP answer')
  const byIndex = await search(cookie, account.id, 'releve-2026', { scope: 'all' })
  const byImap = await imapReference(cfg, ['INBOX', 'Sent', 'Archive', 'Projects'], 'releve-2026')
  check(`C1 "releve-2026" is found by the index (uid ${onlyByAttachment.uid}) and not by IMAP`,
    byIndex.messages.length === 1 && String(byIndex.messages[0].uid) === String(onlyByAttachment.uid) && byIndex.total === 1 && byImap.total === 0,
    `index ${byIndex.messages.map(m => m.uid)}/${byIndex.total}, imap ${byImap.total}`)
  check('C2 the hit carries no attachment name in the response (nothing new for the prompt guard to flag)', !Object.keys(byIndex.messages[0] ?? {}).some(k => /attachment/i.test(k) && k !== 'hasAttachments'), Object.keys(byIndex.messages[0] ?? {}).join(','))

  // ── D. freshness ────────────────────────────────────────────────────────────────────
  console.log('D. freshness: what arrived since the last round')
  const freshInbox = imap.append('INBOX', { subject: 'Fresh facture inbox', from: people[0], to: [people[1]], date: new Date(Date.UTC(2026, 0, 3, 0, 0, 0)) })
  const freshSent = imap.append('Sent', { subject: 'Fresh facture sent', from: people[1], to: [people[0]], date: new Date(Date.UTC(2026, 0, 3, 0, 1, 0)) })
  const freshArchive = imap.append('Archive', { subject: 'Fresh facture archive', from: people[2], to: [people[0]], date: new Date(Date.UTC(2026, 0, 3, 0, 2, 0)) })
  let all = await search(cookie, account.id, 'fresh facture', { scope: 'all' })
  let keys = all.messages.map(m => `${m.folder}/${m.uid}`)
  check('D1 scope=all: the new inbox and sent messages are found at once, the archive one waits for the next round',
    keys.includes(`INBOX/${freshInbox.uid}`) && keys.includes(`Sent/${freshSent.uid}`) && !keys.includes(`Archive/${freshArchive.uid}`) && all.total === 2, `${keys} total=${all.total}`)
  const asked = await search(cookie, account.id, 'fresh facture', { folder: 'Archive' })
  check('D2 scope=folder on the archive: its tail is checked, the new message is found', asked.messages.length === 1 && String(asked.messages[0].uid) === String(freshArchive.uid) && asked.total === 1, JSON.stringify(asked.messages.map(m => m.uid)))
  const streamed = await search(cookie, account.id, 'fresh facture', { scope: 'accounts', stream: true })
  check('D3 the accounts stream finds the same two', same(streamed.messages.map(m => `${m.folder}/${m.uid}`).sort(), [`INBOX/${freshInbox.uid}`, `Sent/${freshSent.uid}`].sort()) && streamed.total === 2, JSON.stringify(streamed.messages.map(m => `${m.folder}/${m.uid}`)))
  await processSearchIndex()
  all = await search(cookie, account.id, 'fresh facture', { scope: 'all' })
  keys = all.messages.map(m => `${m.folder}/${m.uid}`)
  check('D4 after the round, scope=all finds the three', same(keys.sort(), [`Archive/${freshArchive.uid}`, `INBOX/${freshInbox.uid}`, `Sent/${freshSent.uid}`].sort()) && all.total === 3, `${keys} total=${all.total}`)

  // ── E. the n:* quirk ────────────────────────────────────────────────────────────────
  console.log('E. UID n:* above the highest UID names the last message anyway')
  const [{ last_uid: lastUid }] = await sql(`SELECT last_uid FROM search_index_folders WHERE account_id = $1 AND folder = 'INBOX'`, [account.id])
  check(`E1 the inbox cursor is at the last UID (${lastUid}), which matches the query`, Number(lastUid) === freshInbox.uid)
  mark = imap.log.length
  const tail = await search(cookie, account.id, 'fresh facture', { folder: 'INBOX' })
  const ref = await imapReference(cfg, ['INBOX'], 'fresh facture')
  const sent = searchesOn(imap.log.slice(mark)).filter(l => l.includes(`UID ${Number(lastUid) + 1}:*`))
  check(`E2 the tail SEARCH was sent as UID ${Number(lastUid) + 1}:* (the server answers the last message to it)`, sent.length >= 1, searchesOn(imap.log.slice(mark)).join('\n       '))
  const uids = tail.messages.map(m => m.uid)
  check('E3 the last message is rendered ONCE, total as IMAP', uids.length === new Set(uids).size && uids.includes(String(freshInbox.uid)) && tail.total === ref.total && tail.messages.length === ref.messages.length, `index ${uids}/${tail.total} vs imap ${ref.messages.map(m => m.uid)}/${ref.total}`)

  // ── F. mutations through the API ────────────────────────────────────────────────────
  console.log('F. mutations by the API are seen by the next search, no round between')
  const allFolders = ['INBOX', 'Sent', 'Archive', 'Projects']
  const factureInbox = (await search(cookie, account.id, 'facture', { folder: 'INBOX' })).messages.map(m => m.uid)
  const [del1, del2, del3, mv1, mv2, rd1, rd2, rd3, st1] = factureInbox
  const expect = async (label, q, opts, refFolders) => {
    const got = await search(cookie, account.id, q, opts)
    const want = await imapReference(cfg, refFolders, q)
    check(label, same(shape(got), shape({ ...want, messages: want.messages.map(m => ({ ...m, accountId: account.id })) })), diff(shape({ ...want }), shape(got)))
  }
  let res = await call(`/api/messages/${del1}?account=${account.id}&folder=INBOX`, { method: 'DELETE', cookie })
  if (res.status !== 200) harness(`DELETE unit -> ${res.status} ${res.text}`)
  res = await call('/api/messages/bulk', { method: 'DELETE', cookie, body: { uids: [del2, del3], accountId: account.id, folder: 'INBOX' } })
  if (res.status !== 200) harness(`DELETE bulk -> ${res.status} ${res.text}`)
  await expect(`F1 unit + bulk delete (${del1}, ${del2}, ${del3}): no dead UID in the next search`, 'facture', { folder: 'INBOX' }, ['INBOX'])
  res = await call('/api/messages/bulk', { method: 'PATCH', cookie, body: { uids: [mv1, mv2], action: 'move', accountId: account.id, folder: 'INBOX', destination: 'Projects' } })
  if (res.status !== 200) harness(`PATCH move -> ${res.status} ${res.text}`)
  const afterMove = await search(cookie, account.id, 'facture', { scope: 'all' })
  const movedKeys = afterMove.messages.map(m => `${m.folder}/${m.uid}`)
  check(`F2 bulk move (${mv1}, ${mv2}) to Projects: gone from the inbox at once; the destination arrives with the next round (documented)`,
    !movedKeys.includes(`INBOX/${mv1}`) && !movedKeys.includes(`INBOX/${mv2}`), movedKeys.join(','))
  res = await call(`/api/messages/${rd1}?account=${account.id}&folder=INBOX`, { method: 'PATCH', cookie, body: { isRead: true } })
  if (res.status !== 200) harness(`PATCH read -> ${res.status} ${res.text}`)
  res = await call('/api/messages/bulk', { method: 'PATCH', cookie, body: { uids: [rd2, rd3], action: 'unread', accountId: account.id, folder: 'INBOX' } })
  if (res.status !== 200) harness(`PATCH bulk unread -> ${res.status} ${res.text}`)
  res = await call(`/api/messages/${st1}?account=${account.id}&folder=INBOX`, { method: 'PATCH', cookie, body: { isStarred: true } })
  if (res.status !== 200) harness(`PATCH star -> ${res.status} ${res.text}`)
  await expect(`F3 unit read (${rd1}), bulk unread (${rd2}, ${rd3}), unit star (${st1}): the next search carries the flags IMAP has`, 'facture', { folder: 'INBOX' }, ['INBOX'])
  await processSearchIndex()
  await expect('F4 after the round, scope=all equals IMAP on every folder (the moved messages included)', 'facture', { scope: 'all' }, allFolders)

  // ── H. a folder still in its first pass, beside complete ones ───────────────────────
  console.log('H. an incomplete folder keeps the IMAP path, the complete ones stay on the index')
  await sql(`UPDATE search_index_folders SET complete = false WHERE account_id = $1 AND folder = 'Projects'`, [account.id])
  mark = imap.log.length; from = imap.connections.length
  const mixed = await search(cookie, account.id, 'facture', { scope: 'all' })
  lines = imap.log.slice(mark)
  const onProjects = searchesOn(lines).filter(l => !/ UID \d+:\*/.test(l))
  check('H1 the incomplete folder is searched on the server, unbounded (no `UID n:*`), and the index reports three folders',
    lines.some(l => /SELECT "?Projects"?/.test(l)) && onProjects.length >= 1 && mixed.index?.folders === 3 && searchConnections(imap, from).length === 1,
    `index=${JSON.stringify(mixed.index)} connections=${searchConnections(imap, from).length} ${lines.filter(l => /SELECT|SEARCH/.test(l)).join('\n       ')}`)
  const mixedRef = await imapReference(cfg, allFolders, 'facture')
  check('H2 the mixed answer equals IMAP on every folder', same(shape(mixed), shape({ ...mixedRef, messages: mixedRef.messages.map(m => ({ ...m, accountId: account.id })) })), diff(shape(mixedRef), shape(mixed)))
  await sql(`UPDATE search_index_folders SET complete = true WHERE account_id = $1 AND folder = 'Projects'`, [account.id])

  // ── I. the server refuses the tail of a fresh folder ────────────────────────────────
  console.log('I. a fresh folder whose tail the server refuses keeps its index answer')
  const inboxRef = await imapReference(cfg, ['INBOX'], 'facture')
  // Re-keyed, not removed: LIST still names INBOX (it reads `path`), SELECT INBOX answers NO.
  const inboxState = imap.folders.INBOX
  delete imap.folders.INBOX
  imap.folders['\u0000unselectable'] = inboxState
  try {
    mark = imap.log.length
    const degraded = await search(cookie, account.id, 'facture', { scope: 'all', stream: true })
    const inboxChunk = degraded.chunks.find(c => c.folder === 'INBOX')
    const refKeys = inboxRef.messages.map(m => `INBOX/${m.uid}`)
    check(`I1 SELECT INBOX refused by the server: the INBOX chunk still carries the index's ${inboxRef.total} hits (tail lost, folder kept)`,
      imap.log.slice(mark).some(l => /SELECT "?INBOX"?/.test(l)) && inboxRef.total > 0 && !!inboxChunk
        && same(inboxChunk.messages.map(m => `${m.folder}/${m.uid}`), refKeys) && inboxChunk.total === inboxRef.total,
      `chunk ${inboxChunk ? `${inboxChunk.messages.length}/${inboxChunk.total}` : 'missing'} vs reference ${refKeys.length}/${inboxRef.total}`)
    // Never silent: the answer NAMES the folder whose tail was not checked, with the index's date.
    const [{ synced_at: inboxSyncedAt }] = await sql(`SELECT synced_at FROM search_index_folders WHERE account_id = $1 AND folder = 'INBOX'`, [account.id])
    const inboxUnverified = [{ folder: 'INBOX', syncedAt: new Date(inboxSyncedAt).toISOString() }]
    check('I2 the INBOX chunk names INBOX in `index.unverified` with its last synchronisation; the other chunks name nothing',
      !!inboxChunk && same(inboxChunk.index.unverified, inboxUnverified)
        && degraded.chunks.filter(c => c.folder !== 'INBOX').every(c => same(c.index.unverified, [])),
      JSON.stringify(degraded.chunks.map(c => [c.folder, c.index?.unverified])))
    const single = await search(cookie, account.id, 'facture', { scope: 'all' })
    check('I3 the single-shot answer carries the same entry', same(single.index.unverified, inboxUnverified), JSON.stringify(single.index))
    const sweep = await search(cookie, account.id, 'facture', { scope: 'accounts' })
    check('I4 scope=accounts names it with the mailbox it belongs to', same(sweep.index.unverified, [{ accountId: account.id, ...inboxUnverified[0] }]), JSON.stringify(sweep.index))
    // scope=folder on the refused folder: the index answer, and the entry — not a 500.
    const params = new URLSearchParams({ q: 'facture', account: account.id, scope: 'folder', folder: 'INBOX' })
    const one = await call(`/api/messages/search?${params}`, { cookie })
    check(`I5 scope=folder on the refused INBOX answers 200 with the index's ${inboxRef.total} hits and names INBOX`,
      one.status === 200 && same(one.json.messages.map(m => `${m.folder}/${m.uid}`), refKeys) && one.json.total === inboxRef.total
        && same(one.json.index.unverified, inboxUnverified),
      `${one.status} ${JSON.stringify(one.json?.index)} ${one.json?.messages?.length}/${one.json?.total}`)
  } finally {
    delete imap.folders['\u0000unselectable']
    imap.folders.INBOX = inboxState
  }
  // A folder WITHOUT an index that the server refuses is not "covered" either: same entry, no date.
  console.log('J. a folder without an index that the server refuses is named, with no date')
  await sql(`UPDATE search_index_folders SET complete = false WHERE account_id = $1 AND folder = 'Projects'`, [account.id])
  const projectsState = imap.folders.Projects
  delete imap.folders.Projects
  imap.folders['\u0000unselectable'] = projectsState
  try {
    const degraded = await search(cookie, account.id, 'facture', { scope: 'all', stream: true })
    const projectsChunk = degraded.chunks.find(c => c.folder === 'Projects')
    check('J1 the Projects chunk is empty and names Projects with `syncedAt: null`',
      !!projectsChunk && projectsChunk.messages.length === 0 && projectsChunk.total === 0
        && same(projectsChunk.index.unverified, [{ folder: 'Projects', syncedAt: null }]),
      JSON.stringify(projectsChunk && [projectsChunk.total, projectsChunk.index]))
    const single = await search(cookie, account.id, 'facture', { scope: 'all' })
    check('J2 the single-shot answer names it too, and the index still serves the three complete folders',
      same(single.index.unverified, [{ folder: 'Projects', syncedAt: null }]) && single.index.folders === 3, JSON.stringify(single.index))
    const params = new URLSearchParams({ q: 'facture', account: account.id, scope: 'folder', folder: 'Projects' })
    const one = await call(`/api/messages/search?${params}`, { cookie })
    check('J3 scope=folder on a refused folder with nothing from the index is refused (422 `imap_folder_not_found` naming the folder), nothing invented',
      one.status === 422 && one.json?.code === 'imap_folder_not_found' && one.json?.field === 'folder'
        && one.json?.error.includes('`Projects`'),
      `${one.status} ${one.text.slice(0, 120)}`)
  } finally {
    delete imap.folders['\u0000unselectable']
    imap.folders.Projects = projectsState
    await sql(`UPDATE search_index_folders SET complete = true WHERE account_id = $1 AND folder = 'Projects'`, [account.id])
  }

  // ── G. speed on 200 000 rows ────────────────────────────────────────────────────────
  console.log('G. speed: 200 000 synthetic rows')
  const BIG = 200_000
  const speedUser = await makeUser('speed')
  const big = await makeMailbox(speedUser.id, 'big', { host: 'imap.bench.invalid' })
  await setSearchIndexEnabled(big.id, true)
  const t0 = Date.now()
  // Subjects: one of ten words + a hash, so a word is common (10 %) and a hash fragment rare;
  // ~10 000 distinct senders and recipients, as a real mailbox has.
  const words = ['invoice', 'facture', 'zürich', 'alpha', 'digest', 'réunion', 'devis', 'rapport', 'budget', 'planning']
  await sql(
    `INSERT INTO search_index (account_id, folder, uid, uid_validity, message_id, date, from_name, from_address, to_text, cc_text, subject, is_read, is_starred, size, has_attachments, attachment_names)
     SELECT $1, 'INBOX', g, 1, '<speed-' || g || '@bench.invalid>', TIMESTAMPTZ '2026-01-01' - (g || ' minutes')::interval,
            'Sender ' || (g % 9973), 'sender' || (g % 9973) || '@bench.invalid',
            'Recipient ' || (g % 10007) || ' <to' || (g % 10007) || '@bench.invalid>', '',
            ($2::text[])[1 + g % 10] || ' ' || md5(g::text) || ' n°' || g,
            g % 3 = 0, g % 50 = 0, 1000 + g % 5000, g % 20 = 0, CASE WHEN g % 20 = 0 THEN 'piece-' || g || '.pdf' ELSE '' END
       FROM generate_series(1, $3) AS g`,
    [big.id, words, BIG]
  )
  await sql(`INSERT INTO search_index_folders (account_id, folder, uid_validity, last_uid, message_count, complete, synced_at, reconciled_at) VALUES ($1, 'INBOX', 1, $2::bigint, $2::int, true, NOW(), NOW())`, [big.id, BIG])
  await sql('ANALYZE search_index')
  const seeded = Date.now() - t0
  check(`G1 ${BIG} rows seeded (${seeded} ms)`, Number((await sql('SELECT COUNT(*) AS n FROM search_index WHERE account_id = $1', [big.id]))[0].n) === BIG)

  const timed = async (fn) => { const t = Date.now(); const out = await fn(); return { ms: Date.now() - t, out } }
  /**
   * The same WHERE as the product (same exported expressions), on a connection where the
   * planner is steered: `noIndex` forbids every index (the reference without the index),
   * `forced` forbids the sequential scan (what the trigram indexes give when chosen).
   */
  const SEARCHED = [...Object.values(SEARCH_INDEX_FIELD_SQL), SEARCH_INDEX_ATTACHMENTS_SQL]
  const steered = async (terms, settings) => {
    const client = await pool.connect()
    try {
      await client.query(settings)
      const where = terms.map((_, i) => `(${SEARCHED.map(e => `${e} ILIKE $${i + 2}`).join(' OR ')})`).join(' AND ')
      const text = `SELECT COUNT(*) OVER () AS total, uid FROM search_index WHERE account_id = $1 AND ${where} ORDER BY date DESC NULLS LAST, uid DESC LIMIT ${SEARCH_RESULT_LIMIT}`
      const values = [big.id, ...terms.map(t => `%${t}%`)]
      const t = Date.now()
      const { rows } = await client.query(text, values)
      const ms = Date.now() - t // the data query alone, not the EXPLAIN that follows
      const { rows: [plan] } = await client.query(`EXPLAIN (FORMAT JSON) ${text}`, values)
      return { ms, total: Number(rows[0]?.total ?? 0), uids: rows.map(r => Number(r.uid)), plan: JSON.stringify(plan['QUERY PLAN']) }
    } finally {
      // SET is session-wide and the pool hands the same connection back (LIFO): without this,
      // `forced` inherited `enable_bitmapscan = off` from `noIndex` and the planner picked
      // between all-penalised paths on their base costs — G4 flipped with the table's statistics.
      await client.query('RESET ALL')
      client.release()
    }
  }
  const noIndex = terms => steered(terms, 'SET enable_bitmapscan = off; SET enable_indexscan = off; SET enable_indexonlyscan = off')
  const forced = terms => steered(terms, 'SET enable_seqscan = off')
  const chosen = terms => steered(terms, 'SELECT 1')
  const twoTerms = parseQuery('zürich sender12')
  await searchIndexFolders(big.id, ['INBOX'], twoTerms) // warm the cache once: the measured call is the second, as in production
  const fast = await timed(() => searchIndexFolders(big.id, ['INBOX'], twoTerms))
  const slow = { out: await noIndex(twoTerms) }; slow.ms = slow.out.ms
  const inherited = (await sql(`SELECT current_setting('enable_bitmapscan') AS v`))[0].v
  check(`G0 the planner settings of the "no index" connection do not leak into the next pool checkout (enable_bitmapscan = ${inherited})`, inherited === 'on')
  const trgmForced = { out: await forced(twoTerms) }; trgmForced.ms = trgmForced.out.ms
  const planner = await chosen(twoTerms)
  const nodeOf = plan => (plan.match(/"Node Type":"([^"]+)"/g) ?? []).map(m => m.split('"')[3]).filter(t => /Scan/.test(t)).join(' > ')
  const fastOut = fast.out.get('INBOX')
  console.log(`       two terms "zürich sender12": product ${fast.ms} ms (${fastOut.messages.length}/${fastOut.total}); planner's choice: ${nodeOf(planner.plan)}; no index ${slow.ms} ms; trigram indexes forced ${trgmForced.ms} ms`)
  check(`G2 a two-term search over ${BIG} rows answers in ${fast.ms} ms by the product (< 300 ms), same ${fastOut.total} matches and UIDs as the ${slow.ms} ms reference without any index`,
    fast.ms < 300 && fastOut.total === slow.out.total && fastOut.total > 0 && same(fastOut.messages.map(m => Number(m.uid)), slow.out.uids))
  const short = parseQuery('zü')
  const shortFast = await timed(() => searchIndexFolders(big.id, ['INBOX'], short))
  const shortSlow = { out: await noIndex(short) }; shortSlow.ms = shortSlow.out.ms
  console.log(`       two-character term "zü": product ${shortFast.ms} ms (${shortFast.out.get('INBOX').total} matches), no index ${shortSlow.ms} ms — no trigram serves a 2-character term, this is the ceiling written in docs/SEARCH.md`)
  check(`G3 the two-character term is measured (${shortFast.ms} ms) and gives the reference's ${shortSlow.out.total} matches`, shortFast.out.get('INBOX').total === shortSlow.out.total)
  const trgm = (trgmForced.out.plan.match(/search_index_\w+_trgm_idx/g) ?? []).filter((v, i, a) => a.indexOf(v) === i)
  check(`G4 with the sequential scan forbidden, the WHERE is served by the ${trgm.length} trigram indexes (its expressions match the index definitions), same ${trgmForced.out.total} matches`,
    trgm.length === SEARCHED.length && trgmForced.out.total === fastOut.total && same(trgmForced.out.uids, slow.out.uids), `${trgm.join(",")} ${trgmForced.out.plan.slice(0, 200)}`)
} finally {
  if (created.users.length) await sql('DELETE FROM users WHERE id = ANY($1::uuid[])', [created.users])
  await pool.end()
  await imap.close()
}

if (NEGATIVE) {
  const fell = failures.filter(f => f.startsWith('A2'))
  if (fell.length >= 2) { console.log(`\nnegative control: ${failures.length} assertion(s) turned red, as expected (${fell.map(f => f.slice(0, f.indexOf(')') + 1)).join(', ')})`); process.exit(0) }
  console.error(`\nSILENT NEGATIVE CONTROL: expected A2 comparisons to fall on a corrupted index, got ${failures.join(', ') || 'nothing'}`)
  process.exit(1)
}
if (failures.length) { console.error(`\n${failures.length} failure(s)`); process.exit(1) }
console.log('\nsearch by index: OK')
