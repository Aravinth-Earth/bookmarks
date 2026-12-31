/**
 * Address grouping — folding collected addresses into the rows the section draws.
 */

import { siteOf, canonicalUrl } from './collected.js';

export const OVERFLOW_SHOWN = 6;
export const OVERFLOW_ABOVE = 8;

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function linkOf(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

function toMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export function pageLabel(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  let pathname = parsed.pathname;
  try {
    pathname = decodeURI(pathname);
  } catch {
    /* keep raw */
  }
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  return `${pathname}${parsed.search}${parsed.hash}`;
}

export function hostLabel(host, site) {
  const lowerHost = String(host ?? '').toLowerCase();
  const lowerSite = String(site ?? '').toLowerCase();
  const suffix = `.${lowerSite}`;
  if (lowerHost.endsWith(suffix)) {
    return `${String(host).slice(0, String(host).length - String(site).length - 1)}.`;
  }
  return `${host}.`;
}

/**
 * The identity two addresses share when they are the same page.
 *
 * `http` and `https` are one address, a leading `www.` is ignored, the host is lower-cased and a trailing
 * dot is dropped, a trailing slash on the path is trimmed (the root stays `/`), the fragment is dropped and
 * the query is kept. A bookmark keeps the URL it was saved as; only matching and counting use the identity.
 */
export function addressIdentity(url) {
  let parsed;
  try {
    parsed = new URL(String(url ?? ''));
  } catch {
    return String(url ?? '').trim().toLowerCase();
  }
  let host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('www.')) host = host.slice(4);
  let path = parsed.pathname.replace(/\/+$/, '');
  if (path === '') path = '/';
  const port = parsed.port && parsed.port !== '80' && parsed.port !== '443' ? `:${parsed.port}` : '';
  return `${host}${port}${path}${parsed.search}`;
}

/** True when both addresses are the same page after normalisation. */
export function sameAddress(left, right) {
  return addressIdentity(left) === addressIdentity(right);
}

function normalizeMode(mode) {
  if (mode === 'domains' || mode === 'hosts' || mode === 'pages') return mode;
  if (mode === 'grouped' || mode === 'addresses') return 'pages';
  return 'pages';
}

function isRootPage(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.pathname === '/' && parsed.search === '' && parsed.hash === '';
}

function compareFor(order) {
  return (left, right) => {
    if (order === 'name') return String(left.label).localeCompare(String(right.label));
    if (order === 'added') {
      const leftAdded = left.addedAt ?? -1;
      const rightAdded = right.addedAt ?? -1;
      if (rightAdded !== leftAdded) return rightAdded - leftAdded;
      if (right.visits !== left.visits) return right.visits - left.visits;
      return String(left.label).localeCompare(String(right.label));
    }
    if (order === 'recent') {
      const leftNull = left.lastSeenAt === null;
      const rightNull = right.lastSeenAt === null;
      if (leftNull !== rightNull) return leftNull ? 1 : -1;
      if (!leftNull && left.lastSeenAt !== right.lastSeenAt) return right.lastSeenAt - left.lastSeenAt;
      if (right.visits !== left.visits) return right.visits - left.visits;
      return String(left.label).localeCompare(String(right.label));
    }
    if (right.visits !== left.visits) return right.visits - left.visits;
    return String(left.label).localeCompare(String(right.label));
  };
}

function pageRow(page, depth, groupKey) {
  return {
    kind: 'page',
    key: page.url,
    label: pageLabel(page.url),
    url: page.url,
    host: page.host,
    visits: page.visits,
    lastSeenAt: page.lastSeenAt,
    addedAt: page.addedAt,
    depth,
    isParent: false,
    group: groupKey,
    item: page.item
  };
}

function latestOf(pages, field) {
  let best = null;
  for (const page of pages) {
    const value = page[field];
    if (value === null || value === undefined) continue;
    if (best === null || value > best) best = value;
  }
  return best;
}

function totalOf(pages) {
  return pages.reduce((sum, page) => sum + page.visits, 0);
}

