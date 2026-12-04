/**
 * The table that remembers a host's destination verdict, so a caller cannot make this Worker ask DNS about the same
 * name twice a second, and cannot grow the table for the life of the isolate either.
 *
 * It is separate from the Worker so the bound can be tested: the route-level test would need a hundred and one
 * lookups, and the fetch limiter refuses them long before the table is full.
 */

/** A verdict is reused for a minute, so a burst for one host resolves once. */
export const DNS_TTL_MS = 60_000;

/** The table holds at most this many hosts. Expired entries are dropped on write; the oldest insertion goes next. */
export const DNS_CACHE_MAX = 100;

/** host -> { refused, expires }. Insertion order is the eviction order. */
const verdicts = new Map();

/** The verdict still inside its minute, or null. */
export function cachedVerdict(host, now = Date.now()) {
  const entry = verdicts.get(host);
  if (!entry || entry.expires <= now) return null;
  return entry.refused;
}

/** Record a verdict, dropping what has expired and evicting the oldest insertion when the table is full. */
export function rememberVerdict(host, refused, now = Date.now()) {
  for (const [name, entry] of verdicts) {
    if (entry.expires <= now) verdicts.delete(name);
  }
  if (verdicts.size >= DNS_CACHE_MAX) verdicts.delete(verdicts.keys().next().value);
  verdicts.set(host, { refused, expires: now + DNS_TTL_MS });
}

/** How many hosts are remembered. For the test that pins the bound. */
export function cachedVerdictCount() {
  return verdicts.size;
}

/** Forget everything. Tests only: an isolate never needs this, a test file shares one process with its siblings. */
export function forgetVerdicts() {
  verdicts.clear();
}
