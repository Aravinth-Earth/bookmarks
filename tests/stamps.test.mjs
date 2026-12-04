/**
 * The lines the owner reads for a vault's dates: a day, an hour, and the zone the hour is in.
 *
 * The two properties that matter are that the hour is there at all — a date alone cannot tell
 * two sessions on one day apart — and that an absent stamp is a dash rather than an empty
 * line. The zone is named once, so two rows from the same vault do not look like two clocks.
 *
 * The shorter labels on the page — a column's day, the toolbar's clock, one activity line — are
 * read in the same fixed English, and name no zone at all. Their moments are built from local
 * parts or read in UTC so the expected string does not move with the machine.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MISSING_STAMP,
  formatClock,
  formatDayTime,
  formatShortDate,
  formatStamp
} from '../public/stamps.js';

/* 2026-11-08T09:04:00Z. Both zones below are named so the expected string does not move with
   the machine the tests run on. */
const STAMP = Date.UTC(2026, 10, 8, 9, 4);

test('a stamp is read as the day, the hour and the minute in the named zone', () => {
  assert.equal(
    formatStamp(STAMP, { locale: 'en-GB', timeZone: 'UTC' }),
    '8 Nov 2026, 09:04 UTC'
  );
});

test('the hour follows the zone, so the same instant reads differently elsewhere', () => {
  assert.equal(
    formatStamp(STAMP, { locale: 'en-US', timeZone: 'America/New_York' }),
    'Nov 8, 2026, 04:04 AM EST'
  );
});

test('the zone is named once, beside the time', () => {
  const label = formatStamp(STAMP, { locale: 'en-GB', timeZone: 'UTC' });
  assert.equal(label.split('UTC').length - 1, 1);
  assert.match(label, /\d{2}:\d{2}/, 'the minutes are there, not just the day');
});

test('an absent stamp is a dash and not an empty line', () => {
  for (const absent of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, '', '1700000000000', {}]) {
    assert.equal(formatStamp(absent), MISSING_STAMP, `${String(absent)} has no date`);
  }
});

test('the dash is the one the rest of the app uses', () => {
  assert.equal(MISSING_STAMP, '—');
});

/* Local parts, so the same wall-clock moment is read the same way on every machine. */
const LOCAL = new Date(2026, 11, 2, 2, 3).getTime();

test('a short date is the day and month in the page’s English', () => {
  assert.equal(formatShortDate(LOCAL), '2 Dec');
});

test('a clock is 24-hour and compact enough for the toolbar', () => {
  assert.equal(formatClock(LOCAL), '02:03');
});

test('an activity line reads the day and the clock together', () => {
  assert.equal(formatDayTime(LOCAL), '2 Dec, 02:03');
});

test('a saved copy keeps its year, because a day alone cannot name the copy', () => {
  assert.equal(formatDayTime(LOCAL, { year: true }), '2 Dec 2026, 02:03');
  assert.equal(formatShortDate(LOCAL, { year: true }), '2 Dec 2026');
});

test('a copy can be named to the second when a minute holds more than one', () => {
  const withSeconds = new Date(2026, 11, 2, 2, 3, 7).getTime();
  assert.equal(formatDayTime(withSeconds, { year: true, seconds: true }), '2 Dec 2026, 02:03:07');
});

test('a moment stored as an ISO string reads the same as its milliseconds', () => {
  const iso = new Date(LOCAL).toISOString();
  assert.equal(formatShortDate(iso), '2 Dec');
  assert.equal(formatClock(iso), '02:03');
  assert.equal(formatDayTime(iso), '2 Dec, 02:03');
});

test('a named zone moves the hour without adding its name to a short label', () => {
  const utc = Date.UTC(2026, 10, 8, 9, 4);
  assert.equal(formatShortDate(utc, { timeZone: 'UTC' }), '8 Nov');
  assert.equal(formatClock(utc, { timeZone: 'UTC' }), '09:04');
  assert.equal(formatDayTime(utc, { timeZone: 'UTC' }), '8 Nov, 09:04');
  for (const label of [
    formatShortDate(utc, { timeZone: 'UTC' }),
    formatClock(utc, { timeZone: 'UTC' }),
    formatDayTime(utc, { timeZone: 'UTC' })
  ]) {
    assert.doesNotMatch(label, /UTC|GMT/, 'a narrow column has no room for the zone');
  }
});

test('an absent or unreadable stamp is a dash in every short form', () => {
  const absent = [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, '', ' ', 'not a date', {}, []];
  for (const value of absent) {
    assert.equal(formatShortDate(value), MISSING_STAMP, `${String(value)} has no short date`);
    assert.equal(formatClock(value), MISSING_STAMP, `${String(value)} has no clock`);
    assert.equal(formatDayTime(value), MISSING_STAMP, `${String(value)} has no day and time`);
  }
});
