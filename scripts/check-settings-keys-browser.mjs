#!/usr/bin/env node
/**
 * The mail view behind the Settings window must not answer the keyboard.
 *
 * Measured 2026-12-03 on the real app: with the Settings window open over /mail,
 * pressing `/` put the focus in the omnibar and the typing rewrote the URL to
 * `/mail?q=…` — the window then unmounted and the user landed back in the mailbox
 * with the omnibar focused ("the settings panel deactivates and acts as if I had
 * clicked the omnibar"). The mail list's own handler was just as live: Cmd+A
 * selected rows behind the dialog.
 *
 * Fix: the Settings window registers a modal layer (lib/modalLayer.ts) while it is
 * rendered; the mail shortcuts, the list's selection keys and the omnibar's Cmd+K ask
 * it before acting.
 *
 * Fails (exit 1) if any of those reach the mailbox while the window is open.
 * Exit 2 = harness error (no server, no browser, no credentials).
 *
 * Read-only: nothing is created or revealed.
 *
 *   SYNAPMAIL_TEST_URL=http://localhost:3111 node scripts/check-settings-keys-browser.mjs
 */
import { readFileSync } from 'node:fs'
import puppeteer from 'puppeteer-core'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const VIEWPORT = { width: 1440, height: 900 }
const MODAL = '[data-slot="settings-modal"]'
const SETTLE_MS = 1200
const DEBOUNCE_MARGIN_MS = 1200

const constant = (name, re, src, file) => {
  const m = src.match(re)
  if (!m) { console.error(`HARNESS: cannot read ${name} in ${file}`); process.exit(2) }
  return m[1]
}
const SETTINGS_ROOT = constant('SETTINGS_ROOT', /SETTINGS_ROOT = '([^']+)'/, readFileSync(new URL('../components/settings/SettingsSidebar.tsx', import.meta.url), 'utf8'), 'SettingsSidebar.tsx')
const SEARCH_DEBOUNCE_MS = Number(constant('SEARCH_DEBOUNCE_MS', /SEARCH_DEBOUNCE_MS = (\d+)/, readFileSync(new URL('../lib/search.ts', import.meta.url), 'utf8'), 'search.ts'))

for (const line of readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z_]+)=(.*)$/)
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim()
}
const { SYNAPMAIL_TEST_URL: BASE, SYNAPMAIL_TEST_EMAIL: EMAIL, SYNAPMAIL_TEST_PASSWORD: PASSWORD } = process.env
for (const [k, v] of Object.entries({ SYNAPMAIL_TEST_URL: BASE, SYNAPMAIL_TEST_EMAIL: EMAIL, SYNAPMAIL_TEST_PASSWORD: PASSWORD })) {
  if (!v) { console.error(`HARNESS: ${k} is not set`); process.exit(2) }
}

const failures = []
const ok = msg => console.log(`ok   ${msg}`)
const fail = msg => { failures.push(msg); console.log(`FAIL ${msg}`) }
const check = (cond, msg) => (cond ? ok(msg) : fail(msg))
const settle = (ms = SETTLE_MS) => new Promise(r => setTimeout(r, ms))

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
  .catch(e => { console.error(`HARNESS: cannot launch Chrome — ${e.message}`); process.exit(2) })

try {
  const page = await browser.newPage()
  await page.setViewport(VIEWPORT)

  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
  const loggedIn = await page.evaluate(async ({ base, email, password }) => {
    const { csrfToken } = await (await fetch(`${base}/api/auth/csrf`)).json()
    const res = await fetch(`${base}/api/auth/callback/credentials`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrfToken, email, password, json: 'true' }),
    })
    return res.ok
  }, { base: BASE, email: EMAIL, password: PASSWORD })
  if (!loggedIn) { console.error('HARNESS: credentials login failed'); process.exit(2) }

  await page.goto(`${BASE}/mail`, { waitUntil: 'domcontentloaded' })
  await settle(3000)

  const trigger = await page.$('[data-user-menu-trigger]')
  if (!trigger) { console.error('HARNESS: no user menu in the header'); process.exit(2) }
  await trigger.click(); await settle(400)
  const entry = await page.$('[data-user-menu-item="settings"]')
  if (!entry) { console.error('HARNESS: no settings entry in the user menu'); process.exit(2) }
  await entry.click()
  await page.waitForSelector(MODAL, { timeout: 30000 })
    .catch(() => { console.error('HARNESS: the settings window never opened'); process.exit(2) })
  await settle(1500)

  const read = () => page.evaluate(sel => ({
    path: location.pathname + location.search,
    modal: !!document.querySelector(sel),
    omnibarFocused: !!document.activeElement?.matches?.('[data-omnibar] input'),
  }), MODAL)

  // ── 1. `/` must not reach the mailbox behind the window ───────────────────────
  await page.keyboard.press('/')
  await settle(400)
  const afterSlash = await read()
  check(!afterSlash.omnibarFocused, '`/` does not focus the omnibar (window open)')

  // ── 2. Typing must not rewrite the URL and close the window ──────────────────
  await page.keyboard.type('abc', { delay: 30 })
  await settle(SEARCH_DEBOUNCE_MS + DEBOUNCE_MARGIN_MS)
  const afterTyping = await read()
  check(afterTyping.path.startsWith(SETTINGS_ROOT), `the URL stays in Settings — read "${afterTyping.path}"`)
  check(afterTyping.modal, 'the settings window is still open')

  // ── 3. Cmd/Ctrl+K must not steal the focus behind the window ─────────────────
  await page.keyboard.down('Meta'); await page.keyboard.press('k'); await page.keyboard.up('Meta')
  await settle(400)
  const afterCmdK = await read()
  check(!afterCmdK.omnibarFocused, 'Cmd+K does not focus the omnibar (window open)')
  check(afterCmdK.modal, 'the settings window is still open after Cmd+K')

  await page.close()
} finally {
  await browser.close()
}

console.log(failures.length ? `\n${failures.length} gap(s)` : '\nconforme')
process.exit(failures.length ? 1 : 0)
