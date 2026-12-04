/**
 * Bookmarks — optional usage counts.
 *
 * One instance holds the aggregates every installation may send after it opts in: a random
 * installation id (already hashed by the Worker), the vault format, the app version, a bookmark
 * count or bucket, whether sync is on, the platform class, and the first/last day it was seen.
 * Nothing here names a person, an account, a phrase, a URL or a bookmark.
 *
 * A `delete` event removes the installation row; the daily counters that already happened stay,
 * unlinked. Raw rows are pruned after 90 days without a sighting; daily counters after two years.
 */

const DAY_MS = 86_400_000;
const RAW_DAYS = 90;
const DAILY_DAYS = 730;
const PRUNE_MS = 6 * 60 * 60 * 1000;

export const BUCKETS = Object.freeze(['0', '1-10', '11-50', '51-200', '201-500', '500+']);
export const FORMATS = Object.freeze(['argon2id-v1', 'pbkdf2-v1']);

function dayOf(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function dayBefore(ms, days) {
  return dayOf(ms - days * DAY_MS);
}

function bucketFor(count) {
  if (!Number.isInteger(count) || count <= 0) return '0';
  if (count <= 10) return '1-10';
  if (count <= 50) return '11-50';
  if (count <= 200) return '51-200';
  if (count <= 500) return '201-500';
  return '500+';
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

export class Usage {
  constructor(ctx, env, options = {}) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.now = options.now ?? (() => Date.now());
    this.schema();
  }

  schema() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS installs (
      id TEXT PRIMARY KEY,
      first_day TEXT NOT NULL,
      last_day TEXT NOT NULL,
      app TEXT NOT NULL,
      format TEXT NOT NULL,
      words INTEGER NOT NULL,
      bucket TEXT NOT NULL,
      bookmarks INTEGER,
      sync INTEGER NOT NULL,
      platform TEXT NOT NULL,
      tier TEXT NOT NULL DEFAULT 'basic'
    )`);
    /* A pre-tier deployment has the same table without the column; add it once. */
    try {
      this.sql.exec("ALTER TABLE installs ADD COLUMN tier TEXT NOT NULL DEFAULT 'basic'");
    } catch {
      /* already present */
    }
    this.sql.exec(`CREATE TABLE IF NOT EXISTS daily (
      day TEXT NOT NULL,
      country TEXT NOT NULL,
      app TEXT NOT NULL,
      format TEXT NOT NULL,
      sync INTEGER NOT NULL,
      platform TEXT NOT NULL,
      created INTEGER NOT NULL DEFAULT 0,
      opened INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, country, app, format, sync, platform)
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/event' && request.method === 'POST') {
      const body = await request.json().catch(() => null);
      if (!body) return json({ error: 'invalid' }, 400);
      return this.event(body);
    }
    if (url.pathname === '/summary' && request.method === 'GET') {
      const asked = Number(url.searchParams.get('days'));
      const days = asked === 7 || asked === 30 || asked === 90 ? asked : 30;
      return json(this.summary(days));
    }
    return json({ error: 'not_found' }, 404);
  }

  event(body) {
    const now = this.now();
    const day = dayOf(now);
    const event = body.event;
    if (event !== 'create' && event !== 'open' && event !== 'delete') {
      return json({ error: 'invalid' }, 400);
    }

    const app = typeof body.app === 'string' && body.app.length > 0 ? body.app.slice(0, 24) : 'unknown';
    const format = FORMATS.includes(body.format) ? body.format : 'argon2id-v1';
    const words = Number.isInteger(body.words) ? body.words : 20;
    const sync = body.sync === true ? 1 : 0;
    const platform = body.platform === 'mobile' ? 'mobile' : 'desktop';
    const country = /^[A-Z]{2}$/.test(body.country ?? '') ? body.country : 'ZZ';
    const id = typeof body.id === 'string' ? body.id : '';

    if (event === 'delete') {
      if (id !== '') this.sql.exec('DELETE FROM installs WHERE id = ?', id);
      this.sql.exec(
        `INSERT INTO daily (day, country, app, format, sync, platform, created, opened, deleted)
         VALUES (?, ?, ?, ?, ?, ?, 0, 0, 1)
         ON CONFLICT(day, country, app, format, sync, platform)
         DO UPDATE SET deleted = deleted + 1`,
        day, country, app, format, sync, platform
      );
      this.prune(now);
      return json({ ok: true });
    }

    if (id === '') return json({ error: 'invalid' }, 400);
    const exact = Number.isInteger(body.bookmarks) && body.bookmarks >= 0 ? body.bookmarks : null;
    const bucket = exact !== null ? bucketFor(exact) : BUCKETS.includes(body.bucket) ? body.bucket : '0';
    const tier = body.tier === 'detail' ? 'detail' : 'basic';

    this.sql.exec(
      `INSERT INTO installs (id, first_day, last_day, app, format, words, bucket, bookmarks, sync, platform, tier)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         last_day = excluded.last_day,
         app = excluded.app,
         format = excluded.format,
         words = excluded.words,
         bucket = excluded.bucket,
         bookmarks = excluded.bookmarks,
         sync = excluded.sync,
         platform = excluded.platform,
         tier = excluded.tier`,
      id, day, day, app, format, words, bucket, exact, sync, platform, tier
    );

    this.sql.exec(
      `INSERT INTO daily (day, country, app, format, sync, platform, created, opened, deleted)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0)
       ON CONFLICT(day, country, app, format, sync, platform)
       DO UPDATE SET created = created + excluded.created, opened = opened + 1`,
      day, country, app, format, sync, platform,
      event === 'create' ? 1 : 0
    );

    this.prune(now);
    return json({ ok: true });
  }

  prune(now) {
    const last = this.sql.exec("SELECT value FROM meta WHERE key = 'pruned_at'").toArray()[0]?.value;
    if (last && now - Number(last) < PRUNE_MS) return;
    this.sql.exec('DELETE FROM installs WHERE last_day < ?', dayBefore(now, RAW_DAYS));
    this.sql.exec('DELETE FROM daily WHERE day < ?', dayBefore(now, DAILY_DAYS));
    this.sql.exec(
      "INSERT INTO meta (key, value) VALUES ('pruned_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      String(now)
    );
  }

  summary(days = 30) {
    const range = days === 7 || days === 90 ? days : 30;
    const now = this.now();
    this.prune(now);
    const day1 = dayBefore(now, 1);
    const day7 = dayBefore(now, 7);
    const day30 = dayBefore(now, 30);
    const from = dayBefore(now, range);

    const one = (query, ...params) => this.sql.exec(query, ...params).toArray()[0] ?? {};
    const many = (query, ...params) => this.sql.exec(query, ...params).toArray();

    const vaults = Number(one('SELECT COUNT(*) AS n FROM installs').n) || 0;
    const active1 = Number(one('SELECT COUNT(*) AS n FROM installs WHERE last_day >= ?', day1).n) || 0;
    const active7 = Number(one('SELECT COUNT(*) AS n FROM installs WHERE last_day >= ?', day7).n) || 0;
    const active30 = Number(one('SELECT COUNT(*) AS n FROM installs WHERE last_day >= ?', day30).n) || 0;
    const new7 = Number(one('SELECT COUNT(*) AS n FROM installs WHERE first_day >= ?', day7).n) || 0;
    const new30 = Number(one('SELECT COUNT(*) AS n FROM installs WHERE first_day >= ?', day30).n) || 0;
    const exact = one('SELECT COUNT(bookmarks) AS vaults, COALESCE(SUM(bookmarks), 0) AS total FROM installs');
    const sync = one('SELECT COALESCE(SUM(sync), 0) AS on_count, COUNT(*) - COALESCE(SUM(sync), 0) AS off_count FROM installs');

    return {
      configured: true,
      generatedAt: now,
      range,
      totals: {
        vaults,
        active1,
        active7,
        active30,
        new7,
        new30,
        exactVaults: Number(exact.vaults) || 0,
        exactBookmarks: Number(exact.total) || 0
      },
      sync: { on: Number(sync.on_count) || 0, off: Number(sync.off_count) || 0 },
      formats: many('SELECT format, COUNT(*) AS vaults FROM installs GROUP BY format ORDER BY vaults DESC'),
      apps: many('SELECT app, COUNT(*) AS vaults FROM installs GROUP BY app ORDER BY vaults DESC LIMIT 12'),
      platforms: many('SELECT platform, COUNT(*) AS vaults FROM installs GROUP BY platform ORDER BY vaults DESC'),
      tiers: many('SELECT tier, COUNT(*) AS vaults FROM installs GROUP BY tier ORDER BY vaults DESC'),
      buckets: many('SELECT bucket, COUNT(*) AS vaults FROM installs GROUP BY bucket ORDER BY bucket'),
      exactBuckets: many(`SELECT
        CASE
          WHEN bookmarks <= 0 THEN '0'
          WHEN bookmarks <= 10 THEN '1-10'
          WHEN bookmarks <= 50 THEN '11-50'
          WHEN bookmarks <= 200 THEN '51-200'
          WHEN bookmarks <= 500 THEN '201-500'
          ELSE '500+'
        END AS bucket,
        COUNT(*) AS vaults
        FROM installs WHERE bookmarks IS NOT NULL GROUP BY bucket ORDER BY bucket`),
      countries: many(
        'SELECT country, SUM(opened) AS opens FROM daily WHERE day >= ? AND country != ? GROUP BY country ORDER BY opens DESC LIMIT 20',
        from, 'ZZ'
      ),
      daily: many(
        'SELECT day, SUM(created) AS created, SUM(opened) AS opened, SUM(deleted) AS deleted FROM daily WHERE day >= ? GROUP BY day ORDER BY day',
        from
      )
    };
  }
}
