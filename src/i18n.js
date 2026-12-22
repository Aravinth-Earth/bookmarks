/**
 * Language for the Worker-rendered pages: about, the guide and the legal pages.
 *
 * The browser sends its language list in `Accept-Language`, so a visitor whose browser is in
 * Tamil gets the Tamil page with no script and no stored choice. `?lang=ta` or `?lang=en`
 * overrides the header for that URL. English stays the default.
 */

import { translateHtml } from './html-i18n.js';
import tamil from './locales/ta.json' with { type: 'json' };

/** Parse `Accept-Language` into entries in preference order. */
function acceptedLanguages(header) {
  if (!header) return [];
  return header
    .split(',')
    .map((part, index) => {
      const [tag, ...params] = part.trim().split(';');
      let quality = 1;
      for (const param of params) {
        const match = /^\s*q\s*=\s*([\d.]+)\s*$/.exec(param);
        if (match) quality = Number(match[1]);
      }
      return { tag: tag.trim().toLowerCase(), quality, index };
    })
    .filter((entry) => entry.tag && entry.quality > 0)
    .sort((left, right) => right.quality - left.quality || left.index - right.index);
}

/** The language for a Worker-rendered page: query, then the browser's own list. */
export function localeFor(request, url) {
  const asked = url.searchParams.get('lang');
  if (asked === 'ta' || asked === 'en') return asked;
  for (const entry of acceptedLanguages(request.headers.get('accept-language'))) {
    if (entry.tag === 'ta' || entry.tag.startsWith('ta-')) return 'ta';
    if (entry.tag === 'en' || entry.tag.startsWith('en-')) return 'en';
  }
  return 'en';
}

/** Translate a finished page and set its `<html lang>`. English comes back untouched. */
export function localisePage(html, language) {
  if (language !== 'ta') return html;
  return translateHtml(html, tamil).replace('<html lang="en">', '<html lang="ta">');
}
