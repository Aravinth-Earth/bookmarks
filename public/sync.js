/**
 * The client half of sync: sign in, read the sealed blob, write a new one.
 *
 * It never sees a bookmark. The blob arrives sealed and is opened by `crypto.js` with the key
 * that never leaves the page; this module only moves three strings and a version number.
 *
 * The session token is kept in memory and nowhere else. Re-signing in costs one challenge, one
 * HMAC and one request, which is cheaper than leaving a bearer token at rest on a device.
 */

import { t } from './i18n.js';
import { proveAuth } from './crypto.js';
import { formatShortDate } from './stamps.js';

/**
 * The only thing the server is told about this device: one word, no user agent, no name.
 * It is what makes the account's session list readable as "2 places".
 */
export function clientKind() {
  try {
    const coarse = globalThis.matchMedia?.('(pointer: coarse)');
    if (!coarse) return 'unknown';
    return coarse.matches ? 'mobile' : 'desktop';
  } catch {
    return 'unknown';
  }
}

export class SyncError extends Error {
  constructor(
    code,
    message,
    { status = 0, current = null, currentVersion = 0, retryAfter = 0, removedAt = null, removedBy = '', limit = null, used = null } = {}
  ) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
    this.status = status;
    this.current = current;
    this.currentVersion = currentVersion;
    /* Seconds the server asked to be left alone for, when it said so. Zero means it did not, and
       a caller that reads zero must not wait. */
    this.retryAfter = retryAfter;
    /* An operator removal carries the day and who did it, because that is the whole of the answer a person (and the
       reply they send) needs. */
    this.removedAt = removedAt;
    this.removedBy = removedBy;
    /* A quota refusal carries the numbers the server compared: the page can name them instead of guessing. */
    this.limit = limit;
    this.used = used;
  }
}

/**
 * Everything known about an error the page has no sentence for.
 *
 * The exact name, code and HTTP status are kept: a clean sentence that hides what failed is how
 * "no connection" came to stand for a copy that could not be opened. The message is rendered as
 * text, never as markup.
 */
function describeDetail(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const name = typeof error?.name === 'string' ? error.name : '';
  const message = typeof error?.message === 'string' ? error.message.trim() : '';
  const status = Number(error?.status) || 0;
  const bits = [code || name || t('unknown error')];
  if (status) bits.push(`HTTP ${status}`);
  if (message) bits.push(message);
  return bits.join(' · ');
}

/**
 * What a failed sync means to the person reading about it.
 *
 * The page owns the words it shows for a refusal that needs an address in it, so the cap case
 * carries no `message`: it is the only failure with its own persistent notice. Every other case
 * returns one sentence that a wrong phrase, a dead connection, an account that does not exist and
 * a full server cannot share — those are different events and reading one as another is a lie.
 * Anything this map does not know is shown as itself, with its own name and status, rather than
 * being folded into the network sentence.
 */
