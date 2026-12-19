#!/usr/bin/env node
/**
 * Bench of lane `key-scope` (K1): an API key limited to ONE mailbox must never receive
 * data from another one, whatever the route and however the request names (or does not
 * name) its mailbox. Measured over real HTTP on the live dev server, with SYNTHETIC rows
 * only: a bench user, two mailboxes each pointing at its own fake IMAP server on the
 * loopback (`scripts/lib/fake-imap.mjs`), and keys created for the run. Everything is
 * removed in the `finally` (one `DELETE FROM users`, the rest cascades).
 *
 * Mailbox A is the one the key may reach; mailbox B is the user's DEFAULT mailbox and is
 * never granted to that key. Each fake server holds a folder and a message that exist
 * nowhere else (folder `BenchA` vs `BenchB`; every message carries its `accountId`), so the
 * answer itself tells WHICH mailbox a route served — no need for a real IMAP account.
 *
 * Three families of leaks, one arm per route (GOAL.md, leads 1–3):
 *   1. SWEEP — routes acting on several mailboxes without naming one: `scope=accounts`
 *      (single-shot and stream), `GET /api/subscriptions/unsubscribed`, `GET /api/rules`,
 *      `GET /api/signatures`, `GET /api/webhooks`;
 *   2. DEFAULT — routes that fall back to the user's default mailbox when none is named:
 *      `GET /api/messages`, `/api/messages/thread`, `/api/messages/search`, `/api/folders`;
 *   3. NAME — the gate (`lib/apiKeyAccounts.ts`) reads `account` OR `accountId`, URL before
 *      body; a route reading only one of them serves a mailbox the gate never checked:
 *      `?accountId=A` on the DEFAULT routes, and `?account=A` + body `accountId: B` on
 *      body routes (`PATCH /api/messages/bulk`, `POST /api/folders`). Since K2 the gate
 *      reads every designation ONCE and refuses a disagreement, so one arm per reader
 *      shape is enough: URL + body, body `account` + body `accountId`.
 *
 * The SWEEP arms assert both sides: the object seeded on A is there, the one on B is not.
 * The 422 arms pin the house envelope `{ error, code, field, docs }` — `code` is what an
 * agent branches on, `docs` must reach the section of `docs/API.md` that states the rule.
 *
 * The KEEP arms are the non-regression contract: a human session and a key granted every
 * mailbox keep their results, and a NAMED non-granted mailbox keeps its 403.
 *
 *   node --experimental-strip-types --no-warnings scripts/check-api-key-account-scope.mjs
 *
 * Exit 0 = no leak, 1 = at least one arm failed, 2 = the bench could not measure.
 */
import './alias-resolver.mjs'
import crypto from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import bcrypt from 'bcryptjs'
import pg from 'pg'
import { startFakeImap } from './lib/fake-imap.mjs'
import { AGENT_HEADER } from '../lib/apiDocs.ts'

for (const file of ['../.env', '../.env.local']) {
  const path = new URL(file, import.meta.url)
  if (!existsSync(path)) continue
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim()
  }
}
const harness = msg => { console.error(`HARNESS: ${msg}`); process.exit(2) }
const { SYNAPMAIL_TEST_URL: BASE, DATABASE_URL: DB_URL } = process.env
for (const [k, v] of Object.entries({ SYNAPMAIL_TEST_URL: BASE, DATABASE_URL: DB_URL, ENCRYPTION_KEY: process.env.ENCRYPTION_KEY })) {
  if (!v) harness(`${k} is not set`)
}

// After `alias-resolver`, never before: a static import resolves before the hook is set.
const { encrypt } = await import('../lib/encrypt.ts')
const { ALL_SCOPES } = await import('../lib/apiScopes.ts')

