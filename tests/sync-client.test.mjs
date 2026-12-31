/**
 * The client half of sync, against a stub server.
 *
 * These tests exist because the browser client and the Durable Object must agree on two shapes
 * that node's own tests cannot see: the `places` count in a login answer, and the place list
 * behind `/sessions`. A stub that answers by URL keeps that agreement checkable without a
 * Worker, a network or a browser.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { describeSyncFailure, SyncClient, SyncError, clientKind } from '../public/sync.js';
import { deriveAccount, proveAuth } from '../public/crypto.js';
import { WORDLIST } from '../public/wordlist.js';

const ACCOUNT = await deriveAccount(WORDLIST.slice(0, 13).join(' '));

/** A fetch that answers from a table of `[status, body]` and records what it was asked. */
function stub(routes) {
  const calls = [];
  const fetch = async (url, options = {}) => {
    const path = new URL(url, 'https://example.test').pathname;
    calls.push({ url, path, method: options.method ?? 'GET', body: options.body, headers: options.headers });
    const route = routes[path];
    if (!route) return new Response('{}', { status: 404 });
    const [status, payload] = route;
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' }
    });
  };
  return { fetch, calls };
}

/** Swap the global fetch for the length of one check, and put it back even when the check throws. */
async function withFetch(fetch, run) {
  const original = globalThis.fetch;
  globalThis.fetch = fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

/**
 * A creation route in the shape the real one has: the first request is answered 428 with a
 * nonce, the proof-carrying second one is answered by whatever the test wants. Bodies are kept
 * so a test can read what the invite field actually looked like on the wire.
 */
function creationServer({
  proofStatus = 201,
  proofBody = { ok: true, created: true },
  proofHeaders = {},
  nonce = 'nonce-value'
} = {}) {
  const bodies = [];
  const fetch = async (_url, options = {}) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    const headers = { 'content-type': 'application/json' };
    if (body.proof === undefined) {
      return new Response(JSON.stringify({ error: 'proof_required', nonce }), { status: 428, headers });
    }
    return new Response(JSON.stringify(proofBody), {
      status: proofStatus,
      headers: { ...headers, ...proofHeaders }
    });
  };
  return { fetch, bodies };
}

test('the v2 row routes send their body and their query', async () => {
  const account = ACCOUNT.accountId;
  const server = stub({
    [`/api/a/${account}/sync`]: [200, { seq: 3, rows: [], next: null }],
    [`/api/a/${account}/changes`]: [200, { seq: 3, rows: [], next: null }],
    [`/api/a/${account}/manifest`]: [200, { seq: 3, rows: [], next: null }]
  });
  const client = new SyncClient({ fetch: server.fetch });
  client.accountId = account;
  client.token = 't'.repeat(32);

  const pushed = await client.syncRows({ since: 1, rows: [{ key: 'k' }] });
  assert.equal(pushed.seq, 3);
  assert.equal(server.calls[0].method, 'POST');
  assert.deepEqual(JSON.parse(server.calls[0].body), { since: 1, rows: [{ key: 'k' }] });

  await client.changes(2, 50);
  assert.equal(new URL(server.calls[1].url, 'https://example.test').search, '?since=2&limit=50');

  await client.manifest('abc', 25);
  assert.equal(new URL(server.calls[2].url, 'https://example.test').search, '?cursor=abc&limit=25');
});

test('the device kind is one word, and unknown when it cannot be told', () => {
  assert.ok(['mobile', 'desktop', 'unknown'].includes(clientKind()));
  /* No matchMedia in node, so this is also the branch that must not throw. */
  assert.equal(clientKind(), 'unknown');
});

test('an account that was never created answers false, not an error', async () => {
  const missing = stub({});
  const client = new SyncClient({ fetch: missing.fetch });
  assert.equal(await client.accountExists(ACCOUNT.accountId), false);

  const existing = stub({
    [`/api/a/${ACCOUNT.accountId}/challenge`]: [200, { nonce: 'n' }]
  });
  assert.equal(await new SyncClient({ fetch: existing.fetch }).accountExists(ACCOUNT.accountId), true);
});

test('a server that cannot answer is an error, not "no vault"', async () => {
  const broken = stub({ [`/api/a/${ACCOUNT.accountId}/challenge`]: [500, { error: 'x' }] });
  await assert.rejects(
    () => new SyncClient({ fetch: broken.fetch }).accountExists(ACCOUNT.accountId),
    (error) => error instanceof SyncError && error.code === 'CHALLENGE_FAILED'
  );
});

test('registering asks for a nonce, proves the secret and resends', async () => {
  const nonce = 'nonce-value';
  const calls = [];
  const fetch = async (_url, options = {}) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    const headers = { 'content-type': 'application/json' };

    if (body.proof === undefined) {
      return new Response(
        JSON.stringify({ error: 'proof_required', nonce, expiresAt: 2_000 }),
        { status: 428, headers }
      );
    }
    return new Response(JSON.stringify({ ok: true, created: true }), { status: 201, headers });
  };

  const result = await new SyncClient({ fetch }).register(ACCOUNT.accountId, ACCOUNT.authSecret);

  assert.deepEqual(result, { created: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].proof, undefined, 'the first request writes nothing');
  assert.equal(
    calls[1].proof,
    await proveAuth(ACCOUNT.authSecret, ACCOUNT.accountId, nonce),
    'the proof signs the server nonce with the account secret'
  );
});

