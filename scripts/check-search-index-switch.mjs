#!/usr/bin/env node
/**
 * Bench of lot I1 (lane `search-index`): the per-mailbox switch of the local search index.
 *
 * Measured on a running instance, with real HTTP requests and real rows — not a reading
 * of the source. SYNTHETIC data only: throwaway users and mailboxes pointing at `.invalid`
 * hosts (never resolved, RFC 2606), header rows written by this bench itself. No IMAP
 * connection is ever opened. Everything is deleted in `finally`.
 *
 *   A. a fresh mailbox reads `enabled: false`, `available: true`, zero rows;
 *   B. `PUT { enabled: true }` turns it on and the row says so;
 *   C. with synthetic index rows and folder cursors, the status counts them
 *      (indexed / total / folders complete and pending / last sync);
 *   D. `PUT { enabled: false }` ERASES them: zero `search_index` row, zero
 *      `search_index_folders` row for the mailbox, the other mailbox untouched;
 *   E. every malformed body, and a path id that is not a UUID, is a 422 that names the
 *      field, carries a stable code and an absolute documentation link, and writes NOTHING
 *      (the index of an enabled mailbox survives a refused request);
 *   F. owner only: another user's session reads 404 on GET and PUT; an API key with every
 *      scope and the mailbox granted reads 401 (session only);
 *   G. deleting the mailbox cascades through index rows, folder cursors and the switch;
 *   H. without `pg_trgm` the status says `available: false` and `PUT { enabled: true }` is a
 *      409 that names it — the extension is dropped and put back (with its indexes) by the
 *      bench, superuser needed, SKIPPED (and said) otherwise.
 *
 *   node --experimental-strip-types scripts/check-search-index-switch.mjs
 *   node --experimental-strip-types scripts/check-search-index-switch.mjs --negative
 *
 * NEGATIVE CONTROL (`--negative`): the product as it would be if disabling only flipped the
 * flag (a bare UPDATE instead of the route) and if the body were accepted as it comes (a
 * valid body sent where a malformed one is expected). D and E MUST turn red. What it
 * proves: those assertions are sensitive to the erase and to the refusal. What it does NOT
 * prove: the behaviour of a build with `setSearchIndexEnabled` or the body check removed.
 */
import './alias-resolver.mjs'
import crypto from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import bcrypt from 'bcryptjs'
import pg from 'pg'
import { AGENT_HEADER } from '../lib/apiDocs.ts'

// After `alias-resolver`, never before: a STATIC import resolves before the hook is set.
const { ALL_SCOPES } = await import('../lib/apiScopes.ts')
const { TRIGRAM_EXTENSION, SEARCH_INDEX_TRIGRAM_SQL } = await import('../lib/searchIndexFields.ts')
const { API_DOC_PATH } = await import('../lib/apiDocs.ts')

for (const file of ['../.env', '../.env.local']) {
  const path = new URL(file, import.meta.url)
  if (!existsSync(path)) continue
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim()
  }
}

const { SYNAPMAIL_TEST_URL: BASE, DATABASE_URL: DB_URL } = process.env
const NEGATIVE = process.argv.includes('--negative')

/** The bench could not measure anything: it concludes NOTHING about the product. */
const harness = msg => { console.error(`HARNESS: ${msg}`); process.exit(2) }
for (const [k, v] of Object.entries({ SYNAPMAIL_TEST_URL: BASE, DATABASE_URL: DB_URL })) {
  if (!v) harness(`${k} is not set`)
}