export function describeSyncFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const status = Number(error?.status) || 0;

  switch (code) {
    case 'NETWORK':
      return {
        kind: 'network',
        label: t('Offline'),
        message: t('No connection to the server. The vault still works on this device.')
      };
    case 'REMOTE_UNREADABLE':
      return {
        kind: 'unreadable',
        label: t('Copy not opened'),
        message:
          t('The copy on the server could not be opened with this phrase. It may have been saved by an older version of the app.')
      };
    case 'ACCOUNT_DISABLED':
      return {
        kind: 'disabled',
        label: t('Vault disabled'),
        message:
          t('This vault has been disabled by the administrator. Sync is refused until it is enabled again. Contact aravinth@332321.xyz. The local vault still works on this device.')
      };
    /* Deletion is not a missing account. The sentence says what happened, that the local copy
       is still here, and that a new account needs a new code — the three things a person needs
       to decide what to do next. */
    case 'ACCOUNT_REMOVED': {
      const at = Number(error?.removedAt) || 0;
      const day = at ? formatShortDate(at, { year: true }) : '';
      return {
        kind: 'removed',
        label: t('Ended by the operator'),
        message:
          (day ? t("This vault was ended by the operator on ${day}.", ['This vault was ended by the operator on ', '. '], [day]) : t('This vault was ended by the operator. ')) +
          t('The server no longer holds a copy; this device keeps its own sealed vault. A new account needs a new invite code.')
      };
    }
    case 'ACCOUNT_DELETED':
      return {
        kind: 'deleted',
        label: t('Account deleted'),
        message:
          t('This account was deleted, and the server no longer holds a copy. This device keeps its own local vault. A new account needs a new invite code.')
      };
    case 'FULL':
      return { kind: 'cap', label: t('No new accounts') };
    /* A limiter is not a closed server: the same 429 means "not this second" here and "never
       again" under FULL. It keeps its own kind so the page does not paint the cap's persistent
       notice, and its own sentence so the person knows a wait is the whole remedy. */
    case 'THROTTLED':
      return {
        kind: 'throttled',
        label: t('Not now'),
        message: throttledMessage(Number(error?.retryAfter) || 0),
        retryAfter: Number(error?.retryAfter) || 0
      };
    case 'LOGIN_FAILED':
      return status === 401
        ? {
            kind: 'phrase',
            label: t('Not signed in'),
            message: t('The phrase did not match this account.')
          }
        : {
            kind: 'server',
            label: 'Not synced',
            message: t('The server refused the sign-in.')
          };
    case 'NO_ACCOUNT':
      return {
        kind: 'missing',
        label: t('Account not found'),
        message: t('This vault is not registered on the server.')
      };
    case 'LOCKED': {
      const wait = Number(error?.retryAfter) || 0;
      return {
        kind: 'locked',
        label: t('Locked out'),
        message:
          wait > 0
            ? t("Too many attempts. Try again in about ${wait} seconds.", ['Too many attempts. Try again in about ', ' seconds.'], [wait])
            : t('Too many attempts. Try again later.')
      };
    }
    case 'CONFLICT':
      return {
        kind: 'conflict',
        label: t('Sync conflict'),
        message: t('Another device changed the vault at the same time.')
      };
    case 'UNAUTHORIZED':
      return { kind: 'unauthorized', label: t('Signing in…') };
    case 'PUSH_FAILED':
      if (status === 413 && Number.isFinite(error?.limit)) {
        const used = Number.isFinite(error?.used) ? error.used : null;
        return {
          kind: 'quota',
          label: t('Server copy is full'),
          message:
            t("The server's copy of this vault has reached its limit: ${used === null ? 'the last save' : `${used.toLocaleString('en-US')} of ${Number(error.limit).toLocaleString('en-US')} characters`}.", ['The server\'s copy of this vault has reached its limit: ', '. '], [used === null ? 'the last save' : `${used.toLocaleString('en-US')} of ${Number(error.limit).toLocaleString('en-US')} characters`]) +
            t('Delete bookmarks to make room, or ask the operator to raise this vault\'s limit. Icons are not in the server copy. This change is saved on this device; the cloud copy is not updated.')
        };
      }
      return status === 413
        ? {
            kind: 'size',
            label: t('Vault too large'),
            message:
              t('This vault is larger than the server allows. Export a sealed backup and trim it.')
          }
        : { kind: 'server', label: 'Not synced', message: t('The server did not save the vault.') };
    case 'PULL_FAILED':
      return { kind: 'server', label: 'Not synced', message: t('The server did not send the vault.') };
    case 'REGISTER_FAILED':
      return {
        kind: 'server',
        label: 'Not synced',
        message: t('The server did not create the account.')
      };
    /* The invite refusals share a kind because the page asks for a code in one place, but each
       keeps its own sentence: "find a code", "that one is spent" and "that one is past its date"
       ask the person to do three different things. */
    case 'INVITE_REQUIRED':
      return {
        kind: 'invite',
        label: t('Invite needed'),
        message: t('This server needs an invite code to create an account.')
      };
    case 'INVITE_USED':
      return {
        kind: 'invite',
        label: t('Invite used'),
        message: t('That invite code has already been used.')
      };
    case 'INVITE_EXPIRED':
      return {
        kind: 'invite',
        label: t('Invite expired'),
        message: t('That invite code has expired.')
      };
    case 'INVITE_WRONG':
      return {
        kind: 'invite',
        label: t('Invite not recognised'),
        message: t('That code was not recognised. Check it against the message you were sent, and try again.')
      };
    case 'CHALLENGE_EXPIRED':
      return {
        kind: 'expired',
        label: t('Sign-in expired'),
        message: t('The sign-in expired before it finished. Try again.')
      };
    case 'CHALLENGE_FAILED':
      return { kind: 'server', label: 'Not synced', message: t('The server did not answer.') };
    case 'SESSIONS_FAILED':
      return {
        kind: 'server',
        label: 'Not synced',
        message: t('The server did not list the connected places.')
      };
    case 'SESSION_NOT_FOUND':
      return {
        kind: 'server',
        label: t('Not signed out'),
        message: t('That place is no longer signed in.')
      };
    case 'REVOKE_FAILED':
      return {
        kind: 'server',
        label: t('Not signed out'),
        message: t('The server did not sign that place out.')
      };
    case 'DELETE_FAILED':
      return {
        kind: 'server',
        label: t('Not deleted'),
        message: t('The server did not delete the account. Nothing on this device has changed.')
      };
    default:
      /* A raw `fetch` rejection that did not pass through `request()` is still the network. Every
         other unrecognised error is reported as itself — the name, the code and the status are what
         make a report actionable, and "no connection" must not stand in for them. */
      if (error?.name === 'TypeError') {
        return {
          kind: 'network',
          label: t('Offline'),
          message: t('No connection to the server. The vault still works on this device.')
        };
      }
      return {
        kind: 'unknown',
        label: t('Sync failed'),
        message: t("Sync stopped: ${describeDetail(error)}. The vault still works on this device.", ['Sync stopped: ', '. The vault still works on this device.'], [describeDetail(error)])
      };
  }
}

