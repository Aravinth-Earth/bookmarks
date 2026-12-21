/**
 * A moment as a person reads it, with the zone it is read in.
 *
 * The owner is shown two account dates: when the vault was created, and when the account last
 * moved. Both arrive as milliseconds, and both are read on the viewer's own clock — the same
 * instant is a different hour in another place, and a date without the hour cannot tell two
 * sessions on one day apart. The zone's short name is stated once, beside the hour, so a reader
 * who is travelling knows which clock the hour belongs to.
 *
 * The day and month are written in the page's own locale (`en-IN` or `ta-IN`): a browser set to
   another language would otherwise print the same row in a script the rest of the page is not
   in. The zone stays the reader's own. The tests name both so the expected string does not move
   with the machine.
 *
 * The shorter forms below follow the same rule for the places that have only a column to spare:
 * a day for "Last used", a clock for the toolbar, and both for one activity line. None of them
 * names the zone, because those labels sit in a sentence that already does, or in a column too
 * narrow for it. A stamp the page stored as an ISO string is read here too: bookmarks and activity
 * carry their moments that way, while the account carries milliseconds.
 */

/** What a line shows when the account has no such moment: a dash, never an empty line. */
import { locale } from './i18n.js';

export const MISSING_STAMP = '—';

/* Dates follow the page's language; English visitors keep the exact `en-IN` wording. */
const dateLocale = locale === 'ta' ? 'ta-IN' : 'en-IN';

/* The one reader of a stamp, so a millisecond number and an ISO string from the vault mean the
   same thing here. Zero, a non-number and a string that is not a date are all absent. */
function momentOf(stamp) {
  if (typeof stamp === 'number') {
    if (!Number.isFinite(stamp) || stamp <= 0) return null;
  } else if (typeof stamp === 'string') {
    if (stamp.trim() === '') return null;
  } else {
    return null;
  }

  const when = new Date(stamp);
  return Number.isNaN(when.getTime()) ? null : when;
}

/* The zone is only added when a caller names one, so the page's own clock stays the default. */
function zoneOption(timeZone) {
  return timeZone ? { timeZone } : {};
}

/**
 * A day short enough for a column: `2 Dec`.
 *
 * `year: true` adds the year for a sentence that names a saved copy, where a day alone cannot
 * tell this year's copy from last year's.
 */
export function formatShortDate(stamp, { locale = dateLocale, timeZone = undefined, year = false } = {}) {
  const when = momentOf(stamp);
  if (!when) return MISSING_STAMP;

  return when.toLocaleDateString(locale, {
    day: 'numeric',
    month: 'short',
    ...(year ? { year: 'numeric' } : {}),
    ...zoneOption(timeZone)
  });
}

/** A clock for the toolbar: `02:03`, 24-hour and as narrow as the two numbers allow. */
export function formatClock(stamp, { locale = dateLocale, timeZone = undefined } = {}) {
  const when = momentOf(stamp);
  if (!when) return MISSING_STAMP;

  return when.toLocaleTimeString(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    ...zoneOption(timeZone)
  });
}

/** A day and its clock for one activity line: `2 Dec, 02:03`. */
export function formatDayTime(stamp, { locale = dateLocale, timeZone = undefined, year = false, seconds = false } = {}) {
  const when = momentOf(stamp);
  if (!when) return MISSING_STAMP;

  return when.toLocaleString(locale, {
    day: 'numeric',
    month: 'short',
    ...(year ? { year: 'numeric' } : {}),
    hour: '2-digit',
    minute: '2-digit',
    ...(seconds ? { second: '2-digit' } : {}),
    hourCycle: 'h23',
    ...zoneOption(timeZone)
  });
}

/**
 * A stored millisecond stamp as `8 Nov 2026, 14:34 GMT+5:30`, or a dash when it is absent.
 *
 * A stamp of zero and a stamp that is not a number are absent: the account record writes these
 * once it exists, so a caller that never saw one is reading a vault that was never told.
 */
export function formatStamp(stamp, { locale = dateLocale, timeZone = undefined } = {}) {
  if (typeof stamp !== 'number' || !Number.isFinite(stamp) || stamp <= 0) return MISSING_STAMP;

  const when = new Date(stamp);
  if (Number.isNaN(when.getTime())) return MISSING_STAMP;

  return when.toLocaleString(locale, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
    ...(timeZone ? { timeZone } : {})
  });
}
