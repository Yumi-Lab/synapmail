#!/usr/bin/env node
/**
 * Bench of lot B2: a caller's mistake on the mail-reading routes is REFUSED in
 * 422, never turned into a 500 nor silently served something else.
 *
 * PURE: no database, no mail server, no dev server. The real route handlers are
 * loaded with their authentication, database and IMAP modules replaced by stubs
 * that RECORD every call, so the bench can require that a refusal happens before
 * any store is touched. Measured in production before this lot (GOAL.md): an
 * e-mail address as mailbox id → 500 from Postgres, `/api/messages/None` → 500
 * from IMAP, `?accountId=` → ignored, the DEFAULT mailbox served instead.
 *
 *   A. per route: a non-UUID `account`, a non-numeric uid, an unknown parameter,
 *      a non-integer page → `422 { error, code, field, docs }`, the message names
 *      the value and the accepted shape, `accountId` and a non-UUID mailbox get the
 *      gate's own refusals (`unknown_account_param`, `invalid_id`, link
 *      `#mailbox-access` — one code for a key or a session), no database nor IMAP
 *      call was made;
 *   D. the GATE itself (`accountIdFromRequest`, what a key's request crosses before
 *      the route): a non-UUID mailbox in the URL, the body or the path is refused
 *      with the SAME `invalid_id` the route raises, before any SQL — measured on
 *      staging before this: a key got `500 invalid input syntax for type uuid`
 *      where a session got the route's 422;
 *   B. the web client is never refused: every URL shape the client builds
 *      (audited in PROGRESS.md, cited by file) replays against the handlers
 *      without a 422, and the cited source still builds exactly those parameters —
 *      a parameter added on one side only fails here;
 *   C. every `docs` link lands on a heading of `docs/API.md` (GitHub slug), and the
 *      Errors section names every code.
 *
 *   node --experimental-strip-types --no-warnings scripts/check-api-refusals.mjs
 */
import './alias-resolver.mjs'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, relative } from 'node:path'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const failures = []
const check = (label, ok, detail = '') => {
  if (ok) { console.log(`  ok   ${label}`); return }
  console.error(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`)
  failures.push(label)
}

// ---- stubs: every store the routes could reach, recording its calls ------------------
const calls = []
globalThis.__refusalBench = { calls }
const stub = code => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true })
const recording = (names, body) => names.map(n =>
  `export const ${n} = async (...a) => { globalThis.__refusalBench.calls.push(${JSON.stringify(n)}); return ${body(n)} }`
).join('\n')
const ACCOUNT = {
  id: '11111111-1111-4111-8111-111111111111', email: 'bench@example.invalid', imap_host: 'imap.invalid', imap_port: 993,
  imap_secure: true, username: 'bench', password_encrypted: '', prompt_guard: false, oauth_provider: null,
  oauth_access_token: null, oauth_refresh_token: null, oauth_expires_at: null, permissions: {},
}
const STUBS = {
  'lib/apiAuth': `export const authorize = async () => ({ ctx: { id: 'user-bench', role: 'user' } })
export const authenticate = async () => ({ id: 'user-bench', role: 'user' })`,
  'lib/db': recording(['query', 'transaction'], () => '[]') + `\nexport const trigramAvailable = async () => false`,
  'lib/accountAccess': recording(['getAccessibleAccount'], () => JSON.stringify(ACCOUNT)) +
    '\n' + recording(['listAccessibleAccounts'], () => `[${JSON.stringify(ACCOUNT)}]`) +
    `\nexport const ACCESSIBLE_ACCOUNT_IDS = '(SELECT NULL)'`,
  'lib/imap': recording(['listMessages', 'searchMessages', 'getMessage', 'deleteMessage', 'markRead', 'setFlagBulk',
    'getAttachmentContent', 'listFolders', 'searchMessagesIn', 'listFolderPasses',
    'createFolder', 'renameFolder', 'deleteFolder'],
    n => n === 'listMessages' ? '{ messages: [], total: 0 }'
      : n === 'listFolderPasses' ? '{ first: [], rest: [] }'
      : n === 'searchMessagesIn' ? '{ messages: [], total: 0, fields: [], index: null }'
      : n === 'listFolders' || n === 'searchMessages' ? '[]' : 'null') +
    // The folder sweep is an async generator the route iterates: an empty one, recorded like the rest.
    `\nexport async function* searchMessagesByFolder() { globalThis.__refusalBench.calls.push('searchMessagesByFolder') }`,
  'lib/searchIndex': recording(['indexedFolders'], () => '[]'),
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

const route = async file => import(pathToFileURL(join(ROOT, 'app/api', file, 'route.ts')).href)
const messages = await route('messages')
const message = await route('messages/[id]')
const attachment = await route('messages/[id]/attachment/[partId]')
const search = await route('messages/search')
const thread = await route('messages/thread')
const folders = await route('folders')
const input = await import(pathToFileURL(join(ROOT, 'lib/apiInput.ts')).href)
const { DOC_ANCHORS, MESSAGES_PARAMS, SEARCH_PARAMS, THREAD_PARAMS, MESSAGE_PARAMS, ATTACHMENT_PARAMS, FOLDERS_PARAMS } = input
const { SEARCH_PARAM, SCOPE_PARAM, STREAM_PARAM } = await import(pathToFileURL(join(ROOT, 'lib/search.ts')).href)

const UUID = ACCOUNT.id
const ORIGIN = 'https://bench.invalid'
const call = async (handler, path, { method = 'GET', params } = {}) => {
  calls.length = 0
  const req = new Request(`http://127.0.0.1${path}`, {
    method, headers: { 'x-forwarded-host': 'bench.invalid', 'x-forwarded-proto': 'https' },
    ...(method === 'PATCH' ? { body: '{}' } : {}),
  })
  const res = await handler(req, { params })
  let body = null
  try { body = await res.json() } catch { /* binary or empty */ }
  return { status: res.status, body, calls: [...calls] }
}

