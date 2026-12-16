'use client'

import { useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import useSWR from 'swr'
import { Toggle } from '@/components/settings/primitives'
import type { SearchIndexStatus } from '@/lib/searchIndex'
import { TRIGRAM_EXTENSION } from '@/lib/searchIndexFields'

const fetcher = (url: string) => fetch(url).then(r => r.json())

/**
 * The "Search index" line of a mailbox the user OWNS: the switch, and where the
 * indexer stands. Static: no spinner, no pulse. The numbers refresh with the SWR
 * poll while the first pass runs.
 */
export function SearchIndexRow({ accountId }: { accountId: string }) {
  const t = useTranslations('settings.accounts.searchIndex')
  const format = useFormatter()
  const key = `/api/accounts/${accountId}/search-index`
  const { data, mutate } = useSWR<{ data: SearchIndexStatus }>(key, fetcher, { refreshInterval: 60000 })
  const status = data?.data
  const [error, setError] = useState('')

  const setEnabled = async (enabled: boolean) => {
    setError('')
    const res = await fetch(key, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    })
    const json = await res.json()
    if (!res.ok) {
      setError(json.error ?? t('saveFailed'))
      return
    }
    mutate(json, false)
  }

  const detail = (): string => {
    if (!status) return ''
    if (!status.available) return t('unavailable', { extension: TRIGRAM_EXTENSION })
    if (!status.enabled) return t('off')
    const parts = [
      status.total > 0
        ? t('progress', { indexed: format.number(status.indexed), total: format.number(status.total) })
        : t('indexedOnly', { indexed: format.number(status.indexed) }),
    ]
    if (status.foldersPending > 0) parts.push(t('foldersPending', { count: status.foldersPending }))
    parts.push(status.syncedAt
      ? t('syncedAt', { date: format.dateTime(new Date(status.syncedAt), { dateStyle: 'medium', timeStyle: 'short' }) })
      : t('neverSynced'))
    if (status.error) parts.push(t('lastError', { message: status.error }))
    return parts.join(' · ')
  }

  return (
    <div className="flex items-center justify-between gap-4 border-t border-border px-4 py-2.5" data-search-index={accountId}>
      <div className="min-w-0">
        <div className="text-sm">{t('label')}</div>
        <div className="text-xs text-muted-foreground" title={t('desc')}>{error || detail()}</div>
      </div>
      <span className="shrink-0">
        <Toggle
          checked={status?.enabled ?? false}
          onChange={setEnabled}
          disabled={!status || !status.available}
          label={t('label')}
        />
      </span>
    </div>
  )
}
