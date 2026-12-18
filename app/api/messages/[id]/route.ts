import { NextResponse } from 'next/server'
import { authorize } from '@/lib/apiAuth'
import { getAccessibleAccount } from '@/lib/accountAccess'
import { DEFAULT_FLAG_KEY, flagByKey } from '@/lib/flags'
import { getMessage, deleteMessage, markRead, setFlagBulk } from '@/lib/imap'
import { applyReadChange } from '@/lib/unreadCount'
import { guardApiPayload, isMachineRequest } from '@/lib/promptGuard'
import { withApiLog } from '@/lib/apiLog'
import { MESSAGE_PARAMS, refuseInvalidAccount, refuseInvalidUid, refuseUnknownParam, type DocAnchor } from '@/lib/apiInput'
import { DEFAULT_FOLDER, imapFailureResponse } from '@/lib/imapFailure'

export const dynamic = 'force-dynamic'

type AccountRow = {
  id: string; email: string; imap_host: string; imap_port: number; imap_secure: boolean;
  username: string; password_encrypted: string; prompt_guard: boolean;
  oauth_provider: string | null; oauth_access_token: string | null;
  oauth_refresh_token: string | null; oauth_expires_at: number | null;
}

function refusedInput(req: Request, anchor: DocAnchor, uid: string) {
  return refuseUnknownParam(req, anchor, MESSAGE_PARAMS)
    ?? refuseInvalidUid(req, anchor, uid)
    ?? refuseInvalidAccount(req, anchor, new URL(req.url).searchParams.get('account'))
}

function accountConfig(account: AccountRow) {
  return {
    id: account.id,
    imapHost: account.imap_host,
    imapPort: account.imap_port,
    imapSecure: account.imap_secure,
    username: account.username,
    passwordEncrypted: account.password_encrypted,
    oauthProvider: account.oauth_provider,
    oauthAccessToken: account.oauth_access_token,
    oauthRefreshToken: account.oauth_refresh_token,
    oauthExpiresAt: account.oauth_expires_at,
  }
}

async function getHandler(
  req: Request,
  { params }: { params: { id: string } }
) {
  const gate = await authorize(req)
  if ('denied' in gate) return gate.denied
  const authCtx = gate.ctx

  const refused = refusedInput(req, 'message', params.id)
  if (refused) return refused
  const { searchParams } = new URL(req.url)
  const accountId = searchParams.get('account')
  const folderParam = searchParams.get('folder')
  const folder = folderParam ?? DEFAULT_FOLDER

  if (!accountId) return NextResponse.json({ error: 'account param required' }, { status: 400 })

  let account: AccountRow | null = null
  try {
    account = await getAccessibleAccount(accountId, authCtx.id, [])
    if (!account) return NextResponse.json({ error: 'Account not found' }, { status: 404 })

    const message = await getMessage(accountConfig(account), folder, params.id)
    if (!message) return NextResponse.json({ error: 'Message not found' }, { status: 404 })

    return NextResponse.json(guardApiPayload({ ...message, accountId }, {
      enabled: isMachineRequest(req) && account.prompt_guard,
    }))
  } catch (err) {
    return imapFailureResponse(req, 'message', err, { account, folderParam })
  }
}

async function patchHandler(
  req: Request,
  { params }: { params: { id: string } }
) {
  const gate = await authorize(req)
  if ('denied' in gate) return gate.denied
  const authCtx = gate.ctx

  const refused = refusedInput(req, 'messagePatch', params.id)
  if (refused) return refused
  const { searchParams } = new URL(req.url)
  const accountId = searchParams.get('account')
  const folderParam = searchParams.get('folder')
  const folder = folderParam ?? DEFAULT_FOLDER

  if (!accountId) return NextResponse.json({ error: 'account param required' }, { status: 400 })

  let account: AccountRow | null = null
  try {
    const body = await req.json()
    // `flag` porte la couleur (lib/flags.ts) ; `isStarred` reste accepté et vaut
    // la couleur par défaut, pour ne rien casser des appels existants.
    const { isRead, isStarred, flag } = body as
      { isRead?: boolean; isStarred?: boolean; flag?: string | null }

    account = await getAccessibleAccount(accountId, authCtx.id, ['organize'])
    if (!account) return NextResponse.json({ error: 'Account not found' }, { status: 404 })

    const config = accountConfig(account)

    if (isRead !== undefined) {
      await markRead(config, folder, params.id, isRead)
      // Le compteur suit l'action, sinon il reste faux jusqu'au balayage du
      // planificateur — trois minutes plus tard. Voir lib/unreadCount.ts.
      await applyReadChange(account.id, folder, [params.id], isRead)
    }
    if (flag !== undefined) {
      if (flag !== null && !flagByKey(flag)) {
        return NextResponse.json({ error: 'Unknown flag' }, { status: 400 })
      }
      await setFlagBulk(config, folder, [params.id], flag)
    } else if (isStarred !== undefined) {
      await setFlagBulk(config, folder, [params.id], isStarred ? DEFAULT_FLAG_KEY : null)
    }

    return NextResponse.json({ success: true })
  } catch (err) {
    return imapFailureResponse(req, 'messagePatch', err, { account, folderParam })
  }
}

async function deleteHandler(
  req: Request,
  { params }: { params: { id: string } }
) {
  const gate = await authorize(req)
  if ('denied' in gate) return gate.denied
  const authCtx = gate.ctx

  const refused = refusedInput(req, 'messageDelete', params.id)
  if (refused) return refused
  const { searchParams } = new URL(req.url)
  const accountId = searchParams.get('account')
  const folderParam = searchParams.get('folder')
  const folder = folderParam ?? DEFAULT_FOLDER

  if (!accountId) return NextResponse.json({ error: 'account param required' }, { status: 400 })

  let account: AccountRow | null = null
  try {
    account = await getAccessibleAccount(accountId, authCtx.id, ['delete'])
    if (!account) return NextResponse.json({ error: 'Account not found' }, { status: 404 })

    await deleteMessage(accountConfig(account), folder, params.id)
    return NextResponse.json({ success: true })
  } catch (err) {
    return imapFailureResponse(req, 'messageDelete', err, { account, folderParam })
  }
}

// Le journal se termine avec la réponse : statut et durée n'existent qu'ici. Voir lib/apiLog.ts.
export const DELETE = withApiLog(deleteHandler)
export const GET = withApiLog(getHandler)
export const PATCH = withApiLog(patchHandler)
