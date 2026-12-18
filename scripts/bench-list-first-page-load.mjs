#!/usr/bin/env node
/**
 * Load measure behind lot B1: page 1 vs page 2 of a BIG folder, back to back, as the staging
 * gate measures them (criterion: median p1 ≤ 1.3 × median p2). Not part of verify.sh — timings
 * depend on the machine; it reproduces a ratio, and prints the cost of the reconcile pass alone.
 *
 * Fake IMAP server on the loopback (`scripts/lib/fake-imap.mjs`) holding SIZE messages
 * (default 160 000), the lane's database, synthetic user and mailbox deleted in `finally`.
 *
 *   SIZE=160000 node --experimental-strip-types scripts/bench-list-first-page-load.mjs
 *
 * 18/12/2026, SIZE=160000: pass alone 560 ms → 48 ms, p1/p2 2.11 → 0.97 (PROGRESS.md).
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
  for (const line of readFileSync(path, 'utf8').split('\n')) { const m = line.match(/^([A-Z_]+)=(.*)$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim() }
}
const { encrypt } = await import('../lib/encrypt.ts')
const { listMessages, syncMailboxStats } = await import('../lib/imap.ts')
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const sql = async (t, v = []) => (await pool.query(t, v)).rows
const SIZE = Number(process.env.SIZE ?? 160000), PER_PAGE = 50, FOLDER = 'INBOX'
const imap = await startFakeImap({ folders: { [FOLDER]: {} } })
const f = imap.folders[FOLDER]
for (let uid = 1; uid <= SIZE; uid++) f.messages.push(imap.message({ uid, flags: uid % 3 === 0 ? [] : ['\\Seen'] }))
f.uidNext = SIZE + 1
const tag = crypto.randomBytes(4).toString('hex')
let userId = null
const ms = async fn => { const t = performance.now(); const r = await fn(); return [Math.round(performance.now() - t), r] }
const med = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] }
try {
  ;[{ id: userId }] = await sql(`INSERT INTO users (email, name, password_hash, role) VALUES ($1,$2,$3,'user') RETURNING id`,
    [`probe-${tag}@bench.invalid`, 'probe', await bcrypt.hash(crypto.randomBytes(12).toString('hex'), 10)])
  const [row] = await sql(`INSERT INTO email_accounts (user_id, name, email, imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure, username, password_encrypted)
     VALUES ($1,$2,$3,'127.0.0.1',$4,false,'smtp.bench.invalid',587,false,$5,$6) RETURNING id`,
    [userId, `p-${tag}`, `p-${tag}@bench.invalid`, imap.port, imap.user, encrypt(imap.pass)])
  const account = { id: row.id, imapHost: '127.0.0.1', imapPort: imap.port, imapSecure: false, username: imap.user, passwordEncrypted: encrypt(imap.pass) }
  // warm
  await listMessages(account, FOLDER, 2, PER_PAGE, 'all', userId)
  await syncMailboxStats(account, FOLDER)
  const [syncMs] = await ms(() => syncMailboxStats(account, FOLDER))
  console.log(`sync pass alone: ${syncMs} ms (SIZE=${SIZE})`)
  const p2 = []; for (let i = 0; i < 4; i++) { const [t] = await ms(() => listMessages(account, FOLDER, 2, PER_PAGE, 'all', userId)); p2.push(t) }
  await new Promise(r => setTimeout(r, 2000))
  const p1 = []; for (let i = 0; i < 4; i++) { const [t] = await ms(() => listMessages(account, FOLDER, 1, PER_PAGE, 'all', userId)); p1.push(t) }
  await new Promise(r => setTimeout(r, 3000))
  const p2b = []; for (let i = 0; i < 4; i++) { const [t] = await ms(() => listMessages(account, FOLDER, 2, PER_PAGE, 'all', userId)); p2b.push(t) }
  console.log(`p2: ${p2.join('/')} (median ${med(p2)})  p1: ${p1.join('/')} (median ${med(p1)})  p2 again: ${p2b.join('/')} (median ${med(p2b)})  ratio p1/p2 = ${(med(p1) / med(p2)).toFixed(2)}`)
  await new Promise(r => setTimeout(r, 3000))
} finally {
  if (userId) await sql('DELETE FROM users WHERE id = $1', [userId])
  await pool.end(); await imap.close()
}
