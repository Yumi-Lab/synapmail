/**
 * Modal layers, for the app-wide keyboard handlers.
 *
 * The mail view stays MOUNTED behind the Settings window (parallel route slot), so its
 * `window` listeners keep firing while the window is open. Measured 2026-12-03: with
 * Settings open over /mail, pressing `/` put the focus in the omnibar and the typing
 * rewrote the URL to `/mail?q=…`; the window then unmounted and the user landed back
 * in the mailbox, with the omnibar focused — "the settings panel deactivates and acts
 * as if I had clicked the omnibar". The list's own handler was just as live: Cmd+A
 * selected mail rows behind the dialog and Delete would have deleted them.
 *
 * A dialog registers here while it is actually rendered; the handlers that act on the
 * app behind it ask `isModalLayerOpen()` before doing anything. Reference counted, so
 * nested dialogs cannot unregister each other.
 */

let layers = 0

/** Call from an effect while the dialog is mounted; the returned cleanup releases it. */
export function enterModalLayer(): () => void {
  layers += 1
  let released = false
  return () => {
    if (released) return
    released = true
    layers = Math.max(0, layers - 1)
  }
}

export function isModalLayerOpen(): boolean {
  return layers > 0
}
