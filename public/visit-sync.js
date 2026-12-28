/**
 * Sealed visit chunks — what leaves this device when sync is on.
 *
 * A visit is `{ url, visitedMs, profileId }`. Sync sends them in immutable chunks of at most fifty, each sealed under
 * the vault key with its own associated data, so the server holds only ciphertext, a sequence number and the moment
 * a chunk arrived. The device keeps a cursor per profile (the latest visit it has sent) so a visit is sent once, and
 * a feed cursor (the last chunk it has read) so another device's visits are folded in once.
 */

import { open, seal } from './crypto.js';

export const VISIT_CHUNK_SIZE = 50;

/** The associated data a visit chunk is sealed under: the account, never a chunk's own number. */
export function visitsAssociated(accountId) {
  if (typeof accountId !== 'string' || accountId === '') {
    throw new Error('bookmarks: a visit chunk names the account it belongs to');
  }
  return `bookmarks-visits\n${accountId}`;
}

/** Seal one chunk of visits under the vault key. */
export async function sealVisitChunk(key, visits, accountId) {
  const body = (Array.isArray(visits) ? visits : [])
    .filter((visit) => visit && typeof visit.url === 'string' && Number.isFinite(visit.visitedMs))
    .map((visit) => ({
      url: visit.url,
      visitedMs: visit.visitedMs,
      profileId: typeof visit.profileId === 'string' ? visit.profileId : ''
    }));
  return seal(key, body, visitsAssociated(accountId));
}

/** Open one sealed chunk, or throw when the key, the account or the ciphertext is wrong. */
export async function openVisitChunk(key, sealed, accountId) {
  const value = await open(key, sealed, visitsAssociated(accountId));
  if (!Array.isArray(value)) throw new Error('bookmarks: a visit chunk carries a list');
  return value
    .filter((visit) => visit && typeof visit.url === 'string' && Number.isFinite(visit.visitedMs))
    .map((visit) => ({
      url: visit.url,
      visitedMs: visit.visitedMs,
      profileId: typeof visit.profileId === 'string' ? visit.profileId : ''
    }));
}

/** The visits a set of per-profile cursors has not sent yet, oldest first. */
export function pendingVisits(visits, cursors = {}) {
  const out = [];
  for (const visit of Array.isArray(visits) ? visits : []) {
    if (!visit || typeof visit.url !== 'string' || !Number.isFinite(visit.visitedMs)) continue;
    const profileId = typeof visit.profileId === 'string' ? visit.profileId : '';
    const cursor = Number.isFinite(cursors?.[profileId]) ? cursors[profileId] : 0;
    if (visit.visitedMs > cursor) out.push({ url: visit.url, visitedMs: visit.visitedMs, profileId });
  }
  return out.sort((left, right) => left.visitedMs - right.visitedMs || left.url.localeCompare(right.url));
}

/** Split the pending visits into chunks of at most `size`. */
export function chunkVisits(visits, cursors = {}, size = VISIT_CHUNK_SIZE) {
  const pending = pendingVisits(visits, cursors);
  const chunks = [];
  const step = Number.isInteger(size) && size > 0 ? size : VISIT_CHUNK_SIZE;
  for (let at = 0; at < pending.length; at += step) chunks.push(pending.slice(at, at + step));
  return chunks;
}

/** Move the cursors past the visits one delivered chunk carried. */
export function advanceCursors(cursors = {}, visits = []) {
  const next = { ...(cursors && typeof cursors === 'object' ? cursors : {}) };
  for (const visit of Array.isArray(visits) ? visits : []) {
    if (!visit || typeof visit.url !== 'string' || !Number.isFinite(visit.visitedMs)) continue;
    const profileId = typeof visit.profileId === 'string' ? visit.profileId : '';
    const before = Number.isFinite(next[profileId]) ? next[profileId] : 0;
    if (visit.visitedMs > before) next[profileId] = visit.visitedMs;
  }
  return next;
}
