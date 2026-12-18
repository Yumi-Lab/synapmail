/**
 * The indexer: fills and keeps the search index (`lib/searchIndex.ts`) of every mailbox
 * that opted in. Run by the scheduler; one round visits the enabled mailboxes ONE AFTER
 * THE OTHER, with ONE IMAP connection each — the server measured in production slows
 * down for everyone when connections pile up, so a round never adds concurrency.
 *
 * Per folder, three regimes, decided by the folder's cursor (`search_index_folders`):
 *
 *  1. FIRST PASS (`complete = false`): `UID SEARCH ALL` gives the whole UID list once,
 *     then envelopes are fetched by batches of `INDEX_BATCH_SIZE` consecutive UIDs; the
 *     cursor (`last_uid`) is saved after every batch, so a restart resumes where it
 *     stopped instead of starting over. Rows left by an earlier, interrupted pass that
 *     the folder no longer holds are pruned when the pass completes.
 *  2. INCREMENTAL (`complete = true`): only `UID last_uid+1:*`. IMAP quirk, reproduced by
 *     the bench: `UID n:*` ALWAYS returns the last message, even when `n` is above the
 *     highest UID — so everything fetched is filtered on `uid > last_uid` in code.
 *  3. RECONCILE (every `INDEX_RECONCILE_INTERVAL_MS`, per folder): `UID SEARCH ALL` again
 *     to drop rows whose message was moved or deleted by another client, and `UID SEARCH
 *     SEEN` / `FLAGGED` to refresh the two flags — three UID lists, no envelope, no body.
 *
 * A changed UIDVALIDITY means the UIDs no longer name the same messages: the folder's
 * rows are dropped and it goes back to regime 1. A folder gone from `LIST` loses its rows
 * and its cursor. A mailbox that cannot be reached is logged, its error is written on its
 * row for the screen, and the round moves on to the next mailbox.
 *
 * What is fetched, per message: UID, FLAGS, ENVELOPE, BODYSTRUCTURE, INTERNALDATE,
 * RFC822.SIZE and the raw `From`, `To`, `Cc` header fields (`RAW_ADDRESS_HEADERS`) —
 * NEVER a body, a part or any other header section. A bench fails on any `BODY[`,
 * `BODY.PEEK[` (other than that one `HEADER.FIELDS` section) or `RFC822` (other than
 * `.SIZE`) sent by this module. `References` is not in the envelope and is not stored.
 *
 * Why the raw address headers: the ENVELOPE is the SERVER's parse of them, and a header
 * it cannot parse comes back as an EMPTY list — measured in production with `To:
 * a@b.c⏎ <a@b.c>` (the address, then a folded `<address>`): 845 rows with no recipient,
 * 914 messages IMAP `SEARCH TO` found and the index did not. The index must be a
 * superset of the server's search, so `rowOf` reads the addresses from the envelope when
 * it carries any, else from the raw header through mailparser — and, for a field the
 * envelope left empty, also keeps the header's whole decoded text in `raw_addresses`,
 * searched but never shown: mailparser's parse of a header the server gave up on can
 * be PARTIAL (staging: `From: Name <a@gmail.com<0612345678<<>` parses to the name and
 * `0612345678<<`, the address is gone — 33 messages the server found and the index did
 * not). Rows written by an earlier shape of `rowOf` are caught up once per folder and
 * per `ADDRESS_CATCH_UP_GENERATION`, by UID list, never the whole folder.
 *
 * Writes made BY SynapMail (delete, move, flags — unit, bulk, rules) do not wait for
 * regime 3: the mutation functions of `lib/imap.ts` update the index themselves, through
 * `lib/searchIndex.ts`.
 */
import type { FetchMessageObject, FetchQueryObject, ImapFlow } from 'imapflow'
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser'
import { toImapConfig, type ImapAccountRow } from './accounts'
import { query } from './db'
import { FLAG_IMAP_FLAG } from './flags'
import { attachmentNames, createClient, detectAttachments, messageDate } from './imap'
import { decodeEncodedWords } from './subscriptions'

