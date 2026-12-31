/**
 * The account cap.
 *
 * One object holds the set of account ids that exist. Reserving is idempotent, so a retried
 * first sync does not consume a second slot, and the cap is what stands in place of a
 * provisioning token: creation is open, but not unbounded.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { MAX_ACCOUNTS, RELEASED_LIMIT, Registry } from '../src/registry.js';
import { MAX_INVITES, hashCode } from '../src/invites.js';

function storage() {
  const map = new Map();
  return {
    async get(key) {
      return map.get(key);
    },
    async put(key, value) {
      map.set(key, structuredClone(value));
    },
    async delete(key) {
      return map.delete(key);
    },
    raw: map
  };
}

function harness(env = {}) {
  const ctx = { storage: storage() };
  return { registry: new Registry(ctx, env), storage: ctx.storage };
}

function accountId(seed) {
  return String(seed).padStart(22, '0');
}

function reserve(body, path = '/reserve') {
  return new Request(`https://registry${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
}

function release(body) {
  return reserve(body, '/release');
}

/* Admit an account the way the system does: ask first, and mint one code only when the Registry
   says a new id needs one. An id that already exists or a full/unreadable cap returns the first
   answer unchanged. */
async function admit(registry, id) {
  const first = await registry.fetch(reserve({ accountId: id }));
  if (first.status !== 403) return first;
  const body = await first.clone().json().catch(() => null);
  if (body?.error !== 'invite_required') return first;

  const made = await mint(registry);
  if (made.status !== 200) return Response.json(made.body, { status: made.status });
  return registry.fetch(reserve({ accountId: id, inviteHash: await hashCode(made.body.codes[0]) }));
}

/* The question the edge asks before it names a Durable Object: a GET, and an id in the query. */
function exists(account, method = 'GET') {
  return new Request(`https://registry/exists?account=${encodeURIComponent(account ?? '')}`, { method });
}

/* Every key and value the object holds, in one string, so a read can be compared with what
   storage looked like before it. */
function snapshot(map) {
  return JSON.stringify([...map.entries()]);
}

async function json(response) {
  return { status: response.status, body: await response.json() };
}

test('a new account id takes a slot', async () => {
  const { registry } = harness();
  const response = await json(await admit(registry, accountId(1)));

  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.count, 1);
  assert.equal(response.body.max, MAX_ACCOUNTS);
});

test('the same account id reserves once, however often it is presented', async () => {
  const { registry, storage } = harness();

  await admit(registry, accountId(1));
  const again = await json(await admit(registry, accountId(1)));

  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyReserved, true);
  assert.equal(again.body.count, 1);
  assert.deepEqual(storage.raw.get('accounts'), [accountId(1)]);
});

test('an id that is not an account id is refused', async () => {
  const { registry, storage } = harness();

  for (const accountId of ['', 'short', 'A'.repeat(21), 'A'.repeat(23), 'A'.repeat(21) + '!']) {
    const response = await json(await registry.fetch(reserve({ accountId })));
    assert.equal(response.status, 400, accountId);
  }

  assert.equal(storage.raw.has('accounts'), false);
});

/* A sixty-four character id is the one a public key commits to. It is counted exactly like the
   twenty-two character id a phrase hashes to, because the cap counts accounts and not shapes. */
const COMMITTED = 'ab'.repeat(32);

test('a committed id reserves, repeats, exists and releases exactly as a legacy one', async () => {
  const { registry, storage } = harness();

  const first = await json(await admit(registry, COMMITTED));
  assert.equal(first.status, 200);
  assert.equal(first.body.count, 1);

  const again = await json(await admit(registry, COMMITTED));
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyReserved, true);
  assert.equal(again.body.count, 1);
  assert.deepEqual(storage.raw.get('accounts'), [COMMITTED]);

  const known = await json(await registry.fetch(exists(COMMITTED)));
  assert.equal(known.status, 200);
  assert.deepEqual(known.body, { exists: true, room: true });

  const released = await json(await registry.fetch(release({ accountId: COMMITTED })));
  assert.equal(released.status, 200);
  assert.equal(released.body.count, 0, 'the slot is free again');
  assert.deepEqual(storage.raw.get('accounts'), []);
  /* Released, not forgotten: the object's tombstone still has to answer for this id. */
  assert.deepEqual((await json(await registry.fetch(exists(COMMITTED)))).body, {
    exists: true,
    room: true
  });
});

