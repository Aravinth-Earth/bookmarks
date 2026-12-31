/**
 * The collected half of a backup: its own sealed box under the vault key, and the check a person can run on a
 * saved file before a migration.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { keyFromBytes } from '../public/crypto.js';
import {
  backupAssociated,
  compareHistory,
  historyFingerprint,
  mergeHistories,
  openHistory,
  sealHistory
} from '../public/backup.js';

const ACCOUNT = 'a'.repeat(64);
const KEY_BYTES = Buffer.alloc(32, 7).toString('base64url');

const HISTORY = {
  visits: [
    { url: 'https://a.example/', visitedMs: 1_700_000_000_000, profileId: 'p1' },
    { url: 'https://b.example/', visitedMs: 1_700_000_001_000, profileId: 'p1' }
  ],
  earlier: [
    { url: 'https://old.example/', source: 'legacy', visits: 800, firstSeenAt: '2024-01-01T00:00:00.000Z', lastSeenAt: '2025-01-01T00:00:00.000Z' }
  ],
  extension: { visits: [], earlier: [] }
};

test('a sealed history opens under the same key and account only and carries no address in the clear', async () => {
  const key = await keyFromBytes(KEY_BYTES);
  const sealed = await sealHistory(key, HISTORY, ACCOUNT);
  assert.equal(typeof sealed.iv, 'string');
  assert.equal(sealed.ct.includes('a.example'), false);

  const opened = await openHistory(key, sealed, ACCOUNT);
  assert.deepEqual(opened, HISTORY);

  await assert.rejects(() => openHistory(key, sealed, 'b'.repeat(64)), 'another account refuses the history');
  const otherKey = await keyFromBytes(Buffer.alloc(32, 9).toString('base64url'));
  await assert.rejects(() => openHistory(otherKey, sealed, ACCOUNT), 'another key refuses the history');
});

test('a history box with the wrong shape is refused, not read as an empty history', async () => {
  const key = await keyFromBytes(KEY_BYTES);
  const { seal } = await import('../public/crypto.js');
  const wrong = await seal(key, ['not', 'a', 'history'], backupAssociated(ACCOUNT));
  await assert.rejects(() => openHistory(key, wrong, ACCOUNT), /visits and earlier counts/);
});

test('comparing a backup with the live device reports missing, new and changed data', () => {
  assert.equal(compareHistory(HISTORY, HISTORY).matches, true, 'the same history matches');

  const currentWithNewVisit = {
    ...HISTORY,
    visits: [...HISTORY.visits, { url: 'https://c.example/', visitedMs: 1_700_000_002_000, profileId: 'p1' }]
  };
  const added = compareHistory(HISTORY, currentWithNewVisit);
  assert.equal(added.matches, false);
  assert.deepEqual(added.visits, {
    backedUp: 2,
    current: 3,
    missingFromCurrent: 0,
    newSinceBackup: 1,
    examples: { missing: [], added: ['https://c.example/'] }
  });

  const missing = compareHistory(currentWithNewVisit, HISTORY);
  assert.equal(missing.visits.missingFromCurrent, 1);
  assert.equal(missing.visits.newSinceBackup, 0);
  assert.deepEqual(missing.visits.examples.missing, ['https://c.example/']);

  const changedEarlier = compareHistory(HISTORY, {
    ...HISTORY,
    earlier: [{ ...HISTORY.earlier[0], visits: 801 }]
  });
  assert.equal(changedEarlier.earlier.changed, 1);
  assert.equal(changedEarlier.matches, false);

  /* The same address under another source is a separate count: a backup holding one source is not matched by a
     device that only has the other. */
  const otherSource = { ...HISTORY, earlier: [{ ...HISTORY.earlier[0], source: 'uses:other' }] };
  const bySource = compareHistory(HISTORY, otherSource);
  assert.equal(bySource.matches, false);
  assert.equal(bySource.earlier.missingFromCurrent, 1);
  assert.equal(bySource.earlier.newSinceBackup, 1);

  /* An extension row and a page row are the same data to a person, so a row that drained from the buffer into the
     log still matches the backup it came from. */
  const extensionOnly = { ...HISTORY, visits: [], extension: { visits: HISTORY.visits, earlier: [] } };
  assert.equal(compareHistory(extensionOnly, HISTORY).matches, true, 'where a row lives does not change the match');
});

test('histories combine without duplicating a visit or shrinking a count', () => {
  const merged = mergeHistories(HISTORY, {
    visits: [HISTORY.visits[0], { url: 'https://c.example/', visitedMs: 1_700_000_002_000, profileId: 'p2' }],
    earlier: [{ url: 'https://old.example/', source: 'legacy', visits: 120 }],
    extension: { visits: [{ url: 'https://ext.example/', visitedMs: 1_700_000_003_000 }], earlier: [] }
  });
  assert.equal(merged.extension.visits.length, 1, 'an extension row stays on the extension side');
  assert.equal(merged.visits.length, 3);
  assert.equal(merged.earlier[0].visits, 800, 'the larger total wins');
  assert.equal(merged.earlier[0].firstSeenAt, '2024-01-01T00:00:00.000Z', 'and the wider dates stay');
  assert.equal(historyFingerprint(merged), historyFingerprint(merged));
});