const failures = []
const check = (label, ok, detail = '') => {
  if (ok) { console.log(`  ok   ${label}`); return }
  console.error(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`)
  failures.push(label)
}

const pool = new pg.Pool({ connectionString: DB_URL })
const sql = async (text, values = []) => (await pool.query(text, values)).rows
const tag = crypto.randomBytes(4).toString('hex')
// The SAME subject on both sides: the thread route matches a subject exactly, and each
// message carries its `accountId` — that is what tells which mailbox answered.
const SUBJECT = 'scopebench shared'
const FOLDER = { A: 'BenchA', B: 'BenchB' }

const call = async (path, { method = 'GET', key, cookie, body } = {}) => {
  const headers = {}
  if (key) headers.authorization = `Bearer ${key}`
  if (key) headers[AGENT_HEADER] = 'check-api-key-account-scope'
  if (cookie) headers.cookie = cookie
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${BASE}${path}`, { method, headers, redirect: 'manual', body: body !== undefined ? JSON.stringify(body) : undefined })
  const text = await res.text()
  if (process.env.BENCH_DEBUG) console.log(`  -- ${method} ${path} -> ${res.status} ${text.slice(-300)}`)
  let json = null
  try { json = JSON.parse(text) } catch { /* NDJSON or not JSON */ }
  return { status: res.status, text, json }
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

/** Mailbox ids carried by the messages of a JSON or NDJSON answer, deduplicated. */
const mailboxesOf = res => {
  const ids = new Set()
  const collect = payload => { for (const m of payload?.messages ?? []) ids.add(m.accountId ?? '?') }
  if (res.json) collect(res.json)
  else for (const line of res.text.split('\n')) { try { collect(JSON.parse(line)) } catch { /* trailer or blank */ } }
  return ids
}
const folderNames = res => new Set((res.json?.data ?? []).map(f => f.path ?? f.name))
const only = (set, id) => set.size === 1 && set.has(id)
const show = set => JSON.stringify([...set])
const refused = res => res.status === 403 || res.status === 422
/** The house 422: a stable code, the offending field, a link that reaches the rule. */
const refusal = (res, code, field) =>
  res.status === 422 && res.json?.code === code && res.json?.field === field
  && typeof res.json?.error === 'string' && /\/api\/docs#mailbox-access$/.test(res.json?.docs ?? '')
const onlyA = (seen, A, B) => seen.has(A) && !seen.has(B)

const imapA = await startFakeImap({ folders: { INBOX: {}, [FOLDER.A]: {} } })
const imapB = await startFakeImap({ folders: { INBOX: {}, [FOLDER.B]: {} } })
imapA.append('INBOX', { subject: SUBJECT, body: 'alpha body' })
imapB.append('INBOX', { subject: SUBJECT, body: 'beta body' })

let userId = null
try {
  const email = `bench-keyscope-${tag}@bench.invalid`
  const password = crypto.randomBytes(12).toString('hex')
  ;[{ id: userId }] = await sql(
    `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, 'user') RETURNING id`,
    [email, `bench key scope ${tag}`, await bcrypt.hash(password, 10)]
  )
  const mailbox = async (name, imap, isDefault) => (await sql(
    `INSERT INTO email_accounts (user_id, name, email, imap_host, imap_port, imap_secure,
       smtp_host, smtp_port, smtp_secure, username, password_encrypted, is_default)
     VALUES ($1,$2,$3,'127.0.0.1',$4,false,'smtp.bench.invalid',587,false,$5,$6,$7) RETURNING id`,
    [userId, `keyscope-${name}-${tag}`, `keyscope-${name}-${tag}@bench.invalid`, imap.port, imap.user, encrypt(imap.pass), isDefault]
  ))[0].id
  // A first so that, default aside, the fallback's `created_at ASC` would also pick A:
  // only `is_default` makes B the fallback — that is the lead being measured.
  const A = await mailbox('a', imapA, false)
  const B = await mailbox('b', imapB, true)

  // The same objects on both sides: the one on A must show, the one on B must not.
  for (const [side, id] of [['A', A], ['B', B]]) {
    await sql(`INSERT INTO email_rules (user_id, account_id, name) VALUES ($1, $2, $3)`, [userId, id, `rule on ${side} ${tag}`])
    await sql(`INSERT INTO signatures (user_id, account_id, name) VALUES ($1, $2, $3)`, [userId, id, `signature on ${side} ${tag}`])
    await sql(`INSERT INTO webhooks (user_id, account_id, name, url, secret_encrypted) VALUES ($1, $2, $3, $4, $5)`,
      [userId, id, `webhook on ${side} ${tag}`, `https://hook.bench.invalid/${side}`, encrypt('bench-not-a-real-secret')])
    await sql(`INSERT INTO unsubscriptions (account_id, group_key, method, sender_address) VALUES ($1, $2, 'mailto', $3)`,
      [id, 'from:news@bench.invalid', 'news@bench.invalid'])
  }

  const makeKey = async (name, accountIds) => {
    const raw = `syn_${crypto.randomBytes(24).toString('hex')}`
    const [{ id }] = await sql(
      `INSERT INTO api_keys (user_id, name, key_prefix, key_hash, scopes, scopes_migrated_at, accounts_migrated_at)
       VALUES ($1, $2, $3, $4, $5::text[], NOW(), NOW()) RETURNING id`,
      [userId, `bench keyscope ${name}`, raw.slice(0, 12), crypto.createHash('sha256').update(raw).digest('hex'), ALL_SCOPES]
    )
    for (const accountId of accountIds) await sql('INSERT INTO api_key_accounts (api_key_id, account_id) VALUES ($1, $2)', [id, accountId])
    return raw
  }
  const keyA = await makeKey('A only', [A])
  const keyAll = await makeKey('A and B', [A, B])
  const keyNone = await makeKey('no mailbox', [])
  const cookie = await login(email, password)

  // ── 1. SWEEP: several mailboxes, none named ───────────────────────────────────────────
  let res = await call(`/api/messages/search?account=${A}&q=scopebench&scope=accounts`, { key: keyA })
  check('SWEEP search scope=accounts (single-shot): only mailbox A is swept',
    res.status === 200 && only(mailboxesOf(res), A), `status ${res.status}, mailboxes ${show(mailboxesOf(res))}`)

  res = await call(`/api/messages/search?account=${A}&q=scopebench&scope=accounts&stream=1`, { key: keyA })
  check('SWEEP search scope=accounts (stream): only mailbox A is swept',
    res.status === 200 && only(mailboxesOf(res), A), `status ${res.status}, mailboxes ${show(mailboxesOf(res))}`)

  res = await call('/api/subscriptions/unsubscribed', { key: keyA })
  let seen = new Set((res.json?.data ?? []).map(e => e.accountId))
  check('SWEEP GET /api/subscriptions/unsubscribed without account: the entry of A, none of B',
    res.status === 200 && onlyA(seen, A, B), `status ${res.status}, mailboxes ${show(seen)}`)

  res = await call('/api/rules', { key: keyA })
  seen = new Set((res.json?.data ?? []).map(r => r.accountId))
  check('SWEEP GET /api/rules without account: the rule of A, none of B',
    res.status === 200 && onlyA(seen, A, B), `status ${res.status}, mailboxes ${show(seen)}`)

  res = await call('/api/signatures', { key: keyA })
  seen = new Set((res.json?.data ?? []).map(s => s.accountId))
  check('SWEEP GET /api/signatures: the signature bound to A, none bound to B',
    res.status === 200 && onlyA(seen, A, B), `status ${res.status}, mailboxes ${show(seen)}`)

  res = await call('/api/webhooks', { key: keyA })
  seen = new Set((res.json?.data ?? []).map(w => w.accountId))
  check('SWEEP GET /api/webhooks without account: the webhook of A, none of B',
    res.status === 200 && onlyA(seen, A, B), `status ${res.status}, mailboxes ${show(seen)}`)

  // ── 2. DEFAULT: no mailbox named, the route falls back to the user's default (B) ────
  res = await call('/api/messages', { key: keyA })
  check('DEFAULT GET /api/messages without account: serves the reachable mailbox A, never B',
    res.status === 200 && only(mailboxesOf(res), A), `status ${res.status}, mailboxes ${show(mailboxesOf(res))}`)

  res = await call(`/api/messages/thread?subject=${encodeURIComponent(SUBJECT)}`, { key: keyA })
  check('DEFAULT GET /api/messages/thread without account: serves the reachable mailbox A, never B',
    res.status === 200 && only(mailboxesOf(res), A), `status ${res.status}, mailboxes ${show(mailboxesOf(res))}`)

  res = await call('/api/messages/search?q=scopebench', { key: keyA })
  check('DEFAULT GET /api/messages/search without account: serves the reachable mailbox A, never B',
    res.status === 200 && only(mailboxesOf(res), A), `status ${res.status}, mailboxes ${show(mailboxesOf(res))}`)

  res = await call('/api/folders', { key: keyA })
  check('DEFAULT GET /api/folders without account: serves the folders of the reachable mailbox A, never B',
    res.status === 200 && folderNames(res).has(FOLDER.A) && !folderNames(res).has(FOLDER.B), `status ${res.status}, folders ${show(folderNames(res))}`)

  // ── 3. NAME: the gate and the route do not read the same mailbox ──────────────────────
  res = await call(`/api/folders?accountId=${A}`, { key: keyA })
  check('NAME GET /api/folders?accountId=A: the folders of A, or a 422 naming the parameter',
    folderNames(res).has(FOLDER.A) || res.status === 422, `status ${res.status}, folders ${show(folderNames(res))}`)

  res = await call(`/api/messages?accountId=${A}`, { key: keyA })
  check('NAME GET /api/messages?accountId=A: the messages of A, or a 422 naming the parameter',
    only(mailboxesOf(res), A) || res.status === 422, `status ${res.status}, mailboxes ${show(mailboxesOf(res))}`)

  const storesOnB = imapB.log.filter(l => / UID STORE /.test(l)).length
  res = await call(`/api/messages/bulk?account=${A}`, { method: 'PATCH', key: keyA, body: { uids: ['1'], action: 'read', accountId: B, folder: 'INBOX' } })
  check('NAME PATCH /api/messages/bulk ?account=A + body accountId=B: refused, nothing stored on B',
    refused(res) && imapB.log.filter(l => / UID STORE /.test(l)).length === storesOnB, `status ${res.status} — ${res.text.slice(0, 120)}`)

  res = await call(`/api/folders?account=${A}`, { method: 'POST', key: keyA, body: { accountId: B, name: `scopebench-${tag}` } })
  check('NAME POST /api/folders ?account=A + body accountId=B: refused, no folder created on B',
    refused(res) && !imapB.folders[`scopebench-${tag}`], `status ${res.status} — ${res.text.slice(0, 120)}`)

  // The house envelope, once per code. `unknown_account_param` names the URL key to drop,
  // `account_conflict` names the designation that disagrees with the first one read.
  res = await call(`/api/folders?accountId=${A}`, { key: keyA })
  check('422 ?accountId= is refused as unknown_account_param naming field accountId, docs reaching #mailbox-access',
    refusal(res, 'unknown_account_param', 'accountId'), `status ${res.status} — ${res.text.slice(0, 200)}`)

  res = await call(`/api/folders?account=${A}`, { method: 'POST', key: keyA, body: { accountId: B, name: `scopebench-${tag}` } })
  check('422 URL account=A + body accountId=B is refused as account_conflict naming field body.accountId',
    refusal(res, 'account_conflict', 'body.accountId'), `status ${res.status} — ${res.text.slice(0, 200)}`)

  // Body-only reader shape: a route reading `accountId` (folders) or `account`
  // (subscriptions) — the gate read `account` first, so the other name slipped past it.
  res = await call('/api/folders', { method: 'POST', key: keyA, body: { account: A, accountId: B, name: `scopebench2-${tag}` } })
  check('NAME POST /api/folders body account=A + accountId=B: refused as account_conflict, no folder created on B',
    refusal(res, 'account_conflict', 'body.accountId') && !imapB.folders[`scopebench2-${tag}`], `status ${res.status} — ${res.text.slice(0, 200)}`)

  // A second body reader, stored in Postgres rather than on IMAP: the same gate, the same refusal.
  res = await call(`/api/rules?account=${A}`, { method: 'POST', key: keyA,
    body: { accountId: B, name: `scopebench ${tag}`, conditions: [{ field: 'subject', operator: 'contains', value: 'x' }], actions: [{ type: 'mark_read' }] } })
  const rulesOnB = await sql(`SELECT 1 FROM email_rules WHERE account_id = $1 AND name = $2`, [B, `scopebench ${tag}`])
  check('NAME POST /api/rules ?account=A + body accountId=B: refused as account_conflict, no rule created on B',
    refusal(res, 'account_conflict', 'body.accountId') && rulesOnB.length === 0, `status ${res.status}, rules on B ${rulesOnB.length} — ${res.text.slice(0, 160)}`)

  // A key granted NO mailbox and naming none: refused, never served someone else's default.
  res = await call('/api/folders', { key: keyNone })
  check('422 key reaching no mailbox, no account named: refused as account_required naming field account',
    refusal(res, 'account_required', 'account'), `status ${res.status} — ${res.text.slice(0, 200)}`)

  // ── KEEP: what must NOT change ─────────────────────────────────────────────────────────
  res = await call(`/api/messages/search?account=${A}&q=scopebench&scope=accounts`, { cookie })
  check('KEEP session scope=accounts still sweeps A and B',
    res.status === 200 && mailboxesOf(res).has(A) && mailboxesOf(res).has(B), `status ${res.status}, mailboxes ${show(mailboxesOf(res))}`)

  res = await call(`/api/messages/search?account=${A}&q=scopebench&scope=accounts`, { key: keyAll })
  check('KEEP key granted A and B: scope=accounts still sweeps both',
    res.status === 200 && mailboxesOf(res).has(A) && mailboxesOf(res).has(B), `status ${res.status}, mailboxes ${show(mailboxesOf(res))}`)

  res = await call('/api/folders', { cookie })
  check('KEEP session GET /api/folders without account still serves the default mailbox B',
    folderNames(res).has(FOLDER.B), `status ${res.status}, folders ${show(folderNames(res))}`)

  res = await call('/api/folders', { key: keyAll })
  check('KEEP key granted A and B: GET /api/folders without account still serves the default B',
    folderNames(res).has(FOLDER.B), `status ${res.status}, folders ${show(folderNames(res))}`)

  res = await call(`/api/folders?account=${A}`, { key: keyA })
  check('KEEP key A reads the folders of A when it names it',
    folderNames(res).has(FOLDER.A), `status ${res.status}, folders ${show(folderNames(res))}`)

  res = await call(`/api/folders?account=${B}`, { key: keyA })
  check('KEEP a NAMED non-granted mailbox keeps its 403 naming it',
    res.status === 403 && res.json?.missingAccount === B, `status ${res.status} — ${res.text.slice(0, 120)}`)
} finally {
  if (process.env.BENCH_DEBUG) console.log('fake IMAP B saw:', imapB.log.filter(l => / (SEARCH|FETCH|STORE|CREATE) /.test(l)))
  if (userId) await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {})
  await pool.end()
  await imapA.close()
  await imapB.close()
}

if (failures.length) { console.error(`\n${failures.length} arm(s) failed`); process.exit(1) }
console.log('\nAPI key mailbox scope: OK')
