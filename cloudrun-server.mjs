// Cloud Run & local HTTP server for the full static xxc2007.me introduction site.
// Zero external dependencies; keeps tools/serve.mjs and production nginx configs untouched.
import { createServer } from 'node:http';
import { createReadStream, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';

const parsedPort = Number(process.env.PORT || 8080);
const PORT = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536 ? parsedPort : 8080;
const HOST = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
const ROOT = realpathSync(resolve(import.meta.dirname));

const ALLOWED_ROOT_FILES = new Set(['index.html', '404.html', 'robots.txt', 'sitemap.xml']);
const ALLOWED_ROOT_DIRS = new Set(['en', 'assets']);

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.mp4': 'video/mp4',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
});

const NOINDEX_ROBOTS = Buffer.from('User-agent: *\nDisallow: /\n', 'utf8');

function isNoindexRequest(req) {
  if (process.env.K_SERVICE || process.env.NOINDEX === '1') return true;
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  return /(?:^|\.)(?:run\.app|cloud\.run)$/i.test(host);
}

function baseHeaders(noindex) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  };
  if (noindex) headers['X-Robots-Tag'] = 'noindex, nofollow';
  return headers;
}

function sendText(req, res, code, text, headers = {}, contentType = 'text/plain; charset=utf-8') {
  const body = Buffer.from(text, 'utf8');
  res.writeHead(code, {
    'Content-Type': contentType,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function resolveSafePath(segments) {
  let current = ROOT;
  for (const segment of segments) {
    current = join(current, segment);
    let lst;
    try {
      lst = lstatSync(current);
    } catch {
      return null;
    }
    if (lst.isSymbolicLink()) return null;
  }
  let real;
  try {
    real = realpathSync(current);
  } catch {
    return null;
  }
  if (real !== ROOT && !real.startsWith(ROOT + sep)) return null;
  let stat;
  try {
    stat = lstatSync(real);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink()) return null;
  return { path: real, stat };
}

function loadNotFoundBody() {
  const resolved = resolveSafePath(['404.html']);
  if (!resolved || !resolved.stat.isFile()) return null;
  try {
    return readFileSync(resolved.path);
  } catch {
    return null;
  }
}

const NOT_FOUND_HTML = loadNotFoundBody();

function sendNotFound(req, res, headers) {
  if (NOT_FOUND_HTML) {
    res.writeHead(404, {
      'Content-Type': MIME['.html'],
      'Content-Length': NOT_FOUND_HTML.length,
      'Cache-Control': 'no-cache',
      ...headers,
    });
    res.end(req.method === 'HEAD' ? undefined : NOT_FOUND_HTML);
    return;
  }
  sendText(req, res, 404, 'Not Found', headers);
}

function cacheControlFor(filePath, searchParams) {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.html' || ext === '.txt' || ext === '.xml') return 'no-cache';
  const v = searchParams.get('v') || '';
  if (/^[0-9a-f]{8}$/i.test(v)) return 'public, max-age=31536000, immutable';
  return 'public, max-age=14400';
}

function parseRange(rangeHeader, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
  if (!match) return { invalid: true };
  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return { invalid: true };
  if (size === 0) return { invalid: true };

  let start;
  let end;
  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    if (!Number.isSafeInteger(start) || start >= size) return { invalid: true };
    if (rawEnd === '') {
      end = size - 1;
    } else {
      end = Number(rawEnd);
      if (!Number.isSafeInteger(end) || end < start) return { invalid: true };
      end = Math.min(end, size - 1);
    }
  }
  return { start, end };
}

function sendFile(req, res, filePath, stat, searchParams, securityHeaders) {
  const ext = extname(filePath).toLowerCase();
  if (!Object.hasOwn(MIME, ext)) {
    sendNotFound(req, res, securityHeaders);
    return;
  }

  const etag = `"${stat.size}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': MIME[ext],
    'Cache-Control': cacheControlFor(filePath, searchParams),
    'Accept-Ranges': 'bytes',
    ETag: etag,
    ...securityHeaders,
  };

  const rangeHeader = req.headers.range;
  const ifRange = req.headers['if-range'];
  const rangeAllowed = Boolean(rangeHeader) && (!ifRange || ifRange === etag);

  if (!rangeAllowed && req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  if (rangeAllowed) {
    const parsed = parseRange(rangeHeader, stat.size);
    if (parsed.invalid) {
      res.writeHead(416, {
        ...headers,
        'Content-Range': `bytes */${stat.size}`,
        'Content-Length': 0,
      });
      res.end();
      return;
    }
    const { start, end } = parsed;
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(filePath, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    ...headers,
    'Content-Length': stat.size,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(filePath);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

const server = createServer((req, res) => {
  const noindex = isNoindexRequest(req);
  const securityHeaders = baseHeaders(noindex);

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(req, res, 405, 'Method Not Allowed', { ...securityHeaders, Allow: 'GET, HEAD' });
    return;
  }

  const rawUrl = req.url || '/';
  const qIndex = rawUrl.indexOf('?');
  const rawPath = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
  const rawQuery = qIndex === -1 ? '' : rawUrl.slice(qIndex + 1);
  if (!rawPath.startsWith('/') || rawPath.startsWith('//') || rawPath.includes('//')) {
    sendText(req, res, 400, 'Bad Request', securityHeaders);
    return;
  }
  if (/[\0\\]|%(?:00|5c|2f)/i.test(rawPath)) {
    sendText(req, res, 400, 'Bad Request', securityHeaders);
    return;
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    sendText(req, res, 400, 'Bad Request', securityHeaders);
    return;
  }
  if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
    sendText(req, res, 400, 'Bad Request', securityHeaders);
    return;
  }

  const rawSegments = decodedPath.split('/').slice(1);
  const trailingSlash = decodedPath.endsWith('/');
  const segments = trailingSlash ? rawSegments.slice(0, -1) : rawSegments;

  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      sendText(req, res, 400, 'Bad Request', securityHeaders);
      return;
    }
    if (seg.startsWith('.')) {
      sendNotFound(req, res, securityHeaders);
      return;
    }
  }

  if (decodedPath === '/healthz') {
    sendText(req, res, 200, 'ok', securityHeaders);
    return;
  }

  if (decodedPath === '/robots.txt' && noindex) {
    res.writeHead(200, {
      'Content-Type': MIME['.txt'],
      'Content-Length': NOINDEX_ROBOTS.length,
      'Cache-Control': 'no-cache',
      ...securityHeaders,
    });
    res.end(req.method === 'HEAD' ? undefined : NOINDEX_ROBOTS);
    return;
  }

  let targetSegments;
  if (segments.length === 0) {
    targetSegments = ['index.html'];
  } else if (segments.length === 1 && ALLOWED_ROOT_FILES.has(segments[0])) {
    if (trailingSlash) {
      sendNotFound(req, res, securityHeaders);
      return;
    }
    targetSegments = segments;
  } else if (ALLOWED_ROOT_DIRS.has(segments[0])) {
    targetSegments = segments;
  } else {
    sendNotFound(req, res, securityHeaders);
    return;
  }

  const resolved = resolveSafePath(targetSegments);
  if (!resolved) {
    sendNotFound(req, res, securityHeaders);
    return;
  }

  if (resolved.stat.isDirectory()) {
    if (!trailingSlash) {
      const location = `${rawPath}/${rawQuery ? `?${rawQuery}` : ''}`;
      res.writeHead(301, {
        Location: location,
        'Cache-Control': 'no-cache',
        'Content-Length': 0,
        ...securityHeaders,
      });
      res.end();
      return;
    }
    const indexResolved = resolveSafePath([...targetSegments, 'index.html']);
    if (!indexResolved || !indexResolved.stat.isFile()) {
      sendNotFound(req, res, securityHeaders);
      return;
    }
    const searchParams = new URLSearchParams(rawQuery);
    sendFile(req, res, indexResolved.path, indexResolved.stat, searchParams, securityHeaders);
    return;
  }

  if (!resolved.stat.isFile() || (trailingSlash && segments.length > 0)) {
    sendNotFound(req, res, securityHeaders);
    return;
  }

  const searchParams = new URLSearchParams(rawQuery);
  sendFile(req, res, resolved.path, resolved.stat, searchParams, securityHeaders);
});

server.on('error', (err) => {
  console.error(`Failed to start server on ${HOST}:${PORT}: ${err.message}`);
  process.exit(1);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}

server.listen(PORT, HOST, () => {
  console.log(`http://localhost:${PORT}`);
});
