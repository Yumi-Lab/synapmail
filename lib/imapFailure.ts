/**
 * What a mail route answers when the MAIL SERVER fails — one translation,
 * reused by every route that opens an IMAP connection.
 *
 * Measured in production before this (GOAL.md): 471 `IMAP error: Command failed`
 * in six hours, every one a `500 { error: String(err) }` that named neither the
 * mailbox nor the folder — most of them one mailbox whose password the server
 * refuses. A bot cannot act on that; an operator cannot even tell which mailbox.
 *
 * So a failure of the mail server is a 502 whose `code` says WHAT failed and
 * whose body says WHERE (mailbox id + address, folder), and the server log names
 * the same two. A folder the CALLER named that the server does not have is the
 * caller's mistake, refused in 422 like the other inputs (lib/apiInput.ts). An
 * error that is not the mail server's (a database failure, a bug) stays a 500.
 */
import { NextResponse } from 'next/server'
import { API_DOC_PATH } from './apiDocs'
import { appOrigin } from './appOrigin'
import { DOC_ANCHORS, FOLDER_PARAM, refuse, type DocAnchor } from './apiInput'

export type ImapFailureCode = 'imap_auth_failed' | 'imap_folder_not_found' | 'imap_unavailable' | 'imap_command_failed'

/** The folder a mail route reads when the caller names none. */
export const DEFAULT_FOLDER = 'INBOX'

/** How imapflow 1.7 decorates the errors it throws — nothing here is typed by the library. */
type ImapError = Error & {
  code?: string
  authenticationFailed?: boolean
  responseStatus?: string
  responseText?: string
  executedCommand?: string
}

/**
 * Transport-level codes imapflow and Node put on a connection that never worked or
 * stopped working: refused, unreachable, reset, closed by the server, silent greeting.
 */
const CONNECTION_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ETIMEOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
  'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT', 'NoConnection', 'EConnectionClosed', 'ClosedAfterConnectText', 'ClosedAfterConnectTLS',
])

/** `null` when the error is not the mail server's. */
export function classifyImapError(err: unknown): ImapFailureCode | null {
  const e = err as ImapError | null
  if (!e || typeof e !== 'object') return null
  if (e.authenticationFailed) return 'imap_auth_failed'
  // A refused SELECT/EXAMINE is the one way a folder fails to open; the server's text varies
  // (`no such mailbox`, `[NONEXISTENT]`, `Mailbox doesn't exist`), the command does not.
  if (e.responseStatus === 'NO' && /^\S+ (SELECT|EXAMINE) /.test(e.executedCommand ?? '')) return 'imap_folder_not_found'
  if (e.code && CONNECTION_CODES.has(e.code)) return 'imap_unavailable'
  if (e.responseStatus) return 'imap_command_failed'
  return null
}

const DETAIL: Record<ImapFailureCode, string> = {
  imap_auth_failed: 'the mail server refused the mailbox credentials',
  imap_folder_not_found: 'the mail server has no such folder',
  imap_unavailable: 'the mail server could not be reached',
  imap_command_failed: 'the mail server failed the command',
}

export type FailureContext = {
  account: { id: string; email: string } | null
  /** What the caller sent as `folder` — `null` when the route fell back to `DEFAULT_FOLDER`. */
  folderParam: string | null
}

/**
 * The response for an error caught by a mail route. The route calls this from its
 * catch block and returns the result, whatever the error is.
 */
export function imapFailureResponse(req: Request, anchor: DocAnchor, err: unknown, ctx: FailureContext) {
  const code = classifyImapError(err)
  if (!code) return NextResponse.json({ error: String(err) }, { status: 500 })

  const folder = ctx.folderParam ?? DEFAULT_FOLDER
  const e = err as ImapError
  const serverText = e.responseText ?? e.code ?? e.message
  const mailbox = ctx.account ? `${ctx.account.email} (${ctx.account.id})` : 'unknown mailbox'
  console.error(`[${new URL(req.url).pathname}] ${code}: mailbox ${mailbox}, folder ${folder}: ${serverText}`)

  if (code === 'imap_folder_not_found' && ctx.folderParam !== null) {
    return refuse(req, anchor, code, FOLDER_PARAM,
      `folder \`${ctx.folderParam}\` does not exist on the mail server of mailbox ${ctx.account?.email ?? 'unknown'}; list the folders with GET /api/folders`)
  }
  return NextResponse.json({
    error: `${DETAIL[code]} (mailbox ${ctx.account?.email ?? 'unknown'}, folder ${folder}): ${serverText}`,
    code,
    account: ctx.account,
    folder,
    docs: `${appOrigin(req)}${API_DOC_PATH}${DOC_ANCHORS.errors}`,
  }, { status: 502 })
}
