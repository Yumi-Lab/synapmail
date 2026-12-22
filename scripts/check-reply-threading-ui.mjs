#!/usr/bin/env node
/**
 * Bench of lot R2 (lane `reply-threading`): the web "Reply" keeps the thread.
 *
 * Measured in production (22/12/2026): `components/mail/ComposeModal.tsx` sent the IMAP uid
 * (`167869`) as `inReplyTo` — a number no mail client can thread on — and no `references`, so a
 * reply written in the interface never landed in the recipient's thread (Outlook groups on
 * `In-Reply-To` / `References`).
 *
 * Against a running instance (`SYNAPMAIL_TEST_URL`), its database (`DATABASE_URL`) and Chrome:
 * a throwaway user whose one account points at the fake IMAP server of `scripts/lib/fake-imap.mjs`
 * (loopback, two synthetic messages, deleted in `finally`; no real mailbox, credential or mail).
 * A human session opens a message whose Message-ID and References are KNOWN, presses the Reply
 * shortcut (`r`, `a` for Reply all — `hooks/useKeyboardShortcuts.ts`), then the Send button; `POST /api/messages/send` is intercepted in the browser and ABORTED (nothing leaves), and
 * its body is what is judged:
 *
 *   A. a reply to a message that has References: `inReplyTo` = the Message-ID,
 *      `references` = the source chain + " " + the Message-ID, never the uid;
 *   B. a reply to a message without References: `references` = the Message-ID alone;
 *   C. Reply all sends the same two fields.
 *
 * Red on the code before R2 (uid as inReplyTo, no references), green after — the proof is in
 * PROGRESS.md.
 *
 *   node --experimental-strip-types --no-warnings scripts/check-reply-threading-ui.mjs
 */
import './alias-resolver.mjs'
import crypto from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import bcrypt from 'bcryptjs'
import pg from 'pg'
import puppeteer from 'puppeteer-core'
import { startFakeImap } from './lib/fake-imap.mjs'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const VIEWPORT = { width: 1440, height: 900 }
const SEND_PATH = '/api/messages/send'
const FOLDER = 'INBOX'
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
for (const file of ['../.env', '../.env.local']) {
  const path = new URL(file, import.meta.url)
  if (!existsSync(path)) continue
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim()
  }
}
const { SYNAPMAIL_TEST_URL: BASE, DATABASE_URL: DB_URL } = process.env
const harness = msg => { console.error(`HARNESS: ${msg}`); process.exit(2) }
for (const [k, v] of Object.entries({ SYNAPMAIL_TEST_URL: BASE, DATABASE_URL: DB_URL, ENCRYPTION_KEY: process.env.ENCRYPTION_KEY })) if (!v) harness(`${k} is not set`)
if (!existsSync(CHROME)) harness(`Chrome not found at ${CHROME}`)

