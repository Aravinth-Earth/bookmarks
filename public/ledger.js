/**
 * The status ledger's pure rules: one state for the sync, one state for a place, and the split of
 * a bookmark's uses between this device and the ones that came before.
 *
 * The UI reads these; nothing here touches the network, storage or the clock beyond `now`.
 */
import { t } from './i18n.js';

export const ACTIVE_WINDOW_MS = 2 * 60 * 1000;

/**
 * The four states the ledger says, in the order that decides between them.
 *
 * Offline wins over a queue (the queue is local and safe), a named wait wins over the queue, and a
 * queue wins over "live": the line may never say a settled word while a change is still waiting.
 */
export function ledgerState({
  now = Date.now,
  online = true,
  pending = 0,
  holdUntil = 0,
  socketOpen = false,
  syncedAt = 0,
  error = ''
} = {}) {
  if (!online || error === 'network') {
    return { state: 'offline', label: t('Offline'), detail: t('Saved on this device') };
  }
  if (holdUntil > now) {
    const seconds = Math.max(1, Math.ceil((holdUntil - now) / 1000));
    return { state: 'waiting', label: t("Waiting ${seconds}s", ['Waiting ', 's'], [seconds]), detail: t('The server asked for a pause') };
  }
  if (pending > 0) {
    return {
      state: 'queued',
      label: t("${pending} change${pending === 1 ? '' : 's'} waiting", ['', ' change', ' waiting'], [pending, pending === 1 ? '' : 's']),
      detail: t('Saved here')
    };
  }
  if (error === 'throttled' || error === 'locked') {
    return { state: 'waiting', label: t('Waiting'), detail: t('Retrying shortly') };
  }
  if (error) {
    return { state: 'waiting', label: t('Needs attention'), detail: t('The vault still works here') };
  }
  return {
    state: 'live',
    label: socketOpen || syncedAt ? t('Live') : t('Not synced yet'),
    detail: socketOpen ? t('Connected') : syncedAt ? t('Up to date') : t('Waiting for the first sync')
  };
}

/** A place is active while it has been seen recently, otherwise it is signed in with a last-seen time. */
export function placeState(session, now = Date.now) {
  const lastSeen = Number(session?.lastSeenAt) || 0;
  return lastSeen > 0 && now - lastSeen <= ACTIVE_WINDOW_MS ? 'active' : 'signed-in';
}

/** The sequence as the ledger prints it. */
export function seqLabel(seq) {
  const value = Number(seq);
  return t("seq ${Number.isInteger(value) && value > 0 ? value.toLocaleString('en-US') : '0'}", ['seq ', ''], [Number.isInteger(value) && value > 0 ? value.toLocaleString('en-US') : '0']);
}

/**
 * How a bookmark's uses divide, including the legacy aggregate from a v1 document and the number
 * of earlier device slots that contributed. `useSplit` remains the two-way sentence; this names
 * the parts the ledger and the edit sheet draw.
 */
export function countBreakdown(bookmark, device) {
  const uses = bookmark?.uses && typeof bookmark.uses === 'object' ? bookmark.uses : {};
  const here = (Number.isInteger(bookmark?.clickCount) ? bookmark.clickCount : 0) +
    (Number.isInteger(uses[device]) ? uses[device] : 0) +
    (Number.isInteger(uses.legacy) ? uses.legacy : 0);
  let earlier = 0;
  let devices = 0;
  for (const [slot, count] of Object.entries(uses)) {
    if (slot === device || slot === 'legacy' || !Number.isInteger(count) || count <= 0) continue;
    earlier += count;
    devices += 1;
  }
  return { here, earlier, total: here + earlier, devices };
}