test('a sixty-four character id that is not lowercase hex is refused', async () => {
  const { registry, storage } = harness();

  for (const accountId of ['A'.repeat(64), 'g'.repeat(64), `${'a'.repeat(63)}!`]) {
    const reserveRefused = await json(await registry.fetch(reserve({ accountId })));
    assert.equal(reserveRefused.status, 400, accountId);
    assert.deepEqual(reserveRefused.body, { error: 'invalid' });

    const readRefused = await json(await registry.fetch(exists(accountId)));
    assert.equal(readRefused.status, 400, accountId);
  }

  assert.equal(storage.raw.has('accounts'), false);
});

test('the cap holds, and the account after it is refused', async () => {
  const { registry, storage } = harness();

  for (let at = 0; at < MAX_ACCOUNTS; at += 1) {
    const response = await json(await admit(registry, accountId(at)));
    assert.equal(response.status, 200, `account ${at}`);
  }

  const refused = await json(await admit(registry, accountId(MAX_ACCOUNTS)));
  assert.equal(refused.status, 429);
  assert.equal(refused.body.error, 'full');
  assert.equal(storage.raw.get('accounts').length, MAX_ACCOUNTS);
});

test('a var can lower the cap without a code change', async () => {
  const { registry } = harness({ MAX_ACCOUNTS: '2' });

  assert.equal((await json(await admit(registry, accountId(1)))).status, 200);
  assert.equal((await json(await admit(registry, accountId(2)))).status, 200);

  const refused = await json(await admit(registry, accountId(3)));
  assert.equal(refused.status, 429);
  assert.equal(refused.body.max, 2);
});

test('stats report the count and the cap', async () => {
  const { registry } = harness({ MAX_ACCOUNTS: '3' });
  await admit(registry, accountId(1));

  const response = await registry.fetch(
    new Request('https://registry/stats', { method: 'GET' })
  );
  const body = await response.json();

  assert.deepEqual(body, { count: 1, max: 3 });
});

/* A typo in the cap is a server that does not know how many accounts it may hold. Falling back to
   fifty would answer it by opening more slots than the operator asked for, which is the one
   direction a cap must never move. */
test('a cap that cannot be read refuses a new account instead of falling back', async () => {
  const { registry, storage } = harness({ MAX_ACCOUNTS: '5O' });

  const response = await json(await admit(registry, accountId(1)));

  assert.equal(response.status, 500);
  assert.deepEqual(response.body, { error: 'cap_unreadable' });
  assert.equal(storage.raw.has('accounts'), false);
});

test('a cap written as words refuses rather than opening fifty slots', async () => {
  const { registry, storage } = harness({ MAX_ACCOUNTS: 'none' });

  const response = await json(await admit(registry, accountId(1)));

  assert.equal(response.status, 500);
  assert.deepEqual(response.body, { error: 'cap_unreadable' });
  assert.equal(storage.raw.has('accounts'), false);
});

/* The var is not the stored setting: the operator page writes zero to clear a setting, but a
   deploy that says zero means zero. */
test('zero is a cap, not an absent value', async () => {
  const { registry, storage } = harness({ MAX_ACCOUNTS: '0' });

  const first = await json(await admit(registry, accountId(1)));
  assert.equal(first.status, 429);
  assert.deepEqual(first.body, { error: 'full', max: 0 });

  const second = await json(await admit(registry, accountId(2)));
  assert.equal(second.status, 429);

  assert.equal(storage.raw.has('accounts'), false);
});

test('an absent cap still falls back to the built-in default', async () => {
  const { registry } = harness({});

  const response = await json(await admit(registry, accountId(1)));

  assert.equal(response.status, 200);
  assert.equal(response.body.max, MAX_ACCOUNTS);
});

test('a padded number is still a number', async () => {
  const { registry } = harness({ MAX_ACCOUNTS: ' 2 ' });

  assert.equal((await json(await admit(registry, accountId(1)))).status, 200);
  assert.equal((await json(await admit(registry, accountId(2)))).status, 200);

  const refused = await json(await admit(registry, accountId(3)));
  assert.equal(refused.status, 429);
  assert.equal(refused.body.max, 2);
});