const failures = []
const check = (label, ok, detail = '') => {
  if (ok) { console.log(`  ok   ${label}`); return }
  console.error(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`)
  failures.push(label)
}

const { encrypt } = await import(pathToFileURL(join(ROOT, 'lib/encrypt.ts')).href)
const { replyThreading } = await import(pathToFileURL(join(ROOT, 'lib/replyHeaders.ts')).href)
const fr = JSON.parse(readFileSync(join(ROOT, 'locales/fr.json'), 'utf8'))
const SEND_LABEL = fr.compose.send
if (typeof SEND_LABEL !== 'string') harness('locales/fr.json compose.send is missing')
const SHORTCUT = { reply: 'r', replyAll: 'a' }

const tag = crypto.randomBytes(4).toString('hex')
const SUBJECT = `Mondial Relay dispute ${tag}`
const ROOT_ID = `<root-${tag}@bench.invalid>`
const REPLY_ID = `<reply-${tag}@bench.invalid>`
const LONE_ID = `<lone-${tag}@bench.invalid>`
// uid 2 is a reply (References known), uid 3 a message outside any thread.
const SOURCES = {
  2: { uid: '2', subject: `Re: ${SUBJECT}`, messageId: REPLY_ID, references: ROOT_ID },
  3: { uid: '3', subject: `Lone ${tag}`, messageId: LONE_ID, references: null },
}

const imap = await startFakeImap({ folders: { [FOLDER]: { messages: [] } } })
const inbox = imap.folders[FOLDER]
inbox.messages.push(imap.message({ uid: 1, subject: SUBJECT, messageId: ROOT_ID, date: '2026-12-20T09:00:00Z' }))
inbox.messages.push(imap.message({
  uid: 2, subject: SOURCES[2].subject, messageId: REPLY_ID, inReplyTo: ROOT_ID, date: '2026-12-21T09:00:00Z',
  headers: { references: ROOT_ID },
}))
inbox.messages.push(imap.message({ uid: 3, subject: SOURCES[3].subject, messageId: LONE_ID, date: '2026-12-22T09:00:00Z' }))
inbox.uidNext = 4

const pool = new pg.Pool({ connectionString: DB_URL })
const sql = async (text, values = []) => (await pool.query(text, values)).rows
let userId = null
let browser = null
try {
  const email = `bench-r2-${tag}@bench.invalid`
  const password = crypto.randomBytes(12).toString('hex')
  ;[{ id: userId }] = await sql(
    `INSERT INTO users (email, name, password_hash, role, status) VALUES ($1, $2, $3, 'user', 'active') RETURNING id`,
    [email, 'bench reply threading', await bcrypt.hash(password, 4)]
  )
  const [account] = await sql(
    `INSERT INTO email_accounts (user_id, name, email, imap_host, imap_port, imap_secure,
       smtp_host, smtp_port, smtp_secure, username, password_encrypted, is_default)
     VALUES ($1,$2,$3,'127.0.0.1',$4,false,'smtp.bench.invalid',587,false,$5,$6,true) RETURNING id`,
    [userId, `r2-${tag}`, `r2-${tag}@bench.invalid`, imap.port, imap.user, encrypt(imap.pass)]
  )
  // No undo countdown: the send request leaves on the click.
  await sql(
    `INSERT INTO user_settings (user_id, active_account_id, undo_send_delay, language) VALUES ($1, $2, 0, 'fr')`,
    [userId, account.id]
  )

  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] })
  const page = await browser.newPage()
  await page.setViewport(VIEWPORT)
  await page.setCookie({ name: 'NEXT_LOCALE', value: 'fr', url: BASE })
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle2' })
  const loggedIn = await page.evaluate(async ({ base, email, password }) => {
    const { csrfToken } = await (await fetch(`${base}/api/auth/csrf`)).json()
    const res = await fetch(`${base}/api/auth/callback/credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrfToken, email, password, json: 'true' }),
    })
    return res.ok
  }, { base: BASE, email, password })
  if (!loggedIn) harness('credentials login failed for the throwaway user')

  // The send request is caught in the browser and aborted: the body is judged, nothing is sent.
  const sent = []
  await page.setRequestInterception(true)
  page.on('request', req => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === SEND_PATH) {
      sent.push(JSON.parse(req.postData()))
      return req.abort('failed')
    }
    return req.continue()
  })

  const clickButton = async label => {
    const clicked = await page.evaluate(label => {
      const button = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === label && !b.disabled)
      if (button) button.click()
      return Boolean(button)
    }, label)
    if (!clicked) throw new Error(`no enabled button "${label}"`)
  }
  const buttonShown = label => page.evaluate(label =>
    [...document.querySelectorAll('button')].some(b => b.textContent.trim() === label), label)

  await page.goto(`${BASE}/mail?account=${account.id}&folder=${FOLDER}`, { waitUntil: 'networkidle2' })

  const replyThrough = async (uid, kind) => {
    const before = sent.length
    // The same path a notification click takes: open THIS message in the reading pane.
    await page.evaluate(({ uid, accountId, folder }) =>
      window.dispatchEvent(new CustomEvent('synapmail:open-message', { detail: { uid, accountId, folder } })),
      { uid, accountId: account.id, folder: FOLDER })
    // The shortcut answers the message CURRENTLY shown: wait for this one's subject in the
    // reading pane heading, then press until the compose window opens.
    await page.waitForFunction(subject =>
      [...document.querySelectorAll('h1')].some(h => h.textContent.trim() === subject), { timeout: 30000 }, SOURCES[uid].subject)
    await new Promise(r => setTimeout(r, 500))
    const deadline = Date.now() + 30000
    while (!(await buttonShown(SEND_LABEL))) {
      if (Date.now() > deadline) throw new Error(`"${SHORTCUT[kind]}" opened no compose window for uid ${uid}`)
      await page.keyboard.press(SHORTCUT[kind])
      await new Promise(r => setTimeout(r, 500))
    }
    await clickButton(SEND_LABEL)
    const sendDeadline = Date.now() + 15000
    while (sent.length === before && Date.now() < sendDeadline) await new Promise(r => setTimeout(r, 100))
    if (sent.length === before) throw new Error(`no ${SEND_PATH} request after "${SEND_LABEL}" on uid ${uid}`)
    // Dismiss the modal (the aborted send leaves it open with an error).
    await page.keyboard.press('Escape')
    await page.waitForFunction(label =>
      ![...document.querySelectorAll('button')].some(b => b.textContent.trim() === label), { timeout: 10000 }, SEND_LABEL)
    return sent[sent.length - 1]
  }
  const judge = (label, body, source) => {
    const want = replyThreading(source)
    check(`${label}: inReplyTo = the source Message-ID ${source.messageId}`, body.inReplyTo === want.inReplyTo, `got ${JSON.stringify(body.inReplyTo)}`)
    check(`${label}: references = ${JSON.stringify(want.references)}`, body.references === want.references, `got ${JSON.stringify(body.references)}`)
    check(`${label}: the uid ${source.uid} is in neither field`,
      ![body.inReplyTo, body.references].some(v => typeof v === 'string' && new RegExp(`(^|[^0-9a-z])${source.uid}([^0-9a-z]|$)`).test(v)) && body.inReplyTo !== source.uid,
      JSON.stringify({ inReplyTo: body.inReplyTo, references: body.references }))
  }

  console.log('A. Reply to a message that carries References')
  judge('A', await replyThrough('2', 'reply'), SOURCES[2])
  console.log('B. Reply to a message outside any thread')
  judge('B', await replyThrough('3', 'reply'), SOURCES[3])
  console.log('C. Reply all')
  judge('C', await replyThrough('2', 'replyAll'), SOURCES[2])
} finally {
  await browser?.close().catch(() => {})
  if (userId) {
    await sql(`DELETE FROM users WHERE id = $1`, [userId]).catch(err => console.error(`cleanup: ${err.message}`))
  }
  await pool.end()
  await imap.close?.()
}

if (failures.length) { console.error(`\n${failures.length} failure(s)`); process.exit(1) }
console.log('\nOK — the web Reply sends In-Reply-To = the source Message-ID and References = its chain + that id, never the uid')
