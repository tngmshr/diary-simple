import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { deriveBackupKeys, generateMasterKey, hashToken } from '../js/backup-crypto.js';
import { MAX_OBJECT_BYTES, MAX_SPACE_BYTES, handleBackupRequest } from '../worker/src/index.js';
import { createBucketAdapter, createSqliteStore } from '../worker/src/sqlite-store.js';

const ORIGIN = 'https://tngmshr.github.io';
const VALID_NAME_1 = `${'a'.repeat(32)}.${String(1798800000000).padStart(13, '0')}.${'1'.repeat(16)}`;
const VALID_NAME_2 = `${'a'.repeat(32)}.${String(1798800000001).padStart(13, '0')}.${'2'.repeat(16)}`;
const VALID_NAME_3 = `${'a'.repeat(32)}.${String(1798800000002).padStart(13, '0')}.${'3'.repeat(16)}`;

// Durable Object の ctx.storage に相当する最小の代用品
function createFakeStorage(options = {}) {
  const db = new DatabaseSync(':memory:');
  let inTx = false;

  const storage = {
    db,
    sql: {
      exec(query, ...bindings) {
        if (options.onExec) {
          options.onExec(query, bindings);
        }
        const trimmed = query.trim().toUpperCase();
        const stmt = db.prepare(query);
        if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA') || trimmed.startsWith('WITH')) {
          const rows = stmt.all(...bindings);
          return {
            toArray() {
              return rows;
            }
          };
        }
        stmt.run(...bindings);
        return {
          toArray() {
            return [];
          }
        };
      }
    },
    transactionSync(fn) {
      if (inTx) {
        return fn();
      }
      inTx = true;
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      } finally {
        inTx = false;
      }
    },
    close() {
      db.close();
    }
  };

  return storage;
}

// Durable Objects namespace の代用品（space ごとに独立した SQLite DB を持つ）
function createFakeNamespace() {
  const instances = new Map();

  function ensure(name) {
    if (!instances.has(name)) {
      const storage = createFakeStorage();
      const store = createSqliteStore(storage);
      instances.set(name, { storage, store });
    }
    return instances.get(name);
  }

  return {
    idFromName(name) {
      return name;
    },
    get(id) {
      const { store } = ensure(id);
      return {
        async head(key) {
          return store.head(key);
        },
        async get(key) {
          return store.get(key);
        },
        async putIfAbsent(key, bytes) {
          return store.putIfAbsent(key, bytes);
        },
        async list(options) {
          return store.list(options);
        }
      };
    },
    getStorage(name) {
      return ensure(name).storage;
    },
    closeAll() {
      for (const entry of instances.values()) {
        entry.storage.close();
      }
      instances.clear();
    }
  };
}

test('sqlite-store: 保存して読み戻すと同じバイト列（0バイト・小データ・6MBちょうど）', () => {
  const storage = createFakeStorage();
  try {
    const store = createSqliteStore(storage);

    // 存在しないキー
    assert.equal(store.head('s/missing'), null);
    assert.equal(store.get('s/missing'), null);

    // 0バイト
    const empty = new Uint8Array(0);
    assert.deepEqual(store.putIfAbsent('s/empty', empty), { key: 's/empty', size: 0 });
    assert.deepEqual(store.head('s/empty'), { key: 's/empty', size: 0 });
    const gotEmpty = store.get('s/empty');
    assert.equal(gotEmpty.key, 's/empty');
    assert.equal(gotEmpty.size, 0);
    assert.ok(gotEmpty.bytes instanceof Uint8Array);
    assert.equal(gotEmpty.bytes.byteLength, 0);

    // 小データ
    const small = new Uint8Array([0, 1, 127, 128, 255]);
    assert.deepEqual(store.putIfAbsent('s/small', small), { key: 's/small', size: small.byteLength });
    const gotSmall = store.get('s/small');
    assert.ok(gotSmall.bytes instanceof Uint8Array);
    assert.equal(Object.getPrototypeOf(gotSmall.bytes), Uint8Array.prototype);
    assert.deepEqual(gotSmall.bytes, small);

    // 6MB ちょうど
    const big = new Uint8Array(MAX_OBJECT_BYTES);
    for (let i = 0; i < big.byteLength; i += 4093) {
      big[i] = i % 256;
    }
    big[big.byteLength - 1] = 201;
    assert.deepEqual(store.putIfAbsent('s/max', big), { key: 's/max', size: MAX_OBJECT_BYTES });
    assert.deepEqual(store.head('s/max'), { key: 's/max', size: MAX_OBJECT_BYTES });
    const gotBig = store.get('s/max');
    assert.equal(gotBig.size, MAX_OBJECT_BYTES);
    assert.ok(gotBig.bytes instanceof Uint8Array);
    assert.deepEqual(gotBig.bytes, big);

    // BLOB が ArrayBuffer で返る環境でも Uint8Array にそろえる
    const arrayBufferStorage = {
      sql: {
        exec(query) {
          if (query.trim().toUpperCase().startsWith('SELECT')) {
            const raw = new Uint8Array([10, 20, 30]).buffer;
            return { toArray: () => [{ name: 's/ab', size: 3, body: raw }] };
          }
          return { toArray: () => [] };
        }
      },
      transactionSync: fn => fn()
    };
    const abStore = createSqliteStore(arrayBufferStorage);
    const gotAb = abStore.get('s/ab');
    assert.ok(gotAb.bytes instanceof Uint8Array);
    assert.deepEqual(gotAb.bytes, new Uint8Array([10, 20, 30]));
  } finally {
    storage.close();
  }
});

