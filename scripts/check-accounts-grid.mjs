#!/usr/bin/env node
/**
 * Measures Settings → Accounts as RENDERED in Chrome: the owned mailboxes (and the
 * shares received) lay out in ONE column on a narrow screen and in TWO — never more —
 * as soon as two cards fit, whether the page is full-screen or inside the settings
 * window opened from /mail. A deployed sharing panel stays under ITS card, in ITS
 * column, overlapping nothing; nothing scrolls sideways; both themes keep the cards
 * distinguishable from the page.
 *
 * Needs a running instance (`SYNAPMAIL_TEST_URL`), its database (`DATABASE_URL`) and
 * Chrome. The bench writes its own rows (two throwaway users, owned mailboxes on
 * `.invalid` hosts — never an IMAP connection — and two active shares) and removes
 * them in its `finally`. Screenshots (light + dark, 1440 px) go to the scratch disk
 * when it is mounted.
 *
 * Negative control — proves the bench sees the defect it exists for:
 *   node --experimental-strip-types scripts/check-accounts-grid.mjs --break=one-column
 *
 *   node --experimental-strip-types scripts/check-accounts-grid.mjs
 */
import crypto from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import pg from 'pg'
import bcrypt from 'bcryptjs'
import puppeteer from 'puppeteer-core'
import { THEME_COOKIE } from '../lib/theme.ts'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const SETTLE_MS = 15000
const OWNED = 4
const RECEIVED = 2
/** Two columns need two cards of the grid's minimum width; the 20rem minimum lives in AccountsClient. */
const CARD_MIN_PX = 320
const SHOTS_DIR = '/Volumes/SCRATCH/tmp/accounts-grid'
const PAGE = '/settings/accounts'
const ROW = '[data-account-row]'
const RECEIVED_ROW = '[data-received-share]'
const MODAL = '[data-slot="settings-modal"]'

const BREAKAGES = { 'one-column': 'a grid collapsed to a single column at 1440 px goes unnoticed' }
const BREAK = process.argv.find(a => a.startsWith('--break='))?.slice('--break='.length) ?? null
if (BREAK && !BREAKAGES[BREAK]) {
  console.error(`HARNESS: --break=${BREAK} is not one of ${Object.keys(BREAKAGES).join(', ')}`)
  process.exit(1)
}

for (const file of ['../.env', '../.env.local']) {
  const path = new URL(file, import.meta.url)
  if (!existsSync(path)) continue
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim()
  }
}
const { SYNAPMAIL_TEST_URL: BASE, DATABASE_URL: DB_URL } = process.env
const harness = msg => { console.error(`HARNESS: ${msg}`); process.exit(2) }
for (const [k, v] of Object.entries({ SYNAPMAIL_TEST_URL: BASE, DATABASE_URL: DB_URL })) if (!v) harness(`${k} is not set`)
if (!existsSync(CHROME)) harness(`Chrome not found at ${CHROME}`)