/**
 * The three ways a registry can turn a creation down when a code is in play. Each is its own
 * failure rather than one "refused" bucket because the person holding the phone has to do a
 * different thing about each: ask for a code, ask for a fresh one, or ask for a code that has
 * not run out. `null` for any other status, which the caller handles on its own terms.
 */
function inviteFailure(status, offered = false) {
  switch (status) {
    case 403:
      /* A refusal that arrives after a code was typed is about that code, not about the server wanting
         one: "find a code" after somebody just sent one is the sentence that made a typo look like a
         broken server. */
      return offered
        ? new SyncError(
            'INVITE_WRONG',
            t('That code was not recognised. Check it against the message you were sent, and try again.'),
            { status }
          )
        : new SyncError(
            'INVITE_REQUIRED',
            t('This server needs an invite code to create an account.'),
            { status }
          );
    case 422:
      return new SyncError('INVITE_USED', t('That invite code has already been used.'), { status });
    case 410:
      return new SyncError('INVITE_EXPIRED', t('That invite code has expired.'), { status });
    default:
      return null;
  }
}

/**
 * What a person is owed when their own burst of attempts, and nothing about the server, is the
 * reason for the refusal. The wait is named when the server named it, and rounded up to a plain
 * "a minute" when it did not: a number invented by the client would be a guess about somebody
 * else's clock.
 */
function throttledMessage(retryAfter) {
  const wait = retryAfter > 0 ? t("about ${retryAfter} seconds", ['about ', ' seconds'], [retryAfter]) : t('a minute');
  return t("Too many tries with a code or a phrase in the last minute. Wait ${wait}, then try again.", ['Too many tries with a code or a phrase in the last minute. Wait ', ', then try again.'], [wait]);
}

/**
 * A 429 whose meaning is "wait": the limiter's answer, with the period it named when it named one.
 *
 * The limiter stands in front of more than creation — the sign-in challenge is counted from the
 * same budget — so anything that meets one and would otherwise say "the server did not answer"
 * says this instead.
 */
function throttle(response) {
  const retryAfter = Number(response.retryAfter) || 0;
  return new SyncError('THROTTLED', throttledMessage(retryAfter), { status: 429, retryAfter });
}


/**
 * The two meanings of a 429 on a creation request, told apart by the body.
 *
 * The account cap answers `{error:"full"}` and stands until an operator raises it; the limiter
 * answers `{error:"rate_limited"}` and is over in the period it names. Reading the second as the
 * first tells a person their server is closed when it is only busy, and the only thing to do
 * about it — wait, then try once more — is what the message has to say.
 *
 * `null` for anything that is not a 429, which the caller decides on its own terms.
 */
function creationRefusal(response) {
  if (response.status !== 429) return null;
  if (response.payload?.error === 'full') {
    return new SyncError('FULL', t('This server is not accepting new vaults.'), { status: 429 });
  }
  return throttle(response);
}