/* Reads stay answerable: the cap is reported as unknown rather than as a number nobody chose, and
   the room hint stays permissive, because a hint that cannot be computed must not refuse. */
test('an unreadable cap leaves the read routes answerable', async () => {
  const { registry } = harness({ MAX_ACCOUNTS: '5O' });

  const stats = await json(await registry.fetch(new Request('https://registry/stats')));
  assert.equal(stats.status, 200);
  assert.deepEqual(stats.body, { count: 0, max: null });

  const settings = await json(await registry.fetch(new Request('https://registry/settings')));
  assert.equal(settings.status, 200);
  assert.equal(settings.body.max, null);

  const room = await json(await registry.fetch(exists(accountId(1))));
  assert.equal(room.status, 200);
  assert.deepEqual(room.body, { exists: false, room: true });
});

test('a stored cap that cannot be read is refused the same way', async () => {
  const { registry, storage } = harness();
  await storage.put('settings', { maxAccounts: 'soon' });

  const response = await json(await admit(registry, accountId(1)));

  assert.equal(response.status, 500);
  assert.deepEqual(response.body, { error: 'cap_unreadable' });
  assert.equal(storage.raw.has('accounts'), false);
});

test('an unknown route is a 404', async () => {
  const { registry } = harness();
  const response = await registry.fetch(new Request('https://registry/nothing'));
  assert.equal(response.status, 404);
});

test('releasing a slot lets another account take it', async () => {
  const { registry } = harness({ MAX_ACCOUNTS: '1' });

  await admit(registry, accountId(1));
  const refused = await json(await admit(registry, accountId(2)));
  assert.equal(refused.status, 429);

  const released = await json(await registry.fetch(release({ accountId: accountId(1) })));
  assert.equal(released.status, 200);
  assert.equal(released.body.count, 0);

  const accepted = await json(await admit(registry, accountId(2)));
  assert.equal(accepted.status, 200);
});

test('releasing an unknown id is harmless, an invalid one is refused', async () => {
  const { registry } = harness();

  const unknown = await json(await registry.fetch(release({ accountId: accountId(9) })));
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.count, 0);

  const invalid = await json(await registry.fetch(release({ accountId: 'short' })));
  assert.equal(invalid.status, 400);
});

/* A body is not typed. A one-element array stringifies to a valid id, so a check made with
   `ACCOUNT_ID.test(value ?? '')` accepts it and stores the array: the entry then never matches a
   plain string id, so the slot it takes can never be counted out or released. */
test('a reserve naming an account id in an array is refused and takes no slot', async () => {
  const { registry, storage } = harness();

  const response = await json(await registry.fetch(reserve({ accountId: [accountId(1)] })));

  assert.equal(response.status, 400);
  assert.deepEqual(response.body, { error: 'invalid' });
  assert.equal(storage.raw.has('accounts'), false);
});

test('a release naming an account id in an array is refused and frees nothing', async () => {
  const { registry, storage } = harness();

  await admit(registry, accountId(1));
  const response = await json(await registry.fetch(release({ accountId: [accountId(1)] })));

  assert.equal(response.status, 400);
  assert.deepEqual(storage.raw.get('accounts'), [accountId(1)]);
});

test('a plain string id still reserves and releases normally', async () => {
  const { registry, storage } = harness();

  const reserved = await json(await admit(registry, accountId(1)));
  assert.equal(reserved.status, 200);
  assert.deepEqual(storage.raw.get('accounts'), [accountId(1)]);

  const released = await json(await registry.fetch(release({ accountId: accountId(1) })));
  assert.equal(released.status, 200);
  assert.equal(released.body.count, 0);
  assert.deepEqual(storage.raw.get('accounts'), []);
});

test('an oversized reserve body is refused', async () => {
  const { registry, storage } = harness();
  const response = await registry.fetch(
    new Request('https://registry/reserve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'a'.repeat(5000)
    })
  );

  assert.equal(response.status, 413);
  assert.equal(storage.raw.has('accounts'), false);
});

