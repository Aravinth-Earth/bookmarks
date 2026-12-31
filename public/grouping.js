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

function buildPageGroup(pages, groupKey, depth, order, expanded, cap) {
  const sorted = [...pages].sort(compareFor(order));
  let emitted = sorted;
  if (sorted.length === 1 && isRootPage(sorted[0].url)) emitted = [];

  const collapsible = cap === true && emitted.length > OVERFLOW_ABOVE;
  const isExpanded = expanded.has(groupKey);
  const rows = [];

  if (!collapsible || isExpanded) {
    for (const page of emitted) rows.push(pageRow(page, depth, groupKey));
    if (collapsible && isExpanded) {
      rows.push({
        kind: 'less',
        key: groupKey,
        group: groupKey,
        hidden: emitted.length - OVERFLOW_SHOWN,
        depth,
        isParent: false
      });
    }
  } else {
    for (const page of emitted.slice(0, OVERFLOW_SHOWN)) rows.push(pageRow(page, depth, groupKey));
    if (emitted.length > OVERFLOW_SHOWN) {
      rows.push({
        kind: 'more',
        key: groupKey,
        group: groupKey,
        hidden: emitted.length - OVERFLOW_SHOWN,
        depth,
        isParent: false
      });
    }
  }

  return { rows, emittedCount: emitted.length };
}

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

  const merged = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.url !== 'string') continue;
    const url = canonicalUrl(item.url);
    if (linkOf(url) === null) continue;
    if (!Number.isInteger(item.visits) || item.visits < 0) continue;

    const host = hostOf(url);
    if (host === '') continue;
    const site = siteOf(host);
    const lastSeenAt = toMs(item.lastSeenAt);
    const addedAt = toMs(item.addedAt);
    const existing = merged.get(url);
    if (existing) {
      existing.visits += item.visits;
      if (lastSeenAt !== null && (existing.lastSeenAt === null || lastSeenAt > existing.lastSeenAt)) {
        existing.lastSeenAt = lastSeenAt;
      }
      if (addedAt !== null && (existing.addedAt === null || addedAt > existing.addedAt)) {
        existing.addedAt = addedAt;
      }
    } else {
      merged.set(url, { url, host, site, label: pageLabel(url), visits: item.visits, lastSeenAt, addedAt, item });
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

  const siteAggregates = [...bySite.entries()].map(([site, pages]) => {
    const visits = pages.reduce((total, page) => total + page.visits, 0);
    const lastSeenAt = pages.reduce((latest, page) => {
      if (page.lastSeenAt === null) return latest;
      if (latest === null || page.lastSeenAt > latest) return page.lastSeenAt;
      return latest;
    }, null);
    const addedAt = pages.reduce((latest, page) => {
      if (page.addedAt === null) return latest;
      if (latest === null || page.addedAt > latest) return page.addedAt;
      return latest;
    }, null);
    return { site, pages, visits, lastSeenAt, addedAt, label: site };
  });
  siteAggregates.sort(compareFor(safeOrder));

  const rows = [];
  for (const siteAgg of siteAggregates) {
    const site = siteAgg.site;
    const directHosts = new Set([site, `www.${site}`]);
    const directPages = siteAgg.pages.filter((page) => directHosts.has(page.host));
    const subdomainHosts = new Map();
    for (const page of siteAgg.pages) {
      if (directHosts.has(page.host)) continue;
      if (!subdomainHosts.has(page.host)) subdomainHosts.set(page.host, []);
      subdomainHosts.get(page.host).push(page);
    }

    let isSiteParent = false;
    if (safeMode === 'hosts') {
      isSiteParent = subdomainHosts.size > 0;
    } else if (safeMode === 'pages') {
      const directEmits = directPages.length > 0 && !(directPages.length === 1 && isRootPage(directPages[0].url));
      isSiteParent = directEmits || subdomainHosts.size > 0;
    }

    rows.push({
      kind: 'site',
      key: site,
      label: site,
      url: `https://${site}/`,
      host: site,
      visits: siteAgg.visits,
      lastSeenAt: siteAgg.lastSeenAt,
      addedAt: siteAgg.addedAt ?? null,
      depth: 0,
      isParent: isSiteParent,
      group: `site:${site}`
    });

    if (safeMode === 'domains') continue;

    if (safeMode === 'hosts') {
      const hostAggregates = [...subdomainHosts.entries()].map(([host, pages]) => {
        const visits = pages.reduce((total, page) => total + page.visits, 0);
        const lastSeenAt = pages.reduce((latest, page) => {
          if (page.lastSeenAt === null) return latest;
          if (latest === null || page.lastSeenAt > latest) return page.lastSeenAt;
          return latest;
        }, null);
        const addedAt = pages.reduce((latest, page) => {
          if (page.addedAt === null) return latest;
          if (latest === null || page.addedAt > latest) return page.addedAt;
          return latest;
        }, null);
        return { host, pages, visits, lastSeenAt, addedAt, label: hostLabel(host, site) };
      });
      hostAggregates.sort(compareFor(safeOrder));
      for (const hostAgg of hostAggregates) {
        rows.push({
          kind: 'host',
          key: hostAgg.host,
          label: hostAgg.label,
          url: `https://${hostAgg.host}/`,
          host: hostAgg.host,
          visits: hostAgg.visits,
          lastSeenAt: hostAgg.lastSeenAt,
          addedAt: hostAgg.addedAt ?? null,
          depth: 1,
          isParent: false,
          group: `host:${hostAgg.host}`
        });
      }
      continue;
    }

    const directGroupKey = `site:${site}`;
    if (directPages.length > 0) {
      const directGroup = buildPageGroup(directPages, directGroupKey, 1, safeOrder, expandedSet, cap);
      rows.push(...directGroup.rows);
    }

    const hostAggregates = [...subdomainHosts.entries()].map(([host, pages]) => {
      const visits = pages.reduce((total, page) => total + page.visits, 0);
      const lastSeenAt = pages.reduce((latest, page) => {
        if (page.lastSeenAt === null) return latest;
        if (latest === null || page.lastSeenAt > latest) return page.lastSeenAt;
        return latest;
      }, null);
      const addedAt = pages.reduce((latest, page) => {
        if (page.addedAt === null) return latest;
        if (latest === null || page.addedAt > latest) return page.addedAt;
        return latest;
      }, null);
      return { host, pages, visits, lastSeenAt, addedAt, label: hostLabel(host, site) };
    });
    hostAggregates.sort(compareFor(safeOrder));

    for (const hostAgg of hostAggregates) {
      const hostGroupKey = `host:${hostAgg.host}`;
      const hostGroup = buildPageGroup(hostAgg.pages, hostGroupKey, 2, safeOrder, expandedSet, cap);
      rows.push({
        kind: 'host',
        key: hostAgg.host,
        label: hostAgg.label,
        url: `https://${hostAgg.host}/`,
        host: hostAgg.host,
        visits: hostAgg.visits,
        lastSeenAt: hostAgg.lastSeenAt,
        addedAt: hostAgg.addedAt ?? null,
        depth: 1,
        isParent: hostGroup.emittedCount > 0,
        group: hostGroupKey
      });
      rows.push(...hostGroup.rows);
    }
  }

  return rows;
}