/**
 * Which PBKDF2 count an unlock derives at.
 *
 * A device with a record knows: the record says the count, and deriving at anything else would call a correct phrase
 * wrong. A device that has never held the vault knows nothing — and the account's name on the server is itself derived
 * from the count, so it cannot simply ask "does this account exist?". It tries the legacy count, then the floor, and
 * keeps the one the server knows. Offline is not a wrong count: the first derivation is kept, as before.
 *
 * `derive` and `find` are injected so the choice is testable without a browser or a server.
 */

import { STRONG_WORD_COUNT, workFactorsToTry } from './crypto.js';

/**
 * Which KDF a phrase names, and whether the record it met was the empty placeholder a wrong guess left.
 *
 * A new vault is twenty words and Argon2id; a legacy one is thirteen and PBKDF2. A device with no
 * record has to read the phrase itself, because deriving a twenty-word phrase with PBKDF2 produces a
 * different key and a different committed name — the server copy is then invisible and the device
 * opens an empty vault. A twenty-word phrase cannot have a real PBKDF2 record, so a PBKDF2 record in
 * hand is the stale placeholder written by a build that guessed the old KDF; the caller reads past it.
 */
export function kdfForPhrase(phrase, record) {
  const strong = String(phrase ?? '').trim().split(/\s+/).length === STRONG_WORD_COUNT;
  const recordKdf = record?.kdf === 'argon2id' ? 'argon2id' : 'pbkdf2';
  return {
    kdf: strong || recordKdf === 'argon2id' ? 'argon2id' : 'pbkdf2',
    stalePlaceholder: strong && recordKdf !== 'argon2id' && Boolean(record?.sealed)
  };
}

export async function derivationFor(phrase, { recorded = null, hasRecord = false, derive, find } = {}) {
  const counts = workFactorsToTry(hasRecord ? recorded : null);
  let derived = null;

  for (const count of counts) {
    derived = await derive(count);
    if (hasRecord) return derived;

    let found = false;
    try {
      found = await find(derived);
    } catch (error) {
      if (error?.code === 'ACCOUNT_DISABLED' || error?.code === 'ACCOUNT_DELETED') return derived;
      /* Offline or throttled: the count is not what failed, so keep this derivation. */
      return derived;
    }
    if (found) return derived;
  }

  /* No account under either count: a brand-new local vault is sealed at the floor, which is the last candidate. */
  return derived;
}
