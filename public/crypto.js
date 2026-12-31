/**
 * Bookmarks — the one module that turns a phrase into a vault key.
 *
 * A phrase is 13 words from `wordlist.js`, about 134 bits. It is stretched once with
 * PBKDF2-SHA256, and the result is split with HKDF into two values that never meet again:
 * the AES-256-GCM key that seals the vault, and the auth secret the server uses to recognise
 * the account. A database holding the auth secret says nothing about the key.
 *
 * The PBKDF2 salt is a hash of the account id, so it is deterministic per account and carries
 * no secret the server does not already hold. Nothing here is stored and nothing has to be
 * migrated: the same phrase derives the same key on any device, for as long as the phrase
 * exists. That is the property the retired client lacked.
 *
 * Plain ES module, one import (the word list), no build step. WebCrypto is `globalThis.crypto`
 * in a browser and under `node --test`.
 */

import { t } from './i18n.js';
import { argon2id } from './vendor/noble/argon2.js';
import { ml_dsa44 } from './vendor/pq/mldsa.js';
import { WORDLIST_LARGE } from './wordlist-large.js';
import { WORDLIST } from './wordlist.js';

export const DOMAIN_PREFIX = 'bmk1:';

/* Every derivation input starts with one of these, and no label prefixes another. */
export const LABELS = Object.freeze({
  account: `${DOMAIN_PREFIX}account:`,
  auth: `${DOMAIN_PREFIX}auth:`,
  key: `${DOMAIN_PREFIX}key:`,
  proof: `${DOMAIN_PREFIX}proof:`
});

export const WORD_COUNT = 13;
/* New vaults have no low-security option: twenty words from the EFF long list, about 259 bits of entropy. */
export const STRONG_WORD_COUNT = 20;
export const ARGON2_MEMORY_KIB = 65_536;
export const ARGON2_TIME = 3;
export const ARGON2_PARALLELISM = 1;
/**
 * The work factor a new vault is worth, and the one every record written before it names.
 *
 * PBKDF2-HMAC-SHA256 at 600,000 is the current guidance; 210,000 was the guidance when this vault was written and is
 * what every existing record was derived at. The count is a property of the record, never a constant of the build: the
 * phrase's own id is derived without PBKDF2, so a device can read the count a vault needs before it derives anything,
 * and an old vault keeps opening exactly as it did. Moving a vault to the higher count is a separate, deliberate step
 * (it changes the identity keys), so nothing here does it silently.
 */
export const PBKDF2_FLOOR = 600_000;
export const PBKDF2_LEGACY = 210_000;
export const PBKDF2_ITERATIONS = PBKDF2_LEGACY;

/** A recorded count, or the legacy one for a record that named none. */
export function workFactorOf(value) {
  const count = Number(value);
  return Number.isInteger(count) && count >= PBKDF2_LEGACY ? count : PBKDF2_LEGACY;
}
/** The counts a device with no record may have been sealed at: the legacy one, then the floor. */
export function workFactorsToTry(recorded) {
  const count = Number(recorded);
  if (Number.isInteger(count) && count >= PBKDF2_LEGACY) return [count];
  return [PBKDF2_LEGACY, PBKDF2_FLOOR];
}

export const KEY_BITS = 256;
export const IV_BYTES = 12;
/* A sealed plaintext is a whole number of these, so the stored length names a size band and not
   the entry count. Four 320-byte bookmarks or three 400-byte ones land in the same band. */
export const PAD_BUCKET_BYTES = 1024;
/* The envelope's own marker. An old blob is a bare document and carries no marker, so it opens
   exactly as it always did. */
export const PAD_VERSION = 2;
/* The vault blob's associated data names the version the blob was sealed at, so a server that
   serves an older ciphertext under a newer number no longer produces a readable vault. A blob
   sealed before this existed names no version and its associated data is the account id alone;
   `openVault` accepts that shape once, for as long as the device has not written in the bound
   shape itself. */
