/**
 * The page's languages.
 *
 * English is the source copy: every message in the app is written in it, and `t()` returns
 * the same string back when the chosen language is English. Tamil is the second language.
 * The browser's own language list decides which one is used: a browser set to Tamil (or
 * with Tamil ahead of English) opens the app in Tamil, everyone else opens it in English.
 * `?lang=ta` or `?lang=en` overrides the browser for a visit, and a choice made with
 * `setLocale` is kept in this browser.
 *
 * The Tamil catalogue is JSON under `/locales/` and is fetched only when Tamil is chosen, so
 * an English visitor downloads none of it.
 */

const STORAGE_KEY = 'bookmarks-locale';
const LANGUAGES = ['en', 'ta'];

export function languageFromList(list) {
  for (const entry of list) {
    const tag = String(entry).toLowerCase();
    if (tag === 'ta' || tag.startsWith('ta-')) return 'ta';
    if (tag === 'en' || tag.startsWith('en-')) return 'en';
  }
  return 'en';
}

function detect() {
  if (typeof window === 'undefined') return 'en';
  try {
    const asked = new URLSearchParams(window.location.search).get('lang');
    if (asked && LANGUAGES.includes(asked)) return asked;
  } catch {
    /* A page without a search string simply has no override. */
  }
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved && LANGUAGES.includes(saved)) return saved;
  } catch {
    /* Storage refused: the browser's language list still answers. */
  }
  const languages = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || 'en'];
  return languageFromList(languages);
}

export const locale = detect();
let tamil = null;
if (locale === 'ta' && typeof window !== 'undefined') {
  try {
    const response = await fetch('/locales/ta.json');
    if (response.ok) tamil = await response.json();
  } catch {
    /* Without the catalogue the source English still renders. */
  }
}

if (typeof document !== 'undefined') document.documentElement.lang = locale === 'ta' ? 'ta' : 'en';

/** Keep a chosen language for this browser and open the page again in it. */
export function setLocale(language) {
  if (!LANGUAGES.includes(language)) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, language);
  } catch {
    /* Without storage the choice lasts for this page only. */
  }
  const url = new URL(window.location.href);
  url.searchParams.delete('lang');
  window.location.replace(url.toString());
}

function renderTemplate(template, values) {
  return template.fmt.replace(/\{(\d+)\}/g, (whole, index) => {
    const value = String(values[Number(index)] ?? '');
    const choices = template.values && template.values[index];
    return choices && Object.prototype.hasOwnProperty.call(choices, value) ? choices[value] : value;
  });
}

function joinEnglish(parts, values) {
  let out = parts[0] ?? '';
  for (let index = 0; index < values.length; index += 1) {
    out += String(values[index] ?? '') + (parts[index + 1] ?? '');
  }
  return out;
}

/**
 * Translate a string, or a template made of English parts and evaluated expressions.
 *
 * `t('Save')` returns the Tamil for a plain message.
 * `t('Deleted ${name}', ['Deleted ', ''], [name])` returns the Tamil template with the
 * expression's value in its place. The key is the English template's text with its
 * whitespace collapsed, which is how the dictionary is keyed.
 */
export function t(key, parts, values) {
  if (Array.isArray(parts)) {
    if (tamil) {
      const template = tamil.templates[key];
      if (template) return renderTemplate(template, values);
    }
    return joinEnglish(parts, values);
  }
  if (tamil) {
    const translated = tamil.messages[key] ?? tamil.messages[collapse(key)];
    if (typeof translated === 'string') {
      const lead = key.match(/^\s*/)[0];
      const tail = key.match(/\s*$/)[0];
      return lead + translated + tail;
    }
  }
  return key;
}

function collapse(text) {
  return text.replace(/\s+/g, ' ').trim();
}

/** Translate the pieces of the static page: text, labels, and blocks marked data-i18n-html. */
export function localizePage(root = document) {
  if (!tamil) return;
  const start = root.nodeType === Node.DOCUMENT_NODE ? root.documentElement : root;
  if (!start) return;
  const walk = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const raw = node.textContent;
      const value = collapse(raw);
      if (!value) return;
      const translated = tamil.messages[value];
      if (typeof translated === 'string') {
        const lead = raw.match(/^\s*/)[0];
        const tail = raw.match(/\s*$/)[0];
        node.textContent = lead + translated + tail;
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const tag = node.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'svg') return;
    const attrs = ['placeholder', 'title', 'aria-label', 'alt'];
    const metaName = tag === 'meta' ? (node.getAttribute('name') || node.getAttribute('property') || '').toLowerCase() : '';
    if (['description', 'og:description', 'twitter:description'].includes(metaName)) attrs.push('content');
    for (const attr of attrs) {
      const current = node.getAttribute(attr);
      if (!current) continue;
      const translated = tamil.messages[collapse(current)];
      if (typeof translated === 'string') node.setAttribute(attr, translated);
    }
    if (node.hasAttribute('data-i18n-html')) {
      const translated = tamil.messages[collapse(node.innerHTML)];
      if (typeof translated === 'string') {
        node.innerHTML = translated;
        return;
      }
    }
    for (const child of [...node.childNodes]) walk(child);
  };
  walk(start);
}
