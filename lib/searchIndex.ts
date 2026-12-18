/**
 * The local search index of a mailbox's HEADERS — the one place that knows what
 * is stored, what is searched, and how the per-mailbox switch behaves.
 *
 * Why it exists: the IMAP server answers every search with an unindexed `SEARCH`,
 * linear in the size of the folder (measured in production: 7 s at p90, 23 s on a
 * 160 000-message folder). Opted in per mailbox, the headers live in Postgres and
 * a search answers from there.
 *
 * What is NEVER stored: the body, a part of it, or a preview of it. Only what the
 * envelope and the body STRUCTURE give — see `SEARCH_INDEX_FIELD_SQL` for what a
 * search looks at. A bench fails if the indexer ever fetches a body.
 *
 * Why not `messages_cache`: the dashboard, the focus list and the unread counts
 * read it and assume a RECENT window; 300 000 rows would change their numbers.
 *
 * Substring match, case-insensitive — the semantics of IMAP `SEARCH` — served by
 * `pg_trgm` GIN indexes on the expressions of `lib/searchIndexFields.ts`. The
 * extension ships with the Postgres image; when the database refuses to create it
 * (privileges), the index cannot be enabled and the screen says so, rather than
 * silently falling back to the IMAP path.
 */
import { query, transaction, trigramAvailable } from '@/lib/db'
import { DEFAULT_FLAG_KEY } from '@/lib/flags'
import { SEARCH_RESULT_LIMIT } from '@/lib/search'
import { SEARCH_INDEX_ATTACHMENTS_SQL, SEARCH_INDEX_FIELD_SQL, SEARCH_INDEX_RAW_ADDRESSES_SQL } from '@/lib/searchIndexFields'
import type { EmailAddress, Message } from '@/types/email'

export interface SearchIndexStatus {
  enabled: boolean
  /** `false` when `pg_trgm` is missing: enabling is refused and the screen says why. */
  available: boolean
  /** Rows in the index for this mailbox. */
  indexed: number
  /** Messages the folders report (`STATUS MESSAGES`), summed; 0 until the first pass lists them. */
  total: number
  foldersComplete: number
  foldersPending: number
  syncedAt: string | null
  /** What stopped the last round on this mailbox (`lib/searchIndexer.ts`), `null` when it went through. */
  error: string | null
}

type StatusRow = {
  enabled: boolean | null
  last_error: string | null
  indexed: string
  total: string
  folders_complete: string
  folders_pending: string
  synced_at: string | null
}

export async function getSearchIndexStatus(accountId: string): Promise<SearchIndexStatus> {
  const [available, rows] = await Promise.all([
    trigramAvailable(),
    query<StatusRow>(
      `SELECT m.enabled, m.last_error,
              (SELECT COUNT(*) FROM search_index i WHERE i.account_id = $1) AS indexed,
              COALESCE(SUM(f.message_count), 0) AS total,
              COUNT(f.folder) FILTER (WHERE f.complete) AS folders_complete,
              COUNT(f.folder) FILTER (WHERE NOT f.complete) AS folders_pending,
              MAX(f.synced_at) AS synced_at
         FROM (SELECT $1::uuid AS account_id) a
         LEFT JOIN search_index_mailboxes m ON m.account_id = a.account_id
         LEFT JOIN search_index_folders f ON f.account_id = a.account_id
        GROUP BY m.enabled, m.last_error`,
      [accountId]
    ),
  ])
  const r = rows[0]
  return {
    enabled: r.enabled === true,
    available,
    indexed: Number(r.indexed),
    total: Number(r.total),
    foldersComplete: Number(r.folders_complete),
    foldersPending: Number(r.folders_pending),
    syncedAt: r.synced_at,
    error: r.enabled === true ? r.last_error : null,
  }
}

/**
 * Enabling only records the choice: the scheduler fills the index on its next
 * round. Disabling ERASES everything the index held for this mailbox — rows and
 * folder cursors — in one transaction: what is no longer wanted is no longer kept.
 */
export async function setSearchIndexEnabled(accountId: string, enabled: boolean): Promise<void> {
  await transaction(async q => {
    await q(
      `INSERT INTO search_index_mailboxes (account_id, enabled) VALUES ($1, $2)
       ON CONFLICT (account_id) DO UPDATE SET enabled = EXCLUDED.enabled`,
      [accountId, enabled]
    )
    if (enabled) return
    await q('DELETE FROM search_index WHERE account_id = $1', [accountId])
    await q('DELETE FROM search_index_folders WHERE account_id = $1', [accountId])
  })
}

