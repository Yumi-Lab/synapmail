#!/usr/bin/env node
/**
 * Bench of lot B4 (lane `bot-lot1`): a folder list is ordered by date, and says so.
 *
 * Measured in production (16-17/12/2026): a folder into which other folders were merged was
 * listed in ARRIVAL order (sequence numbers), so a message written in 2023 and moved in yesterday
 * led the list. `listMessages` (lib/imap.ts) now orders by sent date, newest first — from the
 * search index when the folder is indexed and complete, else by the server's `SORT` when it
 * announces it — and the answer carries `order: "date" | "arrival"` so a reader knows which.
 *
 * Against TWO fake IMAP servers on the loopback (`scripts/lib/fake-imap.mjs`, one without `SORT`,
 * one announcing it) and the lane's database — synthetic user, mailboxes and messages, all deleted
 * in `finally`; no real mailbox, credential or mail — on a synthetic MERGED folder: 100 messages
 * of 2026 (uid 1-100, dates rising with the uid) then 20 messages of 2023 moved in last (uid
 * 101-120). Every 10th message is unread.
 *
 *   A. FALLBACK, SAID — no `SORT`, no index: `order: "arrival"`, the 2023 message leads, and the
 *      request connection sends no SORT and no SEARCH (as before this lot).
 *   B. SORT — `order: "date"`, pages 1-3 are exactly the uids by date, the page array itself is in
 *      that order (a server answers a FETCH in uid order), the unread view too, `total` unchanged;
 *      the request connection sent `UID SORT (REVERSE DATE) UTF-8 ALL` / `UNSEEN`, no SEARCH.
 *   C. INDEX — folder complete up to uid 115 on the `SORT` server: the 5 messages above the
 *      cursor lead page 1 (newest uid first), the rest comes from the index by date; one `UID
 *      SEARCH UID 116:*`, no SORT, no SEARCH ALL; pages 2-3 follow the same merged order; a
 *      mailbox whose index is switched off falls back to SORT.
 *   D. ROUTE — the real `GET /api/messages` handler (only the session is stubbed; database, account
 *      access and `lib/imap` real) answers `order` next to `messages` and `total`.
 *   E. DOCS — `docs/API.md` documents `order` with the two values, `docs/openapi.json` lists them.
 *
 *   node --experimental-strip-types --no-warnings scripts/check-list-order.mjs
 *
 * Red on the code before B4 (`order` absent, the 2023 message leads on the SORT server, no SORT
 * sent), green after — the proof is in PROGRESS.md.
 */
import './alias-resolver.mjs'
import crypto from 'node:crypto'
import { registerHooks } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import bcrypt from 'bcryptjs'
import pg from 'pg'
import { startFakeImap } from './lib/fake-imap.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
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
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const range = (from, to) => Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => String(from + (to >= from ? i : -i)))

// ---- stubs for the route check (D): the session only; database, account access and lib/imap REAL
const bench = { userId: null }
globalThis.__listOrderBench = bench
const stub = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true })
const STUBS = {
  'lib/apiAuth': `export const authorize = async () => ({ ctx: { id: globalThis.__listOrderBench.userId, role: 'user' } })
export const authenticate = async () => ({ id: globalThis.__listOrderBench.userId, role: 'user' })`,
  'next/server': `export const NextResponse = { json: (body, init) => Response.json(body, init) }`,
}
const stubFor = (specifier, parentURL) => {
  if (STUBS[specifier]) return STUBS[specifier]
  const key = specifier.startsWith('@/') ? specifier.slice(2)
    : specifier.startsWith('.') && parentURL ? relative(ROOT, fileURLToPath(new URL(specifier, parentURL))) : null
  return key ? STUBS[key.replace(/\.tsx?$/, '')] : undefined
}
registerHooks({
  resolve(specifier, context, next) {
    const code = stubFor(specifier, context.parentURL)
    return code ? stub(code) : next(specifier, context)
  },
})