/**
 * Whether a credential is the phrase-derived pair rather than the legacy secret text.
 *
 * A secret is a string; the pair is an object carrying the non-extractable signing key and the
 * public text the server is given. Callers pass the secret exactly as they always did, so the
 * string form is what every existing call site and test still uses.
 */
function isProofCredential(credential) {
  return typeof credential === 'object' && credential !== null && 'proofKey' in credential;
}

/**
 * What a creation body says about its credential.
 *
 * A phrase-derived pair sends only its public half, because the server needs to recognise the key
 * and never to hold anything that can sign. The older secret shape is still named here for callers
 * that describe one, but creation under the legacy id it belongs to is refused by the server: that
 * id cannot be tied to a credential the caller presents.
 */
function credentialFields(credential) {
  return isProofCredential(credential)
    ? { proofKey: credential.proofKeyText, ...(credential.proofAlg ? { proofAlg: credential.proofAlg } : {}) }
    : { authSecret: credential };
}

export class SyncClient {
  constructor({ base = '/api', fetch: fetchImpl = globalThis.fetch.bind(globalThis) } = {}) {
    this.base = base.replace(/\/+$/, '');
    this.fetch = fetchImpl;
    this.token = null;
    this.accountId = null;
  }

  get signedIn() {
    return typeof this.token === 'string' && this.token !== '';
  }

