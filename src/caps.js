/**
 * The size of one hosted copy.
 *
 * A cap is characters of sealed ciphertext. The default is what a new account receives; the
 * operator may set a different default for future accounts, or override one account. The
 * upper bound stays under `MAX_VAULT_BODY`, because the request carries JSON around the blob.
 */
export const DEFAULT_CAP_CHARS = 1_000_000;
export const MIN_CAP_CHARS = 100_000;
export const MAX_CAP_CHARS = 3_000_000;

/** A whole number of characters inside the range the server can accept. */
export function validCap(value) {
  return Number.isInteger(value) && value >= MIN_CAP_CHARS && value <= MAX_CAP_CHARS;
}
