/**
 * Bookmarks — the account cap.
 *
 * One instance of this class exists. It holds the set of account ids that have been created and
 * refuses a new one once the cap is reached, so opening creation to everyone cannot turn this
 * Worker into unbounded free storage.
 *
 * Reserving is idempotent: the same account id can be presented again by a retried first sync
 * without consuming a second slot. This is the same job `Registry` does for splitter's rooms.
 */

import { MAX_CODES_PER_CALL, MAX_INVITES, INVITE_TTL_MS, hashCode, newCode, shortHash } from './invites.js';
import { DEFAULT_CAP_CHARS, validCap } from './caps.js';

/* The two shapes an account id may have, told apart by length alone: 22 case-sensitive base64url
   characters is the id a phrase hashed to before an account could be created from a key, and 64
   lowercase hex is the id a public key hashes to now. The cap counts both. */
const ACCOUNT_ID = /^(?:[A-Za-z0-9_-]{22}|[0-9a-f]{64})$/;
const DAY_MS = 86_400_000;

/* A request body is not typed, so a value that merely stringifies to an id is not one: an array
   holding an id passes `ACCOUNT_ID.test(String(value))` and would then be stored as an array,
   where every later comparison against a plain string id fails. */
function isAccountId(value) {
  return typeof value === 'string' && ACCOUNT_ID.test(value);
}

/* A var of the same name can override this without a code change. */
export const MAX_ACCOUNTS = 50;

/* A cap is written as a whole decimal number and nothing else. `Number()` would read "5.5" as five
   and a half, "1e3" as a thousand, and "" as zero, and every one of those is a value an operator
   did not mean. Surrounding whitespace is the one thing tolerated, because a config file may
   carry it and it changes nothing. */
const CAP_TEXT = /^[0-9]+$/;

/**
 * What one source says about the cap, before the next source is consulted.
 *
 * `absent` — nothing was written here, so the next source applies.
 * `max` — the number the source states, zero included: taking no new accounts is a real cap.
 * `unreadable` — something was written and it is not a whole number. That is a configuration
 * error to report, never a value to skip, round, or replace by a larger default.
 */
export function readCap(value) {
  if (value === undefined || value === null) return { absent: true };
  /* A var and a request body are both untyped at the boundary, and `String()` would make an array
     holding a number read as that number, so a source that is neither a string nor a number is
     unreadable rather than coerced. */
  if (typeof value !== 'string' && typeof value !== 'number') return { unreadable: true };
  const text = String(value).trim();
  if (text === '') return { absent: true };
  if (!CAP_TEXT.test(text)) return { unreadable: true };
  const max = Number(text);
  return Number.isSafeInteger(max) ? { max } : { unreadable: true };
}

/* How many released ids are remembered. A deleted id keeps a tombstone in its object and must keep
   answering `410 account_deleted` instead of `404 no_account`, so the edge needs to know the id was
   here even though its slot is gone. The list is bounded: past this many deletions the oldest id
   falls out and degrades to `no_account`, which a client already reads as "create it". */
export const RELEASED_LIMIT = 256;

/* Operator actions are kept as a bounded list beside the accounts: enough to answer "who disabled
   this, and when", without turning the registry into an unbounded log. */
export const AUDIT_LIMIT = 200;

const AUDIT_ACTION = /^[a-z][a-z0-9_]{0,31}$/;
const MAX_BODY = 4 * 1024;

