/**
 * The log is this device's, the counts are the vault's.
 *
 * Every count change used to leave a line inside the sealed document, so the log travelled to every device and counted
 * against the server's copy — and it was the largest thing in a small vault. What a person actually wants from it is a
 * local record of "why did this number move"; what another device needs is the number. So the counts stay sealed and
 * sync, and the log stays here.
 *
 * A log written by an older build arrives inside the document; `mergeActivity` folds it in on load, newest first, and
 * the next save seals the document without it.
 */

/** Newest first, deduplicated by id, bounded by `limit` lines. */
export function mergeActivity(existing, incoming, limit = 60) {
  const seen = new Map();
  for (const line of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    if (!line || typeof line !== 'object' || typeof line.id !== 'string' || line.id === '') continue;
    const previous = seen.get(line.id);
    if (previous === undefined || String(line.at ?? '') > String(previous.at ?? '')) seen.set(line.id, line);
  }
  return [...seen.values()]
    .sort((left, right) => String(right.at ?? '').localeCompare(String(left.at ?? '')))
    .slice(0, limit);
}

/** The document a save seals: the same list, without the log. */
export function stripActivity(document) {
  if (!document || typeof document !== 'object') return document;
  return { ...document, activity: [] };
}

/** The log a load draws: what the device kept, with anything the sealed copy still carries folded in. */
export function activityFor(document, kept) {
  return mergeActivity(kept, document?.activity ?? []);
}
