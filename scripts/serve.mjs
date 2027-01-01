import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { readFile, stat } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleBackupRequest } from '../worker/src/index.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const defaultPort = 5873;
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json; charset=utf-8'
};

const blockedTopDirs = /^(work|tests|scripts|outputs|node_modules|worker)(\/|$)/i;
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1)(:\d+)?$/i;

export function createMemoryR2Bucket() {
  const objects = new Map();
  let etagCounter = 0;

  return {
    async head(key) {
      const item = objects.get(key);
      if (!item) return null;
      return { key, size: item.bytes.byteLength, etag: item.etag };
    },
    async get(key) {
      const item = objects.get(key);
      if (!item) return null;
      const copy = item.bytes.slice();
      return {
        key,
        size: copy.byteLength,
        etag: item.etag,
        body: copy,
        async arrayBuffer() {
          return copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
        }
      };
    },
    async put(key, data, options = {}) {
      if (options?.onlyIf instanceof Headers && options.onlyIf.get('If-None-Match') === '*' && objects.has(key)) {
        return null;
      }
      const bytes = data instanceof Uint8Array
        ? data.slice()
        : data instanceof ArrayBuffer
          ? new Uint8Array(data.slice(0))
          : new Uint8Array(data);
      const etag = `mem-${++etagCounter}`;
      objects.set(key, { bytes, etag });
      return { key, size: bytes.byteLength, etag };
    },
    async list({ prefix = '', cursor, limit = 1000 } = {}) {
      const pageLimit = Math.max(1, Math.min(1000, Number(limit) || 1000));
      const matchedKeys = [];
      for (const key of objects.keys()) {
        if (prefix && !key.startsWith(prefix)) continue;
        matchedKeys.push(key);
      }
      matchedKeys.sort();

      let startIndex = 0;
      if (cursor) {
        startIndex = matchedKeys.findIndex(key => key > cursor);
        if (startIndex === -1) {
          return { objects: [], truncated: false, cursor: undefined };
        }
      }

      const slice = matchedKeys.slice(startIndex, startIndex + pageLimit);
      const truncated = startIndex + pageLimit < matchedKeys.length;
      const nextCursor = truncated && slice.length > 0 ? slice[slice.length - 1] : undefined;

      return {
        objects: slice.map(key => ({
          key,
          size: objects.get(key).bytes.byteLength
        })),
        truncated,
        cursor: nextCursor
      };
    }
  };
}

export function resolveSafeFilePath(rootDir, rawUrlPathname) {
  let pathname;
  try {
    pathname = decodeURIComponent(rawUrlPathname);
  } catch {
    return { status: 400, path: null };
  }

  if (pathname.includes('\0') || pathname.includes('\\')) {
    return { status: 403, path: null };
  }

  if (pathname.endsWith('/')) {
    pathname += 'index.html';
  }

  const relative = pathname.replace(/^\/+/, '');
  const segments = relative.split('/').filter(Boolean);
  if (segments.some(part => part.startsWith('.'))) {
    return { status: 403, path: null };
  }
  if (blockedTopDirs.test(relative)) {
    return { status: 403, path: null };
  }

  const normalizedRoot = resolve(rootDir);
  const rootPrefix = normalizedRoot.endsWith(sep) ? normalizedRoot : normalizedRoot + sep;
  const fullPath = resolve(normalizedRoot, relative);
  if (!fullPath.startsWith(rootPrefix) && fullPath !== resolve(normalizedRoot, 'index.html')) {
    return { status: 403, path: null };
  }

  return { status: 200, path: fullPath };
}

function resolveLocalAllowedOrigin(host, options) {
  if (typeof options.allowedOrigin === 'string') {
    return options.allowedOrigin;
  }
  if (typeof process.env.BACKUP_ALLOWED_ORIGIN === 'string') {
    return process.env.BACKUP_ALLOWED_ORIGIN;
  }
  if (LOCAL_HOST_RE.test(host)) {
    return `http://${host}`;
  }
  return '';
}

async function forwardToBackupWorker(request, requestUrl, response, bucket, options) {
  const host = typeof request.headers.host === 'string' && request.headers.host
    ? request.headers.host
    : '127.0.0.1';
  const workerPath = requestUrl.pathname.slice('/backup-api'.length) || '/';
  const targetUrl = `http://${host}${workerPath}${requestUrl.search}`;

  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }

  const method = (request.method || 'GET').toUpperCase();
  const init = { method, headers };
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = Readable.toWeb(request);
    init.duplex = 'half';
  }

  const webRequest = new Request(targetUrl, init);
  const workerResponse = await handleBackupRequest(webRequest, {
    BACKUP_BUCKET: bucket,
    REGISTERED: options.registered ?? process.env.BACKUP_REGISTERED ?? '',
    ALLOWED_ORIGIN: resolveLocalAllowedOrigin(host, options)
  });

  const outHeaders = {};
  for (const [key, value] of workerResponse.headers.entries()) {
    outHeaders[key] = value;
  }
  response.writeHead(workerResponse.status, outHeaders);
  if (method === 'HEAD' || workerResponse.status === 204 || workerResponse.status === 304) {
    response.end();
    return;
  }
  const buffer = Buffer.from(await workerResponse.arrayBuffer());
  response.end(buffer);
}

export function createStaticServer(rootDir = root, options = {}) {
  const bucket = options.bucket || createMemoryR2Bucket();

  return createServer(async (request, response) => {
    try {
      const requestUrl = new URL(request.url || '/', 'http://127.0.0.1');
      if (
        requestUrl.pathname === '/backup-api' ||
        requestUrl.pathname.startsWith('/backup-api/')
      ) {
        await forwardToBackupWorker(request, requestUrl, response, bucket, options);
        return;
      }

      if (!['GET', 'HEAD'].includes(request.method)) {
        response.writeHead(405);
        response.end();
        return;
      }

      const resolved = resolveSafeFilePath(rootDir, requestUrl.pathname);
      if (resolved.status !== 200 || !resolved.path) {
        response.writeHead(resolved.status, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end(resolved.status === 400 ? 'Bad Request' : 'Forbidden');
        return;
      }

      const info = await stat(resolved.path);
      if (!info.isFile()) {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Not found');
        return;
      }

      const body = await readFile(resolved.path);
      response.writeHead(200, {
        'Content-Type': types[extname(resolved.path)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Not found');
    }
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || defaultPort);
  const server = createStaticServer(root);
  server.on('error', error => {
    console.error(error.message);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`毎日日記: http://127.0.0.1:${port}\n終了: Ctrl+C`);
  });
}
