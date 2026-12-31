/**
 * The event lines.
 *
 * Observability is on for this Worker, so a refused sign-in, a lockout, a refused creation, a
 * rate-limit refusal, a blocked proxy fetch and an exception at the boundary each have to leave
 * a line. What is tested here is that each one does, that the fields are the documented ones,
 * and that nothing identifying the account, the caller or the secret is ever in the output.
 *
 * The lines are read the way the platform reads them: `console.log` is captured around the
 * requests that cause them. The vault harness is the one from vault-object.test.mjs, cut down
 * to what these events need, with the clock injectable so a lockout needs no waiting.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';

import worker, { LIMITS } from '../src/index.js';
import { ACCOUNT_REF_HEX, accountRef, digestHex, logEvent } from '../src/events.js';
import { Vault } from '../src/vault.js';
import { deriveAccount, proveAuth } from '../public/crypto.js';
import { WORDLIST } from '../public/wordlist.js';
import { parsed, serialized, withEvents } from './logs.mjs';
import { withFetch } from './dns.mjs';

const PHRASE = WORDLIST.slice(0, 13).join(' ');
const ACCOUNT = await deriveAccount(PHRASE);
/* A second account, reached from the same address in one test: the id alone is what the keying
   is about, so a separate phrase is enough. */
const OTHER_ACCOUNT = await deriveAccount(WORDLIST.slice(13, 26).join(' '));
/* The only field an account may appear as: the prefix of its digest, never the id. */
const REF = createHash('sha256').update(ACCOUNT.serverId).digest('hex').slice(0, ACCOUNT_REF_HEX);
const SOURCE = '203.0.113.7';
const FIELDS = new Set(['event', 'route', 'reason', 'account', 'source', 'retry_after', 'error']);

/* --------------------------------------------------------------- the helper itself */

test('one event is one structured record, with the account as a digest prefix', async () => {
  const { result, lines } = await withEvents(() =>
    logEvent('signin_failed', {
      route: 'signin',
      reason: 'bad_proof',
      account: ACCOUNT.serverId
    })
  );

  assert.equal(result, undefined, 'the helper returns nothing');
  assert.equal(lines.length, 1, 'one record');
  assert.equal(typeof lines[0], 'object', 'it is an object, so Workers Logs indexes its fields');
  assert.equal(Array.isArray(lines[0]), false);
  assert.equal(serialized(lines[0]).includes('\n'), false, 'and no newline inside it');

  assert.deepEqual(lines[0], {
    event: 'signin_failed',
    route: 'signin',
    reason: 'bad_proof',
    account: REF
  });
  for (const value of Object.values(lines[0])) {
    assert.ok(['string', 'number'].includes(typeof value), 'every field is flat and primitive');
  }
  assert.equal(REF.length, ACCOUNT_REF_HEX);
  assert.notEqual(REF, ACCOUNT.serverId);
  assert.equal(await accountRef(ACCOUNT.serverId), REF, 'the same account always gets one handle');
});

test('the sink can be injected, so a caller need not write to the console', async () => {
  const collected = [];
  const { lines } = await withEvents(() =>
    logEvent('proxy_refused', { route: 'fetch', reason: 'blocked_host' }, (line) =>
      collected.push(line)
    )
  );

  assert.deepEqual(lines, [], 'nothing reached the console');
  assert.deepEqual(parsed(collected)[0], {
    event: 'proxy_refused',
    route: 'fetch',
    reason: 'blocked_host'
  });
});

test('only fixed codes and whole seconds are written; other fields are dropped', async () => {
  const { lines } = await withEvents(() =>
    logEvent('rate_limited', {
      route: 'signin',
      reason: 'over_limit',
      retry_after: 60,
      address: SOURCE,
      path: `/${ACCOUNT.accountId}`,
      token: ACCOUNT.authSecret
    })
  );

  const line = parsed(lines)[0];
  assert.deepEqual(Object.keys(line).sort(), ['event', 'reason', 'retry_after', 'route']);
  assert.equal(line.address, undefined);
  assert.equal(line.path, undefined);
  assert.equal(line.token, undefined);
});