/** A folder a search may answer from the index, and where the indexer last stood in it. */
export type IndexedFolder = {
  /** The last UID the index holds; anything above it is only on the server until the next round. */
  lastUid: number
  syncedAt: string | null
}

/**
 * The COMPLETE folders of an enabled mailbox, by name — empty for a mailbox without an
 * index, so a caller can hand the map to the search unconditionally. A folder still in
 * its first pass is not here: it keeps the IMAP path until it is complete.
 */
export async function indexedFolders(accountId: string | undefined): Promise<Map<string, IndexedFolder>> {
  if (!accountId) return new Map()
  const rows = await query<{ folder: string; last_uid: string; synced_at: Date | null }>(
    `SELECT f.folder, f.last_uid, f.synced_at
       FROM search_index_folders f JOIN search_index_mailboxes m ON m.account_id = f.account_id
      WHERE f.account_id = $1 AND m.enabled AND f.complete`,
    [accountId]
  )
  return new Map(rows.map(r => [r.folder, { lastUid: Number(r.last_uid), syncedAt: r.synced_at ? new Date(r.synced_at).toISOString() : null }]))
}

/** Every expression a search matches: the four contract fields, plus the attachment names. */
const SEARCHED_SQL = [...Object.values(SEARCH_INDEX_FIELD_SQL), SEARCH_INDEX_ATTACHMENTS_SQL, SEARCH_INDEX_RAW_ADDRESSES_SQL]

/** A term as an `ILIKE` pattern: substring, case-insensitive — what IMAP `SEARCH` does. */
const likePattern = (term: string): string => `%${term.replace(/[\\%_]/g, ch => `\\${ch}`)}%`

/**
 * The recipients back from the header text the indexer stored (`Name <address>, address`).
 * ponytail: a display name holding a comma loses what precedes it — the text is kept in
 * the shape IMAP `SEARCH TO` sees, so that a search matches the same way on both paths.
 */
function parseAddressText(text: string): EmailAddress[] {
  return Array.from(text.matchAll(/([^,<]*?)\s*<([^>]*)>|([^\s,<>]+@[^\s,<>]+)/g),
    m => (m[2] !== undefined ? { name: m[1].trim(), address: m[2] } : { name: '', address: m[3] }))
}

type HitRow = {
  folder: string
  uid: string
  message_id: string | null
  date: Date | null
  from_name: string
  from_address: string
  to_text: string
  subject: string
  is_read: boolean
  is_starred: boolean
  has_attachments: boolean
  total: string
}

/** The same shape the IMAP path returns for a hit (`searchOpenFolder` in `lib/imap.ts`). */
function messageOf(r: HitRow): Message {
  return {
    uid: String(r.uid),
    messageId: r.message_id ?? '',
    from: { name: r.from_name, address: r.from_address },
    to: parseAddressText(r.to_text),
    subject: r.subject || '(no subject)',
    date: r.date ? new Date(r.date).toISOString() : '',
    preview: '',
    isRead: r.is_read,
    isStarred: r.is_starred,
    isFlagged: r.is_starred,
    // ponytail: the colour keywords are not indexed, so a flagged hit shows the default colour.
    flag: r.is_starred ? DEFAULT_FLAG_KEY : null,
    hasAttachments: r.has_attachments,
    folder: r.folder,
    accountId: '',
  }
}

/**
 * Searches `folders` IN THE DATABASE, one query for all of them: every term must match
 * (AND), in any of the searched expressions (OR) — the semantics of the IMAP path. Per
 * folder, the newest `SEARCH_RESULT_LIMIT` hits and the real count of matches. Every
 * requested folder is in the answer, with an empty outcome when nothing matched.
 *
 * Served by the trigram indexes for terms of three characters and more; a shorter term
 * has no trigram and scans the mailbox's rows — measured and written in `docs/SEARCH.md`.
 */
