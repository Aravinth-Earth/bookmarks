/**
 * Bookmarks — one Durable Object per account.
 *
 * It is a mailbox for one account: the account record and sessions, the v1 sealed blob while it is
 * still the live copy, and the v2 encrypted rows. It holds the account's auth secret — or, for an
 * account created from a phrase-derived key, only that key's public half — plus the current vault,
 * the last few versions, a single-use nonce, and the session hashes. Either credential authenticates
 * and neither can decrypt. It never sees a bookmark, a name, a URL, an icon or a key.
 *
 * One object per account is what removes the write race: every request for that account is
 * serialized here, so "compare the version, then write" needs no retry loop and no conditional
 * SQL. The client still sends a base version, because that is what tells two devices apart.
 *
 * `now` is injectable so expiry and lockout are testable without waiting.
 */

import { digestHex, logEvent } from './events.js';
import { ml_dsa44 } from '../public/vendor/pq/mldsa.js';
import { hashCode } from './invites.js';
import { DEFAULT_CAP_CHARS, validCap } from './caps.js';
import { MAX_SYNC_ROWS, RowError, RowStore } from './rows.js';

/* One paid unit is about ten bookmarks; 10 units is about a hundred. The cap is bytes because
   the server cannot count entries in a sealed vault. Units stay on the record for the plan and
   the operator page, but they no longer buy a different byte ceiling. */
export const UNIT_CT_CHARS = 14_000;
/* Every account gets the same default hosted copy. The operator may override one account or
   the default for future accounts. */
export const ACCOUNT_MAX_CT_CHARS = DEFAULT_CAP_CHARS;
/* Kept as the name the tests and the older admin read; it is the default cap. */
export const FREE_MAX_CT_CHARS = DEFAULT_CAP_CHARS;
const PAID_RECHECK_MS = 365 * 24 * 60 * 60 * 1000;
/* One copy. The rollback copies live on the device that made them — the local store keeps five — and the server's job is
   the current sealed blob. Keeping three older copies here did two wrong things at once: it counted the same bytes four
   times against the quota (a vault at 30% of its cap was refused), and it held stale ciphertext the operator could not
   be asked about. Existing copies are pruned by the next write. */
const HISTORY_LIMIT = 0;
const NONCE_TTL_MS = 60_000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/* An account that is created and then never signed in to or written is holding a slot it is not
   using. The alarm releases it after this long, so one abandoned creation cannot occupy the cap
   indefinitely. Signing in or writing a vault counts as use and cancels the release; an account
   that is ever used is kept for good. */
/* A session's last-seen stamp is written only when it is this stale, so an ordinary read or
   write does not each cost a storage write. */
const LAST_SEEN_STEP_MS = 60 * 60 * 1000;
/* What a client says it is. Anything else is stored as unknown; no user agent is kept. */
const CLIENT_KINDS = new Set(['mobile', 'desktop']);

/* What a place is, in words a person recognises, taken from the request the sign-in arrived on. It is coarse on
   purpose: an operating system, a browser family and a country. No address is kept, and nothing here is asked of
   the client, because a client can say anything. */
const OS_NAMES = new Set(['Windows', 'Android', 'iOS', 'macOS', 'ChromeOS', 'Linux']);
const BROWSER_NAMES = new Set(['Edge', 'Opera', 'Firefox', 'Chrome', 'Safari']);

function describeAgent(request) {
  const ua = String(request.headers.get('user-agent') ?? '');

  const os = /Windows/i.test(ua)
    ? 'Windows'
    : /Android/i.test(ua)
      ? 'Android'
      : /iPhone|iPad|iPod/i.test(ua)
        ? 'iOS'
        : /Mac OS X|Macintosh/i.test(ua)
          ? 'macOS'
          : /CrOS/i.test(ua)
            ? 'ChromeOS'
            : /Linux/i.test(ua)
              ? 'Linux'
              : 'unknown';

  /* Order matters: every Chromium browser claims Chrome and Safari too. */
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /OPR\//i.test(ua)
      ? 'Opera'
      : /Firefox\//i.test(ua)
        ? 'Firefox'
        : /Chrome\//i.test(ua)
          ? 'Chrome'
          : /Safari\//i.test(ua)
            ? 'Safari'
            : 'unknown';

  const raw = String(request.headers.get('cf-ipcountry') ?? '').toUpperCase();
  const country = /^[A-Z]{2}$/.test(raw) ? raw : '';

  return { os, browser, country };
}
/* One sign-in is one place. The oldest are dropped rather than accumulated forever. */
const MAX_SESSIONS = 20;
/* The change feed's page size. A client that asks for more is answered the ceiling; a client that
   asks for none gets a page small enough to read on a phone. */
export const CHANGE_LIMIT = 200;
export const MAX_CHANGE_LIMIT = 500;

/* A sign-in failure is counted against the source it came from, not the account. Five wrong
   proofs from one place lock that place for fifteen minutes and leave every other place — the
   owner's included — able to sign in. */
export const MAX_FAILURES = 5;
export const LOCKOUT_MS = 15 * 60 * 1000;
/* Failures older than this are forgotten, so a typo last month is not part of today's count.
   It matches the lock, so the entry a lock leaves behind has already aged out when it expires. */
const FAILURE_WINDOW_MS = LOCKOUT_MS;
/* How many sources one account object remembers. A caller that invents sources cannot grow the
   object: the oldest entry is evicted to make room, and losing an entry can only forget
   failures, never extend a lock. */
export const MAX_TRACKED_SOURCES = 64;

/* The whole-account guard against a distributed attempt. It throttles and never locks: the
   count only covers the last minute, the wait doubles from a second and stops at thirty, and
   the moment a wait ends is written at most thirty seconds ahead, so no arrangement of sources
   can keep the owner out for longer than that cap. Twenty failures inside a minute is more than
   four sources can spend, because each of them is locked at five. */
export const ACCOUNT_FREE_FAILURES = 20;
const ACCOUNT_WINDOW_MS = 60_000;
const ACCOUNT_RETRY_FIRST_MS = 1_000;
export const ACCOUNT_RETRY_MAX_MS = 30_000;

const SOURCE_PREFIX = 'source:';
const ATTEMPTS_KEY = 'attempts';
/* What is left after a person deletes their account: a date, and nothing else. It is the only
   key in the object then, and it is what makes deletion stick against a device that is still
   signed in — login answers `account_deleted`, not `no_account`. */
const TOMBSTONE_KEY = 'deleted';
/* An operator's removal wrote nothing, so a removed id and an id that never existed answered the same 404 — and the
   one support question the page could not answer was the one an operator caused. This note is written after the wipe
   and left behind, so /status can say what happened and when. */
const REMOVAL_KEY = 'removed';
/* A slot the Registry granted and this object has not yet been told is back. The marker is
   written before the account it belongs to and cleared only once the slot is in use or given
   back, so an object that dies, throws or loses its account mid-write still carries the record
   of what it owes — and, with the alarm below, the means to settle it. */
const SLOT_PREFIX = 'slot:';
/* How long the retry waits after a release does not land. A Registry that is briefly unavailable
   frees the slot a little later; one that stays down costs one wake-up an hour, not a loop. */
const SLOT_RETRY_MS = 60 * 60 * 1000;
/* The operator's switch. It lives beside the account, not inside the sealed blob: the server
   has to read it before any proof is checked, and it must survive the vault being replaced. */
const ADMIN_DISABLED_KEY = 'admin-disabled';
/* Written when a device turns sync off and keeps the cloud copy. Any later write or sign-in
   clears it, so it names the last action rather than a permanent state. */
const SYNC_PAUSED_KEY = 'sync-paused';
const ADMIN_SECRET_HEADER = 'x-admin-secret';
/* The Worker's digest of the caller's address. A malformed header is not a source. */
const SOURCE_DIGEST = /^[0-9a-f]{64}$/;
/* The one bucket used when the object was reached without a source, as a test or a binding is. */
const UNATTRIBUTED = 'unattributed';

/* The two shapes an account id may have, told apart by length alone: 22 case-sensitive base64url
   characters is the id a phrase hashed to before an account could be created from a key, and 64
   lowercase hex is the id a public key hashes to now. The legacy shape still names records that
   were already written, but no new account may be created under it: the server cannot tie such an
   id to a credential. */
const ACCOUNT_ID = /^(?:[A-Za-z0-9_-]{22}|[0-9a-f]{64})$/;
const COMMITTED_ACCOUNT_ID = /^[0-9a-f]{64}$/;
/* An Ed25519 public key is 32 bytes, base64url: the same 43 characters as a secret and a
   different kind of value — it verifies a proof and cannot make one. */
const PROOF_KEY = /^[A-Za-z0-9_-]{43}$/;
/* A 1,312-byte ML-DSA-44 public key is 1,750 base64url characters. */
const PROOF_KEY_MLDSA = /^[A-Za-z0-9_-]{1750}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const SESSION_HASH = 43;
/* Eight random bytes, base64url: an id a person may read and a route may name, never the token
   and never its digest. */
const SESSION_ID = /^[A-Za-z0-9_-]{11}$/;

const encoder = new TextEncoder();

/* The two caps a body is read against. The Worker checks the declared length against them before
   it forwards, so they are shared rather than restated there. */
export const MAX_SMALL_BODY = 4 * 1024;
/* A creation carries the public key (1,750 characters for ML-DSA-44) and then the proof (about 3,200),
   so the small body limit that fits a login refusal is too tight for the signed second request. */
export const MAX_ACCOUNT_BODY = 8 * 1024;
/* A post-quantum proof is a few kilobytes, and rotation carries both the old proof and the new public key. */
export const MAX_VAULT_BODY = 4 * 1024 * 1024;
/* One sealed visit chunk: at most fifty visits, the address and the moment only. The sealed body is bounded here so
   an oversized chunk is refused before it is stored. */
export const MAX_VISIT_BODY = 128 * 1024;
const VISIT_CHUNK_MAX_CT = 96_000;
const VISIT_FEED_LIMIT = 20;
const VISITS_PREFIX = 'visits:';
const VISITS_HEAD_KEY = 'visits:head';
/* Fixed-width sequence keys keep the object store's lexicographic order equal to numeric order, so the feed can
   start after the caller's cursor instead of listing every chunk ever stored. */
const VISITS_SEQ_WIDTH = 12;
function visitChunkKey(seq) {
  return `${VISITS_PREFIX}${String(seq).padStart(VISITS_SEQ_WIDTH, '0')}`;
}

/**
 * Read a JSON body up to `max` bytes, refusing it before the parser sees it.
 *
 * `content-length` is checked first because a refusal that reads nothing is the cheap one, but
 * it is never trusted: the body is counted as it arrives and reading stops at the cap, so an
 * unbounded body cannot be buffered.
 *
 * @returns {Promise<{value?: object, tooLarge?: true, invalid?: true}>}
 */
async function readJson(request, max) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) return { tooLarge: true };
  if (!request.body) return { value: null };

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;

    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return { tooLarge: true };
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }

  try {
    return { value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { invalid: true };
  }
}

/**
 * A whole number from a query string, or null when it is not one.
 *
 * `fallback` is used when the parameter is absent or empty; a value outside the range is a
 * refusal rather than a silent clamp, so a caller that asks for a page larger than the feed
 * supports is told, not handed a different question.
 */
function readInt(value, fallback, min, max = Number.MAX_SAFE_INTEGER) {
  if (value === null || value === '') return fallback;
  if (!/^\d+$/.test(value)) return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) return null;
  return number;
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers
    }
  });
}

/**
 * The refusal for a verb a route does not answer.
 *
 * `allow` is the part that makes a 405 useful: without it the caller is told it was wrong and
 * nothing about how to be right, and a caller reading only the status retries the same verb.
 */
function methodNotAllowed(methods) {
  return json({ error: 'method' }, 405, { allow: methods.join(', ') });
}

/**
 * Whether the caller says its body is JSON.
 *
 * Parameters after the type are ignored, because `application/json; charset=utf-8` is still
 * JSON. Anything else is refused before it is parsed: a body the parser was never promised is a
 * fault in the request, not in its contents, so answering "invalid JSON" would blame the wrong
 * thing.
 */