test('a creation from a proof key sends the public key and never a secret', async () => {
  const calls = [];
  const fetch = async (_url, options = {}) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    const headers = { 'content-type': 'application/json' };
    if (body.proof === undefined) {
      return new Response(
        JSON.stringify({ error: 'proof_required', nonce: 'nonce-value', expiresAt: 2_000 }),
        { status: 428, headers }
      );
    }
    return new Response(JSON.stringify({ ok: true, created: true }), { status: 201, headers });
  };

  const result = await new SyncClient({ fetch }).register(ACCOUNT.serverId, {
    proofKey: ACCOUNT.proofKey,
    proofKeyText: ACCOUNT.proofKeyText
  });

  assert.deepEqual(result, { created: true });
  assert.equal(calls.length, 2);
  for (const body of calls) {
    assert.equal(body.accountId, ACCOUNT.serverId);
    assert.equal(body.proofKey, ACCOUNT.proofKeyText, 'both requests carry the public key');
    assert.equal('authSecret' in body, false, 'a secret never rides with a key');
  }
  assert.equal(
    calls[1].proof,
    await proveAuth(ACCOUNT.proofKey, ACCOUNT.serverId, 'nonce-value'),
    'the proof is an Ed25519 signature over the committed id'
  );
  assert.match(calls[1].proof, /^[A-Za-z0-9_-]{86}$/);
});

test('a creation of an account that already exists is success, not a second account', async () => {
  let at = 0;
  const fetch = async () => {
    at += 1;
    const headers = { 'content-type': 'application/json' };
    if (at === 1) {
      return new Response(JSON.stringify({ error: 'proof_required', nonce: 'n', expiresAt: 2_000 }), {
        status: 428,
        headers
      });
    }
    return new Response(JSON.stringify({ ok: true, created: false }), { status: 200, headers });
  };

  const result = await new SyncClient({ fetch }).register(ACCOUNT.accountId, ACCOUNT.authSecret);
  assert.deepEqual(result, { created: false });
});

test('a proof that arrived after its nonce was replaced is retried once', async () => {
  const nonces = ['first', 'second'];
  let at = 0;
  const proofs = [];
  const fetch = async (_url, options = {}) => {
    const body = JSON.parse(options.body);
    const headers = { 'content-type': 'application/json' };
    if (body.proof === undefined) {
      const nonce = nonces[at];
      return new Response(JSON.stringify({ error: 'proof_required', nonce, expiresAt: 2_000 }), {
        status: 428,
        headers
      });
    }
    proofs.push(body.proof);
    if (at === 0) {
      at = 1;
      return new Response(JSON.stringify({ error: 'bad_proof' }), { status: 401, headers });
    }
    return new Response(JSON.stringify({ ok: true, created: true }), { status: 201, headers });
  };

  const result = await new SyncClient({ fetch }).register(ACCOUNT.accountId, ACCOUNT.authSecret);

  assert.deepEqual(result, { created: true });
  assert.equal(proofs.length, 2);
  assert.notEqual(proofs[0], proofs[1], 'the retry signs the fresh nonce');
});

test('signing in says which kind of device this is', async () => {
  const base = '/api/a/';
  const { fetch, calls } = stub({
    [`${base}${ACCOUNT.accountId}/challenge`]: [200, { nonce: 'nonce-value' }],
    [`${base}${ACCOUNT.accountId}/login`]: [200, { token: 't'.repeat(43), plan: 'owner', units: 100, places: 2 }]
  });

  const client = new SyncClient({ fetch });
  const session = await client.login(ACCOUNT.accountId, ACCOUNT.authSecret);

  assert.equal(session.places, 2);
  const sent = JSON.parse(calls.at(-1).body);
  assert.equal(typeof sent.proof, 'string');
  assert.equal(sent.client, clientKind());
});

/* The server refuses a body whose type it was not told, so the client's own header is what keeps
   creation, sign-in and saving working. Nothing else in these tests would notice it going
   missing: the stub here answers whatever it is asked. */
