#!/usr/bin/env node
/**
 * Bench of lot R1 (lane `reply-threading`): the API says which thread a message belongs to.
 *
 * Measured in production (22/12/2026): `GET /api/messages/[id]`, the list and the thread answered
 * neither `inReplyTo` nor `references`, so a bot replying through `POST /api/messages/send` could not
 * build the `References` chain its reply needs to land in the recipient's thread (Outlook groups on
 * `In-Reply-To` / `References`). mailparser already parsed both headers for the read path and the
 * list already read `In-Reply-To` from the envelope (for `threadId`): they were thrown away.
 *
 * Against ONE fake IMAP server on the loopback (`scripts/lib/fake-imap.mjs`) and the lane's database —
 * synthetic user, mailbox and messages, all deleted in `finally`; no real mailbox, credential or
 * mail — the REAL route handlers (only the session is stubbed; database, account access and
 * `lib/imap` real). A three-message thread: the root (no threading headers), a reply, a reply to the
 * reply whose `References` is FOLDED over two lines, as servers hand it over.
 *
 *   A. LIST — `GET /api/messages`: each message carries both fields in the send route's shape
 *      (`<id>` tokens one space apart), the root carries `null` (present, not `''`, not absent);
 *      the request connection sent ONE fetch, asking `references` in the SAME header section as
 *      the other fields — no extra round trip.
 *   B. READ — `GET /api/messages/[id]`: the same two fields, from the parsed source.
 *   C. THREAD — `GET /api/messages/thread`: the three messages, oldest first, each with both fields.
 *
 *   node --experimental-strip-types --no-warnings scripts/check-thread-headers-api.mjs
 *
 * Red on the code before R1 (fields absent on the three routes), green after — the proof is in
 * PROGRESS.md.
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

// ---- stubs: the session only; database, account access and lib/imap REAL
const bench = { userId: null }
globalThis.__threadHeadersBench = bench
const stub = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true })
const STUBS = {
  'lib/apiAuth': `export const authorize = async () => ({ ctx: { id: globalThis.__threadHeadersBench.userId, role: 'user' } })
export const authenticate = async () => ({ id: globalThis.__threadHeadersBench.userId, role: 'user' })`,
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
const listRoute = await import(pathToFileURL(join(ROOT, 'app/api/messages/route.ts')).href)
const readRoute = await import(pathToFileURL(join(ROOT, 'app/api/messages/[id]/route.ts')).href)
const threadRoute = await import(pathToFileURL(join(ROOT, 'app/api/messages/thread/route.ts')).href)

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const sql = async (text, values = []) => (await pool.query(text, values)).rows
const tag = crypto.randomBytes(4).toString('hex')
const FOLDER = 'INBOX'
const SUBJECT = 'Mondial Relay dispute 4521'
const ROOT_ID = '<root@bench.invalid>'
const REPLY_ID = '<reply-1@bench.invalid>'
const REPLY2_ID = '<reply-2@bench.invalid>'
// What each uid must answer, on every route: the shape `POST /api/messages/send` accepts.
const WANT = {
  1: { messageId: ROOT_ID, inReplyTo: null, references: null },
  2: { messageId: REPLY_ID, inReplyTo: ROOT_ID, references: ROOT_ID },
  3: { messageId: REPLY2_ID, inReplyTo: REPLY_ID, references: `${ROOT_ID} ${REPLY_ID}` },
}
const threading = m => ({ messageId: m.messageId, inReplyTo: m.inReplyTo, references: m.references })
/** `null` must be IN the JSON: a key the serializer dropped reads as "unknown", not "absent header". */
const carriesBoth = m => 'inReplyTo' in m && 'references' in m
const headers = { 'x-forwarded-host': 'bench.invalid', 'x-forwarded-proto': 'https' }
const commandsOf = connection => connection.lines.map(l => l.replace(/^\S+ /, ''))

