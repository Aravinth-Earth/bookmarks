/**
 * A static file server for the offline end-to-end suite.
 *
 * It serves `public/` exactly as written, with no Worker, no API and no rewriting: the offline specs at
 * `tests/e2e/offline-*.spec.mjs` load the page from here and assert what the app does with nothing behind it. Loopback
 * only. Usage: `node scripts/offline-server.mjs [port] [dir]`.
 */

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

const port = Number(process.argv[2] ?? process.env.OFFLINE_PORT ?? 8792);
const root = resolve(process.argv[3] ?? 'public');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8'
};

function insideRoot(pathname) {
  const target = resolve(join(root, normalize(pathname)));
  return target === root || target.startsWith(root + sep) ? target : null;
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
    let target = insideRoot(decodeURIComponent(url.pathname));
    if (target === null) {
      response.writeHead(403, { 'content-type': 'text/plain' });
      response.end('forbidden');
      return;
    }
    let info = await stat(target).catch(() => null);
    if (info?.isDirectory()) {
      target = join(target, 'index.html');
      info = await stat(target).catch(() => null);
    }
    if (!info?.isFile()) {
      /* The app's own 404 is the page; a static server cannot render it, so say 404 plainly. This is what the app
         sees from any host that does not answer /e.js or /api/* either. */
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found');
      return;
    }
    const body = await readFile(target);
    response.writeHead(200, {
      'content-type': TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream',
      'cache-control': 'no-store'
    });
    response.end(request.method === 'HEAD' ? undefined : body);
  } catch {
    response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('error');
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`offline server: http://127.0.0.1:${port}/ from ${root}`);
});