test('every request that carries a body declares it is JSON', async () => {
  const base = '/api/a/';
  const table = {
    [`${base}${ACCOUNT.accountId}/challenge`]: [200, { nonce: 'nonce-value' }],
    [`${base}${ACCOUNT.accountId}/login`]: [200, { token: 't'.repeat(43) }],
    [`${base}${ACCOUNT.accountId}/vault`]: [200, { version: 1, updatedAt: 0 }]
  };
  /* Creation is two requests: the first is answered with a nonce, the second with the account.
     Both are recorded, because both carry a body. */
  const calls = [];
  let creations = 0;
  const fetch = async (url, options = {}) => {
    const path = new URL(url, 'https://example.test').pathname;
    calls.push({ path, method: options.method ?? 'GET', body: options.body, headers: options.headers });
    const headers = { 'content-type': 'application/json' };
    if (path.endsWith('/account')) {
      creations += 1;
      const body = creations === 1 ? { error: 'proof_required', nonce: 'n' } : { ok: true, created: true };
      return new Response(JSON.stringify(body), { status: creations === 1 ? 428 : 201, headers });
    }
    const [status, payload] = table[path];
    return new Response(JSON.stringify(payload), { status, headers });
  };

  const client = new SyncClient({ fetch });
  await client.register(ACCOUNT.accountId, ACCOUNT.authSecret);
  await client.login(ACCOUNT.accountId, ACCOUNT.authSecret);
  await client.push(0, { iv: 'a'.repeat(16), ct: 'b'.repeat(8), iterations: 600_000 });

  /* The save carries the count it was sealed at: the blob cannot be opened without it, and a device that has to fetch
     this copy first has no local record to ask. */
  const pushed = JSON.parse(calls.find((call) => call.path.endsWith('/vault')).body);
  assert.equal(pushed.iterations, 600_000);

  /* An argon2id vault carries no PBKDF2 count: a zero (or missing) count is not sent at all. */
  await client.push(1, { iv: 'a'.repeat(16), ct: 'b'.repeat(8), iterations: 0 });
  const zeroed = JSON.parse(calls.filter((call) => call.path.endsWith('/vault')).pop().body);
  assert.equal(zeroed.iterations, undefined, 'a zero count is left off the wire');

  const carrying = calls.filter((call) => call.body !== undefined);
  assert.ok(carrying.length >= 4, 'creation twice, sign-in and a save each send a body');
  for (const call of carrying) {
    assert.equal(call.headers['content-type'], 'application/json', `${call.method} ${call.path}`);
  }

  /* A request with no body says nothing about a type, which is not the same as saying it is not
     JSON: the challenge carries no body at all. */
  const bare = calls.filter((call) => call.body === undefined);
  assert.ok(bare.length >= 1, 'the challenge is asked with no body');
  for (const call of bare) {
    assert.equal(call.headers['content-type'], undefined, `${call.method} ${call.path}`);
  }
});

test('the place list needs a session and is read with the token', async () => {
  const base = '/api/a/';
  const payload = { count: 1, sessions: [{ client: 'desktop', current: true, createdAt: 1, lastSeenAt: 2, expiresAt: 3 }] };
  const { fetch, calls } = stub({ [`${base}${ACCOUNT.accountId}/sessions`]: [200, payload] });

  const client = new SyncClient({ fetch });
  await assert.rejects(
    () => client.sessions(),
    (error) => error instanceof SyncError && error.code === 'UNAUTHORIZED'
  );

  client.token = 'x'.repeat(43);
  client.accountId = ACCOUNT.accountId;
  const places = await client.sessions();

  assert.deepEqual(places, payload);
  assert.equal(calls.at(-1).headers.authorization, `Bearer ${'x'.repeat(43)}`);
});

test('an expired session drops the token instead of retrying with it', async () => {
  const base = '/api/a/';
  const { fetch } = stub({ [`${base}${ACCOUNT.accountId}/sessions`]: [401, { error: 'unauthorized' }] });

  const client = new SyncClient({ fetch });
  client.token = 'y'.repeat(43);
  client.accountId = ACCOUNT.accountId;

  await assert.rejects(
    () => client.sessions(),
    (error) => error instanceof SyncError && error.code === 'UNAUTHORIZED'
  );
  assert.equal(client.token, null);
});

test('the invite code rides on both creation requests', async () => {
  const server = creationServer();

  /* The client is built inside the swap: its default fetch is bound at construction time. */
  const result = await withFetch(server.fetch, () =>
    new SyncClient().register(ACCOUNT.accountId, ACCOUNT.authSecret, 'a-friend-code')
  );

  assert.deepEqual(result, { created: true });
  assert.equal(server.bodies.length, 2);
  assert.equal(server.bodies[0].invite, 'a-friend-code', 'the challenge request carries the code');
  assert.equal(server.bodies[1].invite, 'a-friend-code', 'the proof request carries it again');
});

test('an invite nobody typed is sent as an empty string, never left undefined', async () => {
  const server = creationServer();

  const results = await withFetch(server.fetch, async () => {
    const client = new SyncClient();
    const viaRegister = await client.register(ACCOUNT.accountId, ACCOUNT.authSecret);
    /* registerOnce is the same round trip without the retry loop, and owns the same default. */
    const viaRegisterOnce = await client.registerOnce(ACCOUNT.accountId, ACCOUNT.authSecret);
    return [viaRegister, viaRegisterOnce];
  });

  assert.deepEqual(results, [{ created: true }, { created: true }]);
  assert.equal(server.bodies.length, 4);
  for (const body of server.bodies) {
    assert.ok('invite' in body, 'the field is present even when empty');
    assert.equal(body.invite, '', 'an empty code is an empty string, not undefined');
  }
});

/* Each way a code can be turned down, with the sentence the person is owed for it. */
const INVITE_REFUSALS = [
  [403, 'invite_required', 'INVITE_WRONG', 'That code was not recognised. Check it against the message you were sent, and try again.'],
  [422, 'invite_used', 'INVITE_USED', 'That invite code has already been used.'],
  [410, 'invite_expired', 'INVITE_EXPIRED', 'That invite code has expired.']
];

