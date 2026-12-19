/**
 * The gate walked through both objects, with no stub in between.
 *
 * `registry.test.mjs` proves the cap and the code list on their own, and
 * `vault-object.test.mjs` proves creation against a Registry that is written by hand. This file
 * puts the real `Registry` behind the real `Vault`, so a code minted by the operator route is the
 * code a creation presents, and the digest the vault computes is the digest the registry stored.
 * That seam is where a code could be minted but never spendable, or spendable twice.
 *
 * The cap is deployment configuration, not a product constant: the number below is a fixture this
 * test sets on its own in-memory registry. Nothing here asserts the value a real deployment runs
 * with, so changing that value never changes this file.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { Registry } from '../src/registry.js';
import { Vault } from '../src/vault.js';
import { hashCode, INVITE_TTL_MS } from '../src/invites.js';
import { deriveAccount, proveAuth } from '../public/crypto.js';
import { WORDLIST } from '../public/wordlist.js';
import { quiet } from './logs.mjs';

/* The vault writes a refusal line through the console; the lines themselves are events.test.mjs. */
quiet();

const FIRST = await deriveAccount(WORDLIST.slice(0, 13).join(' '));
const SECOND = await deriveAccount(WORDLIST.slice(13, 26).join(' '));

/* A fixture, not the deployment's value. Three is enough to see a slot promised, spent and
   returned. */
const FIXTURE_CAP = '3';

function registryStorage() {
  const map = new Map();
  return {
    async get(key) {
      return map.get(key);
    },
    async put(key, value) {
      map.set(key, structuredClone(value));
    },
    raw: map
  };
}

/* The Durable Object storage shape the vault uses, including the one alarm it holds. */
function vaultStorage() {
  const map = new Map();
  const alarms = [];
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
    async list({ prefix = '' } = {}) {
      return new Map(
        [...map]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => [key, structuredClone(value)])
      );
    },
    async setAlarm(at) {
      alarms.splice(0, alarms.length, at);
    },
    async deleteAlarm() {
      alarms.splice(0, alarms.length);
    },
    async deleteAll() {
      map.clear();
    },
    alarms,
    raw: map
  };
}

function jsonRequest(url, body, method = 'POST') {
  return new Request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
}

/**
 * The deployment's shape: one registry that admits by code, and one vault object per account,
 * each reaching the registry the way the Worker binds it.
 */
function deployment({ max = FIXTURE_CAP } = {}) {
  const registryContext = { storage: registryStorage() };
  const registry = new Registry(registryContext, { MAX_ACCOUNTS: max });

  /* One object per account id, and the same object every time it is named: the runtime keeps the
     storage, so a second creation has to meet the first one's account. The object is named by the
     committed 64-hex server id, the only id creation will accept. */
  const vaults = new Map();
  const vaultFor = (account) => {
    if (!vaults.has(account.serverId)) {
      vaults.set(
        account.serverId,
        new Vault(
          { storage: vaultStorage(), id: { name: account.serverId } },
          {
            REGISTRY: {
              idFromName: (name) => ({ name }),
              get: () => ({ fetch: (request) => registry.fetch(request) })
            }
          }
        )
      );
    }
    return vaults.get(account.serverId);
  };

  return { registry, storage: registryContext.storage, vaultFor };
}

/** Ask for the nonce with the account's public proof key, sign it with the Ed25519 proof key,
 *  and present the creation. The committed id is the one the key hashes to, so this is the only
 *  shape a first claim can take. */
async function create(vault, account, invite) {
  const challenge = await vault.fetch(
    jsonRequest('https://vault/account', {
      accountId: account.serverId,
      proofKey: account.proofKeyText
    })
  );
  assert.equal(challenge.status, 428, 'a creation starts with a challenge');

  const { nonce } = await challenge.json();
  const proof = await proveAuth(account.proofKey, account.serverId, nonce);

  const response = await vault.fetch(
    jsonRequest('https://vault/account', {
      accountId: account.serverId,
      proofKey: account.proofKeyText,
      proof,
      ...(invite === undefined ? {} : { invite })
    })
  );
  return { status: response.status, body: await response.json() };
}

async function mint(registry, body = { count: 1 }) {
  const response = await registry.fetch(jsonRequest('https://registry/invites/new', body));
  return { status: response.status, body: await response.json() };
}

test('a minted code opens exactly one account, lives for its configured lifetime, and only its digest is kept', async () => {
  const { registry, storage, vaultFor } = deployment();

  const minted = await mint(registry);
  assert.equal(minted.status, 200);
  assert.equal(minted.body.codes.length, 1);
  assert.equal(
    minted.body.expiresAt - (await storage.get('invites'))[0].createdAt,
    INVITE_TTL_MS,
    'a code lives for the configured invite lifetime'
  );

  const [code] = minted.body.codes;
  const invite = (await storage.get('invites'))[0];
  assert.equal(invite.hash, await hashCode(code), 'the digest the vault will compute is the one stored');
  assert.ok(!JSON.stringify([...storage.raw]).includes(code), 'the code itself is never written down');

  /* A person with no code is refused before anything is created. */
  const uninvited = await create(vaultFor(FIRST), FIRST);
  assert.equal(uninvited.status, 403);
  assert.equal(uninvited.body.error, 'invite_required');

  /* The same code, on the page's own creation request, opens the account and records how. */
  const opened = await create(vaultFor(FIRST), FIRST, code);
  assert.equal(opened.status, 201);
  assert.equal(opened.body.created, true);
  assert.equal((await storage.get('invites'))[0].usedAt !== null, true, 'the code is spent by the creation');

  /* One code, one person: the same code cannot open a second account. */
  const second = await create(vaultFor(SECOND), SECOND, code);
  assert.equal(second.status, 422);
  assert.equal(second.body.error, 'invite_used');

  /* An account that exists is signed in to, never created again, and asked for no code. */
  const again = await create(vaultFor(FIRST), FIRST);
  assert.equal(again.status, 200);
  assert.equal(again.body.created, false);
});

test('the cap promises only the slots it can keep, and a deletion returns one', async () => {
  const { registry, vaultFor } = deployment();

  /* More asked for than the fixture cap can keep: a code is a promise of a slot, so the registry
     hands out only what the cap can honour. */
  const minted = await mint(registry, { count: 99 });
  assert.equal(minted.status, 200);
  assert.equal(minted.body.codes.length, Number(FIXTURE_CAP));
  assert.equal(new Set(minted.body.codes).size, Number(FIXTURE_CAP), 'one code per person');

  const opened = await create(vaultFor(FIRST), FIRST, minted.body.codes[0]);
  assert.equal(opened.status, 201);

  /* The remaining live codes plus the new account fill the cap, so nothing more is promised. */
  const refused = await mint(registry, { count: 1 });
  assert.equal(refused.status, 429);
  assert.equal(refused.body.error, 'no_room_for_codes');

  /* The account leaves, and its slot is free again without a re-deploy. */
  await registry.fetch(jsonRequest('https://registry/release', { accountId: FIRST.serverId }));
  const replaced = await mint(registry, { count: 1 });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.body.codes.length, 1);
});
