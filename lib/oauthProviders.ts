/**
 * The OAuth providers a mailbox can authenticate through, and the route that starts
 * each consent flow. Client-safe on purpose: the account screens read the ids and the
 * path from here, the server table (`lib/oauth.ts`) is keyed by the same ids.
 */
export const OAUTH_PROVIDER_IDS = ['microsoft', 'google'] as const

export type OAuthProvider = (typeof OAUTH_PROVIDER_IDS)[number]

export const isOAuthProvider = (value: unknown): value is OAuthProvider =>
  OAUTH_PROVIDER_IDS.includes(value as OAuthProvider)

/** Where the browser is sent to start a provider's consent flow: `app/api/oauth/<provider>`. */
export const oauthStartPath = (provider: OAuthProvider) => `/api/oauth/${provider}`
