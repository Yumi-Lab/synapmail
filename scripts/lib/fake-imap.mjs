/**
 * A fake IMAP server on the loopback, for the benches of the search index (lane
 * `search-index`). SYNTHETIC mailboxes only: the bench builds the folders and the
 * messages in memory, points an `email_accounts` row at `127.0.0.1:<port>`, and the
 * PRODUCT code (`lib/imap.ts` through imapflow) talks to it exactly as it would to a
 * real server. No real mailbox, credential or mail is ever involved.
 *
 * What it speaks — enough of RFC 3501 (+ UIDPLUS, MOVE) for imapflow 1.7.2's session
 * start and for what the indexer, the search and the mutations send:
 *   CAPABILITY, LOGIN, NAMESPACE-less `LIST "" ""`, LIST, LSUB, STATUS, SELECT/EXAMINE,
 *   UID SEARCH (ALL, SEEN/UNSEEN, FLAGGED/UNFLAGGED, UID set, FROM/TO/CC/SUBJECT/TEXT/BODY,
 *   OR, NOT, parentheses, CHARSET), UID SORT (REVERSE DATE / DATE, then the same keys — only
 *   when started with `sort: true`, which also announces `SORT` in CAPABILITY), UID FETCH (UID, FLAGS,
 *   INTERNALDATE, RFC822.SIZE, ENVELOPE, BODYSTRUCTURE, BODY.PEEK[HEADER.FIELDS (...)] — the raw header
 *   lines — and BODY[...] / RFC822, which answer the synthetic message (`BODY[]`: header block then
 *   body; a part: the body) so that a bench can PROVE the indexer never asks for them), UID STORE, EXPUNGE / UID
 *   EXPUNGE, UID COPY / UID MOVE, CREATE / RENAME / DELETE, NOOP, CLOSE, LOGOUT. Literal arguments (`{n}`) are
 *   accepted: imapflow sends non-ASCII search terms that way.
 *
 * Every command line received is appended to `log` (literals inlined), so a bench can
 * assert on WHAT was asked, not only on what came back; `connections` keeps the same lines
 * per connection, so a bench can tell which connection asked, and count them.
 *
 * The IMAP quirk the indexer must survive is reproduced on purpose: `UID n:*` with `n`
 * above the highest UID still returns the LAST message (RFC 3501 §6.4.8). So is the
 * server-side envelope failure seen in production: a message with `envelopeEmpty:
 * ['to']` answers NIL for `to` in its ENVELOPE while `SEARCH TO` and the raw `To` header
 * (`rawHeaders: { To: '...' }` to override its text) still carry the address.
 *
 *   const imap = await startFakeImap({ user, pass, folders: { INBOX: { messages: [...] } } })
 *   imap.folders.INBOX.messages.push(imap.message({ uid: 9, subject: 'new' }))
 *   await imap.close()
 */
import { createServer } from 'node:net'

const quote = s => `"${String(s).replace(/(["\\])/g, '\\$1')}"`
const nstring = s => (s === null || s === undefined || s === '' ? 'NIL' : quote(s))
/** Non-ASCII header text goes out RFC 2047-encoded, as a real server hands it over. */
const headerWord = s => (/[^\x20-\x7e]/.test(s) ? `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=` : s)
const addressList = list => (list?.length
  ? `(${list.map(a => {
    const at = a.address.lastIndexOf('@')
    return `(${nstring(a.name ? headerWord(a.name) : null)} NIL ${quote(a.address.slice(0, at))} ${quote(a.address.slice(at + 1))})`
  }).join('')})`
  : 'NIL')
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const internalDate = d => {
  const p = n => String(n).padStart(2, '0')
  return `${p(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`
}

/** The server's parse of an address header — NIL when the bench says it failed. */
const envelopeList = (m, field, list) => (m.envelopeEmpty.includes(field) ? 'NIL' : addressList(list))
const envelope = m => [
  quote(m.date.toUTCString()),
  nstring(headerWord(m.subject ?? '')),
  envelopeList(m, 'from', [m.from]), envelopeList(m, 'from', [m.from]), envelopeList(m, 'from', [m.from]),
  envelopeList(m, 'to', m.to), envelopeList(m, 'cc', m.cc), 'NIL',
  nstring(m.inReplyTo), nstring(m.messageId),
].join(' ')

