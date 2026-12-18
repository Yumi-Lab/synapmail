#!/usr/bin/env node
/**
 * Self-check of "Sign in with Google" (lane imap-auth, lot A4): one OAuth table for
 * Microsoft AND Google, read by the consent URL, the token exchange, the token refresh
 * and the switch that shows or hides each button.
 *
 * PURE: `fetch` is replaced by a recorder, `lib/db` by a recorder of the SQL it would
 * have run (statement + bound values, never a connection), no browser, no network. The
 * provider endpoints are never reached — the bench asserts WHICH endpoint would have
 * been reached, with WHICH form, and WHICH statement would have been written.
 *
 * Measured before this lot: `lib/imap.ts` and `lib/smtp.ts` both refreshed through
 * Microsoft's token endpoint WHATEVER `oauth_provider` said — a Google mailbox would
 * have broken after its first hour.
 *
 *   node --experimental-strip-types scripts/check-oauth-providers.mjs
 */
import './alias-resolver.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

// `next/server` has no `exports` map, so bare node needs the file's extension; the REAL
// module is used (NextResponse.redirect + its cookie jar), not a stand-in. `lib/db` is a
// recorder: every statement lands in `db.calls`, every SELECT answers `db.rows`.
const db = { calls: [], rows: [] }
globalThis.__oauthBench = db
const DB_STUB = `export const query = async (sql, values) => { globalThis.__oauthBench.calls.push({ sql, values }); return globalThis.__oauthBench.rows }`
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === 'next/server'
      ? next(pathToFileURL(join(ROOT, 'node_modules', 'next', 'server.js')).href, context)
      : specifier === './db' && context.parentURL?.includes('/lib/')
        ? { url: `data:text/javascript,${encodeURIComponent(DB_STUB)}`, shortCircuit: true }
        : next(specifier, context),
})
const ok = label => console.log(`  ok  ${label}`)

const ORIGIN = 'https://bench.invalid'
process.env.NEXT_PUBLIC_APP_URL = ORIGIN
const ENV = {
  GOOGLE_CLIENT_ID: 'google-client-id.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'google-client-secret',
  MICROSOFT_CLIENT_ID: 'microsoft-client-id',
  MICROSOFT_CLIENT_SECRET: 'microsoft-client-secret',
}
const setEnv = (vars) => { for (const k of Object.keys(ENV)) delete process.env[k]; Object.assign(process.env, vars) }

/** Every token request the code would have sent: URL + decoded form, in order. */
const sent = []
/** What the provider answers on top of the access token: a refresh_token, or nothing. */
let tokenExtras = {}
globalThis.fetch = async (url, init) => {
  const form = Object.fromEntries(new URLSearchParams(String(init?.body)))
  sent.push({ url: String(url), form })
  return new Response(JSON.stringify({ access_token: `fresh-from-${new URL(url).hostname}`, expires_in: 3600, ...tokenExtras }), { status: 200 })
}

const { OAUTH_PROVIDER_IDS, oauthStartPath } = await import('../lib/oauthProviders.ts')
const oauth = await import('../lib/oauth.ts')
const { authorizeUrl, configuredOAuthProviders, exchangeCode, freshAccessToken, isOAuthConfigured, oauthSpec, refreshAccessToken } = oauth
const { NextRequest } = await import('next/server')

// ── The consent URL: the exact parameters, nothing more ──────────────────────────────
console.log('authorizeUrl — the consent page each provider documents, with its exact parameters')
setEnv(ENV)

const google = new URL(authorizeUrl('google', 'st4te'))
assert.equal(`${google.origin}${google.pathname}`, 'https://accounts.google.com/o/oauth2/v2/auth')
assert.deepEqual(Object.fromEntries(google.searchParams), {
  client_id: ENV.GOOGLE_CLIENT_ID,
  response_type: 'code',
  redirect_uri: `${ORIGIN}/api/oauth/google/callback`,
  scope: 'openid email https://mail.google.com/',
  state: 'st4te',
  access_type: 'offline',
  prompt: 'consent',
})
ok('Google: accounts.google.com/o/oauth2/v2/auth with offline access and forced consent (a refresh token every time)')