export const VAULT_AD_VERSION = 2;
/* Separates the three fields so no account id can be read as a longer one plus a version. */
const VAULT_AD_SEPARATOR = '\n';
export const ACCOUNT_ID_BYTES = 16;
/* 16 bytes, base64url, unpadded. */
export const ACCOUNT_ID_LENGTH = 22;
/* 32 bytes, base64url, unpadded. */
export const AUTH_LENGTH = 43;
/* The id of an account created from a phrase commits to the phrase's public key, so holding the id
   and holding the key are the same fact. The prefix separates this hash from every other use of
   SHA-256 in this file, and it is not the `bmk1:` family: that family derives the legacy id and the
   vault's salt, and both must keep producing exactly what they produced before. */
export const ACCOUNT_ID_V2_PREFIX = 'bookmarks-account-v2';
export const COMMITTED_ID_LENGTH = 64; // hex, one SHA-256

/* Old phrases use the short list; new ones use the long list. A typed phrase is accepted from either so an old
   vault keeps opening during migration, but only the long list is ever generated for a new or upgraded vault. */
const WORD_SET = new Set([...WORDLIST, ...WORDLIST_LARGE]);
const NEW_WORDS_PER_BLOCK = Math.floor(65_536 / WORDLIST_LARGE.length) * WORDLIST_LARGE.length;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/* 1296 does not divide 65536, so a plain modulo would bias the first 736 words. Read two bytes
   and discard anything past the last whole block instead. */
const WORDS_PER_BLOCK = Math.floor(65_536 / WORDLIST.length) * WORDLIST.length;

function toBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export { toBase64Url };

