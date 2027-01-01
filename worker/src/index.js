export const MAX_OBJECT_BYTES = 6 * 1024 * 1024;
// 無料プランは1つの置き場が 1GB（10億バイト）まで。表の管理分を見込んで手前で止める
export const MAX_SPACE_BYTES = 900 * 1000 * 1000;

const SPACE_RE = /^[0-9a-f]{32}$/;
const NAME_RE = /^[0-9a-f]{32}\.\d{13}\.[0-9a-f]{16}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const LIST_ROUTE_RE = /^\/v1\/([^/]+)$/;
const OBJECT_ROUTE_RE = /^\/v1\/([^/]+)\/([^/]+)$/;
const LIST_PAGE_LIMIT = 1000;

const textEncoder = new TextEncoder();

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function timingSafeEqualBytes(a, b) {
  const maxLen = Math.max(a.byteLength, b.byteLength);
  let diff = a.byteLength ^ b.byteLength;
  for (let i = 0; i < maxLen; i += 1) {
    const ba = i < a.byteLength ? a[i] : 0;
    const bb = i < b.byteLength ? b[i] : 0;
    diff |= ba ^ bb;
  }
  return diff === 0;
}

function parseRegistered(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return [];
  }
  const entries = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf(':');
    if (sep <= 0 || sep !== trimmed.lastIndexOf(':')) continue;
    const space = trimmed.slice(0, sep).trim();
    const hash = trimmed.slice(sep + 1).trim();
    if (!SPACE_RE.test(space) || !HASH_RE.test(hash)) continue;
    entries.push({
      spaceBytes: textEncoder.encode(space),
      hashBytes: hexToBytes(hash)
    });
  }
  return entries;
}

async function sha256Bytes(text) {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(text));
  return new Uint8Array(digest);
}

async function isAuthorized(request, space, registeredRaw) {
  const entries = parseRegistered(registeredRaw);
  const authHeader = request.headers.get('Authorization') || '';
  const match = /^Bearer ([^\s]+)$/.exec(authHeader);
  const token = match ? match[1] : '';
  const tokenHashBytes = await sha256Bytes(token);
  const spaceBytes = textEncoder.encode(space);
  const spaceValid = SPACE_RE.test(space);

  let matched = 0;
  for (const entry of entries) {
    const spaceOk = timingSafeEqualBytes(spaceBytes, entry.spaceBytes) ? 1 : 0;
    const hashOk = timingSafeEqualBytes(tokenHashBytes, entry.hashBytes) ? 1 : 0;
    matched |= spaceOk & hashOk;
  }

  return Boolean(match && spaceValid && entries.length > 0 && matched === 1);
}

function buildCorsHeaders(allowedOrigin, { includeOrigin }) {
  const headers = new Headers();
  if (includeOrigin && allowedOrigin) {
    headers.set('Access-Control-Allow-Origin', allowedOrigin);
    headers.set('Vary', 'Origin');
  }
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

function textResponse(status, body, allowedOrigin, { includeOrigin, allow } = {}) {
  const headers = buildCorsHeaders(allowedOrigin, { includeOrigin });
  headers.set('Content-Type', 'text/plain; charset=utf-8');
  if (allow) {
    headers.set('Allow', allow);
  }
  return new Response(body, { status, headers });
}

function jsonResponse(status, payload, allowedOrigin, { includeOrigin }) {
  const headers = buildCorsHeaders(allowedOrigin, { includeOrigin });
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(payload), { status, headers });
}

async function readBodyWithLimit(request, maxBytes) {
  if (!request.body) {
    return { tooLarge: false, bytes: new Uint8Array(0) };
  }

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // 打ち切り時のキャンセル失敗は無視する。
        }
        return { tooLarge: true, bytes: null };
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { tooLarge: false, bytes: merged };
}

async function computeSpaceTotalBytes(bucket, space) {
  const prefix = `${space}/`;
  let cursor;
  let total = 0;
  const seenCursors = new Set();

  while (true) {
    const page = await bucket.list({
      prefix,
      cursor,
      limit: LIST_PAGE_LIMIT
    });
    const objects = Array.isArray(page && page.objects) ? page.objects : [];
    for (const obj of objects) {
      const size = Number(obj && obj.size);
      if (Number.isFinite(size) && size > 0) {
        total += size;
      }
    }
    if (!page || !page.truncated || !page.cursor || seenCursors.has(page.cursor)) {
      break;
    }
    seenCursors.add(page.cursor);
    cursor = page.cursor;
  }

  return total;
}