/* -------------------------------------------------------------- the account object */

function storage() {
  const map = new Map();
  return {
    async get(key) {
      const value = map.get(key);
      return value === undefined ? undefined : structuredClone(value);
    },
    async put(key, value) {
      map.set(key, structuredClone(value));
    },
    async delete(key) {
      return map.delete(key);
    },
    async list({ prefix = '' } = {}) {
      return new Map(
        [...map]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => [key, structuredClone(value)])
      );
    },
    async setAlarm() {},
    async deleteAll() {
      map.clear();
    }
  };
}

/** One account object, with a registry whose answer can be switched to "full". */
function vaultObject({ full = false, name = ACCOUNT.serverId } = {}) {
  const ctx = { storage: storage(), id: { name } };
  let atCap = full;
  const env = {
    REGISTRY: {
      idFromName: (registryName) => ({ name: registryName }),
      get: () => ({
        fetch: async () =>
          new Response(JSON.stringify(atCap ? { error: 'full' } : { ok: true }), {
            status: atCap ? 429 : 200,
            headers: { 'content-type': 'application/json' }
          })
      })
    }
  };

  let clock = 1_000_000;
  const vault = new Vault(ctx, env, { now: () => clock });

  return {
    vault,
    setFull(value) {
      atCap = value;
    },
    advance(ms) {
      clock += ms;
    }
  };
}

function vaultRequest(path, body) {
  return new Request(`https://vault${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

async function read(response) {
  return { status: response.status, body: await response.json() };
}

/** The blind creation request, which answers the nonce the proof signs. */
async function blind(vault) {
  return read(
    await vault.fetch(
      vaultRequest('/account', { accountId: ACCOUNT.serverId, proofKey: ACCOUNT.proofKeyText })
    )
  );
}

async function provision(harness) {
  const challenge = await blind(harness.vault);
  assert.equal(challenge.status, 428);

  const proof = await proveAuth(ACCOUNT.proofKey, ACCOUNT.serverId, challenge.body.nonce);
  const created = await read(
    await harness.vault.fetch(
      vaultRequest('/account', {
        accountId: ACCOUNT.serverId,
        proofKey: ACCOUNT.proofKeyText,
        proof
      })
    )
  );
  assert.equal(created.status, 201);
}

/** A challenge and one wrong proof against it: a sign-in that is refused. */
async function failedLogin(harness) {
  const challenge = await read(await harness.vault.fetch(vaultRequest('/challenge')));
  assert.equal(challenge.status, 200);
  return read(await harness.vault.fetch(vaultRequest('/login', { proof: 'x'.repeat(86) })));
}

test('a failed sign-in writes signin_failed with the reason the object distinguished', async () => {
  const harness = vaultObject();
  await provision(harness);

  const { result, lines } = await withEvents(() => failedLogin(harness));

  assert.equal(result.status, 401);
  assert.deepEqual(result.body, { error: 'bad_proof' });
  assert.deepEqual(parsed(lines), [
    { event: 'signin_failed', route: 'signin', reason: 'bad_proof', account: REF }
  ]);
});

test('a sign-in with no live nonce writes signin_failed challenge_expired', async () => {
  const harness = vaultObject();
  await provision(harness);

  const { result, lines } = await withEvents(async () =>
    read(await harness.vault.fetch(vaultRequest('/login', { proof: 'x'.repeat(43) })))
  );
  assert.equal(result.status, 401);
  assert.deepEqual(result.body, { error: 'challenge_expired' });
  assert.deepEqual(parsed(lines), [
    { event: 'signin_failed', route: 'signin', reason: 'challenge_expired', account: REF }
  ]);
});

test('the fifth failure locks the account, and the refusal that reads the lock writes the window', async () => {
  const harness = vaultObject();
  await provision(harness);

  const { result, lines } = await withEvents(async () => {
    for (let at = 0; at < 5; at += 1) {
      const refused = await failedLogin(harness);
      assert.equal(refused.status, 401);
    }
    return failedLogin(harness);
  });

  assert.equal(result.status, 429);
  assert.equal(result.body.retryAfter, 15 * 60);

  const events = parsed(lines);
  assert.equal(events.length, 6, 'five failures and one lockout, one line each');
  for (const event of events.slice(0, 5)) {
    assert.deepEqual(event, {
      event: 'signin_failed',
      route: 'signin',
      reason: 'bad_proof',
      account: REF
    });
  }
  assert.deepEqual(events.at(-1), {
    event: 'signin_locked',
    route: 'signin',
    reason: 'locked',
    account: REF,
    retry_after: 900
  });
});

test('a lock names the source it counted, as a digest of the value the Worker forwarded', async () => {
  const harness = vaultObject();
  await provision(harness);

  const source = 'c'.repeat(64);
  const at = (path, body) =>
    new Request(`https://vault${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-vault-source': source },
      body: body === undefined ? undefined : JSON.stringify(body)
    });

  const { result, lines } = await withEvents(async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await harness.vault.fetch(at('/challenge'));
      const refused = await read(await harness.vault.fetch(at('/login', { proof: 'x'.repeat(86) })));
      assert.equal(refused.status, 401, `attempt ${attempt}`);
    }
    await harness.vault.fetch(at('/challenge'));
    return read(await harness.vault.fetch(at('/login', { proof: 'x'.repeat(86) })));
  });

  assert.equal(result.status, 429);
  const events = parsed(lines);
  assert.equal(events.length, 6, 'five failures and the lock');

  /* The digest of the digest: the object never had the address, and the line does not carry the
     value the Worker forwarded either. */
  const expected = await digestHex(source, ACCOUNT_REF_HEX);
  for (const event of events) assert.equal(event.source, expected);
  for (const line of lines) {
    assert.equal(serialized(line).includes(source), false, 'the forwarded value is not written');
  }

  assert.deepEqual(events.at(-1), {
    event: 'signin_locked',
    route: 'signin',
    reason: 'locked',
    account: REF,
    source: expected,
    retry_after: 900
  });
});

