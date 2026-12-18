#!/usr/bin/env node
/**
 * Bench of lot B1 (lane `bot-lot1`): page 1 of a folder list answers like page 2.
 *
 * Measured in production (16-17/12/2026): `GET /api/messages` page 1 on a ~160 000-message
 * folder took 4.5 s, page 2 1.15 s, because `listMessages` (lib/imap.ts) WAITED, on page 1,
 * for a `SEARCH ALL` (cache reconcile) and a `SEARCH UNSEEN` (unread count) before answering.
 *
 * Against a FAKE IMAP server on the loopback (`scripts/lib/fake-imap.mjs`) and the lane's
 * database — synthetic user, mailbox and messages, all deleted in `finally`; no real mailbox,
 * credential or mail — the PRODUCT function `listMessages` is called as the route calls it:
 *
 *   A. REQUEST PATH — the connection that served page 1 sent NO `SEARCH`; it sent the same
 *      commands as the connection that served page 2 (only the FETCH range differs).
 *   B. STILL RIGHT — once the background pass has run (on ANOTHER connection, after the
 *      answer), `mailbox_stats` holds the exact unseen count and the ghost cache row (a UID
 *      the server no longer has) is pruned, while the page's rows are cached. That pass never
 *      enumerates the folder: the count is a `STATUS (UNSEEN)` and the only `SEARCH` names
 *      the CACHED uids (`UID SEARCH UID a:b,…`), never `ALL` / `UNSEEN` — on staging
 *      (167 000 messages, 18/12/2026) the `SEARCH ALL` answer was ~1.2 MB that this process
 *      parsed while the next request ran, and page 1 still measured 2× page 2.
 *   C. ONE IN FLIGHT — two page-1 calls back to back open ONE reconcile connection, not two.
 *
 *   node --experimental-strip-types scripts/check-list-first-page.mjs
 *
 * Red on the code before B1 (A fails: `UID SEARCH ALL` and `UID SEARCH UNSEEN` on the request
 * connection), green after — the proof is in PROGRESS.md.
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
const harness = msg => { console.error(`HARNESS: ${msg}`); process.exit(2) }
for (const k of ['DATABASE_URL', 'ENCRYPTION_KEY']) if (!process.env[k]) harness(`${k} is not set`)

const failures = []
const check = (label, ok, detail = '') => {
  if (ok) { console.log(`  ok   ${label}`); return }
  console.error(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`)
  failures.push(label)
}

// After `alias-resolver`, never before: a STATIC import resolves before the hook is set.
const { encrypt } = await import('../lib/encrypt.ts')
const { listMessages, sequenceSet } = await import('../lib/imap.ts')

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const sql = async (text, values = []) => (await pool.query(text, values)).rows
const tag = crypto.randomBytes(4).toString('hex')
const FOLDER = 'INBOX'
const SIZE = 300
const PER_PAGE = 50
const GHOST_UID = '999999'
const SYNC_DEADLINE_MS = 10_000

const commandsOf = connection => connection.lines.map(l => l.replace(/^\S+ /, ''))
const searches = lines => lines.filter(l => /\bSEARCH\b/.test(l))
const shape = lines => lines.map(l => l.replace(/^((?:UID )?FETCH) \S+/, '$1 <range>'))
// The request connection is the one that FETCHed the page. Never pick it by opening order: the
// reconcile connection page 1 starts without waiting can register on the server after the
// caller has already read `connections.length`, and would then pass for page 2's.
const requestConnectionSince = before =>
  imap.connections.slice(before).find(c => commandsOf(c).some(l => /^(?:UID )?FETCH /.test(l)))
const waitFor = async (probe, deadline) => {
  const until = Date.now() + deadline
  for (;;) {
    const v = await probe()
    if (v) return v
    if (Date.now() > until) return null
    await new Promise(r => setTimeout(r, 50))
  }
}

const imap = await startFakeImap({ folders: { [FOLDER]: {} } })
for (let uid = 1; uid <= SIZE; uid++) {
  imap.folders[FOLDER].messages.push(imap.message({ uid, flags: uid % 8 === 0 ? [] : ['\\Seen'] }))   // every 8th unseen
}
imap.folders[FOLDER].uidNext = SIZE + 1
const unseenOnServer = imap.folders[FOLDER].messages.filter(m => !m.flags.has('\\Seen')).length

let userId = null
try {
  ;[{ id: userId }] = await sql(
    `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, 'user') RETURNING id`,
    [`bench-b1-${tag}@bench.invalid`, 'bench first page', await bcrypt.hash(crypto.randomBytes(12).toString('hex'), 10)]
  )
  const [row] = await sql(
    `INSERT INTO email_accounts (user_id, name, email, imap_host, imap_port, imap_secure,
       smtp_host, smtp_port, smtp_secure, username, password_encrypted)
     VALUES ($1,$2,$3,'127.0.0.1',$4,false,'smtp.bench.invalid',587,false,$5,$6) RETURNING id`,
    [userId, `b1-${tag}`, `b1-${tag}@bench.invalid`, imap.port, imap.user, encrypt(imap.pass)]
  )
  const account = {
    id: row.id, imapHost: '127.0.0.1', imapPort: imap.port, imapSecure: false,
    username: imap.user, passwordEncrypted: encrypt(imap.pass),
  }
  // A ghost: cached, unread, no longer on the server. The reconcile must prune it.
  await sql(
    `INSERT INTO messages_cache (account_id, folder, uid, subject, is_read, cached_at)
     VALUES ($1, $2, $3, 'ghost', false, NOW())`,
    [account.id, FOLDER, GHOST_UID]
  )

  console.log('0. the cached uids collapse to the sequence set the SEARCH will carry')
  check('sequenceSet: 3,1,2,5,10,9,9 → 1:3,5,9:10', sequenceSet(['3', '1', '2', '5', '10', '9', '9']) === '1:3,5,9:10',
    sequenceSet(['3', '1', '2', '5', '10', '9', '9']))
  console.log('A. request path')
  const before1 = imap.connections.length
  const page1 = await listMessages(account, FOLDER, 1, PER_PAGE, 'all', userId)
  const connection1 = requestConnectionSince(before1)
  const request1 = commandsOf(connection1)
  check(`page 1 returns ${PER_PAGE} messages, total ${SIZE}`, page1.messages.length === PER_PAGE && page1.total === SIZE,
    `got ${page1.messages.length} / ${page1.total}`)
  check('the connection that served page 1 sent no SEARCH', searches(request1).length === 0,
    `sent: ${searches(request1).join(' | ')}`)

  const before2 = imap.connections.length
  const page2 = await listMessages(account, FOLDER, 2, PER_PAGE, 'all', userId)
  const connection2 = requestConnectionSince(before2)
  const request2 = commandsOf(connection2)
  check(`page 2 returns ${PER_PAGE} messages`, page2.messages.length === PER_PAGE)
  check('page 1 and page 2 send the same commands (FETCH range aside)',
    JSON.stringify(shape(request1)) === JSON.stringify(shape(request2)),
    `page 1: ${shape(request1).join(' | ')}\n       page 2: ${shape(request2).join(' | ')}`)
  console.log(`     page 1 request connection: ${request1.length} commands — ${request1.map(l => l.split(' ').slice(0, 2).join(' ')).join(', ')}`)

  console.log('B. still right, after the answer')
  const stats = await waitFor(async () =>
    (await sql('SELECT unread_count FROM mailbox_stats WHERE account_id = $1 AND folder = $2', [account.id, FOLDER]))[0],
    SYNC_DEADLINE_MS)
  check(`mailbox_stats holds the unseen count ${unseenOnServer} within ${SYNC_DEADLINE_MS} ms`,
    stats && Number(stats.unread_count) === unseenOnServer, `got ${stats?.unread_count ?? 'no row'}`)
  const ghostGone = await waitFor(async () =>
    (await sql('SELECT 1 FROM messages_cache WHERE account_id = $1 AND folder = $2 AND uid = $3', [account.id, FOLDER, GHOST_UID])).length === 0,
    SYNC_DEADLINE_MS)
  check('the ghost cache row is pruned', ghostGone === true)
  const cached = await waitFor(async () => {
    const [{ n }] = await sql('SELECT COUNT(*) AS n FROM messages_cache WHERE account_id = $1 AND folder = $2', [account.id, FOLDER])
    return Number(n) === PER_PAGE * 2 ? Number(n) : null
  }, SYNC_DEADLINE_MS)
  check(`the two pages are cached (${PER_PAGE * 2} rows)`, cached === PER_PAGE * 2)
  const syncConnections = imap.connections.filter(c => searches(commandsOf(c)).length > 0)
  check('the SEARCHes ran on a connection other than the request ones',
    syncConnections.length > 0 && !syncConnections.includes(connection1) && !syncConnections.includes(connection2))
  const syncCommands = syncConnections.flatMap(c => searches(commandsOf(c)))
  const syncAll = syncConnections.flatMap(commandsOf)
  check('that connection asked STATUS (UNSEEN) for the count, not SEARCH UNSEEN',
    syncAll.some(l => /^STATUS .*\bUNSEEN\b/.test(l)) && !syncCommands.some(l => /\bUNSEEN\b/.test(l)),
    syncAll.join(' | '))
  check('its only SEARCH names the cached uids, never the whole folder (ALL)',
    syncCommands.length === 1 && /^UID SEARCH UID [0-9:,]+$/.test(syncCommands[0]) && syncCommands[0].includes(GHOST_UID),
    syncCommands.join(' | '))
  check('page 1 triggered exactly one reconcile connection', syncConnections.length === 1, `got ${syncConnections.length}`)

  console.log('C. one reconcile in flight')
  await sql('DELETE FROM mailbox_stats WHERE account_id = $1', [account.id])
  const before3 = imap.connections.length
  await Promise.all([
    listMessages(account, FOLDER, 1, PER_PAGE, 'all', userId),
    listMessages(account, FOLDER, 1, PER_PAGE, 'all', userId),
  ])
  await waitFor(async () =>
    (await sql('SELECT 1 FROM mailbox_stats WHERE account_id = $1 AND folder = $2', [account.id, FOLDER])).length === 1,
    SYNC_DEADLINE_MS)
  // Let a second reconcile, if one was wrongly started, reach the server before counting.
  await new Promise(r => setTimeout(r, 300))
  const reconciles = imap.connections.slice(before3).filter(c => searches(commandsOf(c)).length > 0).length
  check('two page-1 calls back to back open ONE reconcile connection', reconciles === 1, `got ${reconciles}`)
} finally {
  if (userId) await sql('DELETE FROM users WHERE id = $1', [userId])
  await pool.end()
  await imap.close()
}

if (failures.length) { console.error(`\n${failures.length} failure(s)`); process.exit(1) }
console.log('\nOK — page 1 answers like page 2; the reconcile and the count follow on their own connection')
