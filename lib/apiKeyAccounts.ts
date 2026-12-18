/**
 * SUR QUELLE BOÎTE une clé API a le droit d'agir — LA seconde moitié de la barrière.
 *
 * Les portées (`lib/apiScopes.ts`) disent QUELLE capacité ; ce module dit SUR QUELLE
 * boîte. Les deux sont exigées : une clé qui porte `messages:read` sans la boîte B ne
 * lit rien de B. Une session humaine n'est limitée ni par l'une ni par l'autre.
 *
 * La vérification est appelée depuis `lib/apiAuth.ts`, à l'endroit EXACT où la portée
 * est vérifiée, et elle lit la boîte dans la requête elle-même. C'est ce qui en fait
 * UNE barrière : une route ouverte au Bearer ne peut pas oublier de la franchir,
 * puisqu'elle ne la franchit pas elle-même. `scripts/check-api-account-grants.mjs`
 * prouve qu'aucune route prenant une boîte en paramètre ne la contourne.
 *
 * Deux façons d'avoir le droit, jamais une troisième :
 *   1. la boîte a été CONNECTÉE par cette clé — elle lui appartient, rien à cocher ;
 *   2. la boîte lui a été COCHÉE dans les réglages (`api_key_accounts`).
 * Toute autre boîte est fermée.
 */

import { NextResponse } from 'next/server'
import { query } from './db'
import { ACCESSIBLE_ACCOUNT_IDS, listAccessibleAccounts } from './accountAccess'
import type { DbEmailAccount } from './accounts'
import { appOrigin } from './appOrigin'
import { API_DOC_PATH } from './apiDocs'
import { ACCOUNT_OF_DOCUMENT, ACCOUNT_OF_FOLDER, ACCOUNT_OF_PATTERN, isUuid } from './ged/documents'

/**
 * Les noms sous lesquels une requête peut désigner une boîte. C'est l'inventaire
 * MESURÉ des routes ouvertes au Bearer (`account` en paramètre d'URL, `accountId`
 * dans un corps JSON), pas une supposition : le banc échoue si une route en
 * introduit un autre. Une route qui nommerait sa boîte autrement échapperait à la
 * barrière — d'où l'inventaire ici, en UN endroit, plutôt qu'au cas par cas.
 */
export const ACCOUNT_PARAM_KEYS = ['account', 'accountId'] as const

/**
 * The ONLY one of those names a route reads in the URL. The gate used to accept both
 * there, so `?accountId=A` passed the gate as A and then reached a route that read
 * `?account=` only and fell back to the default mailbox (lane key-scope, lead 3): the
 * request is refused instead, naming the right parameter.
 */
export const URL_ACCOUNT_PARAM = ACCOUNT_PARAM_KEYS[0]

/** Where `docs/API.md` states the rule — the anchor every refusal below links to. */
export const MAILBOX_ACCESS_ANCHOR = '#mailbox-access'

/** The stable codes of a refused mailbox designation; `docs/API.md` lists each one. */
export type AccountInputCode = 'unknown_account_param' | 'account_conflict' | 'account_required' | 'invalid_id'
export type AccountInputRefusal = { code: AccountInputCode; field: string; message: string }

/**
 * A refused designation says WHAT was wrong, WHERE, and where the right shape is
 * written, so that an agent corrects itself and retries without a human — the same
 * envelope as the neighbouring 422s (`PUT /api/accounts/[id]/search-index`).
 */
export function refuseAccountInput(req: Request, { code, field, message }: AccountInputRefusal): NextResponse {
  return NextResponse.json({ error: message, code, field, docs: `${appOrigin(req)}${API_DOC_PATH}${MAILBOX_ACCESS_ANCHOR}` }, { status: 422 })
}

/**
 * `?accountId=` in a URL. The gate raises it for a key (before the route) and the
 * mail-reading routes raise it for a session (`lib/apiInput.ts`): ONE code, ONE
 * message, ONE link, whoever answers.
 */
export const unknownAccountParam = (key: string): AccountInputRefusal =>
  ({ code: 'unknown_account_param', field: key, message: `unknown URL parameter ${key}: name the mailbox with ${URL_ACCOUNT_PARAM}` })

/** A value echoed back in a message is bounded: the caller sent it, the log line should not carry a novel. */
export const quote = (value: string) => `\`${value.length > 80 ? `${value.slice(0, 77)}...` : value}\``