test('a sign-in failure writes a source keyed to the account, not the address alone', async () => {
  const harness = vaultObject();
  await provision(harness);

  /* The Worker, in front of the real object, so the failure line is written from the header the
     Worker filled rather than one a test chose. */
  const env = {
    VAULTS: {
      idFromName: (name) => ({ name }),
      get: () => harness.vault
    }
  };

  const { result, lines } = await withEvents(async () => {
    const challenge = await worker.fetch(
      api(`/a/${ACCOUNT.accountId}/challenge`, { method: 'POST' }),
      env
    );
    assert.equal(challenge.status, 200);
    return read(
      await worker.fetch(
        api(`/a/${ACCOUNT.accountId}/login`, { method: 'POST', body: { proof: 'x'.repeat(86) } }),
        env
      )
    );
  });

  assert.equal(result.status, 401);
  assert.deepEqual(result.body, { error: 'bad_proof' });

  /* HMAC-SHA-256 under this account's id over `vault\n203.0.113.7`, digested again by logEvent
     and cut to 12 hex. A literal pin of the rule, not a second implementation of it. */
  const expected = '6e3eea274fa0';
  const addressOnly = createHash('sha256')
    .update(createHash('sha256').update(`vault\n${SOURCE}`).digest('hex'))
    .digest('hex')
    .slice(0, ACCOUNT_REF_HEX);

  assert.deepEqual(parsed(lines), [
    {
      event: 'signin_failed',
      route: 'signin',
      reason: 'bad_proof',
      account: REF,
      source: expected
    }
  ]);
  assert.match(expected, /^[0-9a-f]{12}$/);
  assert.notEqual(expected, addressOnly, 'the address alone no longer produces the field');
  for (const line of lines) assert.equal(serialized(line).includes(SOURCE), false);
});