for (const [status, serverError, code, message] of INVITE_REFUSALS) {
  test(`an invite refused with ${status} reads as ${code}`, async () => {
    /* The registry only decides about the code after the proof checks out, so the refusal lands
       on the second request — the same place the real route puts it. */
    const server = creationServer({ proofStatus: status, proofBody: { error: serverError } });

    await withFetch(server.fetch, async () => {
      await assert.rejects(
        () => new SyncClient().register(ACCOUNT.accountId, ACCOUNT.authSecret, 'a-friend-code'),
        (error) => {
          assert.ok(error instanceof SyncError);
          assert.equal(error.code, code);
          assert.equal(error.message, message);
          assert.equal(error.status, status);
          return true;
        }
      );
    });

    assert.equal(server.bodies.at(-1).invite, 'a-friend-code', 'the refused proof still carried the code');
  });
}

test('a server that wants a code, with none offered, asks for one', async () => {
  const server = creationServer({ proofStatus: 403, proofBody: { error: 'invite_required' } });

  await withFetch(server.fetch, async () => {
    await assert.rejects(
      () => new SyncClient().register(ACCOUNT.accountId, ACCOUNT.authSecret),
      (error) => {
        assert.equal(error.code, 'INVITE_REQUIRED');
        assert.equal(error.message, 'This server needs an invite code to create an account.');
        return true;
      }
    );
  });
});

test('a full server still reads as FULL, whichever request says so', async () => {
  const headers = { 'content-type': 'application/json' };
  const alwaysFull = async () =>
    new Response(JSON.stringify({ error: 'full' }), { status: 429, headers });

  await withFetch(alwaysFull, async () => {
    await assert.rejects(
      () => new SyncClient().register(ACCOUNT.accountId, ACCOUNT.authSecret, 'a-friend-code'),
      (error) =>
        error instanceof SyncError &&
        error.code === 'FULL' &&
        error.message === 'This server is not accepting new vaults.'
    );
  });

  const fullOnProof = creationServer({ proofStatus: 429, proofBody: { error: 'full' } });
  await withFetch(fullOnProof.fetch, async () => {
    await assert.rejects(
      () => new SyncClient().register(ACCOUNT.accountId, ACCOUNT.authSecret, 'a-friend-code'),
      (error) =>
        error instanceof SyncError &&
        error.code === 'FULL' &&
        error.message === 'This server is not accepting new vaults.'
    );
  });
});

/* ------------------------------------------------ the limiter's 429, not the cap's */

/**
 * A creation route that answers 429 in the limiter's shape: `{error:"rate_limited"}` and, when the
 * server names one, a `retry-after` period. This is the body `tooMany()` in src/index.js writes.
 */
function throttledFetch({ retryAfter = null, at = 'challenge', nonce = 'nonce-value' } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (retryAfter !== null) headers['retry-after'] = String(retryAfter);
  const refusal = () =>
    new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers });

  if (at === 'challenge') return async () => refusal();

  return async (_url, options = {}) => {
    const body = JSON.parse(options.body);
    if (body.proof === undefined) {
      return new Response(JSON.stringify({ error: 'proof_required', nonce }), {
        status: 428,
        headers: { 'content-type': 'application/json' }
      });
    }
    return refusal();
  };
}

/** The properties every throttle must have, whichever request met it. */
function assertThrottled(error, { retryAfter = 0 } = {}) {
  assert.ok(error instanceof SyncError, 'the refusal is a SyncError');
  assert.equal(error.code, 'THROTTLED');
  assert.notEqual(error.code, 'FULL', 'a busy server is not a closed one');
  assert.equal(error.status, 429);
  assert.equal(error.retryAfter, retryAfter);
  /* One word a person can act on: wait. The cap's sentence would be a lie here. */
  assert.match(error.message, /^Too many tries with a code or a phrase in the last minute\. Wait /);
  assert.doesNotMatch(error.message, /not accepting new vaults/i);
  return true;
}

test('a 429 that says rate_limited reads as THROTTLED, on the challenge', async () => {
  await withFetch(throttledFetch({ retryAfter: '60' }), async () => {
    await assert.rejects(
      () => new SyncClient().register(ACCOUNT.accountId, ACCOUNT.authSecret, 'a-friend-code'),
      (error) => assertThrottled(error, { retryAfter: 60 })
    );
  });
});

test('a 429 that says rate_limited reads as THROTTLED, on the proof', async () => {
  await withFetch(throttledFetch({ retryAfter: '60', at: 'proof' }), async () => {
    await assert.rejects(
      () => new SyncClient().register(ACCOUNT.accountId, ACCOUNT.authSecret, 'a-friend-code'),
      (error) => assertThrottled(error, { retryAfter: 60 })
    );
  });
});

test('the retry-after the server named is the wait the message names', async () => {
  await withFetch(throttledFetch({ retryAfter: '45' }), async () => {
    await assert.rejects(
      () => new SyncClient().register(ACCOUNT.accountId, ACCOUNT.authSecret),
      (error) => {
        assertThrottled(error, { retryAfter: 45 });
        assert.match(error.message, /about 45 seconds/);
        return true;
      }
    );
  });
});