/** Envelopes per `UID FETCH` of the first pass. */
export const INDEX_BATCH_SIZE = 500
/** How often a round starts. A round that is still running makes the next tick skip. */
export const INDEX_INTERVAL_MS = 2 * 60_000
/** How often a complete folder's whole UID list and flags are compared with its rows. */
export const INDEX_RECONCILE_INTERVAL_MS = 6 * 60 * 60_000

/** The header fields fetched raw, next to the envelope — address headers only, never a body. */
export const RAW_ADDRESS_HEADERS = ['From', 'To', 'Cc'] as const

/**
 * Which rows `indexFolder` fetches again, once per folder, after the first pass is
 * complete — a new shape of `rowOf` raises it, `catchUpUids` names the rows concerned:
 *   1 — an empty recipient or sender (the envelope had been trusted alone);
 *   2 — an address column without `@` (the raw header parsed partially, its text not kept).
 */
export const ADDRESS_CATCH_UP_GENERATION = 2

/** The ONLY fetch query of the indexer: envelope, structure and the raw address headers. */
const FETCH_QUERY: FetchQueryObject = {
  uid: true, flags: true, envelope: true, bodyStructure: true, internalDate: true, size: true,
  headers: [...RAW_ADDRESS_HEADERS],
}

type CursorRow = {
  uid_validity: string
  last_uid: string
  complete: boolean
  reconciled_at: string | null
  address_catch_up_generation: number
}

type IndexRow = {
  uid: number
  message_id: string | null
  date: string | null
  from_name: string
  from_address: string
  to_text: string
  cc_text: string
  raw_addresses: string
  subject: string
  is_read: boolean
  is_starred: boolean
  size: number | null
  has_attachments: boolean
  attachment_names: string
  in_reply_to: string | null
}

type Address = { name?: string; address?: string }

/** The header text a search matches for an address list — the shape IMAP `SEARCH TO` sees. */
const addressText = (list: ReadonlyArray<Address>): string =>
  list.map(a => (a.name && a.address ? `${a.name} <${a.address}>` : a.name || a.address || '')).join(', ')

const hasAddress = (envelope: ReadonlyArray<Address> | undefined): envelope is ReadonlyArray<Address> => Boolean(envelope?.some(a => a.address))

/**
 * The envelope's list when the server parsed at least one address out of the header,
 * else what mailparser reads in the raw header (RFC 2047 words decoded). A raw header
 * that parses to no address at all comes back as its decoded text in `name`, so the
 * term stays findable either way.
 */
const addresses = (envelope: ReadonlyArray<Address> | undefined, raw: AddressObject | AddressObject[] | undefined): Address[] =>
  (hasAddress(envelope) ? [...envelope] : ([] as AddressObject[]).concat(raw ?? []).flatMap(h => h.value))

/** A raw header field as one line of text: unfolded, RFC 2047 words decoded. */
const headerText = (raw: ParsedMail, field: string): string =>
  raw.headerLines.filter(h => h.key === field.toLowerCase())
    .map(h => decodeEncodedWords(h.line.replace(/^[^:]*:/, '').replace(/\r?\n[ \t]+/g, ' ').trim())).join(', ')

/**
 * Postgres stores neither U+0000 in `text` nor `\u0000` in `jsonb`: one such header
 * (seen in production) made the whole batch fail every round and froze the mailbox. A
 * NUL means nothing in a header, so the rows are built without it.
 */
const withoutNul = (row: IndexRow): IndexRow =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'string' ? v.replace(/\u0000/g, '') : v])) as IndexRow

async function rowOf(msg: FetchMessageObject): Promise<IndexRow> {
  const env = msg.envelope
  const structure = msg.bodyStructure as unknown as Record<string, unknown> | undefined
  const raw = await simpleParser(msg.headers ?? Buffer.alloc(0))
  const from = addresses(env?.from, raw.from)[0]
  const lost = RAW_ADDRESS_HEADERS.filter(h => !hasAddress(env?.[h.toLowerCase() as Lowercase<typeof h>]))
  return withoutNul({
    uid: Number(msg.uid),
    message_id: env?.messageId ?? null,
    date: messageDate(env?.date, msg.internalDate) || null,
    from_name: from?.name ?? '',
    from_address: from?.address ?? '',
    to_text: addressText(addresses(env?.to, raw.to)),
    cc_text: addressText(addresses(env?.cc, raw.cc)),
    raw_addresses: lost.map(h => headerText(raw, h)).filter(Boolean).join('\n'),
    subject: env?.subject ?? '',
    is_read: msg.flags?.has('\\Seen') ?? false,
    is_starred: msg.flags?.has(FLAG_IMAP_FLAG) ?? false,
    size: msg.size ?? null,
    has_attachments: detectAttachments(structure),
    attachment_names: attachmentNames(structure).join(', '),
    in_reply_to: env?.inReplyTo ?? null,
  })
}