const microsoft = new URL(authorizeUrl('microsoft', 'st4te'))
assert.equal(`${microsoft.origin}${microsoft.pathname}`, 'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize')
assert.deepEqual(Object.fromEntries(microsoft.searchParams), {
  client_id: ENV.MICROSOFT_CLIENT_ID,
  response_type: 'code',
  redirect_uri: `${ORIGIN}/api/oauth/microsoft/callback`,
  scope: 'openid email profile offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send',
  state: 'st4te',
  response_mode: 'query',
})
ok('Microsoft: unchanged — same tenant, scopes and response_mode as before this lot')

assert.equal(oauthStartPath('google'), '/api/oauth/google')
assert.equal(new URL(google.searchParams.get('redirect_uri')).pathname, `${oauthStartPath('google')}/callback`)
ok('the redirect_uri is the start path plus /callback: one spelling of the route')

// ── The refresh: dispatched by provider, never Microsoft by default ──────────────────
console.log('refreshAccessToken — the provider of the mailbox, not a hard-wired one')

sent.length = 0
const g = await refreshAccessToken('google', 'google-refresh-token')
assert.equal(sent.length, 1)
assert.equal(sent[0].url, 'https://oauth2.googleapis.com/token')
assert.deepEqual(sent[0].form, {
  client_id: ENV.GOOGLE_CLIENT_ID,
  client_secret: ENV.GOOGLE_CLIENT_SECRET,
  refresh_token: 'google-refresh-token',
  grant_type: 'refresh_token',
})
assert.equal(g.accessToken, 'fresh-from-oauth2.googleapis.com')
assert.ok(g.expiresAt > Date.now() + 3_500_000 && g.expiresAt <= Date.now() + 3_600_000, 'expiresAt follows expires_in')
ok('google → oauth2.googleapis.com/token, the refresh_token grant and nothing else')