/* Pages that survive the root rule (the homepage sits on its site or host row) are drawn by this. */
function emitPageGroup(pages, groupKey, depth, order, expanded, cap) {
  const sorted = [...pages].sort(compareFor(order));
  const collapsible = cap === true && sorted.length > OVERFLOW_ABOVE;
  const isExpanded = expanded.has(groupKey);
  const rows = [];

  if (!collapsible || isExpanded) {
    for (const page of sorted) rows.push(pageRow(page, depth, groupKey));
    if (collapsible && isExpanded) {
      rows.push({
        kind: 'less',
        key: groupKey,
        group: groupKey,
        hidden: sorted.length - OVERFLOW_SHOWN,
        depth,
        isParent: false
      });
    }
  } else {
    for (const page of sorted.slice(0, OVERFLOW_SHOWN)) rows.push(pageRow(page, depth, groupKey));
    rows.push({
      kind: 'more',
      key: groupKey,
      group: groupKey,
      hidden: sorted.length - OVERFLOW_SHOWN,
      depth,
      isParent: false
    });
  }
  return rows;
}

/**
 * Fold addresses into the rows a list draws, for one of the three Group views.
 *
 * Counts answer the view: Domains gives the site every visit under it; Domains + subdomains gives the
 * site its own pages and each subdomain its own; Domains, subdomains and pages makes every pill count
 * only itself — the site pill is the homepage, a subdomain pill its own homepage. A homepage never
 * gets a `/` row: it is the site (or subdomain) pill.
 */