test('the admin list reports the ids the cap is counted from', async () => {
  const { registry } = harness({ MAX_ACCOUNTS: '3' });
  for (const seed of [1, 2, 3]) {
    await admit(registry, accountId(seed));
  }

  const response = await registry.fetch(
    new Request('https://registry/admin-list', { method: 'GET' })
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(body, {
    ids: [accountId(1), accountId(2), accountId(3)],
    count: 3,
    max: 3
  });
});

test('the admin list is a GET route, starts empty and answers a POST with 404', async () => {
  const { registry } = harness();

  const empty = await registry.fetch(new Request('https://registry/admin-list', { method: 'GET' }));
  assert.deepEqual(await empty.json(), { ids: [], count: 0, max: MAX_ACCOUNTS });

  const posted = await registry.fetch(
    new Request('https://registry/admin-list', { method: 'POST' })
  );
  assert.equal(posted.status, 404);
});

/* ---- invite codes ---------------------------------------------------------------------------------------- */

function operator(body, path) {
  return new Request(`https://registry${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {})
  });
}

async function mint(registry, body = { count: 1 }) {
  return json(await registry.fetch(operator(body, '/invites/new')));
}

async function spend(registry, code) {
  const { hashCode } = await import('../src/invites.js');
  return json(await registry.fetch(reserve({ accountId: accountId(9), inviteHash: await hashCode(code) })));
}

test('a code is a long, unambiguous string with a digest kept in its place', async () => {
  const { newCode, hashCode, normaliseCode, CODE_CHARS } = await import('../src/invites.js');

  const code = newCode();
  const bare = normaliseCode(code);
  assert.equal(bare.length, CODE_CHARS, 'fifty-one characters of Crockford base32');
  assert.match(bare, /^[0-9A-HJKMNP-TV-Z]{51}$/, 'no I, L, O or U');
  assert.notEqual(newCode(), code, 'two codes are not the same code');

  const digest = await hashCode(code);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(await hashCode(code.toLowerCase().replace(/-/g, '')), digest, 'case and dashes do not matter');
});

test('a code is needed to create an account, and nothing else changes', async () => {
  const { registry } = harness();

  const refused = await json(await registry.fetch(reserve({ accountId: accountId(1) })));
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error, 'invite_required');

  const fresh = await mint(registry);
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.codes.length, 1);

  const spent = await spend(registry, fresh.body.codes[0]);
  assert.equal(spent.status, 200);
  assert.equal(spent.body.ok, true);

  /* The same code again is the same slot asked for twice. */
  const twice = await json(
    await registry.fetch(
      reserve({ accountId: accountId(2), inviteHash: (await import('../src/invites.js')).hashCode(fresh.body.codes[0]) ? await (await import('../src/invites.js')).hashCode(fresh.body.codes[0]) : '' })
    )
  );
  assert.equal(twice.status, 422);
  assert.equal(twice.body.error, 'invite_used');
});

test('a code that has expired is refused, and one that was never minted cannot be guessed', async () => {
  const { registry } = harness();
  const minted = await mint(registry, { count: 1, days: 1 });

  const stored = await registry.storage.get('invites');
  await registry.storage.put(
    'invites',
    stored.map((entry) => ({ ...entry, expiresAt: Date.now() - 1 }))
  );

  const expired = await spend(registry, minted.body.codes[0]);
  assert.equal(expired.status, 410);
  assert.equal(expired.body.error, 'invite_expired');

  const invented = await json(await registry.fetch(reserve({ accountId: accountId(3), inviteHash: 'ab'.repeat(32) })));
  assert.equal(invented.status, 403);
});

test('an account that already exists is never asked for a code', async () => {
  const { registry } = harness();
  const minted = await mint(registry);
  assert.equal((await spend(registry, minted.body.codes[0])).status, 200);

  /* Same account, no code: this is a retried first sync, or the same phrase on another device. */
  const again = await json(await admit(registry, accountId(9)));
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyReserved, true);
});

test('the server will not hand out more codes than there are slots', async () => {
  const { registry } = harness({ MAX_ACCOUNTS: '2' });

  const first = await mint(registry, { count: 5 });
  assert.equal(first.body.codes.length, 2, 'two slots, two codes');

  const second = await mint(registry, { count: 1 });
  assert.equal(second.status, 429);
  assert.equal(second.body.error, 'no_room_for_codes');

  /* Spending one code makes an account of it, and the other code is still a promise: still nothing to give. */
  await spend(registry, first.body.codes[0]);
  assert.equal((await mint(registry, { count: 1 })).status, 429, 'an account and a code fill two slots');

  /* Raise the cap and there is room again: the count is recounted from the accounts and the codes, not remembered. */
  await registry.fetch(operator({ maxAccounts: 3 }, '/settings'));
  const third = await mint(registry, { count: 2 });
  assert.equal(third.status, 200);
  assert.equal(third.body.codes.length, 1, 'one free slot, one code');
});

test('the cap can be set from the operator side, and lowering it deletes nothing', async () => {
  const { registry } = harness({ MAX_ACCOUNTS: '1' });
  assert.equal((await json(await admit(registry, accountId(1)))).status, 200);
  assert.equal((await json(await admit(registry, accountId(2)))).status, 429);

  const raised = await json(await registry.fetch(operator({ maxAccounts: 3 }, '/settings')));
  assert.equal(raised.status, 200);
  assert.equal(raised.body.max, 3);
  assert.equal((await json(await admit(registry, accountId(2)))).status, 200);

  const lowered = await json(await registry.fetch(operator({ maxAccounts: 1 }, '/settings')));
  assert.equal(lowered.body.max, 1);
  assert.equal(lowered.body.accounts, 2, 'the accounts that exist keep existing');

  const list = await json(await registry.fetch(new Request('https://registry/admin-list')));
  assert.equal(list.body.ids.length, 2, 'and none was deleted');
});

/* The stored cap outranks the deploy, so the write is the one that decides how many accounts this
   server holds. It therefore reads a cap exactly as the reader does — a whole decimal number, and
   nothing else — because `Number()` would take "1e3" as a thousand, `true` as one and `[18]` as
   eighteen, each a cap the operator never typed and did not mean. A write nothing can be read from
   leaves the stored setting alone rather than falling back to a deploy value it never saw. */
test('the cap the operator page writes is a whole number, and nothing else', async () => {
  const { registry, storage } = harness({ MAX_ACCOUNTS: '16' });

  for (const refused of ['1e3', '18.0', '18 accounts', '5O', true, false, [18], { at: 18 }, 2.5, -1, 5001, '', '   ', null, undefined]) {
    const answer = await json(await registry.fetch(operator({ maxAccounts: refused }, '/settings')));
    assert.equal(answer.status, 400, `refused ${JSON.stringify(refused)}`);
    assert.equal(answer.body.error, 'invalid');
    assert.equal(storage.raw.has('settings'), false, `wrote nothing for ${JSON.stringify(refused)}`);
    assert.equal(await registry.max(), 16, 'and the deploy still states the cap');
  }

  /* A form posts text and a page posts a number: both name the same cap, and surrounding
     whitespace changes nothing on the way in either. */
  const text = await json(await registry.fetch(operator({ maxAccounts: ' 18 ' }, '/settings')));
  assert.equal(text.status, 200);
  assert.equal(text.body.max, 18);

  const number = await json(await registry.fetch(operator({ maxAccounts: 20 }, '/settings')));
  assert.equal(number.status, 200);
  assert.equal(number.body.max, 20);

  /* Zero is the documented way to clear the setting, and it falls back to the deploy. */
  const cleared = await json(await registry.fetch(operator({ maxAccounts: 0 }, '/settings')));
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.max, 16);
  assert.equal(storage.raw.get('settings')?.maxAccounts, undefined);
});

/* A code is a promise of a slot, and a lower cap cannot take the promise back — only a revocation
   can. So the answer to the write says how many live codes the new cap can still keep, and how many
   promises stand past it, which is the check an operator sizing the cap has to make. */
test('setting the cap says how many live codes it can still keep', async () => {
  const { registry } = harness({ MAX_ACCOUNTS: '10' });

  const minted = await mint(registry, { count: 4 });
  assert.equal(minted.body.codes.length, 4);
  await spend(registry, minted.body.codes[0]);

  const tight = await json(await registry.fetch(operator({ maxAccounts: 2 }, '/settings')));
  assert.equal(tight.status, 200);
  assert.equal(tight.body.max, 2);
  assert.equal(tight.body.accounts, 1);
  assert.equal(tight.body.live, 3);
  assert.equal(tight.body.kept, 1, 'one free slot stands behind one of the three codes');
  assert.equal(tight.body.over, 2, 'one account and three codes against a cap of two');

  const roomy = await json(await registry.fetch(operator({ maxAccounts: 6 }, '/settings')));
  assert.equal(roomy.body.kept, 3, 'every live code fits again');
  assert.equal(roomy.body.over, 0);
});

/* A cap nobody can state is not a number to compare anything against, so the counts are unknown
   rather than zero — an answer of zero would read as "nothing to revoke". */
test('a cap that cannot be read leaves the counts unknown, not zero', async () => {
  const { registry } = harness({ MAX_ACCOUNTS: '5O' });
  const minted = await mint(registry, { count: 1 });
  assert.equal(minted.status, 500, 'a code is a promise, and this server cannot promise');

  const cleared = await json(await registry.fetch(operator({ maxAccounts: 0 }, '/settings')));
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.max, null);
  assert.equal(cleared.body.kept, null);
  assert.equal(cleared.body.over, null);
});

test('the settings read carries the cap and no second admission flag', async () => {
  const { registry } = harness({ MAX_ACCOUNTS: '3' });
  const body = await json(await registry.fetch(new Request('https://registry/settings')));
  assert.equal(body.status, 200);
  assert.equal(body.body.max, 3);
  assert.equal('invitesRequired' in body.body, false);
});

test('the default cloud limit is stored and handed to the next admitted account', async () => {
  const { registry } = harness();
  const saved = await json(await registry.fetch(operator({ maxAccounts: 5, defaultCapChars: 250_000 }, '/settings')));
  assert.equal(saved.status, 200);
  assert.equal(saved.body.defaultCapChars, 250_000);

  const made = await mint(registry);
  const reserved = await json(
    await registry.fetch(reserve({ accountId: accountId(1), inviteHash: await hashCode(made.body.codes[0]) }))
  );
  assert.equal(reserved.status, 200);
  assert.equal(reserved.body.capChars, 250_000);

  const read = await json(await registry.fetch(new Request('https://registry/settings')));
  assert.equal(read.body.defaultCapChars, 250_000);
  assert.equal(read.body.settings.defaultCapChars, 250_000);

  const invalid = await registry.fetch(operator({ maxAccounts: 5, defaultCapChars: 5 }, '/settings'));
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: 'invalid_cap' });
});

test('operator actions are recorded newest-first and the list stays bounded', async () => {
  const { registry, storage } = harness();

  const first = await json(await registry.fetch(operator({
    action: 'disable_account', by: 'operator', target: 'abcdef', detail: 'spam'
  }, '/audit')));
  assert.equal(first.status, 200);
  assert.equal(first.body.entry.action, 'disable_account');
  assert.equal(first.body.entry.target, 'abcdef');

  await registry.fetch(operator({ action: 'set_cap', by: 'operator', target: 'cap', detail: '25' }, '/audit'));

  const listed = await json(await registry.fetch(new Request('https://registry/audit?limit=1')));
  assert.equal(listed.body.entries.length, 1);
  assert.equal(listed.body.entries[0].action, 'set_cap', 'the newest line is first');

  const invalid = await registry.fetch(operator({ action: '<b>drop</b>', by: 'operator' }, '/audit'));
  assert.equal(invalid.status, 400, 'an action is a name, not markup');

  for (let index = 0; index < 205; index += 1) {
    await registry.fetch(operator({ action: 'enable_account', by: 'operator', target: 'abcdef' }, '/audit'));
  }
  const bounded = await json(await registry.fetch(new Request('https://registry/audit?limit=100')));
  assert.equal(bounded.body.entries.length, 100, 'the read is capped at a hundred');

  const all = await json(await registry.fetch(new Request('https://registry/audit?limit=1000')));
  assert.equal(all.body.entries.length, 100);
  assert.equal(all.body.entries[0].target, 'abcdef');
  assert.equal(storage.raw.get('audit').length, 200, 'the stored list is bounded');
});

test('a revoked code is gone, and a spent one cannot be revoked', async () => {
  const { registry } = harness();
  const minted = await mint(registry, { count: 2 });
  const [first, second] = minted.body.codes;

  const listed = await json(await registry.fetch(new Request('https://registry/invites')));
  assert.equal(listed.body.invites.length, 2);
  assert.equal(listed.body.invites[0].id.length, 8, 'named by a digest prefix, not by the code');

  const revoked = await json(
    await registry.fetch(operator({ id: listed.body.invites[0].id }, '/invites/revoke'))
  );
  assert.equal(revoked.body.revoked, 1);

  assert.equal((await spend(registry, first)).status, 403, 'the revoked code opens nothing');
  assert.equal((await spend(registry, second)).status, 200, 'the other one still does');

  const afterUse = await json(
    await registry.fetch(operator({ id: listed.body.invites[1].id }, '/invites/revoke'))
  );
  assert.equal(afterUse.status, 404, 'a spent code is not a code that can be revoked');
});

test('releasing an account frees its slot and stops the spent code naming it', async () => {
  const { registry } = harness({ MAX_ACCOUNTS: '1' });
  const minted = await mint(registry);
  assert.equal((await spend(registry, minted.body.codes[0])).status, 200);

  const before = await registry.storage.get('invites');
  assert.equal(before[0].accountId, accountId(9));

  const released = await json(await registry.fetch(release({ accountId: accountId(9) })));
  assert.equal(released.status, 200);
  assert.equal(released.body.count, 0, 'the slot is free again');

  const after = await registry.storage.get('invites');
  assert.equal(after[0].accountId, undefined, 'the code no longer names a deleted account');
  assert.equal(typeof after[0].usedAt, 'number', 'the code stays spent');

  /* The same code is still refused, and the free slot takes a new account. */
  const { hashCode } = await import('../src/invites.js');
  const refused = await json(
    await registry.fetch(
      reserve({ accountId: accountId(2), inviteHash: await hashCode(minted.body.codes[0]) })
    )
  );
  assert.equal(refused.status, 422);

  const fresh = await mint(registry);
  assert.equal(fresh.status, 200);
  assert.equal((await spend(registry, fresh.body.codes[0])).status, 200);
});

test('an id that was reserved exists, and one that was only well formed does not', async () => {
  const { registry } = harness();
  await admit(registry, accountId(1));

  const known = await json(await registry.fetch(exists(accountId(1))));
  assert.equal(known.status, 200);
  assert.deepEqual(known.body, { exists: true, room: true });

  const unknown = await json(await registry.fetch(exists(accountId(2))));
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.body, { exists: false, room: true });
});

test('the read says there is no room once the accounts fill the cap', async () => {
  const { registry } = harness({ MAX_ACCOUNTS: '1' });
  await admit(registry, accountId(1));

  /* Both answers: the account that is there is still there, and nothing more will be made. */
  assert.deepEqual((await json(await registry.fetch(exists(accountId(1))))).body, {
    exists: true,
    room: false
  });
  assert.deepEqual((await json(await registry.fetch(exists(accountId(2))))).body, {
    exists: false,
    room: false
  });
});

test('the read writes nothing, whatever it is asked', async () => {
  const { registry, storage } = harness({ MAX_ACCOUNTS: '1' });
  await admit(registry, accountId(1));

  const before = snapshot(storage.raw);
  await registry.fetch(exists(accountId(1)));
  await registry.fetch(exists(accountId(2)));
  await registry.fetch(exists('not-an-id'));

  assert.equal(snapshot(storage.raw), before, 'a question is not a change');
});

test('the read is a GET, and any other verb is not a route', async () => {
  const { registry, storage } = harness();
  await admit(registry, accountId(1));
  const before = snapshot(storage.raw);

  for (const method of ['POST', 'PUT', 'DELETE']) {
    const response = await json(await registry.fetch(exists(accountId(1), method)));
    assert.equal(response.status, 404, method);
    assert.deepEqual(response.body, { error: 'not_found' });
  }

  assert.equal(snapshot(storage.raw), before);
});

test('the read refuses an id that is not an account id', async () => {
  const { registry, storage } = harness();
  const before = snapshot(storage.raw);

  for (const candidate of ['', 'short', 'A'.repeat(21), 'A'.repeat(23), `${'A'.repeat(21)}!`]) {
    const response = await json(await registry.fetch(exists(candidate)));
    assert.equal(response.status, 400, candidate);
    assert.deepEqual(response.body, { error: 'invalid' });
  }

  assert.equal(snapshot(storage.raw), before);
});

test('a released id still exists, so its tombstone can answer, and its slot is free', async () => {
  const { registry } = harness({ MAX_ACCOUNTS: '1' });
  await admit(registry, accountId(1));
  assert.equal((await json(await registry.fetch(exists(accountId(1))))).body.room, false);

  const released = await json(await registry.fetch(release({ accountId: accountId(1) })));
  assert.equal(released.status, 200);
  assert.equal(released.body.count, 0, 'the slot is free again');

  /* The object keeps a tombstone and answers 410; that answer is only reachable if the id is not
     refused as unknown at the edge. */
  assert.deepEqual((await json(await registry.fetch(exists(accountId(1))))).body, {
    exists: true,
    room: true
  });

  const stats = await json(await registry.fetch(new Request('https://registry/stats')));
  assert.equal(stats.body.count, 0, 'and the deleted account is not counted against the cap');
});

test('the released ids are bounded, and the oldest is forgotten first', async () => {
  const { registry, storage } = harness();

  /* One more deletion than the list can hold. An id need not have had a slot to be remembered: a
     release is the statement that the id was here. */
  for (let index = 0; index <= RELEASED_LIMIT; index += 1) {
    assert.equal((await json(await registry.fetch(release({ accountId: accountId(index) })))).status, 200);
  }

  const kept = await registry.storage.get('released');
  assert.equal(kept.length, RELEASED_LIMIT, 'the list stays bounded');
  assert.equal(kept.at(-1), accountId(RELEASED_LIMIT), 'newest kept');

  assert.equal((await json(await registry.fetch(exists(accountId(0))))).body.exists, false, 'oldest fell out');
  assert.equal((await json(await registry.fetch(exists(accountId(1))))).body.exists, true);
  assert.equal(storage.raw.get('released').length, RELEASED_LIMIT);
});


test('a full list of spent codes does not throw away the code just minted', async () => {
  const { registry, storage } = harness();

  /* The list is already at its bound with codes that were all spent: the next mint has to drop one of them, never the
     promise it is about to hand back. The old order sorted live codes first and sliced from the front, so the new code
     was the first thing to fall. */
  const spent = Array.from({ length: MAX_INVITES }, (_, index) => ({
    hash: String(index).padStart(64, '0'),
    createdAt: 1_000 + index,
    expiresAt: Date.now() + 86_400_000,
    usedAt: 2_000
  }));
  await storage.put('invites', spent);

  const fresh = await mint(registry);
  assert.equal(fresh.status, 200);
  const digest = await hashCode(fresh.body.codes[0]);
  const kept = await storage.get('invites');
  assert.equal(kept.length, MAX_INVITES, 'the list stays bounded');
  assert.ok(kept.some((entry) => entry.hash === digest), 'the minted code is in the list');

  /* And it opens a slot, which is the promise the answer made. */
  const reserved = await json(
    await registry.fetch(reserve({ accountId: accountId(3), inviteHash: digest }))
  );
  assert.equal(reserved.status, 200);
});

test('a local server admits an account without a code, and records how it came in', async () => {
  const { registry } = harness();

  const local = await json(await registry.fetch(reserve({ accountId: accountId(7), local: true })));
  assert.equal(local.status, 200);
  assert.equal(local.body.ok, true);
  assert.equal(local.body.via, 'local');
  assert.equal(local.body.count, 1);

  /* The same id again is the same slot, not a second one. */
  const again = await json(await registry.fetch(reserve({ accountId: accountId(7), local: true })));
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyReserved, true);

  /* A public request is untouched: no code, no account. */
  const publicOne = await json(await registry.fetch(reserve({ accountId: accountId(8) })));
  assert.equal(publicOne.status, 403);
  assert.equal(publicOne.body.error, 'invite_required');
});

test('a local admission still meets the cap', async () => {
  const { registry } = harness({ MAX_ACCOUNTS: 1 });

  const first = await json(await registry.fetch(reserve({ accountId: accountId(1), local: true })));
  assert.equal(first.status, 200);

  const second = await json(await registry.fetch(reserve({ accountId: accountId(2), local: true })));
  assert.equal(second.status, 429);
  assert.equal(second.body.error, 'full');
});
