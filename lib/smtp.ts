import nodemailer from 'nodemailer'
import { decrypt } from './encrypt'
import { freshAccessToken } from './oauth'
import { htmlToText, wrapHtmlDocument } from './html'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const MailComposer = require('nodemailer/lib/mail-composer') as new (opts: Record<string, unknown>) => {
  compile(): { build(cb: (err: Error | null, buf: Buffer) => void): void }
}

interface SmtpConfig {
  id?: string
  smtpHost: string
  smtpPort: number
  smtpSecure: boolean
  username: string
  passwordEncrypted: string
  oauthProvider?: string | null
  oauthAccessToken?: string | null
  oauthRefreshToken?: string | null
  oauthExpiresAt?: number | null
}

export interface SendMailOptions {
  from: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  html?: string
  text?: string
  inReplyTo?: string
  references?: string
  dispositionNotificationTo?: string
  attachments?: Array<{
    filename: string
    content: Buffer | string
    contentType: string
  }>
}

async function getSmtpAuth(config: SmtpConfig) {
  if (config.oauthProvider && config.oauthAccessToken) {
    return { type: 'OAuth2' as const, user: config.username, accessToken: await freshAccessToken(config) }
  }
  return { user: config.username, pass: decrypt(config.passwordEncrypted) }
}

function toMailOptions(options: SendMailOptions) {
  // Ensure outgoing HTML is a full document (avoids SpamAssassin HTML_MIME_NO_HTML_TAG)
  // and derive a text/plain fallback (avoids MIME_HTML_ONLY flag).
  const finalHtml = options.html ? wrapHtmlDocument(options.html) : undefined
  const finalText = options.text ?? (options.html ? htmlToText(options.html) : undefined)

  return {
    from: options.from,
    to: options.to.join(', '),
    cc: options.cc?.join(', '),
    bcc: options.bcc?.join(', '),
    subject: options.subject,
    html: finalHtml,
    text: finalText,
    inReplyTo: options.inReplyTo,
    references: options.references,
    attachments: options.attachments,
    headers: options.dispositionNotificationTo
      ? { 'Disposition-Notification-To': options.dispositionNotificationTo }
      : undefined,
  }
}

const buildMime = (mailOptions: Record<string, unknown>) =>
  new Promise<Buffer>((resolve, reject) => {
    new MailComposer(mailOptions).compile().build(
      (err: Error | null, buf: Buffer) => err ? reject(err) : resolve(buf)
    )
  })

/**
 * Le message MIME, et RIEN d'autre : aucun transport n'est ouvert ici.
 *
 * `sendMail` fabriquait et envoyait dans la même fonction — le `raw` ne sortait
 * jamais sans qu'un envoi soit parti. Un brouillon a besoin du MÊME message, sans
 * l'envoi. La séparation rend « rien n'est envoyé » STRUCTUREL et pas seulement
 * mesuré : `createTransport`, `verify()` et `sendMail()` restent hors de cette
 * fonction, qui n'a aucun moyen d'atteindre un serveur SMTP — elle ne reçoit même
 * pas les identifiants de la boîte.
 */
export const composeMail = (options: SendMailOptions): Promise<Buffer> =>
  buildMime(toMailOptions(options) as Record<string, unknown>)

export async function sendMail(config: SmtpConfig, options: SendMailOptions): Promise<{ messageId: string; raw: Buffer }> {
  const auth = await getSmtpAuth(config)
  const transporter = nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecure,
    auth,
    tls: { rejectUnauthorized: false },
  })

  const mailOptions = toMailOptions(options)

  // Build raw MIME buffer for IMAP append to Sent folder
  const raw = await buildMime(mailOptions as Record<string, unknown>)

  await transporter.verify()
  const info = await transporter.sendMail(mailOptions)
  return { messageId: info.messageId, raw }
}

export async function verifySmtp(config: SmtpConfig): Promise<boolean> {
  try {
    const auth = await getSmtpAuth(config)
    const transporter = nodemailer.createTransport({
      host: config.smtpHost,
      port: config.smtpPort,
      secure: config.smtpSecure,
      auth,
      tls: { rejectUnauthorized: false },
    })
    await transporter.verify()
    return true
  } catch {
    return false
  }
}
