import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveBackupKeys, generateMasterKey, hashToken } from '../js/backup-crypto.js';
import { createMemoryR2Bucket, createStaticServer, resolveSafeFilePath } from '../scripts/serve.mjs';
import { MAX_OBJECT_BYTES, MAX_SPACE_BYTES, handleBackupRequest } from '../worker/src/index.js';

const ORIGIN = 'https://diary.example.invalid';
const VALID_NAME_1 = `${'a'.repeat(32)}.${String(1798800000000).padStart(13, '0')}.${'1'.repeat(16)}`;
const VALID_NAME_2 = `${'a'.repeat(32)}.${String(1798800000001).padStart(13, '0')}.${'2'.repeat(16)}`;

async function makeEnv(bucket = createMemoryR2Bucket(), allowedOrigin = ORIGIN) {
  const keys = await deriveBackupKeys(generateMasterKey());
  const otherKeys = await deriveBackupKeys(generateMasterKey());
  const tokenHash = await hashToken(keys.token);
  return {
    keys,
    otherKeys,
    bucket,
    env: {
      BACKUP_BUCKET: bucket,
      REGISTERED: `${keys.space}:${tokenHash}`,
      ALLOWED_ORIGIN: allowedOrigin
    }
  };
}

test('worker: 合言葉違い・未登録・ヘッダー無しを同じ 401 で断る', async () => {
  const { keys, otherKeys, env } = await makeEnv();

  const cases = [
    new Request(`https://api.example/v1/${keys.space}`, { method: 'GET' }),
    new Request(`https://api.example/v1/${keys.space}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${otherKeys.token}` }
    }),
    new Request(`https://api.example/v1/${otherKeys.space}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${otherKeys.token}` }
    }),
    new Request('https://api.example/v1/not-hex', {
      method: 'GET',
      headers: { Authorization: `Bearer ${keys.token}` }
    })
  ];

  const bodies = [];
  for (const req of cases) {
    const res = await handleBackupRequest(req, env);
    assert.equal(res.status, 401);
    bodies.push(await res.text());
  }
  assert.equal(new Set(bodies).size, 1, '401 の文面は理由を分けない');
});

test('worker: 大きすぎ（6MB超・Content-Length偽装含む）と合計超過（4GB超）を断る', async () => {
  const { keys, env } = await makeEnv();
  const oversized = new Uint8Array(MAX_OBJECT_BYTES + 1);

  const resHonest = await handleBackupRequest(
    new Request(`https://api.example/v1/${keys.space}/${VALID_NAME_1}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${keys.token}` },
      body: oversized
    }),
    env
  );
  assert.equal(resHonest.status, 413);

  // Content-Length を小さく偽装したストリームでも実バイト数で 413
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(MAX_OBJECT_BYTES));
      controller.enqueue(new Uint8Array([1]));
      controller.close();
    }
  });
  const resSpoofed = await handleBackupRequest(
    new Request(`https://api.example/v1/${keys.space}/${VALID_NAME_1}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${keys.token}`,
        'Content-Length': '10'
      },
      body: stream,
      duplex: 'half'
    }),
    env
  );
  assert.equal(resSpoofed.status, 413);

  // 合計 4GB 超過は 507
  const almostFullBucket = {
    async head() {
      return null;
    },
    async list() {
      return {
        objects: [{ key: `${keys.space}/${VALID_NAME_2}`, size: MAX_SPACE_BYTES - 5 }],
        truncated: false
      };
    },
    async put() {
      throw new Error('507 のとき put は呼ばれないべき');
    }
  };
  const resFull = await handleBackupRequest(
    new Request(`https://api.example/v1/${keys.space}/${VALID_NAME_1}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${keys.token}` },
      body: new Uint8Array(10)
    }),
    { ...env, BACKUP_BUCKET: almostFullBucket }
  );
  assert.equal(resFull.status, 507);
});