/** The raw header lines of the fields asked, as a server hands them over: From/To/Cc with RFC 2047
 *  names (a message's `rawHeaders` override wins), the other fields from the message itself. */
const addressHeader = list => list.map(a => (a.name ? `${headerWord(a.name)} <${a.address}>` : a.address)).join(', ')
const RAW_HEADER = { FROM: m => addressHeader([m.from]), TO: m => addressHeader(m.to), CC: m => addressHeader(m.cc) }
const OTHER_HEADER = { SUBJECT: m => m.subject ?? '', DATE: m => m.date.toUTCString(), 'MESSAGE-ID': m => m.messageId ?? '', 'IN-REPLY-TO': m => m.inReplyTo ?? '' }
const rawHeaders = (m, fields) => fields.map(f => {
  const k = f.toUpperCase()
  const value = m.rawHeaders[k] ?? RAW_HEADER[k]?.(m) ?? OTHER_HEADER[k]?.(m) ?? m.headers[f.toLowerCase()]
  return value ? `${f}: ${value}\r\n` : ''
}).join('') + '\r\n'

const textPart = m => `("text" "plain" ("charset" "utf-8") NIL NIL "7bit" ${Buffer.byteLength(m.body)} ${m.body.split('\n').length} NIL NIL NIL NIL)`
const attachmentPart = name =>
  `("application" "octet-stream" ("name" ${quote(headerWord(name))}) NIL NIL "base64" 1024 NIL ("attachment" ("filename" ${quote(headerWord(name))})) NIL NIL)`
const bodyStructure = m => (m.attachments.length
  ? `(${textPart(m)}${m.attachments.map(attachmentPart).join('')} "mixed" ("boundary" "synthetic") NIL NIL NIL)`
  : textPart(m))

/** The header text a SEARCH key matches, per field — substring, case-insensitive, like a server. */
const addressText = list => (list ?? []).map(a => `${a.name ?? ''} <${a.address}>`).join(', ')
const FIELD_TEXT = {
  FROM: m => addressText([m.from]),
  TO: m => addressText(m.to),
  CC: m => addressText(m.cc),
  SUBJECT: m => m.subject ?? '',
  TEXT: m => `${addressText([m.from])} ${addressText(m.to)} ${addressText(m.cc)} ${m.subject} ${m.body}`,
  BODY: m => m.body,
}
const contains = (hay, needle) => hay.toLowerCase().includes(needle.toLowerCase())

/** Tokens of one command line: atoms, quoted strings, parenthesised lists (kept as nested arrays). */
function tokenize(line) {
  const out = []
  const stack = [out]
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    if (ch === ' ') { i += 1; continue }
    if (ch === '(') { const l = []; stack[stack.length - 1].push(l); stack.push(l); i += 1; continue }
    if (ch === ')') { stack.pop(); i += 1; continue }
    if (ch === '"') {
      let s = ''; i += 1
      while (i < line.length && line[i] !== '"') { if (line[i] === '\\') i += 1; s += line[i]; i += 1 }
      i += 1
      stack[stack.length - 1].push({ str: s })
      continue
    }
    if (ch === '\u0000') { // a literal, inlined by the reader as \0<text>\0
      const end = line.indexOf('\u0000', i + 1)
      stack[stack.length - 1].push({ str: line.slice(i + 1, end) })
      i = end + 1
      continue
    }
    let a = ''
    while (i < line.length && !' ()"'.includes(line[i])) { a += line[i]; i += 1 }
    // A bracketed section (`BODY.PEEK[HEADER.FIELDS (a b)]`) is ONE atom: it holds spaces and parentheses.
    // No closing bracket on the line: the atom stays as read (an `end` of -1 would rewind `i` to 0 and loop).
    if (a.includes('[') && !a.includes(']')) { const end = line.indexOf(']', i); if (end >= 0) { a += line.slice(i, end + 1); i = end + 1 } }
    stack[stack.length - 1].push(a)
  }
  return out
}
const str = t => (typeof t === 'string' ? t : t?.str ?? '')