function fromBase64Url(text, what) {
  if (typeof text !== 'string' || text === '' || !/^[A-Za-z0-9_-]+$/.test(text)) {
    throw new Error(`bookmarks: ${what} is not base64url`);
  }
  const padding = (4 - (text.length % 4)) % 4;
  let binary;
  try {
    if (padding === 3) throw new Error('impossible length');
    binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padding));
  } catch {
    throw new Error(`bookmarks: ${what} is not base64url`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
  return bytes;
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

function isCryptoKey(value) {
  return typeof CryptoKey === 'function' && value instanceof CryptoKey;
}

/** A fresh phrase, uniform over the list, joined by single spaces. */
export function generatePhrase() {
  const words = [];
  while (words.length < WORD_COUNT) {
    for (const value of crypto.getRandomValues(new Uint16Array(1))) {
      if (value < WORDS_PER_BLOCK) words.push(WORDLIST[value % WORDLIST.length]);
    }
  }
  return words.join(' ');
}

/** A high-security phrase for a new or upgraded vault: 20 EFF long-list words, ~259 bits. */
export function generateStrongPhrase() {
  const words = [];
  while (words.length < STRONG_WORD_COUNT) {
    for (const value of crypto.getRandomValues(new Uint16Array(1))) {
      if (value < NEW_WORDS_PER_BLOCK) words.push(WORDLIST_LARGE[value % WORDLIST_LARGE.length]);
    }
  }
  return words.join(' ');
}

/**
 * Fold what a person typed into the canonical form, or refuse it.
 *
 * Case and spacing carry no meaning. An unknown word is a refusal rather than a silent
 * substitution: a phrase with a typo must not derive a key for a vault nobody can open.
 *
 * @returns {string} the 13 lowercase words, single-spaced
 */
/**
 * What is wrong with a typed phrase, in words a person can act on — or null when it is usable.
 *
 * `normalizePhrase` throws terse, internal messages; unlocking shows this instead, because "got
 * 12" and "is not a word in the list" tell the reader nothing about what to do next.
 */
export function phraseProblem(input) {
  const words = String(input ?? '')
    .toLowerCase()
    .replace(/[\s\u00a0]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);

  if (words.length !== WORD_COUNT && words.length !== STRONG_WORD_COUNT) {
    const noun = words.length === 1 ? 'word' : 'words';
    return words.length === 0
      ? t("The phrase needs ${STRONG_WORD_COUNT} words.", ['The phrase needs ', ' words.'], [STRONG_WORD_COUNT])
      : t("That is ${words.length} ${noun} — the phrase needs ${WORD_COUNT} or ${STRONG_WORD_COUNT}.", ['That is ', ' ', ' — the phrase needs ', ' or ', '.'], [words.length, noun, WORD_COUNT, STRONG_WORD_COUNT]);
  }

  const unknown = words.find((word) => !WORD_SET.has(word));
  if (unknown) {
    return t("“${unknown}” is not one of the words these phrases use — check the spelling.", ['“', '” is not one of the words these phrases use — check the spelling.'], [unknown]);
  }

  return null;
}

export function normalizePhrase(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new Error('bookmarks: a phrase is required');
  }

  const words = input
    .toLowerCase()
    .replace(/[\s\u00a0]+/g, ' ')
    .trim()
    .split(' ');

  if (words.length !== WORD_COUNT && words.length !== STRONG_WORD_COUNT) {
    throw new Error(`bookmarks: a phrase is ${WORD_COUNT} or ${STRONG_WORD_COUNT} words, got ${words.length}`);
  }
  for (const word of words) {
    if (!WORD_SET.has(word)) {
      throw new Error(`bookmarks: "${word}" is not a word in the list`);
    }
  }
  return words.join(' ');
}

async function accountIdFromNormalized(normalized) {
  const digest = await sha256(`${LABELS.account}${normalized}`);
  return toBase64Url(digest.slice(0, ACCOUNT_ID_BYTES));
}

/**
 * The public account id: 22 base64url characters, derived from the phrase so that no lookup
 * table, handle or email is needed to find the account. It is a fast hash of a 134-bit secret,
 * which is not a guessing target at that size.
 */
export async function accountIdFromPhrase(input) {
  return accountIdFromNormalized(normalizePhrase(input));
}

/**
 * The server's name for an account, derived from the phrase's public proof key.
 *
 * An id that a key hashed to cannot be claimed with another key: the server recomputes this from
 * the `proofKey` a creation presents and refuses a request whose id disagrees. It is 64 lowercase
 * hex characters, one SHA-256 over a constant prefix and the 32 raw key bytes, and it is derived
 * from public material — it names the account and proves nothing on its own.
 *
 * @returns {Promise<string>} 64 lowercase hex characters
 */
export async function accountIdFromProofKey(proofKeyText) {
  const raw = fromBase64Url(proofKeyText, 'the proof key');
  if (raw.length !== 32 && raw.length !== 1312) {
    throw new Error('bookmarks: a proof key is 32 or 1,312 bytes');
  }
  const prefix = encoder.encode(ACCOUNT_ID_V2_PREFIX);
  const bytes = new Uint8Array(prefix.length + raw.length);
  bytes.set(prefix);
  bytes.set(raw, prefix.length);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function deriveMaster(normalized, accountId, iterations, kdf = 'pbkdf2') {
  const salt = await sha256(`${LABELS.key}${accountId}`);
  if (kdf === 'argon2id') {
    return {
      bits: argon2id(encoder.encode(normalized), salt, {
        m: ARGON2_MEMORY_KIB,
        t: ARGON2_TIME,
        p: ARGON2_PARALLELISM,
        dkLen: KEY_BITS / 8
      }),
      salt
    };
  }
  const material = await crypto.subtle.importKey(
    'raw',
    encoder.encode(normalized),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: workFactorOf(iterations), hash: 'SHA-256' },
    material,
    KEY_BITS
  );
  return { bits: new Uint8Array(bits), salt };
}

async function hkdf(master, salt, label) {
  const material = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(label) },
    material,
    KEY_BITS
  );
  return new Uint8Array(bits);
}

/* A 32-byte Ed25519 seed is not a key on its own: PKCS8 wraps it in a constant header that names
   the algorithm and the inner OCTET STRING, and only the seed varies. Writing the header out here
   is what lets a seed derived from the phrase be imported by WebCrypto. */
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20
]);
const PROOF_TEXT_LENGTH = 43;

function ed25519Pkcs8(seed) {
  const bytes = new Uint8Array(ED25519_PKCS8_PREFIX.length + seed.length);
  bytes.set(ED25519_PKCS8_PREFIX);
  bytes.set(seed, ED25519_PKCS8_PREFIX.length);
  return bytes;
}

