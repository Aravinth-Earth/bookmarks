/**
 * The high-security default: long EFF words, Argon2id, and a clear marker on what a vault was derived with.
 *
 * Old 13-word PBKDF2 vaults keep opening; nothing here removes that path. New vaults only get the strong one.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ARGON2_MEMORY_KIB,
  ARGON2_PARALLELISM,
  ARGON2_TIME,
  STRONG_WORD_COUNT,
  deriveAccount,
  generateStrongPhrase,
  openVault,
  proveAuth,
  phraseProblem,
  normalizePhrase,
  sealVault
} from '../public/crypto.js';
import { exportSealed, parseSealed } from '../public/import-export.js';
import { WORDLIST_LARGE } from '../public/wordlist-large.js';
import { WORDLIST } from '../public/wordlist.js';
import { argon2id } from '../public/vendor/noble/argon2.js';
import { ml_dsa44 } from '../public/vendor/pq/mldsa.js';

test('the long wordlist is the full EFF list and a strong phrase uses it', () => {
  assert.equal(WORDLIST_LARGE.length, 7776);
  assert.equal(new Set(WORDLIST_LARGE).size, 7776, 'no word repeats');
  assert.equal(STRONG_WORD_COUNT, 20);
  assert.ok(Math.log2(WORDLIST_LARGE.length) * STRONG_WORD_COUNT > 258);

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const words = generateStrongPhrase().split(' ');
    assert.equal(words.length, STRONG_WORD_COUNT);
    for (const word of words) assert.ok(WORDLIST_LARGE.includes(word), `${word} is in the long list`);
  }
});

test('both phrase lengths are accepted, and the long list is still vendored locally', () => {
  assert.equal(phraseProblem(generateStrongPhrase()), null);
  assert.equal(phraseProblem(WORDLIST.slice(0, 13).join(' ')), null);
  assert.notEqual(normalizePhrase(generateStrongPhrase()).split(' ').length, 13);
});

test('the vendored Argon2id parameters are the pinned conservative ones', () => {
  assert.equal(ARGON2_MEMORY_KIB, 65_536);
  assert.equal(ARGON2_TIME, 3);
  assert.equal(ARGON2_PARALLELISM, 1);

  const one = argon2id(new TextEncoder().encode('password'), new TextEncoder().encode('somesalt'), {
    m: 1024,
    t: 2,
    p: 1,
    dkLen: 32
  });
  const two = argon2id(new TextEncoder().encode('password'), new TextEncoder().encode('somesalt'), {
    m: 1024,
    t: 2,
    p: 1,
    dkLen: 32
  });
  assert.deepEqual(one, two, 'the same inputs derive the same bytes');
  assert.notDeepEqual(
    one,
    argon2id(new TextEncoder().encode('other'), new TextEncoder().encode('somesalt'), { m: 1024, t: 2, p: 1, dkLen: 32 })
  );
});

test('the vendored ML-DSA-44 proof key signs and verifies locally', () => {
  const encoder = new TextEncoder();
  const seed = new Uint8Array(32).fill(7);
  const keys = ml_dsa44.keygen(seed);
  const message = encoder.encode('account\nnonce');

  assert.equal(keys.publicKey.length, 1312);
  assert.equal(keys.secretKey.length, 2560);

  const signature = ml_dsa44.sign(message, keys.secretKey);
  assert.equal(signature.length, 2420);
  assert.equal(ml_dsa44.verify(signature, message, keys.publicKey), true);
  assert.equal(ml_dsa44.verify(signature, encoder.encode('account\nother'), keys.publicKey), false);
});

test('a strong account proves sign-in with ML-DSA under the key the server stores', async () => {
  const derived = await deriveAccount(generateStrongPhrase(), { kdf: 'argon2id' });
  assert.equal(derived.proofAlg, 'mldsa44');
  assert.equal(Buffer.from(derived.proofKeyText, 'base64url').length, 1312);

  const proof = await proveAuth(derived.proofKey, derived.serverId, 'a-nonce');
  assert.equal(ml_dsa44.verify(Buffer.from(proof, 'base64url'), new TextEncoder().encode(`${derived.serverId}\na-nonce`), Buffer.from(derived.proofKeyText, 'base64url')), true);
});

test('an Argon2id account is deterministic and marked, and is not the PBKDF2 account', async () => {
  const phrase = generateStrongPhrase();
  const strong = await deriveAccount(phrase, { kdf: 'argon2id' });
  const again = await deriveAccount(phrase, { kdf: 'argon2id' });
  const legacy = await deriveAccount(phrase, { kdf: 'pbkdf2' });

  assert.equal(strong.kdf, 'argon2id');
  assert.equal(strong.iterations, 0, 'a work factor belongs to PBKDF2 only');
  assert.equal(again.vaultKey.algorithm.name, 'AES-GCM');
  assert.deepEqual(strong.proofKeyText, again.proofKeyText);
  assert.notEqual(strong.proofKeyText, legacy.proofKeyText, 'the two KDFs derive different identities');
});

test('a sealed backup of a strong vault opens with the derivation it names, and a nameless one is recovered', async () => {
  const phrase = generateStrongPhrase();
  const derived = await deriveAccount(phrase, { kdf: 'argon2id' });
  const document = { schema: 1, bookmarks: [], tombstones: [], activity: [], prefs: {} };
  const sealed = await sealVault(derived.vaultKey, document, derived.accountId, 1);
  sealed.kdf = derived.kdf;

  const restored = parseSealed(exportSealed(sealed));
  assert.equal(restored.kdf, 'argon2id', 'the file carries the derivation');
  const again = await deriveAccount(phrase, { kdf: restored.kdf });
  assert.deepEqual(await openVault(again.vaultKey, restored, again.accountId, 1), document);

  /* The files a build wrote before the name rode with the box: no kdf, so the legacy key is tried first and refused,
     and the Argon2id one is what opens it. */
  const nameless = { ...restored };
  delete nameless.kdf;
  const legacy = await deriveAccount(phrase, { kdf: 'pbkdf2' });
  await assert.rejects(openVault(legacy.vaultKey, nameless, legacy.accountId, 1), /not sealed under this key/);
  assert.deepEqual(await openVault(again.vaultKey, nameless, again.accountId, 1), document);
});