test('sqlite-store: 同じ名前の2回目は null で、中身が最初のまま', () => {
  const storage = createFakeStorage();
  try {
    const store = createSqliteStore(storage);
    const first = new Uint8Array([1, 2, 3, 4]);
    const second = new Uint8Array([9, 8, 7, 6, 5]);

    assert.deepEqual(store.putIfAbsent('s/one', first), { key: 's/one', size: 4 });
    assert.equal(store.putIfAbsent('s/one', second), null);

    assert.deepEqual(store.head('s/one'), { key: 's/one', size: 4 });
    assert.deepEqual(store.get('s/one').bytes, first);
  } finally {
    storage.close();
  }
});

test('sqlite-store: 一覧が2ページ以上に分かれても漏れ・重複なし、別の space が混ざらない', () => {
  const storage = createFakeStorage();
  try {
    const store = createSqliteStore(storage);
    const spaceA = 'spaceA';
    const spaceB = 'spaceB';

    const expected = [];
    for (let i = 0; i < 25; i += 1) {
      const key = `${spaceA}/item-${String(i).padStart(2, '0')}`;
      expected.push(key);
      store.putIfAbsent(key, new Uint8Array([i]));
    }
    for (let i = 0; i < 10; i += 1) {
      store.putIfAbsent(`${spaceB}/item-${String(i).padStart(2, '0')}`, new Uint8Array([i]));
    }
    // 境界文字（'/' の前後）のキー
    store.putIfAbsent('spaceA0/x', new Uint8Array([1]));
    store.putIfAbsent('spaceA./x', new Uint8Array([2]));

    const pages = [];
    const collected = [];
    let cursor;
    while (true) {
      const page = store.list({ prefix: `${spaceA}/`, cursor, limit: 7 });
      pages.push(page);
      collected.push(...page.objects.map(obj => obj.key));
      if (!page.truncated) {
        assert.equal(page.cursor, undefined);
        break;
      }
      assert.equal(page.cursor, page.objects[page.objects.length - 1].key);
      cursor = page.cursor;
    }

    assert.deepEqual(pages.map(p => p.objects.length), [7, 7, 7, 4]);
    assert.deepEqual(collected, expected);
    assert.equal(new Set(collected).size, 25);
  } finally {
    storage.close();
  }
});

test('sqlite-store: 合計超過は full で何も書かれない', () => {
  const storage = createFakeStorage();
  try {
    const store = createSqliteStore(storage);

    // 実際に上限まで書かず、objects 表へ大きい size を直接入れる
    storage.db.prepare('INSERT INTO objects (name, size) VALUES (?, ?)').run(
      's/seed',
      MAX_SPACE_BYTES - 10
    );

    // 11バイトは超過で拒否される
    assert.deepEqual(store.putIfAbsent('s/over', new Uint8Array(11)), { full: true });
    assert.equal(store.head('s/over'), null);
    assert.equal(store.get('s/over'), null);
    const bodyCountAfterOver = storage.db
      .prepare('SELECT COUNT(*) AS cnt FROM bodies WHERE name = ?')
      .get('s/over');
    assert.equal(Number(bodyCountAfterOver.cnt), 0);

    // 10バイト（上限ちょうど）は成功する
    assert.deepEqual(store.putIfAbsent('s/exact', new Uint8Array(10)), { key: 's/exact', size: 10 });

    // 満杯でも既存キーへの再送信は null を返す
    assert.equal(store.putIfAbsent('s/exact', new Uint8Array(1)), null);

    // 満杯状態での新規1バイトは full
    assert.deepEqual(store.putIfAbsent('s/plus-one', new Uint8Array(1)), { full: true });
    assert.equal(store.head('s/plus-one'), null);
  } finally {
    storage.close();
  }
});

test('sqlite-store: 途中で本文の書き込みが失敗したら objects 側にも残らない', () => {
  const storage = createFakeStorage({
    onExec(query) {
      if (query.trim().toUpperCase().startsWith('INSERT INTO BODIES')) {
        throw new Error('simulated body write failure');
      }
    }
  });
  try {
    const store = createSqliteStore(storage);
    assert.throws(
      () => store.putIfAbsent('s/fail', new Uint8Array([1, 2, 3])),
      /simulated body write failure/
    );
    assert.equal(store.head('s/fail'), null);
    const countRow = storage.db.prepare('SELECT COUNT(*) AS cnt FROM objects').get();
    assert.equal(Number(countRow.cnt), 0);
  } finally {
    storage.close();
  }
});