test('a 429 with no retry-after still reads as a wait, and asks for none', async () => {
  await withFetch(throttledFetch(), async () => {
    await assert.rejects(
      () => new SyncClient().register(ACCOUNT.accountId, ACCOUNT.authSecret),
      (error) => {
        assertThrottled(error, { retryAfter: 0 });
        assert.match(error.message, /Wait a minute, then try again\.$/);
        return true;
      }
    );
  });
});

test('a 429 with a body the client does not know is a throttle, not a full server', async () => {
  /* The safe reading of an unknown 429 is "wait": a limiter that changed its word must not be
     reported as an operator's decision to close the server. */
  const headers = { 'content-type': 'application/json' };
  const unexpected = async () =>
    new Response(JSON.stringify({ error: 'slow_down' }), { status: 429, headers });

  await withFetch(unexpected, async () => {
    await assert.rejects(
      () => new SyncClient().register(ACCOUNT.accountId, ACCOUNT.authSecret),
      (error) => error.code === 'THROTTLED'
    );
  });
});

test('a repeated 429 still reads as FULL, and carries no wait', async () => {
  /* The cap path is unchanged by the throttle work: same code, same sentence, no retryAfter. */
  const headers = { 'content-type': 'application/json' };
  const alwaysFull = async () =>
    new Response(JSON.stringify({ error: 'full' }), {
      status: 429,
      headers: { ...headers, 'retry-after': '60' }
    });

  await withFetch(alwaysFull, async () => {
    await assert.rejects(
      () => new SyncClient().register(ACCOUNT.accountId, ACCOUNT.authSecret),
      (error) => {
        assert.equal(error.code, 'FULL');
        assert.equal(error.message, 'This server is not accepting new vaults.');
        assert.equal(error.retryAfter, 0, 'a closed server has no window to wait out');
        return true;
      }
    );
  });
});

test('a throttle has its own sentence, and its own kind', () => {
  const described = describeSyncFailure(new SyncError('THROTTLED', 'ignored', { status: 429, retryAfter: 60 }));
  assert.deepEqual(described, {
    kind: 'throttled',
    label: 'Not now',
    message: 'Too many tries with a code or a phrase in the last minute. Wait about 60 seconds, then try again.',
    retryAfter: 60
  });
  /* Not the cap's kind and not the cap's words: the page paints a persistent notice for `cap`,
     and a wait is not a notice. */
  assert.notEqual(described.kind, 'cap');
  assert.notDeepEqual(describeSyncFailure(new SyncError('THROTTLED', 'ignored')), {
    kind: 'cap',
    label: 'No new accounts'
  });
});

test('an account that already exists still answers created:false', async () => {
  const alreadyExists = async () =>
    new Response(JSON.stringify({ ok: true, created: false }), {
      status: 409,
      headers: { 'content-type': 'application/json' }
    });

  const result = await withFetch(alreadyExists, () =>
    new SyncClient().register(ACCOUNT.accountId, ACCOUNT.authSecret, 'a-friend-code')
  );

  assert.deepEqual(result, { created: false });
});

test('each invite failure tells the person what to do about it', () => {
  assert.deepEqual(describeSyncFailure(new SyncError('INVITE_REQUIRED', 'ignored')), {
    kind: 'invite',
    label: 'Invite needed',
    message: 'This server needs an invite code to create an account.'
  });
  assert.deepEqual(describeSyncFailure(new SyncError('INVITE_USED', 'ignored')), {
    kind: 'invite',
    label: 'Invite used',
    message: 'That invite code has already been used.'
  });
  assert.deepEqual(describeSyncFailure(new SyncError('INVITE_EXPIRED', 'ignored')), {
    kind: 'invite',
    label: 'Invite expired',
    message: 'That invite code has expired.'
  });
});

test('a disabled account is its own error, not "no account" or a server failure', async () => {
  const disabled = stub({
    [`/api/a/${ACCOUNT.accountId}/challenge`]: [403, { error: 'account_disabled' }]
  });

  await assert.rejects(
    () => new SyncClient({ fetch: disabled.fetch }).accountExists(ACCOUNT.accountId),
    (error) => error instanceof SyncError && error.code === 'ACCOUNT_DISABLED'
  );
});

test('the status route says whether the account is disabled, without a proof', async () => {
  const disabled = stub({
    [`/api/a/${ACCOUNT.accountId}/status`]: [200, { exists: true, disabled: true, disabledAt: 1 }]
  });
  const status = await new SyncClient({ fetch: disabled.fetch }).accountStatus(ACCOUNT.accountId);
  assert.deepEqual(status, { exists: true, disabled: true, disabledAt: 1 });

  const missing = stub({ [`/api/a/${ACCOUNT.accountId}/status`]: [404, { error: 'no_account' }] });
  assert.deepEqual(await new SyncClient({ fetch: missing.fetch }).accountStatus(ACCOUNT.accountId), {
    exists: false,
    disabled: false
  });

  const broken = stub({ [`/api/a/${ACCOUNT.accountId}/status`]: [500, { error: 'x' }] });
  await assert.rejects(
    () => new SyncClient({ fetch: broken.fetch }).accountStatus(ACCOUNT.accountId),
    (error) => error.code === 'STATUS_FAILED'
  );
});

