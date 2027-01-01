import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolveBackupEndpoint } from '../js/config.js';
import {
  DB_VERSION,
  computeEntryRestorePlan,
  computePhotoMetaMerge,
  isRecordSameVersion,
  makeOutboxId
} from '../js/core.js';
import { STORE_NAMES } from '../js/db.js';
import {
  decryptRecord,
  deriveBackupKeys,
  encryptRecord,
  generateMasterKey,
  hashToken
} from '../js/backup-crypto.js';
import {
  RETRY_BASE_MS,
  RETRY_MAX_MS,
  SAVE_DEBOUNCE_MS,
  SAVE_MAX_WAIT_MS,
  computeRetryDelayMs,
  createBackupSync
} from '../js/backup-sync.js';
import { createMemoryR2Bucket } from '../scripts/serve.mjs';
import { handleBackupRequest } from '../worker/src/index.js';

async function flushAsync() {
  for (let i = 0; i < 5; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

function createFakeClock() {
  let currentMs = 1_800_000_000_000;
  let nextId = 1;
  const timers = new Map();

  return {
    now: () => currentMs,
    setTimeout(fn, delay) {
      const id = nextId++;
      timers.set(id, { fn, runAt: currentMs + Math.max(0, Number(delay) || 0), delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    getScheduledDelays() {
      return Array.from(timers.values()).map(t => t.delay);
    },
    async advanceBy(ms) {
      const target = currentMs + ms;
      while (true) {
        let next = null;
        let nextKey = null;
        for (const [key, timer] of timers.entries()) {
          if (timer.runAt <= target && (!next || timer.runAt < next.runAt)) {
            next = timer;
            nextKey = key;
          }
        }
        if (!next) break;
        currentMs = next.runAt;
        timers.delete(nextKey);
        await next.fn();
      }
      currentMs = target;
    },
    pendingCount() {
      return timers.size;
    }
  };
}

function createMemoryDiaryStore(initialKey = null) {
  const entries = new Map();
  const photos = new Map();
  const versions = new Map();
  const settings = new Map();
  const outbox = new Map();
  let versionCounter = 0;

  if (initialKey) {
    settings.set('backup', { key: initialKey, createdAt: '2027-01-01T00:00:00.000Z' });
  }

  return {
    entries,
    photos,
    versions,
    settings,
    outbox,
    putEntryLocal(entry) {
      entries.set(entry.id, { ...entry });
      outbox.set(makeOutboxId('entry', entry.id), {
        id: makeOutboxId('entry', entry.id),
        kind: 'entry',
        targetId: entry.id
      });
    },
    putPhotoLocal(photo) {
      photos.set(photo.id, { ...photo });
      outbox.set(makeOutboxId('photo', photo.id), {
        id: makeOutboxId('photo', photo.id),
        kind: 'photo',
        targetId: photo.id
      });
      outbox.set(makeOutboxId('photometa', photo.id), {
        id: makeOutboxId('photometa', photo.id),
        kind: 'photometa',
        targetId: photo.id
      });
    },
    removePhotoLocal(photoId, removedAt) {
      const current = photos.get(photoId);
      if (!current) return;
      photos.set(photoId, { ...current, removedAt });
      outbox.set(makeOutboxId('photometa', photoId), {
        id: makeOutboxId('photometa', photoId),
        kind: 'photometa',
        targetId: photoId
      });
    },
    async getBackupKey() {
      const s = settings.get('backup');
      return s && s.key ? s.key : null;
    },
    async listOutbox() {
      return Array.from(outbox.values()).map(item => ({ ...item }));
    },
    async getEntry(id) {
      const entry = entries.get(id);
      return entry ? { ...entry } : null;
    },
    async getPhoto(id) {
      const photo = photos.get(id);
      return photo ? { ...photo } : null;
    },
    async clearOutboxIfUnchanged(item, snapshot) {
      const current = item.kind === 'entry' ? entries.get(item.targetId) : photos.get(item.targetId);
      if (isRecordSameVersion(item.kind, current, snapshot)) {
        outbox.delete(item.id);
        return true;
      }
      return false;
    },
    async applyRestoredEntry(remoteEntry) {
      const localEntry = entries.get(remoteEntry.id) || null;
      const existingVersions = Array.from(versions.values()).filter(v => v.date === remoteEntry.id);
      const plan = computeEntryRestorePlan(localEntry, remoteEntry, existingVersions, {
        makeId: () => `ver-${++versionCounter}`,
        now: () => '2027-01-10T00:00:00.000Z'
      });
      if (plan.entryToPut) {
        entries.set(remoteEntry.id, { ...plan.entryToPut });
      }
      if (plan.versionToPut) {
        versions.set(plan.versionToPut.id, plan.versionToPut);
      }
      return { applied: Boolean(plan.entryToPut || plan.versionToPut), winner: plan.winner };
    },
    async applyRestoredPhotoMeta(remoteMeta) {
      const localPhoto = photos.get(remoteMeta.id) || null;
      if (!localPhoto) {
        return { applied: false, needsBlob: true };
      }
      const merged = computePhotoMetaMerge(localPhoto, remoteMeta);
      if (merged.changed) {
        photos.set(remoteMeta.id, merged.photo);
        return { applied: true, needsBlob: false };
      }
      return { applied: false, needsBlob: false };
    },
    async applyRestoredPhoto(remoteMeta, binary) {
      const localPhoto = photos.get(remoteMeta.id) || null;
      if (localPhoto) {
        const merged = computePhotoMetaMerge(localPhoto, remoteMeta);
        if (merged.changed) {
          photos.set(remoteMeta.id, merged.photo);
          return { applied: true, created: false };
        }
        return { applied: false, created: false };
      }
      photos.set(remoteMeta.id, {
        id: remoteMeta.id,
        date: remoteMeta.date,
        mime: remoteMeta.mime || 'image/jpeg',
        width: remoteMeta.width,
        height: remoteMeta.height,
        blob: binary instanceof Uint8Array ? binary.slice() : new Uint8Array(binary),
        createdAt: remoteMeta.createdAt,
        removedAt: remoteMeta.removedAt ?? null
      });
      return { applied: true, created: true };
    }
  };
}

async function createWorkerFetch(bucket, masterKey, origin = 'http://127.0.0.1:5873') {
  const keys = await deriveBackupKeys(masterKey);
  const tokenHash = await hashToken(keys.token);
  const env = {
    BACKUP_BUCKET: bucket,
    REGISTERED: `${keys.space}:${tokenHash}`,
    ALLOWED_ORIGIN: origin
  };
  return async (url, init = {}) => {
    const fullUrl = url.startsWith('http') ? url : `${origin}${url}`;
    const request = new Request(fullUrl, {
      ...init,
      headers: {
        Origin: origin,
        ...(init.headers || {})
      }
    });
    return handleBackupRequest(request, env);
  };
}

test('config.js と db.js の基本構成（DB_VERSION=2・outbox・settings分離）', async () => {
  assert.equal(resolveBackupEndpoint('localhost'), '/backup-api');
  assert.equal(resolveBackupEndpoint('127.0.0.1'), '/backup-api');
  assert.equal(resolveBackupEndpoint('example.github.io'), '');
  assert.equal(resolveBackupEndpoint(''), '');
  assert.equal(
    resolveBackupEndpoint('tngmshr.github.io'),
    'https://mainichi-diary-backup.tngmshr.workers.dev'
  );

  assert.equal(DB_VERSION, 2);
  assert.ok(STORE_NAMES.includes('outbox'));

  const dbSource = await readFile(new URL('../js/db.js', import.meta.url), 'utf8');
  assert.match(dbSource, /item\.id === 'preferences'/);
  assert.match(dbSource, /get\('backup'\)/);
  assert.match(dbSource, /saveBackupKeyIfEmpty/);
  assert.match(dbSource, /runTransaction\(\['entries', 'versions', 'outbox'\]/);
  assert.match(dbSource, /runTransaction\(\['photos', 'outbox'\]/);
});

test('送信内容（URL・ヘッダー・本文）に本文・元の鍵・暗号鍵が含まれない', async () => {
  const masterKey = generateMasterKey();
  const keys = await deriveBackupKeys(masterKey);
  const secretText = 'SUPER_SECRET_DIARY_TEXT_秘密の日記本文';
  const bucket = createMemoryR2Bucket();
  const realFetch = await createWorkerFetch(bucket, masterKey);
  const captured = [];

  const store = createMemoryDiaryStore(masterKey);
  store.putEntryLocal({
    id: '2027-01-01',
    text: secretText,
    createdAt: '2027-01-01T08:00:00.000Z',
    updatedAt: '2027-01-01T09:00:00.000Z'
  });

  const sync = createBackupSync({
    endpoint: 'http://127.0.0.1:5873/backup-api',
    store,
    fetch: async (url, init) => {
      captured.push({ url, init });
      const workerUrl = url.replace('/backup-api', '');
      return realFetch(workerUrl, init);
    }
  });

  const result = await sync.syncNow();
  assert.equal(result.sentCount, 1);
  assert.equal(result.failedCount, 0);
  assert.equal(store.outbox.size, 0);
  assert.equal(captured.length, 1);

  const req = captured[0];
  const headersText = JSON.stringify(req.init.headers || {});
  const bodyBytes = new Uint8Array(req.init.body);
  const bodyLatin1 = new TextDecoder('latin1').decode(bodyBytes);
  const bodyUtf8 = new TextDecoder('utf-8', { fatal: false }).decode(bodyBytes);

  assert.equal(req.url.includes(masterKey), false);
  assert.equal(req.url.includes(secretText), false);
  assert.equal(req.url.includes('2027-01-01'), false);
  assert.equal(headersText.includes(masterKey), false);
  assert.equal(headersText.includes(secretText), false);
  assert.equal(headersText.includes(keys.token), true);
  assert.notEqual(keys.token, masterKey);
  assert.equal(bodyUtf8.includes(secretText), false);
  assert.equal(bodyUtf8.includes(masterKey), false);
  assert.equal(bodyLatin1.includes(masterKey), false);

  // 置き場に保存された内容を復号すると元に戻る
  const list = await bucket.list({ prefix: `${keys.space}/` });
  assert.equal(list.objects.length, 1);
  const stored = await bucket.get(list.objects[0].key);
  const name = list.objects[0].key.slice(keys.space.length + 1);
  const decrypted = await decryptRecord(keys, name, stored.body);
  assert.equal(decrypted.meta.text, secretText);
});

test('送信中に新しい文が保存されたら印が残り、次に新しい文が送られる', async () => {
  const masterKey = generateMasterKey();
  const keys = await deriveBackupKeys(masterKey);
  const bucket = createMemoryR2Bucket();
  const realFetch = await createWorkerFetch(bucket, masterKey);
  const store = createMemoryDiaryStore(masterKey);

  store.putEntryLocal({
    id: '2027-01-02',
    text: '最初の文',
    createdAt: '2027-01-02T08:00:00.000Z',
    updatedAt: '2027-01-02T08:00:00.000Z'
  });

  let callCount = 0;
  const sync = createBackupSync({
    endpoint: 'http://127.0.0.1:5873/backup-api',
    store,
    fetch: async (url, init) => {
      callCount += 1;
      if (callCount === 1) {
        // 送信中に新しい文を保存
        store.putEntryLocal({
          id: '2027-01-02',
          text: '送信中に書き足した新しい文',
          createdAt: '2027-01-02T08:00:00.000Z',
          updatedAt: '2027-01-02T08:05:00.000Z'
        });
      }
      return realFetch(url.replace('/backup-api', ''), init);
    }
  });

  await sync.syncNow();
  assert.equal(callCount, 1);
  assert.equal(store.outbox.has('entry:2027-01-02'), true, '新しい版の印が残るべき');

  await sync.syncNow();
  assert.equal(callCount, 2);
  assert.equal(store.outbox.size, 0);

  const list = await bucket.list({ prefix: `${keys.space}/` });
  assert.equal(list.objects.length, 2);
  const latestKey = list.objects[list.objects.length - 1].key;
  const stored = await bucket.get(latestKey);
  const decrypted = await decryptRecord(keys, latestKey.slice(keys.space.length + 1), stored.body);
  assert.equal(decrypted.meta.text, '送信中に書き足した新しい文');
});

test('通信断・500・401・507で端末の日記と印が失われず、再試行間隔と停止ルールが仕様どおり', async () => {
  assert.equal(computeRetryDelayMs(1), RETRY_BASE_MS);
  assert.equal(computeRetryDelayMs(2), 60_000);
  assert.equal(computeRetryDelayMs(3), 120_000);
  assert.equal(computeRetryDelayMs(10), RETRY_MAX_MS);

  const masterKey = generateMasterKey();
  const clock = createFakeClock();
  const store = createMemoryDiaryStore(masterKey);
  store.putEntryLocal({
    id: '2027-01-01',
    text: '1件目',
    createdAt: '2027-01-01T01:00:00.000Z',
    updatedAt: '2027-01-01T01:00:00.000Z'
  });
  store.putEntryLocal({
    id: '2027-01-02',
    text: '2件目',
    createdAt: '2027-01-02T01:00:00.000Z',
    updatedAt: '2027-01-02T01:00:00.000Z'
  });

  // 1件目が通信断、2件目は 201 → 残りは止まらず送られ、1件目の印は残る
  let mode = 'first-network-fail';
  let attempt = 0;
  const sync = createBackupSync({
    endpoint: 'http://127.0.0.1:5873/backup-api',
    store,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    fetch: async () => {
      attempt += 1;
      if (mode === 'first-network-fail') {
        if (attempt === 1) throw new Error('offline');
        return new Response('Created', { status: 201 });
      }
      if (mode === '500') return new Response('error', { status: 500 });
      if (mode === '401') return new Response('unauthorized', { status: 401 });
      if (mode === '507') return new Response('full', { status: 507 });
      return new Response('Created', { status: 201 });
    }
  });

  const r1 = await sync.syncNow();
  assert.equal(r1.sentCount, 1);
  assert.equal(r1.failedCount, 1);
  assert.equal(store.entries.size, 2);
  assert.equal(store.outbox.has('entry:2027-01-01'), true);
  assert.equal(store.outbox.has('entry:2027-01-02'), false);
  assert.deepEqual(clock.getScheduledDelays(), [30_000]);

  // 30秒後に自動再試行 → 500 で次は 60秒後
  mode = '500';
  await clock.advanceBy(30_000);
  await flushAsync();
  assert.equal(store.outbox.has('entry:2027-01-01'), true);
  assert.deepEqual(clock.getScheduledDelays(), [60_000]);

  // 60秒後に自動再試行 → 401 で停止し自動再試行タイマーは張らない
  mode = '401';
  await clock.advanceBy(60_000);
  await flushAsync();
  assert.equal(sync.getState().stoppedUntilRestart, true);
  assert.equal(sync.getState().stopStatus, 401);
  assert.equal(clock.pendingCount(), 0);
  assert.equal(store.outbox.has('entry:2027-01-01'), true);

  // 通常呼び出しはスキップされる
  const skipped = await sync.syncNow();
  assert.equal(skipped.skipped, true);

  // 起動時相当（allowAfterStop: true）で1回だけ再試行 → 507 でも同様に停止
  mode = '507';
  const r507 = await sync.syncNow({ reason: 'startup', allowAfterStop: true });
  assert.equal(r507.stopped, true);
  assert.equal(r507.stopStatus, 507);
  assert.equal(clock.pendingCount(), 0);
  assert.equal(store.entries.get('2027-01-01').text, '1件目');
  assert.equal(store.outbox.has('entry:2027-01-01'), true);

  // 次の起動で成功すれば印が消える
  mode = 'ok';
  const rOk = await sync.syncNow({ reason: 'startup', allowAfterStop: true });
  assert.equal(rOk.sentCount, 1);
  assert.equal(store.outbox.size, 0);
  sync.dispose();
});

test('保存デバウンス（20秒/最長2分）と二重実行防止が機能する', async () => {
  const masterKey = generateMasterKey();
  const clock = createFakeClock();
  const store = createMemoryDiaryStore(masterKey);
  store.putEntryLocal({
    id: '2027-01-05',
    text: '続けて書く日記',
    createdAt: '2027-01-05T10:00:00.000Z',
    updatedAt: '2027-01-05T10:00:00.000Z'
  });

  let active = 0;
  let maxActive = 0;
  let puts = 0;
  let releaseFirst;
  const firstStarted = new Promise(resolve => {
    releaseFirst = resolve;
  });
  let finishFirst;
  const gate = new Promise(resolve => {
    finishFirst = resolve;
  });

  const sync = createBackupSync({
    endpoint: 'http://127.0.0.1:5873/backup-api',
    store,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    fetch: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      puts += 1;
      if (puts === 1) {
        releaseFirst();
        await gate;
      }
      active -= 1;
      return new Response('Created', { status: 201 });
    }
  });

  // 二重に呼んでも同時に走らない
  const p1 = sync.syncNow();
  const p2 = sync.syncNow();
  await firstStarted;
  assert.equal(puts, 1);
  finishFirst();
  await Promise.all([p1, p2]);
  assert.equal(maxActive, 1);

  // 保存を 10秒おきに繰り返しても、最長 2分（SAVE_MAX_WAIT_MS）で必ず送信される
  store.putEntryLocal({
    id: '2027-01-05',
    text: '続き',
    createdAt: '2027-01-05T10:00:00.000Z',
    updatedAt: '2027-01-05T10:01:00.000Z'
  });
  for (let i = 0; i < 11; i += 1) {
    sync.notifySaved();
    await clock.advanceBy(10_000);
    assert.equal(puts, 1, 'まだ2分未満でデバウンス延長中');
  }
  sync.notifySaved();
  await clock.advanceBy(10_000);
  await flushAsync();
  assert.equal(puts, 2, '最長2分で送信される');

  // 単独保存は 20秒後（SAVE_DEBOUNCE_MS）に送信される
  store.putEntryLocal({
    id: '2027-01-05',
    text: 'さらに続き',
    createdAt: '2027-01-05T10:00:00.000Z',
    updatedAt: '2027-01-05T10:05:00.000Z'
  });
  sync.notifySaved();
  await clock.advanceBy(SAVE_DEBOUNCE_MS - 1);
  await flushAsync();
  assert.equal(puts, 2);
  await clock.advanceBy(1);
  await flushAsync();
  assert.equal(puts, 3);
  assert.equal(SAVE_MAX_WAIT_MS, 120_000);
  sync.dispose();
});

test('戻す: 新旧比較・同時刻・外した写真・壊れた1件・中断やり直し・2回連続の冪等性', async () => {
  const masterKey = generateMasterKey();
  const keys = await deriveBackupKeys(masterKey);
  const bucket = createMemoryR2Bucket();
  const realFetch = await createWorkerFetch(bucket, masterKey);

  // 控え側にデータを用意
  const putEncrypted = async ({ meta, binary = null, versionMs }) => {
    const { name, body } = await encryptRecord(keys, { meta, binary, versionMs });
    await bucket.put(`${keys.space}/${name}`, body, { onlyIf: new Headers({ 'If-None-Match': '*' }) });
    return name;
  };

  // 1. 端末の方が新しい日
  await putEncrypted({
    meta: {
      kind: 'entry',
      id: '2027-01-01',
      text: '控えの古い文',
      createdAt: '2027-01-01T08:00:00.000Z',
      updatedAt: '2027-01-01T09:00:00.000Z'
    },
    versionMs: Date.parse('2027-01-01T09:00:00.000Z')
  });

  // 2. 控えの方が新しい日
  await putEncrypted({
    meta: {
      kind: 'entry',
      id: '2027-01-02',
      text: '控えの新しい文',
      createdAt: '2027-01-02T08:00:00.000Z',
      updatedAt: '2027-01-02T12:00:00.000Z'
    },
    versionMs: Date.parse('2027-01-02T12:00:00.000Z')
  });

  // 3. 同時刻で文が違う日
  await putEncrypted({
    meta: {
      kind: 'entry',
      id: '2027-01-03',
      text: '同時刻の控えの文',
      createdAt: '2027-01-03T08:00:00.000Z',
      updatedAt: '2027-01-03T10:00:00.000Z'
    },
    versionMs: Date.parse('2027-01-03T10:00:00.000Z')
  });

  // 4. 写真（控えで外した写真 p1、端末で外した写真 p2、新規で外したままの写真 p3）
  const imgBytes = new Uint8Array([10, 20, 30, 40]);
  await putEncrypted({
    meta: { kind: 'photo', id: 'p1', date: '2027-01-01', mime: 'image/jpeg', width: 100, height: 80, createdAt: '2027-01-01T08:00:00.000Z' },
    binary: imgBytes,
    versionMs: Date.parse('2027-01-01T08:00:00.000Z')
  });
  await putEncrypted({
    meta: { kind: 'photometa', id: 'p1', date: '2027-01-01', mime: 'image/jpeg', width: 100, height: 80, createdAt: '2027-01-01T08:00:00.000Z', removedAt: null },
    versionMs: Date.parse('2027-01-01T08:00:00.000Z')
  });
  await putEncrypted({
    meta: { kind: 'photometa', id: 'p1', date: '2027-01-01', mime: 'image/jpeg', width: 100, height: 80, createdAt: '2027-01-01T08:00:00.000Z', removedAt: '2027-01-01T11:00:00.000Z' },
    versionMs: Date.parse('2027-01-01T11:00:00.000Z')
  });

  await putEncrypted({
    meta: { kind: 'photo', id: 'p2', date: '2027-01-02', mime: 'image/jpeg', width: 100, height: 80, createdAt: '2027-01-02T08:00:00.000Z' },
    binary: imgBytes,
    versionMs: Date.parse('2027-01-02T08:00:00.000Z')
  });
  await putEncrypted({
    meta: { kind: 'photometa', id: 'p2', date: '2027-01-02', mime: 'image/jpeg', width: 100, height: 80, createdAt: '2027-01-02T08:00:00.000Z', removedAt: null },
    versionMs: Date.parse('2027-01-02T08:00:00.000Z')
  });

  await putEncrypted({
    meta: { kind: 'photo', id: 'p3', date: '2027-01-03', mime: 'image/jpeg', width: 100, height: 80, createdAt: '2027-01-03T08:00:00.000Z' },
    binary: imgBytes,
    versionMs: Date.parse('2027-01-03T08:00:00.000Z')
  });
  await putEncrypted({
    meta: { kind: 'photometa', id: 'p3', date: '2027-01-03', mime: 'image/jpeg', width: 100, height: 80, createdAt: '2027-01-03T08:00:00.000Z', removedAt: '2027-01-03T12:00:00.000Z' },
    versionMs: Date.parse('2027-01-03T12:00:00.000Z')
  });

  // 5. 壊れた1件を混ぜる
  const brokenName = `${'a'.repeat(32)}.${String(1798900000000).padStart(13, '0')}.${'b'.repeat(16)}`;
  await bucket.put(`${keys.space}/${brokenName}`, new Uint8Array([1, 2, 3, 4, 5]), {
    onlyIf: new Headers({ 'If-None-Match': '*' })
  });

  const store = createMemoryDiaryStore(masterKey);
  store.entries.set('2027-01-01', {
    id: '2027-01-01',
    text: '端末の新しい文',
    createdAt: '2027-01-01T08:00:00.000Z',
    updatedAt: '2027-01-01T15:00:00.000Z'
  });
  store.entries.set('2027-01-02', {
    id: '2027-01-02',
    text: '端末の古い文',
    createdAt: '2027-01-02T08:00:00.000Z',
    updatedAt: '2027-01-02T09:00:00.000Z'
  });
  store.entries.set('2027-01-03', {
    id: '2027-01-03',
    text: '同時刻の端末の文',
    createdAt: '2027-01-03T08:00:00.000Z',
    updatedAt: '2027-01-03T10:00:00.000Z'
  });
  store.photos.set('p1', {
    id: 'p1', date: '2027-01-01', mime: 'image/jpeg', width: 100, height: 80,
    blob: imgBytes, createdAt: '2027-01-01T08:00:00.000Z', removedAt: null
  });
  store.photos.set('p2', {
    id: 'p2', date: '2027-01-02', mime: 'image/jpeg', width: 100, height: 80,
    blob: imgBytes, createdAt: '2027-01-02T08:00:00.000Z', removedAt: '2027-01-02T11:30:00.000Z'
  });

  // まず1回目: 途中の1件で通信断になっても他は戻り、失敗件数が返る
  let getCount = 0;
  const syncPartial = createBackupSync({
    endpoint: 'http://127.0.0.1:5873/backup-api',
    store,
    fetch: async (url, init = {}) => {
      if (init.method === 'GET' && /\/v1\/[^/]+\/[^/?]+$/.test(url)) {
        getCount += 1;
        if (getCount === 2) {
          throw new Error('dropped');
        }
      }
      return realFetch(url.replace('/backup-api', ''), init);
    }
  });
  const partialRes = await syncPartial.restoreAll();
  assert.equal(partialRes.failedCount, 2); // 通信断1件 + 壊れた1件

  // 2回目: 通信復帰後にやり直す
  const sync = createBackupSync({
    endpoint: 'http://127.0.0.1:5873/backup-api',
    store,
    fetch: async (url, init) => realFetch(url.replace('/backup-api', ''), init)
  });
  const res1 = await sync.restoreAll();
  assert.equal(res1.failedCount, 1); // 壊れた1件だけ

  assert.equal(store.entries.get('2027-01-01').text, '端末の新しい文');
  assert.equal(store.entries.get('2027-01-02').text, '控えの新しい文');
  assert.equal(store.entries.get('2027-01-03').text, '同時刻の端末の文');

  const versionTexts = Array.from(store.versions.values()).map(v => `${v.date}:${v.text}`).sort();
  assert.deepEqual(versionTexts, [
    '2027-01-01:控えの古い文',
    '2027-01-02:端末の古い文',
    '2027-01-03:同時刻の控えの文'
  ]);

  assert.equal(store.photos.get('p1').removedAt, '2027-01-01T11:00:00.000Z');
  assert.equal(store.photos.get('p2').removedAt, '2027-01-02T11:30:00.000Z');
  assert.equal(store.photos.get('p3').removedAt, '2027-01-03T12:00:00.000Z');
  assert.deepEqual(store.photos.get('p3').blob, imgBytes);

  const snapshotEntries = JSON.stringify(Array.from(store.entries.entries()));
  const snapshotVersions = JSON.stringify(Array.from(store.versions.entries()));
  const snapshotPhotos = JSON.stringify(
    Array.from(store.photos.entries()).map(([k, v]) => [k, { ...v, blob: Array.from(v.blob) }])
  );

  // もう1回続けて戻しても結果が変わらない
  const res2 = await sync.restoreAll();
  assert.equal(res2.failedCount, 1);
  assert.equal(JSON.stringify(Array.from(store.entries.entries())), snapshotEntries);
  assert.equal(JSON.stringify(Array.from(store.versions.entries())), snapshotVersions);
  assert.equal(
    JSON.stringify(Array.from(store.photos.entries()).map(([k, v]) => [k, { ...v, blob: Array.from(v.blob) }])),
    snapshotPhotos
  );
});

test('戻す: 写真の枚数は見える写真だけを1枚ずつ数え、本体の無い写真は戻せなかった分に入れる', async () => {
  const masterKey = generateMasterKey();
  const keys = await deriveBackupKeys(masterKey);
  const bucket = createMemoryR2Bucket();
  const realFetch = await createWorkerFetch(bucket, masterKey);
  const createdAt = '2027-01-01T08:00:00.000Z';
  const put = async (kind, id, removedAt = null) => {
    const meta = { kind, id, date: '2027-01-01', mime: 'image/jpeg', width: 10, height: 8, createdAt };
    if (kind === 'photometa') {
      meta.removedAt = removedAt;
    }
    const { name, body } = await encryptRecord(keys, {
      meta,
      binary: kind === 'photo' ? new Uint8Array([1, 2, 3]) : null,
      versionMs: Date.parse(removedAt ?? createdAt)
    });
    await bucket.put(`${keys.space}/${name}`, body);
  };

  // 見える写真（本体＋情報）、外した写真（本体＋情報2つ）、情報だけの写真
  await put('photo', 'visible');
  await put('photometa', 'visible');
  await put('photo', 'removed');
  await put('photometa', 'removed');
  await put('photometa', 'removed', '2027-01-01T11:00:00.000Z');
  await put('photometa', 'no-body');

  const store = createMemoryDiaryStore(masterKey);
  const sync = createBackupSync({
    endpoint: 'http://127.0.0.1:5873/backup-api',
    store,
    fetch: async (url, init) => realFetch(url.replace('/backup-api', ''), init)
  });
  const result = await sync.restoreAll();
  sync.dispose();

  assert.equal(result.restoredPhotos, 1);
  assert.equal(result.failedCount, 1);
  assert.equal(store.photos.has('visible'), true);
  assert.equal(store.photos.get('removed').removedAt, '2027-01-01T11:00:00.000Z');
});

test('送信中に保存と送信の依頼が来たら、終わった直後に新しい文も送る', async () => {
  const masterKey = generateMasterKey();
  const bucket = createMemoryR2Bucket();
  const realFetch = await createWorkerFetch(bucket, masterKey);
  const store = createMemoryDiaryStore(masterKey);
  const entry = (text, updatedAt) => ({
    id: '2027-01-02', text, createdAt: '2027-01-02T08:00:00.000Z', updatedAt
  });
  store.putEntryLocal(entry('最初の文', '2027-01-02T08:00:00.000Z'));

  let callCount = 0;
  const sync = createBackupSync({
    endpoint: 'http://127.0.0.1:5873',
    store,
    fetch: async (url, init) => {
      callCount += 1;
      if (callCount === 1) {
        store.putEntryLocal(entry('書き足した文', '2027-01-02T08:05:00.000Z'));
        sync.notifySaved();
        void sync.flushOnLeave();
      }
      return realFetch(url, init);
    }
  });

  const result = await sync.syncNow();
  assert.equal(callCount, 2);
  assert.equal(result.sentCount, 2);
  assert.equal(store.outbox.size, 0, '印を残したまま止まらない');
  sync.dispose();
});

test('応答が返らない送信は打ち切り、印を残して再試行で送れる', async () => {
  const masterKey = generateMasterKey();
  const bucket = createMemoryR2Bucket();
  const realFetch = await createWorkerFetch(bucket, masterKey);
  const store = createMemoryDiaryStore(masterKey);
  const clock = createFakeClock();
  store.putEntryLocal({
    id: '2027-01-02',
    text: '文',
    createdAt: '2027-01-02T08:00:00.000Z',
    updatedAt: '2027-01-02T08:00:00.000Z'
  });

  let callCount = 0;
  let firstSignal = null;
  const started = {};
  started.promise = new Promise(resolve => { started.resolve = resolve; });
  const sync = createBackupSync({
    endpoint: 'http://127.0.0.1:5873',
    store,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    fetch: (url, init) => {
      callCount += 1;
      if (callCount === 1) {
        firstSignal = init.signal;
        started.resolve();
        return new Promise(() => {});
      }
      return realFetch(url, init);
    }
  });

  const running = sync.syncNow();
  await started.promise;
  await clock.advanceBy(120_000);
  const result = await running;
  assert.equal(result.failedCount, 1);
  assert.equal(firstSignal.aborted, true);
  assert.equal(store.outbox.size, 1);
  assert.equal(sync.getState().running, false);
  assert.equal(sync.getState().hasRetryTimer, true);

  await sync.syncNow();
  assert.equal(callCount, 2);
  assert.equal(store.outbox.size, 0);
  sync.dispose();
});

test('戻す: 最新の版が壊れていたら1つ前の版に戻り、通信の失敗では古い版に替えない', async () => {
  const masterKey = generateMasterKey();
  const keys = await deriveBackupKeys(masterKey);
  const bucket = createMemoryR2Bucket();
  const realFetch = await createWorkerFetch(bucket, masterKey);
  const put = async (text, updatedAt, broken) => {
    const { name, body } = await encryptRecord(keys, {
      meta: { kind: 'entry', id: '2027-01-02', text, createdAt: updatedAt, updatedAt },
      binary: null,
      versionMs: Date.parse(updatedAt)
    });
    const bytes = new Uint8Array(body);
    if (broken) bytes[bytes.length - 1] ^= 0xff;
    await bucket.put(`${keys.space}/${name}`, bytes, { onlyIf: new Headers({ 'If-None-Match': '*' }) });
    return name;
  };
  await put('1つ前の文', '2027-01-02T08:00:00.000Z', false);
  const newest = await put('壊れた文', '2027-01-02T09:00:00.000Z', true);

  const offlineStore = createMemoryDiaryStore(masterKey);
  const offline = createBackupSync({
    endpoint: 'http://127.0.0.1:5873',
    store: offlineStore,
    fetch: (url, init) =>
      url.endsWith(newest) ? Promise.reject(new TypeError('通信断')) : realFetch(url, init)
  });
  const failed = await offline.restoreAll({ key: masterKey });
  assert.equal(failed.restoredEntries, 0);
  assert.equal(failed.failedCount, 1);

  const store = createMemoryDiaryStore(masterKey);
  const sync = createBackupSync({ endpoint: 'http://127.0.0.1:5873', store, fetch: realFetch });
  const result = await sync.restoreAll({ key: masterKey });
  assert.equal(result.restoredEntries, 1);
  assert.equal(result.olderUsedCount, 1);
  assert.equal(result.failedCount, 0);
  assert.equal(store.entries.get('2027-01-02').text, '1つ前の文');
});
