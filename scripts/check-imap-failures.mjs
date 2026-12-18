#!/usr/bin/env node
/**
 * Bench of lot B3: a failure of the MAIL SERVER is answered as a 502 that says
 * what failed and where, never as an opaque 500 — and a folder the caller named
 * that the server does not have is refused in 422 like any other caller mistake.
 *
 * The real route handlers run with authentication and the database replaced by
 * stubs, against the REAL `lib/imap` talking to a fake IMAP server on localhost
 * (`scripts/lib/fake-imap.mjs`): a refused LOGIN, a SELECT of an absent folder, a
 * refused connection, a connection the server drops mid-session. Measured in
 * production before this lot (GOAL.md): 471 `IMAP error: Command failed` in six
 * hours, every one a `500 { error: String(err) }` naming neither mailbox nor folder.
 *
 *   A. a healthy mailbox answers 200 (the bench reaches the server — a 502 below is
 *      not a bench artifact);
 *   B. per route: credentials refused → `502 imap_auth_failed`; the body carries the
 *      mailbox (id + address), the folder and a `docs` link; the server log names
 *      mailbox and folder;
 *   C. a folder NAMED by the caller that the server does not have → `422
 *      imap_folder_not_found` on `folder`, the message names the folder; the same
 *      folder absent when the route fell back to the default → 502;
 *   D. the server refuses the connection, or drops it after login → `502 imap_unavailable`;
 *   E. an error that is not the mail server's keeps its 500;
 *   F. the Errors section of `docs/API.md` names every 502 code.
 *
 *   node --experimental-strip-types --no-warnings scripts/check-imap-failures.mjs
 */
import './alias-resolver.mjs'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, relative } from 'node:path'
import { startFakeImap } from './lib/fake-imap.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
process.env.ENCRYPTION_KEY ??= '00'.repeat(32)
const failures = []
const check = (label, ok, detail = '') => {
  if (ok) { console.log(`  ok   ${label}`); return }
  // Not console.error: the bench captures that one to read the routes' own log lines.
  process.stderr.write(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}\n`)
  failures.push(label)
}

// ---- the mail servers -----------------------------------------------------------------
const imap = await startFakeImap({ folders: { INBOX: {} } })
imap.append('INBOX', imap.message({ uid: 1, subject: 'bench', flags: [] }))
/** Greets, accepts LOGIN, then drops the socket on SELECT: a connection lost mid-session. */
const dropper = createServer(socket => {
  socket.on('error', () => {})
  socket.write('* OK ready\r\n')
  socket.on('data', chunk => {
    for (const line of chunk.toString().split('\r\n').filter(Boolean)) {
      const tag = line.split(' ')[0]
      if (/ CAPABILITY/i.test(line)) socket.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK\r\n`)
      else if (/ (SELECT|EXAMINE) /i.test(line)) socket.destroy()
      else socket.write(`${tag} OK\r\n`)
    }
  })
})
await new Promise(resolve => dropper.listen(0, '127.0.0.1', resolve))
const closed = createServer()
await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve))
const closedPort = closed.address().port
await new Promise(resolve => closed.close(resolve))