test('a creation refused at the cap writes create_refused cap_full', async () => {
  const harness = vaultObject({ full: true });
  const challenge = await blind(harness.vault);
  const proof = await proveAuth(ACCOUNT.proofKey, ACCOUNT.serverId, challenge.body.nonce);

  const { result, lines } = await withEvents(async () =>
    read(
      await harness.vault.fetch(
        vaultRequest('/account', {
          accountId: ACCOUNT.serverId,
          proofKey: ACCOUNT.proofKeyText,
          proof
        })
      )
    )
  );

  assert.equal(result.status, 429);
  assert.deepEqual(result.body, { error: 'full' });
  assert.deepEqual(parsed(lines), [
    { event: 'create_refused', route: 'signin', reason: 'cap_full', account: REF }
  ]);
});

test('a creation with a bad proof writes create_refused bad_proof', async () => {
  const harness = vaultObject();
  const challenge = await blind(harness.vault);
  assert.equal(challenge.status, 428);

  const { result, lines } = await withEvents(async () =>
    read(
      await harness.vault.fetch(
        vaultRequest('/account', {
          accountId: ACCOUNT.serverId,
          proofKey: ACCOUNT.proofKeyText,
          proof: 'x'.repeat(86)
        })
      )
    )
  );

  assert.equal(result.status, 401);
  assert.deepEqual(parsed(lines), [
    { event: 'create_refused', route: 'signin', reason: 'bad_proof', account: REF }
  ]);
});

test('a creation with a malformed body writes create_refused without an account', async () => {
  const harness = vaultObject();

  const { result, lines } = await withEvents(async () =>
    read(await harness.vault.fetch(vaultRequest('/account', { accountId: 'short' })))
  );

  assert.equal(result.status, 400);
  assert.deepEqual(parsed(lines), [
    { event: 'create_refused', route: 'signin', reason: 'invalid' }
  ]);
});

/* ------------------------------------------------------------------- the Worker */

/* An env whose account object records every request it is handed, so the forwarded header can be
   read as the object would read it. */
function forwardingEnv() {
  const seen = [];
  const env = {
    VAULTS: {
      idFromName: (name) => ({ name }),
      get: () => ({
        fetch: async (request) => {
          seen.push(request);
          return new Response(JSON.stringify({ ok: true }), {
            headers: { 'content-type': 'application/json' }
          });
        }
      })
    }
  };
  return { env, seen };
}

/* HMAC-SHA-256 with the account id as the key, over the address in the Worker's own frame. */
function keyedSource(accountId, address) {
  return createHmac('sha256', accountId).update(`vault\n${address}`).digest('hex');
}

test('the Worker forwards a digest of the source, replacing any value the caller sent', async () => {
  const { env, seen } = forwardingEnv();

  const claimed = 'f'.repeat(64);
  await worker.fetch(
    api(`/a/${ACCOUNT.accountId}/login`, {
      method: 'POST',
      body: { proof: 'x'.repeat(43) },
      headers: { 'x-vault-source': claimed }
    }),
    env
  );

  const expected = keyedSource(ACCOUNT.accountId, SOURCE);
  assert.equal(seen.length, 1, 'the object was asked once');
  assert.equal(seen[0].headers.get('x-vault-source'), expected);
  assert.notEqual(seen[0].headers.get('x-vault-source'), claimed, 'the caller cannot choose it');
  assert.equal(seen[0].headers.get('cf-connecting-ip'), SOURCE, 'the address is still forwarded');
  assert.equal(seen[0].headers.get('x-vault-source').includes('203.0.113.7'), false);

  /* The value the header used to carry is not the value it carries now. */
  assert.notEqual(expected, await digestHex(`vault\n${SOURCE}`));

  /* A different address is a different source, which is what the object counts against. */
  await worker.fetch(
    api(`/a/${ACCOUNT.accountId}/login`, {
      method: 'POST',
      body: { proof: 'x'.repeat(43) },
      source: '198.51.100.9'
    }),
    env
  );
  assert.notEqual(
    seen[1].headers.get('x-vault-source'),
    seen[0].headers.get('x-vault-source')
  );
});