/** Fetches the envelopes of a UID range, keeping only `uid > afterUid` (the `n:*` quirk). */
async function fetchRows(client: ImapFlow, range: string, afterUid: number): Promise<IndexRow[]> {
  const rows: IndexRow[] = []
  for await (const msg of client.fetch({ uid: range }, FETCH_QUERY, { uid: true })) {
    const uid = Number(msg.uid)
    if (!Number.isFinite(uid) || uid <= afterUid) continue
    rows.push(await rowOf(msg))
  }
  return rows.sort((a, b) => a.uid - b.uid)
}

/**
 * The rows an earlier shape of `rowOf` may have left short (`ADDRESS_CATCH_UP_GENERATION`):
 * a sender or recipient column without any `@` — empty, or the leftovers of a partial
 * parse (`0612345678<<`), the server's envelope never yields that. Fetched again by UID
 * list, in batches; never the whole folder. ponytail: a column that kept an `@` yet lost
 * a word of its header (`<a@b<c@d>`) is not told apart, nor is a row whose only lost
 * field is the Cc (an empty `cc_text` is the norm); both wait for a rebuild of the folder.
 */
const catchUpUids = async (accountId: string, folder: string): Promise<number[]> =>
  (await query<{ uid: string }>(
    `SELECT uid FROM search_index WHERE account_id = $1 AND folder = $2
       AND (from_address NOT LIKE '%@%' OR to_text NOT LIKE '%@%' OR (cc_text <> '' AND cc_text NOT LIKE '%@%')) ORDER BY uid`,
    [accountId, folder]
  )).map(r => Number(r.uid))

async function upsertRows(accountId: string, folder: string, uidValidity: number, rows: IndexRow[]): Promise<void> {
  if (!rows.length) return
  await query(
    `INSERT INTO search_index (account_id, folder, uid, uid_validity, message_id, date, from_name, from_address,
                               to_text, cc_text, raw_addresses, subject, is_read, is_starred, size, has_attachments,
                               attachment_names, in_reply_to)
     SELECT $1, $2, r.uid, $3, r.message_id, r.date, r.from_name, r.from_address, r.to_text, r.cc_text, r.raw_addresses,
            r.subject, r.is_read, r.is_starred, r.size, r.has_attachments, r.attachment_names, r.in_reply_to
       FROM jsonb_to_recordset($4::jsonb) AS r(uid BIGINT, message_id TEXT, date TIMESTAMPTZ, from_name TEXT,
            from_address TEXT, to_text TEXT, cc_text TEXT, raw_addresses TEXT, subject TEXT, is_read BOOLEAN,
            is_starred BOOLEAN, size INTEGER, has_attachments BOOLEAN, attachment_names TEXT, in_reply_to TEXT)
     ON CONFLICT (account_id, folder, uid) DO UPDATE SET
       uid_validity = EXCLUDED.uid_validity, message_id = EXCLUDED.message_id, date = EXCLUDED.date,
       from_name = EXCLUDED.from_name, from_address = EXCLUDED.from_address, to_text = EXCLUDED.to_text,
       cc_text = EXCLUDED.cc_text, raw_addresses = EXCLUDED.raw_addresses, subject = EXCLUDED.subject, is_read = EXCLUDED.is_read,
       is_starred = EXCLUDED.is_starred, size = EXCLUDED.size, has_attachments = EXCLUDED.has_attachments,
       attachment_names = EXCLUDED.attachment_names, in_reply_to = EXCLUDED.in_reply_to, indexed_at = NOW()`,
    [accountId, folder, uidValidity, JSON.stringify(rows)]
  )
}