export async function searchIndexFolders(
  accountId: string,
  folders: readonly string[],
  terms: readonly string[],
): Promise<Map<string, { messages: Message[]; total: number }>> {
  const outcomes = new Map(folders.map(f => [f, { messages: [] as Message[], total: 0 }]))
  if (!folders.length || !terms.length) return outcomes
  const where = terms.map((_, i) => `(${SEARCHED_SQL.map(expr => `${expr} ILIKE $${i + 4}`).join(' OR ')})`).join(' AND ')
  const rows = await query<HitRow>(
    `SELECT folder, uid, message_id, date, from_name, from_address, to_text, subject, is_read, is_starred, has_attachments, total
       FROM (SELECT *, COUNT(*) OVER (PARTITION BY folder) AS total,
                    ROW_NUMBER() OVER (PARTITION BY folder ORDER BY date DESC NULLS LAST, uid DESC) AS rn
               FROM search_index
              WHERE account_id = $1 AND folder = ANY($2::text[]) AND ${where}) h
      WHERE rn <= $3`,
    [accountId, folders, SEARCH_RESULT_LIMIT, ...terms.map(likePattern)]
  )
  for (const r of rows) {
    const outcome = outcomes.get(r.folder)!
    outcome.messages.push(messageOf(r))
    outcome.total = Number(r.total)
  }
  return outcomes
}

/*
 * Writes made BY SynapMail keep the index true at once, without waiting for the
 * indexer's reconcile: called from the mutation functions of `lib/imap.ts` — the one
 * point every caller (screen, API, bulk, rules) goes through — right after the server
 * accepted the change. A mailbox that is not indexed simply has no row to touch; the
 * `account_id` is optional on `AccountConfig`, and a config without it can only come
 * from a path that never indexed anything.
 *
 * The server has ALREADY accepted the write when these run: a database failure here
 * is logged and left to the reconcile round, never thrown — otherwise a done deletion
 * would be reported to the caller as a failed one.
 */

const uidsOf = (uids: readonly string[]): number[] => uids.map(Number)

async function afterServerWrite(what: string, write: () => Promise<unknown>): Promise<void> {
  try {
    await write()
  } catch (err) {
    console.error(`[search-index] ${what} not applied to the index, the reconcile round will catch up:`, err)
  }
}

/** Deleted or moved away: the source row disappears (the destination arrives with the next round). */
export async function indexForget(accountId: string | undefined, folder: string, uids: readonly string[]): Promise<void> {
  if (!accountId || !uids.length) return
  await afterServerWrite('forget', () => query('DELETE FROM search_index WHERE account_id = $1 AND folder = $2 AND uid = ANY($3::bigint[])',
    [accountId, folder, uidsOf(uids)]))
}

export async function indexSetRead(accountId: string | undefined, folder: string, uids: readonly string[], read: boolean): Promise<void> {
  if (!accountId || !uids.length) return
  await afterServerWrite('read flag', () => query('UPDATE search_index SET is_read = $4 WHERE account_id = $1 AND folder = $2 AND uid = ANY($3::bigint[])',
    [accountId, folder, uidsOf(uids), read]))
}

export async function indexSetStarred(accountId: string | undefined, folder: string, uids: readonly string[], starred: boolean): Promise<void> {
  if (!accountId || !uids.length) return
  await afterServerWrite('star flag', () => query('UPDATE search_index SET is_starred = $4 WHERE account_id = $1 AND folder = $2 AND uid = ANY($3::bigint[])',
    [accountId, folder, uidsOf(uids), starred]))
}

export async function indexMarkFolderRead(accountId: string | undefined, folder: string): Promise<void> {
  if (!accountId) return
  await afterServerWrite('folder read', () => query('UPDATE search_index SET is_read = true WHERE account_id = $1 AND folder = $2 AND NOT is_read', [accountId, folder]))
}

/**
 * A folder emptied, deleted or renamed: its rows and its cursor go. A renamed folder is
 * indexed again under its new name by the next round, which also drops the rows of its
 * renamed children when `LIST` no longer names them.
 */
export async function indexForgetFolder(accountId: string | undefined, folder: string): Promise<void> {
  if (!accountId) return
  await afterServerWrite('forget folder', () => transaction(async q => {
    await q('DELETE FROM search_index WHERE account_id = $1 AND folder = $2', [accountId, folder])
    await q('DELETE FROM search_index_folders WHERE account_id = $1 AND folder = $2', [accountId, folder])
  }))
}
