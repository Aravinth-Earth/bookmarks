/**
 * Bookmarks — the Worker in front of the app.
 *
 * Two jobs: serve the static app through the ASSETS binding while adding the site's security
 * headers, and hand /api/* to the handlers below.
 *
 * Nothing here can read a vault. A bookmark, a name, a count and an icon arrive as ciphertext
 * sealed in the browser under a key derived from a phrase this process never sees — the v1 blob or
 * the v2 rows. The account id and the auth secret are the only account-shaped values it holds, and
 * neither opens anything.
 */

import { aboutPage } from './about.js';
import { docsPage } from './docs.js';
import { localeFor, localisePage } from './i18n.js';
import { legalPage } from './legal.js';
import { logEvent } from './events.js';
import { cachedVerdict, rememberVerdict } from './dns-cache.js';
import { MAX_ACCOUNT_BODY, MAX_SMALL_BODY, MAX_VAULT_BODY, MAX_VISIT_BODY } from './vault.js';

/* The app is the whole of its own origin: the page sits at `/`, so there is no prefix to strip and
   no path to redirect. The path it was first served under is an unknown path here now, and the
   site's host does not reach this Worker at all — retired, not redirected. */
const APP_HOST = 'bookmarks.332321.xyz';
const API_PREFIX = '/api';

/* Where to report a vulnerability, published where a researcher looks first. No token and no
   account: the address is the one the legal pages already give. */
const SECURITY_TXT = [
  'Contact: mailto:aravinth@332321.xyz',
  'Expires: 2027-12-02T00:00:00.000Z',
  'Preferred-Languages: en',
  'Canonical: https://bookmarks.332321.xyz/.well-known/security.txt',
  ''
].join('\n');

/* The same policy the rest of the site's Worker-served apps carry, and the reason no inline
   script exists in this app: `script-src 'self'` would refuse one. `img-src` allows data: so a
   stored icon is a data URI inside the sealed blob, never a request to a bookmarked site. */
const SECURITY_HEADERS = {
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
    /* A browser that somehow reached this page over http would upgrade every subresource rather
       than load it in the clear. */
    'upgrade-insecure-requests'
  ].join('; '),
  'referrer-policy': 'strict-origin-when-cross-origin',
  /* The vault is for people who were given its address; the guide is the part that may be found, and it sets its own
     value after these headers are applied. */
  'x-robots-tag': 'noindex, nofollow',
  'x-content-type-options': 'nosniff',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'cross-origin-opener-policy': 'same-origin',
  /* The app is one origin; nothing it serves is meant to be embedded elsewhere. */
  'cross-origin-resource-policy': 'same-origin',
  /* One year, which is the shortest max-age the HSTS preload list accepts: six months with `preload` asked browsers to
     submit a policy they would then have to renew, and the zone's own HSTS setting states the same year. */
  'strict-transport-security': 'max-age=31536000; includeSubDomains; preload',
  /* Stated here so the zone supplies neither: `frame-ancestors` above is the modern answer, and this is the older one a
     scanner and an old browser still read. The filter below is off, deliberately — it is not a defence and it breaks
     pages — so a browser is told that rather than left to guess. */
  'x-frame-options': 'DENY',
  'x-xss-protection': '0'
};

/* The cache policy every served asset carries, set here so a rule beside the asset tree cannot make
   an old page immutable: the browser revalidates, and an `etag` turns that into a 304. */
const ASSET_CACHE = 'public, max-age=0, must-revalidate';

/* What an asset response may contribute to the response this Worker returns.
 *
 * The asset tree can carry a header rule of its own, which adds and replaces headers on every asset
 * response; those headers would otherwise be copied out as though this file had set them. Only the
 * representation metadata a browser needs to read and revalidate the bytes is taken, and every
 * other header is decided below. Nothing here states a policy, a permission or a cache lifetime. */
const ASSET_HEADERS = [
  'accept-ranges',
  'content-encoding',
  'content-language',
  'content-length',
  'content-range',
  'content-type',
  'etag',
  'last-modified',
  'vary'
];

function assetHeaders(response) {
  const headers = new Headers();
  for (const name of ASSET_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

/** The site's security policy, set on a response that is about to reach a browser. */
function securityHeaders(headers = new Headers()) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  return headers;
}

/**
 * A JSON answer, with the same policy every other answer carries.
 *
 * It used to be the one class that composed its own headers, so an API refusal, a 421 and a 500 left without the policy
 * the page and the assets state — two sources of policy, and the weaker one won on the JSON paths. Every answer now
 * leaves through this boundary; a caller's own headers are added on top, never instead.
 */
function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: securityHeaders(
      new Headers({
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...headers
      })
    )
  });
}

/**
 * The refusal for a verb a route does not answer.
 *
 * `allow` is what makes the 405 usable: the status alone tells a caller it was wrong and nothing
 * about how to be right, and one that reads only the status retries the same verb.
 */
function methodNotAllowed(methods) {
  return json({ error: 'method' }, 405, { allow: methods.join(', ') });
}

/**
 * The ceiling every outbound fetch is counted against, whatever source asks for it.
 *
 * A counter held against one address is only as strong as the address it names: one IPv6
 * allocation is a /64 of addresses, and a cheap pool is many addresses, so a caller who can
 * change address spends a fresh budget each time. This second counter is held against one key
 * for the whole service, so the total rate at which the proxy leaves this origin is bounded
 * however many sources exist. It sits at ten times one source's ceiling: a single caller cannot
 * spend the whole budget, and a location serving many genuine readers is not throttled by it.
 */
export const FETCH_CEILING = { binding: 'FETCH_ALL_LIMIT', limit: 300, period: 10 };

/**
 * The source a counter is held against.
 *
 * An IPv4 address is one source. An IPv6 address is one of the 2^64 addresses in a /64, which is
 * what one allocation gets, so every address in a /64 is counted as that /64; otherwise a caller
 * with one allocation spends a fresh budget from each address in it. An address that cannot be
 * read is counted as itself.
 */
function sourceGroup(address) {
  const text = String(address).trim();
  if (!text.includes(':')) return text;

  const bytes = ipv6Bytes(text);
  if (!bytes) return text;

  /* An IPv4-mapped address is its IPv4 address, so it groups with the same caller arriving over
     IPv4 rather than with every other mapped address. */
  if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return bytes.slice(12).join('.');
  }

  const prefix = bytes.slice(0, 8).map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${prefix}::/64`;
}

/**
 * The counter a source has spent, or null when it has room.
 *
 * The counter is held against a digest of the class name and the source, so no address is
 * stored and none is logged. A class whose binding is absent is not counted; `npm run check`
 * refuses that state in the configuration a deploy would ship.
 */
async function overLimit(env, className, request) {
  const rule = LIMITS[className];
  const binding = env?.[rule.binding];
  if (!binding) return null;

  /* A laptop is not a source to defend against. The dev server rewrites the request to the route's
     own host, so there is no loopback address left to test; the dev machine instead says so in its
     own `.dev.vars`, which is not committed. Nothing in `[vars]` may carry the switch — check.mjs
     refuses a deploy that does — so the deployed Worker cannot be put in this state. */
  if (String(env?.RATE_LIMIT_DISABLED ?? '').toLowerCase() === 'true') return null;

  /* Asked first, so a service that has spent its whole budget does not go on spending the
     per-source counters it no longer needs. */
  if (className === 'fetch') {
    const ceiling = env?.[FETCH_CEILING.binding];
    if (ceiling) {
      const { success } = await ceiling.limit({ key: 'every-source' });
      if (!success) return FETCH_CEILING;
    }
  }

  const address = sourceGroup(request.headers.get('cf-connecting-ip') ?? '');
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${className}\n${address}`)
  );
  const { success } = await binding.limit({ key: toBase64Url(new Uint8Array(digest)) });
  return success ? null : rule;
}

/* 429 and nothing else: the class is refused before its route runs, so the refusal writes
   nothing and fetches nothing on the caller's behalf. */
function tooMany(rule) {
  return json({ error: 'rate_limited' }, 429, { 'retry-after': String(rule.period) });
}