// After `alias-resolver` and the hooks, never before: a STATIC import resolves before they are set.
const { encrypt } = await import(pathToFileURL(join(ROOT, 'lib/encrypt.ts')).href)
const { listMessages, LIST_ORDERS } = await import(pathToFileURL(join(ROOT, 'lib/imap.ts')).href)
const messagesRoute = await import(pathToFileURL(join(ROOT, 'app/api/messages/route.ts')).href)

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const sql = async (text, values = []) => (await pool.query(text, values)).rows
const tag = crypto.randomBytes(4).toString('hex')
const FOLDER = 'Merged'
const RECENT = 100            // uid 1-100: written in 2026, arrived first
const MOVED = 20              // uid 101-120: written in 2023, moved in last
const SIZE = RECENT + MOVED
const PER_PAGE = 50
const INDEX_CURSOR = 115      // the index holds uid 1-115; 116-120 arrived since its last round
const UNREAD_EVERY = 10

const dateOf = uid => (uid <= RECENT
  ? new Date(Date.UTC(2026, 0, 1) + uid * 86_400_000)
  : new Date(Date.UTC(2023, 0, 1) + (uid - RECENT) * 86_400_000))
const folderDef = () => ({ messages: [] })
const fill = imap => {
  for (let uid = 1; uid <= SIZE; uid++) {
    imap.folders[FOLDER].messages.push(imap.message({ uid, date: dateOf(uid), flags: uid % UNREAD_EVERY === 0 ? [] : ['\\Seen'] }))
  }
  imap.folders[FOLDER].uidNext = SIZE + 1
}
const BY_DATE = [...range(RECENT, 1), ...range(SIZE, RECENT + 1)]                 // 100..1, 120..101
const BY_ARRIVAL = [...range(SIZE, RECENT + 1), ...range(RECENT, 1)]              // 120..101, 100..1
const UNREAD_BY_DATE = BY_DATE.filter(uid => Number(uid) % UNREAD_EVERY === 0)   // 100, 90 … 10, 120, 110
const pageOf = (list, page) => list.slice((page - 1) * PER_PAGE, page * PER_PAGE)

const commandsOf = connection => connection.lines.map(l => l.replace(/^\S+ /, ''))
const requestConnectionSince = (imap, before) =>
  imap.connections.slice(before).find(c => commandsOf(c).some(l => /^(?:UID )?FETCH /.test(l)))
const uids = result => result.messages.map(m => m.uid)
const datesDescending = result => result.messages.every((m, i, all) => i === 0 || new Date(all[i - 1].date) >= new Date(m.date))

/** Calls `listMessages` and returns the result with the commands of the request connection. */
const list = async (imap, account, page, filter = 'all') => {
  const before = imap.connections.length
  const result = await listMessages(account, FOLDER, page, PER_PAGE, filter, bench.userId)
  return { ...result, commands: commandsOf(requestConnectionSince(imap, before)) }
}

const plain = await startFakeImap({ folders: { [FOLDER]: folderDef() } })
const sorting = await startFakeImap({ folders: { [FOLDER]: folderDef() }, sort: true })
fill(plain); fill(sorting)

