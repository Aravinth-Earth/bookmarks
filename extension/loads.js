/**
 * One finished page load is one visit.
 *
 * `chrome.tabs.onUpdated` with `status: 'complete'` is the event the worker counts, and on some pages it fires twice for
 * one load — a GitHub reload did, in the real browser on 25 Nov: two complete events, one document. The duplicate
 * arrives immediately, while a reload a person makes is at least a second later, so a second event for the same tab and
 * address inside a short window is the same load. The address is part of the key: an in-page navigation to another
 * address is a new visit even when it is quick.
 */
export const SAME_LOAD_MS = 1200;

export function sameLoad(previous, { url, now }, windowMs = SAME_LOAD_MS) {
  if (!previous || previous.url !== url) return false;
  const age = now - previous.at;
  return Number.isFinite(age) && age >= 0 && age < windowMs;
}
