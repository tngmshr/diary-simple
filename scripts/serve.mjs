import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const blockedTopDirs = /^(work|tests|scripts|outputs|node_modules)(\/|$)/i;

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

export function createStaticServer(rootDir = root) {
  return createServer(async (request, response) => {
    try {
      if (!['GET', 'HEAD'].includes(request.method)) {
        response.writeHead(405);
        response.end();
        return;
      }

      const requestUrl = new URL(request.url || '/', 'http://127.0.0.1');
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
