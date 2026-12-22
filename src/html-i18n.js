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

/**
 * Rewrite the handful of attributes that hold words, leaving every other byte alone.
 *
 * This is a straight left-to-right scan over the tag, not a regular expression: quoted values
 * and bare values have fixed ends, so the work is linear in the tag's length and no input can
 * make it backtrack. An untouched tag comes back exactly as it arrived.
 */
export function translateAttributes(source, attrMap) {
  if (!attrMap || !Object.keys(attrMap).length || !source.includes('<')) return source;
  let out = '';
  let pos = 0;
  while (pos < source.length) {
    const lt = source.indexOf('<', pos);
    if (lt === -1) {
      out += source.slice(pos);
      break;
    }
    out += source.slice(pos, lt);
    if (source[lt + 1] === '/' || source[lt + 1] === '!' || source[lt + 1] === '?') {
      const gt = source.indexOf('>', lt + 2);
      const end = gt === -1 ? source.length : gt + 1;
      out += source.slice(lt, end);
      pos = end;
      continue;
    }
    let cursor = lt + 1;
    let quote = null;
    while (cursor < source.length) {
      const char = source[cursor];
      if (quote) {
        if (char === quote) quote = null;
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '>') {
        break;
      }
      cursor += 1;
    }
    const stop = Math.min(source.length, cursor + 1);
    out += translateTag(source.slice(lt, stop), attrMap);
    pos = stop;
  }
  return out;
}

function translateTag(rawTag, attrMap) {
  if (rawTag[0] !== '<') return rawTag;
  const n = rawTag.length;
  let i = 1;
  const tagStart = i;
  while (i < n && !/[\s/>]/.test(rawTag[i])) i += 1;
  if (i === tagStart) return rawTag;
  const tag = rawTag.slice(tagStart, i).toLowerCase();
  let out = rawTag.slice(0, i);
  let changed = false;
  let metaName = null;

  while (i < n) {
    if (rawTag[i] === '>') return changed ? out + rawTag.slice(i) : rawTag;
    if (rawTag[i] === '/') return changed ? out + rawTag.slice(i) : rawTag;
    if (!/\s/.test(rawTag[i])) {
      /* A stray character where whitespace belongs: copy it and carry on without guessing. */
      out += rawTag[i];
      i += 1;
      continue;
    }
    const wsStart = i;
    while (i < n && /\s/.test(rawTag[i])) i += 1;
    const spacing = rawTag.slice(wsStart, i);
    if (i >= n) {
      out += spacing;
      break;
    }
    if (rawTag[i] === '>' || rawTag[i] === '/') {
      out += spacing + rawTag.slice(i);
      break;
    }
    const nameStart = i;
    while (i < n && !/[\s=/>]/.test(rawTag[i])) i += 1;
    const attrName = rawTag.slice(nameStart, i);
    const lower = attrName.toLowerCase();
    while (i < n && /\s/.test(rawTag[i])) i += 1;
    if (rawTag[i] !== '=') {
      out += spacing + rawTag.slice(nameStart, i);
      if (lower === 'name' && tag === 'meta' && metaName === null) metaName = '';
      continue;
    }
    i += 1;
    while (i < n && /\s/.test(rawTag[i])) i += 1;
    let quote = '';
    let rawValue = '';
    let valueStart = i;
    if (rawTag[i] === '"' || rawTag[i] === "'") {
      quote = rawTag[i];
      i += 1;
      valueStart = i;
      while (i < n && rawTag[i] !== quote) i += 1;
      rawValue = rawTag.slice(valueStart, i);
      if (i < n) i += 1;
    } else {
      valueStart = i;
      while (i < n && !/[\s>]/.test(rawTag[i])) i += 1;
      rawValue = rawTag.slice(valueStart, i);
    }
    if (lower === 'name' || lower === 'property') {
      if (tag === 'meta' && metaName === null) metaName = rawValue;
    }
    const wanted =
      TRANSLATED_ATTRS.has(lower) ||
      (tag === 'meta' && lower === 'content' && metaName && META_NAMES.has(metaName));
    const translated = wanted ? attrMap[collapseHtml(rawValue)] : undefined;
    if (typeof translated === 'string') {
      const escaped = quote === "'"
        ? translated.replace(/&/g, '&amp;').replace(/'/g, '&#39;')
        : translated.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      out += spacing + rawTag.slice(nameStart, valueStart) + escaped + quote;
      changed = true;
    } else {
      out += spacing + rawTag.slice(nameStart, i);
    }
  }
  return changed ? out : rawTag;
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
