/**
 * Translating the Worker-rendered pages (about, the guide, the legal pages).
 *
 * Those pages are plain HTML strings from small templates. Rather than threading a translate
 * call through every sentence, the finished page is walked once: each element's inner HTML is
 * looked up in the Tamil dictionary by its whitespace-collapsed English text, and the few
 * attributes that carry words (alt, aria-label, title, placeholder, meta description) are
 * looked up by value. A block with links keeps its links because its inner HTML is matched
 * as a whole, tags and all; a block with no entry in the dictionary keeps its English and its
 * children are translated one by one.
 *
 * The walker is deliberately small: the pages are static and written by this repository, so
 * it only needs comments, doctypes, tags with quoted attributes, void elements and raw
 * script/style text, all of which it copies through unchanged unless a dictionary entry says
 * otherwise.
 */

const VOID = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'
]);
const RAW_TEXT = new Set(['script', 'style']);
const TRANSLATED_ATTRS = new Set(['alt', 'aria-label', 'title', 'placeholder']);
const META_NAMES = new Set(['description', 'og:description', 'twitter:description']);

export function collapseHtml(text) {
  return text.replace(/\s+/g, ' ').trim();
}

/** Split HTML into tags, comments and text, keeping each token's exact source bytes. */
export function tokenize(html) {
  const tokens = [];
  let index = 0;
  while (index < html.length) {
    const lt = html.indexOf('<', index);
    if (lt === -1) {
      tokens.push({ kind: 'text', raw: html.slice(index) });
      break;
    }
    if (lt > index) tokens.push({ kind: 'text', raw: html.slice(index, lt) });
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      const stop = end === -1 ? html.length : end + 3;
      tokens.push({ kind: 'raw', raw: html.slice(lt, stop) });
      index = stop;
      continue;
    }
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt + 2);
      const stop = end === -1 ? html.length : end + 1;
      tokens.push({ kind: 'raw', raw: html.slice(lt, stop) });
      index = stop;
      continue;
    }
    if (html.startsWith('</', lt)) {
      const end = html.indexOf('>', lt + 2);
      const stop = end === -1 ? html.length : end + 1;
      const raw = html.slice(lt, stop);
      const name = raw.slice(2, -1).trim().split(/\s/)[0].toLowerCase();
      tokens.push({ kind: 'close', name, raw });
      index = stop;
      continue;
    }
    /* An opening tag: find its closing `>` outside quoted attribute values. */
    let cursor = lt + 1;
    let quote = null;
    while (cursor < html.length) {
      const char = html[cursor];
      if (quote) {
        if (char === quote) quote = null;
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '>') {
        break;
      }
      cursor += 1;
    }
    const stop = Math.min(html.length, cursor + 1);
    const raw = html.slice(lt, stop);
    const selfClosing = /\/\s*>$/.test(raw);
    const inner = raw.slice(1, selfClosing ? raw.lastIndexOf('/') : -1);
    const name = (inner.match(/^[^\s/>]+/) || [''])[0].toLowerCase();
    tokens.push({ kind: 'open', name, raw, selfClosing });
    index = stop;
    if (RAW_TEXT.has(name) && !selfClosing) {
      const closing = new RegExp(`</${name}\\s*>`, 'ig');
      closing.lastIndex = index;
      const match = closing.exec(html);
      const bodyEnd = match ? match.index : html.length;
      if (bodyEnd > index) tokens.push({ kind: 'raw', raw: html.slice(index, bodyEnd) });
      if (match) {
        tokens.push({ kind: 'close', name, raw: match[0] });
        index = bodyEnd + match[0].length;
      } else {
        index = bodyEnd;
      }
    }
  }
  return tokens;
}

/** Rewrite the handful of attributes that hold words, leaving every other byte alone. */
export function translateAttributes(rawTag, attrMap) {
  if (!attrMap || !Object.keys(attrMap).length) return rawTag;
  return rawTag.replace(/<([a-zA-Z][\w-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)(\s*\/?)>/g, (whole, tagName, attrs, tail) => {
    const tag = tagName.toLowerCase();
    let metaName = null;
    let changed = false;
    const rewritten = attrs.replace(/(\s+)([^\s=/>]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g, (piece, space, name, equals, dq, sq, bare) => {
      const lower = name.toLowerCase();
      if (lower === 'name' && tag === 'meta') metaName = dq ?? sq ?? bare ?? '';
      const value = dq ?? sq ?? bare ?? '';
      const shouldTranslate = TRANSLATED_ATTRS.has(lower) || (tag === 'meta' && lower === 'content' && metaName && META_NAMES.has(metaName));
      if (!shouldTranslate) return piece;
      const translated = attrMap[collapseHtml(value)];
      if (typeof translated !== 'string') return piece;
      changed = true;
      const escaped = translated.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      if (dq !== undefined) return `${space}${name}${equals}"${escaped}"`;
      if (sq !== undefined) return `${space}${name}${equals}'${escaped.replace(/'/g, '&#39;')}'`;
      return `${space}${name}${equals}${escaped}`;
    });
    return changed ? `<${tagName}${rewritten}${tail}>` : whole;
  });
}

/**
 * Translate a page's HTML with the dictionary { html: Map, attrs: Map }.
 *
 * `html` is keyed by the whitespace-collapsed inner HTML of an element (plain text for an
 * element that holds only words); `attrs` is keyed by an attribute value.
 */
export function translateHtml(html, dictionary) {
  const tokens = tokenize(html);
  const root = { tag: '#root', open: '', children: [], output: [] };
  const stack = [root];
  const current = () => stack[stack.length - 1];

  for (const token of tokens) {
    const frame = current();
    if (token.kind === 'text' || token.kind === 'raw') {
      frame.children.push(token.raw);
      frame.output.push(token.raw);
    } else if (token.kind === 'open') {
      const open = translateAttributes(token.raw, dictionary.attrs);
      if (token.selfClosing || VOID.has(token.name)) {
        frame.children.push(token.raw);
        frame.output.push(open);
      } else {
        const child = { tag: token.name, open: token.raw, translatedOpen: open, children: [], output: [] };
        stack.push(child);
      }
    } else if (token.kind === 'close') {
      if (stack.length === 1) {
        frame.children.push(token.raw);
        frame.output.push(token.raw);
        continue;
      }
      let child = stack.pop();
      while (child && child.tag !== token.name && stack.length > 1) {
        /* Stray or unclosed tags are copied as written; do not guess a structure that is not there. */
        const parent = current();
        parent.children.push(child.open, ...child.children);
        parent.output.push(child.translatedOpen, ...child.output);
        child = stack.pop();
      }
      const english = collapseHtml(child.children.join(''));
      const translated = dictionary.html[english];
      const innerOutput =
        typeof translated === 'string' ? translateAttributes(translated, dictionary.attrs) : child.output.join('');
      const parent = current();
      parent.children.push(child.open, ...child.children, token.raw);
      parent.output.push(child.translatedOpen, innerOutput, token.raw);
    }
  }
  while (stack.length > 1) {
    const child = stack.pop();
    const parent = current();
    parent.children.push(child.open, ...child.children);
    parent.output.push(child.translatedOpen, ...child.output);
  }
  return root.output.join('');
}