/* ------------------------------------------------------------ deleting an account */

/** The routes a deletion needs: one challenge, then the delete the proof rides on. */
function deletionServer({ deleteStatus = 200, deleteBody = { ok: true, deletedAt: 1 } } = {}) {
  const calls = [];
  let nonce = 0;
  const fetch = async (url, options = {}) => {
    const path = new URL(url, 'https://example.test').pathname;
    calls.push({ path, method: options.method ?? 'GET', body: options.body, headers: options.headers });
    const headers = { 'content-type': 'application/json' };

    if (path.endsWith('/challenge')) {
      nonce += 1;
      return new Response(JSON.stringify({ nonce: `nonce-${nonce}` }), { status: 200, headers });
    }
    if (path.endsWith('/login')) {
      return new Response(JSON.stringify({ token: 't'.repeat(43) }), { status: 200, headers });
    }
    if (path.endsWith('/delete')) {
      return new Response(JSON.stringify(deleteBody), { status: deleteStatus, headers });
    }
    return new Response('{}', { status: 404, headers });
  };
  return { fetch, calls };
}

test('deleting asks for a challenge, signs it and sends only the proof', async () => {
  const server = deletionServer();
  const client = new SyncClient({ fetch: server.fetch });
  client.token = 'x'.repeat(43);
  client.accountId = ACCOUNT.accountId;

  const result = await client.deleteAccount(ACCOUNT.accountId, ACCOUNT.authSecret);
  assert.deepEqual(result, { ok: true, deletedAt: 1 });

  assert.deepEqual(
    server.calls.map((call) => `${call.method} ${call.path.split('/').pop()}`),
    ['POST challenge', 'POST delete']
  );
  const sent = JSON.parse(server.calls.at(-1).body);
  assert.deepEqual(Object.keys(sent), ['proof'], 'nothing but the proof is sent');
  assert.match(sent.proof, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(JSON.stringify(server.calls).includes(ACCOUNT.authSecret), false, 'the secret never leaves');
  assert.equal(server.calls.at(-1).headers.authorization, `Bearer ${'x'.repeat(43)}`);
});

test('deleting signs in first when this page holds no session', async () => {
  const server = deletionServer();
  const client = new SyncClient({ fetch: server.fetch });

  await client.deleteAccount(ACCOUNT.accountId, ACCOUNT.authSecret);
  assert.deepEqual(
    server.calls.map((call) => call.path.split('/').pop()),
    ['challenge', 'login', 'challenge', 'delete']
  );
  assert.equal(client.token, null, 'the session died with the account, so the token is dropped');
});

test('an account that is already deleted is ACCOUNT_DELETED, never NO_ACCOUNT', async () => {
  const challenge = stub({
    [`/api/a/${ACCOUNT.accountId}/challenge`]: [410, { error: 'account_deleted', deletedAt: 7 }]
  });
  const client = new SyncClient({ fetch: challenge.fetch });

  await assert.rejects(
    () => client.deleteAccount(ACCOUNT.accountId, ACCOUNT.authSecret),
    (error) => error instanceof SyncError && error.code === 'ACCOUNT_DELETED' && error.status === 410
  );
});

test('a deleted account is answered as deleted when signing in, not as a missing account', async () => {
  const server = stub({
    [`/api/a/${ACCOUNT.accountId}/challenge`]: [410, { error: 'account_deleted', deletedAt: 7 }]
  });
  const client = new SyncClient({ fetch: server.fetch });

  await assert.rejects(
    () => client.login(ACCOUNT.accountId, ACCOUNT.authSecret),
    (error) => error.code === 'ACCOUNT_DELETED'
  );
  const failure = describeSyncFailure(new SyncError('ACCOUNT_DELETED', '', { status: 410 }));
  assert.equal(failure.kind, 'deleted');
  assert.match(failure.message, /deleted/i);
  assert.match(failure.message, /new invite/i, 'it says how a new account is made');
});

test('an operator removal is its own answer, with the day it happened', async () => {
  const server = stub({
    [`/api/a/${ACCOUNT.accountId}/challenge`]: [
      410,
      { error: 'account_removed', removedAt: 1_700_000_000_000, removedBy: 'operator' }
    ]
  });
  const client = new SyncClient({ fetch: server.fetch });

  const refused = await client.login(ACCOUNT.accountId, ACCOUNT.authSecret).then(
    () => null,
    (error) => error
  );
  assert.equal(refused?.code, 'ACCOUNT_REMOVED', 'never NO_ACCOUNT: that would try to create it again');
  assert.equal(refused.removedAt, 1_700_000_000_000);
  assert.equal(refused.removedBy, 'operator');

  const failure = describeSyncFailure(refused);
  assert.equal(failure.kind, 'removed');
  assert.match(failure.message, /ended by the operator/i);
  assert.match(failure.message, /sealed/i, 'it says the local copy is still here');
  assert.match(failure.message, /new invite/i, 'and how a new account is made');
});

test('a wrong phrase on the delete is the phrase sentence, and the dead token is dropped', async () => {
  const server = deletionServer({ deleteStatus: 401, deleteBody: { error: 'bad_proof' } });
  const client = new SyncClient({ fetch: server.fetch });
  client.token = 'y'.repeat(43);
  client.accountId = ACCOUNT.accountId;

  await assert.rejects(
    () => client.deleteAccount(ACCOUNT.accountId, ACCOUNT.authSecret),
    (error) => {
      assert.equal(error.code, 'LOGIN_FAILED');
      assert.equal(error.status, 401);
      assert.equal(describeSyncFailure(error).message, 'The phrase did not match this account.');
      return true;
    }
  );
  assert.equal(client.token, null);
  assert.equal(server.calls.length, 2, 'a wrong proof is not retried with a fresh session');
});

test('a wait named by the limiter on the delete is a THROTTLED error', async () => {
  const server = stub({
    [`/api/a/${ACCOUNT.accountId}/challenge`]: [429, { error: 'rate_limited' }]
  });
  const client = new SyncClient({ fetch: server.fetch });

  await assert.rejects(
    () => client.deleteAccount(ACCOUNT.accountId, ACCOUNT.authSecret),
    (error) => error.code === 'THROTTLED' && error.retryAfter === 0
  );
});

test('a locked sign-in names the wait the account answered with, header or none', async () => {
  const server = stub({
    [`/api/a/${ACCOUNT.accountId}/challenge`]: [200, { nonce: 'nonce-value' }],
    [`/api/a/${ACCOUNT.accountId}/login`]: [429, { error: 'locked', retryAfter: 900 }]
  });
  const client = new SyncClient({ fetch: server.fetch });

  const refused = await client.login(ACCOUNT.accountId, ACCOUNT.authSecret).then(
    () => null,
    (error) => error
  );
  assert.equal(refused?.code, 'LOCKED', 'a lock is not the limiter');
  assert.equal(refused.retryAfter, 900, 'the body names the wait when the header does not');

  const failure = describeSyncFailure(refused);
  assert.equal(failure.kind, 'locked');
  assert.match(failure.message, /900 seconds/, 'the sentence carries the wait the account named');
});

test('the account-wide wait is THROTTLED with the body’s own seconds', async () => {
  const server = stub({
    [`/api/a/${ACCOUNT.accountId}/challenge`]: [200, { nonce: 'nonce-value' }],
    [`/api/a/${ACCOUNT.accountId}/login`]: [429, { error: 'throttled', retryAfter: 20 }]
  });
  const client = new SyncClient({ fetch: server.fetch });

  await assert.rejects(
    () => client.login(ACCOUNT.accountId, ACCOUNT.authSecret),
    (error) =>
      error.code === 'THROTTLED' &&
      error.retryAfter === 20 &&
      /20 seconds/.test(describeSyncFailure(error).message)
  );
});

test('an expired challenge is its own answer, not a wrong phrase', async () => {
  const server = stub({
    [`/api/a/${ACCOUNT.accountId}/challenge`]: [200, { nonce: 'nonce-value' }],
    [`/api/a/${ACCOUNT.accountId}/login`]: [401, { error: 'challenge_expired' }]
  });
  const client = new SyncClient({ fetch: server.fetch });

  const refused = await client.login(ACCOUNT.accountId, ACCOUNT.authSecret).then(
    () => null,
    (error) => error
  );
  assert.equal(refused?.code, 'CHALLENGE_EXPIRED', 'the phrase was never compared');
  const failure = describeSyncFailure(refused);
  assert.equal(failure.label, 'Sign-in expired');
  assert.doesNotMatch(failure.message, /phrase did not match/i);
});

test('a locked delete is a lock with its wait, not the limiter sentence', async () => {
  const server = deletionServer({
    deleteStatus: 429,
    deleteBody: { error: 'locked', retryAfter: 900 }
  });
  const client = new SyncClient({ fetch: server.fetch });
  client.token = 'x'.repeat(43);
  client.accountId = ACCOUNT.accountId;

  await assert.rejects(
    () => client.deleteAccount(ACCOUNT.accountId, ACCOUNT.authSecret),
    (error) =>
      error.code === 'LOCKED' &&
      error.retryAfter === 900 &&
      /900 seconds/.test(describeSyncFailure(error).message)
  );
});

/*
 * The tombstone is the only reason a device that still holds the phrase cannot bring its account
 * back by syncing. Two responses carry it to this client, and both have to be read as the deletion
 * rather than as the refusal their status code also means:
 *
 *  - a creation or sign-in, where 410 is also how an expired invite answers. Reading the tombstone
 *    as an expired code sends the person looking for another one for an account that is gone;
 *  - the delete itself, where a refusal is DELETE_FAILED and the page leaves the local vault in
 *    place — a device that deleted from another tab keeps a copy nothing can ever sync.
 *
 * Both cases assert the code the page branches on, so removing the mapping in `request()` fails
 * here rather than at the e2e suite.
 */

test('a device that still holds the phrase is refused at creation as deleted, not as an expired code', async () => {
  const server = stub({
    [`/api/a/${ACCOUNT.accountId}/account`]: [410, { error: 'account_deleted', deletedAt: 9 }]
  });
  const client = new SyncClient({ fetch: server.fetch });

  await assert.rejects(
    () => client.register(ACCOUNT.accountId, ACCOUNT.authSecret),
    (error) => {
      assert.equal(error.code, 'ACCOUNT_DELETED');
      assert.equal(error.status, 410);
      assert.equal(describeSyncFailure(error).kind, 'deleted');
      assert.match(describeSyncFailure(error).message, /new invite code/);
      assert.doesNotMatch(describeSyncFailure(error).message, /expired/i);
      return true;
    }
  );
});

test('a delete that meets the tombstone is ACCOUNT_DELETED, so the page clears this device', async () => {
  const server = deletionServer({
    deleteStatus: 410,
    deleteBody: { error: 'account_deleted', deletedAt: 5 }
  });
  const client = new SyncClient({ fetch: server.fetch });
  client.token = 'z'.repeat(43);
  client.accountId = ACCOUNT.accountId;

  await assert.rejects(
    () => client.deleteAccount(ACCOUNT.accountId, ACCOUNT.authSecret),
    (error) => {
      assert.equal(error.code, 'ACCOUNT_DELETED');
      assert.equal(error.status, 410);
      return true;
    }
  );
});

/* ------------------------------------------------------------ ending one place */

test('a place is signed out with a DELETE and the current token', async () => {
  const server = stub({
    [`/api/a/${ACCOUNT.accountId}/sessions/ABCDEFGHIJK`]: [200, { ok: true, current: false, count: 1 }]
  });
  const client = new SyncClient({ fetch: server.fetch });
  client.token = 'z'.repeat(43);
  client.accountId = ACCOUNT.accountId;

  const answer = await client.revokeSession('ABCDEFGHIJK');
  assert.deepEqual(answer, { ok: true, current: false, count: 1 });

  const call = server.calls.at(-1);
  assert.equal(call.method, 'DELETE');
  assert.equal(call.path, `/api/a/${ACCOUNT.accountId}/sessions/ABCDEFGHIJK`);
  assert.equal(call.headers.authorization, `Bearer ${'z'.repeat(43)}`);
});

test('signing out this place says so, and an unknown place is its own sentence', async () => {
  const self = stub({
    [`/api/a/${ACCOUNT.accountId}/sessions/ABCDEFGHIJK`]: [200, { ok: true, current: true, count: 0 }]
  });
  const client = new SyncClient({ fetch: self.fetch });
  client.token = 'z'.repeat(43);
  client.accountId = ACCOUNT.accountId;
  assert.equal((await client.revokeSession('ABCDEFGHIJK')).current, true);

  const unknown = stub({
    [`/api/a/${ACCOUNT.accountId}/sessions/ABCDEFGHIJK`]: [404, { error: 'not_found' }]
  });
  const missing = new SyncClient({ fetch: unknown.fetch });
  missing.token = 'z'.repeat(43);
  missing.accountId = ACCOUNT.accountId;
  await assert.rejects(
    () => missing.revokeSession('ABCDEFGHIJK'),
    (error) => error.code === 'SESSION_NOT_FOUND'
  );
  assert.match(describeSyncFailure(new SyncError('SESSION_NOT_FOUND', '')).message, /no longer/i);
});

test('a revoked token is UNAUTHORIZED and is dropped, so the next sync signs in again', async () => {
  const server = stub({
    [`/api/a/${ACCOUNT.accountId}/sessions/ABCDEFGHIJK`]: [401, { error: 'unauthorized' }]
  });
  const client = new SyncClient({ fetch: server.fetch });
  client.token = 'q'.repeat(43);
  client.accountId = ACCOUNT.accountId;

  await assert.rejects(
    () => client.revokeSession('ABCDEFGHIJK'),
    (error) => error.code === 'UNAUTHORIZED'
  );
  assert.equal(client.token, null);
  assert.equal(client.signedIn, false);
});

test('a session that died before the delete is signed in again, not called a wrong phrase', async () => {
  const calls = [];
  let deletions = 0;
  const fetch = async (url, options = {}) => {
    const path = new URL(url, 'https://example.test').pathname;
    calls.push(path.split('/').pop());
    const headers = { 'content-type': 'application/json' };

    if (path.endsWith('/challenge')) {
      return new Response(JSON.stringify({ nonce: 'nonce' }), { status: 200, headers });
    }
    if (path.endsWith('/login')) {
      return new Response(JSON.stringify({ token: 't'.repeat(43) }), { status: 200, headers });
    }
    if (path.endsWith('/delete')) {
      deletions += 1;
      if (deletions === 1) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers });
      }
      return new Response(JSON.stringify({ ok: true, deletedAt: 9 }), { status: 200, headers });
    }
    return new Response('{}', { status: 404, headers });
  };

  const client = new SyncClient({ fetch });
  client.token = 'x'.repeat(43);
  client.accountId = ACCOUNT.accountId;

  assert.deepEqual(await client.deleteAccount(ACCOUNT.accountId, ACCOUNT.authSecret), {
    ok: true,
    deletedAt: 9
  });
  assert.deepEqual(calls, ['challenge', 'delete', 'challenge', 'login', 'challenge', 'delete']);
  assert.equal(client.token, null);
});
