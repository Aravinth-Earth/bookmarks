/**
 * Bookmarks — the server's side of the encrypted row store.
 *
 * The object holds one row per pseudonymous key: the kind, the client revision, the server
 * sequence and the sealed bytes. It compares revisions to decide which copy is newer, assigns the
 * sequence that the change feed orders by, and pages rows back. It never opens a row and never
 * sees a URL, a name, a count or a device label.
 *
 * The table lives in the account's SQLite-backed Durable Object. The key/value API beside it still
 * holds the account, the sessions and the v1 blob until the migration retires the blob.
 */

export const ROW_SCHEMA = 1;
export const MAX_SYNC_ROWS = 500;
/* A row is a bookmark's metadata or a count cell; 16k characters of ciphertext is far beyond a
   2,048-character URL and a 120-character name, and bounds one row against the request cap. */
export const MAX_ROW_CT_CHARS = 16_000;

const ROW_KEY = /^[A-Za-z0-9_-]{43}$/;
const REVISION = /^[0-9a-z]{9}-[0-9a-z]{4}-[A-Za-z0-9_-]{8}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const IV_CHARS = 16;
const KINDS = new Set(['bookmark', 'count', 'device', 'meta']);
const TRAFFIC = new Set(['reads', 'writes', 'conflicts', 'throttles']);

export class RowError extends Error {
  constructor(code, message, status = 400) {
    super(`rows: ${message}`);
    this.name = 'RowError';
    this.code = code;
    this.status = status;
  }
}

function assertRowShape(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new RowError('invalid', 'a row is an object');
  }
  if (row.v !== ROW_SCHEMA) {
    throw new RowError('invalid', `a row is schema ${ROW_SCHEMA}`);
  }
  if (typeof row.key !== 'string' || !ROW_KEY.test(row.key)) {
    throw new RowError('invalid', 'a row key is 43 base64url characters');
  }
  if (!KINDS.has(row.kind)) {
    throw new RowError('invalid', `"${row.kind}" is not a row kind`);
  }
  if (typeof row.rev !== 'string' || !REVISION.test(row.rev)) {
    throw new RowError('invalid', 'a row revision is fixed-width base36 and a nonce');
  }
  if (typeof row.iv !== 'string' || row.iv.length !== IV_CHARS || !BASE64URL.test(row.iv)) {
    throw new RowError('invalid', 'a row iv is 16 base64url characters');
  }
  if (
    typeof row.ct !== 'string' ||
    row.ct.length === 0 ||
    row.ct.length > MAX_ROW_CT_CHARS ||
    !BASE64URL.test(row.ct)
  ) {
    throw new RowError('invalid', 'a row ct is base64url within the row cap');
  }
}

function rowChars(row) {
  return row.key.length + row.iv.length + row.ct.length;
}

/* The client's envelope names its schema. The table does not need a column for it — every stored
   row is schema 1 by validation — so it is added back on every read. */
function withSchema(row) {
  return row ? { v: ROW_SCHEMA, ...row } : row;
}

/**
 * The row table and the sequence.
 *
 * Every statement is synchronous, and the object answers one request at a time, so a plan that
 * reads the current row, decides and writes cannot be interleaved with another request. The
 * sequence is stored in its own row so a restart resumes where the last accepted write ended.
 */