/**
 * The phrase's signing key, and the public half as text.
 *
 * The seed is one more HKDF output of the same PBKDF2 master, under its own label, so it is as
 * deterministic as the vault key and entirely separate from it. The key that is kept and returned
 * is non-extractable: it signs, and no script can read the seed back. The import is done twice on
 * the same PKCS8 bytes — once extractable, only to read the public `x` out of the JWK, and then
 * again non-extractable for the key that is actually used — so the readable copy has no other
 * purpose and is dropped immediately.
 *
 * `proofKeyText` is 32 bytes, base64url, 43 characters. It is a public key: it can check a proof
 * and can never make one, which is why the server can hold it.
 */
/** The ML-DSA signing key as proveAuth sees it: an algorithm name plus local secret bytes. */
export function mldsaProofKey(secret) {
  return { algorithm: { name: 'ML-DSA-44' }, secret };
}

async function deriveProofKey(master, salt, proofAlg = 'ed25519') {
  if (proofAlg === 'mldsa44') {
    const seed = await hkdf(master, salt, `${LABELS.proof}mldsa44`);
    const keys = ml_dsa44.keygen(seed);
    return {
      proofKey: mldsaProofKey(keys.secretKey),
      proofKeyText: toBase64Url(keys.publicKey),
      proofAlg
    };
  }
  const seed = await hkdf(master, salt, `${LABELS.proof}ed25519`);
  const pkcs8 = ed25519Pkcs8(seed);
  const readable = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, true, [
    'sign'
  ]);
  const { x } = await crypto.subtle.exportKey('jwk', readable);
  if (typeof x !== 'string' || x.length !== PROOF_TEXT_LENGTH) {
    throw new Error('bookmarks: the proof key has no public half');
  }
  const proofKey = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, [
    'sign'
  ]);
  return { proofKey, proofKeyText: x, proofAlg };
}

/**
 * The vault's AES-256-GCM key. Non-extractable: it exists to seal and open, never as bytes.
 */