/**
 * The source a sign-in is counted against, as a digest keyed to the account it is forwarded for.
 *
 * The edge writes `cf-connecting-ip` on every request, and the object keys a failed proof on
 * this value so one place cannot spend another's attempts. The digest is an HMAC under the
 * account id, so a value read from a log line says nothing about which address produced it, and
 * two accounts reached from one address carry unrelated values. Only the digest is forwarded, so
 * the object never holds an address, and the header is set here rather than passed through: a
 * value the caller sent is replaced, not read.
 */
async function sourceDigest(request, accountId) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(accountId),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`vault\n${request.headers.get('cf-connecting-ip') ?? ''}`)
  );
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The caller's request again, at the object, carrying the source the Worker decided on. */
function forwardTo(stub, target, request, source, { local = false } = {}) {
  /* A WebSocket upgrade is forwarded as the request itself: the runtime's handshake rides on
     headers a reconstructed Request would have to preserve byte for byte, and this route reads
     no source. Every other route gets the source header, set here rather than trusted from the
     caller. */
  if (new URL(target).pathname === '/socket') {
    return stub.fetch(new Request(target, request));
  }
  const headers = new Headers(request.headers);
  /* A caller can send any header, so the admission is removed first and only the Worker's own
     answer puts it back: a public request must not be able to claim it came from this machine. */
  headers.delete('x-local-admission');
  if (local) headers.set('x-local-admission', '1');
  headers.set('x-vault-source', source);

  const init = { method: request.method, headers };
  /* A verb that is defined as body-less cannot be given one: the constructor refuses to build
     the request, so attaching a body to a GET or HEAD turns the caller's mistake into an
     exception here. The body belongs only to the verbs whose method allows it. */
  if (request.body && request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
    /* A body that arrives as a stream has to say it is sent once. */
    init.duplex = 'half';
  }
  return stub.fetch(new Request(target, init));
}

/**
 * Run a route unless its source is over the class's ceiling.
 *
 * The refusal writes one line naming the class and the length of the window the caller has to
 * wait, and nothing about the caller: no address, no digest of one, no path.
 */
async function limited(env, className, request, run) {
  const spent = className ? await overLimit(env, className, request) : null;
  if (spent) {
    await logEvent('rate_limited', {
      route: className,
      reason: 'over_limit',
      retry_after: spent.period
    });
    return tooMany(spent);
  }
  return run();
}

/* The page is served at one prefix and that prefix is known here, so the 404 is generated in
   this file: its link back to the app and the site's security headers then match the rest of
   what the Worker returns, rather than whatever the asset binding would answer on its own. */
