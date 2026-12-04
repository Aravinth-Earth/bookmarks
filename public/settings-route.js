/**
 * Where the settings page is, in the address.
 *
 * The key lives in memory only, so a real page load lands on the lock screen; a fragment survives a reload and can be
 * sent to a device that is already unlocked. A pane is a second segment — `#/settings/sync` — which is what makes a
 * support answer a link instead of a walk ("open Settings → Sync → Connected places").
 *
 * These three functions are the whole rule, and they touch nothing but a string, so the routing can be tested without
 * a browser.
 */

export const SETTINGS_ROUTE = '#/settings';

/** The panes the address may name. Anything else opens the first one. */
export const SETTINGS_PANES = Object.freeze(['vault', 'activity', 'collected', 'sync', 'device']);

/** Whether this fragment names the settings page, with or without a pane. */
export function settingsRouteOpen(hash = globalThis.location?.hash ?? '') {
  return hash === SETTINGS_ROUTE || hash.startsWith(`${SETTINGS_ROUTE}/`);
}

/** The pane a fragment names, or null when it names the page alone or nothing at all. */
export function paneFromRoute(hash = globalThis.location?.hash ?? '') {
  const match = /^#\/settings\/([a-z-]+)$/.exec(hash);
  return match !== null && SETTINGS_PANES.includes(match[1]) ? match[1] : null;
}

/** The fragment for a pane, or for the page itself when there is none. */
export function routeForPane(pane) {
  return SETTINGS_PANES.includes(pane) ? `${SETTINGS_ROUTE}/${pane}` : SETTINGS_ROUTE;
}