let failures = 0
const check = (label, ok, detail = '') => {
  if (ok) { console.log(`  ok   ${label}`); return }
  console.error(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`)
  failures++
}
const distinct = values => [...new Set(values.map(Math.round))].sort((a, b) => a - b)

/**
 * Rects of the cards under `scope` (the card box sits `cardHops` parents above each matched
 * element), the inner width of the grid holding them (`gridHops` parents above a card), and
 * the horizontal overflow of the page and of the settings box.
 */
const measure = (page, scope, [selector, cardHops, gridHops]) => page.evaluate(({ scope, selector, cardHops, gridHops }) => {
  const root = scope ? document.querySelector(scope) : document
  const up = (el, n) => { for (let i = 0; i < n; i++) el = el.parentElement; return el }
  const rect = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width } }
  const settings = root.querySelector('[data-settings-page]')
  const cards = [...root.querySelectorAll(selector)].map(el => up(el, cardHops))
  return {
    cards: cards.map(rect),
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    boxOverflow: settings ? settings.scrollWidth - settings.clientWidth : null,
    available: up(cards[0], gridHops).clientWidth,
  }
}, { scope, selector, cardHops, gridHops })
/** `[data-account-row]` is the row inside the card: card = 1 up, grid item then grid = 2 more. */
const OWNED_CARDS = [ROW, 1, 2]
/** `[data-received-share]` is the card itself, a direct child of its grid. */
const RECEIVED_CARDS = [RECEIVED_ROW, 0, 1]
const GAP_PX = 10

const waitForRows = (page, scope, selector, n) =>
  page.waitForFunction((sel, n) => document.querySelectorAll(sel).length === n, { timeout: SETTLE_MS }, `${scope} ${selector}`.trim(), n)

const pool = new pg.Pool({ connectionString: DB_URL })
const created = { users: [], accounts: [], shares: [] }
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] })
try {
  const tag = crypto.randomBytes(4).toString('hex')
  const password = crypto.randomBytes(12).toString('hex')
  const newUser = async label => {
    const { rows } = await pool.query(
      `INSERT INTO users (email, name, password_hash, role, status) VALUES ($1, $2, $3, 'user', 'active') RETURNING id`,
      [`bench-grid-${label}-${tag}@bench.invalid`, `bench grid ${label} ${tag}`, await bcrypt.hash(password, 4)])
    created.users.push(rows[0].id)
    return rows[0].id
  }
  const newAccount = async (userId, label) => {
    const { rows } = await pool.query(
      `INSERT INTO email_accounts (user_id, name, email, imap_host, imap_port, imap_secure,
         smtp_host, smtp_port, smtp_secure, username, password_encrypted)
       VALUES ($1, $2, $3, 'imap.bench.invalid', 993, true, 'smtp.bench.invalid', 587, false, $3, 'bench-not-a-real-secret')
       RETURNING id`,
      [userId, `grid bench ${label}`, `bench-grid-${label}-${tag}@bench.invalid`])
    created.accounts.push(rows[0].id)
    return rows[0].id
  }
  const me = await newUser('me')
  const owner = await newUser('owner')
  for (let i = 0; i < OWNED; i++) await newAccount(me, `owned-${i}`)
  for (let i = 0; i < RECEIVED; i++) {
    const accountId = await newAccount(owner, `shared-${i}`)
    const { rows } = await pool.query(
      `INSERT INTO account_shares (account_id, invited_by, invitee_user_id, status, accepted_at)
       VALUES ($1, $2, $3, 'active', NOW()) RETURNING id`, [accountId, owner, me])
    created.shares.push(rows[0].id)
  }

  const page = await browser.newPage()
  await page.setViewport({ width: 1440, height: 900 })
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle2' })
  const loggedIn = await page.evaluate(async ({ base, email, password }) => {
    const { csrfToken } = await (await fetch(`${base}/api/auth/csrf`)).json()
    const res = await fetch(`${base}/api/auth/callback/credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrfToken, email, password, json: 'true' }),
    })
    return res.ok
  }, { base: BASE, email: `bench-grid-me-${tag}@bench.invalid`, password })
  if (!loggedIn) harness('credentials login failed for the throwaway user')
  if (BREAK === 'one-column') {
    await page.evaluateOnNewDocument(() => {
      document.addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style')
        style.textContent = '[data-settings-page] div:has(> div > div > [data-account-row]), [data-settings-page] div:has(> [data-received-share]) { grid-template-columns: 1fr !important }'
        document.head.append(style)
      })
    })
  }

  // ---- F. full page, three widths ----
  const expectedColumns = width => (width >= 2 * CARD_MIN_PX + GAP_PX ? 2 : 1)
  for (const width of [1440, 1920, 390]) {
    await page.setViewport({ width, height: 900 })
    await page.goto(`${BASE}${PAGE}`, { waitUntil: 'networkidle2' })
    await waitForRows(page, '', ROW, OWNED)
    await waitForRows(page, '', RECEIVED_ROW, RECEIVED)
    const m = await measure(page, null, OWNED_CARDS)
    const lefts = distinct(m.cards.map(c => c.left))
    const want = width === 390 ? 1 : 2
    console.log(`  · ${width} px: grid ${m.available} px, card lefts ${lefts.join(' / ')}, widths ${distinct(m.cards.map(c => c.width)).join(' / ')}`)
    check(`F1 ${width} px: the owned cards sit in ${want} column(s) (${expectedColumns(m.available)} fit in ${m.available} px)`,
      lefts.length === want && want === expectedColumns(m.available), `lefts ${lefts.join(', ')}`)
    check(`F2 ${width} px: every card is at least ${CARD_MIN_PX} px wide and, in two columns, no wider than half the grid`,
      m.cards.every(c => c.width >= Math.min(CARD_MIN_PX, m.available) - 1 && (want === 1 || c.width <= (m.available - GAP_PX) / 2 + 1)),
      m.cards.map(c => Math.round(c.width)).join(', '))
    check(`F3 ${width} px: nothing scrolls sideways (page ${m.pageOverflow} px, box ${m.boxOverflow} px)`,
      m.pageOverflow <= 0 && m.boxOverflow <= 0)
    const r = await measure(page, null, RECEIVED_CARDS)
    const receivedLefts = distinct(r.cards.map(c => c.left))
    check(`F4 ${width} px: the shares received follow the same grid (${want} column(s))`,
      receivedLefts.length === want && receivedLefts.every(l => lefts.some(o => Math.abs(o - l) <= 1)), `lefts ${receivedLefts.join(', ')} vs ${lefts.join(', ')}`)
  }

  // ---- S. a deployed sharing panel stays in its column, overlapping nothing ----
  await page.setViewport({ width: 1440, height: 900 })
  await page.goto(`${BASE}${PAGE}`, { waitUntil: 'networkidle2' })
  await waitForRows(page, '', ROW, OWNED)
  const firstId = await page.$eval(ROW, el => el.getAttribute('data-account-row'))
  await page.click(`[data-row-menu="${firstId}"]`)
  await page.waitForSelector('[data-menu-item="share"]', { timeout: SETTLE_MS })
  await page.click('[data-menu-item="share"]')
  const panelBoxes = await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('[data-account-row]')]
    const item = rows[0].parentElement.parentElement
    const panel = item.children[1]
    if (!panel || panel.getBoundingClientRect().height < 40) return null
    const rect = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } }
    return { cards: rows.map(r => rect(r.parentElement)), panel: rect(panel) }
  }, { timeout: SETTLE_MS }).then(h => h.jsonValue())
  const boxes = [...panelBoxes.cards, panelBoxes.panel]
  const overlaps = []
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const a = boxes[i], b = boxes[j]
    if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) overlaps.push([i, j])
  }
  check('S1 with the first card\'s sharing panel deployed, no two boxes (cards, panel) intersect', overlaps.length === 0, JSON.stringify(overlaps))
  check('S2 the panel spans exactly its card\'s column',
    Math.abs(panelBoxes.panel.left - panelBoxes.cards[0].left) <= 1 && panelBoxes.panel.right <= panelBoxes.cards[0].right + 1,
    `panel ${Math.round(panelBoxes.panel.left)}–${Math.round(panelBoxes.panel.right)}, card ${Math.round(panelBoxes.cards[0].left)}–${Math.round(panelBoxes.cards[0].right)}`)
  check('S3 the panel sits below its card and nothing scrolls sideways', panelBoxes.panel.top >= panelBoxes.cards[0].bottom - 1
    && (await measure(page, null, OWNED_CARDS)).pageOverflow <= 0)

  // ---- M. the settings window opened from /mail, desktop then phone ----
  for (const width of [1440, 390]) {
    await page.setViewport({ width, height: 900 })
    await page.goto(`${BASE}/mail`, { waitUntil: 'networkidle2' })
    await page.waitForSelector('[data-user-menu-trigger]', { timeout: SETTLE_MS })
    await page.evaluate(() => [...document.querySelectorAll('[data-user-menu-trigger]')].find(el => el.checkVisibility()).click())
    await page.waitForSelector('[data-user-menu-item="settings"]', { timeout: SETTLE_MS })
    await page.evaluate(() => [...document.querySelectorAll('[data-user-menu-item="settings"]')].find(el => el.checkVisibility()).click())
    await page.waitForSelector(MODAL, { timeout: SETTLE_MS })
    await page.click(`${MODAL} a[href="${PAGE}"]`)
    await waitForRows(page, MODAL, ROW, OWNED)
    const mm = await measure(page, MODAL, OWNED_CARDS)
    const modalLefts = distinct(mm.cards.map(c => c.left))
    const want = expectedColumns(mm.available)
    console.log(`  · window at ${width} px: grid ${mm.available} px, card lefts ${modalLefts.join(' / ')}, widths ${distinct(mm.cards.map(c => c.width)).join(' / ')}`)
    check(`M1 window at ${width} px: the cards sit in ${want} column(s) — what fits in ${mm.available} px`,
      modalLefts.length === want && (width === 390 ? want === 1 : want === 2), `lefts ${modalLefts.join(', ')}`)
    check(`M2 window at ${width} px: every card stays inside the viewport and nothing scrolls sideways (box ${mm.boxOverflow} px)`,
      mm.cards.every(c => c.left >= 0 && c.right <= width) && mm.boxOverflow <= 0 && mm.pageOverflow <= 0,
      mm.cards.map(c => `${Math.round(c.left)}–${Math.round(c.right)}`).join(', '))
  }

  // ---- T. both themes at 1440 px, with screenshots ----
  await page.setViewport({ width: 1440, height: 900 })
  const shots = existsSync(SHOTS_DIR) ? SHOTS_DIR : null
  if (!shots) console.log(`  · screenshots SKIPPED: ${SHOTS_DIR} is not mounted`)
  for (const theme of ['light', 'dark']) {
    // `user_settings.theme` is authoritative over the cookie (ThemeProvider), so both are set.
    const saved = await page.evaluate(async ({ base, theme }) => (await fetch(`${base}/api/settings`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ theme }) })).status, { base: BASE, theme })
    if (saved !== 200) harness(`PATCH /api/settings { theme } answered ${saved}`)
    await page.setCookie({ name: THEME_COOKIE, value: theme, url: BASE })
    await page.goto(`${BASE}${PAGE}`, { waitUntil: 'networkidle2' })
    await waitForRows(page, '', ROW, OWNED)
    const t = await page.evaluate(() => {
      const card = document.querySelector('[data-account-row]').parentElement
      const s = getComputedStyle(card)
      return {
        dark: document.documentElement.classList.contains('dark'),
        card: s.backgroundColor, border: s.borderTopColor,
        page: getComputedStyle(document.body).backgroundColor,
        text: getComputedStyle(card.querySelector('.font-medium')).color,
      }
    })
    // The light theme draws a white card on a white page: its edge is the border, hence the OR.
    check(`T1 ${theme}: the theme is applied, the text reads on the card and the card is told apart from the page (${t.card}, border ${t.border}, on ${t.page})`,
      t.dark === (theme === 'dark') && t.text !== t.card && (t.card !== t.page || t.border !== t.card))
    if (shots) {
      mkdirSync(shots, { recursive: true })
      const file = `${shots}/accounts-1440-${theme}.png`
      await page.screenshot({ path: file, fullPage: true })
      console.log(`  · screenshot ${file}`)
    }
  }
} finally {
  await browser.close()
  for (const id of created.shares) await pool.query('DELETE FROM account_shares WHERE id = $1', [id]).catch(() => {})
  for (const id of created.accounts) await pool.query('DELETE FROM email_accounts WHERE id = $1', [id]).catch(() => {})
  for (const id of created.users) await pool.query('DELETE FROM users WHERE id = $1', [id]).catch(() => {})
  await pool.end()
}

if (BREAK) {
  if (failures) { console.log(`\nnegative control (${BREAK}): ${failures} assertion(s) fell, as expected`); process.exit(0) }
  console.error(`\nSILENT NEGATIVE CONTROL: --break=${BREAK} and the bench stays green — ${BREAKAGES[BREAK]}`)
  process.exit(1)
}
if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1) }
console.log('\naccounts grid: OK')