/** Drops the rows of messages the folder no longer holds. */
const pruneDead = (accountId: string, folder: string, liveUids: number[]) =>
  query('DELETE FROM search_index WHERE account_id = $1 AND folder = $2 AND NOT (uid = ANY($3::bigint[]))',
    [accountId, folder, liveUids])

/** Rewrites the two flags where they differ from the server's UID lists — only those rows. */
const refreshFlags = (accountId: string, folder: string, seen: number[], flagged: number[]) =>
  query(
    `UPDATE search_index SET is_read = (uid = ANY($3::bigint[])), is_starred = (uid = ANY($4::bigint[]))
      WHERE account_id = $1 AND folder = $2
        AND (is_read <> (uid = ANY($3::bigint[])) OR is_starred <> (uid = ANY($4::bigint[])))`,
    [accountId, folder, seen, flagged]
  )

const saveCursor = (accountId: string, folder: string, c: {
  uidValidity: number; lastUid: number; messageCount: number; complete: boolean; reconciled: boolean; caughtUp: boolean
}) =>
  query(
    `INSERT INTO search_index_folders (account_id, folder, uid_validity, last_uid, message_count, complete, synced_at,
                                       reconciled_at, address_catch_up_generation)
     VALUES ($1, $2, $3, $4, $5, $6, NOW(), CASE WHEN $7 THEN NOW() END, COALESCE($8::int, 0))
     ON CONFLICT (account_id, folder) DO UPDATE SET
       uid_validity = EXCLUDED.uid_validity, last_uid = EXCLUDED.last_uid, message_count = EXCLUDED.message_count,
       complete = EXCLUDED.complete, synced_at = NOW(),
       reconciled_at = CASE WHEN $7 THEN NOW() ELSE search_index_folders.reconciled_at END,
       address_catch_up_generation = COALESCE($8::int, search_index_folders.address_catch_up_generation)`,
    [accountId, folder, c.uidValidity, c.lastUid, c.messageCount, c.complete, c.reconciled,
      c.caughtUp ? ADDRESS_CATCH_UP_GENERATION : null]
  )

const stillEnabled = async (accountId: string): Promise<boolean> =>
  (await query('SELECT 1 FROM search_index_mailboxes WHERE account_id = $1 AND enabled', [accountId])).length > 0

const uidList = async (client: ImapFlow, key: 'all' | 'seen' | 'flagged'): Promise<number[]> =>
  ((await client.search({ [key]: true }, { uid: true })) || []).map(Number).sort((a, b) => a - b)

async function indexFolder(client: ImapFlow, accountId: string, folder: string): Promise<void> {
  const box = await client.mailboxOpen(folder, { readOnly: true })
  const uidValidity = Number(box.uidValidity ?? 0)
  const highestUid = Number(box.uidNext ?? 1) - 1
  const [known] = await query<CursorRow>(
    'SELECT uid_validity, last_uid, complete, reconciled_at, address_catch_up_generation FROM search_index_folders WHERE account_id = $1 AND folder = $2',
    [accountId, folder]
  )
  let cursor: CursorRow | undefined = known
  if (known && Number(known.uid_validity) !== uidValidity) {
    await query('DELETE FROM search_index WHERE account_id = $1 AND folder = $2', [accountId, folder])
    cursor = undefined
  }
  let lastUid = cursor ? Number(cursor.last_uid) : 0
  const save = (complete: boolean, reconciled: boolean, caughtUp = false) =>
    saveCursor(accountId, folder, { uidValidity, lastUid, messageCount: box.exists, complete, reconciled, caughtUp })

  if (!cursor?.complete) {
    const all = await uidList(client, 'all')
    const pending = all.filter(uid => uid > lastUid)
    for (let i = 0; i < pending.length; i += INDEX_BATCH_SIZE) {
      if (!(await stillEnabled(accountId))) return
      const chunk = pending.slice(i, i + INDEX_BATCH_SIZE)
      const rows = await fetchRows(client, `${chunk[0]}:${chunk[chunk.length - 1]}`, lastUid)
      await upsertRows(accountId, folder, uidValidity, rows)
      lastUid = chunk[chunk.length - 1]
      await save(false, false)
    }
    await pruneDead(accountId, folder, all)
    await save(true, true)
    return
  }

  if (highestUid > lastUid) {
    const rows = await fetchRows(client, `${lastUid + 1}:*`, lastUid)
    await upsertRows(accountId, folder, uidValidity, rows)
    if (rows.length) lastUid = rows[rows.length - 1].uid
  }
  // Once per folder and per generation, the first round after the pass is complete: a
  // pass may have been resumed by this code with rows below the cursor written by the
  // one before it.
  const catchUpDue = cursor.address_catch_up_generation < ADDRESS_CATCH_UP_GENERATION
  if (catchUpDue) {
    const stale = await catchUpUids(accountId, folder)
    for (let i = 0; i < stale.length; i += INDEX_BATCH_SIZE) {
      const chunk = stale.slice(i, i + INDEX_BATCH_SIZE)
      await upsertRows(accountId, folder, uidValidity, await fetchRows(client, chunk.join(','), 0))
    }
  }
  const reconcileDue = !cursor.reconciled_at
    || Date.now() - new Date(cursor.reconciled_at).getTime() >= INDEX_RECONCILE_INTERVAL_MS
  if (reconcileDue) {
    await pruneDead(accountId, folder, await uidList(client, 'all'))
    await refreshFlags(accountId, folder, await uidList(client, 'seen'), await uidList(client, 'flagged'))
  }
  await save(true, reconcileDue, catchUpDue)
}