let userId = null
try {
  ;[{ id: userId }] = await sql(
    `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, 'user') RETURNING id`,
    [`bench-b4-${tag}@bench.invalid`, 'bench list order', await bcrypt.hash(crypto.randomBytes(12).toString('hex'), 10)]
  )
  bench.userId = userId
  const insertAccount = async (imap, name) => {
    const [row] = await sql(
      `INSERT INTO email_accounts (user_id, name, email, imap_host, imap_port, imap_secure,
         smtp_host, smtp_port, smtp_secure, username, password_encrypted)
       VALUES ($1,$2,$3,'127.0.0.1',$4,false,'smtp.bench.invalid',587,false,$5,$6) RETURNING *`,
      [userId, `${name}-${tag}`, `${name}-${tag}@bench.invalid`, imap.port, imap.user, encrypt(imap.pass)]
    )
    return {
      row,
      account: {
        id: row.id, imapHost: '127.0.0.1', imapPort: imap.port, imapSecure: false,
        username: imap.user, passwordEncrypted: encrypt(imap.pass),
      },
    }
  }
  const { account: plainAccount } = await insertAccount(plain, 'b4-plain')
  const { account: sortingAccount } = await insertAccount(sorting, 'b4-sort')

  console.log('A. no SORT, no index: arrival order, said')
  {
    const page1 = await list(plain, plainAccount, 1)
    check(`order is "arrival" (the fallback is announced)`, page1.order === 'arrival', `got ${page1.order}`)
    check(`page 1 is the arrival order: the 2023 message (uid ${SIZE}) leads`, same(uids(page1), pageOf(BY_ARRIVAL, 1)),
      `got ${uids(page1).slice(0, 6).join(',')}…`)
    check(`total is ${SIZE}`, page1.total === SIZE, `got ${page1.total}`)
    check('the request connection sent no SORT and no SEARCH', !page1.commands.some(l => /\b(SORT|SEARCH)\b/.test(l)),
      page1.commands.join(' | '))
  }

  console.log('B. SORT announced, no index: date order from the server')
  {
    const page1 = await list(sorting, sortingAccount, 1)
    check(`order is "date"`, page1.order === 'date', `got ${page1.order}`)
    check(`page 1 is uid ${RECENT}…${RECENT - PER_PAGE + 1} (newest sent date first)`, same(uids(page1), pageOf(BY_DATE, 1)),
      `got ${uids(page1).slice(0, 6).join(',')}…`)
    check('the page array itself is in date order (the server answered the FETCH in uid order)', datesDescending(page1))
    check(`total is ${SIZE}`, page1.total === SIZE, `got ${page1.total}`)
    check('the request connection sent UID SORT (REVERSE DATE) UTF-8 ALL', page1.commands.includes('UID SORT (REVERSE DATE) UTF-8 ALL'),
      page1.commands.join(' | '))
    check('and no SEARCH', !page1.commands.some(l => /\bSEARCH\b/.test(l)), page1.commands.join(' | '))
    const page2 = await list(sorting, sortingAccount, 2)
    const page3 = await list(sorting, sortingAccount, 3)
    check(`page 2 is uid ${RECENT - PER_PAGE}…1`, same(uids(page2), pageOf(BY_DATE, 2)), `got ${uids(page2).slice(0, 6).join(',')}…`)
    check(`page 3 is the ${MOVED} messages of 2023, uid ${SIZE}…${RECENT + 1}`, same(uids(page3), pageOf(BY_DATE, 3)),
      `got ${uids(page3).join(',')}`)
    const unread = await list(sorting, sortingAccount, 1, 'unread')
    check(`unread view: order "date", uids ${UNREAD_BY_DATE.join(',')}, total ${UNREAD_BY_DATE.length}`,
      unread.order === 'date' && same(uids(unread), UNREAD_BY_DATE) && unread.total === UNREAD_BY_DATE.length,
      `got order ${unread.order}, uids ${uids(unread).join(',')}, total ${unread.total}`)
    check('the unread view sent UID SORT (REVERSE DATE) UTF-8 UNSEEN', unread.commands.includes('UID SORT (REVERSE DATE) UTF-8 UNSEEN'),
      unread.commands.join(' | '))
  }

  console.log('C. indexed and complete: the index orders, the tail above the cursor leads')
  {
    await sql(`INSERT INTO search_index_mailboxes (account_id, enabled) VALUES ($1, true)`, [sortingAccount.id])
    await sql(
      `INSERT INTO search_index_folders (account_id, folder, uid_validity, last_uid, message_count, complete, synced_at)
       VALUES ($1, $2, $3, $4, $5, true, NOW())`,
      [sortingAccount.id, FOLDER, sorting.folders[FOLDER].uidValidity, INDEX_CURSOR, SIZE]
    )
    for (let uid = 1; uid <= INDEX_CURSOR; uid++) {
      await sql(
        `INSERT INTO search_index (account_id, folder, uid, uid_validity, date, subject, is_read)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [sortingAccount.id, FOLDER, uid, sorting.folders[FOLDER].uidValidity, dateOf(uid), `synthetic ${uid}`, uid % UNREAD_EVERY !== 0]
      )
    }
    const tail = range(SIZE, INDEX_CURSOR + 1)                                    // 120..116, newest uid first
    const indexed = BY_DATE.filter(uid => Number(uid) <= INDEX_CURSOR)             // 100..1, 115..101
    const MERGED = [...tail, ...indexed]
    const page1 = await list(sorting, sortingAccount, 1)
    check(`order is "date"`, page1.order === 'date', `got ${page1.order}`)
    check(`page 1 = the ${tail.length} messages above the cursor (uid ${tail[0]}…${tail.at(-1)}), then the index by date`,
      same(uids(page1), pageOf(MERGED, 1)), `got ${uids(page1).slice(0, 8).join(',')}…`)
    check(`total is ${SIZE}`, page1.total === SIZE, `got ${page1.total}`)
    check(`the request connection sent one UID SEARCH UID ${INDEX_CURSOR + 1}:* and nothing else of SEARCH/SORT`,
      page1.commands.filter(l => /\b(SEARCH|SORT)\b/.test(l)).join('|') === `UID SEARCH UID ${INDEX_CURSOR + 1}:*`,
      page1.commands.join(' | '))
    const page2 = await list(sorting, sortingAccount, 2)
    const page3 = await list(sorting, sortingAccount, 3)
    check('page 2 continues the index by date', same(uids(page2), pageOf(MERGED, 2)), `got ${uids(page2).slice(0, 6).join(',')}…`)
    check(`page 3 ends with the 2023 messages the index holds (uid ${INDEX_CURSOR}…${RECENT + 1})`, same(uids(page3), pageOf(MERGED, 3)),
      `got ${uids(page3).join(',')}`)
    await sql(`UPDATE search_index_mailboxes SET enabled = false WHERE account_id = $1`, [sortingAccount.id])
    const off = await list(sorting, sortingAccount, 1)
    check('index switched off: back to SORT (page 1 by date, UID SORT sent)',
      same(uids(off), pageOf(BY_DATE, 1)) && off.commands.includes('UID SORT (REVERSE DATE) UTF-8 ALL'),
      `got ${uids(off).slice(0, 6).join(',')}… — ${off.commands.filter(l => /\b(SEARCH|SORT)\b/.test(l)).join('|')}`)
    await sql(`UPDATE search_index_mailboxes SET enabled = true WHERE account_id = $1`, [sortingAccount.id])
  }

  console.log('D. the route answers `order`')
  {
    const req = new Request(`http://127.0.0.1/api/messages?account=${sortingAccount.id}&folder=${FOLDER}&perPage=${PER_PAGE}`,
      { headers: { 'x-forwarded-host': 'bench.invalid', 'x-forwarded-proto': 'https' } })
    const res = await messagesRoute.GET(req)
    const body = await res.json()
    check('GET /api/messages is 200', res.status === 200, `got ${res.status} ${JSON.stringify(body).slice(0, 200)}`)
    check(`the body carries order "date" next to messages and total ${SIZE}`,
      body.order === 'date' && body.total === SIZE && Array.isArray(body.messages),
      `got order ${body.order}, total ${body.total}`)
    check(`its first message is uid ${SIZE} (above the cursor), its ${range(SIZE, INDEX_CURSOR + 1).length + 1}th uid ${RECENT}`,
      body.messages[0]?.uid === String(SIZE) && body.messages[MOVED - (INDEX_CURSOR - RECENT)]?.uid === String(RECENT),
      `got ${body.messages.slice(0, 7).map(m => m.uid).join(',')}`)
  }

  console.log('E. the docs say it')
  {
    const doc = readFileSync(join(ROOT, 'docs/API.md'), 'utf8')
    const section = doc.slice(doc.indexOf('### `GET /api/messages?'), doc.indexOf('### `GET /api/messages/[id]'))
    check('docs/API.md documents `order` on GET /api/messages with both values',
      /`order`/.test(section) && LIST_ORDERS.every(v => section.includes(`"${v}"`)), section.slice(0, 200))
    const openapi = JSON.parse(readFileSync(join(ROOT, 'docs/openapi.json'), 'utf8'))
    const orderSchema = openapi.paths['/api/messages'].get.responses['200'].content['application/json'].schema.properties.order
    check('docs/openapi.json lists the same values for `order`', same(orderSchema?.enum, [...LIST_ORDERS]), JSON.stringify(orderSchema))
  }
} finally {
  if (userId) await sql('DELETE FROM users WHERE id = $1', [userId])
  await pool.end()
  await plain.close()
  await sorting.close()
}

if (failures.length) { console.error(`\n${failures.length} failure(s)`); process.exit(1) }
console.log('\nOK — a folder is listed by date (index, else SORT), the fallback to arrival order is announced')
