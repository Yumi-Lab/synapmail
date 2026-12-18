/**
 * The two halves of a mailbox OAuth sign-in, shared by every `app/api/oauth/<provider>`
 * route pair: `startOAuth` sends the browser to the consent page with an anti-CSRF
 * state in an httpOnly cookie; `finishOAuth` checks that state, trades the code for
 * tokens and creates (or re-tokens) the mailbox. The routes themselves only hold the
 * session check, so the reference bench reads their access mode from their own body.
 */
import { NextResponse, type NextRequest } from 'next/server'
import crypto from 'crypto'
import { docsUrl } from './apiInput'
import { query } from './db'
import { encrypt } from './encrypt'
import { exchangeCode, authorizeUrl, isOAuthConfigured, oauthSpec } from './oauth'
import type { OAuthProvider } from './oauthProviders'

const ACCOUNTS_PAGE = '/settings/accounts'
const STATE_TTL_SECONDS = 600
const stateCookie = (provider: OAuthProvider) => `${provider}_oauth_state`

const accountsPage = (req: Request, params: Record<string, string>) =>
  NextResponse.redirect(new URL(`${ACCOUNTS_PAGE}?${new URLSearchParams(params)}`, req.url))

export function startOAuth(req: Request, provider: OAuthProvider): NextResponse {
  if (!isOAuthConfigured(provider)) {
    const spec = oauthSpec(provider)
    return NextResponse.json(
      {
        error: `Sign-in with ${provider} is not configured on this instance: set ${spec.clientIdEnv} and ${spec.clientSecretEnv}`,
        code: 'oauth_provider_not_configured',
        docs: docsUrl(req, 'oauth'),
      },
      { status: 404 }
    )
  }

  const state = crypto.randomBytes(16).toString('hex')
  const res = NextResponse.redirect(authorizeUrl(provider, state))
  res.cookies.set(stateCookie(provider), state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: STATE_TTL_SECONDS,
    path: '/',
  })
  return res
}

export async function finishOAuth(
  req: NextRequest,
  userId: string,
  fallbackEmail: string,
  provider: OAuthProvider
): Promise<NextResponse> {
  const { searchParams } = req.nextUrl
  const error = searchParams.get('error')
  const savedState = req.cookies.get(stateCookie(provider))?.value
  const state = searchParams.get('state')
  const code = searchParams.get('code')
  const response = error
    ? accountsPage(req, { error })
    : !state || state !== savedState
      ? accountsPage(req, { error: 'invalid_state' })
      : !code
        ? accountsPage(req, { error: 'no_code' })
        : await createOrRetoken(req, userId, fallbackEmail, provider, code)
  // One way out, whatever the branch: the single-use state never outlives its callback.
  response.cookies.delete(stateCookie(provider))
  return response
}

async function createOrRetoken(req: Request, userId: string, fallbackEmail: string, provider: OAuthProvider, code: string) {
  try {
    const { accessToken, refreshToken, expiresAt, email } = await exchangeCode(provider, code)
    const accountEmail = email || fallbackEmail

    const existing = await query<{ id: string }>(
      'SELECT id FROM email_accounts WHERE user_id = $1 AND email = $2',
      [userId, accountEmail]
    )

    if (existing.length > 0) {
      await query(
        `UPDATE email_accounts SET
           oauth_access_token = $1, oauth_refresh_token = COALESCE($2, oauth_refresh_token),
           oauth_expires_at = $3, oauth_provider = $4
         WHERE id = $5`,
        [accessToken, refreshToken, expiresAt, provider, existing[0].id]
      )
    } else {
      const spec = oauthSpec(provider)
      // The password column is NOT NULL; a token mailbox never reads it.
      const unusedPassword = encrypt('oauth-not-used')
      await query(
        `INSERT INTO email_accounts
           (user_id, name, email, imap_host, imap_port, imap_secure,
            smtp_host, smtp_port, smtp_secure, username, password_encrypted,
            oauth_provider, oauth_access_token, oauth_refresh_token, oauth_expires_at,
            is_default, color)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [
          userId, spec.accountName, accountEmail,
          spec.imap.host, spec.imap.port, spec.imap.secure,
          spec.smtp.host, spec.smtp.port, spec.smtp.secure,
          accountEmail, unusedPassword,
          provider, accessToken, refreshToken, expiresAt,
          false, spec.color,
        ]
      )
    }

    return accountsPage(req, { success: provider })
  } catch (err) {
    console.error(`${provider} OAuth callback error:`, err)
    return accountsPage(req, { error: String(err) })
  }
}