export async function handleBackupRequest(request, env = {}) {
  const allowedOrigin = typeof env.ALLOWED_ORIGIN === 'string' ? env.ALLOWED_ORIGIN.trim() : '';
  const origin = request.headers.get('Origin');
  const hasOrigin = origin !== null;
  const originAllowed = !hasOrigin || (allowedOrigin.length > 0 && origin === allowedOrigin);
  const includeOrigin = hasOrigin && originAllowed;

  if (!originAllowed) {
    return textResponse(403, 'Forbidden', allowedOrigin, { includeOrigin: false });
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return textResponse(400, 'Bad Request', allowedOrigin, { includeOrigin });
  }

  const listMatch = LIST_ROUTE_RE.exec(url.pathname);
  const objectMatch = OBJECT_ROUTE_RE.exec(url.pathname);
  if (!listMatch && !objectMatch) {
    return textResponse(404, 'Not Found', allowedOrigin, { includeOrigin });
  }

  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') {
    if (!hasOrigin) {
      return textResponse(403, 'Forbidden', allowedOrigin, { includeOrigin: false });
    }
    const headers = buildCorsHeaders(allowedOrigin, { includeOrigin: true });
    headers.set('Access-Control-Allow-Methods', listMatch ? 'GET, OPTIONS' : 'GET, PUT, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    return new Response(null, { status: 204, headers });
  }

  if (listMatch) {
    if (method !== 'GET') {
      return textResponse(405, 'Method Not Allowed', allowedOrigin, {
        includeOrigin,
        allow: 'GET, OPTIONS'
      });
    }
  } else if (method !== 'GET' && method !== 'PUT') {
    return textResponse(405, 'Method Not Allowed', allowedOrigin, {
      includeOrigin,
      allow: 'GET, PUT, OPTIONS'
    });
  }

  const space = listMatch ? listMatch[1] : objectMatch[1];
  const authorized = await isAuthorized(request, space, env.REGISTERED);
  if (!authorized) {
    return textResponse(401, 'Unauthorized', allowedOrigin, { includeOrigin });
  }

  const bucket = env.BACKUP_BUCKET;
  if (!bucket) {
    return textResponse(500, 'Internal Server Error', allowedOrigin, { includeOrigin });
  }

  if (listMatch) {
    const prefix = `${space}/`;
    const cursor = url.searchParams.get('cursor') || undefined;
    const page = await bucket.list({
      prefix,
      cursor,
      limit: LIST_PAGE_LIMIT
    });
    const objects = (Array.isArray(page && page.objects) ? page.objects : []).map(obj => ({
      name: String(obj.key || '').startsWith(prefix) ? String(obj.key).slice(prefix.length) : String(obj.key || ''),
      size: Number(obj.size) || 0
    }));
    const payload = {
      objects,
      truncated: Boolean(page && page.truncated),
      cursor: page && page.truncated && page.cursor ? String(page.cursor) : null
    };
    return jsonResponse(200, payload, allowedOrigin, { includeOrigin });
  }

  const name = objectMatch[2];
  if (!NAME_RE.test(name)) {
    return textResponse(400, 'Bad Request', allowedOrigin, { includeOrigin });
  }
  const key = `${space}/${name}`;

  if (method === 'GET') {
    const obj = await bucket.get(key);
    if (!obj) {
      return textResponse(404, 'Not Found', allowedOrigin, { includeOrigin });
    }
    const headers = buildCorsHeaders(allowedOrigin, { includeOrigin });
    headers.set('Content-Type', 'application/octet-stream');
    if (Number.isFinite(obj.size)) {
      headers.set('Content-Length', String(obj.size));
    }
    const body = obj.body !== undefined ? obj.body : await obj.arrayBuffer();
    return new Response(body, { status: 200, headers });
  }

  const readResult = await readBodyWithLimit(request, MAX_OBJECT_BYTES);
  if (readResult.tooLarge) {
    return textResponse(413, 'Payload Too Large', allowedOrigin, { includeOrigin });
  }
  const bodyBytes = readResult.bytes;

  const existing = await bucket.head(key);
  if (existing) {
    return textResponse(200, 'OK', allowedOrigin, { includeOrigin });
  }

  const currentTotal = await computeSpaceTotalBytes(bucket, space);
  if (currentTotal + bodyBytes.byteLength > MAX_SPACE_BYTES) {
    return textResponse(507, 'Insufficient Storage', allowedOrigin, { includeOrigin });
  }

  const putResult = await bucket.put(key, bodyBytes, {
    onlyIf: new Headers({ 'If-None-Match': '*' }),
    httpMetadata: { contentType: 'application/octet-stream' }
  });

  if (putResult === null) {
    return textResponse(200, 'OK', allowedOrigin, { includeOrigin });
  }
  if (putResult && putResult.full) {
    return textResponse(507, 'Insufficient Storage', allowedOrigin, { includeOrigin });
  }
  return textResponse(201, 'Created', allowedOrigin, { includeOrigin });
}

export default {
  fetch(request, env) {
    return handleBackupRequest(request, env);
  }
};