/**
 * A mailbox designation that is not a UUID (an e-mail address, `None`). Refused HERE,
 * before any SQL: the gate used to hand the raw value to `keyReachesAccount`, and
 * Postgres answered `invalid input syntax for type uuid` — a 500 for a key where a
 * session got the route's 422 (measured on staging, 2026-12-18). ONE refusal for both.
 */
export const invalidAccountId = (field: string, value: string): AccountInputRefusal =>
  ({ code: 'invalid_id', field, message: `${field} must be a mailbox UUID, got ${quote(value)}` })

/** Who is asking: a user, speaking through a key (`apiKeyId`) or a session (`null`). */
export type Caller = { id: string; apiKeyId: string | null }

/**
 * Le cycle de vie d'une boîte porte son identifiant dans le CHEMIN
 * (`PATCH /api/accounts/<id>`), pas en paramètre. Le segment qui suit ce préfixe est
 * donc une boîte — sauf `test`, qui est une route et non un identifiant. Rien
 * d'équivalent ailleurs : le `<id>` de `/api/messages/<id>` est un message, et sa
 * boîte arrive, elle, par `?account=`.
 */
const ACCOUNT_PATH_PREFIX = '/api/accounts/'
const ACCOUNT_PATH_EXCEPTIONS = ['test']

/**
 * Les objets qui désignent leur boîte INDIRECTEMENT : `PATCH /api/rules/<id>` ne
 * nomme aucune boîte, mais la règle en vise une, et agir sur la règle c'est agir
 * sur cette boîte. Sans cette table, une clé sans la boîte B modifierait le tri de
 * B en passant par l'identifiant de la règle — la barrière serait contournée par
 * l'objet plutôt que par la route.
 *
 * Une entrée = un préfixe de chemin et la requête qui rend la boîte de l'objet.
 * `null` en réponse (objet inconnu, ou sans boîte comme une signature globale) ne
 * désigne aucune boîte : la route rendra elle-même son 404, ce n'est pas à la
 * barrière de trancher l'existence.
 */
const ACCOUNT_BY_OBJECT: { prefix: string; sql: string }[] = [
  { prefix: '/api/rules/', sql: 'SELECT account_id AS id FROM email_rules WHERE id = $1' },
  { prefix: '/api/signatures/', sql: 'SELECT account_id AS id FROM signatures WHERE id = $1' },
  // Un webhook nomme sa boîte : l'appeler, le modifier ou lire son journal, c'est agir sur
  // cette boîte. `/api/webhooks/deliveries/<id>/retry` désigne la sienne à travers la LIGNE
  // du journal — c'est le même geste, et il doit franchir la même barrière.
  { prefix: '/api/webhooks/deliveries/', sql: 'SELECT account_id AS id FROM webhook_deliveries WHERE id = $1' },
  { prefix: '/api/webhooks/', sql: 'SELECT account_id AS id FROM webhooks WHERE id = $1' },
  // Les objets GED (lane courrier) : les collections (`/folders`, `/patterns`, `/own`) ne sont
  // pas des UUID et passent au suivant ; le préfixe nu vient en dernier pour la même raison.
  { prefix: '/api/documents/folders/', sql: ACCOUNT_OF_FOLDER },
  { prefix: '/api/documents/patterns/', sql: ACCOUNT_OF_PATTERN },
  { prefix: '/api/documents/', sql: ACCOUNT_OF_DOCUMENT },
]


/**
 * La boîte visée à travers l'objet nommé dans le chemin, ou `null`.
 *
 * L'objet est le PREMIER segment qui suit le préfixe, jamais tout le reste du chemin : sans
 * cela `/api/webhooks/<id>/secret` ne désignerait aucune boîte et la barrière serait
 * contournée par un sous-chemin. Le préfixe le plus long d'abord (`/api/webhooks/deliveries/`
 * avant `/api/webhooks/`), sinon le plus court l'attraperait et chercherait un webhook là où
 * vit une livraison.
 */
async function accountIdFromObject(path: string): Promise<string | null> {
  for (const { prefix, sql } of ACCOUNT_BY_OBJECT) {
    if (!path.startsWith(prefix)) continue
    // Le PREMIER segment après le préfixe : `/api/documents/<id>/pages/3` vise le document <id>.
    const segment = path.slice(prefix.length).split('/')[0]
    if (!isUuid(segment)) continue
    const rows = await query<{ id: string | null }>(sql, [segment])
    return rows[0]?.id ?? null
  }
  return null
}