// ---- stubs: auth and database; `lib/imap` is REAL -----------------------------------------
const { encrypt } = await import(pathToFileURL(join(ROOT, 'lib/encrypt.ts')).href)
const account = (port, pass) => ({
  id: '11111111-1111-4111-8111-111111111111', email: 'bench-mailbox@bench.invalid', user_id: 'user-bench',
  imap_host: '127.0.0.1', imap_port: port, imap_secure: false, username: imap.user, password_encrypted: encrypt(pass),
  prompt_guard: false, oauth_provider: null, oauth_access_token: null, oauth_refresh_token: null, oauth_expires_at: null,
  is_default: true, permissions: { send: true, delete: true, organize: true, manageRules: true, manageSignatures: true }, isOwner: true,
})
const bench = { account: account(imap.port, imap.pass), accessThrows: false, log: [] }
globalThis.__imapBench = bench
const stub = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true })
const STUBS = {
  'lib/apiAuth': `export const authorize = async () => ({ ctx: { id: 'user-bench', role: 'user' } })
export const authenticate = async () => ({ id: 'user-bench', role: 'user' })`,
  'lib/db': `export const query = async () => []
export const transaction = async () => []
export const trigramAvailable = async () => false`,
  'lib/accountAccess': `const b = globalThis.__imapBench
export const getAccessibleAccount = async () => { if (b.accessThrows) throw new Error('relation "email_accounts" does not exist'); return b.account }
export const listAccessibleAccounts = async () => [b.account]
export const ACCESSIBLE_ACCOUNT_IDS = '(SELECT NULL)'`,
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
const realError = console.error
console.error = (...args) => { bench.log.push(args.map(String).join(' ')) }

const route = async file => import(pathToFileURL(join(ROOT, 'app/api', file, 'route.ts')).href)
const messages = await route('messages')
const message = await route('messages/[id]')
const attachment = await route('messages/[id]/attachment/[partId]')
const search = await route('messages/search')
const thread = await route('messages/thread')
const folders = await route('folders')
const { DOC_ANCHORS } = await import(pathToFileURL(join(ROOT, 'lib/apiInput.ts')).href)

const UUID = bench.account.id
const EMAIL = bench.account.email
const ORIGIN = 'https://bench.invalid'
const DOCS = `${ORIGIN}/api/docs${DOC_ANCHORS.errors}`
const call = async (handler, path, { method = 'GET', params } = {}) => {
  bench.log.length = 0
  const req = new Request(`http://127.0.0.1${path}`, {
    method, headers: { 'x-forwarded-host': 'bench.invalid', 'x-forwarded-proto': 'https' },
    ...(method === 'PATCH' ? { body: '{"isRead":true}' } : {}),
  })
  const res = await handler(req, { params })
  let body = null
  try { body = await res.json() } catch { /* binary or empty */ }
  return { status: res.status, body, log: [...bench.log] }
}
const ROUTES = [
  ['GET /api/messages', r => call(messages.GET, `/api/messages?account=${UUID}${r.folder}`)],
  ['GET /api/messages/[id]', r => call(message.GET, `/api/messages/1?account=${UUID}${r.folder}`, { params: { id: '1' } })],
  ['PATCH /api/messages/[id]', r => call(message.PATCH, `/api/messages/1?account=${UUID}${r.folder}`, { method: 'PATCH', params: { id: '1' } })],
  ['DELETE /api/messages/[id]', r => call(message.DELETE, `/api/messages/1?account=${UUID}${r.folder}`, { method: 'DELETE', params: { id: '1' } })],
  ['GET /api/messages/[id]/attachment', r => call(attachment.GET, `/api/messages/1/attachment/1?account=${UUID}${r.folder}`, { params: { id: '1', partId: '1' } })],
  ['GET /api/messages/search', r => call(search.GET, `/api/messages/search?account=${UUID}&q=bench${r.folder}`)],
  ['GET /api/messages/thread', r => call(thread.GET, `/api/messages/thread?account=${UUID}&subject=bench${r.folder}`)],
]
const noFolder = { folder: '' }
const named = { folder: '&folder=Nope' }

const expect502 = (label, r, code, folder) => {
  const b = r.body ?? {}
  check(`${label}: 502 ${code}`, r.status === 502 && b.code === code, `got ${r.status} ${JSON.stringify(b)}`)
  check(`${label}: body names the mailbox and the folder`,
    b.account?.id === UUID && b.account?.email === EMAIL && b.folder === folder, `got ${JSON.stringify(b)}`)
  check(`${label}: docs link is ${DOCS}`, b.docs === DOCS, `got ${b.docs}`)
  check(`${label}: server log names the mailbox and the folder`,
    r.log.some(l => l.includes(code) && l.includes(EMAIL) && l.includes(UUID) && l.includes(`folder ${folder}`)),
    `log: ${r.log.join(' | ') || '(nothing)'}`)
}

// ---- A. the healthy mailbox answers ------------------------------------------------------------
{
  const r = await call(messages.GET, `/api/messages?account=${UUID}`)
  check('healthy mailbox: GET /api/messages answers 200 with the message', r.status === 200 && r.body?.total === 1, `got ${r.status} ${JSON.stringify(r.body)}`)
  const f = await call(folders.GET, `/api/folders?account=${UUID}`)
  check('healthy mailbox: GET /api/folders answers 200', f.status === 200, `got ${f.status} ${JSON.stringify(f.body)}`)
}

// ---- B. credentials refused -------------------------------------------------------------------
bench.account = account(imap.port, 'not-the-bench-password')
for (const [label, go] of ROUTES) expect502(`${label}, credentials refused`, await go(noFolder), 'imap_auth_failed', 'INBOX')
expect502('GET /api/folders, credentials refused', await call(folders.GET, `/api/folders?account=${UUID}`), 'imap_auth_failed', 'INBOX')
bench.account = account(imap.port, imap.pass)

// ---- C. a folder the server does not have -------------------------------------------------------
for (const [label, go] of ROUTES) {
  const r = await go(named)
  const b = r.body ?? {}
  check(`${label}, folder Nope named by the caller: 422 imap_folder_not_found on folder`,
    r.status === 422 && b.code === 'imap_folder_not_found' && b.field === 'folder', `got ${r.status} ${JSON.stringify(b)}`)
  check(`${label}, folder Nope: message names the folder and the mailbox`,
    String(b.error ?? '').includes('`Nope`') && String(b.error ?? '').includes(EMAIL), `got ${JSON.stringify(b.error)}`)
  check(`${label}, folder Nope: docs link lands on the route`, typeof b.docs === 'string' && b.docs.startsWith(`${ORIGIN}/api/docs#`), `got ${b.docs}`)
}
imap.removeFolder('INBOX')
expect502('GET /api/messages, default folder absent on the server', await call(messages.GET, `/api/messages?account=${UUID}`), 'imap_folder_not_found', 'INBOX')
imap.addFolder('INBOX')

// ---- D. the connection ------------------------------------------------------------------------
bench.account = account(closedPort, imap.pass)
expect502('GET /api/messages, connection refused', await call(messages.GET, `/api/messages?account=${UUID}&folder=INBOX`), 'imap_unavailable', 'INBOX')
expect502('GET /api/folders, connection refused', await call(folders.GET, `/api/folders?account=${UUID}`), 'imap_unavailable', 'INBOX')
bench.account = account(dropper.address().port, imap.pass)
expect502('GET /api/messages/[id], connection dropped after login', await call(message.GET, `/api/messages/1?account=${UUID}`, { params: { id: '1' } }), 'imap_unavailable', 'INBOX')
bench.account = account(imap.port, imap.pass)

// ---- E. not the mail server's error -------------------------------------------------------------
bench.accessThrows = true
{
  const r = await call(messages.GET, `/api/messages?account=${UUID}`)
  check('a database error keeps its 500 { error }', r.status === 500 && typeof r.body?.error === 'string' && !r.body.code, `got ${r.status} ${JSON.stringify(r.body)}`)
}
bench.accessThrows = false

// ---- F. the codes are documented ---------------------------------------------------------------
const doc = readFileSync(join(ROOT, 'docs/API.md'), 'utf8')
const errors = doc.slice(doc.indexOf('\n## Errors'), doc.indexOf('\n## ', doc.indexOf('\n## Errors') + 1))
for (const code of ['imap_auth_failed', 'imap_folder_not_found', 'imap_unavailable', 'imap_command_failed']) {
  check(`docs Errors section names \`${code}\``, errors.includes(`\`${code}\``))
}

console.error = realError
await imap.close()
dropper.close()
if (failures.length) { process.stderr.write(`${failures.length} failure(s)\n`); process.exit(1) }
console.log('OK — a mail-server failure is a 502 that names the mailbox and the folder; a folder the caller named is a 422')
process.exit(0)