function notFound() {
  return new Response(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Not found</title>
<style>
  :root { color-scheme: dark light; }
  body { margin: 0; background: #0d1117; color: #e6edf3;
         font: 16px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 42rem; margin: 0 auto; padding: 3rem 1.25rem; }
  h1 { margin: 0 0 0.5rem; font-size: 2rem; }
  p { color: #989ea7; }
  a { color: #649dff; }
</style>
</head>
<body>
<main>
  <h1>Not found</h1>
  <p>That page does not exist.</p>
  <p><a href="/">Back to Bookmarks</a></p>
</main>
</body>
</html>
`, {
    status: 404,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
  });
}

/**
 * The API. Every response is same-origin, so the page needs no CORS and the CSP needs no
 * exception. Only GETs read; every write is a POST or PUT with a JSON body.
 *
 * `/a/<accountId>/…` is forwarded to that account's Durable Object, which is where the nonce,
 * the session and the sealed vault live. That object also has operator routes, but they are
 * reachable only through a Durable Object binding: a public `/a/<id>/admin-…` path is a 404
 * and never reaches the object.
 */
/* The two shapes an account id may have, told apart by length alone: 22 case-sensitive base64url
   characters is the id a phrase hashed to before an account could be created from a key, and 64
   lowercase hex is the id a public key hashes to now. Both name an object here. */
const ACCOUNT_ID = /^(?:[A-Za-z0-9_-]{22}|[0-9a-f]{64})$/;

const ICON_PATH = '/icon';
/* A page's own <title>, so the add form can suggest a name instead of showing a bare host. */
const TITLE_PATH = '/title';
const TITLE_MAX_CHARS = 120;
const ICON_MAX_BYTES = 512 * 1024;
const MAX_ICON_CANDIDATES = 10;
/* A DNS-over-HTTPS answer for one name is a few hundred bytes; a megabyte is already a resolver that is not
   answering the question that was asked. */
const DOH_MAX_BYTES = 64 * 1024;
const ICON_PAGE_MAX_BYTES = 256 * 1024;
const ICON_TIMEOUT_MS = 10_000;
const ICON_TYPES = new Set([
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/png',
  'image/svg+xml',
  'image/jpeg',
  'image/webp',
  'image/gif'
]);

/**
 * What one source may spend per class, and the binding that counts it.
 *
 * The ceilings are the cost model: a sign-in request spends as much of its minute as eighteen
 * icon fetches, or six vault requests. The routes that write, or that fetch somewhere else,
 * are the ones a caller may spend least of. Each binding is a [[ratelimits]] entry in
 * wrangler.toml with the same name, limit and period; `npm run check` fails when they differ.
 */
/* Counters are held by the edge location that answers a request, so each number is a ceiling
   per location rather than a global one. One source held on a single location is limited
   exactly; one spread across locations can reach a multiple of it. */
export const LIMITS = {
  /* Two requests make one creation, so ten a minute was five tries: one typo spent a third of the budget.
     Twenty leaves room for ten tries a minute and still bounds a script. */
  signin: { binding: 'SIGNIN_LIMIT', limit: 20, period: 60 },
  fetch: { binding: 'FETCH_LIMIT', limit: 30, period: 10 },
  vault: { binding: 'VAULT_LIMIT', limit: 60, period: 60 },
  usage: { binding: 'USAGE_LIMIT', limit: 60, period: 60 }
};

/* The class each route is counted as. Anything absent here is answered without a counter:
   /health reads two constants, and an unknown path is a 404. */
const ROUTE_CLASS = {
  '/account': 'signin',
  '/challenge': 'signin',
  '/login': 'signin',
  /* Deleting proves the phrase, so it spends the same budget as the route that checks one. */
  '/delete': 'signin',
  '/logout': 'vault',
  '/pause': 'vault',
  '/sessions': 'vault',
  '/status': 'signin',
  '/vault': 'vault',
  '/visits': 'vault',
  '/sync': 'vault',
  '/changes': 'vault',
  '/manifest': 'vault',
  '/socket': 'vault',
  '/usage': 'usage',
  [ICON_PATH]: 'fetch',
  [TITLE_PATH]: 'fetch'
};

/**
 * The class a route path is counted as.
 *
 * Most routes are one segment, but ending one place is `/sessions/<id>`, whose tail names a
 * placeholder rather than a route. Its class is the first segment's, so the whole family shares
 * the one budget it is documented under.
 */
function classOfRoute(path) {
  return ROUTE_CLASS[path] ?? ROUTE_CLASS[`/${path.split('/')[1]}`] ?? null;
}

/**
 * The class an API path is counted as, for a boundary line written after dispatch threw.
 *
 * The path is read the same way `handleApi` reads it — the direct route, or the route after
 * `/a/<accountId>` — so a boundary line names the class whose route failed rather than a guess.
 */
function routeClassOf(pathname) {
  const path = pathname.slice(API_PREFIX.length);
  const direct = classOfRoute(path);
  if (direct) return direct;

  const forwarded = path.match(/^\/a\/[^/]+\/(.+)$/);
  return (forwarded && classOfRoute(`/${forwarded[1]}`)) || 'api';
}

/** The account an API path names, if it names one that is well formed. */
function accountOf(pathname) {
  const match = pathname.slice(API_PREFIX.length).match(/^\/a\/([^/]+)\//);
  return match && ACCOUNT_ID.test(match[1]) ? match[1] : undefined;
}

/* A browser-shaped agent: some sites answer a custom string with a bot wall, even for a favicon. */
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/* A hostname, not a URL: no scheme, no port, no path, no IP literal, no single label. */
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

/* At most three redirects are followed, so a chain cannot be used to keep asking.
   A fourth Location is the end of the chain. */
const MAX_REDIRECTS = 3;

/* ---------------------------------------------------------- destination policy */

/**
 * Where the icon and title proxies may be sent.
 *
 * Both routes take a hostname from the caller and fetch it, so the destination is checked at
 * the first hop and again after every redirect. Two checks are made, cheapest first:
 *
 * 1. The name. IP literals, which the URL parser has already normalised before this sees them;
 *    names reserved for private use; wildcard resolvers that carry an address inside the name
 *    (nip.io and its relatives); cloud metadata-service names; and any dotted quad embedded in
 *    a longer name.
 * 2. The answer. A public-looking name can have an A or AAAA record for loopback, RFC1918,
 *    link-local, CGNAT, multicast or a metadata service, and the runtime would connect to it
 *    without complaint. Every host is therefore resolved over DNS over HTTPS before it is
 *    fetched, and refused when any returned address is one the literal rules already refuse.
 *
 * A hop that names a port is refused as well. The caller names a hostname, never a port, and the
 * two proxies speak to the default TLS port only; a Location such as `https://host:8443/…` would
 * otherwise let one caller sweep ports on any host the service can resolve.
 *
 * The resolution is a separate query from the connection the runtime opens, so the answer that
 * was checked and the address that is connected to are not guaranteed to be the same one: a
 * record that changes between the lookup and the fetch (DNS rebinding) can still reach an
 * address this code never saw. Closing that needs a fetch pinned to the checked address, which
 * the Workers fetch API does not expose. The window is narrowed, not closed.
 */
const PRIVATE_SUFFIXES = [
  '.internal',
  '.local',
  '.localhost',
  '.localdomain',
  '.home.arpa',
  '.lan',
  '.intranet',
  '.corp',
  '.private',
  '.home',
  '.test',
  '.invalid',
  '.example',
  '.svc'
];

/* Hosts whose whole purpose is to answer with an address written in the name. */
const WILDCARD_HOSTS = [
  '.nip.io',
  '.sslip.io',
  '.xip.io',
  '.traefik.me',
  '.lvh.me',
  '.localtest.me',
  '.vcap.me',
  '.localhost.direct',
  /* Public wildcard resolvers: every label under them answers with loopback. `local.gd` serves
     a public address at its apex today, but no label under it is a real destination. */
  '.localho.st',
  '.local.gd'
];

/* Names of the metadata services that answer from inside a network, not the public internet. */
const METADATA_HOSTS = new Set([
  'metadata',
  'instance-data',
  'metadata.goog',
  'metadata.google.internal',
  'metadata.azure.internal',
  'metadata.tencentyun.com',
  'metadata.oraclecloud.com',
  'kubernetes.default.svc'
]);

/** Four decimal octets, or null. A URL has already normalised octets, so plain decimal is enough. */
function parseIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return null;

  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/** Private, loopback, link-local, CGNAT, documentation, multicast or reserved IPv4. */
function ipv4Refused([a, b, c]) {
  return (
    a === 0 || /* "this network", and 0.0.0.0 itself */
    a === 10 || /* private */
    a === 127 || /* loopback */
    (a === 100 && b >= 64 && b <= 127) || /* carrier-grade NAT */
    (a === 169 && b === 254) || /* link-local, where cloud metadata lives */
    (a === 172 && b >= 16 && b <= 31) || /* private */
    (a === 192 && b === 0 && (c === 0 || c === 2)) || /* protocol assignments, documentation */
    (a === 192 && b === 168) || /* private */
    (a === 198 && (b === 18 || b === 19)) || /* benchmarking */
    (a === 198 && b === 51 && c === 100) || /* documentation */
    (a === 203 && b === 0 && c === 113) || /* documentation */
    a >= 224 /* multicast, reserved, broadcast */
  );
}

/** Sixteen bytes of an IPv6 literal, or null. Accepts `::`, a full form and a dotted-quad tail. */
function ipv6Bytes(text) {
  let value = text.toLowerCase();

  const embedded = value.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (embedded) {
    const octets = embedded.slice(1).map(Number);
    if (octets.some((octet) => octet > 255)) return null;
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    value = `${value.slice(0, -embedded[0].length)}${high}:${low}`;
  }

  const halves = value.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] === '' ? [] : halves[0].split(':');
  const right = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;

  const groups = [...left, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...right];
  if (groups.length !== 8) return null;

  const bytes = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const word = Number.parseInt(group, 16);
    bytes.push(word >> 8, word & 0xff);
  }
  return bytes;
}

/** Loopback, unspecified, unique-local, link-local, multicast, documentation, or a tunnel. */
function ipv6Refused(bytes) {
  const first = bytes[0];
  const second = bytes[1];
  const zero = (from, to) => bytes.slice(from, to).every((byte) => byte === 0);
  const ipv4At = (at) => ipv4Refused(bytes.slice(at, at + 4));

  if (zero(0, 16)) return true; /* :: */
  if (zero(0, 15) && bytes[15] === 1) return true; /* ::1 */
  if ((first & 0xfe) === 0xfc) return true; /* fc00::/7, unique local */
  if (first === 0xfe && (second & 0xc0) === 0x80) return true; /* fe80::/10, link-local */
  if (first === 0xff) return true; /* multicast */
  if (first === 0x20 && second === 0x02) return true; /* 6to4, an IPv4 address inside the name */

  if (first === 0x20 && second === 0x01) {
    if (bytes[2] === 0x0d && bytes[3] === 0xb8) return true; /* documentation */
    if (zero(2, 8)) return true; /* Teredo */
  }

  if (first === 0x01 && second === 0x00 && zero(2, 8)) return true; /* 100::/64 discard */

  /* IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96) addresses are their IPv4 address. */
  if (zero(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return ipv4At(12);
  if (zero(0, 12)) return ipv4At(12);

  /* NAT64 carries an IPv4 address in the last four bytes too. */
  if (first === 0x00 && second === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && zero(4, 12)) {
    return ipv4At(12);
  }

  return false;
}

/**
 * True when a URL names a port other than the default one for its scheme.
 *
 * The two proxies exist to read an icon and a title over ordinary https, and the caller names a
 * hostname with no port. A Location that adds one — `https://host:8443/…` — would make the
 * service a port probe against any host it can resolve, so such a hop is refused rather than
 * followed. The URL parser drops an explicit `:443` for https, so a non-empty `port` is always a
 * port the caller did not name.
 */
function portRefused(url) {
  return url.port !== '';
}

/**
 * True when a destination must not be contacted.
 *
 * Accepts a URL's `hostname` (an IPv6 literal still carries its brackets) or a header value.
 * A trailing dot is dropped, because `example.com.` names the same host as `example.com`, and
 * the suffix rules would otherwise miss it.
 */
function destinationRefused(hostname) {
  const host = String(hostname)
    .toLowerCase()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.$/, '');
  if (host === '') return true;

  if (host.includes(':')) {
    const bytes = ipv6Bytes(host);
    return bytes === null || ipv6Refused(bytes);
  }

  const literal = parseIpv4(host);
  if (literal) return ipv4Refused(literal);

  if (METADATA_HOSTS.has(host)) return true;

  for (const suffix of [...PRIVATE_SUFFIXES, ...WILDCARD_HOSTS]) {
    if (host === suffix.slice(1) || host.endsWith(suffix)) return true;
  }

  /* A private dotted quad can also sit in the middle of a longer name, as wildcard resolvers
     publish it. Any four-label window that parses as a refused address refuses the host. */
  const labels = host.split('.');
  for (let at = 0; at + 4 <= labels.length; at += 1) {
    const embedded = parseIpv4(labels.slice(at, at + 4).join('.'));
    if (embedded && ipv4Refused(embedded)) return true;
  }

  return false;
}

/* ----------------------------------------------------- destination resolution */

/* The resolver the proxies ask before a fetch. The runtime has no resolver in the request path,
   so the name is turned into addresses here, over DNS over HTTPS with JSON answers. */
const DOH_ENDPOINT = 'https://cloudflare-dns.com/dns-query';


/** True when a resolved address is private, or is not an address at all. */
function addressRefused(address) {
  const literal = parseIpv4(address);
  if (literal) return ipv4Refused(literal);

  const bytes = ipv6Bytes(address);
  return bytes === null || ipv6Refused(bytes);
}

/**
 * The addresses one DoH answer names, `[]` when the name has no record of that type, or null
 * when the answer cannot be read and the destination therefore cannot be vouched for.
 *
 * Fail closed: a non-200 status, a body that is not a DNS answer, a `Status` other than 0 (a
 * name that does not exist, a failing resolver) and an `Answer` that is not an array are all
 * null. `Status` 0 with no `Answer` at all is NODATA for the type asked, which is normal for a
 * name with only an A or only an AAAA record; it is the two answers together that must name at
 * least one address.
 */
async function dohAddresses(host, type, signal) {
  let response;
  try {
    response = await fetch(`${DOH_ENDPOINT}?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: 'application/dns-json' },
      redirect: 'manual',
      signal
    });
  } catch {
    return null;
  }

  if (response.status !== 200) {
    if (response.body) await response.body.cancel().catch(() => {});
    return null;
  }

  /* The resolver's reply is the one outbound body in this path with no byte cap: it decides whether a host may be
     fetched at all, so a body that never ends is held in memory until the request's deadline fires. It is read
     through the same capped reader the icon and title routes use, and a reply over the cap is refused. */
  let body;
  try {
    const bytes = await readCapped(response, DOH_MAX_BYTES, signal);
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }

  if (!body || typeof body !== 'object' || body.Status !== 0) return null;
  if (body.Answer === undefined) return [];
  if (!Array.isArray(body.Answer)) return null;

  const recordType = type === 'A' ? 1 : 28;
  const addresses = [];
  for (const answer of body.Answer) {
    if (!answer || typeof answer !== 'object' || answer.type !== recordType) continue;
    if (typeof answer.data !== 'string') return null;
    addresses.push(answer.data);
  }
  return addresses;
}

/** Resolve a hostname and answer whether it must not be contacted. */
async function lookupRefused(host, signal) {
  const [v4, v6] = await Promise.all([
    dohAddresses(host, 'A', signal),
    dohAddresses(host, 'AAAA', signal)
  ]);

  /* A lookup cut short by the request's own deadline is that request's timeout, not a verdict
     about the host; the route answers it the way it answers any fetch that ran out of time. */
  if ((v4 === null || v6 === null) && signal?.aborted) throw new Error('aborted');
  if (v4 === null || v6 === null) return true;

  const addresses = [...v4, ...v6];
  /* No address at all is nothing to vouch for. */
  if (addresses.length === 0) return true;

  return addresses.some(addressRefused);
}

/**
 * Whether a hostname must not be fetched because of what it resolves to.
 *
 * An address literal is decided by the literal rules alone; there is nothing to look up. Every
 * other name is resolved, and the verdict — allowed or refused — is remembered for DNS_TTL_MS.
 * A resolution that cannot be completed refuses: a check that did not happen cannot vouch for
 * the destination.
 */
async function resolvesRefused(hostname, signal) {
  const host = String(hostname)
    .toLowerCase()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.$/, '');
  if (host === '') return true;
  if (parseIpv4(host) || host.includes(':')) return destinationRefused(host);

  const cached = cachedVerdict(host);
  if (cached !== null) return cached;

  const refused = await lookupRefused(host, signal);
  rememberVerdict(host, refused);
  return refused;
}

function toBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * The hash a caller puts in the URL instead of the hostname it is asking about.
 *
 * It is not a privacy control and must not be described as one: SHA-256 of a hostname is a lookup away
 * from the hostname itself for anybody holding a list of sites, and the client has to compute it, so it
 * cannot be keyed. What it does is keep a hostname out of the address bar and out of the request line,
 * while the host travels in a header. Counted in the logs, it is still a fingerprint of the site.
 */
async function hostHash(hostname) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(hostname));
  return toBase64Url(new Uint8Array(digest));
}

/* The wait for an upstream host. A binding may shorten it: the tests hold the same code to a few
   hundred milliseconds rather than ten seconds. */
function iconTimeoutOf(env) {
  const ms = Number(env?.ICON_TIMEOUT_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : ICON_TIMEOUT_MS;
}

/**
 * One step of a stream read, given up at once when the request aborts.
 *
 * Aborting a fetch stops a request that has not answered, and the runtime also errors a body
 * that already started arriving. This race does not rely on that: a host that sends a byte every
 * few seconds is still a stream that would otherwise keep the invocation alive, so the read is
 * abandoned here the moment the signal fires. The reader is cancelled alongside, so the bytes
 * nobody will read stop being received.
 */
function untilAborted(read, signal) {
  if (!signal) return read;

  return new Promise((resolve, reject) => {
    const aborted = () => reject(new Error('aborted'));
    if (signal.aborted) {
      aborted();
      return;
    }

    signal.addEventListener('abort', aborted, { once: true });
    read.then(
      (step) => {
        signal.removeEventListener('abort', aborted);
        resolve(step);
      },
      (error) => {
        signal.removeEventListener('abort', aborted);
        reject(error);
      }
    );
  });
}

/** Read at most `max` bytes, cancelling the stream the moment it exceeds the cap. */
/**
 * The first `max` bytes of a response, then stop reading.
 *
 * A page is worth reading only as far as its <head>: refusing a body because the whole document
 * is over the cap is why sites with large pages (github.com, itsfoss.com) answered "no icon" and
 * had no title to offer. Images still go through readCapped, where a short read would corrupt.
 */
async function readPrefix(response, max, signal) {
  if (!response.body) return new Uint8Array(0);

  const reader = response.body.getReader();
  const close = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', close, { once: true });

  const chunks = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await untilAborted(reader.read(), signal);
      if (done) break;

      const room = max - total;
      if (value.byteLength >= room) {
        chunks.push(value.subarray(0, room));
        total += room;
        await reader.cancel();
        break;
      }

      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    signal?.removeEventListener('abort', close);
  }

  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/**
 * Copy at most the room left under `max` from `chunk` into `destination` at `offset`.
 *
 * The caller holds one buffer sized for `max`, so a chunk that overshoots the room must never be
 * written whole: only `max - offset` of its bytes are kept, and the overshoot is reported so the
 * caller can cancel the source rather than buffer the rest of it. Nothing past the room is read.
 */
export function copyRoom(destination, chunk, offset, max) {
  const room = Math.max(0, max - offset);
  const copied = Math.min(chunk.byteLength, room);
  if (copied > 0) destination.set(chunk.subarray(0, copied), offset);
  return { copied, exceeded: chunk.byteLength > copied };
}

/**
 * The icon bytes, refusing and cancelling a source that sends more than `max`.
 *
 * The destination is allocated for `max` up front and every chunk is cut to the room left in it
 * before it is kept, so the memory this holds is bounded by the cap rather than by the largest
 * chunk an upstream chooses to send. A source that overshoots answers `null`, which the caller
 * turns into a refused icon.
 */
async function readCapped(response, max, signal) {
  if (!response.body) return new Uint8Array(0);

  const reader = response.body.getReader();
  const close = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', close, { once: true });

  const bytes = new Uint8Array(max);
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await untilAborted(reader.read(), signal);
      if (done) break;

      const { copied, exceeded } = copyRoom(bytes, value, total, max);
      total += copied;
      if (exceeded) {
        await reader.cancel();
        return null;
      }
    }
  } finally {
    signal?.removeEventListener('abort', close);
  }

  return bytes.subarray(0, total);
}

function iconTypeOf(response) {
  const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  return ICON_TYPES.has(type) ? type : null;
}

/**
 * Fetch one URL, following at most MAX_REDIRECTS redirects by hand.
 *
 * `redirect: 'follow'` lets a page answer with a Location that reaches a host the caller was
 * never allowed to name, and the runtime would not check it. Every hop is therefore checked
 * before it is asked: https only, on the default port, and a destination the same rules accept.
 * A refused hop ends the chain with `null`, which the caller treats as no answer.
 *
 * `wikipedia.org` serves its icon from `en.wikipedia.org`, so redirects are still followed by
 * hand; the local runtime does not complete that chain on its own.
 *
 * Returns the response and the URL it came from, so a relative href resolves against where the
 * page actually ended up.
 */
async function fetchChain(target, init, signal) {
  let current = new URL(target);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (current.protocol !== 'https:' || portRefused(current)) return null;
    if (destinationRefused(current.hostname)) return null;
    /* A public name can answer with a private address; the answer is checked before the fetch,
       on the first hop and on every redirect. */
    if (await resolvesRefused(current.hostname, signal)) return null;

    const response = await fetch(current.toString(), { ...init, redirect: 'manual', signal });

    if (response.status < 300 || response.status >= 400) return { response, url: current };

    const location = response.headers.get('location');
    if (!location) return null;

    if (response.body) await response.body.cancel().catch(() => {});

    try {
      current = new URL(location, current);
    } catch {
      return null;
    }
  }

  return null;
}

async function followToImage(target, signal) {
  const step = await fetchChain(
    target,
    { headers: { accept: 'image/*', 'user-agent': USER_AGENT } },
    signal
  );
  return step ? step.response : null;
}

/** One attribute from a link tag, quoted or bare. */
function linkAttribute(tag, name) {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const match = tag.match(pattern);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '').replace(/&amp;/gi, '&') : '';
}

/** A declared URL, resolved against the page and held to the same https/destination rules. */
function usableIconUrl(href, base) {
  if (typeof href !== 'string' || href.trim() === '') return null;
  try {
    const url = new URL(href.trim(), base);
    if (url.protocol !== 'https:' || portRefused(url)) return null;
    if (destinationRefused(url.hostname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Every icon a page declares, in document order, plus any manifests it names. */
async function discoverIcons(hostname, signal) {
  const pageUrl = `https://${hostname}/`;

  let step;
  try {
    step = await fetchChain(
      pageUrl,
      { headers: { accept: 'text/html', 'user-agent': USER_AGENT } },
      signal
    );
  } catch {
    /* A page that ran out of time is the same refusal the icon route reports; this helper
       answers it as "no declared icon", so the line is written here. A host that simply could
       not be reached is an ordinary miss and writes nothing. */
    if (signal?.aborted) {
      await logEvent('proxy_refused', { route: ROUTE_CLASS[ICON_PATH], reason: 'timeout' });
    }
    return { icons: [], manifests: [] };
  }

  if (!step || !step.response.ok) return { icons: [], manifests: [] };
  const page = step.response;
  const pageType = (page.headers.get('content-type') ?? '').toLowerCase();
  if (!pageType.includes('text/html')) return { icons: [], manifests: [] };

  const bytes = await readPrefix(page, ICON_PAGE_MAX_BYTES, signal);
  const html = new TextDecoder().decode(bytes);
  const icons = [];
  const manifests = [];

  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = linkAttribute(tag, 'rel').toLowerCase();
    const href = linkAttribute(tag, 'href');
    if (href === '') continue;
    if (rel.includes('icon')) {
      const url = usableIconUrl(href, step.url);
      if (url && !icons.includes(url)) icons.push(url);
    } else if (rel.includes('manifest')) {
      const url = usableIconUrl(href, step.url);
      if (url && !manifests.includes(url)) manifests.push(url);
    }
    if (icons.length >= MAX_ICON_CANDIDATES) break;
  }

  return { icons, manifests: manifests.slice(0, 2) };
}

/** The icon URLs a web manifest names, in its own order. */
async function manifestIcons(manifestUrl, signal) {
  let step;
  try {
    step = await fetchChain(
      manifestUrl,
      { headers: { accept: 'application/manifest+json, application/json', 'user-agent': USER_AGENT } },
      signal
    );
  } catch {
    return [];
  }
  if (!step || !step.response.ok) return [];

  const bytes = await readPrefix(step.response, ICON_PAGE_MAX_BYTES, signal);
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return [];
  }
  if (!manifest || !Array.isArray(manifest.icons)) return [];

  const urls = [];
  for (const entry of manifest.icons) {
    const url = usableIconUrl(entry?.src, step.url);
    if (url && !urls.includes(url)) urls.push(url);
    if (urls.length >= 4) break;
  }
  return urls;
}

/**
 * A refusal from one of the two proxy routes: one line, then the same 400 it always answered.
 *
 * `reason` is one of the fixed codes: bad_host, blocked_host or bad_hash. The hostname the
 * caller supplied is never part of the line — it is the one value on this route that belongs to
 * the caller.
 */
async function proxyRefused(reason) {
  await logEvent('proxy_refused', { route: ROUTE_CLASS[ICON_PATH], reason });

  /* A request that names no host, or a hash that does not belong to the host it names, is a bug or a tamper: this
     page produces neither. Those keep their 400. */
  if (reason === 'bad_hash' || reason === 'no_host') return json({ error: reason }, 400);

  /* A host the proxy will not visit is an answer, not a page error. The ordinary case — a bookmark to a machine on
     the reader's own network — asked a question and was told no, and a 4xx prints a red line in the console for it.
     204 says "nothing to show", which is exactly what the page does with it; the reason stays in the header and in
     the event log, where an operator looks. */
  return new Response(null, {
    status: 204,
    headers: securityHeaders(
      new Headers({
        'x-proxy': 'refused',
        'x-proxy-reason': reason
      })
    )
  });
}

/**
 * The icon service.
 *
 * The hostname travels in a header, not the query string, and the URL carries only its SHA-256.
 * That keeps the domain out of the request path — which is the part Cloudflare's logs record —
 * and gives every host one stable URL. The hash is re-derived here, so a caller cannot name a
 * host under a key that host does not produce.
 *
 * The Worker is the only party that contacts the bookmarked site: it asks the host for
 * `/favicon.ico`, then for the icon the page declares, following redirects. A host that answers
 * with neither is asked again a week later, and only while the vault still has no icon for it.
 * No hostname is logged by this code.
 */
async function handleIcon(request, url, timeoutMs = ICON_TIMEOUT_MS) {
  if (request.method !== 'GET') return methodNotAllowed(['GET']);

  const hostname = (request.headers.get('x-icon-host') ?? '').trim();
  /* No host at all is a caller bug, not a bookmark: that one stays loud. A host the person typed is answered quietly. */
  if (hostname === '') return proxyRefused('no_host');
  if (!HOSTNAME.test(hostname)) return proxyRefused('bad_host');
  if (destinationRefused(hostname)) return proxyRefused('blocked_host');

  const claimed = url.searchParams.get('h') ?? '';
  if (claimed !== (await hostHash(hostname))) return proxyRefused('bad_hash');

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);

  /* Everything the host sends is read inside this block, and the timer is cleared only once the
     read has finished or thrown: a host that answers with headers and then trickles its body
     would otherwise keep the invocation alive with no bound. */
  try {
    /* The name checks above cannot see a public-looking name that answers with a private
       address. The lookup is part of this request, and its refusal keeps the shape the name
       check already answers. */
    if (await resolvesRefused(hostname, abort.signal)) return proxyRefused('blocked_host');

    let tooLarge = false;
    let icon = null;
    const tried = new Set();
    const consider = async (target) => {
      if (!target || tried.has(target) || tried.size >= MAX_ICON_CANDIDATES) return null;
      tried.add(target);

      const response = await followToImage(target, abort.signal);
      if (!response) return null;
      const type = iconTypeOf(response);
      if (!response.ok || !type) {
        if (response.body) await response.body.cancel().catch(() => {});
        return null;
      }

      const declaredLength = Number(response.headers.get('content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > ICON_MAX_BYTES) {
        if (response.body) await response.body.cancel().catch(() => {});
        tooLarge = true;
        return null;
      }

      const bytes = await readCapped(response, ICON_MAX_BYTES, abort.signal);
      if (!bytes) {
        tooLarge = true;
        return null;
      }
      return bytes.byteLength === 0 ? null : { bytes, type };
    };

    icon = await consider(`https://${hostname}/favicon.ico`);

    /* A page may declare several icons. The first can be a broken SVG or a 404; the next is the
       one every other browser shows. */
    let discovered = { icons: [], manifests: [] };
    if (!icon) {
      discovered = await discoverIcons(hostname, abort.signal);
      for (const candidate of discovered.icons) {
        icon = await consider(candidate);
        if (icon) break;
      }
    }

    /* A web manifest often names an icon the page itself does not. */
    if (!icon) {
      for (const manifest of discovered.manifests) {
        for (const candidate of await manifestIcons(manifest, abort.signal)) {
          icon = await consider(candidate);
          if (icon) break;
        }
        if (icon) break;
      }
    }

    if (!icon) {
      /* "This host has no icon" is an answer, not an error: 204 keeps the browser's console quiet.
         A source we found but could not keep is still a 413. */
      return new Response(null, {
        status: tooLarge ? 413 : 204,
        headers: { 'cache-control': 'public, max-age=600' }
      });
    }

    return new Response(icon.bytes, {
      status: 200,
      headers: {
        'content-type': icon.type,
        'content-length': String(icon.bytes.byteLength),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        /* These bytes come from a host the caller named, and one of the accepted types is SVG,
           which can carry script. The page only ever reads an icon as a subresource, so it is
           answered as a download; and a browser that did navigate to it lands in an opaque
           origin where nothing loads and no script runs, rather than on our origin beside the
           sealed vault. */
        'content-disposition': 'attachment',
        'content-security-policy': "default-src 'none'; sandbox"
      }
    });
  } catch {
    /* The timeout abort and a failed connection are the two ways this route gives up on a host
       it was allowed to ask. The reason says which, and the host is not named. */
    await logEvent('proxy_refused', {
      route: ROUTE_CLASS[ICON_PATH],
      reason: abort.signal.aborted ? 'timeout' : 'fetch_failed'
    });
    return new Response(null, {
      status: 502,
      headers: { 'cache-control': 'public, max-age=300' }
    });
  } finally {
    clearTimeout(timer);
  }
}

/** The handful of entities that actually turn up inside a <title>, decoded. */
function decodeEntities(text) {
  const fromCode = (value) => {
    try {
      return String.fromCodePoint(value);
    } catch {
      return '';
    }
  };

  return String(text)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => fromCode(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => fromCode(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

/**
 * The characters a stored name must not carry.
 *
 * The C0 and C1 controls, the soft hyphen, the Arabic letter mark, the bidi overrides and
 * isolates, the zero-width marks, the deprecated format characters and a byte-order mark: each
 * of them can make a name render as something other than its characters, and none of them is
 * part of a page's name.
 */
const TITLE_UNSAFE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g;

/**
 * A title as a name the vault can hold.
 *
 * Entities are decoded first, so an escape cannot smuggle in a character the raw form does not
 * name. Then the characters above are removed, every run of whitespace becomes one space, the
 * text is normalised, and the cap counts characters rather than UTF-16 units: a name that ends
 * in an emoji is not cut through the middle of it, and an unpaired surrogate — a code unit
 * without its partner, which is what a truncated match leaves behind — is dropped rather than
 * stored.
 */
function cleanTitle(text) {
  const chars = Array.from(
    decodeEntities(text).replace(TITLE_UNSAFE, '').replace(/\s+/g, ' ').normalize('NFC')
  ).filter((char) => {
    const code = char.codePointAt(0);
    return code < 0xd800 || code > 0xdfff;
  });

  return chars.slice(0, TITLE_MAX_CHARS).join('').trim();
}

/**
 * The head of a document: everything before `</head>` or the body, whichever comes first.
 *
 * A document that names neither is read whole, because a fragment has no head to point at.
 */
function headOf(html) {
  const end = html.search(/<\/head\s*>|<body\b/i);
  return end === -1 ? html : html.slice(0, end);
}

/**
 * A document with its comments and its script and style bodies removed.
 *
 * A host can write `<title>` inside any of them, and the first one in the file would otherwise
 * be taken as the name of a page that never renders it.
 */
function withoutBodies(html) {
  return html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ');
}

/**
 * The page's own title, read from the same document the icon discovery already reads.
 *
 * Only the origin is fetched, never a path a caller names, so this cannot be pointed at an
 * arbitrary URL on someone's server; the answer is one short string and nothing else.
 */
async function fetchPageTitle(hostname, signal) {
  let step;
  try {
    step = await fetchChain(
      `https://${hostname}/`,
      { headers: { accept: 'text/html', 'user-agent': USER_AGENT } },
      signal
    );
  } catch {
    /* The title route answers a timeout as "no title", so the refusal is recorded here. */
    if (signal?.aborted) {
      await logEvent('proxy_refused', { route: ROUTE_CLASS[TITLE_PATH], reason: 'timeout' });
    }
    return null;
  }

  if (!step || !step.response.ok) return null;
  const page = step.response;
  const type = (page.headers.get('content-type') ?? '').toLowerCase();
  if (!type.includes('text/html')) return null;

  const bytes = await readPrefix(page, ICON_PAGE_MAX_BYTES, signal);

  const html = new TextDecoder().decode(bytes);
  /* Only the head is read, and only after the parts a browser never renders as a title are
     gone: a host otherwise dictates the name a page displays. */
  const match = withoutBodies(headOf(html)).match(/<title[^>]*>([\s\S]{0,400}?)<\/title>/i);
  if (!match) return null;

  const title = cleanTitle(match[1]);
  return title === '' ? null : title;
}

/**
 * `GET /api/title` with `x-page-host` and `h = sha256(host)`.
 *
 * The same shape as the icon route: the host travels in a header, the URL carries only its hash,
 * and nothing about the caller, an account or a vault is involved. The hash keeps the hostname out
 * of the address bar; it does not hide it from somebody who holds the logs and a list of sites.
 */
async function handleTitle(request, url, timeoutMs = ICON_TIMEOUT_MS) {
  if (request.method !== 'GET') return methodNotAllowed(['GET']);

  const hostname = (request.headers.get('x-page-host') ?? '').trim();
  if (hostname === '') return proxyRefused('no_host');
  if (!HOSTNAME.test(hostname)) return proxyRefused('bad_host');
  if (destinationRefused(hostname)) return proxyRefused('blocked_host');

  const claimed = url.searchParams.get('h') ?? '';
  if (claimed !== (await hostHash(hostname))) return proxyRefused('bad_hash');

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);

  try {
    /* Same lookup as the icon route: the name is not enough to vouch for the destination. */
    if (await resolvesRefused(hostname, abort.signal)) return proxyRefused('blocked_host');

    const title = await fetchPageTitle(hostname, abort.signal);
    /* The answer names a host the caller chose, so it is not something a browser may keep: the
       URL above it is only a hash of that name. */
    return title
      ? json({ title }, 200, {
          'content-security-policy': "default-src 'none'",
          'x-content-type-options': 'nosniff'
        })
      /* The same reasoning as the icon: no title is an answer, so it is a 204 and not a console error. */
      : new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  } catch {
    await logEvent('proxy_refused', {
      route: ROUTE_CLASS[TITLE_PATH],
      reason: abort.signal.aborted ? 'timeout' : 'fetch_failed'
    });
    return json({ error: 'failed' }, 502);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What the Registry knows about one id, or null when it cannot say.
 *
 * A Durable Object comes into being the moment it is named, so the question has to be asked before
 * that — but only the object is the authority on an account. A registry that throws, answers a
 * status, or answers something that is not a yes/no therefore yields nothing, and the request goes
 * on to the object exactly as it always did: this check is a resource guard, and a guard that turns
 * a hiccup into an outage is worse than the waste it saves.
 */
async function reservedAtRegistry(env, accountId) {
  try {
    const registry = env.REGISTRY;
    const stub = registry.get(registry.idFromName('registry'));
    const response = await stub.fetch(
      new Request(`https://registry/exists?account=${encodeURIComponent(accountId)}`)
    );
    if (response.status !== 200) return null;

    const answer = await response.json();
    if (typeof answer?.exists !== 'boolean' || typeof answer?.room !== 'boolean') return null;
    return { exists: answer.exists, room: answer.room };
  } catch {
    return null;
  }
}

/* Optional usage events. The endpoint is deliberately quiet: a malformed or disabled event is
   not worth an error a page has to handle, and it never records an address or a user agent. */
const USAGE_INSTALL = /^[A-Za-z0-9_-]{16,64}$/;
const USAGE_EVENTS = new Set(['create', 'open', 'delete']);
const USAGE_FORMATS = new Set(['argon2id-v1', 'pbkdf2-v1']);
const USAGE_BUCKETS = new Set(['0', '1-10', '11-50', '51-200', '201-500', '500+']);
const USAGE_PLATFORMS = new Set(['mobile', 'desktop']);

async function usageHash(secret, install) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(install));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function handleUsage(request, env) {
  const quiet = () => new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  if (!env.USAGE || typeof env.USAGE_SECRET !== 'string' || env.USAGE_SECRET.length < 32) {
    return quiet();
  }

  /* A JSON content type is the one a cross-origin page cannot send without a preflight this
     route does not answer, so a blind form POST stops here instead of spending an event. */
  const type = (request.headers.get('content-type') ?? '').toLowerCase();
  if (!type.startsWith('application/json')) {
    return json({ error: 'unsupported_media_type' }, 415);
  }

  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > 2048) return quiet();
  const text = await request.text();
  if (text.length > 2048) return quiet();

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return quiet();
  }
  if (body?.v !== 1 || !USAGE_EVENTS.has(body.event) || !USAGE_INSTALL.test(body.install ?? '')) {
    return quiet();
  }

  const event = body.event;
  const bookmarks = Number.isInteger(body.bookmarks) && body.bookmarks >= 0 && body.bookmarks <= 1_000_000
    ? body.bookmarks
    : null;
  const bucket = USAGE_BUCKETS.has(body.bucket) ? body.bucket : '0';
  const country = /^[A-Z]{2}$/.test(request.cf?.country ?? '') ? request.cf.country : 'ZZ';

  const payload = {
    id: await usageHash(env.USAGE_SECRET, body.install),
    event,
    app: typeof body.app === 'string' && body.app !== '' ? body.app.slice(0, 24) : 'unknown',
    format: USAGE_FORMATS.has(body.format) ? body.format : 'argon2id-v1',
    words: body.words === 13 ? 13 : 20,
    bucket,
    bookmarks,
    sync: body.sync === true,
    platform: USAGE_PLATFORMS.has(body.platform) ? body.platform : 'desktop',
    tier: body.tier === 'detail' ? 'detail' : 'basic',
    country
  };

  try {
    const stub = env.USAGE.get(env.USAGE.idFromName('usage'));
    await stub.fetch(
      new Request('https://usage/event', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      })
    );
  } catch {
    /* Counting is an enhancement; a failure never reaches the page. */
  }
  return quiet();
}

async function handleApi(request, env, url) {
  const path = url.pathname.slice(API_PREFIX.length);

  /* The browser suite needs one code per profile and there is no operator page in that harness.
     The route exists only when the dev server was started with E2E=true; a production deploy
     never sets it. */
  if (path === '/e2e/invite') {
    if (env.E2E !== 'true') return json({ error: 'not_found' }, 404);
    if (request.method !== 'POST') return methodNotAllowed(['POST']);
    if (!env.REGISTRY) return json({ error: 'no_registry' }, 503);

    const registry = env.REGISTRY.get(env.REGISTRY.idFromName('registry'));
    const answer = await registry.fetch(new Request('https://registry/invites/new', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 1 })
    }));
    const body = await answer.json().catch(() => ({}));
    if (!answer.ok) return json(body, answer.status);
    return json({ code: Array.isArray(body.codes) ? body.codes[0] : '' });
  }

  if (path === '/health') {
    /* Named rather than answered for every verb: a health check is a read, and a write to it is a
       caller's mistake worth reporting instead of answering with the same JSON. The answer names
       liveness only; the version lives in the repository, not on a public endpoint. */
    if (request.method !== 'GET') return methodNotAllowed(['GET']);
    /* A server started on this machine with LOCAL=true says so, and only then does a new vault
       begin with sync on. Nothing else is named: no version, no account. */
    return json(isLocalServer(env, url) ? { ok: true, local: true } : { ok: true });
  }

  if (path === '/usage') {
    if (request.method !== 'POST') return methodNotAllowed(['POST']);
    return limited(env, 'usage', request, () => handleUsage(request, env));
  }

  if (path === ICON_PATH) {
    return limited(env, ROUTE_CLASS[ICON_PATH], request, () =>
      handleIcon(request, url, iconTimeoutOf(env))
    );
  }
  if (path === TITLE_PATH) {
    return limited(env, ROUTE_CLASS[TITLE_PATH], request, () =>
      handleTitle(request, url, iconTimeoutOf(env))
    );
  }

  if (path.startsWith('/a/')) {
    const rest = path.slice('/a/'.length);
    const slash = rest.indexOf('/');
    if (slash === -1) return json({ error: 'not_found' }, 404);

    let accountId = rest.slice(0, slash);
    if (!ACCOUNT_ID.test(accountId)) {
      /* The value named cannot be an account, so no object is asked and nothing is counted
         against one: the refusal is the whole answer, and the line carries no handle for it. */
      await logEvent('account_refused', { route: routeClassOf(url.pathname), reason: 'invalid' });
      return json({ error: 'bad_account' }, 400);
    }

    /* The object's operator routes answer only a Worker bound to it; through the public API
       they do not exist. */
    const forward = rest.slice(slash);
    if (forward.startsWith('/admin-')) return json({ error: 'not_found' }, 404);

    /* Ending a session is the one forwarded write a page elsewhere can make a browser send with
       a plain form. The object answers only a POST so no URL alone can cause it; this is what
       makes that POST have to come from this app. It is checked before the Registry is asked and
       before the object is reached, so a refused request costs neither. */
    if (forward === '/logout' && !fromThisOrigin(request, url)) return foreignOrigin();

    /* A body on a verb whose method is defined as body-less is the caller's mistake, not a fault
       of this server: no read in this API takes one, so nothing that arrives with it is meant for
       any route here. Named as such rather than forwarded, because forwarding it fails inside the
       fetch API and would be answered as an internal error. */
    if ((request.method === 'GET' || request.method === 'HEAD') && request.body) {
      return json({ error: 'unexpected_body' }, 400);
    }

    /* Every route the object answers to this API is in `ROUTE_CLASS`; the operator routes were
       refused above. A forward path with no class is therefore a path the object would answer 404
       to, and answering it here is the same 404 without a Registry question and without naming an
       object: a path that cannot be answered must not be worth asking about. */
    const className = classOfRoute(forward);
    if (!className) return json({ error: 'not_found' }, 404);

    /* The caller's stream is forwarded untouched, so an upload over the cap is aborted by the
       runtime somewhere in the middle and reaches the caller as a network fault rather than a
       refusal — and a network fault is what makes a client retry the whole blob. The declared
       length is therefore refused here, before anything is sent on. The object's own check stays
       as the backstop, because a caller can omit the length or lie about it. */
    const cap = forward === '/vault' || forward === '/sync'
      ? MAX_VAULT_BODY
      : forward === '/visits'
        ? MAX_VISIT_BODY
      : forward === '/account'
          ? MAX_ACCOUNT_BODY
          : MAX_SMALL_BODY;
    const declared = Number(request.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > cap) return json({ error: 'too_large' }, 413);

    /* The counter is spent before the Registry is asked, not after. The Registry is one object for
       the whole service and every account path is put to it before an object is named, so a
       question asked first is load a caller over its budget still causes — and a 404 for an id
       that was never reserved would cost that read every time, with nothing counting how many
       times. Refused here, the request writes nothing, asks nothing and names nothing. */
    return limited(env, className, request, async () => {
      /* An id that was never reserved has no account behind it, and no object either — asking the
         runtime for that object by name is what creates it, so the question is put to the Registry
         first. Creation is the one route allowed to bring an id into existence, and it is also the
         one route that can be told the cap is full before an object is made to say it. Anything
         else about an unknown id is a 404, which is what the client already reads as "no account".
         With no Registry bound, or no usable answer from it, nothing is refused: see the helper. */
      const known = env.REGISTRY ? await reservedAtRegistry(env, accountId) : null;
      if (known) {
        if (!known.exists && forward !== '/account') return json({ error: 'no_account' }, 404);
        /* The object still holds the authoritative check; this only keeps a full server from
           paying for an object that would refuse on its first request. Same code it would have
           answered. */
        if (!known.exists && !known.room) return json({ error: 'full' }, 429);
      }

      const stub = env.VAULTS.get(env.VAULTS.idFromName(accountId));
      const target = new URL(`https://vault${forward}`, 'https://vault');
      /* The object's feed routes read their page from the query, and `forward` is only the path.
         Carrying the caller's search here keeps `?since=` and `?cursor=` intact. */
      target.search = url.search;
      return forwardTo(stub, target, request, await sourceDigest(request, accountId), {
        local: isLocalServer(env, url)
      });
    });
  }

  return json({ error: 'not_found' }, 404);
}

