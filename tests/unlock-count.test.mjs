/** The count an unlock derives at, with the derive and the server question injected. */

import test from 'node:test';
import assert from 'node:assert/strict';

import { derivationFor, kdfForPhrase } from '../public/unlock-count.js';
import { PBKDF2_FLOOR, PBKDF2_LEGACY } from '../public/crypto.js';

const STRONG = Array.from({ length: 20 }, (_, index) => `word${index}`).join(' ');
const LEGACY = Array.from({ length: 13 }, (_, index) => `word${index}`).join(' ');

function rig({ found = [], fail = null } = {}) {
  const derived = [];
  const asked = [];
  return {
    derived,
    asked,
    options: {
      derive: async (count) => {
        derived.push(count);
        return { count, serverId: `id-${count}`, accountId: 'phrase-id' };
      },
      find: async (candidate) => {
        asked.push(candidate.count);
        if (fail) throw fail;
        return found.includes(candidate.count);
      }
    }
  };
}

test('a twenty-word phrase on a device with no record names Argon2id', () => {
  assert.deepEqual(kdfForPhrase(STRONG, null), { kdf: 'argon2id', stalePlaceholder: false });
});

test('a twenty-word phrase reads past the empty PBKDF2 placeholder a wrong guess left', () => {
  assert.deepEqual(kdfForPhrase(STRONG, { kdf: 'pbkdf2', sealed: {} }), {
    kdf: 'argon2id',
    stalePlaceholder: true
  });
});

test('a twenty-word phrase keeps a real Argon2id record', () => {
  assert.deepEqual(kdfForPhrase(STRONG, { kdf: 'argon2id', sealed: {} }), {
    kdf: 'argon2id',
    stalePlaceholder: false
  });
});

test('a thirteen-word phrase stays on PBKDF2 unless its record says otherwise', () => {
  assert.deepEqual(kdfForPhrase(LEGACY, null), { kdf: 'pbkdf2', stalePlaceholder: false });
  assert.deepEqual(kdfForPhrase(LEGACY, { kdf: 'argon2id', sealed: {} }), {
    kdf: 'argon2id',
    stalePlaceholder: false
  });
});

test('a device with a record derives once, at its own count, and asks nothing', async () => {
  const r = rig();
  const chosen = await derivationFor('p', { ...r.options, hasRecord: true, recorded: 600_000 });
  assert.equal(chosen.count, 600_000);
  assert.deepEqual(r.derived, [600_000]);
  assert.deepEqual(r.asked, []);
});

test('a device with no record tries the legacy count, then the floor, and keeps the one the server knows', async () => {
  const r = rig({ found: [PBKDF2_FLOOR] });
  const chosen = await derivationFor('p', { ...r.options, hasRecord: false });
  assert.equal(chosen.count, PBKDF2_FLOOR);
  assert.deepEqual(r.derived, [PBKDF2_LEGACY, PBKDF2_FLOOR]);
});

test('a legacy account is kept at the first count, without a second derivation', async () => {
  const r = rig({ found: [PBKDF2_LEGACY] });
  const chosen = await derivationFor('p', { ...r.options, hasRecord: false });
  assert.equal(chosen.count, PBKDF2_LEGACY);
  assert.deepEqual(r.derived, [PBKDF2_LEGACY]);
});

test('neither count finding an account falls through to the floor, where a new vault is sealed', async () => {
  const r = rig({ found: [] });
  const chosen = await derivationFor('p', { ...r.options, hasRecord: false });
  assert.equal(chosen.count, PBKDF2_FLOOR);
  assert.deepEqual(r.derived, [PBKDF2_LEGACY, PBKDF2_FLOOR]);
});

test('a disabled or deleted account answers at its own count, not a second guess', async () => {
  for (const code of ['ACCOUNT_DISABLED', 'ACCOUNT_DELETED']) {
    const error = Object.assign(new Error(code), { code });
    const r = rig({ fail: error });
    const chosen = await derivationFor('p', { ...r.options, hasRecord: false });
    assert.equal(chosen.count, PBKDF2_LEGACY);
    assert.deepEqual(r.derived, [PBKDF2_LEGACY]);
  }
});

test('offline keeps the first derivation instead of reporting a wrong phrase', async () => {
  const r = rig({ fail: Object.assign(new Error('offline'), { code: 'NETWORK' }) });
  const chosen = await derivationFor('p', { ...r.options, hasRecord: false });
  assert.equal(chosen.count, PBKDF2_LEGACY);
  assert.deepEqual(r.derived, [PBKDF2_LEGACY]);
});