async function readJson(request, max = MAX_BODY) {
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

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

export class Registry {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.env = env;
  }

  /**
   * Which source states the cap, and what it says.
   *
   * The operator's page outranks the deploy, and the deploy outranks the built-in default. A
   * stored zero is how the page clears the setting (see `saveSettings`), so it means "no setting"
   * and the next source applies; a zero in the var is a cap like any other. An unreadable source
   * stops the search: it is the answer, and the only answer, until someone fixes it.
   */
  async resolveCap() {
    const stored = readCap((await this.settings()).maxAccounts);
    if (stored.unreadable) return stored;
    if (!stored.absent && stored.max !== 0) return stored;

    const configured = readCap(this.env?.MAX_ACCOUNTS);
    if (configured.unreadable || !configured.absent) return configured;

    return { max: MAX_ACCOUNTS };
  }

  /**
   * The number of accounts this server will hold.
   *
   * The operator's page can set it, and a set value outranks the deploy: raising a cap should not need a deploy, and
   * lowering it never deletes an account that already exists — it only stops the next one.
   *
   * `null` when the configured cap cannot be read. That is not a cap of zero and not a cap of
   * fifty: it is a server that does not know how many accounts it may hold, and `reserve` refuses
   * rather than guessing. Read routes report the null instead of failing.
   */
  async max() {
    const cap = await this.resolveCap();
    return cap.unreadable ? null : cap.max;
  }

  async settings() {
    return (await this.storage.get('settings')) ?? {};
  }

  async invites() {
    return (await this.storage.get('invites')) ?? [];
  }

  /** The cap a new account receives: the operator's stored default or the built-in one. */
  async defaultCap() {
    const stored = (await this.settings()).defaultCapChars;
    return validCap(stored) ? stored : DEFAULT_CAP_CHARS;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/reserve' && request.method === 'POST') return this.reserve(request);
    /* Read-only, and reachable by GET alone: the edge asks this before it names a Durable Object,
       because naming one creates it. Any other verb falls through to `not_found`, like every route
       here that is not a write. */
    if (path === '/exists' && request.method === 'GET') return this.exists(url);
    if (path === '/invites' && request.method === 'GET') return this.listInvites();
    if (path === '/invites/new' && request.method === 'POST') return this.createInvites(request);
    if (path === '/invites/revoke' && request.method === 'POST') return this.revokeInvite(request);
    if (path === '/settings' && request.method === 'GET') {
      return json({ settings: await this.settings(), max: await this.max(), defaultCapChars: await this.defaultCap() });
    }
    if (path === '/settings' && request.method === 'POST') return this.saveSettings(request);
    if (path === '/audit' && request.method === 'GET') return this.listAudit(url);
    if (path === '/audit' && request.method === 'POST') return this.recordAudit(request);
    if (path === '/release' && request.method === 'POST') return this.release(request);
    /* Operator route: the ids the cap is counted from, for a Worker bound to this object. */
    if (path === '/admin-list' && request.method === 'GET') {
      const accounts = (await this.storage.get('accounts')) ?? [];
      return json({ ids: accounts.slice(), count: accounts.length, max: await this.max() });
    }
    if (path === '/stats' && request.method === 'GET') {
      const accounts = (await this.storage.get('accounts')) ?? [];
      return json({ count: accounts.length, max: await this.max() });
    }

    return json({ error: 'not_found' }, 404);
  }

  /**
   * Whether an id names an account, and whether there is room for another one.
   *
   * The Worker asks this before it asks the runtime for a Durable Object, because getting that
   * object by name creates and stores it: without this question any well-formed id would mint
   * storage whether or not an account ever existed under it. A released id still answers true —
   * its object holds a tombstone and answers `410 account_deleted`, and a 404 here would turn that
   * documented answer into "never existed". `room` is counted over live accounts only, so a
   * deletion really does free its slot.
   *
   * Nothing is written here. This route is asked by the edge on every account path, and a read that
   * spent an invite or touched the clock would turn a question into a change.
   */
  async exists(url) {
    const accountId = url.searchParams.get('account') ?? '';
    if (!ACCOUNT_ID.test(accountId)) return json({ error: 'invalid' }, 400);

    const accounts = (await this.storage.get('accounts')) ?? [];
    const released = (await this.storage.get('released')) ?? [];
    const cap = await this.resolveCap();

    /* `room: false` is what the edge turns into a refusal without asking the object (src/index.js),
       so an unreadable cap must not answer it: the question cannot be computed here, and a hint
       that cannot be computed must not refuse. */
    const exists = accounts.includes(accountId) || released.includes(accountId);
    return json({
      exists,
      room: cap.unreadable ? true : accounts.length < cap.max
    });
  }

  async reserve(request) {
    const body = await readJson(request);
    if (body.tooLarge) return json({ error: 'too_large' }, 413);

    const accountId = body.value?.accountId;

    if (!isAccountId(accountId)) return json({ error: 'invalid' }, 400);

    const accounts = (await this.storage.get('accounts')) ?? [];
    if (accounts.includes(accountId)) {
      return json({ ok: true, alreadyReserved: true, count: accounts.length, max: await this.max() });
    }

    /* A cap that cannot be read is refused as its own state: it is not a full server, and telling
       the person it is would answer a typo with "come back when a slot frees". Nothing is written
       and no slot is promised. */
    const cap = await this.resolveCap();
    if (cap.unreadable) return json({ error: 'cap_unreadable' }, 500);

    /* The cap is counted over accounts only: a code already handed out is a promise of a slot, which is why the
       generator will not promise more of them than there are slots (see `/invites/new`). */
    if (accounts.length >= cap.max) {
      return json({ error: 'full', max: cap.max }, 429);
    }

    /* A server started for this machine admits its own loopback request without a code: the
       person is the operator, the vault is on their disk, and an invite would be a second copy of
       the same trust. The cap above still holds, and the admission is recorded so the operator
       view can tell it apart. */
    if (body.value?.local === true) {
      accounts.push(accountId);
      await this.storage.put('accounts', accounts);
      return json({
        ok: true,
        via: 'local',
        count: accounts.length,
        max: await this.max(),
        capChars: await this.defaultCap()
      });
    }

    /* A new account is admitted by a code. The code is spent in the same object that owns
       the list, so two creations cannot use it, and the answer records how the account came in.
       An account that already exists was answered above and is never asked for a code again. */
    const hash = typeof body.value?.inviteHash === 'string' ? body.value.inviteHash : '';
    const invites = await this.invites();
    const at = hash === '' ? -1 : invites.findIndex((entry) => entry.hash === hash);

    if (at === -1) return json({ error: 'invite_required' }, 403);

    const invite = invites[at];
    if (invite.usedAt) return json({ error: 'invite_used' }, 422);
    if (invite.expiresAt <= Date.now()) return json({ error: 'invite_expired' }, 410);

    invites[at] = { ...invite, usedAt: Date.now(), accountId };
    await this.storage.put('invites', invites);

    accounts.push(accountId);
    await this.storage.put('accounts', accounts);
    return json({
      ok: true,
      via: 'invite',
      count: accounts.length,
      max: await this.max(),
      capChars: await this.defaultCap()
    });
  }

  /**
   * Free a slot when its account is deleted. Unknown ids are a no-op, so a retried deletion is
   * harmless.
   */
  async audit() {
    return (await this.storage.get('audit')) ?? [];
  }

  /**
   * Append one operator action. The page names an account by its fingerprint and a code by its
   * digest prefix, so the log can be read without carrying a full account id.
   *
   * A failed append is not worth failing the action that succeeded; the admin Worker treats a
   * refusal here as a missing line, not as an undone change.
   */
  async recordAudit(request) {
    const body = await readJson(request);
    if (body.tooLarge) return json({ error: 'too_large' }, 413);
    if (body.invalid) return json({ error: 'invalid' }, 400);

    const action = String(body.value?.action ?? '');
    if (!AUDIT_ACTION.test(action)) return json({ error: 'invalid' }, 400);
    const by = String(body.value?.by ?? '').trim().slice(0, 64);
    const target = String(body.value?.target ?? '').trim().slice(0, 80);
    const detail = String(body.value?.detail ?? '').trim().slice(0, 200);

    const entry = { at: Date.now(), action, by, target, detail };
    const entries = await this.audit();
    entries.push(entry);
    await this.storage.put('audit', entries.slice(-AUDIT_LIMIT));
    return json({ ok: true, entry });
  }

  async listAudit(url) {
    const asked = Number(url.searchParams.get('limit'));
    const limit = Number.isInteger(asked) && asked > 0 ? Math.min(asked, 100) : 20;
    const entries = await this.audit();
    return json({ entries: entries.slice(-limit).reverse() });
  }

  /**
   * The cap, set from the operator's page.
   *
   * It never deletes anything: an account that exists keeps existing, and a lower cap only refuses the next one.
   * Codes already handed out are promises of slots, so the page is told how many of them the new cap can still keep.
   */
  async saveSettings(request) {
    const body = await readJson(request);
    if (body.tooLarge) return json({ error: 'too_large' }, 413);

    /* This write outranks the deploy, so the value is read exactly as `resolveCap` reads a stored
       cap: a whole decimal number, with zero meaning "cleared". `Number()` would take "1e3" as a
       thousand, `true` as one and `[18]` as eighteen, and each of those would set a cap the
       operator never typed. A body with no readable value is refused rather than read as
       "cleared", because clearing falls back to a deploy value the operator was not setting. */
    const written = readCap(body.value?.maxAccounts);
    if (written.absent || written.unreadable) return json({ error: 'invalid' }, 400);

    const wanted = written.max;
    if (wanted > 5000) return json({ error: 'invalid' }, 400);

    const askedCap = body.value?.defaultCapChars;
    const capWanted = askedCap === undefined ? undefined : Number(askedCap);
    if (capWanted !== undefined && !validCap(capWanted)) return json({ error: 'invalid_cap' }, 400);

    const current = await this.settings();
    const settings = { ...current };
    if (wanted === 0) delete settings.maxAccounts;
    else settings.maxAccounts = wanted;
    if (capWanted !== undefined) settings.defaultCapChars = capWanted;

    await this.storage.put('settings', settings);

    const accounts = (await this.storage.get('accounts')) ?? [];
    const live = (await this.invites()).filter((entry) => !entry.usedAt && entry.expiresAt > Date.now()).length;
    const cap = await this.max();

    /* A code is a promise of a slot: the cap can keep one for every slot left after the accounts,
       and the rest have to be revoked by hand. Both numbers are null while the cap cannot be
       stated, which is not the same answer as none — a zero would read as "nothing to revoke". */
    const kept = cap === null ? null : Math.min(live, Math.max(0, cap - accounts.length));
    const over = cap === null ? null : Math.max(0, accounts.length + live - cap);

    return json({
      ok: true,
      settings,
      max: cap,
      defaultCapChars: await this.defaultCap(),
      accounts: accounts.length,
      live,
      kept,
      over
    });
  }

  /**
   * Mint codes.
   *
   * A code is a promise that a slot will be free, so the number of live codes plus the number of accounts can never
   * pass the cap: asking for more than there is room for hands back what fits and says so, rather than promising
   * slots that do not exist.
   */
  async createInvites(request) {
    const body = await readJson(request);
    if (body.tooLarge) return json({ error: 'too_large' }, 413);

    const wanted = Number(body.value?.count ?? 1);
    const days = Number(body.value?.days ?? INVITE_TTL_MS / DAY_MS);
    const count = Number.isInteger(wanted) && wanted > 0 ? Math.min(wanted, MAX_CODES_PER_CALL) : 1;
    const ttl = Number.isFinite(days) && days > 0 ? Math.min(days, 90) * DAY_MS : INVITE_TTL_MS;

    const now = Date.now();
    /* The codes are made and hashed before the list is read. Hashing awaits, and a read-modify-write across an await
       can put back a `usedAt` that a creation wrote in between — a code spent once would become spendable again. */
    const codes = [];
    for (let index = 0; index < count; index += 1) codes.push(newCode());
    const hashes = await Promise.all(codes.map((code) => hashCode(code)));

    const accounts = (await this.storage.get('accounts')) ?? [];
    const invites = (await this.invites()).filter((entry) => entry.usedAt || entry.expiresAt > now);

    /* A code is a promise of a slot, so a cap that cannot be read cannot promise one either. */
    const cap = await this.resolveCap();
    if (cap.unreadable) return json({ error: 'cap_unreadable' }, 500);

    const live = invites.filter((entry) => !entry.usedAt).length;
    const room = cap.max - accounts.length - live;
    if (room <= 0) {
      return json({ error: 'no_room_for_codes', accounts: accounts.length, live, max: cap.max }, 429);
    }

    const made = Math.min(count, room);
    for (let index = 0; index < made; index += 1) {
      invites.push({ hash: hashes[index], createdAt: now, expiresAt: now + ttl, usedAt: null });
    }

    /* The list stays bounded, and the end of it is what survives the slice: spent codes sort first so the oldest of
       them falls before a live promise. Sorting live first (the old order) kept a full list of spent codes and threw
       away the code the caller had just been handed. */
    invites.sort((left, right) => Number(Boolean(right.usedAt)) - Number(Boolean(left.usedAt)) || left.createdAt - right.createdAt);
    await this.storage.put('invites', invites.slice(-MAX_INVITES));

    return json({ codes: codes.slice(0, made), expiresAt: now + ttl, roomLeft: room - made, accounts: accounts.length, max: await this.max() });
  }

  /** The codes, named by a digest prefix: enough to revoke one, useless to anyone reading the list. */
  async listInvites() {
    const now = Date.now();
    const accounts = (await this.storage.get('accounts')) ?? [];
    const invites = await this.invites();

    return json({
      accounts: accounts.length,
      max: await this.max(),
      invites: invites
        .slice()
        .sort((left, right) => right.createdAt - left.createdAt)
        .map((entry) => ({
          id: shortHash(entry.hash),
          createdAt: entry.createdAt,
          expiresAt: entry.expiresAt,
          usedAt: entry.usedAt ?? null,
          usedBy: entry.accountId ? shortHash(entry.accountId) : null,
          state: entry.usedAt ? 'used' : entry.expiresAt <= now ? 'expired' : 'live'
        }))
    });
  }

  /** Spend nothing: a revoked code is simply gone, and a used one cannot be revoked. */
  async revokeInvite(request) {
    const body = await readJson(request);
    if (body.tooLarge) return json({ error: 'too_large' }, 413);

    const hash = String(body.value?.hash ?? body.value?.id ?? '');
    if (hash === '') return json({ error: 'invalid' }, 400);

    const invites = await this.invites();
    const kept = invites.filter((entry) => {
      const matches = body.value?.id ? shortHash(entry.hash) === hash : entry.hash === hash;
      return !(matches && !entry.usedAt);
    });

    if (kept.length === invites.length) return json({ error: 'not_found' }, 404);

    await this.storage.put('invites', kept);
    return json({ ok: true, revoked: invites.length - kept.length });
  }

  async release(request) {
    const body = await readJson(request);
    if (body.tooLarge) return json({ error: 'too_large' }, 413);

    const accountId = body.value?.accountId;

    if (!isAccountId(accountId)) return json({ error: 'invalid' }, 400);

    const accounts = (await this.storage.get('accounts')) ?? [];
    const remaining = accounts.filter((id) => id !== accountId);
    if (remaining.length !== accounts.length) await this.storage.put('accounts', remaining);

    /* The id is remembered as "was here" even though its slot is gone: its object still holds the
       tombstone, and the edge must let the request through so that it can answer 410 rather than
       404. Newest-kept, oldest dropped past the limit, so a long-lived server cannot grow this
       without bound. */
    const released = (await this.storage.get('released')) ?? [];
    const kept = [...released.filter((id) => id !== accountId), accountId].slice(-RELEASED_LIMIT);
    await this.storage.put('released', kept);

    /* A spent code keeps its usedAt — it was used, and reusing it must stay refused — but it no
       longer names an account that exists. Nothing is gained by keeping the id of a deleted
       account beside a code. */
    const invites = await this.invites();
    let changed = false;
    const cleared = invites.map((entry) => {
      if (entry.accountId !== accountId) return entry;
      changed = true;
      const { accountId: _used, ...rest } = entry;
      return rest;
    });
    if (changed) await this.storage.put('invites', cleared);

    return json({ ok: true, count: remaining.length, max: await this.max() });
  }
}