sent.length = 0
const m = await refreshAccessToken('microsoft', 'microsoft-refresh-token')
assert.equal(sent[0].url, 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token')
assert.equal(sent[0].form.grant_type, 'refresh_token')
assert.equal(sent[0].form.refresh_token, 'microsoft-refresh-token')
assert.equal(sent[0].form.scope, microsoft.searchParams.get('scope'), 'Microsoft repeats the scopes on refresh, as before')
assert.equal(m.accessToken, 'fresh-from-login.microsoftonline.com')
ok('microsoft → login.microsoftonline.com, scopes repeated, as the code did before this lot')

sent.length = 0
await assert.rejects(refreshAccessToken('yahoo', 'x'), /Unknown OAuth provider "yahoo"/)
assert.throws(() => oauthSpec(null), /Unknown OAuth provider "null"/)
assert.equal(sent.length, 0)
ok('an unknown provider is a named error, before any request leaves')

// ── freshAccessToken: what imap.ts and smtp.ts call — ONE copy, provider-aware ─────
console.log('freshAccessToken — the single refresh both connections use')

const googleBox = { oauthProvider: 'google', oauthAccessToken: 'still-valid', oauthRefreshToken: 'rt', oauthExpiresAt: Date.now() + 3_600_000 }
sent.length = 0
assert.equal(await freshAccessToken(googleBox), 'still-valid')
assert.equal(sent.length, 0)
ok('a token valid for more than a minute is returned as is: no request')

sent.length = 0
assert.equal(await freshAccessToken({ ...googleBox, oauthExpiresAt: Date.now() + 30_000 }), 'fresh-from-oauth2.googleapis.com')
assert.equal(sent[0].url, 'https://oauth2.googleapis.com/token')
ok('a Google token expiring within a minute is renewed AT GOOGLE — the defect this lot fixes')

sent.length = 0
assert.equal(await freshAccessToken({ ...googleBox, oauthProvider: 'microsoft', oauthExpiresAt: 0 }), 'fresh-from-login.microsoftonline.com')
ok('the same call renews a Microsoft token at Microsoft')

for (const file of ['lib/imap.ts', 'lib/smtp.ts']) {
  const src = readFileSync(join(ROOT, file), 'utf8')
  assert.ok(src.includes('freshAccessToken('), `${file} must refresh through freshAccessToken()`)
  assert.ok(!/msOAuth|googleOAuth/.test(src), `${file} must not name a provider module`)
}
ok('imap.ts and smtp.ts share that one refresh; neither names a provider')


// ── The refresh token is never erased: a reply without one keeps the stored one ──────
console.log('refresh token — a token reply without refresh_token never empties the stored one')
setEnv(ENV)
const REFRESH_TOKEN_SET = /oauth_refresh_token\s*=\s*COALESCE\(\$(\d+),\s*oauth_refresh_token\)/
/** The value an UPDATE binds to oauth_refresh_token, and whether it keeps the stored one when that value is null. */
const refreshTokenWrite = call => {
  const m = REFRESH_TOKEN_SET.exec(call.sql)
  assert.ok(m, `the UPDATE must keep the stored refresh token when the reply has none:\n${call.sql}`)
  return call.values[Number(m[1]) - 1]
}

tokenExtras = {}
assert.equal((await exchangeCode('google', 'c0de')).refreshToken, null, 'no refresh_token in the reply: null, never the empty string')
tokenExtras = { refresh_token: 'rt-from-exchange' }
assert.equal((await exchangeCode('google', 'c0de')).refreshToken, 'rt-from-exchange')
ok('exchangeCode: the refresh token is what the provider sent, or null — never the empty string')

const { finishOAuth } = await import('../lib/oauthFlow.ts')
const callback = (params, cookie = 'google_oauth_state=st4te') =>
  new NextRequest(`${ORIGIN}/api/oauth/google/callback?${new URLSearchParams(params)}`, { headers: { cookie } })

db.rows = [{ id: 'box-1' }]
for (const [extras, stored] of [[{}, null], [{ refresh_token: 'rt-new' }, 'rt-new']]) {
  tokenExtras = extras
  db.calls.length = 0
  const res = await finishOAuth(callback({ state: 'st4te', code: 'c0de' }), 'user-1', 'fallback@example.invalid', 'google')
  assert.equal(new URL(res.headers.get('location')).searchParams.get('success'), 'google')
  const update = db.calls.find(c => /^\s*UPDATE email_accounts/.test(c.sql))
  assert.ok(update, 'an existing mailbox is re-tokened by an UPDATE')
  assert.equal(refreshTokenWrite(update), stored)
}
ok('re-signing into an existing mailbox: a reply without refresh_token binds null and COALESCEs onto the stored one; with one, stores it')

for (const [extras, stored] of [[{}, null], [{ refresh_token: 'rt-rotated' }, 'rt-rotated']]) {
  tokenExtras = extras
  db.calls.length = 0
  await freshAccessToken({ id: 'box-1', oauthProvider: 'microsoft', oauthAccessToken: 'old', oauthRefreshToken: 'rt-stored', oauthExpiresAt: 0 })
  assert.equal(db.calls.length, 1)
  assert.equal(refreshTokenWrite(db.calls[0]), stored)
}
ok('renewing: Microsoft rotates its refresh token — a rotated one is stored, a reply without one keeps the stored one')

tokenExtras = {}
for (const [params, cookie] of [
  [{ error: 'access_denied' }, 'google_oauth_state=st4te'],
  [{ state: 'wrong', code: 'c0de' }, 'google_oauth_state=st4te'],
  [{ state: 'st4te', code: 'c0de' }, 'google_oauth_state=st4te'],
]) {
  const res = await finishOAuth(callback(params, cookie), 'user-1', 'fallback@example.invalid', 'google')
  assert.equal(res.status, 307)
  assert.match(res.headers.get('set-cookie') ?? '', /google_oauth_state=;.*(Max-Age=0|Expires=Thu, 01 Jan 1970)/i,
    `the state cookie must be cleared on ${JSON.stringify(params)}`)
}
ok('the state cookie is cleared on every way out of the callback: provider error, bad state, success')

// ── The switch: no variables, no button, no route ────────────────────────────────────
console.log('configuredOAuthProviders — the switch each button and route reads')

setEnv({})
assert.deepEqual(configuredOAuthProviders(), [])
assert.equal(isOAuthConfigured('google'), false)
ok('without any client id/secret: nothing is offered')

setEnv({ GOOGLE_CLIENT_ID: ENV.GOOGLE_CLIENT_ID })
assert.equal(isOAuthConfigured('google'), false, 'an id without its secret is not a configured provider')
setEnv({ GOOGLE_CLIENT_ID: ENV.GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET: ENV.GOOGLE_CLIENT_SECRET })
assert.deepEqual(configuredOAuthProviders(), ['google'])
setEnv(ENV)
assert.deepEqual([...configuredOAuthProviders()].sort(), [...OAUTH_PROVIDER_IDS].sort())
ok('a provider is offered when BOTH its id and secret are set — each independently of the other')

// The start route without the variables: a clean refusal, with the code and the doc link.
const { startOAuth } = await import('../lib/oauthFlow.ts')
const req = () => new Request(`${ORIGIN}/api/oauth/google`)
setEnv({})
const refused = await startOAuth(req(), 'google')
assert.equal(refused.status, 404)
const body = await refused.json()
assert.equal(body.code, 'oauth_provider_not_configured')
assert.match(body.error, /GOOGLE_CLIENT_ID/)
assert.match(body.error, /GOOGLE_CLIENT_SECRET/)
assert.equal(body.docs, `${ORIGIN}/api/docs#oauth-microsoft-google`)
ok('GET /api/oauth/google without the variables: 404, a stable code, the two variable names, the doc link')

setEnv(ENV)
const started = await startOAuth(req(), 'google')
assert.equal(started.status, 307)
const location = new URL(started.headers.get('location'))
assert.equal(`${location.origin}${location.pathname}`, 'https://accounts.google.com/o/oauth2/v2/auth')
const cookie = started.headers.get('set-cookie') ?? ''
assert.match(cookie, /google_oauth_state=[0-9a-f]{32}/)
assert.match(cookie, /HttpOnly/i)
assert.equal(location.searchParams.get('state'), /google_oauth_state=([0-9a-f]{32})/.exec(cookie)[1])
ok('with the variables: a redirect to Google carrying the same state the httpOnly cookie holds')

// ── The wizard: the button is provider data, read through the served switch ─────────
console.log('AccountWizard — the Google button, only where the switch says so')
const WIZARD = readFileSync(join(ROOT, 'app', '(app)', 'settings', 'accounts', 'AccountWizard.tsx'), 'utf8')
const oauthIds = [...WIZARD.matchAll(/\boauth:\s*'(\w+)'/g)].map(m => m[1])
assert.deepEqual(oauthIds, ['google'], 'exactly one provider of the wizard offers an OAuth sign-in: Gmail → google')
assert.ok(/useOAuthProviders\(\)/.test(WIZARD), 'the wizard reads the served list of configured providers')
assert.ok(/oauthStartPath\(/.test(WIZARD), 'the button links through oauthStartPath(), not a spelled route')
assert.ok(!/provider\s*===?\s*'gmail'/.test(WIZARD), 'no `if (gmail)`: the button is provider data')
assert.ok(!/https?:\/\/[^'"\s]*google[^'"\s]*\.(?:svg|png|js|css)/i.test(WIZARD), 'no asset loaded from a Google domain')
const LOCALES_DIR = join(ROOT, 'locales')
for (const file of ['en.json', 'fr.json', 'zh.json']) {
  const accounts = JSON.parse(readFileSync(join(LOCALES_DIR, file), 'utf8')).settings.accounts
  for (const id of oauthIds) {
    assert.equal(typeof accounts.oauthSignIn?.[id], 'string', `${file}: settings.accounts.oauthSignIn.${id} is missing`)
    assert.equal(typeof accounts.oauthConnected?.[id], 'string', `${file}: settings.accounts.oauthConnected.${id} is missing`)
  }
  assert.equal(typeof accounts.oauthConnected?.microsoft, 'string', `${file}: settings.accounts.oauthConnected.microsoft is missing`)
}
ok('the sign-in and "connected" sentences exist in every locale for every provider named')

console.log('check-oauth-providers: OK')
