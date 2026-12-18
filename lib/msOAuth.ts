import type { OAuthProviderSpec } from './oauth'

const TENANT = 'consumers'
const SCOPES = [
  'openid',
  'email',
  'profile',
  'offline_access',
  'https://outlook.office.com/IMAP.AccessAsUser.All',
  'https://outlook.office.com/SMTP.Send',
]

export const MICROSOFT_OAUTH: OAuthProviderSpec = {
  accountName: 'Live / Outlook',
  color: '#0078d4',
  clientIdEnv: 'MICROSOFT_CLIENT_ID',
  clientSecretEnv: 'MICROSOFT_CLIENT_SECRET',
  authorizeUrl: `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`,
  tokenUrl: `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`,
  scopes: SCOPES,
  authorizeParams: { response_mode: 'query' },
  // Microsoft hands back a token for the scopes repeated here; without them it may narrow.
  refreshParams: { scope: SCOPES.join(' ') },
  imap: { host: 'outlook.office365.com', port: 993, secure: true },
  smtp: { host: 'smtp-mail.outlook.com', port: 587, secure: false },
}
