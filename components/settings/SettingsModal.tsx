'use client'

import { useEffect } from 'react'
import { ThinScroll } from '@/components/layout/ThinScroll'
import { usePathname, useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog'
import { ShieldCheck, X } from 'lucide-react'
import { Dialog, DialogPortal, DialogOverlay } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { SettingsModalPanel } from './SettingsModalPanel'
import { useIsAdmin } from '@/hooks/useIsAdmin'
import { enterModalLayer } from '@/lib/modalLayer'
// The list comes from the SINGLE source (SettingsSidebar), the one rendered by the
// full page and the omnibar too. A second table here had already lost "API keys",
// then "Automatic sorting" and "Webhooks": the window did not show them while the
// panel knew how to render them.
import { ADMIN_HREF, SETTINGS_NAV, SETTINGS_ROOT, SettingsLink } from './SettingsSidebar'

export function SettingsModal() {
  const router = useRouter()
  const pathname = usePathname()
  const t = useTranslations('settings.nav')
  const tc = useTranslations('settings.common')
  const isAdmin = useIsAdmin()

  // L'onglet se lit d'un chemin de RÉGLAGES, et de rien d'autre. L'URL peut quitter
  // les réglages pendant que cette fenêtre est ouverte, par l'API d'historique et donc
  // sans navigation — rien ne la démonte alors. L'ancien `replace(/^\/settings\/?/)`
  // rendait '' pour `/mail` comme pour `/admin/users`, et le `|| 'profile'` en faisait
  // « Profil » : la fenêtre sautait sur un onglet que l'URL ne nomme pas, en effaçant
  // ce que l'utilisateur était en train de remplir. Hors des réglages, elle se retire.
  const inSettings = pathname === SETTINGS_ROOT || pathname.startsWith(`${SETTINGS_ROOT}/`)
  const segment = pathname.slice(SETTINGS_ROOT.length + 1).split('/')[0] || 'profile'

  const close = () => router.back()

  // Register the modal layer only while the window is actually RENDERED: the component
  // stays mounted when the URL leaves Settings (it returns null below), and a layer left
  // open there would freeze the mail shortcuts for good. The mail view behind keeps its
  // window listeners alive; they ask this layer before acting (lib/modalLayer.ts).
  useEffect(() => {
    if (!inSettings) return
    return enterModalLayer()
  }, [inSettings])

  const linkClass = (active: boolean) =>
    cn(
      'flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors whitespace-nowrap',
      active
        ? 'bg-violet-500/10 text-violet-700 dark:text-violet-300 font-medium'
        : 'text-muted-foreground hover:bg-accent hover:text-foreground',
    )

  if (!inSettings) return null

  return (
    <Dialog open onOpenChange={(o) => { if (!o) close() }}>
      <DialogPortal>
        <DialogOverlay className="bg-black/40 supports-backdrop-filter:backdrop-blur-sm" />
        <DialogPrimitive.Popup
          data-slot="settings-modal"
          className={cn(
            'fixed left-1/2 top-1/2 z-50 flex -translate-x-1/2 -translate-y-1/2 overflow-hidden bg-background text-foreground outline-none',
            'h-[min(86vh,760px)] w-[min(1000px,calc(100vw-2rem))] rounded-2xl border border-border shadow-2xl',
            'data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 duration-150',
            'max-sm:inset-0 max-sm:h-full max-sm:w-full max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-none max-sm:border-0',
            'flex-col sm:flex-row',
          )}
        >
          <DialogPrimitive.Title className="sr-only">{tc('dialogTitle')}</DialogPrimitive.Title>

          {/* Nav — left rail on desktop, top scroll strip on mobile */}
          <nav
            aria-label={tc('dialogTitle')}
            className={cn(
              'shrink-0 gap-1 border-border bg-card',
              'sm:flex sm:w-52 sm:flex-col sm:border-r sm:p-3',
              'flex overflow-x-auto border-b p-2',
            )}
          >
            {SETTINGS_NAV.map(({ href, key, icon: Icon }) => {
              const tab = href.slice(SETTINGS_ROOT.length + 1)
              return (
                // `replace`: switching tabs must not stack history entries, otherwise the X
                // (a single history.back()) returns to the previous tab instead of closing the window.
                <SettingsLink key={href} href={href} replace className={linkClass(segment === tab)}>
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{t(key)}</span>
                </SettingsLink>
              )
            })}
            {isAdmin && (
              <>
                <div className="my-1 hidden border-t border-border sm:block" />
                {/* Administration lives OUTSIDE the settings panel: from the modal, a plain
                    link (full load) shows the page. A soft link closed the window without
                    showing anything. */}
                <a href={ADMIN_HREF} className={linkClass(false)}>
                  <ShieldCheck className="h-4 w-4 shrink-0" />
                  <span>{t('admin')}</span>
                </a>
              </>
            )}
          </nav>

          {/* Panel — l'ascenseur du thème, pas celui du système : le reste de
              l'application défile déjà avec `ThinScroll`, cette modale faisait exception. */}
          <ThinScroll className="relative min-w-0 flex-1">
            <DialogPrimitive.Close
              aria-label={tc('close')}
              className="absolute right-3 top-3 z-10 grid h-8 w-8 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </DialogPrimitive.Close>
            <SettingsModalPanel segment={segment} />
          </ThinScroll>
        </DialogPrimitive.Popup>
      </DialogPortal>
    </Dialog>
  )
}
