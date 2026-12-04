/**
 * Icons are local, the vault is not.
 *
 * A favicon is public material: the Worker's proxy asks the site for it, and it says nothing about what the vault holds
 * that the address did not already say. Keeping it inside the sealed document made every save
 * carry it — a handful of kilobytes per bookmark, encrypted, base64'd, and counted against the server's copy — for a
 * picture the device can fetch again. So the sealed document carries the list; the device carries the pictures.
 *
 * `iconTries` moves with them for a second reason: it records when *this* device last asked a host for an icon, which is
 * a fact about this device and not about the vault.
 *
 * The two functions here are the whole rule: `strip` is what a save seals, `applyOf` is what a load puts back.
 */

/** A picture this page can show: a data URI, never a remote address. */
export function isDataIcon(value) {
  return typeof value === 'string' && /^data:image\/[a-z0-9.+-]+;/i.test(value);
}

/** Everything a document holds locally: bookmark icons by hostname, collected icons, and the retry map. */
export function localIconsOf(document) {
  const icons = {};
  for (const bookmark of document?.bookmarks ?? []) {
    if (isDataIcon(bookmark?.icon) && typeof bookmark.hostname === 'string') {
      icons[bookmark.hostname] = bookmark.icon;
    }
  }
  const collected = {};
  const stored = document?.collectedIcons;
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [host, uri] of Object.entries(stored)) {
      if (typeof host === 'string' && host !== '' && isDataIcon(uri)) collected[host] = uri;
    }
  }
  const tries = document?.iconTries && typeof document.iconTries === 'object' && !Array.isArray(document.iconTries)
    ? { ...document.iconTries }
    : {};
  return { icons, collected, tries };
}

/** The document a save seals: the same list, with nothing local left in it. */
export function stripIcons(document) {
  if (!document || typeof document !== 'object') return document;
  return {
    ...document,
    bookmarks: (document.bookmarks ?? []).map((bookmark) =>
      bookmark && typeof bookmark === 'object' && 'icon' in bookmark && bookmark.icon !== null
        ? { ...bookmark, icon: null }
        : bookmark
    ),
    collectedIcons: {},
    iconTries: {}
  };
}

/** The document a load draws: the sealed list, with this device's pictures put back on it. */
export function applyIcons(document, { icons = {}, collected = {}, tries = {} } = {}) {
  if (!document || typeof document !== 'object') return document;
  return {
    ...document,
    bookmarks: (document.bookmarks ?? []).map((bookmark) => {
      if (!bookmark || typeof bookmark !== 'object') return bookmark;
      const stored = isDataIcon(bookmark.icon) ? bookmark.icon : null;
      const icon = stored ?? (isDataIcon(icons[bookmark.hostname]) ? icons[bookmark.hostname] : null);
      return icon === bookmark.icon ? bookmark : { ...bookmark, icon };
    }),
    collectedIcons: Object.fromEntries(Object.entries(collected).filter(([, value]) => isDataIcon(value))),
    iconTries: Object.keys(tries).length > 0 ? { ...tries } : {}
  };
}