/** One round on ONE mailbox, over one connection. Throws when the server cannot be reached. */
export async function indexMailbox(account: ImapAccountRow): Promise<void> {
  const client = await createClient(toImapConfig(account))
  try {
    const folders = (await client.list()).filter(f => !f.flags?.has('\\Noselect')).map(f => f.path)
    await query('DELETE FROM search_index WHERE account_id = $1 AND NOT (folder = ANY($2::text[]))', [account.id, folders])
    await query('DELETE FROM search_index_folders WHERE account_id = $1 AND NOT (folder = ANY($2::text[]))', [account.id, folders])
    for (const folder of folders) {
      if (!(await stillEnabled(account.id))) return
      await indexFolder(client, account.id, folder)
    }
  } finally {
    await client.logout().catch(() => {})
  }
}

/** What the screen may show of a failure — the message, never a credential, bounded. */
const ERROR_MAX_CHARS = 300

let running = false

/**
 * One round over every enabled mailbox, in series. A mailbox switched off while its
 * pass runs stops at the next batch; whatever that batch wrote is swept here at the
 * start of the next round, so "disabled" always ends as zero rows.
 */
export async function processSearchIndex(): Promise<void> {
  if (running) return
  running = true
  try {
    await query('DELETE FROM search_index i USING search_index_mailboxes m WHERE m.account_id = i.account_id AND NOT m.enabled')
    await query('DELETE FROM search_index_folders f USING search_index_mailboxes m WHERE m.account_id = f.account_id AND NOT m.enabled')
    const accounts = await query<ImapAccountRow>(
      `SELECT a.id, a.imap_host, a.imap_port, a.imap_secure, a.username, a.password_encrypted,
              a.oauth_provider, a.oauth_access_token, a.oauth_refresh_token, a.oauth_expires_at
         FROM email_accounts a JOIN search_index_mailboxes m ON m.account_id = a.id
        WHERE m.enabled
        ORDER BY a.created_at`
    )
    for (const account of accounts) {
      try {
        await indexMailbox(account)
        await query('UPDATE search_index_mailboxes SET last_error = NULL WHERE account_id = $1', [account.id])
      } catch (err) {
        console.error(`[scheduler/search-index] account ${account.id}:`, err)
        // imapflow says "Command failed" and keeps the server's words in `responseText`.
        const e = err as { responseText?: string; message?: string }
        await query('UPDATE search_index_mailboxes SET last_error = $2 WHERE account_id = $1',
          [account.id, String(e?.responseText || e?.message || err).slice(0, ERROR_MAX_CHARS)])
      }
    }
  } finally {
    running = false
  }
}