const imap = await startFakeImap({ folders: { [FOLDER]: { messages: [] } } })
const inbox = imap.folders[FOLDER]
inbox.messages.push(imap.message({ uid: 1, subject: SUBJECT, messageId: ROOT_ID, date: '2026-12-20T09:00:00Z' }))
inbox.messages.push(imap.message({
  uid: 2, subject: `Re: ${SUBJECT}`, messageId: REPLY_ID, inReplyTo: ROOT_ID, date: '2026-12-21T09:00:00Z',
  headers: { references: ROOT_ID },
}))
inbox.messages.push(imap.message({
  uid: 3, subject: `RE: ${SUBJECT}`, messageId: REPLY2_ID, inReplyTo: REPLY_ID, date: '2026-12-22T09:00:00Z',
  // Folded as a real server hands it over: CRLF then whitespace before the second id.
  headers: { references: `${ROOT_ID}\r\n ${REPLY_ID}` },
}))
inbox.uidNext = 4

let userId = null
try {
  ;[{ id: userId }] = await sql(
    `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, 'user') RETURNING id`,
    [`bench-r1-${tag}@bench.invalid`, 'bench thread headers', await bcrypt.hash(crypto.randomBytes(12).toString('hex'), 10)]
  )
  bench.userId = userId
  const [account] = await sql(
    `INSERT INTO email_accounts (user_id, name, email, imap_host, imap_port, imap_secure,
       smtp_host, smtp_port, smtp_secure, username, password_encrypted)
     VALUES ($1,$2,$3,'127.0.0.1',$4,false,'smtp.bench.invalid',587,false,$5,$6) RETURNING id`,
    [userId, `r1-${tag}`, `r1-${tag}@bench.invalid`, imap.port, imap.user, encrypt(imap.pass)]
  )

  console.log('A. the list carries both fields, from the same fetch')
  {
    const before = imap.connections.length
    const res = await listRoute.GET(new Request(`http://127.0.0.1/api/messages?account=${account.id}&folder=${FOLDER}`, { headers }))
    const body = await res.json()
    check('GET /api/messages is 200 with 3 messages', res.status === 200 && body.messages?.length === 3, `got ${res.status} ${JSON.stringify(body).slice(0, 200)}`)
    for (const m of body.messages ?? []) {
      check(`uid ${m.uid}: ${JSON.stringify(WANT[m.uid])}`, carriesBoth(m) && same(threading(m), WANT[m.uid]), JSON.stringify(threading(m)))
    }
    const fetches = imap.connections.slice(before).flatMap(c => commandsOf(c).filter(l => /^UID FETCH|^FETCH/.test(l)))
    check('the request connection sent ONE fetch', fetches.length === 1, fetches.join(' | '))
    check('and asked `references` in the SAME header section as list-unsubscribe / x-priority',
      /HEADER\.FIELDS \([^)]*list-unsubscribe[^)]*references[^)]*\)/i.test(fetches[0] ?? ''), fetches[0])
  }

  console.log('B. a read message carries both fields, from its parsed source')
  for (const uid of ['1', '3']) {
    const res = await readRoute.GET(new Request(`http://127.0.0.1/api/messages/${uid}?account=${account.id}&folder=${FOLDER}`, { headers }), { params: { id: uid } })
    const m = await res.json()
    check(`GET /api/messages/${uid} is 200`, res.status === 200, `got ${res.status} ${JSON.stringify(m).slice(0, 200)}`)
    check(`uid ${uid}: ${JSON.stringify(WANT[uid])}`, carriesBoth(m) && same(threading(m), WANT[uid]), JSON.stringify(threading(m)))
  }

  console.log('C. the thread carries both fields on each message, oldest first')
  {
    const res = await threadRoute.GET(new Request(`http://127.0.0.1/api/messages/thread?account=${account.id}&folder=${FOLDER}&subject=${encodeURIComponent(`Re: ${SUBJECT}`)}`, { headers }))
    const body = await res.json()
    check('GET /api/messages/thread is 200 with the 3 messages, oldest first', res.status === 200 && same(body.messages?.map(m => m.uid), ['1', '2', '3']),
      `got ${res.status} ${JSON.stringify(body.messages?.map(m => m.uid))}`)
    for (const m of body.messages ?? []) {
      check(`uid ${m.uid}: ${JSON.stringify(WANT[m.uid])}`, carriesBoth(m) && same(threading(m), WANT[m.uid]), JSON.stringify(threading(m)))
    }
  }
} finally {
  if (userId) await sql('DELETE FROM users WHERE id = $1', [userId])
  await pool.end()
  await imap.close()
}

if (failures.length) { console.error(`\n${failures.length} failure(s)`); process.exit(1) }
console.log('\nOK — read, list and thread answer inReplyTo / references in the shape the send route accepts')