  async request(path, { method = 'GET', body, token = null } = {}) {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = t("Bearer ${token}", ['Bearer ', ''], [token]);

    let response;
    try {
      response = await this.fetch(`${this.base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: 'same-origin',
        cache: 'no-store'
      });
    } catch (error) {
      /* The one failure that is the network and nothing else. Naming it here keeps every other
         exception from being told as "no connection": a page that could not open a copy is not a
         page that could not reach the server. */
      const refused = new SyncError('NETWORK', t('No connection to the server.'));
      refused.cause = error;
      throw refused;
    }

    const payload = await response.json().catch(() => ({}));

    /* The operator's switch is refused by every account route. It is its own code so the page
       can say what happened and who to ask, instead of calling it a server refusal. */
    if (payload?.error === 'account_disabled') {
      throw new SyncError('ACCOUNT_DISABLED', t('This vault has been disabled by the administrator.'), {
        status: response.status
      });
    }

    /* A deleted account answers 410 on every route that would otherwise look like "never
       created". It is mapped here, before any caller can read a 404 as a reason to register. */
    if (payload?.error === 'account_deleted') {
      throw new SyncError('ACCOUNT_DELETED', t('This account was deleted.'), {
        status: response.status
      });
    }

    /* An operator's removal is its own answer: the vault is gone because someone ended it, and the date is what the
       person (and the reply they send) needs. It must not be read as "never created", which would try to create it
       again on the next sync. */
    if (payload?.error === 'account_removed') {
      throw new SyncError('ACCOUNT_REMOVED', t('This account was ended by the operator.'), {
        status: response.status,
        removedAt: Number(payload.removedAt) || null,
        removedBy: typeof payload.removedBy === 'string' ? payload.removedBy : 'operator'
      });
    }

    /* The limiter's own answer to "how long?": the header names the period the window is counted
       over, and the account object names the wait in the body of a `locked` or `throttled`
       answer. Absent or unreadable is zero, which every caller reads as "no wait was asked for".
       A number the client invents would be a guess about somebody else's clock. */
    const header = Number.parseInt(response.headers?.get?.('retry-after') ?? '', 10);
    const named = Number(payload?.retryAfter);
    const wait =
      Number.isFinite(header) && header > 0 ? header : Number.isFinite(named) && named > 0 ? named : 0;

    return {
      status: response.status,
      ok: response.ok,
      payload,
      retryAfter: Number.isFinite(wait) && wait > 0 ? wait : 0
    };
  }

  async login(accountId, authSecret) {
    const challenge = await this.request(`/a/${accountId}/challenge`, { method: 'POST' });
    if (challenge.status === 404) {
      throw new SyncError('NO_ACCOUNT', t('This vault is not registered on the server.'));
    }
    /* The sign-in challenge is counted from the same budget as a creation, so it meets the same
       limiter. "The server did not answer" would be wrong about a server that answered clearly. */
    if (challenge.status === 429) throw throttle(challenge);
    if (!challenge.ok || typeof challenge.payload.nonce !== 'string') {
      throw new SyncError('CHALLENGE_FAILED', t('The server did not answer.'), {
        status: challenge.status
      });
    }

    /* The credential decides the algorithm on its own: `proveAuth` signs an HMAC when it is handed
       the secret text or the remembered HMAC key, and an Ed25519 proof when it is handed the
       phrase's signing key. So this route needs no change for an account whose id commits to a
       key, and the parameter keeps its old name because it is still the thing that proves one. */
    const proof = await proveAuth(authSecret, accountId, challenge.payload.nonce);
    const session = await this.request(`/a/${accountId}/login`, {
      method: 'POST',
      body: { proof, client: clientKind() }
    });

    if (session.status === 429) {
      /* A limiter answers 429 and so does a lockout, and they ask for different things: one asks for a minute,
         the other asks the person to stop guessing. The body says which. */
      if (session.payload?.error === 'rate_limited' || session.payload?.error === 'throttled') {
        throw throttle(session);
      }
      throw new SyncError('LOCKED', t('Too many attempts. Try again later.'), {
        status: 429,
        retryAfter: session.retryAfter
      });
    }
    /* A challenge is good for sixty seconds, and an expired one says the phrase was never
       compared. Reading it as a wrong phrase would blame the only secret the person has. */
    if (session.status === 401 && session.payload?.error === 'challenge_expired') {
      throw new SyncError('CHALLENGE_EXPIRED', t('The sign-in expired before it finished.'), {
        status: 401
      });
    }
    if (!session.ok || typeof session.payload.token !== 'string') {
      throw new SyncError('LOGIN_FAILED', t('The server refused the sign-in.'), {
        status: session.status
      });
    }

    this.token = session.payload.token;
    this.accountId = accountId;
    return session.payload;
  }

  /**
   * Create the account on the server.
   *
   * The first request writes nothing: the server answers 428 with a nonce, and the proof is the
   * same signature that signing in uses, so an account cannot be created for an id whose phrase the
   * caller does not hold. A second attempt is made when the nonce was spent or replaced before
   * the proof arrived, which is what two devices creating the same account at once looks like.
   *
   * `credential` is `{ proofKey, proofKeyText }` — the phrase's non-extractable signing key and its
   * public half. Both requests carry `proofKey` and never a secret, because the server stores the
   * public half and nothing else, and only a 64-hex id bound to that key can be created.
   *
   * `created: false` means the account already existed and this caller proved the same credential,
   * so a retried creation is success and does not take a second slot.
   *
   * `invite` is the code an invite-only server asks for. It defaults to an empty string rather
   * than being left off, because the account route reads an empty code as "none offered" and the
   * second request must describe the same creation as the first one did.
   */
  async register(accountId, credential, invite = '') {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await this.registerOnce(accountId, credential, invite);
      if (result) return result;
    }
    throw new SyncError('REGISTER_FAILED', t('Could not create the account.'));
  }

  /** One creation round trip. `null` means the challenge was stale and is worth retrying. */
  async registerOnce(accountId, credential, invite = '') {
    const fields = credentialFields(credential);
    const challenge = await this.request(`/a/${accountId}/account`, {
      method: 'POST',
      body: { accountId, ...fields, invite }
    });

    const challengeRefused = creationRefusal(challenge);
    if (challengeRefused) throw challengeRefused;
    if (challenge.status === 409) return { created: false };
    const inviteRefused = inviteFailure(challenge.status, invite !== '');
    if (inviteRefused) throw inviteRefused;
    if (challenge.status !== 428 || typeof challenge.payload.nonce !== 'string') {
      throw new SyncError('REGISTER_FAILED', t('Could not create the account.'), {
        status: challenge.status
      });
    }

    /* `proveAuth` reads the key it is handed, so the same call signs the HMAC a secret names and
       the Ed25519 proof a phrase-derived key names. */
    const signingKey = isProofCredential(credential) ? credential.proofKey : credential;
    const proof = await proveAuth(signingKey, accountId, challenge.payload.nonce);
    const response = await this.request(`/a/${accountId}/account`, {
      method: 'POST',
      body: { accountId, ...fields, proof, invite }
    });

    if (response.status === 201) return { created: true };
    if (response.status === 200) return { created: false };
    /* The same body decides here: a proof sent into a closed server and a proof sent into a
       limiter are both 429s, and only one of them is permanent. */
    const proofThrottled = creationRefusal(response);
    if (proofThrottled) throw proofThrottled;
    /* The registry only decides about the code after the proof checks out, so the refusal
       normally lands on this second request; the first check above is for a server that says
       no earlier. */
    const proofRefused = inviteFailure(response.status, invite !== '');
    if (proofRefused) throw proofRefused;
    if (response.status === 401 || response.status === 428) return null;
    throw new SyncError('REGISTER_FAILED', t('Could not create the account.'), {
      status: response.status
    });
  }

  /**
   * Whether this account exists on the server, answered without a session. The challenge route
   * is the cheapest honest question: it 404s for an account that was never created.
   */
  async accountExists(accountId) {
    const response = await this.request(`/a/${accountId}/challenge`, { method: 'POST' });
    if (response.status === 404) return false;
    if (response.ok && typeof response.payload.nonce === 'string') return true;
    throw new SyncError('CHALLENGE_FAILED', t('The server did not answer.'), {
      status: response.status
    });
  }

  /**
   * Whether this account exists and the operator's switch is on. No proof, no vault content:
   * the id is already a hash of the phrase, and the app asks only when sync is on.
   */
  async accountStatus(accountId) {
    const response = await this.request(`/a/${accountId}/status`);
    if (response.status === 404) return { exists: false, disabled: false };
    if (!response.ok) {
      throw new SyncError('STATUS_FAILED', t('The server did not answer.'), {
        status: response.status
      });
    }
    return response.payload;
  }

  /** The places this account is signed in on. Needs a live session; no key material moves. */
  async sessions() {
    this.requireSession();
    const response = await this.request(`/a/${this.accountId}/sessions`, { token: this.token });

    if (response.status === 401) {
      this.token = null;
      throw new SyncError('UNAUTHORIZED', t('The session expired.'));
    }
    if (!response.ok) {
      throw new SyncError('SESSIONS_FAILED', t('Could not read the connected places.'), {
        status: response.status
      });
    }
    return response.payload;
  }

  /** @returns {Promise<{version: number, iv: string, ct: string, updatedAt: number} | null>} */
  async pull() {
    this.requireSession();
    const response = await this.request(`/a/${this.accountId}/vault`, { token: this.token });

    if (response.status === 401) {
      this.token = null;
      throw new SyncError('UNAUTHORIZED', t('The session expired.'));
    }
    if (response.status === 404) return null;
    if (!response.ok) {
      /* The limiter and a broken read are both non-2xx, and only one of them is worth waiting out. */
      if (response.status === 429) throw throttle(response);
      throw new SyncError('PULL_FAILED', t('Could not read the vault.'), { status: response.status });
    }
    return response.payload;
  }

  /**
   * @returns {Promise<{conflict: boolean, version?: number, current?: object, currentVersion?: number}>}
   */
  async push(baseVersion, sealed) {
    this.requireSession();
    const response = await this.request(`/a/${this.accountId}/vault`, {
      method: 'PUT',
      token: this.token,
      /* The count the box was sealed at rides with it: the blob cannot be opened without knowing it, and a device
         that has to fetch this copy first has no local record to ask. */
      /* A PBKDF2 vault sends its work count so a new device derives at the same one. An argon2id vault has no count
         (its cost is the memory and passes, not an iteration number), so it sends none. */
      body: {
        baseVersion,
        iv: sealed.iv,
        ct: sealed.ct,
        ...(Number.isInteger(sealed.iterations) && sealed.iterations > 0 ? { iterations: sealed.iterations } : {})
      }
    });

    if (response.status === 401) {
      this.token = null;
      throw new SyncError('UNAUTHORIZED', t('The session expired.'));
    }
    if (response.status === 409) {
      return {
        conflict: true,
        currentVersion: response.payload.currentVersion ?? 0,
        current: response.payload.current ?? null
      };
    }
    if (!response.ok) {
      if (response.status === 429) throw throttle(response);
      throw new SyncError('PUSH_FAILED', t('Could not save to the server.'), {
        status: response.status,
        limit: Number.isFinite(response.payload?.limit) ? response.payload.limit : null,
        used: Number.isFinite(response.payload?.used) ? response.payload.used : null
      });
    }
    return { conflict: false, version: response.payload.version, updatedAt: response.payload.updatedAt };
  }

  /** Append one sealed visit chunk. The answer names the sequence number the server gave it. */
  async pushVisitChunk(sealed) {
    this.requireSession();
    const response = await this.request(`/a/${this.accountId}/visits`, {
      method: 'POST',
      token: this.token,
      body: { iv: sealed.iv, ct: sealed.ct }
    });

    if (response.status === 401) {
      this.token = null;
      throw new SyncError('UNAUTHORIZED', t('The session expired.'));
    }
    if (!response.ok) {
      if (response.status === 429) throw throttle(response);
      throw new SyncError('VISIT_PUSH_FAILED', 'Could not save visits to the server.', {
        status: response.status
      });
    }
    return { seq: response.payload.seq, at: response.payload.at };
  }

  /** The sealed visit chunks after a cursor, oldest first. */
  async pullVisitChunks(after = 0) {
    this.requireSession();
    const response = await this.request(
      `/a/${this.accountId}/visits?after=${encodeURIComponent(String(after))}`,
      { token: this.token }
    );

    if (response.status === 401) {
      this.token = null;
      throw new SyncError('UNAUTHORIZED', t('The session expired.'));
    }
    if (!response.ok) {
      if (response.status === 429) throw throttle(response);
      throw new SyncError('VISIT_PULL_FAILED', 'Could not read visits from the server.', {
        status: response.status
      });
    }
    const chunks = Array.isArray(response.payload?.chunks) ? response.payload.chunks : [];
    const head = Number.isInteger(response.payload?.head) ? response.payload.head : 0;
    return { head, chunks };
  }

  /**
   * Push pending rows and pull what changed since `since` in one round trip.
   *
   * The body is `{ since, rows }`; the answer is `{ seq, rows, next, applied, protocol }`. `next`
   * is the sequence to continue the pull from when the feed page was full, or null when the
   * answer already reaches the head.
   */
  async syncRows({ since = 0, rows = [] } = {}) {
    this.requireSession();
    const response = await this.request(`/a/${this.accountId}/sync`, {
      method: 'POST',
      token: this.token,
      body: { since, rows }
    });

    if (response.status === 401) {
      this.token = null;
      throw new SyncError('UNAUTHORIZED', t('The session expired.'));
    }
    if (response.status === 429) throw throttle(response);
    if (response.status === 413) {
      throw new SyncError('QUOTA', t('The server copy is full.'), {
        status: 413,
        limit: Number(response.payload?.limit) || null,
        used: Number(response.payload?.used) || null
      });
    }
    if (!response.ok) {
      throw new SyncError('SYNC_FAILED', t('Could not sync the rows.'), {
        status: response.status
      });
    }
    return response.payload;
  }

  /** The rows whose last change is after `since`, one page at a time. */
  async changes(since = 0, limit = 200) {
    this.requireSession();
    const response = await this.request(
      `/a/${this.accountId}/changes?since=${encodeURIComponent(since)}&limit=${encodeURIComponent(limit)}`,
      { token: this.token }
    );

    if (response.status === 401) {
      this.token = null;
      throw new SyncError('UNAUTHORIZED', t('The session expired.'));
    }
    if (response.status === 429) throw throttle(response);
    if (!response.ok) {
      throw new SyncError('CHANGES_FAILED', t('Could not read the changes.'), {
        status: response.status
      });
    }
    return response.payload;
  }

  /** Every current row in key order, for a place that has nothing local. */
  async manifest(cursor = '', limit = 200) {
    this.requireSession();
    const response = await this.request(
      `/a/${this.accountId}/manifest?cursor=${encodeURIComponent(cursor)}&limit=${encodeURIComponent(limit)}`,
      { token: this.token }
    );

    if (response.status === 401) {
      this.token = null;
      throw new SyncError('UNAUTHORIZED', t('The session expired.'));
    }
    if (response.status === 429) throw throttle(response);
    if (!response.ok) {
      throw new SyncError('MANIFEST_FAILED', t('Could not read the vault.'), {
        status: response.status
      });
    }
    return response.payload;
  }

  /**
   * End this sign-in, from the list of places.
   *
   * The current token authorizes the call; the place is named by the public id the list gave
   * out. `current` in the answer says whether this place ended itself, which the page needs in
   * order to lock rather than repaint. A revoked token is refused on its next request, and this
   * client drops it here so the next sync signs in again instead of retrying with it.
   */
  async revokeSession(id) {
    this.requireSession();
    const response = await this.request(
      `/a/${this.accountId}/sessions/${encodeURIComponent(id)}`,
      { method: 'DELETE', token: this.token }
    );

    if (response.status === 401) {
      this.token = null;
      throw new SyncError('UNAUTHORIZED', t('The session expired.'));
    }
    if (response.status === 404) {
      throw new SyncError('SESSION_NOT_FOUND', t('That place is no longer signed in.'), {
        status: 404
      });
    }
    if (!response.ok) {
      throw new SyncError('REVOKE_FAILED', t('The server did not sign that place out.'), {
        status: response.status
      });
    }
    return response.payload;
  }

  /**
   * Delete the account and everything the server holds for it.
   *
   * Deletion is destructive, so the session token is not enough: the phrase's credential signs one
   * fresh challenge, and the proof rides with the delete. A page that has no session signs in
   * once first; either way the proof is spent and nothing keeps the secret or the proof here.
   *
   * The credential may be the base64url secret, the remembered HMAC key, or the phrase's Ed25519
   * key when the account's id commits to a public key. All three sign the same text, so nothing
   * here changes with the kind of account; the caller only has to pass the one the id names.
   *
   * The caller is left signed out, because the session it held is part of what was deleted.
   */
  async deleteAccount(accountId, authSecret) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!this.signedIn) await this.login(accountId, authSecret);

      const challenge = await this.request(`/a/${accountId}/challenge`, { method: 'POST' });
      if (challenge.status === 404) {
        throw new SyncError('NO_ACCOUNT', t('This vault is not registered on the server.'), {
          status: 404
        });
      }
      if (challenge.status === 429) throw throttle(challenge);
      if (!challenge.ok || typeof challenge.payload.nonce !== 'string') {
        throw new SyncError('CHALLENGE_FAILED', t('The server did not answer.'), {
          status: challenge.status
        });
      }

      const proof = await proveAuth(authSecret, accountId, challenge.payload.nonce);
      const response = await this.request(`/a/${accountId}/delete`, {
        method: 'POST',
        token: this.token,
        body: { proof }
      });

      if (response.status === 429) {
        /* As on the sign-in: the body says whether this is the edge's limiter, the account-wide
           wait, or this source's fifteen-minute lock. Only the first two name a wait. */
        if (response.payload?.error === 'rate_limited' || response.payload?.error === 'throttled') {
          throw throttle(response);
        }
        throw new SyncError('LOCKED', t('Too many attempts. Try again later.'), {
          status: 429,
          retryAfter: response.retryAfter
        });
      }
      if (response.status === 401) {
        /* A 401 is two different answers: the proof was wrong, or the session this page held
           had already died. Only the second is worth a fresh sign-in and one more try. */
        const dead =
          response.payload?.error === 'unauthorized' ||
          response.payload?.error === 'challenge_expired';
        this.token = null;
        if (dead && attempt === 0) continue;
        throw new SyncError('LOGIN_FAILED', t('The server refused the proof.'), { status: 401 });
      }
      if (!response.ok) {
        throw new SyncError('DELETE_FAILED', t('The server did not delete the account.'), {
          status: response.status
        });
      }

      this.token = null;
      return response.payload;
    }

    throw new SyncError('DELETE_FAILED', t('The server did not delete the account.'));
  }

  /**
   * Tell the account the cloud copy is paused. Best-effort: a device that is offline when the
   * switch turns off still stops syncing, and the server falls back to the last write time.
   */
  async pause() {
    if (!this.signedIn) return false;
    const accountId = this.accountId;
    const token = this.token;
    try {
      const response = await this.request(`/a/${accountId}/pause`, { method: 'POST', token });
      return response.ok;
    } catch {
      return false;
    }
  }

  async logout() {
    if (!this.signedIn) return;
    const accountId = this.accountId;
    const token = this.token;
    this.token = null;
    try {
      await this.request(`/a/${accountId}/logout`, { method: 'POST', token });
    } catch {
      /* A session that outlives the call expires on its own. */
    }
  }

  requireSession() {
    if (!this.signedIn) {
      throw new SyncError('UNAUTHORIZED', t('Not signed in.'));
    }
  }
}