test('worker: 不正な名前・DELETE・POST・許可していない配信元を断る', async () => {
  const { keys, env } = await makeEnv();

  // 不正な名前
  for (const bad of ['bad', `${'a'.repeat(32)}.123.${'1'.repeat(16)}`, `${'A'.repeat(32)}.${String(1).padStart(13, '0')}.${'1'.repeat(16)}`]) {
    const res = await handleBackupRequest(
      new Request(`https://api.example/v1/${keys.space}/${bad}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${keys.token}` }
      }),
      env
    );
    assert.equal(res.status, 400);
  }

  // DELETE / POST は 405
  for (const method of ['DELETE', 'POST']) {
    const res = await handleBackupRequest(
      new Request(`https://api.example/v1/${keys.space}/${VALID_NAME_1}`, {
        method,
        headers: { Authorization: `Bearer ${keys.token}` }
      }),
      env
    );
    assert.equal(res.status, 405);
  }

  // 不明なパスは 404
  const notFound = await handleBackupRequest(
    new Request('https://api.example/v2/unknown', { method: 'GET' }),
    env
  );
  assert.equal(notFound.status, 404);

  // 許可していない Origin は 403 かつ CORS ヘッダー無し
  const badOrigin = 'https://evil.example.invalid';
  for (const method of ['OPTIONS', 'GET', 'PUT']) {
    const res = await handleBackupRequest(
      new Request(`https://api.example/v1/${keys.space}/${VALID_NAME_1}`, {
        method,
        headers: {
          Origin: badOrigin,
          Authorization: `Bearer ${keys.token}`
        },
        body: method === 'PUT' ? new Uint8Array([1]) : undefined
      }),
      env
    );
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
  }

  // 許可された Origin の OPTIONS は 204
  const preflight = await handleBackupRequest(
    new Request(`https://api.example/v1/${keys.space}/${VALID_NAME_1}`, {
      method: 'OPTIONS',
      headers: { Origin: ORIGIN }
    }),
    env
  );
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), ORIGIN);
});

test('worker: 既にある名前への PUT は 200 を返し中身を変えない', async () => {
  const { keys, bucket, env } = await makeEnv();
  const original = new Uint8Array([1, 2, 3, 4, 5]);
  const replacement = new Uint8Array([9, 9, 9, 9, 9]);

  const first = await handleBackupRequest(
    new Request(`https://api.example/v1/${keys.space}/${VALID_NAME_1}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${keys.token}`, Origin: ORIGIN },
      body: original
    }),
    env
  );
  assert.equal(first.status, 201);
  assert.equal(first.headers.get('Access-Control-Allow-Origin'), ORIGIN);

  const second = await handleBackupRequest(
    new Request(`https://api.example/v1/${keys.space}/${VALID_NAME_1}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${keys.token}`, Origin: ORIGIN },
      body: replacement
    }),
    env
  );
  assert.equal(second.status, 200);

  const stored = await bucket.get(`${keys.space}/${VALID_NAME_1}`);
  assert.deepEqual(stored.body, original);

  const getRes = await handleBackupRequest(
    new Request(`https://api.example/v1/${keys.space}/${VALID_NAME_1}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${keys.token}` }
    }),
    env
  );
  assert.equal(getRes.status, 200);
  assert.deepEqual(new Uint8Array(await getRes.arrayBuffer()), original);
});

test('worker: 一覧が 1000 件を超えても cursor で続きを全件取れる', async () => {
  const { keys, bucket, env } = await makeEnv();
  const total = 1205;
  for (let i = 0; i < total; i += 1) {
    const name = `${'b'.repeat(32)}.${String(1798800000000 + i).padStart(13, '0')}.${'c'.repeat(16)}`;
    await bucket.put(`${keys.space}/${name}`, new Uint8Array([i % 256]), {
      onlyIf: new Headers({ 'If-None-Match': '*' })
    });
  }

  const collected = [];
  let cursor = null;
  let pages = 0;
  do {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    const res = await handleBackupRequest(
      new Request(`https://api.example/v1/${keys.space}${query}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${keys.token}` }
      }),
      env
    );
    assert.equal(res.status, 200);
    const json = await res.json();
    collected.push(...json.objects.map(o => o.name));
    cursor = json.truncated ? json.cursor : null;
    pages += 1;
  } while (cursor);

  assert.equal(pages, 2);
  assert.equal(collected.length, total);
  assert.equal(new Set(collected).size, total);
});

test('serve.mjs: worker/ を配信せず、/backup-api/ を worker へつなぐ', async () => {
  assert.equal(resolveSafeFilePath(process.cwd(), '/worker/src/index.js').status, 403);
  assert.equal(resolveSafeFilePath(process.cwd(), '/worker/wrangler.toml').status, 403);

  const keys = await deriveBackupKeys(generateMasterKey());
  const tokenHash = await hashToken(keys.token);
  const server = createStaticServer(process.cwd(), {
    registered: `${keys.space}:${tokenHash}`
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const blocked = await fetch(`${base}/worker/src/index.js`);
    assert.equal(blocked.status, 403);

    const payload = new Uint8Array([1, 22, 33, 44]);
    const putRes = await fetch(`${base}/backup-api/v1/${keys.space}/${VALID_NAME_1}`, {
      method: 'PUT',
      headers: {
        Origin: base,
        Authorization: `Bearer ${keys.token}`,
        'Content-Type': 'application/octet-stream'
      },
      body: payload
    });
    assert.equal(putRes.status, 201);

    const listRes = await fetch(`${base}/backup-api/v1/${keys.space}`, {
      headers: {
        Origin: base,
        Authorization: `Bearer ${keys.token}`
      }
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.objects.length, 1);
    assert.equal(listJson.objects[0].name, VALID_NAME_1);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