/* The app answers on its own host and nowhere else. One origin, one vault: if this Worker were also bound to the
   site's host, a page there would open a second, empty vault with the same phrase, and the person would see their
   bookmarks missing. The dev server is loopback, which is why that is allowed. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function onItsOwnHost(hostname) {
  return hostname === APP_HOST || LOOPBACK_HOSTS.has(hostname);
}

/* The one moment a server admits an account without an invite: it was started for this machine
   (`LOCAL=true`) and the request arrived on loopback. Both halves are required, so a deployed
   Worker with the var set still answers the public host with the invite it always asked for.
   The value is accepted as the string the CLI writes or the boolean a config may hold. */
function isLocalServer(env, url) {
  const mode = env?.LOCAL;
  return (mode === 'true' || mode === true) && LOOPBACK_HOSTS.has(url.hostname);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (!onItsOwnHost(url.hostname)) return json({ error: 'wrong_host' }, 421);

    /* No path redirect: `/` is the app, and any other path is either an asset or a 404. The path
       this app was first served under has no route and no handler, so it cannot come back. */
    if (url.pathname === API_PREFIX || url.pathname.startsWith(`${API_PREFIX}/`)) {
      try {
        return await handleApi(request, env, url);
      } catch {
        /* One line at the boundary, then the same 500 the caller always got. The class and the
           account are read from the path, so an exception inside an object is attributable
           without naming the account or the route's arguments. */
        await logEvent('server_error', {
          route: routeClassOf(url.pathname),
          reason: 'unhandled',
          account: accountOf(url.pathname)
        });
        return json({ error: 'internal' }, 500);
      }
    }

    /* The product introduction: one page with no state and no script, indexable like the guide. */
    if (url.pathname === '/about' || url.pathname === '/about/') {
      const page = aboutPage(url.pathname);
      if (page) {
        const language = localeFor(request, url);
        const headers = securityHeaders(new Headers({ 'content-type': 'text/html; charset=utf-8' }));
        headers.set('cache-control', 'public, max-age=300');
        headers.set('vary', 'accept-language');
        headers.set('content-language', language);
        headers.set('x-robots-tag', 'index, follow');
        headers.set('link', `<https://bookmarks.332321.xyz${page.canonical}>; rel="canonical"`);
        return new Response(localisePage(page.html, language), { status: 200, headers });
      }
    }

    /* Privacy and terms: read-only, indexable pages that state the boundaries of the three optional layers. */
    if (url.pathname === '/legal' || url.pathname === '/legal/' || /^\/legal\/[a-z-]+\/?$/.test(url.pathname)) {
      const page = legalPage(url.pathname);
      if (page) {
        const language = localeFor(request, url);
        const headers = securityHeaders(new Headers({ 'content-type': 'text/html; charset=utf-8' }));
        headers.set('cache-control', 'public, max-age=300');
        headers.set('vary', 'accept-language');
        headers.set('content-language', language);
        headers.set('x-robots-tag', 'index, follow');
        headers.set('link', `<https://bookmarks.332321.xyz${page.canonical}>; rel="canonical"`);
        return new Response(localisePage(page.html, language), { status: 200, headers });
      }
    }

    /* The guide: plain HTML from one template, on this origin. `docs.css` is the one asset under `/docs/`, so a path
       with a dot in its last segment is left to the assets below. */
    if (url.pathname === '/docs' || url.pathname === '/docs/' || /^\/docs\/[a-z-]+$/.test(url.pathname)) {
      const page = docsPage(url.pathname);
      if (page) {
        const language = localeFor(request, url);
        const headers = securityHeaders(new Headers({ 'content-type': 'text/html; charset=utf-8' }));
        headers.set('cache-control', 'public, max-age=300');
        headers.set('vary', 'accept-language');
        headers.set('content-language', language);
        /* The app is noindex; the guide is the part that may be found. */
        headers.set('x-robots-tag', 'index, follow');
        headers.set('link', `<https://bookmarks.332321.xyz${page.canonical}>; rel="canonical"`);
        return new Response(localisePage(page.html, language), { status: 200, headers });
      }
    }

    /* The extension's privacy policy is a static page, but it carries words like every other
       page on this origin, so it passes through the same language step while staying an asset. */
    if (url.pathname === '/privacy/') {
      const asset = await env.ASSETS.fetch(new Request(new URL('/privacy/', url.origin), request));
      if (asset.ok) {
        const language = localeFor(request, url);
        const headers = securityHeaders(assetHeaders(asset));
        headers.set('vary', 'accept-language');
        headers.set('content-language', language);
        return new Response(localisePage(await asset.text(), language), { status: 200, headers });
      }
    }

    /* `/.well-known/security.txt` is a plain file at a fixed address, served before the asset
       tree so a dot-directory cannot turn into a 404. */
    if (url.pathname === '/.well-known/security.txt') {
      const headers = securityHeaders(
        new Headers({
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'public, max-age=3600'
        })
      );
      return new Response(SECURITY_TXT, { status: 200, headers });
    }

    /* `html_handling = "auto-trailing-slash"` answers `/index.html` with a 307 to `/`, which is a
       redirect for a file that is already the page. Serving the root document under both names
       keeps it one answer, and keeps the offline shell's copy from being a redirect. */
    const pathname = url.pathname === '/index.html' ? '/' : url.pathname;
    const assetUrl = new URL(pathname + url.search, url.origin);
    const response = await env.ASSETS.fetch(new Request(assetUrl, request));

    /* The 404 body is this file's document, so the asset response's headers describe bytes that are
       no longer sent and are not carried over. */
    if (response.status === 404) {
      const page = notFound();
      const headers = securityHeaders(new Headers(page.headers));
      return new Response(page.body, { status: 404, headers });
    }

    const headers = securityHeaders(assetHeaders(response));
    /* The guide's own files are not the app shell: they change with a guide edit and nothing else, and a guide is read
       without a vault, often from a search result. The HTML already lives five minutes; its picture and styles can live
       longer, which is what keeps a second visit from re-downloading the screenshot. */
    const docsImage = /^\/docs\/img\/[a-z0-9-]+\.(?:png|jpe?g|webp|svg)$/.test(pathname);
    const docsCode = /^\/docs\/docs\.(?:css|js)$/.test(pathname);
    headers.set(
      'cache-control',
      docsImage
        ? 'public, max-age=86400'
        : docsCode
          ? 'public, max-age=3600'
          : ASSET_CACHE
    );
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  }
};

/**
 * Whether a request came from this app's own origin.
 *
 * A browser states `Origin` on every POST it sends, including one that a form on another page
 * caused: that form is a simple request, so the browser sends it without asking this server
 * first, and the stated origin is the only part of it the page elsewhere cannot choose. A
 * request with no `Origin` falls back to `Referer`, which browsers send for the same kinds of
 * navigation. One with neither came from a script or a client rather than a page, and is left
 * to the session token it must present anyway.
 *
 * An origin that is present but unreadable — `null` from a sandboxed frame, or a malformed
 * `Referer` — is not this app's, so it is refused rather than treated as absent.
 */
function fromThisOrigin(request, url) {
  const stated = request.headers.get('origin') ?? request.headers.get('referer');
  if (stated === null) return true;
  try {
    return new URL(stated).origin === url.origin;
  } catch {
    return false;
  }
}

/** The refusal a state-changing request from somewhere else is owed. */
function foreignOrigin() {
  return json({ error: 'forbidden_origin' }, 403);
}

/** The classes the bindings in wrangler.toml name. */
export { Vault } from './vault.js';
export { Registry } from './registry.js';
export { Usage } from './usage.js';
