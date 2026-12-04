/**
 * /api/usage: the edge drops a malformed or disabled event quietly and forwards only a hash.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/index.js';

const SECRET = 'usage-secret-0123456789abcdefghijklmnop';
const INSTALL = 'abcdefghijklmnopqrstuv';

function harness({ secret = SECRET, capture = [] } = {}) {
  const env = {
    ...(secret === null ? {} : { USAGE_SECRET: secret }),
    ASSETS: { fetch: async () => new Response('app') },
    USAGE: {
      idFromName: (name) => ({ name }),
      get: () => ({
        fetch: async (request) => {
          capture.push(await request.json());
          return new Response(null, { status: 204 });
        }
      })
    }
  };
  return { env, capture };
}

function post(body, env) {
  return worker.fetch(
    new Request('https://bookmarks.332321.xyz/api/usage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }),
    env
  );
}

const EVENT = {
  v: 1,
  event: 'open',
  install: INSTALL,
  app: '0.1.0',
  format: 'argon2id-v1',
  words: 20,
  sync: true,
  platform: 'desktop',
  bucket: '51-200',
  tier: 'detail'
};

test('a valid event is hashed before it reaches the object', async () => {
  const { env, capture } = harness();
  const response = await post(EVENT, env);
  assert.equal(response.status, 204);
  assert.equal(capture.length, 1);
  assert.match(capture[0].id, /^[0-9a-f]{64}$/);
  assert.notEqual(capture[0].id, INSTALL, 'the raw installation id does not cross the boundary');
  assert.equal(capture[0].event, 'open');
  assert.equal(capture[0].tier, 'detail');
  assert.equal(capture[0].country, 'ZZ', 'no country in a test request is unknown, not stored from an address');
  assert.equal(JSON.stringify(capture[0]).includes(INSTALL), false);
});

test('a missing secret makes the endpoint quiet, not an error the page must handle', async () => {
  const { env, capture } = harness({ secret: null });
  const response = await post(EVENT, env);
  assert.equal(response.status, 204);
  assert.equal(capture.length, 0);
});

test('a malformed installation id is not forwarded', async () => {
  const { env, capture } = harness();
  const response = await post({ ...EVENT, install: 'not-an-id' }, env);
  assert.equal(response.status, 204);
  assert.equal(capture.length, 0);
});

test('a non-JSON content type is refused rather than spent', async () => {
  /* text/plain is a CORS-simple request: any page can send one blind. A JSON type needs a
     preflight this route does not answer, so it is the boundary that stops a cross-site post. */
  const { env, capture } = harness();
  const response = await worker.fetch(
    new Request('https://bookmarks.332321.xyz/api/usage', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify(EVENT)
    }),
    env
  );

  assert.equal(response.status, 415);
  assert.equal(capture.length, 0);
});

test('an exact count is forwarded, and a bucket-only event has no exact number', async () => {
  const { env, capture } = harness();
  await post({ ...EVENT, bookmarks: 137 }, env);
  await post({ ...EVENT, install: 'zyxwvutsrqponmlkjihgfe' }, env);
  assert.equal(capture[0].bookmarks, 137);
  assert.equal(capture[1].bookmarks, null);
});