test('adapter と handleBackupRequest の通し: 201 -> 200 -> GET一致 -> 一覧 -> 超過507', async () => {
  const namespace = createFakeNamespace();
  try {
    const adapter = createBucketAdapter(namespace);
    const keys = await deriveBackupKeys(generateMasterKey());
    const tokenHash = await hashToken(keys.token);
    const env = {
      BACKUP_BUCKET: adapter,
      REGISTERED: `${keys.space}:${tokenHash}`,
      ALLOWED_ORIGIN: ORIGIN
    };

    // onlyIf 条件が無ければ例外
    await assert.rejects(() => adapter.put(`${keys.space}/${VALID_NAME_1}`, new Uint8Array([1])));
    await assert.rejects(() => adapter.put(`${keys.space}/${VALID_NAME_1}`, new Uint8Array([1]), { onlyIf: {} }));
    await assert.rejects(() => adapter.put(
      `${keys.space}/${VALID_NAME_1}`,
      new Uint8Array([1]),
      { onlyIf: new Headers({ 'If-None-Match': 'etag-1' }) }
    ));

    const firstBody = new Uint8Array([11, 22, 33, 44, 55]);
    const secondBody = new Uint8Array([99, 88, 77]);

    // 1回目 PUT -> 201
    const put1 = await handleBackupRequest(
      new Request(`https://api.example/v1/${keys.space}/${VALID_NAME_1}`, {
        method: 'PUT',
        headers: { Origin: ORIGIN, Authorization: `Bearer ${keys.token}` },
        body: firstBody
      }),
      env
    );
    assert.equal(put1.status, 201);

    // 同じ名前へ2回目 PUT -> 200
    const put2 = await handleBackupRequest(
      new Request(`https://api.example/v1/${keys.space}/${VALID_NAME_1}`, {
        method: 'PUT',
        headers: { Origin: ORIGIN, Authorization: `Bearer ${keys.token}` },
        body: secondBody
      }),
      env
    );
    assert.equal(put2.status, 200);

    // GET -> 最初のバイト列と一致
    const getRes = await handleBackupRequest(
      new Request(`https://api.example/v1/${keys.space}/${VALID_NAME_1}`, {
        method: 'GET',
        headers: { Origin: ORIGIN, Authorization: `Bearer ${keys.token}` }
      }),
      env
    );
    assert.equal(getRes.status, 200);
    assert.deepEqual(new Uint8Array(await getRes.arrayBuffer()), firstBody);

    // 一覧に出る
    const listRes = await handleBackupRequest(
      new Request(`https://api.example/v1/${keys.space}`, {
        method: 'GET',
        headers: { Origin: ORIGIN, Authorization: `Bearer ${keys.token}` }
      }),
      env
    );
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.deepEqual(listJson.objects, [{ name: VALID_NAME_1, size: firstBody.byteLength }]);
    assert.equal(listJson.truncated, false);
    assert.equal(listJson.cursor, null);

    // 超過（list の合計計算で 507）
    const storage = namespace.getStorage(keys.space);
    storage.db.prepare('INSERT INTO objects (name, size) VALUES (?, ?)').run(
      `${keys.space}/${VALID_NAME_2}`,
      MAX_SPACE_BYTES - 5
    );
    const overRes = await handleBackupRequest(
      new Request(`https://api.example/v1/${keys.space}/${VALID_NAME_3}`, {
        method: 'PUT',
        headers: { Origin: ORIGIN, Authorization: `Bearer ${keys.token}` },
        body: new Uint8Array(10)
      }),
      env
    );
    assert.equal(overRes.status, 507);
    const missingAfterOver = await handleBackupRequest(
      new Request(`https://api.example/v1/${keys.space}/${VALID_NAME_3}`, {
        method: 'GET',
        headers: { Origin: ORIGIN, Authorization: `Bearer ${keys.token}` }
      }),
      env
    );
    assert.equal(missingAfterOver.status, 404);

    // putIfAbsent 側の full 判定でも 507 を返すことを確認（list の prefix 外に行を置く）
    const otherNamespace = createFakeNamespace();
    try {
      const otherAdapter = createBucketAdapter(otherNamespace);
      const otherEnv = { ...env, BACKUP_BUCKET: otherAdapter };
      const otherStorage = otherNamespace.getStorage(keys.space);
      otherStorage.db.prepare('INSERT INTO objects (name, size) VALUES (?, ?)').run(
        'outside-prefix/seed',
        MAX_SPACE_BYTES - 5
      );
      const fullFromStore = await handleBackupRequest(
        new Request(`https://api.example/v1/${keys.space}/${VALID_NAME_1}`, {
          method: 'PUT',
          headers: { Origin: ORIGIN, Authorization: `Bearer ${keys.token}` },
          body: new Uint8Array(10)
        }),
        otherEnv
      );
      assert.equal(fullFromStore.status, 507);
    } finally {
      otherNamespace.closeAll();
    }
  } finally {
    namespace.closeAll();
  }
});

test('sqlite-store.js のソースに禁止SQLと cloudflare:workers が無い', async () => {
  const source = await readFile(new URL('../worker/src/sqlite-store.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(DELETE|UPDATE|REPLACE|DROP)\b/i);
  assert.equal(source.includes('cloudflare:workers'), false);
});