function isJson(request) {
  const type = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  return type === 'application/json';
}

/* 415 rather than 405: the verb is allowed on this route, the representation is not. */
function unsupportedMediaType() {
  return json({ error: 'unsupported_media_type' }, 415);
}

/* Ending one place is `/sessions/<id>`, whose tail names an id rather than a route. */
const SESSION_ONE = '/sessions/';

/**
 * What each route answers, and whether it reads a body.
 *
 * Naming the methods here instead of testing for the one a handler wants is what makes a wrong
 * verb a 405 that says which ones work: a route that answers every verb hides the caller's
 * mistake, and a route that answers none of them silently is a 404 that hides the route. `json`
 * marks the routes that parse a body, so the media type is checked in one place rather than at
 * each of the six handlers that read one.
 */
const ROUTES = {
  '/admin-stats': { methods: ['GET'] },
  '/admin-disable': { methods: ['POST'], json: true },
  '/admin-enable': { methods: ['POST'] },
  '/admin-delete': { methods: ['POST'], json: true },
  '/admin-cap': { methods: ['POST'], json: true },
  '/pause': { methods: ['POST'] },
  '/status': { methods: ['GET'] },
  '/account': { methods: ['POST'], json: true },
  '/challenge': { methods: ['POST'] },
  '/login': { methods: ['POST'], json: true },
  '/logout': { methods: ['POST'] },
  '/delete': { methods: ['POST'], json: true },
  '/sessions': { methods: ['GET'] },
  [SESSION_ONE]: { methods: ['DELETE'] },
  '/vault': { methods: ['GET', 'PUT'], json: true },
  '/visits': { methods: ['GET', 'POST'], json: true },
  '/sync': { methods: ['POST'], json: true },
  '/changes': { methods: ['GET'] },
  '/manifest': { methods: ['GET'] },
  '/socket': { methods: ['GET'] }
};

/** The route a path names, or null when nothing answers there. */
function routeOf(path) {
  return ROUTES[path] ?? (path.startsWith(SESSION_ONE) ? ROUTES[SESSION_ONE] : null);
}

/* A shared operator secret is a bearer key: short enough and it can be guessed outright, and every
   operator action then answers to whoever guessed it. Thirty-two bytes is the floor the operator
   view puts on its own session key, so neither half of the pair can be the weak one, measured in
   the bytes the platform carries rather than in characters. */
const ADMIN_SECRET_MIN_BYTES = 32;

/**
 * Compare two secrets in constant time and in constant work.
 *
 * Each value is digested first and the fixed 32-byte digests are compared, so the walk is the same
 * whatever the candidate's length. An early return on a length mismatch would tell a caller how
 * long the configured secret is, and a length is a fingerprint of the deployment even when the
 * value itself never leaves it.
 */
async function sameSecret(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(left)),
    crypto.subtle.digest('SHA-256', encoder.encode(right))
  ]);
  const given = new Uint8Array(a);
  const secret = new Uint8Array(b);
  let difference = 0;
  for (let index = 0; index < given.length; index += 1) difference |= given[index] ^ secret[index];
  return difference === 0;
}

/**
 * The operator routes are reachable only through a Worker binding and with a shared secret long
 * enough to be a key. A missing, short or wrong secret all answer the same refusal, and no branch
 * writes the value or its length anywhere.
 *
 * Callers must await this: a forgotten await would leave a Promise, which is always truthy.
 */
async function adminAllowed(request, env) {
  const secret = typeof env?.ADMIN_SECRET === 'string' ? env.ADMIN_SECRET : '';
  const given = request.headers.get(ADMIN_SECRET_HEADER) ?? '';
  const matches = await sameSecret(given, secret);
  return encoder.encode(secret).length >= ADMIN_SECRET_MIN_BYTES && matches;
}

function toBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text, what) {
  if (typeof text !== 'string' || text === '' || !BASE64URL.test(text)) {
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

/* The name an account created from a public key is kept under. This is the client's construction
   restated: the prefix, the 32 raw key bytes, SHA-256, lowercase hex. It is not the `bmk1:` family,
   which derives the legacy account id and the vault's salt and must keep producing exactly what it
   produced before. */
const ACCOUNT_ID_V2_PREFIX = 'bookmarks-account-v2';

/**
 * The id a public key commits to, or null when the text is not one.
 *
 * A creation that presents a key is accepted only under the id this derives from it, which is what
 * keeps anybody who knows an id from installing their own key against it: they would have to
 * present a key that hashes to the id, and that means the key whose phrase produced it. Malformed
 * text is null rather than a throw, because the caller answers it with the same refusal it answers
 * a well-formed key that disagrees.
 */
async function accountIdFromProofKey(proofKeyText) {
  let raw;
  try {
    raw = fromBase64Url(proofKeyText, 'the proof key');
  } catch {
    return null;
  }
  if (raw.length !== 32 && raw.length !== 1312) return null;
  const prefix = encoder.encode(ACCOUNT_ID_V2_PREFIX);
  const bytes = new Uint8Array(prefix.length + raw.length);
  bytes.set(prefix);
  bytes.set(raw, prefix.length);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sessionHash(token) {
  return toBase64Url(await sha256(token));
}

/**
 * The source a sign-in is counted against, or null when the request did not come through the
 * Worker.
 *
 * The Worker keys the caller's address to the account and forwards only that digest, replacing
 * any value the caller sent, so this reads a digest and never an address. A request that reaches
 * the object without the header — a test, or an operator call through the binding — has nothing
 * to distinguish it from another such request, so they share one bucket.
 */
function sourceOf(request) {
  const header = request.headers.get('x-vault-source') ?? '';
  return SOURCE_DIGEST.test(header) ? header : null;
}

async function verifyProof(authSecret, accountId, nonce, proof) {
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      fromBase64Url(authSecret, 'the auth secret'),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    return await crypto.subtle.verify(
      'HMAC',
      key,
      fromBase64Url(proof, 'the proof'),
      encoder.encode(`${accountId}\n${nonce}`)
    );
  } catch {
    return false;
  }
}

/**
 * Verify a proof against an Ed25519 public key, the same way `verifyProof` checks an HMAC.
 *
 * The key is 32 base64url bytes imported as a verifier: it can check a signature and cannot make
 * one. Anything malformed — the key, the proof, a signature that does not verify — is `false`,
 * so a caller compares it exactly as it compares an HMAC result and no new refusal is needed.
 *
 * For a new account the id is derived from this key, and `createAccount` refuses a creation whose
 * id disagrees, so the key a record holds is provably the one the id was made from. That check is
 * not available for an account created before ids were committed to a key: its id is a truncated
 * hash of the phrase, and no public value can be recomputed from the phrase. What is gained even
 * there is narrower and real — the first claim presents a signature under a key whose private
 * half never leaves the client, so the object stores nothing reusable. A breach of this object
 * yields a public key, not a credential.
 */
async function verifySignature(proofKeyText, accountId, nonce, proof) {
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      fromBase64Url(proofKeyText, 'the proof key'),
      { name: 'Ed25519' },
      false,
      ['verify']
    );
    return await crypto.subtle.verify(
      'Ed25519',
      key,
      fromBase64Url(proof, 'the proof'),
      encoder.encode(`${accountId}\n${nonce}`)
    );
  } catch {
    return false;
  }
}

/**
 * The proof a record accepts, chosen from the record alone.
 *
 * A record that carries `proofKey` is checked as an Ed25519 signature under that public key; any
 * older record is checked as the HMAC it always was. Nothing the request supplies becomes the
 * expected value, so presenting a different secret or a different public key cannot re-claim an
 * account or replace its credential — it is simply a proof the stored record does not accept.
 */
async function verifyRecordProof(account, accountId, nonce, proof) {
  if (account?.proofKey !== undefined) {
    if (account.proofAlg === 'mldsa44') return verifyMldsa(account.proofKey, accountId, nonce, proof);
    return verifySignature(account.proofKey, accountId, nonce, proof);
  }
  return verifyProof(account?.authSecret, accountId, nonce, proof);
}

/** The proof kind a record accepts, from the record alone. */
function proofKindOf(account) {
  if (account?.proofKey === undefined) return 'hmac';
  return account.proofAlg === 'mldsa44' ? 'mldsa44' : 'signature';
}

/** A post-quantum proof under an ML-DSA-44 public key stored on the record. */
async function verifyMldsa(proofKeyText, accountId, nonce, proof) {
  try {
    return ml_dsa44.verify(
      fromBase64Url(proof, 'the proof'),
      encoder.encode(`${accountId}\n${nonce}`),
      fromBase64Url(proofKeyText, 'the proof key')
    );
  } catch {
    return false;
  }
}

/* How many bytes a credential of each kind produces: an ML-DSA-44 signature, an Ed25519 signature, or an HMAC. */
const PROOF_BYTES = Object.freeze({ mldsa44: 2420, signature: 64, hmac: 32 });

/**
 * Whether a proof could be the one this credential would produce.
 *
 * A challenge is spent by the proof that is presented for it, not by any string that arrives while
 * it is live. An Ed25519 signature is 64 bytes and so 86 base64url characters; an HMAC-SHA256 is 32
 * bytes and 43. A one-character string matches the alphabet and nothing else, so it cannot be the
 * proof the nonce was minted for: refusing it must not spend the challenge, mint a replacement or
 * count against the caller's source. The rule is the same on every route that spends a nonce — no
 * unauthenticated request of any shape may delete or rotate a challenge another party is holding.
 *
 * The one thing this does let an observer tell is whether the challenge survived, by trying to use
 * it afterwards. The refusal itself is identical either way, so nothing about the record's
 * credential kind is learned from the answer.
 */
function proofFits(proof, kind) {
  try {
    return fromBase64Url(proof, 'the proof').length === PROOF_BYTES[kind];
  } catch {
    return false;
  }
}

/** The marker that says this object still holds a reserved slot for `accountId`. */
function slotMarker(accountId) {
  return `${SLOT_PREFIX}${accountId}`;
}

export class Vault {
  constructor(ctx, env, options = {}) {
    this.ctx = ctx;
    this.env = env;
    this.storage = ctx.storage;
    this.now = options.now ?? (() => Date.now());
    /* The row table is opened on the first row request, not in the constructor: every existing
       account route keeps working while the v1 blob is still the live copy. */
    this.rows = null;
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;

    const route = routeOf(path);
    if (!route) return json({ error: 'not_found' }, 404);
    if (!route.methods.includes(request.method)) return methodNotAllowed(route.methods);
    /* A body has to say it is JSON before it is read. A request with no body is still answered,
       because `/challenge` and `/logout` take a token and nothing else. */
    if (route.json && request.body && !isJson(request)) return unsupportedMediaType();

    if (path === '/admin-stats') return this.adminStats();
    if (path === '/admin-disable') return this.adminDisable(request);
    if (path === '/admin-enable') return this.adminEnable(request);
    if (path === '/admin-delete') return this.adminDelete(request);
    if (path === '/admin-cap') return this.adminCap(request);
    if (path === '/pause') return this.pauseSync(request);
    if (path === '/status') return this.status();
    if (path === '/account') return this.createAccount(request);
    if (path === '/challenge') return this.challenge(request);
    if (path === '/login') return this.login(request);
    /* Ending a session is the one write a URL alone must not cause: it used to be dispatched on
       the path, so a prefetcher or an image tag could sign a person out with a plain GET. It is
       in the table above as POST for that reason. */
    if (path === '/logout') return this.logout(request);
    if (path === '/delete') return this.deleteAccount(request);
    if (path === '/sessions') return this.listSessions(request);
    if (path.startsWith(SESSION_ONE)) {
      return this.revokeSession(request, path.slice(SESSION_ONE.length));
    }
    if (path === '/sync') return this.sync(request);
    if (path === '/changes') return this.changes(request);
    if (path === '/manifest') return this.manifest(request);
    if (path === '/socket') return this.socket(request);
    /* `/vault` is the one path with two verbs, and the check above has already refused the rest. */
    if (path === '/vault') {
      return request.method === 'PUT' ? this.writeVault(request) : this.readVault(request);
    }
    if (path === '/visits') {
      return request.method === 'POST' ? this.writeVisitChunk(request) : this.readVisitChunks(request);
    }

    return json({ error: 'not_found' }, 404);
  }

