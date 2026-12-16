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
}

type StatusRow = {
  enabled: boolean | null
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
      `SELECT m.enabled,
              (SELECT COUNT(*) FROM search_index i WHERE i.account_id = $1) AS indexed,
              COALESCE(SUM(f.message_count), 0) AS total,
              COUNT(f.folder) FILTER (WHERE f.complete) AS folders_complete,
              COUNT(f.folder) FILTER (WHERE NOT f.complete) AS folders_pending,
              MAX(f.synced_at) AS synced_at
         FROM (SELECT $1::uuid AS account_id) a
         LEFT JOIN search_index_mailboxes m ON m.account_id = a.account_id
         LEFT JOIN search_index_folders f ON f.account_id = a.account_id
        GROUP BY m.enabled`,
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
