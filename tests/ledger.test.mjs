/**
 * The ledger's state rules: the four sync states, the two place states, and the use split.
 *
 * The precedence matters: offline beats a queue, a named wait beats the queue, and a queue beats
 * "live", so a settled word can never stand over a change that has not been sent.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ACTIVE_WINDOW_MS,
  countBreakdown,
  ledgerState,
  placeState,
  seqLabel
} from '../public/ledger.js';

const NOW = 1_700_000_000_000;

test('the four states are chosen in the order that keeps the queue honest', () => {
  assert.equal(ledgerState({ now: NOW, online: false, pending: 3 }).state, 'offline');
  assert.equal(ledgerState({ now: NOW, error: 'network', pending: 3 }).state, 'offline');
  assert.equal(
    ledgerState({ now: NOW, holdUntil: NOW + 42_000, pending: 3 }).state,
    'waiting'
  );
  assert.equal(ledgerState({ now: NOW, pending: 3, socketOpen: true }).state, 'queued');
  assert.equal(ledgerState({ now: NOW, socketOpen: true }).state, 'live');
});

test('a queue is never called live, even when the socket is open and a sync just finished', () => {
  const state = ledgerState({ now: NOW, pending: 2, socketOpen: true, syncedAt: NOW });
  assert.equal(state.state, 'queued');
  assert.match(state.label, /2 changes waiting/);
  assert.notEqual(state.label, 'Live');
});

test('a named wait says how long, and a throttle without a hold still says waiting', () => {
  assert.match(
    ledgerState({ now: NOW, holdUntil: NOW + 42_000 }).label,
    /Waiting 42s/
  );
  assert.equal(ledgerState({ now: NOW, error: 'throttled' }).state, 'waiting');
  assert.equal(ledgerState({ now: NOW, error: 'locked' }).state, 'waiting');
});

test('a first sync that has not happened is not called live', () => {
  const state = ledgerState({ now: NOW, online: true });
  assert.equal(state.state, 'live');
  assert.equal(state.label, 'Not synced yet');
});

test('a place is active inside the window and signed in after it', () => {
  assert.equal(placeState({ lastSeenAt: NOW - 1000 }, NOW), 'active');
  assert.equal(placeState({ lastSeenAt: NOW - ACTIVE_WINDOW_MS }, NOW), 'active');
  assert.equal(placeState({ lastSeenAt: NOW - ACTIVE_WINDOW_MS - 1 }, NOW), 'signed-in');
  assert.equal(placeState({ lastSeenAt: 0 }, NOW), 'signed-in');
});

test('the use split names this device, earlier devices and the legacy aggregate', () => {
  const bookmark = {
    clickCount: 2,
    uses: { current: 3, old: 4, older: 5, legacy: 1 }
  };
  const split = countBreakdown(bookmark, 'current');

  assert.deepEqual(split, { here: 6, earlier: 9, total: 15, devices: 2 });
  assert.deepEqual(countBreakdown({}, 'current'), { here: 0, earlier: 0, total: 0, devices: 0 });
});

test('the sequence label is readable and never invents a number', () => {
  assert.equal(seqLabel(12481), 'seq 12,481');
  assert.equal(seqLabel(0), 'seq 0');
  assert.equal(seqLabel(undefined), 'seq 0');
});
