import { NextResponse } from 'next/server'
import { authorize } from '@/lib/apiAuth'
import { withApiLog } from '@/lib/apiLog'
import { getRulesForUser, createRule, validateConditions } from '@/lib/rules'
import { getAccessibleAccount } from '@/lib/accountAccess'
import { reachableAccountIds } from '@/lib/apiKeyAccounts'
import { query } from '@/lib/db'
import { validateWebhookActions } from '@/lib/webhooks'
import { questionSetForAccount } from '@/lib/tagging/userQuestions'
import type { EmailRule } from '@/types/rule'

export const dynamic = 'force-dynamic'

async function getHandler(req: Request) {
  const gate = await authorize(req)
  if ('denied' in gate) return gate.denied
  const userId = gate.ctx.id

  const { searchParams } = new URL(req.url)
  const accountId = searchParams.get('account')

  try {
    // The user's rules, kept to the mailboxes THIS CALLER reaches: a key limited to one
    // mailbox never reads the rules (names, conditions, forward addresses) of another.
    const reachable = await reachableAccountIds(gate.ctx)
    const rules = (await getRulesForUser(userId)).filter(r => reachable.has(r.accountId))
    const filtered = accountId ? rules.filter(r => r.accountId === accountId) : rules
    return NextResponse.json({ data: filtered })
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 })
  }
}

async function postHandler(req: Request) {
  const gate = await authorize(req)
  if ('denied' in gate) return gate.denied
  const userId = gate.ctx.id

  try {
    const body = await req.json() as Partial<EmailRule> & { accountId: string }

    if (!body.accountId) return NextResponse.json({ error: 'accountId required' }, { status: 400 })
    if (!body.name?.trim()) return NextResponse.json({ error: 'name required' }, { status: 400 })
    if (!body.conditions?.length) return NextResponse.json({ error: 'At least one condition required' }, { status: 400 })
    if (!body.actions?.length) return NextResponse.json({ error: 'At least one action required' }, { status: 400 })

    const account = await getAccessibleAccount(body.accountId, userId, ['manageRules'])
    if (!account) return NextResponse.json({ error: 'Account not found' }, { status: 404 })

    // Un motif est compilé ICI : une règle enregistrée ne porte jamais une regex qui ne
    // compile pas, et l'erreur NOMME la condition fautive.
    const invalid = validateConditions(body.conditions, await questionSetForAccount(body.accountId))
    if (invalid) return NextResponse.json({ error: invalid }, { status: 422 })

    // Une règle ne vise qu'un webhook de SA boîte (décision 9). Vérifié après la barrière :
    // sonder les webhooks d'une boîte qu'on ne peut pas atteindre dirait déjà qu'elle existe.
    const badWebhook = await validateWebhookActions(body.actions, body.accountId, userId)
    if (badWebhook) return NextResponse.json({ error: badWebhook }, { status: 422 })

    // Get max priority for this account
    const maxRows = await query<{ max: number | null }>(
      'SELECT MAX(priority) as max FROM email_rules WHERE account_id = $1',
      [body.accountId]
    )
    const nextPriority = (maxRows[0]?.max ?? -1) + 1

    const rule = await createRule(userId, body.accountId, {
      name: body.name.trim(),
      enabled: body.enabled ?? true,
      priority: nextPriority,
      conditionLogic: body.conditionLogic ?? 'all',
      conditions: body.conditions ?? [],
      actions: body.actions ?? [],
      stopProcessing: body.stopProcessing ?? false,
    })

    return NextResponse.json({ data: rule }, { status: 201 })
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 })
  }
}

// Le journal se termine avec la réponse : statut et durée n'existent qu'ici. Voir lib/apiLog.ts.
export const GET = withApiLog(getHandler)
export const POST = withApiLog(postHandler)