test('one account reached from one address forwards the same source on every request', async () => {
  const { env, seen } = forwardingEnv();

  for (let request = 0; request < 2; request += 1) {
    await worker.fetch(
      api(`/a/${ACCOUNT.accountId}/login`, { method: 'POST', body: { proof: 'x'.repeat(43) } }),
      env
    );
  }

  assert.equal(seen.length, 2);
  assert.equal(seen[0].headers.get('x-vault-source'), seen[1].headers.get('x-vault-source'));
  assert.equal(seen[0].headers.get('x-vault-source'), keyedSource(ACCOUNT.accountId, SOURCE));
});

test('one address forwarded for two accounts carries two unrelated sources', async () => {
  const { env, seen } = forwardingEnv();

  await worker.fetch(
    api(`/a/${ACCOUNT.accountId}/login`, { method: 'POST', body: { proof: 'x'.repeat(43) } }),
    env
  );
  await worker.fetch(
    api(`/a/${OTHER_ACCOUNT.accountId}/login`, { method: 'POST', body: { proof: 'x'.repeat(43) } }),
    env
  );

  assert.equal(seen.length, 2);
  assert.equal(seen[0].headers.get('cf-connecting-ip'), SOURCE);
  assert.equal(seen[1].headers.get('cf-connecting-ip'), SOURCE);
  assert.notEqual(
    seen[0].headers.get('x-vault-source'),
    seen[1].headers.get('x-vault-source')
  );
  assert.equal(seen[1].headers.get('x-vault-source'), keyedSource(OTHER_ACCOUNT.accountId, SOURCE));
});

function workerHarness({ refuse = [], throwOnObject = false } = {}) {
  const env = {
    VAULTS: {
      idFromName: (name) => ({ name }),
      get: () => ({
        fetch: async () => {
          if (throwOnObject) throw new Error('the object failed');
          return new Response(JSON.stringify({ ok: true }), {
            headers: { 'content-type': 'application/json' }
          });
        }
      })
    },
    ASSETS: { fetch: async () => new Response('<!doctype html><title>app</title>') }
  };

  for (const [className, rule] of Object.entries(LIMITS)) {
    env[rule.binding] = { async limit() { return { success: !refuse.includes(className) }; } };
  }

  return env;
}

