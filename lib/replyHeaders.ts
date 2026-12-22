/**
 * The threading headers (RFC 5322 §3.6.4) in ONE shape, whatever hands them over: mailparser
 * gives `references` as a string or an array of `<id>`, the IMAP envelope hands `In-Reply-To`
 * raw, a raw header section is folded over several lines. The shape is the one
 * `POST /api/messages/send` accepts, so a reader copies a value without transforming it:
 * `<id>` tokens one space apart, in header order; `null` when the header is absent — never
 * `''`, never a default. A token without brackets is not an identifier and is dropped: a
 * bare word would be an invented one.
 */

/** One `<id>` token; whitespace of a folded header is not part of an identifier. */
const MESSAGE_ID_TOKEN = /<[^<>\s]+>/g

export function normalizeReferences(value: string | readonly string[] | null | undefined): string | null {
  const text = Array.isArray(value) ? value.join(' ') : (value as string | null | undefined) ?? ''
  const ids = text.match(MESSAGE_ID_TOKEN)
  return ids ? ids.join(' ') : null
}

/** The FIRST identifier: `In-Reply-To` names one parent, a broken header may list several. */
export function normalizeInReplyTo(value: string | null | undefined): string | null {
  return normalizeReferences(value)?.split(' ')[0] ?? null
}
