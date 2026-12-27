// Cloud Run & local HTTP server for the full static xxc2007.me introduction site.
// Zero external dependencies; keeps tools/serve.mjs and production nginx configs untouched.
// All allowlisted paths are scanned once at startup into immutable in-memory Maps so
// request handling never touches the filesystem with request-derived paths or redirects.
import { createServer } from 'node:http';
import { createReadStream, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';

const parsedPort = Number(process.env.PORT || 8080);
const PORT = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536 ? parsedPort : 8080;
const HOST = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
const ROOT = realpathSync(resolve(import.meta.dirname));

const ALLOWED_ROOT_FILES = ['index.html', '404.html', 'robots.txt', 'sitemap.xml'];
const ALLOWED_ROOT_DIRS = ['en', 'assets'];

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

function defaultCacheControlFor(ext) {
  if (ext === '.html' || ext === '.txt' || ext === '.xml') return 'no-cache';
  return 'public, max-age=14400';
}

function buildAssetMaps() {
  const fileMap = new Map();
  const dirRedirects = new Map();
  let uniqueFileCount = 0;

  function verifyRealChild(diskPath) {
    let lst;
    try {
      lst = lstatSync(diskPath);
    } catch {
      return null;
    }
    if (lst.isSymbolicLink()) return null;
    let real;
    try {
      real = realpathSync(diskPath);
    } catch {
      return null;
    }
    if (!real.startsWith(ROOT + sep)) return null;
    let stat;
    try {
      stat = lstatSync(real);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return null;
    return { path: real, stat };
  }

  function registerFile(urlPath, info) {
    const ext = extname(info.path).toLowerCase();
    if (!Object.hasOwn(MIME, ext)) return null;
    const entry = Object.freeze({
      path: info.path,
      size: info.stat.size,
      mtimeMs: info.stat.mtimeMs,
      type: MIME[ext],
      isDocument: ext === '.html' || ext === '.txt' || ext === '.xml',
      cacheControl: defaultCacheControlFor(ext),
      etag: `"${info.stat.size}-${Math.trunc(info.stat.mtimeMs).toString(16)}"`,
    });
    fileMap.set(urlPath, entry);
    uniqueFileCount += 1;
    return entry;
  }

  function walkDir(diskDir, urlPrefix) {
    const dirInfo = verifyRealChild(diskDir);
    if (!dirInfo || !dirInfo.stat.isDirectory()) return;

    dirRedirects.set(urlPrefix, `${urlPrefix}/`);

    const names = readdirSync(dirInfo.path).sort();
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const childDisk = join(dirInfo.path, name);
      const childInfo = verifyRealChild(childDisk);
      if (!childInfo) continue;

      const childUrl = `${urlPrefix}/${name}`;
      if (childInfo.stat.isDirectory()) {
        walkDir(childInfo.path, childUrl);
      } else if (childInfo.stat.isFile()) {
        const entry = registerFile(childUrl, childInfo);
        if (entry && name === 'index.html') {
          fileMap.set(`${urlPrefix}/`, entry);
        }
      }
    }
  }

  for (const name of ALLOWED_ROOT_FILES) {
    const info = verifyRealChild(join(ROOT, name));
    if (!info || !info.stat.isFile()) continue;
    const entry = registerFile(`/${name}`, info);
    if (entry && name === 'index.html') {
      fileMap.set('/', entry);
    }
  }

  for (const name of ALLOWED_ROOT_DIRS) {
    walkDir(join(ROOT, name), `/${name}`);
  }

  return { fileMap, dirRedirects, uniqueFileCount };
}

const { fileMap: FILE_MAP, dirRedirects: DIR_REDIRECTS, uniqueFileCount: UNIQUE_FILE_COUNT } = buildAssetMaps();
const NOT_FOUND_ENTRY = FILE_MAP.get('/404.html') || null;
const NOT_FOUND_HTML = NOT_FOUND_ENTRY ? readFileSync(NOT_FOUND_ENTRY.path) : null;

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

function cacheControlFor(entry, searchParams) {
  if (entry.isDocument) return 'no-cache';
  const v = searchParams.get('v') || '';
  if (/^[0-9a-f]{8}$/i.test(v)) return 'public, max-age=31536000, immutable';
  return entry.cacheControl;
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

function sendEntry(req, res, entry, searchParams, securityHeaders) {
  const headers = {
    'Content-Type': entry.type,
    'Cache-Control': cacheControlFor(entry, searchParams),
    'Accept-Ranges': 'bytes',
    ETag: entry.etag,
    ...securityHeaders,
  };

  const rangeHeader = req.headers.range;
  const ifRange = req.headers['if-range'];
  const rangeAllowed = Boolean(rangeHeader) && (!ifRange || ifRange === entry.etag);

  if (!rangeAllowed && req.headers['if-none-match'] === entry.etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  if (rangeAllowed) {
    const parsed = parseRange(rangeHeader, entry.size);
    if (parsed.invalid) {
      res.writeHead(416, {
        ...headers,
        'Content-Range': `bytes */${entry.size}`,
        'Content-Length': 0,
      });
      res.end();
      return;
    }
    const { start, end } = parsed;
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${entry.size}`,
      'Content-Length': end - start + 1,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(entry.path, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    ...headers,
    'Content-Length': entry.size,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(entry.path);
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

  if (decodedPath === '/healthz' || decodedPath === '/_health') {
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

  const redirectTarget = DIR_REDIRECTS.get(decodedPath);
  if (redirectTarget && redirectTarget.startsWith('/')) {
    res.writeHead(301, {
      Location: redirectTarget,
      'Cache-Control': 'no-cache',
      'Content-Length': 0,
      ...securityHeaders,
    });
    res.end();
    return;
  }

  const entry = FILE_MAP.get(decodedPath);
  if (!entry) {
    sendNotFound(req, res, securityHeaders);
    return;
  }

  const searchParams = new URLSearchParams(rawQuery);
  sendEntry(req, res, entry, searchParams, securityHeaders);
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
  console.log(`http://localhost:${PORT} (${UNIQUE_FILE_COUNT} files, ${FILE_MAP.size} routes)`);
});
