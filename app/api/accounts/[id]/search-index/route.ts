import { NextResponse } from 'next/server'
import { auth } from '@/lib/auth'
import { query } from '@/lib/db'
import { appOrigin } from '@/lib/appOrigin'
import { API_DOC_PATH } from '@/lib/apiDocs'
import { getSearchIndexStatus, setSearchIndexEnabled } from '@/lib/searchIndex'
import { TRIGRAM_EXTENSION } from '@/lib/searchIndexFields'

export const dynamic = 'force-dynamic'

/**
 * The switch of a mailbox's search index. OWNER and SESSION only, like
 * `PATCH /api/accounts/[id]`: a delegate or an API key never turns on the storage
 * of a mailbox that is not theirs, nor erases it.
 */

/** Where the reference describes these routes — the anchor of the PUT heading in `docs/API.md`. */
const DOC_ANCHOR = '#put-apiaccountsidsearch-index--session-only'

const BODY_KEYS = ['enabled'] as const

// Postgres refuses a non-UUID against the `id` column with an error, which would turn a
// caller's typo into a 500. `lib/ged/documents.ts` has this test, but this route must
// stand alone upstream, where that module does not exist.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * A refused input says WHAT was wrong, WHERE, and where the right shape is written,
 * so that an agent corrects itself and retries without a human: the field is
 * named, the code is stable, the link reaches the route's own section.
 */
function refuse(req: Request, code: 'invalid_id' | 'invalid_body', field: string, message: string) {
  return NextResponse.json(
    { error: message, code, field, docs: `${appOrigin(req)}${API_DOC_PATH}${DOC_ANCHOR}` },
    { status: 422 }
  )
}

const invalidId = (req: Request) => refuse(req, 'invalid_id', 'id', 'id must be a mailbox UUID')
const invalidBody = (req: Request, field: string, message: string) => refuse(req, 'invalid_body', field, message)

async function ownedAccount(accountId: string, userId: string): Promise<boolean> {
  const rows = await query('SELECT 1 FROM email_accounts WHERE id = $1 AND user_id = $2', [accountId, userId])
  return rows.length > 0
}

export async function GET(req: Request, { params }: { params: { id: string } }) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!UUID_RE.test(params.id)) return invalidId(req)
  if (!(await ownedAccount(params.id, session.user.id))) {
    return NextResponse.json({ error: 'Account not found' }, { status: 404 })
  }
  try {
    return NextResponse.json({ data: await getSearchIndexStatus(params.id) })
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 })
  }
}

export async function PUT(req: Request, { params }: { params: { id: string } }) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!UUID_RE.test(params.id)) return invalidId(req)
  if (!(await ownedAccount(params.id, session.user.id))) {
    return NextResponse.json({ error: 'Account not found' }, { status: 404 })
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return invalidBody(req, 'body', 'body must be a JSON object')
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return invalidBody(req, 'body', 'body must be a JSON object')
  }
  const unknown = Object.keys(body).find(k => !(BODY_KEYS as readonly string[]).includes(k))
  if (unknown) return invalidBody(req, unknown, `unknown field \`${unknown}\``)
  const { enabled } = body as { enabled?: unknown }
  if (typeof enabled !== 'boolean') return invalidBody(req, 'enabled', 'enabled must be a boolean')

  try {
    if (enabled) {
      const status = await getSearchIndexStatus(params.id)
      // Not an input error: the database lacks the extension, nothing the caller
      // sent can change that. Named, never silently degraded to the IMAP path.
      if (!status.available) {
        return NextResponse.json(
          { error: `search index unavailable: the ${TRIGRAM_EXTENSION} extension is not installed on this database`, code: 'search_index_unavailable' },
          { status: 409 }
        )
      }
    }
    await setSearchIndexEnabled(params.id, enabled)
    return NextResponse.json({ data: await getSearchIndexStatus(params.id) })
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 })
  }
}