// ---- A. refusals ------------------------------------------------------------------------
const expectRefusal = (label, r, { code, field, anchor, mentions = [] }) => {
  const b = r.body ?? {}
  const docs = `${ORIGIN}/api/docs${DOC_ANCHORS[anchor]}`
  check(`${label}: 422 ${code} on ${field}`,
    r.status === 422 && b.code === code && b.field === field,
    `got ${r.status} ${JSON.stringify(b)}`)
  check(`${label}: docs link is ${docs}`, b.docs === docs, `got ${b.docs}`)
  for (const m of mentions) check(`${label}: message names ${m}`, String(b.error ?? '').includes(m), `got ${JSON.stringify(b.error)}`)
  check(`${label}: refused before any database or IMAP call`, r.calls.length === 0, `calls: ${r.calls.join(', ')}`)
}

const BAD_ID = 'someone@example.invalid'
expectRefusal('GET /api/messages, e-mail as account', await call(messages.GET, `/api/messages?account=${encodeURIComponent(BAD_ID)}`),
  { code: 'invalid_id', field: 'account', anchor: 'mailboxAccess', mentions: [BAD_ID, 'UUID'] })
expectRefusal('GET /api/messages, accountId instead of account', await call(messages.GET, `/api/messages?accountId=${UUID}`),
  { code: 'unknown_account_param', field: 'accountId', anchor: 'mailboxAccess', mentions: ['accountId', 'name the mailbox with account'] })
expectRefusal('GET /api/messages, unknown parameter', await call(messages.GET, `/api/messages?account=${UUID}&mailbox=INBOX`),
  { code: 'unknown_param', field: 'mailbox', anchor: 'messages', mentions: ['`mailbox`', MESSAGES_PARAMS.join(', ')] })
expectRefusal('GET /api/messages, page=abc', await call(messages.GET, `/api/messages?account=${UUID}&page=abc`),
  { code: 'invalid_param', field: 'page', anchor: 'messages', mentions: ['`abc`', 'positive integer'] })
expectRefusal('GET /api/messages, perPage=0', await call(messages.GET, `/api/messages?account=${UUID}&perPage=0`),
  { code: 'invalid_param', field: 'perPage', anchor: 'messages' })
