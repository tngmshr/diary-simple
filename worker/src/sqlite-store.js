import { MAX_SPACE_BYTES } from './index.js';

const MAX_LIST_LIMIT = 1000;

// バイト列を純粋な Uint8Array にそろえる
function normalizeBytes(data) {
  if (data instanceof Uint8Array) {
    return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data.slice(0));
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  }
  throw new TypeError('バイト列を指定してください');
}

// 範囲比較で prefix 一致を表すための排他的上限文字列を返す
function prefixUpperBound(prefix) {
  const chars = Array.from(prefix);
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const code = chars[i].codePointAt(0);
    if (code < 0x10ffff) {
      const nextCode = code === 0xd7ff ? 0xe000 : code + 1;
      chars[i] = String.fromCodePoint(nextCode);
      return chars.slice(0, i + 1).join('');
    }
  }
  return null;
}

function normalizeLimit(limit) {
  if (limit === undefined || limit === null) {
    return MAX_LIST_LIMIT;
  }
  const num = Number(limit);
  if (!Number.isFinite(num)) {
    return MAX_LIST_LIMIT;
  }
  return Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(num)));
}

function extractSpace(keyOrPrefix) {
  if (typeof keyOrPrefix !== 'string') {
    throw new TypeError('キーは文字列である必要があります');
  }
  const slashIndex = keyOrPrefix.indexOf('/');
  if (slashIndex <= 0) {
    throw new Error('キーに space の区切りがありません');
  }
  return keyOrPrefix.slice(0, slashIndex);
}

// Durable Object の ctx.storage を使う同期ストアを作る
export function createSqliteStore(storage) {
  storage.sql.exec('CREATE TABLE IF NOT EXISTS objects (name TEXT PRIMARY KEY, size INTEGER NOT NULL)');
  storage.sql.exec('CREATE TABLE IF NOT EXISTS bodies (name TEXT PRIMARY KEY, body BLOB NOT NULL)');

  return {
    head(key) {
      const rows = storage.sql.exec('SELECT name, size FROM objects WHERE name = ?', key).toArray();
      if (rows.length === 0) return null;
      return {
        key: String(rows[0].name),
        size: Number(rows[0].size)
      };
    },

    get(key) {
      const rows = storage.sql.exec(
        'SELECT o.name, o.size, b.body FROM objects o JOIN bodies b ON o.name = b.name WHERE o.name = ?',
        key
      ).toArray();
      if (rows.length === 0) return null;
      return {
        key: String(rows[0].name),
        size: Number(rows[0].size),
        bytes: normalizeBytes(rows[0].body)
      };
    },

    putIfAbsent(key, bytes) {
      const payload = normalizeBytes(bytes);
      const size = payload.byteLength;

      return storage.transactionSync(() => {
        const exists = storage.sql.exec('SELECT 1 AS found FROM objects WHERE name = ?', key).toArray();
        if (exists.length > 0) {
          return null;
        }

        const sumRows = storage.sql.exec('SELECT COALESCE(SUM(size), 0) AS total FROM objects').toArray();
        const total = Number(sumRows[0] && sumRows[0].total) || 0;
        if (total + size > MAX_SPACE_BYTES) {
          return { full: true };
        }

        // 本文の書き込みが失敗したときに一覧表へ残らないよう順に書く
        storage.sql.exec('INSERT INTO objects (name, size) VALUES (?, ?)', key, size);
        storage.sql.exec('INSERT INTO bodies (name, body) VALUES (?, ?)', key, payload);
        return { key, size };
      });
    },

    list({ prefix = '', cursor, limit } = {}) {
      const pageLimit = normalizeLimit(limit);
      const conditions = [];
      const params = [];

      if (prefix) {
        conditions.push('name >= ?');
        params.push(prefix);
        const upper = prefixUpperBound(prefix);
        if (upper !== null) {
          conditions.push('name < ?');
          params.push(upper);
        }
      }

      if (typeof cursor === 'string' && cursor.length > 0) {
        conditions.push('name > ?');
        params.push(cursor);
      }

      const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
      const query = `SELECT name, size FROM objects${whereClause} ORDER BY name ASC LIMIT ?`;
      params.push(pageLimit + 1);

      const rows = storage.sql.exec(query, ...params).toArray();
      const truncated = rows.length > pageLimit;
      const slice = truncated ? rows.slice(0, pageLimit) : rows;
      const objects = slice.map(row => ({
        key: String(row.name),
        size: Number(row.size)
      }));

      if (truncated && objects.length > 0) {
        return {
          objects,
          truncated: true,
          cursor: objects[objects.length - 1].key
        };
      }
      return {
        objects,
        truncated: false
      };
    }
  };
}

// Durable Objects namespace を BACKUP_BUCKET 互換の非同期インターフェースに合わせる
export function createBucketAdapter(namespace) {
  function stubFor(keyOrPrefix) {
    const space = extractSpace(keyOrPrefix);
    return namespace.get(namespace.idFromName(space));
  }

  return {
    async head(key) {
      return await stubFor(key).head(key);
    },

    async get(key) {
      const res = await stubFor(key).get(key);
      if (!res) return null;
      return {
        key: res.key,
        size: res.size,
        body: normalizeBytes(res.bytes)
      };
    },

    async put(key, data, options = {}) {
      const onlyIf = options && options.onlyIf;
      if (!(onlyIf instanceof Headers) || onlyIf.get('If-None-Match') !== '*') {
        throw new Error('上書きしない条件が必要です');
      }
      const bytes = normalizeBytes(data);
      const res = await stubFor(key).putIfAbsent(key, bytes);
      if (res === null) return null;
      if (res && res.full) return { full: true };
      return res;
    },

    async list({ prefix = '', cursor, limit } = {}) {
      return await stubFor(prefix).list({ prefix, cursor, limit });
    }
  };
}
