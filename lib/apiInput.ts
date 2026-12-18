/**
 * What the mail-reading routes accept from a caller, and how the rest is refused.
 *
 * A caller of these routes is usually a program holding a Bearer key: it has to
 * read the refusal, correct itself and retry without a human. So nothing is
 * guessed and nothing is silently defaulted — a refusal names what was wrong,
 * where, what is accepted instead, and where the reference describes the route.
 * Measured before this, over a week of key logs: an e-mail address given as the
 * mailbox id became a 500 from Postgres (`invalid input syntax for type uuid`),
 * `/api/messages/None` became an IMAP failure, and `?accountId=` was ignored so
 * the DEFAULT mailbox was served in place of the one the caller meant.
 *
 * Every refusal is `422 { error, code, field, docs }` — the shape the newest
 * routes already use — and happens BEFORE any database or mail-server access.
 */
import { NextResponse } from 'next/server'
import { API_DOC_PATH } from './apiDocs'
import { appOrigin } from './appOrigin'
import { ACCOUNT_PARAM_KEYS, MAILBOX_ACCESS_ANCHOR, URL_ACCOUNT_PARAM, refuseAccountInput, unknownAccountParam } from './apiKeyAccounts'
import { SCOPE_PARAM, SEARCH_PARAM, STREAM_PARAM } from './search'

/** Postgres refuses anything else against a uuid column — with a 500, unless caught here first. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** An IMAP uid is a positive 32-bit integer; the mail server fails the command on anything else. */
export const UID_RE = /^[1-9]\d{0,9}$/

export const ACCOUNT_PARAM = URL_ACCOUNT_PARAM
export const FOLDER_PARAM = 'folder'

export type RefusalCode = 'invalid_id' | 'invalid_uid' | 'invalid_param' | 'unknown_param' | 'imap_folder_not_found'

/**
 * The query parameters each route reads — the whole list, so that an unknown one
 * is refused instead of ignored. The web client's own requests are replayed against
 * these lists by `scripts/check-api-refusals.mjs`: a name added on one side only
 * fails that bench.
 */
export const MESSAGES_PARAMS = [ACCOUNT_PARAM, FOLDER_PARAM, 'filter', 'page', 'perPage', 'sort'] as const
export const SEARCH_PARAMS = [SEARCH_PARAM, FOLDER_PARAM, ACCOUNT_PARAM, SCOPE_PARAM, STREAM_PARAM] as const
export const THREAD_PARAMS = ['subject', FOLDER_PARAM, ACCOUNT_PARAM] as const
export const MESSAGE_PARAMS = [ACCOUNT_PARAM, FOLDER_PARAM] as const
export const ATTACHMENT_PARAMS = [ACCOUNT_PARAM, FOLDER_PARAM, 'inline'] as const
export const FOLDERS_PARAMS = [ACCOUNT_PARAM] as const

/**
 * Where `docs/API.md` describes each route: the GitHub-style slug of its heading.
 * The bench recomputes every slug from the document and fails on one that no
 * heading produces — a link that lands on nothing is not a link.
 */
export const DOC_ANCHORS = {
  messages: '#get-apimessagesaccountfolderpageperpagefilter--bearer-messagesread',
  message: '#get-apimessagesidaccountfolder--bearer-messagesread',
  messagePatch: '#patch-apimessagesidaccountfolder--bearer-messageswrite',
  messageDelete: '#delete-apimessagesidaccountfolder--bearer-messageswrite',
  attachment: '#get-apimessagesidattachmentpartidaccountfolderinline--bearer-messagesread',
  search: '#get-apimessagessearchqfolderaccountscopestream--bearer-messagesread',
  thread: '#get-apimessagesthreadsubjectfolderaccount--bearer-messagesread',
  folders: '#get-apifoldersaccountid--bearer-foldersread',
  errors: '#errors',
  mailboxAccess: MAILBOX_ACCESS_ANCHOR,
} as const

export type DocAnchor = keyof typeof DOC_ANCHORS

/** A value echoed back in a message is bounded: the caller sent it, the log line should not carry a novel. */
const quote = (value: string) => `\`${value.length > 80 ? `${value.slice(0, 77)}...` : value}\``

export function refuse(req: Request, anchor: DocAnchor, code: RefusalCode, field: string, message: string) {
  return NextResponse.json(
    { error: message, code, field, docs: `${appOrigin(req)}${API_DOC_PATH}${DOC_ANCHORS[anchor]}` },
    { status: 422 }
  )
}

/**
 * The accepted name a stray one most likely meant: `per_page` → `perPage`,
 * `Folder` → `folder`. Letters only, case aside; none when nothing matches.
 */
function meant(name: string, accepted: readonly string[]): string | undefined {
  const letters = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '')
  return accepted.find(a => letters(name).startsWith(letters(a)))
}

/**
 * The first query parameter the route does not read, refused with the name it
 * most likely meant. Checked BEFORE the values: a caller who misspelled the
 * mailbox parameter is told so, not told that the default mailbox is absent.
 * `?accountId=` is the gate's refusal (`unknown_account_param`), raised here for a
 * session exactly as the gate raises it for a key — never a second code for it.
 */
export function refuseUnknownParam(req: Request, anchor: DocAnchor, accepted: readonly string[]) {
  for (const name of Array.from(new URL(req.url).searchParams.keys())) {
    if (accepted.includes(name)) continue
    if ((ACCOUNT_PARAM_KEYS as readonly string[]).includes(name)) return refuseAccountInput(req, unknownAccountParam(name))
    const hint = meant(name, accepted)
    return refuse(req, anchor, 'unknown_param', name,
      `unknown query parameter ${quote(name)}: ${hint ? `use ${quote(hint)}` : `accepted: ${accepted.join(', ')}`}`)
  }
  return null
}

/** The mailbox parameter, when present, must be a UUID — otherwise Postgres, not the caller, gets the error. */
export function refuseInvalidAccount(req: Request, anchor: DocAnchor, value: string | null) {
  if (value === null || UUID_RE.test(value)) return null
  return refuse(req, anchor, 'invalid_id', ACCOUNT_PARAM,
    `${ACCOUNT_PARAM} must be a mailbox UUID, got ${quote(value)}`)
}

/** The path `id` of a message route is its IMAP uid, a positive integer. */
export function refuseInvalidUid(req: Request, anchor: DocAnchor, value: string) {
  if (UID_RE.test(value)) return null
  return refuse(req, anchor, 'invalid_uid', 'id',
    `id must be the message's IMAP uid, a positive integer, got ${quote(value)}`)
}

/** `page` and `perPage`, when present, are positive integers — `parseInt` would hand NaN to the mail server. */
export function refuseInvalidPositiveInt(req: Request, anchor: DocAnchor, name: string, value: string | null) {
  if (value === null || /^[1-9]\d*$/.test(value)) return null
  return refuse(req, anchor, 'invalid_param', name, `${name} must be a positive integer, got ${quote(value)}`)
}