expectRefusal('GET /api/messages/None', await call(message.GET, `/api/messages/None?account=${UUID}&folder=INBOX`, { params: { id: 'None' } }),
  { code: 'invalid_uid', field: 'id', anchor: 'message', mentions: ['`None`', 'IMAP uid'] })
expectRefusal('PATCH /api/messages/None', await call(message.PATCH, `/api/messages/None?account=${UUID}`, { method: 'PATCH', params: { id: 'None' } }),
  { code: 'invalid_uid', field: 'id', anchor: 'messagePatch' })
expectRefusal('DELETE /api/messages/None', await call(message.DELETE, `/api/messages/None?account=${UUID}`, { method: 'DELETE', params: { id: 'None' } }),
  { code: 'invalid_uid', field: 'id', anchor: 'messageDelete' })
expectRefusal('GET /api/messages/12, e-mail as account', await call(message.GET, `/api/messages/12?account=${BAD_ID}`, { params: { id: '12' } }),
  { code: 'invalid_id', field: 'account', anchor: 'mailboxAccess' })
expectRefusal('GET /api/messages/12/attachment/0, uid 12abc', await call(attachment.GET, `/api/messages/12abc/attachment/0?account=${UUID}`, { params: { id: '12abc', partId: '0' } }),
  { code: 'invalid_uid', field: 'id', anchor: 'attachment' })
expectRefusal('GET /api/messages/search, accountId', await call(search.GET, `/api/messages/search?q=invoice&accountId=${UUID}`),
  { code: 'unknown_account_param', field: 'accountId', anchor: 'mailboxAccess', mentions: ['name the mailbox with account'] })
expectRefusal('GET /api/messages/search, e-mail as account', await call(search.GET, `/api/messages/search?q=invoice&account=${BAD_ID}`),
  { code: 'invalid_id', field: 'account', anchor: 'mailboxAccess' })
expectRefusal('GET /api/messages/thread, unknown parameter', await call(thread.GET, `/api/messages/thread?subject=hello&account=${UUID}&page=2`),
  { code: 'unknown_param', field: 'page', anchor: 'thread' })
expectRefusal('GET /api/folders, e-mail as account', await call(folders.GET, `/api/folders?account=${BAD_ID}`),
  { code: 'invalid_id', field: 'account', anchor: 'mailboxAccess' })
expectRefusal('GET /api/folders, accountId', await call(folders.GET, `/api/folders?accountId=${UUID}`),
  { code: 'unknown_account_param', field: 'accountId', anchor: 'mailboxAccess', mentions: ['name the mailbox with account'] })

