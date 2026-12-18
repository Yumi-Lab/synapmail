/**
 * What the search index stores and searches — pure constants, importable from the
 * schema (`lib/db.ts`), the queries (`lib/searchIndex.ts`) and the screen alike,
 * with no database client behind them.
 */
import { SEARCH_FIELDS, type SearchField } from '@/lib/search'

/**
 * The SQL expression a search matches for each contract field (`SEARCH_FIELDS`),
 * plus the attachment names, which the index can search and IMAP cannot. The
 * trigram indexes are built on these very expressions, so a WHERE written with
 * them is served by the index.
 *
 * `from` is one expression over two columns because the result rows need the name
 * and the address apart, while IMAP `SEARCH FROM` matches the whole header.
 */
export const SEARCH_INDEX_FIELD_SQL: Record<SearchField, string> = {
  from: "(from_name || ' ' || from_address)",
  to: 'to_text',
  cc: 'cc_text',
  subject: 'subject',
}
export const SEARCH_INDEX_ATTACHMENTS_SQL = 'attachment_names'
/**
 * The decoded text of the From/To/Cc headers the server's envelope left empty — the
 * parsed columns above serve the display, this one makes sure every word of such a
 * header is still searchable (`lib/searchIndexer.ts`). Part of the contract fields it
 * comes from, not a field of its own.
 */
export const SEARCH_INDEX_RAW_ADDRESSES_SQL = 'raw_addresses'

/**
 * Every expression a search matches, by index name: the contract fields, the attachment
 * names and the raw header text. The schema builds one trigram index per entry
 * (`search_index_<name>_trgm_idx`) and a query ORs the values, so the two never drift.
 */
export const SEARCH_INDEX_TRIGRAM_SQL: Record<string, string> = {
  ...SEARCH_INDEX_FIELD_SQL,
  attachments: SEARCH_INDEX_ATTACHMENTS_SQL,
  raw_addresses: SEARCH_INDEX_RAW_ADDRESSES_SQL,
}

/** The field the index searches on top of the contract: attachment names, read from the structure. */
export const SEARCH_INDEX_ATTACHMENTS_FIELD = 'attachments'
/** What a search answered from the index covered — the `fields` of such a response. */
export const SEARCH_INDEX_FIELDS = [...SEARCH_FIELDS, SEARCH_INDEX_ATTACHMENTS_FIELD] as const
export type SearchedField = typeof SEARCH_INDEX_FIELDS[number]

/** The extension that serves substring search; absent = the index cannot be enabled. */
export const TRIGRAM_EXTENSION = 'pg_trgm'