export async function deriveVaultKey(input) {
  const normalized = normalizePhrase(input);
  const accountId = await accountIdFromNormalized(normalized);
  const { bits, salt } = await deriveMaster(normalized, accountId);
  const keyBits = await hkdf(bits, salt, `${LABELS.key}enc`);
  return crypto.subtle.importKey('raw', keyBits, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/**
 * The secret the server stores to recognise the account. It is a different HKDF output from
 * the key above, so a server that holds it can authenticate a request and can never open a vault.
 */
export async function deriveAuthSecret(input) {
  const normalized = normalizePhrase(input);
  const accountId = await accountIdFromNormalized(normalized);
  const { bits, salt } = await deriveMaster(normalized, accountId);
  return toBase64Url(await hkdf(bits, salt, `${LABELS.auth}secret`));
}

/**
 * Everything one phrase derives, from a single PBKDF2 pass. The app calls this once per unlock
 * instead of deriving each value separately.
 *
 * `vaultKey` and `authKey` are non-extractable CryptoKeys: they can seal, open and sign, and no
 * script can read them back as bytes. They are also the only form the "stay unlocked" record
 * stores, because IndexedDB structured-clones a CryptoKey and keeps it usable while keeping it
 * unexportable.
 *
 * `authSecret` is the base64url plaintext. It exists only because creating an account on the
 * server sends it once; nothing writes it to this device.
 *
 * `rowKey` is the HMAC key behind the v2 row pseudonyms. It is a sibling HKDF output of the same
 * master, non-extractable, and never sent.
 *
 * `proofKey` and `proofKeyText` are the phrase's Ed25519 key pair: a non-extractable signing key
 * and its public half as text. A server that holds the text can check a proof and can never make
 * one, so an account created with it stores no credential worth stealing. They are additive
 * fields — everything above them is exactly what it was.
 *
 * `serverId` is the name the server keeps the account under, 64 lowercase hex derived from
 * `proofKeyText`. It is additive too, and it is deliberately not `accountId`: the account id is
 * the PBKDF2 salt, the vault's associated data and the local store's key, so it has to keep
 * deriving exactly what it always did.
 *
 * @returns {Promise<{accountId: string, vaultKey: CryptoKey, authKey: CryptoKey, rowKey: CryptoKey, authSecret: string, proofKey: CryptoKey, proofKeyText: string, serverId: string}>}
 */
export async function deriveAccount(input, { iterations = PBKDF2_ITERATIONS, kdf = 'pbkdf2', proofAlg } = {}) {
  const normalized = normalizePhrase(input);
  const accountId = await accountIdFromNormalized(normalized);
  const count = kdf === 'argon2id' ? 0 : workFactorOf(iterations);
  const { bits, salt } = await deriveMaster(normalized, accountId, count, kdf);
  const [keyBits, authBits, rowBits] = await Promise.all([
    hkdf(bits, salt, `${LABELS.key}enc`),
    hkdf(bits, salt, `${LABELS.auth}secret`),
    /* The row-key HMAC is a sibling of the vault key, under its own label. The vault key is
       non-extractable, so an HMAC of it is impossible; a second HKDF output gives the same
       property — a key the server never sees. */
    hkdf(bits, salt, `${LABELS.key}row`)
  ]);
  const [vaultKey, authKey, rowKey, proof] = await Promise.all([
    crypto.subtle.importKey('raw', keyBits, 'AES-GCM', false, ['encrypt', 'decrypt']),
    crypto.subtle.importKey('raw', authBits, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    crypto.subtle.importKey('raw', rowBits, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    deriveProofKey(bits, salt, proofAlg ?? (kdf === 'argon2id' ? 'mldsa44' : 'ed25519'))
  ]);
  return {
    accountId,
    /* The count this material was derived at, so a caller can record it beside the box it seals. */
    iterations: count,
    kdf,
    vaultKey,
    authKey,
    /* The HMAC behind every v2 row key; non-extractable, and never sent. */
    rowKey,
    authSecret: toBase64Url(authBits),
    proofKey: proof.proofKey,
    proofKeyText: proof.proofKeyText,
    proofAlg: proof.proofAlg,
    serverId: await accountIdFromProofKey(proof.proofKeyText)
  };
}

/**
 * The login proof: a signature over the account and the server's nonce. The credential itself
 * never crosses the wire, and a proof is useless once the nonce is spent. The account is inside
 * the signed text so a proof cannot be replayed against another account even if a nonce were
 * somehow reused.
 *
 * Two kinds of key sign the same text, so every call site reads the same:
 *
 *   - a base64url auth secret or the non-extractable HMAC key a remembered device holds, which
 *     is the account shape the server stored before phrase-derived keys existed;
 *   - the non-extractable Ed25519 key `deriveAccount` returns, whose public half the server holds
 *     instead of a secret. Its signature is 64 bytes, 86 characters of base64url.
 *
 * @returns {Promise<string>} base64url; 43 characters for HMAC, 86 for Ed25519
 */
export async function proveAuth(authSecret, accountId, nonce) {
  if (typeof nonce !== 'string' || nonce === '') {
    throw new Error('bookmarks: a proof needs a nonce');
  }
  if (authSecret && authSecret.algorithm?.name === 'ML-DSA-44') {
    const message = encoder.encode(`${accountId}\n${nonce}`);
    return toBase64Url(ml_dsa44.sign(message, authSecret.secret));
  }
  const key = isCryptoKey(authSecret)
    ? authSecret
    : await authKeyFromBytes(authSecret);
  const algorithm = key.algorithm?.name;
  if (algorithm !== 'HMAC' && algorithm !== 'Ed25519') {
    throw new Error('bookmarks: a proof is signed with an HMAC or Ed25519 key');
  }
  const signature = await crypto.subtle.sign(
    algorithm,
    key,
    encoder.encode(`${accountId}\n${nonce}`)
  );
  return toBase64Url(new Uint8Array(signature));
}

/**
 * The auth secret as the key that signs proofs, non-extractable and 256 bits. A CryptoKey is
 * returned as it is, so a remembered record can be passed straight through; base64url text is
 * imported, which is what a record written before the record stored keys still carries.
 */
export async function authKeyFromBytes(secret) {
  if (isCryptoKey(secret)) {
    if (secret.algorithm?.name !== 'HMAC') {
      throw new Error('bookmarks: an auth key signs HMAC');
    }
    return secret;
  }
  const raw = fromBase64Url(secret, 'the auth secret');
  if (raw.length * 8 !== KEY_BITS) {
    throw new Error(`bookmarks: an auth secret is ${KEY_BITS} bits`);
  }
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

/**
 * The public half of a proof key, imported as a verifier: 32 base64url bytes, 43 characters. It
 * can check a signature and can never make one, which is exactly the capability a server is
 * given. A caller that holds the text needs no other material to verify a sign-in.
 */
export async function proofKeyFromText(text) {
  const raw = fromBase64Url(text, 'the proof key');
  if (raw.length !== 32) {
    throw new Error('bookmarks: a proof key is 32 bytes');
  }
  return crypto.subtle.importKey('raw', raw, { name: 'Ed25519' }, false, ['verify']);
}

/**
 * The vault key from remembered material: a non-extractable CryptoKey passes through, and
 * base64url bytes are imported into one. The bytes are the shape older records stored; they are
 * used once and never kept, so an upgrade leaves no readable key behind.
 */
export async function keyFromBytes(material) {
  if (isCryptoKey(material)) {
    if (material.algorithm?.name !== 'AES-GCM') {
      throw new Error('bookmarks: a remembered key is an AES-GCM key');
    }
    return material;
  }
  const raw = fromBase64Url(material, 'the remembered key');
  if (raw.length * 8 !== KEY_BITS) {
    throw new Error(`bookmarks: a remembered key is ${KEY_BITS} bits`);
  }
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/**
 * The GCM parameters for one blob. The associated data is authenticated and never encrypted:
 * it names the account the blob belongs to, so a vault lifted into another account fails to
 * open even if that account somehow shares a key.
 */
function gcmParams(iv, associated) {
  const params = { name: 'AES-GCM', iv, tagLength: 128 };
  if (associated === undefined || associated === '') return params;
  if (typeof associated !== 'string') {
    throw new Error('bookmarks: associated data must be a string');
  }
  params.additionalData = encoder.encode(associated);
  return params;
}

/* Filler is base64url of fresh random bytes, cut to length: ASCII, never escaped by JSON, and
   uniform over the alphabet because the encoding does the selecting — no byte is reduced modulo
   anything, so no character is favoured. It sits inside the ciphertext, so its content carries no
   meaning; only its length does, and the bucket decides that. */
function padFiller(length) {
  if (length <= 0) return '';
  const bytes = new Uint8Array(Math.ceil((length * 3) / 4) + 4);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes).slice(0, length);
}

/**
 * The plaintext that actually gets sealed: the document inside a marked envelope, with a pad
 * long enough that the serialised envelope is a whole number of `PAD_BUCKET_BYTES`.
 *
 * The marker is what keeps the format self-describing. A blob sealed before padding exists is
 * a bare document with no marker and no `pad`, so `unwrap` hands it back untouched; a document
 * that happened to own a `doc` or `pad` key cannot be mistaken for an envelope.
 */
function envelopePlaintext(value) {
  const bareBytes = encoder.encode(
    JSON.stringify({ v: PAD_VERSION, doc: value, pad: '' })
  ).length;
  const targetBytes = Math.ceil(bareBytes / PAD_BUCKET_BYTES) * PAD_BUCKET_BYTES;
  const serialised = JSON.stringify({
    v: PAD_VERSION,
    doc: value,
    pad: padFiller(targetBytes - bareBytes)
  });
  /* Length is exact rather than approximate: none of the filler is escaped. */
  return encoder.encode(serialised);
}

/** The document inside a padded envelope, or the value itself when it is not one. */
function unwrap(value) {
  if (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.v === PAD_VERSION &&
    typeof value.pad === 'string' &&
    Object.prototype.hasOwnProperty.call(value, 'doc')
  ) {
    return value.doc;
  }
  return value;
}

/** Seal a JSON value under the vault key, with a fresh 12-byte IV every time. */
export async function seal(key, value, associated) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    gcmParams(iv, associated),
    key,
    envelopePlaintext(value)
  );
  return { iv: toBase64Url(iv), ct: toBase64Url(new Uint8Array(ciphertext)) };
}

/**
 * Open a sealed value, or throw. The GCM tag is what decides: a flipped bit anywhere in the
 * ciphertext, the IV, the tag or the associated data is a refusal, never a partial read.
 */
export async function open(key, sealed, associated) {
  if (!sealed || typeof sealed.iv !== 'string' || typeof sealed.ct !== 'string') {
    throw new Error('bookmarks: a sealed value carries an iv and a ct');
  }

  const iv = fromBase64Url(sealed.iv, 'the iv');
  if (iv.length !== IV_BYTES) {
    throw new Error(`bookmarks: a sealed value carries a ${IV_BYTES}-byte iv`);
  }
  const ciphertext = fromBase64Url(sealed.ct, 'the ciphertext');

  let plaintext;
  try {
    plaintext = await crypto.subtle.decrypt(gcmParams(iv, associated), key, ciphertext);
  } catch {
    throw new Error('bookmarks: this value was not sealed under this key');
  }

  try {
    return unwrap(JSON.parse(decoder.decode(plaintext)));
  } catch {
    throw new Error('bookmarks: a sealed value carries JSON');
  }
}

/**
 * Seal one small value without the 1 KiB envelope the whole document uses.
 *
 * A sync row is a few hundred bytes; padding every count cell to a kilobyte would make the row
 * store larger than the blob it replaces. The caller still binds the row's identity and revision
 * through the associated data, so the ciphertext cannot be moved to another row or another
 * revision without failing to open.
 */
export async function sealUnpadded(key, value, associated) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    gcmParams(iv, associated),
    key,
    encoder.encode(JSON.stringify(value))
  );
  return { iv: toBase64Url(iv), ct: toBase64Url(new Uint8Array(ciphertext)) };
}

/** Open a value sealed by `sealUnpadded`; the GCM tag is the whole check. */
export async function openUnpadded(key, sealed, associated) {
  if (!sealed || typeof sealed.iv !== 'string' || typeof sealed.ct !== 'string') {
    throw new Error('bookmarks: a sealed value carries an iv and a ct');
  }
  const iv = fromBase64Url(sealed.iv, 'the iv');
  if (iv.length !== IV_BYTES) {
    throw new Error(`bookmarks: a sealed value carries a ${IV_BYTES}-byte iv`);
  }
  const ciphertext = fromBase64Url(sealed.ct, 'the ciphertext');

  let plaintext;
  try {
    plaintext = await crypto.subtle.decrypt(gcmParams(iv, associated), key, ciphertext);
  } catch {
    throw new Error('bookmarks: this value was not sealed under this key');
  }

  try {
    return JSON.parse(decoder.decode(plaintext));
  } catch {
    throw new Error('bookmarks: a sealed value carries JSON');
  }
}

/**
 * The associated data of a vault blob: the account it belongs to and the version it was sealed
 * at. The version is what a server cannot change without the blob refusing to open, so an older
 * ciphertext replayed under a newer number is a refusal rather than a resurrected deletion.
 */
export function vaultAssociated(accountId, version) {
  if (typeof accountId !== 'string' || accountId === '') {
    throw new Error('bookmarks: a vault blob names the account it belongs to');
  }
  if (!Number.isInteger(version) || version < 1) {
    throw new Error('bookmarks: a vault version is a positive integer');
  }
  return [VAULT_AD_VERSION, accountId, version].join(VAULT_AD_SEPARATOR);
}

/**
 * Seal a vault document at the version it is about to be stored under. The returned record names
 * that version, so a reader never has to guess what its associated data was.
 */
export async function sealVault(key, value, accountId, version) {
  const sealed = await seal(key, value, vaultAssociated(accountId, version));
  return { ...sealed, at: version };
}

/**
 * Open a vault blob at the version the server (or this device) says it holds.
 *
 * A blob that names the shape it was sealed in must open under exactly that shape — a marked
 * record is never retried with older associated data, so a bound blob cannot be read at another
 * version. Only an unmarked record, sealed before the version was bound, may be opened with the
 * old associated data, and only when the caller allows it: a device that has written in the bound
 * shape refuses the old shape from then on, which is what stops a pre-upgrade ciphertext being
 * served again later.
 */
export async function openVault(key, sealed, accountId, version, { allowLegacy = false } = {}) {
  let bound;
  try {
    return await open(key, sealed, vaultAssociated(accountId, version));
  } catch (error) {
    bound = error;
  }

  if (sealed?.at !== undefined || !allowLegacy) throw bound;

  try {
    return await open(key, sealed, accountId);
  } catch {
    throw bound;
  }
}