// ---- B. the web client is never refused --------------------------------------------------
// Each entry: the file that builds the URL, the expression (regex over the source) and the
// parameters it writes. `${CONST}=` tokens are resolved through the constants the client
// imports. Equality with the route's list is NOT required (the client may omit some);
// inclusion is, and the cited expression must still exist with exactly these tokens.
const CONSTS = { SEARCH_PARAM, SCOPE_PARAM, STREAM_PARAM }
const CLIENT = [
  { file: 'components/layout/MessageList.tsx', expr: /`\/api\/messages\?[^`]*`[^\n]*/, params: ['folder', 'filter', 'page', 'perPage', 'sort'], route: MESSAGES_PARAMS },
  // `${accountParam}` is spliced into the list AND both search URLs: one constant, audited once.
  { file: 'components/layout/MessageList.tsx', expr: /const accountParam = [^\n]*/, params: ['account'], route: MESSAGES_PARAMS },
  { file: 'components/settings/TagQuestionsSection.tsx', expr: /`\/api\/messages\?[^`]*`/, params: ['account', 'folder', 'perPage'], route: MESSAGES_PARAMS },
  { file: 'components/layout/MessageList.tsx', expr: /`\/api\/messages\/search\?[^`]*`\s*\+\s*\n\s*`[^`]*`/, params: ['q', 'folder', 'scope'], route: SEARCH_PARAMS },
  { file: 'components/layout/MessageList.tsx', expr: /const url = `\/api\/messages\/search\?[^`]*`\s*\+\s*\n\s*`[^`]*`/, params: ['q', 'folder', 'scope', 'stream'], route: SEARCH_PARAMS },
  { file: 'lib/mailOrigin.ts', expr: /return `\/api\/messages\/\$\{[^\n]*\n[^\n]*/, params: ['account', 'folder'], route: MESSAGE_PARAMS },
  { file: 'components/layout/ReadingPane.tsx', expr: /messageHref\(\{ accountId, folder, uid \}, `\/attachment\/[^\n]*/, params: ['inline'], route: ATTACHMENT_PARAMS },
  { file: 'components/layout/Sidebar.tsx', expr: /`\/api\/folders\?account=[^`]*`/, params: ['account'], route: FOLDERS_PARAMS },
  { file: 'components/layout/MailToolbar.tsx', expr: /`\/api\/folders\?account=[^`]*`/, params: ['account'], route: FOLDERS_PARAMS },
  { file: 'components/settings/RulesClient.tsx', expr: /`\/api\/folders\?account=[^`]*`/, params: ['account'], route: FOLDERS_PARAMS },
]
for (const c of CLIENT) {
  const src = readFileSync(join(ROOT, c.file), 'utf8')
  const m = src.match(c.expr)
  check(`${c.file}: the audited expression still exists`, !!m, `no match for ${c.expr}`)
  if (!m) continue
  const tokens = [...m[0].matchAll(/[?&](?:([A-Za-z]+)|\$\{([A-Z_]+)\})=/g)]
    .map(t => t[1] ?? CONSTS[t[2]]).filter(Boolean)
  const found = [...new Set(tokens)].sort()
  check(`${c.file}: builds exactly ${c.params.join(', ')}`, JSON.stringify(found) === JSON.stringify([...c.params].sort()), `found ${found.join(', ')}`)
  const stray = c.params.filter(p => !c.route.includes(p))
  check(`${c.file}: every parameter is one the route reads`, stray.length === 0, `not accepted: ${stray.join(', ')}`)
}
const notRefused = async (label, r) => check(`${label}: not refused (status ${r.status})`, r.status < 500 && r.status !== 422, JSON.stringify(r.body))
await notRefused('web list', await call(messages.GET, `/api/messages?folder=INBOX&filter=all&page=1&perPage=30&account=${UUID}&sort=priority`))
await notRefused('web list, tag questions', await call(messages.GET, `/api/messages?account=${UUID}&folder=INBOX&perPage=30`))
await notRefused('web search, one folder', await call(search.GET, `/api/messages/search?${SEARCH_PARAM}=invoice&folder=INBOX&${SCOPE_PARAM}=folder&account=${UUID}`))
await notRefused('web search, stream', await call(search.GET, `/api/messages/search?${SEARCH_PARAM}=invoice&folder=INBOX&${SCOPE_PARAM}=all&${STREAM_PARAM}=1&account=${UUID}`))
await notRefused('web message', await call(message.GET, `/api/messages/4242?account=${UUID}&folder=${encodeURIComponent('[Gmail]/All Mail')}`, { params: { id: '4242' } }))
await notRefused('web message PATCH', await call(message.PATCH, `/api/messages/4242?account=${UUID}&folder=INBOX`, { method: 'PATCH', params: { id: '4242' } }))
await notRefused('web message DELETE', await call(message.DELETE, `/api/messages/4242?account=${UUID}&folder=INBOX`, { method: 'DELETE', params: { id: '4242' } }))
await notRefused('web attachment inline', await call(attachment.GET, `/api/messages/4242/attachment/1?account=${UUID}&folder=INBOX&inline=true`, { params: { id: '4242', partId: '1' } }))
await notRefused('web folders', await call(folders.GET, `/api/folders?account=${UUID}`))
await notRefused('web folders, no account', await call(folders.GET, '/api/folders'))

// ---- D. the gate refuses a malformed mailbox before any SQL, like the route ---------------
const gate = await import(pathToFileURL(join(ROOT, 'lib/apiKeyAccounts.ts')).href)
const gateRefusal = async (label, req, { field, mentions = [] }) => {
  calls.length = 0
  const out = await gate.accountIdFromRequest(req)
  const refused = 'refused' in out ? out.refused : null
  check(`gate, ${label}: refused invalid_id on ${field}`, refused?.code === 'invalid_id' && refused?.field === field, `got ${JSON.stringify(out)}`)
  for (const m of mentions) check(`gate, ${label}: message names ${m}`, String(refused?.message ?? '').includes(m), `got ${JSON.stringify(refused?.message)}`)
  check(`gate, ${label}: no SQL ran with the unvalidated value`, calls.length === 0, `calls: ${calls.join(', ')}`)
  const res = refused ? gate.refuseAccountInput(req, refused) : null
  const body = res ? await res.json() : {}
  check(`gate, ${label}: 422 with docs ${ORIGIN}/api/docs${DOC_ANCHORS.mailboxAccess}`,
    res?.status === 422 && body.docs === `${ORIGIN}/api/docs${DOC_ANCHORS.mailboxAccess}`, `got ${res?.status} ${JSON.stringify(body)}`)
  return body
}
const gateHeaders = { 'x-forwarded-host': 'bench.invalid', 'x-forwarded-proto': 'https' }
const viaGate = await gateRefusal('e-mail as ?account=', new Request(`http://127.0.0.1/api/messages?account=${encodeURIComponent(BAD_ID)}`, { headers: gateHeaders }),
  { field: 'account', mentions: [BAD_ID, 'UUID'] })