function api(path, { method = 'GET', body, headers = {}, source = SOURCE } = {}) {
  return new Request(`https://bookmarks.332321.xyz/api${path}`, {
    method,
    headers: {
      'cf-connecting-ip': source,
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...headers
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

const HOST = 'example.com';
const HOST_HASH = createHash('sha256').update(HOST).digest('base64url');

test('a refusal over a class ceiling names the class and its window, and answers unchanged', async () => {
  const env = workerHarness({ refuse: ['signin', 'fetch', 'vault'] });

  const { result, lines } = await withEvents(async () => {
    const signin = await worker.fetch(
      api(`/a/${ACCOUNT.accountId}/challenge`, { method: 'POST' }),
      env
    );
    const icon = await worker.fetch(
      api(`/icon?h=${HOST_HASH}`, { headers: { 'x-icon-host': HOST } }),
      env
    );
    const vault = await worker.fetch(api(`/a/${ACCOUNT.accountId}/vault`), env);
    return { signin, icon, vault };
  });

  for (const response of Object.values(result)) {
    assert.equal(response.status, 429);
    assert.deepEqual(await response.json(), { error: 'rate_limited' });
  }
  assert.equal(result.signin.headers.get('retry-after'), '60');
  assert.equal(result.icon.headers.get('retry-after'), '10');
  assert.equal(result.vault.headers.get('retry-after'), '60');

  assert.deepEqual(parsed(lines), [
    { event: 'rate_limited', route: 'signin', reason: 'over_limit', retry_after: 60 },
    { event: 'rate_limited', route: 'fetch', reason: 'over_limit', retry_after: 10 },
    { event: 'rate_limited', route: 'vault', reason: 'over_limit', retry_after: 60 }
  ]);
});

test('a served request writes no line at all', async () => {
  const env = workerHarness();

  const { result, lines } = await withEvents(async () => {
    const health = await worker.fetch(api('/health'), env);
    const challenge = await worker.fetch(
      api(`/a/${ACCOUNT.accountId}/challenge`, { method: 'POST' }),
      env
    );
    const icon = await withFetch(
      async () =>
        new Response(new Uint8Array([0x89]), { headers: { 'content-type': 'image/png' } }),
      () => worker.fetch(api(`/icon?h=${HOST_HASH}`, { headers: { 'x-icon-host': HOST } }), env)
    );
    return { health, challenge, icon };
  });

  assert.deepEqual(
    Object.values(result).map((response) => response.status),
    [200, 200, 200]
  );
  assert.deepEqual(lines, [], 'the volume follows the refusal, not the traffic');
});

test('a probe with an unusable account id answers the same refusal and leaves one line', async () => {
  const env = workerHarness();
  const unusable = 'not-an-id';

  const { result, lines } = await withEvents(() =>
    worker.fetch(api(`/a/${unusable}/account`), env)
  );

  assert.equal(result.status, 400, 'the answer is unchanged');
  assert.deepEqual(await result.json(), { error: 'bad_account' });

  assert.equal(lines.length, 1, 'one refused probe is one line');
  const event = parsed(lines)[0];
  assert.equal(event.event, 'account_refused');
  assert.equal(event.reason, 'invalid');
  assert.equal(typeof event.route, 'string');
  assert.equal('account' in event, false, 'no handle for an id that cannot be an account');
  assert.equal('source' in event, false);
  assert.equal(serialized(lines[0]).includes(unusable), false, 'the value it named is not written');
});

test('two probes write two lines and neither carries the value', async () => {
  const env = workerHarness();
  const unusable = 'also-not-an-id';

  const { result, lines } = await withEvents(async () => {
    const first = await worker.fetch(api(`/a/${unusable}/account`), env);
    const second = await worker.fetch(api(`/a/${unusable}/account`), env);
    return [first, second];
  });

  assert.deepEqual(
    result.map((response) => response.status),
    [400, 400]
  );
  assert.equal(lines.length, 2, 'one line per probe');
  for (const event of parsed(lines)) assert.equal(event.event, 'account_refused');
  for (const line of lines) assert.equal(serialized(line).includes(unusable), false);
});

test('a well-formed id is not reported as a probe refusal', async () => {
  const env = workerHarness();

  const { result, lines } = await withEvents(() =>
    worker.fetch(api(`/a/${ACCOUNT.accountId}/account`), env)
  );

  assert.notEqual(result.status, 400, 'a routable id reaches the route');
  assert.deepEqual(lines, [], 'a request that names a real account is not a probe refusal');
});

test('a proxy refusal names the route and the reason, never the host', async () => {
  const env = workerHarness();
  const blocked = 'printer.local';
  const blockedHash = createHash('sha256').update(blocked).digest('base64url');

  const { result, lines } = await withEvents(async () => {
    const icon = await worker.fetch(
      api(`/icon?h=${blockedHash}`, { headers: { 'x-icon-host': blocked } }),
      env
    );
    const title = await worker.fetch(
      api(`/title?h=${HOST_HASH}`, { headers: { 'x-page-host': 'localhost' } }),
      env
    );
    return { icon, title };
  });

  /* A refusal is quiet: the page asked about a bookmark it was given, and a red console line for a private address is
     the fault this route already fixed once. The reason survives in the header and in the event log. */
  assert.equal(result.icon.status, 204);
  assert.equal(result.icon.headers.get('x-proxy-reason'), 'blocked_host');
  assert.equal(result.title.status, 204);
  assert.equal(result.title.headers.get('x-proxy-reason'), 'bad_host');

  assert.deepEqual(parsed(lines), [
    { event: 'proxy_refused', route: 'fetch', reason: 'blocked_host' },
    { event: 'proxy_refused', route: 'fetch', reason: 'bad_host' }
  ]);
  for (const line of lines) {
    assert.equal(serialized(line).includes(blocked), false, 'the host is not in the line');
    assert.equal(serialized(line).includes(SOURCE), false);
  }
});

test('a hash that does not belong to its host keeps its 400', async () => {
  const env = workerHarness();

  /* The page derives this hash itself, so a mismatch is a bug or a tamper rather than an ordinary absence. It is the
     one refusal that stays loud. */
  const { result } = await withEvents(() =>
    worker.fetch(
      api(`/icon?h=${createHash('sha256').update('example.com').digest('base64url')}`, {
        headers: { 'x-icon-host': 'other.example.org' }
      }),
      env
    )
  );

  assert.equal(result.status, 400);
  assert.deepEqual(await result.json(), { error: 'bad_hash' });
});

test('a proxy fetch that times out writes proxy_refused timeout', async () => {
  const env = { ...workerHarness(), ICON_TIMEOUT_MS: '25' };
  const hangs = async (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });

  const { result, lines } = await withEvents(async () => {
    const icon = await withFetch(hangs, () =>
      worker.fetch(api(`/icon?h=${HOST_HASH}`, { headers: { 'x-icon-host': HOST } }), env)
    );
    const title = await withFetch(hangs, () =>
      worker.fetch(api(`/title?h=${HOST_HASH}`, { headers: { 'x-page-host': HOST } }), env)
    );
    return { icon, title };
  });

  assert.equal(result.icon.status, 502, 'the icon route answers a timeout as a failure');
  assert.equal(result.title.status, 204, 'the title route answers it as no title');
  assert.equal(await result.title.text(), '', 'a 204 carries no body');

  assert.deepEqual(parsed(lines), [
    { event: 'proxy_refused', route: 'fetch', reason: 'timeout' },
    { event: 'proxy_refused', route: 'fetch', reason: 'timeout' }
  ]);
});

test('a proxy fetch that cannot connect writes proxy_refused fetch_failed', async () => {
  const env = workerHarness();

  const { result, lines } = await withEvents(() =>
    withFetch(
      async () => {
        throw new Error('network down');
      },
      () => worker.fetch(api(`/icon?h=${HOST_HASH}`, { headers: { 'x-icon-host': HOST } }), env)
    )
  );

  assert.equal(result.status, 502);
  assert.deepEqual(parsed(lines), [
    { event: 'proxy_refused', route: 'fetch', reason: 'fetch_failed' }
  ]);
});

test('an unhandled exception writes one server_error and keeps the same 500', async () => {
  const env = workerHarness({ throwOnObject: true });

  const { result, lines } = await withEvents(() =>
    worker.fetch(api(`/a/${ACCOUNT.serverId}/vault`, { method: 'PUT', body: { baseVersion: 0 } }), env)
  );

  assert.equal(result.status, 500);
  assert.deepEqual(await result.json(), { error: 'internal' });
  assert.deepEqual(parsed(lines), [
    {
      event: 'server_error',
      route: 'vault',
      reason: 'unhandled',
      account: REF,
      error: 'Error: the object failed'
    }
  ]);
});

test('an exception inside the object writes object_error with the summary, then the Worker writes server_error', async () => {
  const harness = vaultObject();
  harness.vault.storage.get = async () => {
    throw new Error(`storage failed for ${ACCOUNT.accountId} at 203.0.113.7 from printer.local`);
  };

  const { lines } = await withEvents(async () => {
    await assert.rejects(
      harness.vault.fetch(new Request('https://vault/vault', {
        headers: { authorization: `Bearer ${'x'.repeat(43)}` }
      })),
      /storage failed/
    );
  });

  const line = parsed(lines)[0];
  assert.deepEqual(line, {
    event: 'object_error',
    route: 'vault',
    reason: 'unhandled',
    account: REF,
    error: 'Error: storage failed for [redacted] at [ip] from [host]'
  });
  assert.equal(serialized(lines[0]).includes(ACCOUNT.accountId), false, 'no account id');
  assert.equal(serialized(lines[0]).includes('203.0.113.7'), false, 'no address');
  assert.equal(serialized(lines[0]).includes('printer.local'), false, 'no hostname');
});

test('the error field is bounded, single-line, and redacts identifier-shaped runs', async () => {
  const { lines } = await withEvents(() =>
    logEvent('server_error', {
      route: 'api',
      reason: 'unhandled',
      error: new TypeError(`bad\n${ACCOUNT.authSecret} ${'x'.repeat(300)}`)
    })
  );

  const line = parsed(lines)[0];
  assert.equal(line.error.startsWith('TypeError: bad '), true);
  assert.equal(line.error.includes(ACCOUNT.authSecret), false, 'no secret');
  assert.equal(serialized(line).includes('\n'), false, 'one line');
  assert.equal(line.error.length <= 200, true, 'bounded');
  assert.match(line.error, /\[redacted\]/);
});

test('no line carries an account id, a secret, a token, a hostname or a raw address', async () => {
  const harness = vaultObject();
  await provision(harness);
  const env = workerHarness({ refuse: ['signin'] });
  const blockedHash = createHash('sha256').update('printer.local').digest('base64url');

  const { lines } = await withEvents(async () => {
    await failedLogin(harness);
    await worker.fetch(api(`/a/${ACCOUNT.accountId}/challenge`, { method: 'POST' }), env);
    await worker.fetch(
      api(`/icon?h=${blockedHash}`, { headers: { 'x-icon-host': 'printer.local' } }),
      env
    );
    const challenge = await read(await harness.vault.fetch(vaultRequest('/challenge')));
    const login = await read(
      await harness.vault.fetch(vaultRequest('/login', { proof: 'x'.repeat(86) }))
    );
    assert.equal(challenge.status, 200);
    assert.equal(login.status, 401);
  });

  assert.equal(lines.length, 4, 'two refusals from the object, one from the limit, one from the proxy');
  for (const line of lines) {
    const event = parsed([line])[0];
    for (const key of Object.keys(event)) {
      assert.ok(FIELDS.has(key), `unexpected field ${key}`);
    }
    if (event.account !== undefined) assert.match(event.account, /^[0-9a-f]{12}$/);

    assert.equal(serialized(line).includes(ACCOUNT.accountId), false, 'no account id');
    assert.equal(serialized(line).includes(ACCOUNT.serverId), false, 'no committed account id');
    assert.equal(serialized(line).includes(ACCOUNT.authSecret), false, 'no auth secret');
    assert.equal(serialized(line).includes(PHRASE), false, 'no phrase');
    assert.equal(serialized(line).includes(SOURCE), false, 'no raw address');
    assert.equal(serialized(line).includes('printer.local'), false, 'no hostname');
    /* A legacy account id is 22 characters, a committed one 64 hex, and a secret or token 43;
       nothing that long may appear. */
    assert.doesNotMatch(serialized(line), /[A-Za-z0-9_-]{22}/, 'no identifier-shaped token');
  }
});

test('a deletion writes one account_deleted line with the digest, and nothing else', async () => {
  const harness = vaultObject();
  await provision(harness);

  const challenge = await read(await harness.vault.fetch(vaultRequest('/challenge')));
  const proof = await proveAuth(ACCOUNT.proofKey, ACCOUNT.serverId, challenge.body.nonce);
  const session = await read(await harness.vault.fetch(vaultRequest('/login', { proof })));
  const token = session.body.token;

  const second = await read(await harness.vault.fetch(vaultRequest('/challenge')));
  const deletion = await proveAuth(ACCOUNT.proofKey, ACCOUNT.serverId, second.body.nonce);

  const { lines } = await withEvents(() =>
    harness.vault.fetch(
      new Request('https://vault/delete', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ proof: deletion })
      })
    )
  );

  assert.equal(lines.length, 1, 'one line, on the one served request that writes one');
  assert.deepEqual(parsed(lines)[0], {
    event: 'account_deleted',
    route: 'vault',
    account: REF
  });
  assert.equal(serialized(lines[0]).includes(token), false, 'no session token');
  assert.equal(serialized(lines[0]).includes(deletion), false, 'no proof');
  assert.equal(serialized(lines[0]).includes(ACCOUNT.authSecret), false, 'no secret');
  assert.equal(serialized(lines[0]).includes(ACCOUNT.serverId), false, 'the id itself never leaves');
});
