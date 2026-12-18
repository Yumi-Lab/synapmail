import type { OAuthProviderSpec } from './oauth'

/**
 * Google: `access_type=offline` is what earns a refresh token, and `prompt=consent`
 * makes Google hand one back on EVERY sign-in — without it, a person who already
 * consented once gets an access token alone, and the mailbox dies after an hour.
 */
export const GOOGLE_OAUTH: OAuthProviderSpec = {
  accountName: 'Gmail',
  color: '#ea4335',
  clientIdEnv: 'GOOGLE_CLIENT_ID',
  clientSecretEnv: 'GOOGLE_CLIENT_SECRET',
  authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  scopes: ['openid', 'email', 'https://mail.google.com/'],
  authorizeParams: { access_type: 'offline', prompt: 'consent' },
  refreshParams: {},
  imap: { host: 'imap.gmail.com', port: 993, secure: true },
  smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
}