  /**
   * The refusal every account route answers while the operator's switch is on.
   *
   * It is checked before a proof or a body is read: a disabled account costs no HMAC, no
   * storage write and no chance to try the phrase. The state carries the timestamp only; the
   * reason is for the operator, not for the caller.
   */
  async refuseDisabled() {
    const state = await this.storage.get(ADMIN_DISABLED_KEY);
    if (!state) return null;
    return json({ error: 'account_disabled', disabledAt: state.at ?? null }, 403);
  }

  /** The date this account was deleted, or null while it exists. */
  async tombstone() {
    const state = await this.storage.get(TOMBSTONE_KEY);
    return state && typeof state.at === 'number' ? state : null;
  }

  /**
   * The refusal a device that still holds a deleted account is owed.
   *
   * It is 410 and `account_deleted`, never 404: `404 no_account` is the answer that tells a
   * client "never created", and the client's next step for that is to create it again. A
   * deletion must not be undone by the next sync on another device.
   */
  deletedRefusal(tombstone) {
    return json({ error: 'account_deleted', deletedAt: tombstone.at }, 410);
  }

  async removal() {
    const note = await this.storage.get(REMOVAL_KEY);
    return note && typeof note.at === 'number' ? note : null;
  }

  /**
   * The answer for an account the operator ended.
   *
   * 410 with its own word, so a client can tell it from a deletion the owner made (which carries a date and the
   * promise that it stays deleted) and from an id that was never created. What it says is only what a support
   * question needs: that it was ended, when, and by whom.
   */
  removalRefusal(note) {
    return json({ error: 'account_removed', removedAt: note.at, removedBy: note.by ?? 'operator' }, 410);
  }