export class RowStore {
  constructor(sql) {
    if (!sql || typeof sql.exec !== 'function') {
      throw new RowError('no_rows', 'this object has no SQL storage', 501);
    }
    this.sql = sql;
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS rows (
         key TEXT PRIMARY KEY,
         kind TEXT NOT NULL,
         rev TEXT NOT NULL,
         seq INTEGER NOT NULL UNIQUE,
         iv TEXT NOT NULL,
         ct TEXT NOT NULL,
         bytes INTEGER NOT NULL
       )`
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS row_state (
         name TEXT PRIMARY KEY,
         value INTEGER NOT NULL
       )`
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS traffic (
         day TEXT PRIMARY KEY,
         reads INTEGER NOT NULL DEFAULT 0,
         writes INTEGER NOT NULL DEFAULT 0,
         conflicts INTEGER NOT NULL DEFAULT 0,
         throttles INTEGER NOT NULL DEFAULT 0
       )`
    );
    this.sql.exec(
      "INSERT INTO row_state (name, value) VALUES ('seq', 0) ON CONFLICT(name) DO NOTHING"
    );
  }

  head() {
    const row = this.sql.exec("SELECT value FROM row_state WHERE name = 'seq'").toArray()[0];
    return Number(row?.value ?? 0);
  }

  setHead(seq) {
    this.sql.exec("UPDATE row_state SET value = ? WHERE name = 'seq'", seq);
  }

  bytes() {
    const row = this.sql.exec('SELECT COALESCE(SUM(bytes), 0) AS total FROM rows').toArray()[0];
    return Number(row?.total ?? 0);
  }

  count() {
    const row = this.sql.exec('SELECT COUNT(*) AS total FROM rows').toArray()[0];
    return Number(row?.total ?? 0);
  }

  get(key) {
    const rows = this.sql.exec(
      'SELECT key, kind, rev, seq, iv, ct, bytes FROM rows WHERE key = ?',
      key
    ).toArray();
    return withSchema(rows[0] ?? null);
  }

  /**
   * Apply one batch of client rows and report what happened.
   *
   * A key that already holds an equal or newer revision is left alone and its current row is
   * returned, so a client that pushed stale data adopts the winner in the same round trip. Every
   * accepted row gets the next sequence; a batch that would pass the account's cap writes
   * nothing and returns the quota instead.
   */
  apply(rows, { maxBytes = Infinity } = {}) {
    if (!Array.isArray(rows)) throw new RowError('invalid', 'rows is a list');
    if (rows.length > MAX_SYNC_ROWS) {
      throw new RowError('too_many_rows', `a sync carries at most ${MAX_SYNC_ROWS} rows`, 413);
    }
    for (const row of rows) assertRowShape(row);

    /* Plan before writing: a batch that would exceed the cap must not leave a prefix behind, and
       a stale row must not consume a sequence. */
    const plans = [];
    const conflicts = [];
    let delta = 0;
    for (const row of rows) {
      const current = this.get(row.key);
      if (current && current.rev >= row.rev) {
        conflicts.push(current);
        continue;
      }
      const bytes = rowChars(row);
      delta += bytes - (current?.bytes ?? 0);
      plans.push({ row, bytes });
    }

    const used = this.bytes();
    if (used + delta > maxBytes) {
      return { head: this.head(), applied: [], conflicts, quota: { limit: maxBytes, used } };
    }

    const applied = [];
    for (const plan of plans) {
      const seq = this.head() + 1;
      this.setHead(seq);
      this.sql.exec(
        `INSERT INTO rows (key, kind, rev, seq, iv, ct, bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           kind = excluded.kind,
           rev = excluded.rev,
           seq = excluded.seq,
           iv = excluded.iv,
           ct = excluded.ct,
           bytes = excluded.bytes`,
        plan.row.key,
        plan.row.kind,
        plan.row.rev,
        seq,
        plan.row.iv,
        plan.row.ct,
        plan.bytes
      );
      applied.push(plan.row.key);
    }

    return { head: this.head(), applied, conflicts };
  }

  /**
   * The rows whose last change is after `since`, oldest sequence first.
   *
   * One row carries its latest sequence, so a row changed twice after `since` is returned once,
   * with the newest content. `next` is the sequence to pass on the next page, or null when this
   * page ended the feed.
   */
  changesSince(since, limit) {
    const rows = this.sql
      .exec(
        `SELECT key, kind, rev, seq, iv, ct
         FROM rows
         WHERE seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
        since,
        limit
      )
      .toArray()
      .map(withSchema);
    return { rows, next: rows.length === limit ? rows[rows.length - 1].seq : null };
  }

  /** The rows in key order, for a new device's one-time hydration. */
  manifest(limit, cursor = '') {
    const rows = this.sql
      .exec(
        `SELECT key, kind, rev, seq, iv, ct
         FROM rows
         WHERE key > ?
         ORDER BY key ASC
         LIMIT ?`,
        cursor,
        limit
      )
      .toArray()
      .map(withSchema);
    return { rows, next: rows.length === limit ? rows[rows.length - 1].key : null };
  }

  stats() {
    return { rows: this.count(), bytes: this.bytes(), head: this.head() };
  }

  /**
   * One request counted for the operator page. The column is chosen from a fixed set; a caller
   * cannot name another one. `day` is the UTC day the account object saw the request.
   */
  countTraffic(kind, day) {
    if (!TRAFFIC.has(kind)) throw new RowError('invalid', `"${kind}" is not a traffic count`);
    this.sql.exec(
      `INSERT INTO traffic (day, ${kind}) VALUES (?, 1)
       ON CONFLICT(day) DO UPDATE SET ${kind} = ${kind} + 1`,
      day
    );
  }

  traffic(day) {
    const row = this.sql.exec('SELECT * FROM traffic WHERE day = ?', day).toArray()[0];
    return {
      day,
      reads: Number(row?.reads ?? 0),
      writes: Number(row?.writes ?? 0),
      conflicts: Number(row?.conflicts ?? 0),
      throttles: Number(row?.throttles ?? 0)
    };
  }

  clear() {
    this.sql.exec('DELETE FROM rows');
    this.sql.exec('DELETE FROM traffic');
    this.setHead(0);
  }
}
