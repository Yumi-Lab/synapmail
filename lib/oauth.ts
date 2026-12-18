/**
 * OAuth2 for mailboxes — ONE table, keyed by `oauth_provider`, read by the consent
 * URL, the code exchange, the token refresh and the switch that shows each button.
 *
 * Measured before this: `lib/imap.ts` and `lib/smtp.ts` each refreshed through
 * Microsoft's endpoint whatever the provider column said. A Google mailbox would have
 * worked for an hour. The refresh now lives here once, and asks the provider's own
 * endpoint.
 */
import { appOrigin } from './appOrigin'
import { query } from './db'
import { GOOGLE_OAUTH } from './googleOAuth'
import { MICROSOFT_OAUTH } from './msOAuth'
import { OAUTH_PROVIDER_IDS, oauthStartPath, type OAuthProvider } from './oauthProviders'

export interface OAuthProviderSpec {
  /** Name of the mailbox created by the callback, as the account list shows it. */
  accountName: string
  color: string
  /** Names of the variables holding the client credentials, read at RUN time. */
  clientIdEnv: string
  clientSecretEnv: string
  authorizeUrl: string
  tokenUrl: string
  scopes: readonly string[]
  /** Provider-specific extras of the consent URL (offline access, consent, response mode). */
  authorizeParams: Record<string, string>
  /** Provider-specific extras of the refresh grant. */
  refreshParams: Record<string, string>
  imap: { host: string; port: number; secure: boolean }
  smtp: { host: string; port: number; secure: boolean }
}

const SPECS: Record<OAuthProvider, OAuthProviderSpec> = { microsoft: MICROSOFT_OAUTH, google: GOOGLE_OAUTH }

export function oauthSpec(provider: string | null | undefined): OAuthProviderSpec {
  const spec = provider ? SPECS[provider as OAuthProvider] : undefined
  if (!spec) throw new Error(`Unknown OAuth provider "${provider}"`)
  return spec
}

/** Read through the variable's NAME so the value is the deployment's, never the build's. */
const env = (name: string) => process.env[name]?.trim() || undefined

export function isOAuthConfigured(provider: OAuthProvider): boolean {
  const spec = SPECS[provider]
  return Boolean(env(spec.clientIdEnv) && env(spec.clientSecretEnv))
}

/** The providers whose button may be shown and whose route may answer. */
export const configuredOAuthProviders = (): OAuthProvider[] => OAUTH_PROVIDER_IDS.filter(isOAuthConfigured)

const redirectUri = (provider: OAuthProvider) => `${appOrigin()}${oauthStartPath(provider)}/callback`

export function authorizeUrl(provider: OAuthProvider, state: string): string {
  const spec = oauthSpec(provider)
  const params = new URLSearchParams({
    client_id: env(spec.clientIdEnv) ?? '',
    response_type: 'code',
    redirect_uri: redirectUri(provider),
    scope: spec.scopes.join(' '),
    state,
    ...spec.authorizeParams,
  })
  return `${spec.authorizeUrl}?${params}`
}

interface TokenResponse {
  access_token: string
  refresh_token?: string
  expires_in: number
  id_token?: string
  error_description?: string
}

async function tokenRequest(spec: OAuthProviderSpec, form: Record<string, string>, failure: string): Promise<TokenResponse> {
  const res = await fetch(spec.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env(spec.clientIdEnv) ?? '',
      client_secret: env(spec.clientSecretEnv) ?? '',
      ...form,
    }),
  })
  const data = (await res.json()) as TokenResponse
  if (!res.ok) throw new Error(data.error_description ?? failure)
  return data
}

/** The address inside the id_token (a JWT: base64 payload, not verified — the provider just issued it over TLS). */
function emailFromIdToken(idToken: string | undefined): string {
  if (!idToken) return ''
  try {
    const payload = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64').toString())
    return payload.email ?? payload.preferred_username ?? ''
  } catch {
    return ''
  }
}

export interface TokenResult {
  accessToken: string
  /** `null` when the provider sent none: the stored one is kept, never overwritten. */
  refreshToken: string | null
  expiresAt: number
  email: string
}

export async function exchangeCode(provider: OAuthProvider, code: string): Promise<TokenResult> {
  const data = await tokenRequest(
    oauthSpec(provider),
    { code, redirect_uri: redirectUri(provider), grant_type: 'authorization_code' },
    'Token exchange failed'
  )
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    expiresAt: Date.now() + data.expires_in * 1000,
    email: emailFromIdToken(data.id_token),
  }
}

export async function refreshAccessToken(
  provider: string | null | undefined,
  refreshToken: string
): Promise<Omit<TokenResult, 'email'>> {
  const spec = oauthSpec(provider)
  const data = await tokenRequest(
    spec,
    { refresh_token: refreshToken, grant_type: 'refresh_token', ...spec.refreshParams },
    'Token refresh failed'
  )
  // Microsoft rotates the refresh token on each renewal; Google answers without one.
  return { accessToken: data.access_token, refreshToken: data.refresh_token ?? null, expiresAt: Date.now() + data.expires_in * 1000 }
}

/** The token columns of a mailbox, as `lib/accounts.ts` `toImapConfig()` names them. */
export interface OAuthAccount {
  id?: string
  oauthProvider?: string | null
  oauthAccessToken?: string | null
  oauthRefreshToken?: string | null
  oauthExpiresAt?: number | null
}

/**
 * The access token to authenticate with now: the stored one while it has more than a
 * minute left, otherwise a fresh one from the mailbox's OWN provider, persisted when
 * the mailbox has an id. The one refresh both IMAP and SMTP go through.
 */
export async function freshAccessToken(account: OAuthAccount): Promise<string> {
  const expiresAt = account.oauthExpiresAt ?? 0
  if (Date.now() <= expiresAt - 60_000 || !account.oauthRefreshToken) return account.oauthAccessToken!

  const refreshed = await refreshAccessToken(account.oauthProvider, account.oauthRefreshToken)
  if (account.id) {
    await query(
      `UPDATE email_accounts SET oauth_access_token = $1, oauth_expires_at = $2,
         oauth_refresh_token = COALESCE($3, oauth_refresh_token) WHERE id = $4`,
      [refreshed.accessToken, refreshed.expiresAt, refreshed.refreshToken, account.id]
    )
  }
  return refreshed.accessToken
}