export async function startFakeImap({ user = 'bench', pass = 'bench-not-a-real-secret', folders = {}, sort = false } = {}) {
  const log = []
  const connections = []
  let nextValidity = 1000
  const state = { folders: {} }
  const addFolder = (path, def = {}) => {
    const f = {
      path,
      uidValidity: def.uidValidity ?? ++nextValidity,
      uidNext: 1,
      specialUse: def.specialUse ?? null,
      messages: [],
    }
    for (const m of def.messages ?? []) f.messages.push(m)
    f.uidNext = Math.max(1, ...f.messages.map(m => m.uid + 1))
    state.folders[path] = f
    return f
  }
  for (const [path, def] of Object.entries(folders)) addFolder(path, def)

  /** A synthetic message. Flags as an array of IMAP flags (`\\Seen`, `\\Flagged`). */
  const message = (m) => ({
    uid: m.uid,
    flags: new Set(m.flags ?? []),
    date: m.date ? new Date(m.date) : new Date('2026-12-01T10:00:00Z'),
    from: m.from ?? { name: 'Bench Sender', address: 'sender@bench.invalid' },
    to: m.to ?? [{ name: 'Bench Recipient', address: 'recipient@bench.invalid' }],
    cc: m.cc ?? [],
    subject: m.subject ?? `synthetic ${m.uid}`,
    messageId: m.messageId ?? `<synthetic-${m.uid}@bench.invalid>`,
    inReplyTo: m.inReplyTo ?? null,
    attachments: m.attachments ?? [],
    body: m.body ?? `SYNTHETIC-BODY-${m.uid} this text must never reach the index`,
    /** Extra header lines, lower-case names (`{ 'list-unsubscribe': '<mailto:…>' }`). */
    headers: m.headers ?? {},
    size: m.size ?? 2048 + m.uid,
    envelopeEmpty: m.envelopeEmpty ?? [],
    rawHeaders: Object.fromEntries(Object.entries(m.rawHeaders ?? {}).map(([k, v]) => [k.toUpperCase(), v])),
  })
  /** Appends a message to a folder with the folder's next UID. */
  const append = (path, m) => {
    const f = state.folders[path]
    const msg = message({ ...m, uid: f.uidNext })
    f.uidNext += 1
    f.messages.push(msg)
    return msg
  }

  const resolveSet = (f, set) => {
    const sorted = [...f.messages].sort((a, b) => a.uid - b.uid)
    const max = sorted.length ? sorted[sorted.length - 1].uid : 0
    const out = new Set()
    for (const part of set.split(',')) {
      const [a, b = a] = part.split(':')
      const lo0 = a === '*' ? max : Number(a)
      const hi0 = b === '*' ? max : Number(b)
      const lo = Math.min(lo0, hi0), hi = Math.max(lo0, hi0)
      // RFC 3501 §6.4.8: `*` is the LAST message; `n:*` with n > max still names it.
      for (const m of sorted) if (m.uid >= lo && m.uid <= hi) out.add(m)
    }
    return sorted.filter(m => out.has(m))
  }
  const seqOf = (f, m) => [...f.messages].sort((a, b) => a.uid - b.uid).indexOf(m) + 1

  const uidSets = new WeakMap()
  /** Evaluates a SEARCH key list (tokens) against a message. */
  const matches = (f, tokens, m) => {
    let i = 0
    const next = () => {
      const t = tokens[i++]
      if (Array.isArray(t)) return matches(f, t, m)
      const k = str(t).toUpperCase()
      switch (k) {
        case 'ALL': return true
        case 'SEEN': return m.flags.has('\\Seen')
        case 'UNSEEN': return !m.flags.has('\\Seen')
        case 'FLAGGED': return m.flags.has('\\Flagged')
        case 'UNFLAGGED': return !m.flags.has('\\Flagged')
        case 'DELETED': return m.flags.has('\\Deleted')
        case 'UNDELETED': return !m.flags.has('\\Deleted')
        case 'UID': {
          // Resolved once per SEARCH, not once per message: a 20 000-message folder took 93 s otherwise.
          const set = str(tokens[i++])
          let bySet = uidSets.get(tokens)
          if (!bySet) uidSets.set(tokens, (bySet = new Map()))
          if (!bySet.has(set)) bySet.set(set, new Set(resolveSet(f, set)))
          return bySet.get(set).has(m)
        }
        case 'CHARSET': i += 1; return next()
        case 'OR': { const a = next(); const b = next(); return a || b }
        case 'NOT': return !next()
        case 'FROM': case 'TO': case 'CC': case 'SUBJECT': case 'TEXT': case 'BODY':
          return contains(FIELD_TEXT[k](m), str(tokens[i++]))
        default: throw new Error(`fake imap: unsupported SEARCH key ${k}`)
      }
    }
    let ok = true
    while (i < tokens.length) ok = next() && ok
    return ok
  }

  /** The header lines of a message, all of them or only the fields a `HEADER.FIELDS (…)` section names. */
  const headerBlock = (m, section) => {
    const named = section.match(/\((.*)\)/)?.[1].split(/\s+/).filter(Boolean)
    return rawHeaders(m, named ?? [...Object.keys(RAW_HEADER), ...Object.keys(OTHER_HEADER), ...Object.keys(m.headers)])
  }
  const fetchItems = (f, m, items) => {
    const parts = [`UID ${m.uid}`]
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      if (Array.isArray(it)) continue
      const name = str(it).toUpperCase()
      if (name === 'UID') continue
      else if (name === 'FLAGS') parts.push(`FLAGS (${[...m.flags].join(' ')})`)
      else if (name === 'INTERNALDATE') parts.push(`INTERNALDATE ${quote(internalDate(m.date))}`)
      else if (name === 'RFC822.SIZE') parts.push(`RFC822.SIZE ${m.size}`)
      else if (name === 'ENVELOPE') parts.push(`ENVELOPE (${envelope(m)})`)
      else if (name === 'BODYSTRUCTURE' || name === 'BODY') parts.push(`BODYSTRUCTURE ${bodyStructure(m)}`)
      else if (name.startsWith('BODY[') || name.startsWith('BODY.PEEK[') || name === 'RFC822' || name === 'RFC822.TEXT' || name === 'RFC822.HEADER') {
        // The body IS served: a bench proves the indexer never asks, not that asking fails.
        // A header section (`BODY.PEEK[HEADER.FIELDS (list-unsubscribe x-priority)]`, what the
        // message list asks for) gets the message's header lines instead, in the request's case;
        // the whole message (`BODY[]`, what the reading pane parses) is its header block then its body.
        const section = str(it).replace(/\.PEEK/i, '')
        const content = /\[HEADER/i.test(section) ? headerBlock(m, section)
          : section === 'BODY[]' || section === 'RFC822' ? headerBlock(m, '') + m.body : m.body
        parts.push(`${section} {${Buffer.byteLength(content)}}\r\n${content}`)
      }
    }
    return `* ${seqOf(f, m)} FETCH (${parts.join(' ')})\r\n`
  }

  const server = createServer(socket => {
    socket.on('error', () => {})
    const connection = { opened: log.length, lines: [] }
    connections.push(connection)
    let selected = null
    let buf = Buffer.alloc(0)
    let pendingLine = ''
    let literalLeft = 0
    socket.write('* OK fake IMAP ready\r\n')

    const handle = (line) => {
      const logged = line.replace(/\u0000([^\u0000]*)\u0000/g, '"$1"')
      log.push(logged)
      connection.lines.push(logged)
      const tokens = tokenize(line)
      const tag = str(tokens[0])
      let cmd = str(tokens[1]).toUpperCase()
      let args = tokens.slice(2)
      let byUid = false
      if (cmd === 'UID') { byUid = true; cmd = str(args[0]).toUpperCase(); args = args.slice(1) }
      const ok = (text = 'done') => socket.write(`${tag} OK ${text}\r\n`)
      const no = (text) => socket.write(`${tag} NO ${text}\r\n`)
      const needSelected = () => { if (!selected) { socket.write(`${tag} BAD no mailbox selected\r\n`); return false } return true }

      switch (cmd) {
        case 'CAPABILITY': socket.write(`* CAPABILITY IMAP4rev1 UIDPLUS MOVE${sort ? ' SORT' : ''}\r\n`); return ok()
        case 'NOOP': return ok()
        case 'LOGIN':
          return str(args[0]) === user && str(args[1]) === pass ? ok('logged in') : no('[AUTHENTICATIONFAILED] Authentication failed')
        case 'LIST': case 'LSUB': {
          const pattern = str(args[1])
          if (cmd === 'LIST' && pattern === '') { socket.write('* LIST (\\Noselect) "/" ""\r\n'); return ok() }
          for (const f of Object.values(state.folders)) {
            const flags = ['\\HasNoChildren', ...(f.specialUse ? [f.specialUse] : [])]
            socket.write(`* ${cmd} (${flags.join(' ')}) "/" ${quote(f.path)}\r\n`)
          }
          return ok()
        }
        case 'STATUS': {
          const f = state.folders[str(args[0])]
          if (!f) return no('no such mailbox')
          const items = (args[1] ?? []).map(t => str(t).toUpperCase()).map(it => {
            if (it === 'MESSAGES') return `MESSAGES ${f.messages.length}`
            if (it === 'UIDNEXT') return `UIDNEXT ${f.uidNext}`
            if (it === 'UIDVALIDITY') return `UIDVALIDITY ${f.uidValidity}`
            if (it === 'UNSEEN') return `UNSEEN ${f.messages.filter(m => !m.flags.has('\\Seen')).length}`
            return `${it} 0`
          })
          socket.write(`* STATUS ${quote(f.path)} (${items.join(' ')})\r\n`)
          return ok()
        }
        case 'SELECT': case 'EXAMINE': {
          const f = state.folders[str(args[0])]
          if (!f) { selected = null; return no('no such mailbox') }
          selected = f
          socket.write(`* ${f.messages.length} EXISTS\r\n* 0 RECENT\r\n`)
          socket.write('* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n')
          socket.write('* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft \\*)] limited\r\n')
          socket.write(`* OK [UIDVALIDITY ${f.uidValidity}] UIDs valid\r\n* OK [UIDNEXT ${f.uidNext}] predicted next UID\r\n`)
          return ok(cmd === 'EXAMINE' ? '[READ-ONLY] examined' : '[READ-WRITE] selected')
        }
        case 'CLOSE': selected = null; return ok()
        case 'CREATE': addFolder(str(args[0])); return ok()
        case 'RENAME': {
          const f = state.folders[str(args[0])]
          if (!f) return no('no such mailbox')
          delete state.folders[f.path]
          f.path = str(args[1])
          state.folders[f.path] = f
          return ok()
        }
        case 'DELETE': {
          if (!state.folders[str(args[0])]) return no('no such mailbox')
          delete state.folders[str(args[0])]
          return ok()
        }
        case 'SEARCH': {
          if (!needSelected()) return
          let hits
          try { hits = selected.messages.filter(m => matches(selected, args, m)) } catch (err) { return socket.write(`${tag} BAD ${err.message}\r\n`) }
          const ids = hits.sort((a, b) => a.uid - b.uid).map(m => (byUid ? m.uid : seqOf(selected, m)))
          socket.write(`* SEARCH${ids.length ? ' ' + ids.join(' ') : ''}\r\n`)
          return ok()
        }
        case 'SORT': {
          // RFC 5256: `SORT (criteria) charset keys`. DATE is the sent date; ties keep sequence order.
          if (!sort) return socket.write(`${tag} BAD SORT not supported\r\n`)
          if (!needSelected()) return
          const criteria = (Array.isArray(args[0]) ? args[0] : [args[0]]).map(t => str(t).toUpperCase())
          if (criteria.join(' ') !== 'REVERSE DATE' && criteria.join(' ') !== 'DATE') return socket.write(`${tag} BAD fake imap: unsupported SORT criteria ${criteria.join(' ')}\r\n`)
          let hits
          try { hits = selected.messages.filter(m => matches(selected, args.slice(2), m)) } catch (err) { return socket.write(`${tag} BAD ${err.message}\r\n`) }
          const sign = criteria[0] === 'REVERSE' ? -1 : 1
          hits.sort((a, b) => sign * (a.date - b.date) || a.uid - b.uid)
          const ids = hits.map(m => (byUid ? m.uid : seqOf(selected, m)))
          socket.write(`* SORT${ids.length ? ' ' + ids.join(' ') : ''}\r\n`)
          return ok()
        }
        case 'FETCH': {
          if (!needSelected()) return
          const set = str(args[0])
          const items = Array.isArray(args[1]) ? args[1] : [args[1]]
          const targets = byUid ? resolveSet(selected, set) : set.split(',').flatMap(p => {
            const sorted = [...selected.messages].sort((a, b) => a.uid - b.uid)
            const [a, b = a] = p.split(':')
            const lo = a === '*' ? sorted.length : Number(a), hi = b === '*' ? sorted.length : Number(b)
            return sorted.slice(Math.min(lo, hi) - 1, Math.max(lo, hi))
          })
          for (const m of targets) socket.write(fetchItems(selected, m, items))
          return ok()
        }
        case 'STORE': {
          if (!needSelected()) return
          const targets = resolveSet(selected, str(args[0]))
          const op = str(args[1]).toUpperCase()
          const flags = (Array.isArray(args[2]) ? args[2] : [args[2]]).map(str)
          for (const m of targets) {
            if (op.startsWith('+')) flags.forEach(fl => m.flags.add(fl))
            else if (op.startsWith('-')) flags.forEach(fl => m.flags.delete(fl))
            else m.flags = new Set(flags)
            if (!op.endsWith('.SILENT')) socket.write(`* ${seqOf(selected, m)} FETCH (UID ${m.uid} FLAGS (${[...m.flags].join(' ')}))\r\n`)
          }
          return ok()
        }
        case 'EXPUNGE': {
          if (!needSelected()) return
          const scope = byUid ? resolveSet(selected, str(args[0])) : selected.messages
          for (const m of [...scope].sort((a, b) => a.uid - b.uid)) {
            if (!m.flags.has('\\Deleted')) continue
            const seq = seqOf(selected, m)
            selected.messages.splice(selected.messages.indexOf(m), 1)
            socket.write(`* ${seq} EXPUNGE\r\n`)
          }
          return ok()
        }
        case 'COPY': case 'MOVE': {
          if (!needSelected()) return
          const dest = state.folders[str(args[1])]
          if (!dest) return no('[TRYCREATE] no such mailbox')
          const targets = resolveSet(selected, str(args[0]))
          const srcUids = [], dstUids = []
          for (const m of targets) {
            const copy = { ...m, flags: new Set(m.flags), uid: dest.uidNext++ }
            dest.messages.push(copy)
            srcUids.push(m.uid); dstUids.push(copy.uid)
          }
          if (srcUids.length) socket.write(`* OK [COPYUID ${dest.uidValidity} ${srcUids.join(',')} ${dstUids.join(',')}] copied\r\n`)
          if (cmd === 'MOVE') {
            for (const m of targets) {
              const seq = seqOf(selected, m)
              selected.messages.splice(selected.messages.indexOf(m), 1)
              socket.write(`* ${seq} EXPUNGE\r\n`)
            }
          }
          return ok()
        }
        case 'LOGOUT': socket.write(`* BYE\r\n${tag} OK bye\r\n`); return socket.end()
        default: return socket.write(`${tag} BAD unknown command ${cmd}\r\n`)
      }
    }

    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        if (literalLeft > 0) {
          if (buf.length < literalLeft) return
          pendingLine += `\u0000${buf.subarray(0, literalLeft).toString('utf8')}\u0000`
          buf = buf.subarray(literalLeft)
          literalLeft = 0
        }
        const nl = buf.indexOf('\r\n')
        if (nl === -1) return
        const piece = buf.subarray(0, nl).toString('utf8')
        buf = buf.subarray(nl + 2)
        const lit = piece.match(/\{(\d+)\+?\}$/)
        if (lit) {
          pendingLine += piece.slice(0, -lit[0].length)
          literalLeft = Number(lit[1])
          if (!lit[0].endsWith('+}')) socket.write('+ go ahead\r\n')
          continue
        }
        const line = pendingLine + piece
        pendingLine = ''
        if (line) handle(line)
      }
    })
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    user, pass,
    folders: state.folders,
    log, connections,
    message, append, addFolder,
    removeFolder: path => { delete state.folders[path] },
    close: () => new Promise(resolve => server.close(() => resolve())),
  }
}