/**
 * La boîte que cette requête désigne, ou `null` si elle n'en désigne aucune.
 *
 * Every place the request may name a mailbox is read — the URL, the path, the object,
 * the body — and they must all name the SAME one. The gate used to take the first and
 * stop: `?account=A` with a body `{ accountId: B }` passed as A, then the route read the
 * body and acted on B, a mailbox the key was never granted (measured: `UID STORE` on B,
 * a folder created on B — lane key-scope, lead 3). Refusing the disagreement here, once,
 * is what makes the mailbox the gate checked and the mailbox the route reads the same,
 * whichever name the route happens to read. The `field` names the designation that
 * disagrees with the first one, so the caller knows which to drop.
 *
 * Le corps est lu sur un CLONE : la route le relira intact derrière nous. Un corps
 * absent, vide ou non-JSON ne désigne pas de boîte — ce n'est pas une erreur, c'est
 * le cas d'une route qui n'en prend pas.
 */
export async function accountIdFromRequest(req: Request): Promise<{ accountId: string | null } | { refused: AccountInputRefusal }> {
  const url = new URL(req.url)
  const named: [field: string, id: string][] = []
  for (const key of ACCOUNT_PARAM_KEYS) {
    const value = url.searchParams.get(key)
    if (!value) continue
    if (key !== URL_ACCOUNT_PARAM) return { refused: unknownAccountParam(key) }
    named.push([key, value])
  }

  const path = url.pathname.replace(/\/+$/, '')
  if (path.startsWith(ACCOUNT_PATH_PREFIX)) {
    const segment = path.slice(ACCOUNT_PATH_PREFIX.length)
    if (segment && !segment.includes('/') && !ACCOUNT_PATH_EXCEPTIONS.includes(segment)) named.push(['path', segment])
  }

  const byObject = await accountIdFromObject(path)
  if (byObject) named.push(['path', byObject])

  if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.get('content-type')?.includes('application/json')) {
    try {
      const body = (await req.clone().json()) as Record<string, unknown> | null
      for (const key of ACCOUNT_PARAM_KEYS) {
        const value = body?.[key]
        if (typeof value === 'string' && value) named.push([`body.${key}`, value])
      }
    } catch {
      /* an unreadable body names no mailbox; the route itself will say it is invalid */
    }
  }

  // Shape before agreement: a value that is not a UUID reaches no query, under any name.
  const malformed = named.find(([, id]) => !isUuid(id))
  if (malformed) return { refused: invalidAccountId(malformed[0], malformed[1]) }

  const first = named[0]
  const other = first && named.find(([, id]) => id !== first[1])
  if (first && other) {
    return { refused: { code: 'account_conflict', field: other[0], message: `${other[0]} names mailbox ${other[1]} while ${first[0]} names mailbox ${first[1]}: a request acts on one mailbox` } }
  }
  return { accountId: first?.[1] ?? null }
}

/**
 * La règle d'accès, en UNE clause SQL : la boîte appartient à la clé (elle l'a
 * connectée) ou elle lui a été cochée. `$1` est la clé, `$2` la boîte.
 *
 * La propriété de l'UTILISATEUR reste vérifiée où elle l'était (`getAccessibleAccount`
 * et consorts) : cette clause s'y AJOUTE, elle ne la remplace pas. Une clé ne peut
 * donc jamais atteindre une boîte que son propriétaire ne pourrait pas atteindre.
 */
const KEY_REACHES_ACCOUNT_SQL = `
  SELECT 1 FROM email_accounts a
   WHERE a.id = $2 AND a.created_by_api_key = $1
  UNION ALL
  SELECT 1 FROM api_key_accounts g
   WHERE g.api_key_id = $1 AND g.account_id = $2
  LIMIT 1`

/** Cette clé peut-elle agir sur cette boîte ? Ferme par défaut. */
export async function keyReachesAccount(apiKeyId: string, accountId: string): Promise<boolean> {
  const rows = await query(KEY_REACHES_ACCOUNT_SQL, [apiKeyId, accountId])
  return rows.length > 0
}

/**
 * Les boîtes qu'une clé peut atteindre — la MÊME règle, posée pour l'ensemble.
 * Sert à la liste des boîtes (`GET /api/accounts`), qui ne désigne aucune boîte en
 * particulier et doit pourtant ne montrer que ce que la clé peut toucher : une clé
 * qui lirait la liste entière saurait ce qu'elle n'a pas le droit de savoir.
 */
export async function keyAccountIds(apiKeyId: string): Promise<Set<string>> {
  const rows = await query<{ id: string }>(
    `SELECT a.id FROM email_accounts a WHERE a.created_by_api_key = $1
     UNION
     SELECT g.account_id AS id FROM api_key_accounts g WHERE g.api_key_id = $1`,
    [apiKeyId]
  )
  return new Set(rows.map(r => r.id))
}

