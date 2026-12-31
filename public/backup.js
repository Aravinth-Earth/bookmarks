/**
 * The collected half of a profile backup.
 *
 * A backup file a person keeps carries two things: the vault, and the collected history that never travels with
 * it — the visit log, its earlier-count rows and the extension's buffer. In the sealed format the history is a
 * second box under the same vault key, with its own associated data, so it cannot be opened as the vault and it
 * still names no account id in the clear.
 *
 * This module owns that box and the comparison used when a person checks a saved file against what is on this
 * device. It is pure apart from the crypto calls, so `node --test` can exercise it without a browser.
 */

import { open, seal } from './crypto.js';
import { normalizeHistory } from './import-export.js';

/** The associated data a backup history is sealed under: this account, never the vault's own data. */
export function backupAssociated(accountId) {
  if (typeof accountId !== 'string' || accountId === '') {
    throw new Error('bookmarks: a backup history names the account it belongs to');
  }
  return `bookmarks-backup\n${accountId}`;
}

/** Seal the collected history of a profile backup under the vault key. */
export async function sealHistory(key, history, accountId) {
  return seal(key, normalizeHistory(history), backupAssociated(accountId));
}

/** Open the sealed history of a profile backup, or throw. */
export async function openHistory(key, sealed, accountId) {
  const value = await open(key, sealed, backupAssociated(accountId));
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('bookmarks: a backup history carries visits and earlier counts');
  }
  if (!Array.isArray(value.visits) || !Array.isArray(value.earlier)) {
    throw new Error('bookmarks: a backup history carries visits and earlier counts');
  }
  return normalizeHistory(value);
}

/** The history as one pair of lists, wherever each row lives: what the person has, not which store holds it. */
function combinedHistory(history) {
  const normalized = normalizeHistory(history);
  return normalizeHistory({
    visits: [...normalized.visits, ...normalized.extension.visits],
    earlier: [...normalized.earlier, ...normalized.extension.earlier]
  });
}

/** A stable string for a history, so two descriptions of the same data compare equal. */
export function historyFingerprint(history) {
  return JSON.stringify(combinedHistory(history));
}

function visitKey(visit) {
  return `${visit.profileId ?? ''}|${visit.url}|${visit.visitedMs}`;
}

function earlierSlot(row) {
  return `${row.url}\u0000${row.source ?? ''}`;
}

function earlierDigest(row) {
  return `${row.visits}|${row.firstSeenAt ?? ''}|${row.lastSeenAt ?? ''}`;
}

/**
 * Compare a backup's collected history with what the device holds now.
 *
 * `missingFromCurrent` is data the backup has and this device does not — a backup that is ahead or a restore that
 * lost rows. `newSinceBackup` is data this device gathered after the file was written — a backup that is behind,
 * usually because a page was opened while the sheet was open. Either one means the file does not describe the
 * current state; zero of both means it matches.
 */
export function compareHistory(backedUp, current) {
  const backup = combinedHistory(backedUp);
  const live = combinedHistory(current);

  const backupVisits = new Map(backup.visits.map((visit) => [visitKey(visit), visit]));
  const liveVisits = new Map(live.visits.map((visit) => [visitKey(visit), visit]));
  const missingVisits = [...backupVisits.keys()].filter((key) => !liveVisits.has(key));
  const newVisits = [...liveVisits.keys()].filter((key) => !backupVisits.has(key));

  const backupEarlier = new Map(backup.earlier.map((row) => [earlierSlot(row), earlierDigest(row)]));
  const liveEarlier = new Map(live.earlier.map((row) => [earlierSlot(row), earlierDigest(row)]));
  const missingEarlier = [...backupEarlier.keys()].filter((slot) => !liveEarlier.has(slot));
  const newEarlier = [...liveEarlier.keys()].filter((slot) => !backupEarlier.has(slot));
  const changedEarlier = [...backupEarlier.keys()].filter(
    (slot) => liveEarlier.has(slot) && backupEarlier.get(slot) !== liveEarlier.get(slot)
  );

  const matches =
    missingVisits.length === 0 &&
    newVisits.length === 0 &&
    missingEarlier.length === 0 &&
    newEarlier.length === 0 &&
    changedEarlier.length === 0;

  return {
    matches,
    visits: {
      backedUp: backup.visits.length,
      current: live.visits.length,
      missingFromCurrent: missingVisits.length,
      newSinceBackup: newVisits.length,
      examples: {
        missing: missingVisits.slice(0, 3).map((key) => backupVisits.get(key).url),
        added: newVisits.slice(0, 3).map((key) => liveVisits.get(key).url)
      }
    },
    earlier: {
      backedUp: backup.earlier.length,
      current: live.earlier.length,
      missingFromCurrent: missingEarlier.length,
      newSinceBackup: newEarlier.length,
      changed: changedEarlier.length
    }
  };
}

/** Fold any number of histories into one, the same way two backups of the same profile are combined. */
export function mergeHistories(...histories) {
  const all = histories.map((history) => normalizeHistory(history));
  return normalizeHistory({
    visits: all.flatMap((history) => history.visits),
    earlier: all.flatMap((history) => history.earlier),
    extension: {
      visits: all.flatMap((history) => history.extension.visits),
      earlier: all.flatMap((history) => history.extension.earlier)
    }
  });
}