  /**
   * Create the account, gated on a proof of the phrase.
   *
   * A request without `proof` writes nothing. It stores a single-use nonce and answers 428 with
   * `{ error: 'proof_required', nonce, expiresAt }`; the caller signs `${accountId}\n${nonce}`
   * with the phrase's credential and presents that proof with the same body. Only that second
   * request may write the account.
   *
   * Creation takes one credential shape: `proofKey`, the public half of the phrase's Ed25519 key,
   * 43 base64url characters, with a 64-hex id that the key hashes to. The record keeps only the
   * public key, so there is no reusable secret in this object for a breach to yield. An id of the
   * older 22-character shape is refused here: it is a hash of a phrase the server never sees, so
   * a first claim could attach any caller-chosen secret to it and lock out its owner. Records
   * already written under that shape keep signing in and reading their vaults.
   *
   * The id check is what makes a first claim safe to trust. Someone who knows only a public id can
   * derive a phrase of their own and sign a challenge, but they cannot make their key hash to an
   * id that was derived from someone else's key, so the creation is refused before a nonce is
   * minted or spent and before anything is written.
   *
   * An account that already exists is never written again and never overwritten. Its proof is
   * checked against the credential the stored record carries and against nothing the request
   * submits, and a wrong one answers exactly like a failed login, so this route cannot be used to
   * re-claim an id with a different secret or a different public key.
   */
  async createAccount(request) {
    const shut = await this.refuseDisabled();
    if (shut) return shut;

    const body = await readJson(request, MAX_ACCOUNT_BODY);
    if (body.tooLarge) {
      /* The body was refused before it was parsed, so there is no account id to name. */
      await logEvent('create_refused', { route: 'signin', reason: 'too_large' });
      return json({ error: 'too_large' }, 413);
    }

    const accountId = body.value?.accountId;
    const authSecret = body.value?.authSecret;
    /* Optional, and its presence is what selects the record's shape. An explicit `undefined` is
       an absent field; anything else present has to be a public key. */
    const proofKey = body.value?.proofKey;
    const usesProofKey = proofKey !== undefined;
    const proofAlg = body.value?.proofAlg ?? 'ed25519';

    /* A proof key replaces the secret rather than joining it, so a body that presents one need
       not carry a secret at all: the record will not store one. Which of the two a body presents
       also decides which id shape it may name, because the shape is what the server can check. */
    if (!ACCOUNT_ID.test(accountId ?? '')) {
      /* An id of neither shape is not an account id, and is not written down. */
      await logEvent('create_refused', { route: 'signin', reason: 'invalid' });
      return json({ error: 'invalid' }, 400);
    }
    if (usesProofKey) {
      const keyShape = proofAlg === 'mldsa44' ? PROOF_KEY_MLDSA : PROOF_KEY;
      if (proofAlg !== 'ed25519' && proofAlg !== 'mldsa44') {
        await logEvent('create_refused', { route: 'signin', reason: 'invalid' });
        return json({ error: 'invalid' }, 400);
      }
      if (!COMMITTED_ACCOUNT_ID.test(accountId) || !keyShape.test(proofKey)) {
        /* Whatever was presented is not a public key, or the id is not one a key could have
           produced. Neither is written down, and a secret alongside a malformed key is refused
           rather than quietly stored: that would be the credential the caller was replacing. */
        await logEvent('create_refused', { route: 'signin', reason: 'invalid' });
        return json({ error: 'invalid' }, 400);
      }
      /* The id must be the one this key hashes to. Someone who knows only an id cannot present a
         key that does, so this is where a first claim on somebody else's id ends — before a nonce
         is minted or spent, and before anything is stored. */
      const derived = await accountIdFromProofKey(proofKey);
      if (derived !== accountId) {
        await logEvent('create_refused', {
          route: 'signin',
          reason: 'mismatch',
          account: accountId
        });
        /* The refusal does not name the id the key would produce: that value is public, but it is
           not this request's business and saying it would turn a refusal into an oracle. */
        return json({ error: 'account_mismatch' }, 400);
      }
    } else {
      /* A legacy id is a truncated hash of a phrase the server never sees, so nothing in this
         request ties the id to the secret presented with it. A first claim verified against that
         same secret would let anyone who knows the id choose its credential and lock out the
         phrase's owner. Creation is only possible under a committed id a key hashes to; an account
         already written under a legacy id still signs in and reads its vault. */
      await logEvent('create_refused', { route: 'signin', reason: 'invalid' });
      return json({ error: 'invalid' }, 400);
    }
    /* The object's own name is the account id, so a provisioning call cannot write one
       account's secret into another account's object. */
    if (this.ctx.id?.name && this.ctx.id.name !== accountId) {
      await logEvent('create_refused', {
        route: 'signin',
        reason: 'mismatch',
        account: accountId
      });
      return json({ error: 'mismatch' }, 400);
    }

    /* An account that already exists is the only shape of this route that can be a place to
       guess: a first claim is verified against the credential the same request presented, which
       is the caller's own, so there is nothing there to guess. Taking an existing account over
       means producing the proof its record carries, and that is the check `/login` and `/delete`
       make. It is guarded the same way, then, and before a challenge is handed out: a route that
       checked a proof without this would be a second place to spend attempts, with a budget of
       its own, that neither the source's lock nor the account's wait would ever see. */
    const existing = await this.storage.get('account');
    const now = this.now();
    const source = sourceOf(request);
    if (existing) {
      const refused = await this.lockedOut(existing, source, now);
      if (refused) return refused;
    }

    const proof = body.value?.proof;
    if (typeof proof !== 'string' || proof === '') {
      /* Nothing is written yet: the caller has a secret but has not shown it knows the phrase
         that secret belongs to. A deleted id may ask for a challenge: the Registry will still
         require a fresh code before creation, so the challenge alone cannot bring it back. */

      /* One live challenge at a time, exactly as `/challenge` keeps one for the login nonce.
         Asking again while a nonce is still valid answers with that same nonce and writes
         nothing, so a request from anywhere else cannot displace the challenge the person is
         about to sign: minting on every blind request would let anyone who knows the id keep the
         real phrase holder's proof from ever landing. The expiry handed back is the one already
         stored, so asking again does not extend a nonce's life either. */
      const live = await this.storage.get('create-nonce');
      if (live && live.expiresAt > this.now()) {
        return json(
          { error: 'proof_required', nonce: live.value, expiresAt: live.expiresAt },
          428
        );
      }

      const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
      const expiresAt = this.now() + NONCE_TTL_MS;
      await this.storage.put('create-nonce', { value: nonce, expiresAt });
      return json({ error: 'proof_required', nonce, expiresAt }, 428);
    }

    const challenge = await this.storage.get('create-nonce');
    if (!challenge || challenge.expiresAt <= this.now()) {
      /* A spent or stale nonce cannot be retried; offer a fresh one and the caller re-signs. */
      await this.storage.delete('create-nonce');
      const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
      const expiresAt = this.now() + NONCE_TTL_MS;
      await this.storage.put('create-nonce', { value: nonce, expiresAt });
      return json({ error: 'proof_required', nonce, expiresAt }, 428);
    }
    /* Spent by a proof of the shape the body's own credential names, and by nothing else: a key's
       signature is 64 bytes and 86 characters, a secret's HMAC 32 bytes and 43. A string that fits
       neither cannot be the proof this challenge was minted for, so refusing it must not take the
       challenge from the person who is signing — the same rule `/login` and `/delete` apply. A
       plausible proof still spends it whether it verifies or not, which is what keeps the
       challenge single-use. */
    const presented = proofFits(proof, usesProofKey ? (proofAlg === 'mldsa44' ? 'mldsa44' : 'signature') : 'hmac');
    if (presented) await this.storage.delete('create-nonce');

    /* For an existing account the proof is checked against what that record carries — its public
       key, or the secret it was created with — and never against the body, so presenting the same
       id with a different credential can never re-claim it. Only a first claim is checked against
       what the caller presented, and that is the one moment a credential is chosen — and the
       checks above have already tied a presented key to the id it is claiming. */
    const verified = existing
      ? await verifyRecordProof(existing, accountId, challenge.value, proof)
      : usesProofKey
        ? proofAlg === 'mldsa44'
          ? await verifyMldsa(proofKey, accountId, challenge.value, proof)
          : await verifySignature(proofKey, accountId, challenge.value, proof)
        : await verifyProof(authSecret, accountId, challenge.value, proof);
    if (!verified) {
      /* Counted against the source, exactly as a failed sign-in is: this route checks the same
         proof, so it must not be a cheaper place to try one. A first claim is not counted,
         because the credential it is checked against is the caller's own and guessing it is not
         an attempt on anybody's account. */
      if (existing) await this.recordBadProof(accountId, source, now);
      await logEvent('create_refused', {
        route: 'signin',
        reason: 'bad_proof',
        account: accountId
      });
      return json({ error: 'bad_proof' }, 401);
    }

    if (existing) {
      /* The right proof clears this source and the account's wait, as a sign-in does. */
      await this.storage.delete(await this.failureKey(accountId, source));
      await this.storage.delete(ATTEMPTS_KEY);
      return json({ ok: true, created: false, plan: existing.plan ?? 'free' }, 200);
    }

    /* The cap lives in the Registry, so a deployment that binds no Registry cannot cap at all.
       Creating there would hand out free storage with nothing counting it, which is why creation
       is refused rather than left uncapped. An account that already exists was answered above,
       and a challenge stores nothing, so only this branch is refused. */
    if (!this.env?.REGISTRY) {
      await logEvent('create_refused', {
        route: 'signin',
        reason: 'registry_unavailable',
        account: accountId
      });
      return json({ error: 'registry_unavailable' }, 503);
    }

    /* A deleted id may come back only through the Registry's admission check below, which
       requires a fresh code. The tombstone is cleared after the account is written. */

    /* The cap lives in one object, so creation is serialised against it. An existing account
       never reaches this point, so a full registry cannot lock out the person who already has
       one, and a retried first sync cannot consume a second slot. */
    const registry = this.env?.REGISTRY;
    /* How the slot was granted. The Registry admits an account only by a code today, and the
       answer is kept so the operator view can say how it arrived. */
    let via = 'invite';
    let accountCap = DEFAULT_CAP_CHARS;
    if (registry) {
      const stub = registry.get(registry.idFromName('registry'));
      /* The code is turned into a digest here, so the registry never holds a code that could be used. An absent
         code is an empty digest, which matches nothing. */
      const inviteHash =
        typeof body.value?.invite === 'string' && body.value.invite !== ''
          ? await hashCode(body.value.invite)
          : '';

      /* The Worker marks a request that reached it on loopback from a server started with
         LOCAL=true. Both are checked here as well: a missing env cannot be talked into
         admitting an account by a header alone. */
      const local =
        request.headers.get('x-local-admission') === '1' &&
        (this.env?.LOCAL === 'true' || this.env?.LOCAL === true);

      const reserved = await stub.fetch(
        new Request('https://registry/reserve', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ accountId, inviteHash, local })
        })
      );
      if (reserved.ok) {
        try {
          const answer = await reserved.clone().json();
          via = typeof answer.via === 'string' ? answer.via : via;
          if (validCap(answer.capChars)) accountCap = answer.capChars;
        } catch {
          /* An answer without a reason still reserves the slot; the reason stays unknown. */
        }
      }

      if (!reserved.ok) {
        /* The Registry's answer is the reason this creation wrote nothing: a full server, a missing code, a spent
           one or an expired one. They are told apart because each asks the person for something different. */
        const answer = await reserved.json().catch(() => ({}));
        const refusal =
          answer.error === 'invite_required'
            ? [403, 'invite_required', 'invite_required']
            : answer.error === 'invite_used'
              ? [422, 'invite_used', 'invite_used']
              : answer.error === 'invite_expired'
                ? [410, 'invite_expired', 'invite_expired']
                /* The server does not know how many accounts it may hold, so nothing was reserved. That is a
                   broken configuration, not a full server, and the person is told which. */
                : answer.error === 'cap_unreadable'
                  ? [500, 'cap_unreadable', 'cap_unreadable']
                  : [429, 'cap_full', 'full'];

        await logEvent('create_refused', {
          route: 'signin',
          reason: refusal[1],
          account: accountId
        });
        return json({ error: refusal[2] }, refusal[0]);
      }
    }

    /* Creation is past the Registry's admission check: a code was spent. Nothing here asks a
       second permission question. `now` is the moment this request began, so the record's dates
       name that same moment rather than the later one spent in the Registry. */

    /* Every account starts on the free plan. Plan is billing metadata; it is not another
       admission path. */
    const plan = 'free';
    const units = 0;

    /* The slot is owed from the moment the Registry granted it. The marker and the wake-up are
       written together, before the account exists: if the write below throws, or the object is
       evicted in between, the alarm is the only thing left that can give the slot back. The
       deadline is the unused one, because that is when a reservation nobody claimed frees itself.
       Without a Registry no slot was taken, so nothing here is worth recording. */
    if (registry) {
      await this.storage.put(slotMarker(accountId), { at: now });
      /* The marker is a debt: a wake-up must exist to give the slot back if the write below throws or the object is
         evicted before the account exists. It is cleared with the marker once the account is written. */
      if (typeof this.storage.setAlarm === 'function') await this.storage.setAlarm(now + SLOT_RETRY_MS);
    }

    /* A new account under this id is the later word on the id's history, so the removal note goes with it. */
    if (await this.storage.get(REMOVAL_KEY)) await this.storage.delete(REMOVAL_KEY);

    await this.storage.put('account', {
      accountId,
      /* Creation is reachable only with a proof key now, so a new record keeps the public key and
         nothing that could sign in. Records written before that change still carry their secret. */
      proofKey,
      ...(proofAlg === 'mldsa44' ? { proofAlg } : {}),
      plan,
      units,
      via,
      capChars: accountCap,
      createdAt: now,
      lastSeenAt: now,
      paidUntil: null
    });
    /* A code passed the Registry, which is the explicit way back. The tombstone goes with the
       creation it no longer describes. */
    await this.storage.delete(TOMBSTONE_KEY);

    /* The account exists, so the slot is in use and owes nothing: the marker and the wake-up that existed for it
       both go. From here the only deadline an account carries is a session's expiry. */
    if (registry) {
      await this.storage.delete(slotMarker(accountId));
      if (typeof this.storage.deleteAlarm === 'function') await this.storage.deleteAlarm();
    }

    return json({ ok: true, created: true, plan }, 201);
  }

  /**
   * One live nonce at a time.
   *
   * Asking again while a nonce is still valid answers with that same nonce and writes nothing,
   * so a request from anywhere else cannot invalidate a sign-in that is already in progress.
   * The nonce is spent by the first login that presents it and expires 60 seconds after it was
   * minted; the next request after either mints a new one.
   */
  async challenge(request) {
    const shut = await this.refuseDisabled();
    if (shut) return shut;

    const account = await this.storage.get('account');
    if (!account) {
      /* A deleted account is not a missing one: the caller must not be told to register. */
      const tombstone = await this.tombstone();
      if (tombstone) return this.deletedRefusal(tombstone);
      return json({ error: 'no_account' }, 404);
    }

    const live = await this.storage.get('nonce');
    if (live && live.expiresAt > this.now()) return json({ nonce: live.value });

    const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    await this.storage.put('nonce', { value: nonce, expiresAt: this.now() + NONCE_TTL_MS });
    return json({ nonce });
  }

  async login(request) {
    const shut = await this.refuseDisabled();
    if (shut) return shut;

    let account = await this.storage.get('account');
    if (!account) {
      /* No account answers to this id, so there is no account reference to write either. A
         tombstone is still an answer, and it is not the one that leads to a registration. */
      const tombstone = await this.tombstone();
      if (tombstone) return this.deletedRefusal(tombstone);
      await logEvent('signin_failed', { route: 'signin', reason: 'no_account' });
      return json({ error: 'no_account' }, 404);
    }

    const now = this.now();
    const source = sourceOf(request);
    const refused = await this.lockedOut(account, source, now);
    if (refused) return refused;

    const nonce = await this.storage.get('nonce');
    if (!nonce || nonce.expiresAt <= now) {
      await this.storage.delete('nonce');
      await logEvent('signin_failed', {
        route: 'signin',
        reason: 'challenge_expired',
        account: account.accountId
      });
      return json({ error: 'challenge_expired' }, 401);
    }

    /* The body is read before the challenge is spent. Spending it first is what let one
       unauthenticated request end a sign-in that was in progress: `/challenge` hands the live
       nonce to anyone, so a caller who only had to post an empty body could spend it and leave
       the person's signed proof answering `challenge_expired` forever. A request that presents no
       proof is therefore not an attempt at this nonce, while a request that does present one
       still spends it before it is compared — single use, spent whether the proof is right or
       wrong, so a captured proof cannot be replayed and a guess cannot be retried. */
    const body = await readJson(request, MAX_SMALL_BODY);
    if (body.tooLarge) {
      await logEvent('signin_failed', {
        route: 'signin',
        reason: 'too_large',
        account: account.accountId
      });
      return json({ error: 'too_large' }, 413);
    }

    const proof = body.value?.proof;
    /* Spent by a proof that could be this record's, and by nothing else. The record's own
       credential decides which shape that is, so a caller cannot spend an account's challenge with
       a string the account could never have signed. */
    const presented = proofFits(proof, proofKindOf(account));
    if (presented) await this.storage.delete('nonce');

    const client = CLIENT_KINDS.has(body.value?.client) ? body.value.client : 'unknown';
    const ok = presented
      ? await verifyRecordProof(account, account.accountId, nonce.value, proof)
      : false;

    if (!ok) {
      await logEvent('signin_failed', {
        route: 'signin',
        reason: 'bad_proof',
        account: account.accountId,
        source
      });

      /* Five from one source is that source's lock; a correct proof is what clears it, and the
         count also ages out on its own. A string that never could have been the proof is not an
         attempt at this nonce, so it is not counted — otherwise the count itself would be a way
         to lock a person out without ever guessing. */
      if (presented) await this.recordBadProof(account.accountId, source, now);
      return json({ error: 'bad_proof' }, 401);
    }

    /* A correct proof clears this source immediately, and the account's throttle with it. */
    await this.storage.delete(await this.failureKey(account.accountId, source));
    await this.storage.delete(ATTEMPTS_KEY);

    /* A sign-in is sync activity, so a pause recorded by any device is over. */
    await this.storage.delete(SYNC_PAUSED_KEY);
    /* Kept in this local too, so the answer below reads the moment that was just stored rather
       than the one it replaced. */
    account = { ...account, lastSeenAt: now };
    await this.storage.put('account', account);
    await this.pruneSessions();

    const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    /* The public name of this sign-in: eight random bytes, never the token and never its hash.
       It is what the place list shows and what "sign out this place" names. */
    const id = toBase64Url(crypto.getRandomValues(new Uint8Array(8)));
    const expiresAt = now + SESSION_TTL_MS;
    const agent = describeAgent(request);
    await this.storage.put(`session:${await sessionHash(token)}`, {
      id,
      expiresAt,
      createdAt: now,
      lastSeenAt: now,
      client,
      os: agent.os,
      browser: agent.browser,
      ...(agent.country === '' ? {} : { country: agent.country })
    });

    /* So the app can say "3 places" the moment it signs in, without a second request. */
    const places = await this.trimSessions();

    /* The new record carries its own deadline, so the alarm is armed for the earliest of them
       rather than left at the unused-release moment it may have been holding. */
    await this.armDeadline(account, now);

    return json({
      token,
      expiresAt,
      plan: account.plan ?? 'free',
      via: account.via ?? 'direct',
      units: account.units ?? 0,
      /* The cap this account's copy is measured against, so the app can say how much room is left without asking the
         operator page for it. */
      capChars: this.capChars(account),
      paidUntil: account.paidUntil ?? null,
      /* The account's own dates, in milliseconds. They are only ever sent in this answer, which
         needs a proof of the phrase, so the owner can read when the vault was created and when
         it last moved without a second request — and nobody without the phrase is told either. */
      createdAt: account.createdAt ?? null,
      lastSeenAt: account.lastSeenAt ?? null,
      places
    });
  }

  /** The storage key a source's failures are counted under: two digests, never an address. */
  async failureKey(accountId, source) {
    const account = await digestHex(accountId);
    return `${SOURCE_PREFIX}${await digestHex(`${account}\n${source ?? UNATTRIBUTED}`)}`;
  }

  /**
   * What one source carries: its failures, and the end of a lock when it has earned one.
   *
   * A count older than the window is gone. The lock lasts exactly the window, so an entry that
   * has come back here has also aged out and starts again at nothing.
   */
  sourceFailures(entry, now) {
    if (!entry || now - (entry.lastAt ?? 0) >= FAILURE_WINDOW_MS) {
      return { failures: 0, lastAt: now, until: 0 };
    }
    return { failures: entry.failures ?? 0, lastAt: entry.lastAt ?? now, until: entry.until ?? 0 };
  }

  /**
   * Store one source's state, keeping the table bounded.
   *
   * A new key is admitted only after an entry has gone, so a caller who invents sources cannot
   * grow the object. Only an entry that holds no live lock may go: a lock lives inside its entry
   * and nowhere else, so evicting one hands that source a fresh budget, and enough paced failures
   * from invented sources would undo a lock earned minutes earlier. When every entry is a live
   * lock the table is full and the new source is not admitted — it loses its own count, which is
   * the same thing an entry that aged out costs.
   */
  async recordSource(key, state, isNew) {
    if (isNew) {
      const now = this.now();
      const entries = [...(await this.storage.list({ prefix: SOURCE_PREFIX }))].sort(
        (left, right) => (left[1].lastAt ?? 0) - (right[1].lastAt ?? 0)
      );
      const room = Math.max(0, entries.length - MAX_TRACKED_SOURCES + 1);
      const evictable = entries.filter(([, entry]) => (entry.until ?? 0) <= now);
      if (evictable.length < room) return;
      for (const [oldest] of evictable.slice(0, room)) {
        await this.storage.delete(oldest);
      }
    }
    await this.storage.put(key, state);
  }

  /**
   * The wait the whole account has earned, in seconds, or zero.
   *
   * Only a wait that is still running counts, and the wait is stored as a moment, not a lock:
   * the longest one written is the cap below, so an answer of thirty seconds is the worst any
   * arrangement of sources can produce and the next attempt comes after it.
   */
  throttleOf(entry, now) {
    if (!entry || (entry.until ?? 0) <= now) return 0;
    return Math.ceil((entry.until - now) / 1000);
  }

  /**
   * One more failure in the account's minute, or a fresh minute.
   *
   * The first twenty failures inside the window cost nothing, because a per-source lock already
   * stops five. Past that each failure buys a wait that doubles from a second and stops at the
   * cap, so a distributed attempt loses its guessing rate without ever being locked out.
   */
  nextAttempts(entry, now) {
    const fresh = !entry || now - (entry.firstAt ?? 0) >= ACCOUNT_WINDOW_MS;
    const failures = fresh ? 1 : (entry.failures ?? 0) + 1;
    const firstAt = fresh ? now : entry.firstAt;

    if (failures <= ACCOUNT_FREE_FAILURES) return { failures, firstAt, until: 0 };

    const ms = Math.min(
      ACCOUNT_RETRY_FIRST_MS * 2 ** (failures - ACCOUNT_FREE_FAILURES - 1),
      ACCOUNT_RETRY_MAX_MS
    );
    return { failures, firstAt, until: now + ms };
  }

  /**
   * The refusal a locked source or a throttled account owes, or null.
   *
   * Signing in and deleting are both proofs of the phrase, so they share this guard: a route
   * that checked a proof without it would be a second, unthrottled place to guess. It writes the
   * same line the sign-in path writes, because it is the same event.
   */
  async lockedOut(account, source, now) {
    /* Counted per source: the key is a digest of the account and the source, so a caller who
       invents sources writes nothing that names one, and no source can spend another's budget. */
    const failureKey = await this.failureKey(account.accountId, source);
    const stored = await this.storage.get(failureKey);
    const failures = this.sourceFailures(stored, now);
    if (failures.until > now) {
      const retryAfter = Math.ceil((failures.until - now) / 1000);
      await logEvent('signin_locked', {
        route: 'signin',
        reason: 'locked',
        account: account.accountId,
        source,
        retry_after: retryAfter
      });
      this.countTraffic('throttles');
      return json({ error: 'locked', retryAfter }, 429);
    }

    /* The account-level guard, which answers a wait and never a lock. A distributed attempt can
       delay the owner by at most the cap; it cannot keep him out. */
    const attempts = await this.storage.get(ATTEMPTS_KEY);
    const retryAfter = this.throttleOf(attempts, now);
    if (retryAfter > 0) {
      await logEvent('signin_locked', {
        route: 'signin',
        reason: 'throttled',
        account: account.accountId,
        retry_after: retryAfter
      });
      this.countTraffic('throttles');
      return json({ error: 'throttled', retryAfter }, 429);
    }

    return null;
  }

  /**
   * One more wrong proof from a source: five is that source's lock, and every failure after the
   * account's twentieth inside a minute is a growing wait. The same arithmetic signs in and
   * deletes, so a wrong phrase never has a cheaper route than the one it was tried on.
   */
  async recordBadProof(accountId, source, now) {
    const failureKey = await this.failureKey(accountId, source);
    const stored = await this.storage.get(failureKey);
    const failures = this.sourceFailures(stored, now);
    const count = failures.failures + 1;
    const locking = count >= MAX_FAILURES;

    await this.recordSource(
      failureKey,
      {
        failures: locking ? 0 : count,
        lastAt: now,
        until: locking ? now + LOCKOUT_MS : 0
      },
      stored === undefined
    );

    const attempts = await this.storage.get(ATTEMPTS_KEY);
    await this.storage.put(ATTEMPTS_KEY, this.nextAttempts(attempts, now));
  }

  async logout(request) {
    const shut = await this.refuseDisabled();
    if (shut) return shut;

    const auth = await this.authorize(request);
    if (!auth) return json({ error: 'unauthorized' }, 401);

    await this.storage.delete(`session:${auth}`);
    return json({ ok: true });
  }

  /**
   * The places this account is signed in on.
   *
   * Only a session may ask, and only counts and timestamps leave: a session hash never does, so
   * knowing how many places exist cannot be turned into opening one of them. Nothing about a
   * bookmark, a name or a key is involved — this is account metadata, not vault content.
   */
  async listSessions(request) {
    const shut = await this.refuseDisabled();
    if (shut) return shut;

    const auth = await this.authorize(request);
    if (!auth) return json({ error: 'unauthorized' }, 401);

    await this.pruneSessions();

    const sessions = [...(await this.storage.list({ prefix: 'session:' }))]
      .map(([key, session]) => ({
        /* The public name of the sign-in. A session written before this id existed has none, and
           the page offers no action for one: there is nothing to name it by. */
        id: SESSION_ID.test(session.id ?? '') ? session.id : null,
        client: CLIENT_KINDS.has(session.client) ? session.client : 'unknown',
        /* A place written before the description existed has none of these, and the row simply says less. */
        os: OS_NAMES.has(session.os) ? session.os : '',
        browser: BROWSER_NAMES.has(session.browser) ? session.browser : '',
        country: /^[A-Z]{2}$/.test(String(session.country ?? '')) ? session.country : '',
        /* A place created before this build has no protocol; a place that has used v2 says so.
           It is metadata, and it is what tells the owner which place still needs the upgrade. */
        protocol: session.protocol === 'v2' ? 'v2' : 'v1',
        createdAt: session.createdAt ?? 0,
        lastSeenAt: session.lastSeenAt ?? session.createdAt ?? 0,
        expiresAt: session.expiresAt ?? 0,
        current: key === `session:${auth}`
      }))
      .sort((left, right) => right.lastSeenAt - left.lastSeenAt);

    return json({ count: sessions.length, sessions });
  }

  /**
   * End one place.
   *
   * The caller authorizes with its own live token; the place is named by its public id, which
   * the list handed out and which is not the token or its hash. The account, the sealed vault
   * and every other place are untouched. The last place may be ended, including this one: a
   * person who has lost a device should be able to cut it off even when it is the only one.
   */
  async revokeSession(request, id) {
    const shut = await this.refuseDisabled();
    if (shut) return shut;

    const auth = await this.authorize(request);
    if (!auth) return json({ error: 'unauthorized' }, 401);

    if (!SESSION_ID.test(id)) return json({ error: 'not_found' }, 404);

    const sessions = await this.storage.list({ prefix: 'session:' });
    for (const [key, session] of sessions) {
      if (session.id !== id) continue;
      await this.storage.delete(key);
      const count = [...(await this.storage.list({ prefix: 'session:' }))].length;
      return json({ ok: true, current: key === `session:${auth}`, count });
    }

    return json({ error: 'not_found' }, 404);
  }

  /** The lazy row table. A v1-only account never opens it. */
  rowStore() {
    if (!this.rows) this.rows = new RowStore(this.storage.sql);
    return this.rows;
  }

  /** One request for the operator's daily counter; a missing SQL store just skips it. */
  countTraffic(kind) {
    try {
      if (!this.storage.sql) return;
      this.rowStore().countTraffic(kind, new Date(this.now()).toISOString().slice(0, 10));
    } catch {
      /* The operator page losing a count must never change the answer to a vault request. */
    }
  }

  /** Delete every row with the account. The v1 key list does not reach SQL tables. */
  clearRows() {
    if (!this.storage.sql) return;
    (this.rows ??= new RowStore(this.storage.sql)).clear();
  }

  /**
   * Tell every connected place that the sequence moved.
   *
   * The message carries only the new head; the client fetches what changed since its own
   * sequence. Sending the rows themselves would put the change feed's page size into the
   * socket, and a closed socket is not a failed write.
   */
  notify(seq) {
    if (typeof this.ctx.getWebSockets !== 'function') return;
    const message = JSON.stringify({ type: 'change', seq });
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(message);
      } catch {
        /* The runtime will close it; the row is already stored. */
      }
    }
  }

  /**
   * Push pending rows and pull what changed since the caller's sequence in one round trip.
   *
   * The push is conflict-free: a key keeps the higher revision and every accepted row gets the
   * next sequence. A stale row is answered with the server's current row, so a client can adopt
   * the winner without a second request.
   */
  async sync(request) {
    const shut = await this.refuseDisabled();
    if (shut) return shut;

    const auth = await this.authorize(request);
    if (!auth) return json({ error: 'unauthorized' }, 401);

    const account = await this.storage.get('account');
    if (!account) {
      const gone = await this.tombstone();
      if (gone) return this.deletedRefusal(gone);
      return json({ error: 'no_account' }, 404);
    }
    await this.markV2(auth);

    const body = await readJson(request, MAX_VAULT_BODY);
    if (body.tooLarge) return json({ error: 'too_large' }, 413);
    if (!body.value || typeof body.value !== 'object') return json({ error: 'invalid' }, 400);

    const since = body.value.since ?? 0;
    if (!Number.isInteger(since) || since < 0) return json({ error: 'bad_since' }, 400);
    const incoming = body.value.rows ?? [];
    if (!Array.isArray(incoming)) return json({ error: 'invalid' }, 400);
    if (incoming.length > MAX_SYNC_ROWS) return json({ error: 'too_many_rows' }, 413);
    this.countTraffic(incoming.length > 0 ? 'writes' : 'reads');

    const store = this.rowStore();
    let result;
    try {
      result = store.apply(incoming, { maxBytes: this.capChars(account) });
    } catch (error) {
      if (error instanceof RowError) return json({ error: error.code }, error.status);
      throw error;
    }
    if (result.quota) return json({ error: 'quota', ...result.quota }, 413);

    const page = store.changesSince(since, CHANGE_LIMIT);
    /* A stale push carries the server's winner, which may be older than `since` and therefore
       absent from the feed page. Merge both by key so a client always sees what beat it. */
    const rows = new Map();
    for (const row of [...page.rows, ...result.conflicts]) rows.set(row.key, row);
    const ordered = [...rows.values()].sort((left, right) => left.seq - right.seq);

    if (result.applied.length > 0) this.notify(result.head);

    /* This session speaks v2. The report retires the v1 blob only when every live place does. */
    await this.markV2(auth);

    return json({
      seq: result.head,
      rows: ordered,
      applied: result.applied.length,
      next: page.next,
      protocol: 'v2',
      ...(since > result.head ? { reset: true } : {})
    });
  }

  /** The rows whose last change is after `since`, one page at a time. */
  async changes(request) {
    const shut = await this.refuseDisabled();
    if (shut) return shut;

    const auth = await this.authorize(request);
    if (!auth) return json({ error: 'unauthorized' }, 401);

    const account = await this.storage.get('account');
    if (!account) {
      const gone = await this.tombstone();
      if (gone) return this.deletedRefusal(gone);
      return json({ error: 'no_account' }, 404);
    }
    await this.markV2(auth);

    const url = new URL(request.url);
    const since = readInt(url.searchParams.get('since'), 0, 0);
    if (since === null) return json({ error: 'bad_since' }, 400);
    const limit = readInt(url.searchParams.get('limit'), CHANGE_LIMIT, 1, MAX_CHANGE_LIMIT);
    if (limit === null) return json({ error: 'bad_limit' }, 400);
    this.countTraffic('reads');

    const store = this.rowStore();
    const head = store.head();
    if (since > head) return json({ seq: head, rows: [], next: null, reset: true, protocol: 'v2' });

    const page = store.changesSince(since, limit);
    return json({ seq: head, rows: page.rows, next: page.next, protocol: 'v2' });
  }

  /** Every current row in key order, for a place that has nothing local to catch up from. */
  async manifest(request) {
    const shut = await this.refuseDisabled();
    if (shut) return shut;

    const auth = await this.authorize(request);
    if (!auth) return json({ error: 'unauthorized' }, 401);

    const account = await this.storage.get('account');
    if (!account) {
      const gone = await this.tombstone();
      if (gone) return this.deletedRefusal(gone);
      return json({ error: 'no_account' }, 404);
    }
    await this.markV2(auth);

    const url = new URL(request.url);
    const cursor = url.searchParams.get('cursor') ?? '';
    if (cursor !== '' && !/^[A-Za-z0-9_-]{43}$/.test(cursor)) {
      return json({ error: 'bad_cursor' }, 400);
    }
    const limit = readInt(url.searchParams.get('limit'), CHANGE_LIMIT, 1, MAX_CHANGE_LIMIT);
    if (limit === null) return json({ error: 'bad_limit' }, 400);
    this.countTraffic('reads');

    const store = this.rowStore();
    const page = store.manifest(limit, cursor);
    return json({ seq: store.head(), rows: page.rows, next: page.next, protocol: 'v2' });
  }

  /**
   * The socket handshake.
   *
   * The browser cannot set an Authorization header on a WebSocket, so the session token travels
   * in the offered subprotocol instead: `bookmarks.v2, bearer.<token>`. It is still a header, not
   * a URL a proxy logs. The accepted socket is hibernatable; its only job is to say that the
   * sequence moved.
   */
  async socket(request) {
    const upgraded = await this.upgradeSocket(request);
    if (upgraded instanceof Response) return upgraded;
    return new Response(null, {
      status: 101,
      webSocket: upgraded.pair[0],
      headers: { 'sec-websocket-protocol': upgraded.protocol }
    });
  }

  async upgradeSocket(request) {
    const shut = await this.refuseDisabled();
    if (shut) return shut;

    const auth = await this.authorizeSocket(request);
    if (!auth) return json({ error: 'unauthorized' }, 401);

    const account = await this.storage.get('account');
    if (!account) {
      const gone = await this.tombstone();
      if (gone) return this.deletedRefusal(gone);
      return json({ error: 'no_account' }, 404);
    }

    if (typeof WebSocketPair !== 'function' || typeof this.ctx.acceptWebSocket !== 'function') {
      return json({ error: 'unsupported' }, 501);
    }

    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].send(JSON.stringify({ type: 'hello', seq: this.rowStore().head() }));
    return { pair, protocol: 'bookmarks.v2' };
  }

  async authorizeSocket(request) {
    const offered = (request.headers.get('sec-websocket-protocol') ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    const bearer = offered.find((value) => value.startsWith('bearer.'));
    if (!bearer) return null;
    const token = bearer.slice('bearer.'.length);
    if (!/^[A-Za-z0-9_-]{20,}$/.test(token)) return null;
    return this.authorizeToken(token);
  }

  /** A ping from the page is answered with the current head; nothing else is accepted. */
  async webSocketMessage(socket, message) {
    try {
      const value = JSON.parse(message);
      if (value?.type === 'ping') {
        socket.send(JSON.stringify({ type: 'pong', seq: this.rowStore().head() }));
      }
    } catch {
      /* A malformed message is the page's mistake, not a failed object. */
    }
  }

  async webSocketClose() {}
  async webSocketError() {}

  async readVault(request) {
    const shut = await this.refuseDisabled();
    if (shut) return shut;

    const auth = await this.authorize(request);
    if (!auth) return json({ error: 'unauthorized' }, 401);
    this.countTraffic('reads');

    const vault = await this.storage.get('vault');
    if (!vault) return json({ error: 'no_vault' }, 404);

    /* A read is the one moment this object is certainly in use, and a build that kept older copies left them behind.
       Clearing them here means an existing account sheds that storage the first time any of its devices syncs, without
       waiting for its next write. A vault with none costs one list. */
    await this.pruneHistory();

    return json(vault);
  }

  /**
   * Append one sealed visit chunk.
   *
   * A chunk is an immutable row: this route only adds the next one, and there is no route that
   * edits or deletes one. The server sees an opaque ciphertext and its arrival time, never an
   * address or a visit.
   */
  async writeVisitChunk(request) {
    const shut = await this.refuseDisabled();
    if (shut) return shut;

    const auth = await this.authorize(request);
    if (!auth) return json({ error: 'unauthorized' }, 401);

    const account = await this.storage.get('account');
    if (!account) return json({ error: 'no_account' }, 404);

    const body = await readJson(request, MAX_VISIT_BODY);
    if (body.tooLarge) return json({ error: 'too_large' }, 413);
    if (!body.value || typeof body.value !== 'object') return json({ error: 'invalid' }, 400);

    const { iv, ct } = body.value;
    if (typeof iv !== 'string' || iv.length !== 16 || !BASE64URL.test(iv)) {
      return json({ error: 'bad_iv' }, 400);
    }
    if (typeof ct !== 'string' || ct.length === 0 || ct.length > VISIT_CHUNK_MAX_CT || !BASE64URL.test(ct)) {
      return json({ error: 'bad_ct' }, 400);
    }

    const live = await this.storage.get('account');
    if (!live) return json({ error: 'no_account' }, 404);

    const stored = await this.storage.get(VISITS_HEAD_KEY);
    const head = Number.isInteger(stored?.seq) && stored.seq >= 0 ? stored.seq : 0;
    const seq = head + 1;
    const at = this.now();

    await this.storage.put(visitChunkKey(seq), { seq, iv, ct, at });
    await this.storage.put(VISITS_HEAD_KEY, { seq, at });
    return json({ seq, at }, 201);
  }

  /**
   * The sealed visit chunks after a cursor, oldest first, bounded per call. A device keeps the
   * highest sequence it has folded in and asks from there.
   */
  async readVisitChunks(request) {
    const shut = await this.refuseDisabled();
    if (shut) return shut;

    const auth = await this.authorize(request);
    if (!auth) return json({ error: 'unauthorized' }, 401);

    const account = await this.storage.get('account');
    if (!account) return json({ error: 'no_account' }, 404);

    const asked = Number.parseInt(new URL(request.url).searchParams.get('after') ?? '0', 10);
    const floor = Number.isInteger(asked) && asked > 0 ? asked : 0;

    const stored = await this.storage.get(VISITS_HEAD_KEY);
    const head = Number.isInteger(stored?.seq) && stored.seq >= 0 ? stored.seq : 0;

    const chunks = [];
    for (const [key, value] of await this.storage.list({
      prefix: VISITS_PREFIX,
      start: visitChunkKey(floor + 1),
      limit: VISIT_FEED_LIMIT
    })) {
      if (key === VISITS_HEAD_KEY) continue;
      if (value && Number.isInteger(value.seq) && value.seq > floor && typeof value.iv === 'string' && typeof value.ct === 'string') {
        chunks.push({ seq: value.seq, iv: value.iv, ct: value.ct, at: value.at });
      }
    }
    chunks.sort((left, right) => left.seq - right.seq);

    return json({ head, chunks: chunks.slice(0, VISIT_FEED_LIMIT) });
  }

  async writeVault(request) {
    const shut = await this.refuseDisabled();
    if (shut) return shut;

    const auth = await this.authorize(request);
    if (!auth) return json({ error: 'unauthorized' }, 401);

    const account = await this.storage.get('account');
    if (!account) return json({ error: 'no_account' }, 404);

    const body = await readJson(request, MAX_VAULT_BODY);
    if (body.tooLarge) return json({ error: 'too_large' }, 413);
    if (!body.value || typeof body.value !== 'object') return json({ error: 'invalid' }, 400);

    const { baseVersion, iv, ct, iterations } = body.value;
    if (!Number.isInteger(baseVersion) || baseVersion < 0) {
      return json({ error: 'bad_version' }, 400);
    }
    /* The PBKDF2 count is part of the record now: a device that fetches this blob must derive at the same number, and
       the number cannot be inferred from the ciphertext. Optional, because blobs written before it existed carry none. */
    let count = null;
    /* A PBKDF2 vault carries its work count. An argon2id vault has none: a client that fills the field with 0
       means "no PBKDF2 count" and stores nothing, while a count that is present must be one this server will accept. */
    if (iterations !== undefined && iterations !== 0) {
      if (!Number.isInteger(iterations) || iterations < 210_000 || iterations > 5_000_000) {
        return json({ error: 'bad_iterations' }, 400);
      }
      count = iterations;
    }
    if (typeof iv !== 'string' || iv.length !== 16 || !BASE64URL.test(iv)) {
      return json({ error: 'bad_iv' }, 400);
    }
    if (typeof ct !== 'string' || ct.length === 0 || !BASE64URL.test(ct)) {
      return json({ error: 'bad_ct' }, 400);
    }

    /* The record read above is a gate, not the record this write is built from: the object may
       serve a sign-in, a grant or a deletion while the body was still arriving. Read the account
       again now that the body is in hand, and let every check below see that copy. A record that
       is gone stays gone — a save is not a way to bring an ended account back. */
    const live = await this.storage.get('account');
    if (!live) {
      const gone = await this.tombstone();
      if (gone) return this.deletedRefusal(gone);
      return json({ error: 'no_account' }, 404);
    }

    const current = (await this.storage.get('vault')) ?? { version: 0 };
    if (baseVersion !== current.version) {
      /* The current blob comes back so the caller can merge and retry in one round trip. */
      this.countTraffic('conflicts');
      return json(
        {
          error: 'conflict',
          currentVersion: current.version,
          current: current.version === 0 ? null : current
        },
        409
      );
    }

    const version = current.version + 1;
    const updatedAt = this.now();

    /* The cap covers what the object will hold once this write lands, not the incoming blob
       alone: the blob it replaces moves into history, and the older versions pruning keeps stay
       beside it. The history set is read here — after the version check, before anything is
       written — so the figure is the one this write would actually produce. */
    const limit = this.capChars(live);
    if ((await this.storedCharsAfter(current, ct)) > limit) {
      /* The refused numbers travel with the refusal: the page can say which limit was hit and how much is held, instead
         of the one sentence it had for every 413. */
      return json({ error: 'quota', limit, used: ct.length }, 413);
    }

    /* Nothing is displaced any more: the write replaces the one blob. A vault written by an older build may still hold
       history entries, and this is where they go. */
    await this.pruneHistory();

    const vault = { version, iv, ct, updatedAt, ...(count === null ? {} : { iterations: count }) };
    await this.storage.put('vault', vault);
    this.countTraffic('writes');
    /* A write is sync activity, so a pause is over. */
    await this.storage.delete(SYNC_PAUSED_KEY);

    /* Every await above can be a seam for another request: a claim, a grant or an operator's
       deletion that lands after the read at the top of this method is not in `live`. So the
       account is read once more, as the last read of this request, and the write below applies
       one field to that copy. Nothing is awaited between the read and the put, so the runtime's
       input gate covers the pair. */
    const final = await this.storage.get('account');
    if (!final) {
      /* The account ended while this save was in flight. The envelope and the history entry
         written above belong to a record that no longer exists, so they go with it: a save is not
         a way to bring an ended account back. */
      await this.storage.delete('vault');
      if (current.version > 0) await this.storage.delete(`history:${current.version}`);
      const gone = await this.tombstone();
      if (gone) return this.deletedRefusal(gone);
      return json({ error: 'no_account' }, 404);
    }

    /* Only the field this route owns is applied, to the record as it stands at that moment. */
    await this.storage.put('account', { ...final, lastSeenAt: updatedAt });

    return json(vault);
  }

  /**
   * Delete what the server holds, behind a session and a fresh proof of the phrase.
   *
   * A session alone is not enough for a destructive act, and a proof alone is not enough to
   * show the caller is signed in. Both are required: the bearer token names the account's
   * session, and a proof over the last unspent nonce proves the caller holds the phrase — an
   * HMAC under the stored secret for an older record, a signature under the stored public key
   * for one created from a phrase-derived key. A wrong proof is counted exactly as a failed
   * sign-in is, so this route is not a cheaper way to guess.
   *
   * What remains is one key: the date. A device still holding the phrase is answered 410
   * `account_deleted`, never 404 — `404` is the answer that makes a client create the account
   * again. The Registry's slot goes back, and nothing else about the person stays here.
   */
  async deleteAccount(request) {
    const account = await this.storage.get('account');
    if (!account) {
      /* A second submit, or a device that was told "deleted" and asked again: the tombstone is
         the no-op answer, and it needs no session to give it. */
      const gone = await this.tombstone();
      if (gone) return this.deletedRefusal(gone);
      return json({ error: 'unauthorized' }, 401);
    }

    const shut = await this.refuseDisabled();
    if (shut) return shut;

    const auth = await this.authorize(request);
    if (!auth) return json({ error: 'unauthorized' }, 401);

    const now = this.now();
    const source = sourceOf(request);
    const refused = await this.lockedOut(account, source, now);
    if (refused) return refused;

    const nonce = await this.storage.get('nonce');
    if (!nonce || nonce.expiresAt <= now) {
      await this.storage.delete('nonce');
      await logEvent('signin_failed', {
        route: 'signin',
        reason: 'challenge_expired',
        account: account.accountId
      });
      return json({ error: 'challenge_expired' }, 401);
    }
    /* Spent before it is compared, like every other proof: one nonce, one attempt. The body is
       read first, though, for the reason `/login` gives: a request that carries no proof is not an
       attempt, and spending the challenge for it would let an empty post cancel a deletion that
       was about to be proven. */
    const body = await readJson(request, MAX_SMALL_BODY);
    if (body.tooLarge) return json({ error: 'too_large' }, 413);

    const proof = body.value?.proof;
    /* The same rule `/login` applies: only a proof the record's own credential could have produced
       may spend the challenge, so a string of any other shape cannot cancel a deletion that was
       about to be proven. */
    const presented = proofFits(proof, proofKindOf(account));
    if (presented) await this.storage.delete('nonce');

    const ok = presented
      ? await verifyRecordProof(account, account.accountId, nonce.value, proof)
      : false;

    if (!ok) {
      await logEvent('signin_failed', {
        route: 'signin',
        reason: 'bad_proof',
        account: account.accountId,
        source
      });
      if (presented) await this.recordBadProof(account.accountId, source, now);
      return json({ error: 'bad_proof' }, 401);
    }

    const accountId = account.accountId;
    const deletedAt = now;

    /* Every key this object owns: the account, the vault, its history, every session, the live
       nonces, the attempts and the per-source failures. The list is read once, before any of it
       is deleted, because deleting while listing would skip entries. */
    const keys = [...(await this.storage.list())].map(([key]) => key);
    for (const key of keys) await this.storage.delete(key);
    this.clearRows();

    /* The slot is owed until the Registry confirms it is back, and once the account key is gone
       this marker is the only thing that can wake the object to ask again. Both are written
       before the release is asked for, so a throw there leaves the debt readable rather than
       lost. The alarm is replaced rather than dropped: a wake-up with nothing to read would be
       as final as no wake-up at all. */
    await this.storage.put(slotMarker(accountId), { at: deletedAt });
    if (typeof this.storage.setAlarm === 'function') {
      await this.storage.setAlarm(deletedAt + SLOT_RETRY_MS);
    }

    await this.storage.put(TOMBSTONE_KEY, { at: deletedAt });

    /* A deletion answers ok whether or not the cap was freed; it only decides whether this
       object still carries the debt. */
    if (await this.releaseSlot(accountId)) {
      await this.storage.delete(slotMarker(accountId));
      if (typeof this.storage.deleteAlarm === 'function') await this.storage.deleteAlarm();
    }

    /* The one served request in this file that writes a line: a deletion is not a refusal, but
       it is the event an operator most needs to be able to count. */
    await logEvent('account_deleted', { route: 'vault', account: accountId });

    return json({ ok: true, deletedAt });
  }

  /**
   * Dates, sizes and counts for an operator view: how much space an account holds against its
   * cap, and when it was last seen.
   *
   * The phrase, the auth secret, the session records and the sealed blob are not in the answer.
   */
  /**
   * The one question a locked device may ask without a proof: does this account exist, and is
   * the operator's switch on? It answers no vault content and no account metadata; the id is
   * already a hash of the phrase. The app asks it only when sync is on.
   */
  async status() {
    const account = await this.storage.get('account');
    if (!account) {
      /* Deleted is an answer, and a different one from never-created. A removal by the operator is a third answer:
         the account is gone because someone ended it, and the date is what a support question needs. */
      const tombstone = await this.tombstone();
      if (tombstone) return this.deletedRefusal(tombstone);
      const removal = await this.removal();
      if (removal) return this.removalRefusal(removal);
      return json({ exists: false, disabled: false }, 404);
    }
    const disabled = await this.storage.get(ADMIN_DISABLED_KEY);
    const vault = await this.storage.get('vault');
    return json({
      exists: true,
      disabled: Boolean(disabled),
      disabledAt: disabled?.at ?? null,
      /* Metadata only: which sync protocol the account uses, and whether a v1 blob is still
         readable. Neither names a bookmark. */
      protocol: account.protocol === 'v2' ? 'v2' : 'v1',
      blob: Boolean(vault),
      blobRetiredAt: account.blobRetiredAt ?? null
    });
  }

  /**
   * Record that this session speaks v2, and retire the v1 blob once no live place needs it.
   *
   * The account protocol is metadata; the blob is the rollback copy. It is deleted only after
   * every live session has reported v2 and the row table is not empty, so a v1 place that is
   * still signed in keeps the copy it knows how to read.
   */
  async markV2(auth) {
    const key = `session:${auth}`;
    const session = await this.storage.get(key);
    if (session && session.protocol !== 'v2') {
      await this.storage.put(key, { ...session, protocol: 'v2' });
    }
    const account = await this.storage.get('account');
    if (account && account.protocol !== 'v2') {
      await this.storage.put('account', { ...account, protocol: 'v2' });
    }
    await this.retireBlobIfReady();
  }

  async retireBlobIfReady() {
    const account = await this.storage.get('account');
    if (!account) return;
    if (!(await this.storage.get('vault'))) return;

    let rowCount = 0;
    try {
      rowCount = Number(
        this.storage.sql.exec('SELECT COUNT(*) AS total FROM rows').toArray()[0]?.total ?? 0
      );
    } catch {
      return;
    }
    if (rowCount === 0) return;

    const now = this.now();
    const live = [...(await this.storage.list({ prefix: 'session:' }))].filter(
      ([, session]) => (session.expiresAt ?? 0) > now
    );
    if (live.length === 0) return;
    if (!live.every(([, session]) => session.protocol === 'v2')) return;

    await this.storage.delete('vault');
    for (const [key] of await this.storage.list({ prefix: 'history:' })) {
      await this.storage.delete(key);
    }
    await this.storage.put('account', { ...account, protocol: 'v2', blobRetiredAt: now });
  }

  /**
   * Turn the operator's switch on or off. Both routes are binding-only and secret-guarded.
   *
   * Disabling never touches the vault, the account or a session: it is a refusal checked ahead
   * of every account route. Re-enabling is the same write in reverse, so a mistake is not
   * permanent and does not cost the slot.
   */
  async adminDisable(request) {
    if (!(await adminAllowed(request, this.env))) return json({ error: 'unauthorized' }, 401);
    const body = await readJson(request, 4096);
    if (body.tooLarge) return json({ error: 'too_large' }, 413);

    const account = await this.storage.get('account');
    if (!account) return json({ error: 'no_account' }, 404);

    const reason = typeof body.value?.reason === 'string' ? body.value.reason.trim().slice(0, 200) : '';
    const by = typeof body.value?.by === 'string' ? body.value.by.trim().slice(0, 100) : '';
    const disabled = { at: this.now(), reason, by };
    await this.storage.put(ADMIN_DISABLED_KEY, disabled);
    return json({ ok: true, disabled });
  }

  async adminEnable(request) {
    if (!(await adminAllowed(request, this.env))) return json({ error: 'unauthorized' }, 401);
    await this.storage.delete(ADMIN_DISABLED_KEY);
    return json({ ok: true });
  }

  /**
   * End an account from the operator side: no phrase is available and none is needed.
   *
   * The same key list as the user-facing deletion, then the Registry release. No tombstone:
   * this is a removal, not a ban — the operator can disable instead when the phrase must not
   * come back. A second call is a no-op, so a double submit cannot fail halfway.
   */
  async adminDelete(request) {
    if (!(await adminAllowed(request, this.env))) return json({ error: 'unauthorized' }, 401);
    const body = await readJson(request, 4096);
    if (body.tooLarge) return json({ error: 'too_large' }, 413);

    const account = await this.storage.get('account');
    const accountId = account?.accountId ?? this.ctx?.id?.name ?? '';

    /* Every slot this object owes, named by its marker rather than by a record the wipe is about
       to take away: a reservation an earlier creation or deletion left here is still this
       object's to give back, and forgetting it would leave the place nobody can use that the
       marker exists to prevent. The account's own id is added because it is the slot this
       removal is ending. A marker without an id to name it is dropped with the rest of the keys,
       since no request could ask for it back. */
    const owed = new Set(
      [...(await this.storage.list({ prefix: SLOT_PREFIX }))]
        .map(([key]) => key.slice(SLOT_PREFIX.length))
        .filter((id) => id !== '')
    );
    if (accountId) owed.add(accountId);

    /* The note an earlier removal left is not "an account that was here": a second call on an already-removed id is
       the no-op the first call's answer promised. */
    const keys = [...(await this.storage.list())]
      .map(([key]) => key)
      .filter((key) => key !== REMOVAL_KEY);
    for (const key of keys) await this.storage.delete(key);
    this.clearRows();

    /* The note is written after the wipe and is the one key that survives it: an operator's removal used to answer
       exactly like an id that never existed, which is the one support question the page could not answer. */
    await this.storage.put(REMOVAL_KEY, { at: this.now(), by: 'operator' });

    /* With no id and nothing recorded there is no slot to give back, and no marker to write one
       from. The alarm goes anyway: it belongs to a deadline this removal has just ended, and a
       wake-up now would find an empty object with nothing to settle. */
    if (owed.size === 0) {
      if (typeof this.storage.deleteAlarm === 'function') await this.storage.deleteAlarm();
      return json({ ok: true, deleted: keys.length > 0 });
    }

    /* The same debt, recorded the same way: a marker and a wake-up before the release is asked
       for, cleared only once the Registry confirms the slot is back. An operator's removal has no
       tombstone, so the marker is the only thing that would survive to retry from. */
    const at = this.now();
    for (const id of owed) await this.storage.put(slotMarker(id), { at });
    if (typeof this.storage.setAlarm === 'function') {
      await this.storage.setAlarm(at + SLOT_RETRY_MS);
    }

    /* The alarm is dropped only when every marker was settled: one that stayed behind is a debt
       still owed, and it is what the next wake-up reads. */
    let settled = true;
    for (const id of owed) {
      if (await this.releaseSlot(id)) await this.storage.delete(slotMarker(id));
      else settled = false;
    }
    if (settled && typeof this.storage.deleteAlarm === 'function') await this.storage.deleteAlarm();

    return json({ ok: true, deleted: keys.length > 0 });
  }

  /** Mark the cloud copy paused, without deleting it. Requires a live session. */
  async pauseSync(request) {
    const shut = await this.refuseDisabled();
    if (shut) return shut;

    const auth = await this.authorize(request);
    if (!auth) return json({ error: 'unauthorized' }, 401);

    const account = await this.storage.get('account');
    if (!account) {
      const tombstone = await this.tombstone();
      if (tombstone) return this.deletedRefusal(tombstone);
      return json({ error: 'no_account' }, 404);
    }

    const at = this.now();
    await this.storage.put(SYNC_PAUSED_KEY, { at });
    return json({ ok: true, pausedAt: at });
  }

  async adminCap(request) {
    if (!(await adminAllowed(request, this.env))) return json({ error: 'unauthorized' }, 401);
    const body = await readJson(request, 4096);
    if (body.tooLarge) return json({ error: 'too_large' }, 413);

    const capChars = Number(body.value?.capChars);
    if (!validCap(capChars)) return json({ error: 'invalid' }, 400);

    const account = await this.storage.get('account');
    if (!account) return json({ error: 'no_account' }, 404);

    await this.storage.put('account', { ...account, capChars });
    return json({ ok: true, capChars });
  }

  async adminStats() {
    const account = await this.storage.get('account');
    if (!account) return json({ error: 'no_account' }, 404);

    /* Opening the operator page is the one moment every account is looked at. Clearing the copies an older build kept
       here means the storage an existing vault still holds goes on the first visit, not on a sync that may never come. */
    await this.pruneHistory();

    const vault = (await this.storage.get('vault')) ?? { version: 0 };
    const ctChars = typeof vault.ct === 'string' ? vault.ct.length : 0;
    /* The current blob is only one of the copies this object holds; the history beside it is
       stored for the same account and counts against the same cap. */
    const historyChars = [...(await this.storage.list({ prefix: 'history:' }))].reduce(
      (total, [, entry]) => total + (typeof entry?.ct === 'string' ? entry.ct.length : 0),
      0
    );
    const now = this.now();
    /* Only live places are counted, so an expired session that has not been pruned yet does
       not inflate the number an operator reads. */
    const live = [...(await this.storage.list({ prefix: 'session:' }))].filter(
      ([, session]) => (session.expiresAt ?? 0) > now
    );
    const sessions = live.length;
    const activePlaces = live.filter(
      ([, session]) => now - (session.lastSeenAt ?? 0) <= 2 * 60 * 1000
    ).length;
    const v2Places = live.filter(([, session]) => session.protocol === 'v2').length;
    const rowStats = this.storage.sql
      ? this.rowStore().stats()
      : { rows: 0, bytes: 0, head: 0 };
    const day = new Date(now).toISOString().slice(0, 10);
    const traffic = this.storage.sql
      ? this.rowStore().traffic(day)
      : { day, reads: 0, writes: 0, conflicts: 0, throttles: 0 };

    return json({
      plan: account.plan ?? 'free',
      via: account.via ?? 'direct',
      units: account.units ?? 0,
      createdAt: account.createdAt ?? null,
      lastSeenAt: account.lastSeenAt ?? null,
      paidUntil: account.paidUntil ?? null,
      vaultVersion: vault.version ?? 0,
      ctChars,
      storedChars: ctChars + historyChars,
      historyChars,
      updatedAt: vault.updatedAt ?? null,
      capChars: this.capChars(account),
      sessions,
      places: {
        total: sessions,
        active: activePlaces,
        signedIn: sessions - activePlaces,
        v1: sessions - v2Places,
        v2: v2Places
      },
      rows: rowStats,
      traffic,
      protocol: account.protocol === 'v2' ? 'v2' : 'v1',
      blob: (vault.version ?? 0) > 0,
      blobRetiredAt: account.blobRetiredAt ?? null,
      disabled: (await this.storage.get(ADMIN_DISABLED_KEY)) ?? null,
      pausedAt: (await this.storage.get(SYNC_PAUSED_KEY))?.at ?? null
    });
  }

  /**
   * One hosted copy size for every account. Entitlement and plan still live elsewhere; this is
   * only the byte ceiling, and it is a size, never a deadline.
   */
  capChars(account) {
    return validCap(account?.capChars) ? account.capChars : DEFAULT_CAP_CHARS;
  }

  /**
   * The characters the object holds once a write of `ct` over `current` lands: the incoming
   * ciphertext, the blob it replaces — which becomes the newest history entry — and the older
   * versions `pruneHistory` keeps beside them. The cap is a size, so it has to cover all of
   * them; counting only the incoming blob would let one account hold several times its share.
   */
  async storedCharsAfter(current, ct) {
    const entries = [...(await this.storage.list({ prefix: 'history:' }))]
      .map(([key, entry]) => ({ version: Number(key.slice('history:'.length)), ct: entry?.ct }))
      .filter((entry) => typeof entry.ct === 'string');

    /* The version check has already matched the stored blob, so the entry it becomes is newer
       than every version in history and sorts first. */
    if (current.version > 0 && typeof current.ct === 'string') {
      entries.push({ version: current.version, ct: current.ct });
    }
    entries.sort((left, right) => right.version - left.version);

    /* The same set the write leaves behind: the newest HISTORY_LIMIT entries survive pruning. */
    return (
      ct.length +
      entries.slice(0, HISTORY_LIMIT).reduce((total, entry) => total + entry.ct.length, 0)
    );
  }

  /**
   * The earliest moment this object has a reason to be woken for, or null when it has none.
   *
   * The object holds exactly one alarm, so every path that arms one has to agree on the same
   * moment: a later deadline written over an earlier one would postpone the earlier one forever,
   * and the record it belonged to would outlive the reason it was kept. The candidates are the
   * account's own — a paying account is rechecked a year out, an unused one released after its
   * idle window — and the expiry of every live session, which is a deadline for that record and
   * not for the account.
   *
   * Only a session that has not expired is a candidate: a moment already past is not a deadline,
   * it is a record the next `pruneSessions()` removes.
   */
  async earliestDeadline(account, now) {
    let earliest = null;
    const take = (at) => {
      if (typeof at !== 'number' || !Number.isFinite(at)) return;
      if (earliest === null || at < earliest) earliest = at;
    };

    if (account.plan === 'paid' || (account.paidUntil ?? 0) > now) {
      take(now + PAID_RECHECK_MS);
    }

    for (const [, session] of await this.storage.list({ prefix: 'session:' })) {
      const expiresAt = session.expiresAt;
      if (typeof expiresAt === 'number' && expiresAt > now) take(expiresAt);
    }

    return earliest;
  }

  /**
   * Arm the one alarm to the earliest deadline left, or drop it when there is none.
   *
   * This is the only place the kept-account paths arm a wake-up, so a sign-in, a recheck and a
   * session's expiry cannot each write their own later moment over the others.
   */
  async armDeadline(account, now) {
    const at = await this.earliestDeadline(account, now);
    if (at === null) {
      if (typeof this.storage.deleteAlarm === 'function') await this.storage.deleteAlarm();
      return;
    }
    if (typeof this.storage.setAlarm === 'function') await this.storage.setAlarm(at);
  }

  /**
   * The deadline the runtime wakes this object for.
   *
   * Creation arms one alarm, for the release of an account that was never used. An account that
   * has been signed in to or written is never deleted; a paying account is only rechecked a year
   * out, and that check never deletes it either. What a kept account does have
   * is the expiry of the sessions recorded on it, which is the only wake-up that ever deletes an
   * expired record: a device that never comes back leaves nothing else to prune it.
   *
   * With no account left, the wake-up belongs to a slot that was reserved and not yet given
   * back: the marker the deletion or the creation wrote is the only thing still here to read.
   */
  async alarm() {
    const account = await this.storage.get('account');
    if (!account) {
      await this.retrySlots();
      return;
    }

    const now = this.now();
    /* Before any decision below, because every one of them and the deadline they leave behind
       should read the records that are actually still live. An expired session is nobody's
       request to answer, so this wake-up is the only place it is ever deleted. */
    await this.pruneSessions();

    const paying = account.paidUntil && account.paidUntil > now;

    if (paying) {
      await this.armDeadline(account, now);
      return;
    }

    /* Nothing deletes an account on a timer. The local vault is free forever, and the hosted copy of an account is
       only ever ended by the person or by the operator. The alarm is left with the sessions that expire, which is
       the only deadline this object carries. */
    await this.armDeadline(account, now);
  }

  /**
   * Give the account's slot back, so the cap frees itself as unused accounts are released.
   *
   * Answers whether the Registry took it back. A failure is reported rather than thrown, because
   * no answer to a person may depend on the cap — but the caller still has to know, since an
   * unconfirmed release is a debt that a marker and an alarm have to carry.
   */
  async releaseSlot(accountId) {
    const registry = this.env?.REGISTRY;
    /* No Registry means no slot was ever taken, so there is nothing owed and nothing to retry. */
    if (!registry) return true;

    try {
      const answer = await registry.get(registry.idFromName('registry')).fetch(
        new Request('https://registry/release', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ accountId })
        })
      );
      return answer.ok;
    } catch {
      /* The cap is a convenience; a failed release must not stop the deletion. */
      return false;
    }
  }

  /**
   * Retry the slots this object reserved and was never told are back.
   *
   * A marker is written before the account it belongs to and cleared only once the release is
   * confirmed, which makes it the one thing that can still be read after the account is gone.
   * The release is asked for only while no account is here: a claim for the same id that landed
   * in the meantime owns that slot, and taking it back would give away a place that is in use.
   * The alarm is kept while anything is still owed, and dropped once nothing is — this is the
   * only wake-up an object without an account ever gets.
   */
  async retrySlots() {
    const markers = [...(await this.storage.list({ prefix: SLOT_PREFIX }))].map(([key]) => key);

    /* Nothing is owed here, so no deadline is either: the alarm that woke this object would only
       find the same empty answer at its next call. */
    if (markers.length === 0) {
      if (typeof this.storage.deleteAlarm === 'function') await this.storage.deleteAlarm();
      return;
    }

    let owed = false;
    for (const key of markers) {
      /* Read again for every marker, because each release is an await and a claim only has to
         land across one of them to own the slot. While an account is here nothing is released:
         it holds the slot the marker names, and the creation that wrote it armed the deadline
         this wake-up now carries, so that alarm is the account's and is left where it is. */
      if (await this.storage.get('account')) return;
      if (await this.releaseSlot(key.slice(SLOT_PREFIX.length))) await this.storage.delete(key);
      else owed = true;
    }

    if (owed) {
      if (typeof this.storage.setAlarm === 'function') {
        await this.storage.setAlarm(this.now() + SLOT_RETRY_MS);
      }
    } else if (typeof this.storage.deleteAlarm === 'function') {
      await this.storage.deleteAlarm();
    }
  }

  async authorize(request) {
    const header = request.headers.get('authorization') ?? '';
    const match = header.match(/^Bearer\s+([A-Za-z0-9_-]{20,})$/i);
    if (!match) return null;
    return this.authorizeToken(match[1]);
  }

  /**
   * The session behind one token, whether it arrived in an Authorization header or in the
   * subprotocol a browser can offer on a WebSocket.
   */
  async authorizeToken(token) {
    const hash = await sessionHash(token);
    if (hash.length !== SESSION_HASH) return null;

    const session = await this.storage.get(`session:${hash}`);
    if (!session) return null;

    if (session.expiresAt <= this.now()) {
      await this.storage.delete(`session:${hash}`);
      return null;
    }

    /* "Connected places" is only useful if the list shows real activity, but a write per
       request would be wasteful — an hour of drift is enough to answer it. */
    const stamp = this.now();
    if (!session.lastSeenAt || stamp - session.lastSeenAt >= LAST_SEEN_STEP_MS) {
      await this.storage.put(`session:${hash}`, { ...session, lastSeenAt: stamp });
    }
    return hash;
  }

  async pruneSessions() {
    const now = this.now();
    const sessions = await this.storage.list({ prefix: 'session:' });
    for (const [key, session] of sessions) {
      if (session.expiresAt <= now) await this.storage.delete(key);
    }
  }

  /** Drop all but the newest sessions, and report how many places are left. */
  async trimSessions(keep = MAX_SESSIONS) {
    await this.pruneSessions();
    const entries = [...(await this.storage.list({ prefix: 'session:' }))].sort(
      (left, right) => (right[1].lastSeenAt ?? 0) - (left[1].lastSeenAt ?? 0)
    );
    for (const [key] of entries.slice(keep)) await this.storage.delete(key);
    return Math.min(entries.length, keep);
  }

  async pruneHistory() {
    const entries = await this.storage.list({ prefix: 'history:' });
    const versions = [...entries.keys()]
      .map((key) => Number(key.slice('history:'.length)))
      .sort((left, right) => right - left);

    for (const version of versions.slice(HISTORY_LIMIT)) {
      await this.storage.delete(`history:${version}`);
    }
  }
}