/**
 * The mailboxes THIS CALLER may touch when the request names none — the ONE list every
 * route that acts on several mailboxes reads: `listAccessibleAccounts` for a human
 * session, narrowed to `keyAccountIds` for a key, in the same order (the rank is the
 * colour). The sweep of `scope=accounts`, the histories and the lists read it; before,
 * they read the user's whole list and a key limited to one mailbox received the others
 * (measured on six mailboxes — lane key-scope, lead 1).
 */
export async function listReachableAccounts(caller: Caller): Promise<DbEmailAccount[]> {
  const accessible = await listAccessibleAccounts(caller.id)
  if (!caller.apiKeyId) return accessible
  const granted = await keyAccountIds(caller.apiKeyId)
  return accessible.filter(a => granted.has(a.id))
}

/** The same list, as the set of ids a route filters its rows with. */
export async function reachableAccountIds(caller: Caller): Promise<Set<string>> {
  return new Set((await listReachableAccounts(caller)).map(a => a.id))
}

/**
 * The mailbox a request that names none falls back to: the caller's OWN default mailbox,
 * then its oldest own one — the order `/api/accounts` shows — among those the caller may
 * reach. A received mailbox is never an implicit default (a delegate names it), so a key
 * granted only received mailboxes names one too. `account: null` when the user owns no
 * mailbox at all; a KEY that reaches none of them is refused instead — the answer would
 * otherwise come from a mailbox it was never granted (lane key-scope, lead 2).
 */
export async function fallbackAccount(req: Request, caller: Caller): Promise<{ account: DbEmailAccount | null } | { refused: NextResponse }> {
  const own = (await listReachableAccounts(caller)).filter(a => a.user_id === caller.id)
  if (!own.length && caller.apiKeyId) {
    return { refused: refuseAccountInput(req, { code: 'account_required', field: URL_ACCOUNT_PARAM, message: `this key reaches none of your own mailboxes: name one with ?${URL_ACCOUNT_PARAM}=<id>` }) }
  }
  return { account: own[0] ?? null }
}

/**
 * Remplace les boîtes COCHÉES d'une clé, et rend la liste effectivement écrite.
 *
 * `undefined` = l'appelant ne parle pas des boîtes : on ne touche à rien. Une liste,
 * même VIDE, remplace — c'est ainsi qu'on retire la dernière boîte d'une clé.
 *
 * Seules les boîtes ACCESSIBLES à `userId` sont retenues : une liste d'identifiants
 * venue du client ne peut pas cocher la boîte de quelqu'un d'autre. « Accessible »,
 * c'est `ACCESSIBLE_ACCOUNT_IDS` — les siennes ET celles reçues en partage actif,
 * la règle déjà consolidée au lot S6. Filtrer sur la seule PROPRIÉTÉ, comme ici
 * avant le lot P16, laissait quelqu'un qui n'a QUE des partages sans aucune boîte à
 * cocher : sa clé naissait inutilisable.
 *
 * Cocher n'accorde pas pour autant un pouvoir que le partage n'a pas : ce qu'une clé
 * peut FAIRE d'une boîte partagée reste borné, à chaque appel, par les permissions du
 * partage (`lib/apiAuth.ts`). Cette liste dit QUELLES boîtes, jamais QUOI en faire.
 * Les boîtes que la clé a CONNECTÉES ne passent pas par ici — elles lui appartiennent déjà.
 */
export async function grantAccounts(
  apiKeyId: string,
  userId: string,
  accountIds: unknown
): Promise<string[] | undefined> {
  if (accountIds === undefined) return undefined
  const wanted = Array.isArray(accountIds) ? accountIds.filter((v): v is string => typeof v === 'string') : []

  const reachable = await query<{ id: string }>(
    `SELECT a.id FROM email_accounts a
      WHERE a.id IN ${ACCESSIBLE_ACCOUNT_IDS} AND a.id = ANY($2::uuid[])`,
    [userId, wanted]
  )
  const granted = reachable.map(r => r.id)

  await query('DELETE FROM api_key_accounts WHERE api_key_id = $1 AND NOT (account_id = ANY($2::uuid[]))', [apiKeyId, granted])
  if (granted.length) {
    await query(
      `INSERT INTO api_key_accounts (api_key_id, account_id)
       SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING`,
      [apiKeyId, granted]
    )
  }
  return granted
}