const viaRoute = (await call(messages.GET, `/api/messages?account=${encodeURIComponent(BAD_ID)}`)).body
check('gate and route refuse the same way (code, field, message, docs)',
  JSON.stringify(viaGate) === JSON.stringify(viaRoute), `gate ${JSON.stringify(viaGate)}\n       route ${JSON.stringify(viaRoute)}`)
await gateRefusal('e-mail as body.accountId', new Request('http://127.0.0.1/api/messages/bulk', {
  method: 'PATCH', headers: { ...gateHeaders, 'content-type': 'application/json' }, body: JSON.stringify({ accountId: BAD_ID, uids: ['1'] }),
}), { field: 'body.accountId', mentions: [BAD_ID] })
await gateRefusal('`None` as /api/accounts/<id>', new Request('http://127.0.0.1/api/accounts/None', { method: 'PATCH', headers: gateHeaders }),
  { field: 'path', mentions: ['`None`'] })
calls.length = 0
const wellFormed = await gate.accountIdFromRequest(new Request(`http://127.0.0.1/api/messages?account=${UUID}`, { headers: gateHeaders }))
check('gate, a UUID passes as the mailbox', 'accountId' in wellFormed && wellFormed.accountId === UUID, JSON.stringify(wellFormed))

// ---- C. the links land, the codes are documented -------------------------------------------
const doc = readFileSync(join(ROOT, 'docs/API.md'), 'utf8')
const slug = h => `#${h.toLowerCase().replace(/[^\p{L}\p{N} -]/gu, '').replace(/ /g, '-')}`
const slugs = new Set(doc.split('\n').filter(l => /^#{2,4} /.test(l)).map(l => slug(l.replace(/^#+ /, ''))))
for (const [name, anchor] of Object.entries(DOC_ANCHORS)) {
  check(`docs anchor ${name} lands on a heading`, slugs.has(anchor), `${anchor} matches no heading of docs/API.md`)
}
const errors = doc.slice(doc.indexOf('\n## Errors'), doc.indexOf('\n## ', doc.indexOf('\n## Errors') + 1))
for (const code of ['invalid_id', 'invalid_uid', 'invalid_param', 'unknown_param']) {
  check(`docs Errors section names \`${code}\``, errors.includes(`\`${code}\``))
}

if (failures.length) { console.error(`${failures.length} failure(s)`); process.exit(1) }
console.log('OK — a caller\'s mistake is refused in 422 before any store, the web client is never refused')