const failures = []
const check = (label, ok, detail = '') => {
  if (ok) { console.log(`  ok   ${label}`); return }
  console.error(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`)
  failures.push(label)
}

const call = async (path, { method = 'GET', key, cookie, body, raw } = {}) => {
  const headers = {}
  if (key) headers.authorization = `Bearer ${key}`
  if (key) headers[AGENT_HEADER] = 'check-search-index-switch'
  if (cookie) headers.cookie = cookie
  if (body !== undefined || raw !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${BASE}${path}`, {
    method, headers, redirect: 'manual',
    body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* not JSON: the status is enough */ }
  return { status: res.status, text, json }
}

/** A human session by credentials — the only door of these routes. */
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

const pool = new pg.Pool({ connectionString: DB_URL })
const created = { users: [] }

const tag = crypto.randomBytes(4).toString('hex')

const makeUser = async name => {
  const email = `bench-sidx-${name}-${tag}@bench.invalid`
  const password = crypto.randomBytes(12).toString('hex')
  const { rows: [user] } = await pool.query(
    `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, 'user') RETURNING id`,
    [email, `bench search index ${name}`, await bcrypt.hash(password, 10)]
  )
  created.users.push(user.id)
  return { id: user.id, cookie: await login(email, password) }
}

/** A mailbox that can reach NOBODY: `.invalid` is never resolved. Cascades away with its user. */
const makeMailbox = async (userId, name) => {
  const { rows: [row] } = await pool.query(
    `INSERT INTO email_accounts (user_id, name, email, imap_host, imap_port, imap_secure,
       smtp_host, smtp_port, smtp_secure, username, password_encrypted)
     VALUES ($1,$2,$3,$4,993,true,$5,587,false,$3,'bench-not-a-real-secret') RETURNING id`,
    [userId, `sidx-${name}-${tag}`, `sidx-${name}-${tag}@bench.invalid`, 'imap.bench.invalid', 'smtp.bench.invalid']
  )
  return row.id
}

/** Synthetic header rows and folder cursors, straight into the tables (the indexer is lot I2). */
const seed = async (accountId, { rows = 7, folders = [['INBOX', true, 100], ['Archive', false, 300]] } = {}) => {
  for (let i = 1; i <= rows; i++) {
    await pool.query(
      `INSERT INTO search_index (account_id, folder, uid, uid_validity, message_id, date, from_name, from_address, to_text, subject)
       VALUES ($1, 'INBOX', $2::bigint, 1, $3, NOW() - make_interval(mins => $2::int), 'Bench Sender', 'sender@bench.invalid', 'you@bench.invalid', $4)
       ON CONFLICT DO NOTHING`,
      [accountId, i, `<bench-${tag}-${i}@bench.invalid>`, `synthetic subject ${i}`]
    )
  }
  for (const [folder, complete, count] of folders) {
    await pool.query(
      `INSERT INTO search_index_folders (account_id, folder, uid_validity, last_uid, message_count, complete, synced_at)
       VALUES ($1, $2, 1, $3, $4, $5, NOW())
       ON CONFLICT (account_id, folder) DO UPDATE SET complete = EXCLUDED.complete, message_count = EXCLUDED.message_count, synced_at = NOW()`,
      [accountId, folder, rows, count, complete]
    )
  }
}

const counts = async accountId => {
  const q = async (table) => Number((await pool.query(`SELECT COUNT(*) AS n FROM ${table} WHERE account_id = $1`, [accountId])).rows[0].n)
  return { index: await q('search_index'), folders: await q('search_index_folders'), switches: await q('search_index_mailboxes') }
}

const statusPath = id => `/api/accounts/${id}/search-index`

try {
  const health = await call('/login')
  if (health.status !== 200) harness(`the dev server does not answer on ${BASE}/login (${health.status})`)

  const owner = await makeUser('owner')
  const stranger = await makeUser('stranger')
  const accountId = await makeMailbox(owner.id, 'main')
  const otherId = await makeMailbox(owner.id, 'other')

  // ---- A. fresh --------------------------------------------------------------------
  const fresh = await call(statusPath(accountId), { cookie: owner.cookie })
  check('A1 a fresh mailbox reads enabled=false, available=true, indexed=0, no sync',
    fresh.status === 200 && fresh.json?.data?.enabled === false && fresh.json.data.available === true
      && fresh.json.data.indexed === 0 && fresh.json.data.total === 0 && fresh.json.data.syncedAt === null
      && fresh.json.data.foldersComplete === 0 && fresh.json.data.foldersPending === 0,
    `received ${fresh.status} ${fresh.text.slice(0, 200)}`)

  // ---- B. enable -------------------------------------------------------------------
  const on = await call(statusPath(accountId), { method: 'PUT', cookie: owner.cookie, body: { enabled: true } })
  const onRow = await pool.query('SELECT enabled FROM search_index_mailboxes WHERE account_id = $1', [accountId])
  check('B1 PUT { enabled: true } answers the status enabled=true and writes the switch row',
    on.status === 200 && on.json?.data?.enabled === true && onRow.rows[0]?.enabled === true,
    `received ${on.status} ${on.text.slice(0, 200)} — row ${JSON.stringify(onRow.rows)}`)
  const onAgain = await call(statusPath(accountId), { method: 'PUT', cookie: owner.cookie, body: { enabled: true } })
  check('B2 enabling twice is idempotent (200, one switch row)',
    onAgain.status === 200 && (await counts(accountId)).switches === 1, `received ${onAgain.status}`)

  // ---- C. the status counts what is there ------------------------------------------
  await seed(accountId)
  await seed(otherId)
  const seeded = await call(statusPath(accountId), { cookie: owner.cookie })
  const d = seeded.json?.data ?? {}
  check('C1 indexed=7 rows, total=400 messages reported, 1 folder complete, 1 pending, syncedAt set',
    seeded.status === 200 && d.indexed === 7 && d.total === 400 && d.foldersComplete === 1 && d.foldersPending === 1
      && typeof d.syncedAt === 'string' && !Number.isNaN(Date.parse(d.syncedAt)),
    `received ${seeded.status} ${seeded.text.slice(0, 300)}`)

  // ---- D. disable erases -----------------------------------------------------------
  let off
  if (NEGATIVE) {
    // What a naive product would do: flip the flag, keep the rows.
    await pool.query('UPDATE search_index_mailboxes SET enabled = false WHERE account_id = $1', [accountId])
    off = await call(statusPath(accountId), { cookie: owner.cookie })
  } else {
    off = await call(statusPath(accountId), { method: 'PUT', cookie: owner.cookie, body: { enabled: false } })
  }
  const after = await counts(accountId)
  const otherAfter = await counts(otherId)
  check('D1 PUT { enabled: false } answers enabled=false, indexed=0, total=0',
    off.status === 200 && off.json?.data?.enabled === false && off.json.data.indexed === 0 && off.json.data.total === 0,
    `received ${off.status} ${off.text.slice(0, 200)}`)
  check('D2 disabling leaves ZERO search_index row and ZERO folder cursor for the mailbox',
    after.index === 0 && after.folders === 0, `rows left: ${JSON.stringify(after)}`)
  check('D3 the other mailbox of the same owner keeps its 7 rows and 2 cursors',
    otherAfter.index === 7 && otherAfter.folders === 2, `other: ${JSON.stringify(otherAfter)}`)

  // ---- E. refusals write nothing ---------------------------------------------------
  await call(statusPath(accountId), { method: 'PUT', cookie: owner.cookie, body: { enabled: true } })
  await seed(accountId)
  const before = await counts(accountId)
  const expectedDocs = `${BASE}${API_DOC_PATH}#put-apiaccountsidsearch-index--session-only`
  const malformed = [
    ['E1 missing enabled', { body: {} }, 'enabled'],
    ['E2 enabled as a string', { body: { enabled: 'yes' } }, 'enabled'],
    ['E3 an unknown key beside a valid one', { body: { enabled: true, extra: 1 } }, 'extra'],
    ['E4 an array', { body: [true] }, 'body'],
    ['E5 unparsable JSON', { raw: '{"enabled": tru' }, 'body'],
  ]
  for (const [label, input, field] of malformed) {
    const sent = NEGATIVE ? { body: { enabled: true } } : input
    const res = await call(statusPath(accountId), { method: 'PUT', cookie: owner.cookie, ...sent })
    const e = res.json ?? {}
    check(`${label} is a 422 naming field "${field}", code invalid_body, an English message and the doc link`,
      res.status === 422 && e.code === 'invalid_body' && e.field === field && typeof e.error === 'string'
        && e.error.length > 0 && e.docs === expectedDocs,
      `received ${res.status} ${res.text.slice(0, 300)}`)
  }
  // A path id that is not a UUID would make Postgres throw on `id = $1`: refused before the query, never a 500.
  // '-'.repeat(36) is 36 characters long: a length-only test would let it through to Postgres.
  for (const badId of ['not-a-uuid', '-'.repeat(36)]) for (const method of ['GET', 'PUT']) {
    const res = await call(statusPath(NEGATIVE ? accountId : badId), { method, cookie: owner.cookie, body: method === 'PUT' ? { enabled: true } : undefined })
    const e = res.json ?? {}
    check(`E7 ${method} on a non-UUID id (${badId.length === 36 ? '36 dashes' : badId}) is a 422 naming field "id", code invalid_id, an English message and the doc link`,
      res.status === 422 && e.code === 'invalid_id' && e.field === 'id' && typeof e.error === 'string' && e.error.length > 0 && e.docs === expectedDocs,
      `received ${res.status} ${res.text.slice(0, 300)}`)
  }
  const untouched = await counts(accountId)
  const stillOn = await pool.query('SELECT enabled FROM search_index_mailboxes WHERE account_id = $1', [accountId])
  check('E6 refused bodies wrote nothing: same rows, switch still on',
    untouched.index === before.index && untouched.folders === before.folders && stillOn.rows[0]?.enabled === true,
    `before ${JSON.stringify(before)} after ${JSON.stringify(untouched)}`)

  // ---- F. owner and session only ---------------------------------------------------
  const strangerGet = await call(statusPath(accountId), { cookie: stranger.cookie })
  const strangerPut = await call(statusPath(accountId), { method: 'PUT', cookie: stranger.cookie, body: { enabled: false } })
  check('F1 another user reads 404 on GET and on PUT, and the index survives',
    strangerGet.status === 404 && strangerPut.status === 404 && (await counts(accountId)).index === before.index,
    `GET ${strangerGet.status} PUT ${strangerPut.status}`)
  const rawKey = `syn_${crypto.randomBytes(24).toString('hex')}`
  const { rows: [keyRow] } = await pool.query(
    `INSERT INTO api_keys (user_id, name, key_prefix, key_hash, scopes, scopes_migrated_at, accounts_migrated_at)
     VALUES ($1, 'bench search index', $2, $3, $4::text[], NOW(), NOW()) RETURNING id`,
    [owner.id, rawKey.slice(0, 12), crypto.createHash('sha256').update(rawKey).digest('hex'), ALL_SCOPES]
  )
  await pool.query('INSERT INTO api_key_accounts (api_key_id, account_id) VALUES ($1, $2)', [keyRow.id, accountId])
  const keyGet = await call(statusPath(accountId), { key: rawKey })
  const keyPut = await call(statusPath(accountId), { method: 'PUT', key: rawKey, body: { enabled: false } })
  check('F2 an API key with every scope and the mailbox granted reads 401 on GET and PUT (session only)',
    keyGet.status === 401 && keyPut.status === 401 && (await counts(accountId)).index === before.index,
    `GET ${keyGet.status} PUT ${keyPut.status}`)

  // ---- G. cascade ------------------------------------------------------------------
  await pool.query('DELETE FROM email_accounts WHERE id = $1', [otherId])
  const gone = await counts(otherId)
  check('G1 deleting a mailbox cascades through its index rows, cursors and switch',
    gone.index === 0 && gone.folders === 0 && gone.switches === 0, JSON.stringify(gone))

  // ---- H. without the extension ----------------------------------------------------
  const { rows: [{ rolsuper }] } = await pool.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user')
  if (!rolsuper) {
    console.log(`  skip H the database user is not superuser: cannot drop ${TRIGRAM_EXTENSION} to measure the unavailable state`)
  } else {
    await call(statusPath(accountId), { method: 'PUT', cookie: owner.cookie, body: { enabled: false } })
    try {
      await pool.query(`DROP EXTENSION ${TRIGRAM_EXTENSION} CASCADE`)
      const without = await call(statusPath(accountId), { cookie: owner.cookie })
      const refused = await call(statusPath(accountId), { method: 'PUT', cookie: owner.cookie, body: { enabled: true } })
      const offStill = await call(statusPath(accountId), { method: 'PUT', cookie: owner.cookie, body: { enabled: false } })
      check(`H1 without ${TRIGRAM_EXTENSION} the status reads available=false`,
        without.status === 200 && without.json?.data?.available === false, `received ${without.status} ${without.text.slice(0, 200)}`)
      check(`H2 enabling is then a 409 search_index_unavailable that names ${TRIGRAM_EXTENSION}, and nothing is switched on`,
        refused.status === 409 && refused.json?.code === 'search_index_unavailable'
          && refused.json.error.includes(TRIGRAM_EXTENSION)
          && (await pool.query('SELECT enabled FROM search_index_mailboxes WHERE account_id = $1', [accountId])).rows[0]?.enabled === false,
        `received ${refused.status} ${refused.text.slice(0, 200)}`)
      check('H3 disabling stays possible without the extension (200)', offStill.status === 200, `received ${offStill.status}`)
    } finally {
      // Put the schema back as `initDb()` leaves it: extension, then the trigram indexes.
      await pool.query(`CREATE EXTENSION IF NOT EXISTS ${TRIGRAM_EXTENSION}`)
      const { initDb } = await import('../lib/db.ts')
      await initDb()
      const { rows: idx } = await pool.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'search_index' AND indexname LIKE '%trgm%'`)
      const expected = Object.keys(SEARCH_INDEX_TRIGRAM_SQL).length
      check(`H4 the bench restored the extension and the ${expected} trigram indexes`, idx.length === expected, `indexes: ${idx.map(r => r.indexname).join(', ')}`)
    }
  }
} finally {
  for (const id of created.users) await pool.query('DELETE FROM users WHERE id = $1', [id])
  await pool.end()
}

if (NEGATIVE) {
  if (failures.length) { console.log(`\nnegative control: ${failures.length} assertion(s) turned red, as expected`); process.exit(0) }
  console.error('\nSILENT NEGATIVE CONTROL: the erase and the refusal removed, and the bench stays green: it measures nothing')
  process.exit(1)
}
if (failures.length) { console.error(`\n${failures.length} failure(s)`); process.exit(1) }
console.log('\nsearch index switch: OK')