export function foldAddresses(items, options = {}) {
  const {
    mode = 'pages',
    order = 'visits',
    query = '',
    expanded = [],
    cap = true
  } = options ?? {};

  const safeMode = normalizeMode(mode);
  const safeOrder = order === 'visits' || order === 'recent' || order === 'name' || order === 'added' ? order : 'visits';
  const needle = String(query ?? '').trim().toLowerCase();
  const expandedSet = new Set(
    Array.isArray(expanded) ? expanded : expanded instanceof Set ? [...expanded] : [...(expanded ?? [])]
  );

  /* One entry per page identity: two spellys of the same page (http/https, www, a trailing slash) are one page. */
  const merged = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.url !== 'string') continue;
    const url = canonicalUrl(item.url);
    if (linkOf(url) === null) continue;
    if (!Number.isInteger(item.visits) || item.visits < 0) continue;

    const host = hostOf(url);
    if (host === '') continue;
    const site = siteOf(host);
    const identity = addressIdentity(url);
    const lastSeenAt = toMs(item.lastSeenAt);
    const addedAt = toMs(item.addedAt);
    const existing = merged.get(identity);
    if (existing) {
      existing.visits += item.visits;
      if (lastSeenAt !== null && (existing.lastSeenAt === null || lastSeenAt > existing.lastSeenAt)) existing.lastSeenAt = lastSeenAt;
      if (addedAt !== null && (existing.addedAt === null || addedAt > existing.addedAt)) existing.addedAt = addedAt;
    } else {
      merged.set(identity, { url, identity, host, site, label: pageLabel(url), visits: item.visits, lastSeenAt, addedAt, item });
    }
  }

  const filtered = [...merged.values()].filter((page) => {
    if (needle === '') return true;
    return page.url.toLowerCase().includes(needle) || page.host.toLowerCase().includes(needle);
  });
  if (filtered.length === 0) return [];

  const bySite = new Map();
  for (const page of filtered) {
    if (!bySite.has(page.site)) bySite.set(page.site, []);
    bySite.get(page.site).push(page);
  }

  const siteAggregates = [...bySite.entries()].map(([site, pages]) => ({
    site,
    pages,
    label: site,
    visits: totalOf(pages),
    lastSeenAt: latestOf(pages, 'lastSeenAt'),
    addedAt: latestOf(pages, 'addedAt')
  }));
  siteAggregates.sort(compareFor(safeOrder));

  const rows = [];
  for (const siteAgg of siteAggregates) {
    const site = siteAgg.site;
    const directHosts = new Set([site, `www.${site}`]);
    const direct = siteAgg.pages.filter((page) => directHosts.has(page.host));
    const directRoot = direct.filter((page) => isRootPage(page.url));
    const directPages = direct.filter((page) => !isRootPage(page.url));

    const hostAggregates = [];
    for (const page of siteAgg.pages) {
      if (directHosts.has(page.host)) continue;
      let aggregate = hostAggregates.find((host) => host.host === page.host);
      if (!aggregate) {
        aggregate = { host: page.host, label: hostLabel(page.host, site), pages: [], visits: 0, lastSeenAt: null, addedAt: null };
        hostAggregates.push(aggregate);
      }
      aggregate.pages.push(page);
    }
    for (const aggregate of hostAggregates) {
      aggregate.visits = totalOf(aggregate.pages);
      aggregate.lastSeenAt = latestOf(aggregate.pages, 'lastSeenAt');
      aggregate.addedAt = latestOf(aggregate.pages, 'addedAt');
      aggregate.root = aggregate.pages.filter((page) => isRootPage(page.url));
      aggregate.ownPages = aggregate.pages.filter((page) => !isRootPage(page.url));
    }
    hostAggregates.sort(compareFor(safeOrder));

    if (safeMode === 'domains') {
      rows.push({
        kind: 'site',
        key: site,
        label: site,
        url: `https://${site}/`,
        host: site,
        visits: siteAgg.visits,
        lastSeenAt: siteAgg.lastSeenAt,
        addedAt: siteAgg.addedAt,
        depth: 0,
        isParent: false,
        group: `site:${site}`
      });
      continue;
    }

    if (safeMode === 'hosts') {
      rows.push({
        kind: 'site',
        key: site,
        label: site,
        url: `https://${site}/`,
        host: site,
        visits: totalOf(direct),
        lastSeenAt: latestOf(direct, 'lastSeenAt'),
        addedAt: latestOf(direct, 'addedAt'),
        depth: 0,
        isParent: hostAggregates.length > 0,
        group: `site:${site}`
      });
      for (const hostAgg of hostAggregates) {
        rows.push({
          kind: 'host',
          key: hostAgg.host,
          label: hostAgg.label,
          url: `https://${hostAgg.host}/`,
          host: hostAgg.host,
          visits: hostAgg.visits,
          lastSeenAt: hostAgg.lastSeenAt,
          addedAt: hostAgg.addedAt,
          depth: 1,
          isParent: false,
          group: `host:${hostAgg.host}`
        });
      }
      continue;
    }

    /* Pages: each pill counts only itself — the site pill is the homepage, a subdomain pill its own. */
    rows.push({
      kind: 'site',
      key: site,
      label: site,
      url: `https://${site}/`,
      host: site,
      visits: totalOf(directRoot),
      lastSeenAt: latestOf(directRoot, 'lastSeenAt'),
      addedAt: latestOf(directRoot, 'addedAt'),
      depth: 0,
      isParent: directPages.length > 0 || hostAggregates.length > 0,
      group: `site:${site}`
    });
    if (directPages.length > 0) {
      rows.push(...emitPageGroup(directPages, `site:${site}`, 1, safeOrder, expandedSet, cap));
    }
    for (const hostAgg of hostAggregates) {
      rows.push({
        kind: 'host',
        key: hostAgg.host,
        label: hostAgg.label,
        url: `https://${hostAgg.host}/`,
        host: hostAgg.host,
        visits: totalOf(hostAgg.root),
        lastSeenAt: latestOf(hostAgg.root, 'lastSeenAt'),
        addedAt: latestOf(hostAgg.root, 'addedAt'),
        depth: 1,
        isParent: hostAgg.ownPages.length > 0,
        group: `host:${hostAgg.host}`
      });
      if (hostAgg.ownPages.length > 0) {
        rows.push(...emitPageGroup(hostAgg.ownPages, `host:${hostAgg.host}`, 2, safeOrder, expandedSet, cap));
      }
    }
  }

  return rows;
}
