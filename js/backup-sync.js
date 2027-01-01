import {
  decryptRecord,
  deriveBackupKeys,
  encryptRecord,
  isValidMasterKey,
  parseObjectName,
  toVersionMs
} from './backup-crypto.js';

export const SAVE_DEBOUNCE_MS = 20_000;
export const SAVE_MAX_WAIT_MS = 120_000;
export const RETRY_BASE_MS = 30_000;
export const RETRY_MAX_MS = 30 * 60 * 1000;

const KIND_ORDER = {
  entry: 0,
  photo: 1,
  photometa: 2
};

const TRANSFER_TIMEOUT_MS = 120_000;
const LIST_TIMEOUT_MS = 30_000;

export function computeRetryDelayMs(failureCount) {
  const exponent = Math.max(0, (Number(failureCount) || 1) - 1);
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * (2 ** exponent));
}

function normalizeEndpoint(endpoint) {
  if (typeof endpoint !== 'string') return '';
  return endpoint.trim().replace(/\/+$/, '');
}

async function readBinaryBytes(source) {
  if (!source) return new Uint8Array(0);
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  }
  if (typeof source.arrayBuffer === 'function') {
    const buffer = await source.arrayBuffer();
    return new Uint8Array(buffer);
  }
  throw new Error('写真のデータを読み取れませんでした。');
}

function sortOutboxItems(items) {
  return [...items].sort((a, b) => {
    const orderA = KIND_ORDER[a.kind] ?? 99;
    const orderB = KIND_ORDER[b.kind] ?? 99;
    if (orderA !== orderB) return orderA - orderB;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

function buildPhotoMetaFromRecord(photo) {
  return {
    kind: 'photometa',
    id: photo.id,
    date: photo.date,
    mime: photo.mime || 'image/jpeg',
    width: photo.width,
    height: photo.height,
    createdAt: photo.createdAt,
    removedAt: photo.removedAt ?? null
  };
}

function computePhotoMetaVersionMs(photo) {
  const createdMs = toVersionMs(photo.createdAt);
  if (photo.removedAt != null) {
    return Math.max(createdMs + 1, toVersionMs(photo.removedAt));
  }
  return createdMs;
}

function mergeRemovedAtForPair(metaA, metaB) {
  const removedA = metaA && metaA.removedAt != null ? metaA.removedAt : null;
  const removedB = metaB && metaB.removedAt != null ? metaB.removedAt : null;
  if (removedA === null) return removedB;
  if (removedB === null) return removedA;
  const timeA = Date.parse(removedA) || 0;
  const timeB = Date.parse(removedB) || 0;
  if (timeB < timeA || (timeB === timeA && String(removedB) < String(removedA))) {
    return removedB;
  }
  return removedA;
}

export function createBackupSync({
  endpoint = '',
  store,
  fetch: fetchImpl = (...args) => globalThis.fetch(...args),
  now = () => Date.now(),
  setTimeout: setTimeoutImpl = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: clearTimeoutImpl = id => globalThis.clearTimeout(id),
  isOnline = () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false),
  onSyncComplete = null
} = {}) {
  const baseUrl = normalizeEndpoint(endpoint);

  let cachedMasterKey = null;
  let cachedKeys = null;
  let runningPromise = null;
  let rerunRequested = false;
  let stoppedUntilRestart = false;
  let stopStatus = null;
  let consecutiveFailures = 0;

  let debounceTimer = null;
  let maxWaitTimer = null;
  let firstSaveAt = null;
  let retryTimer = null;
  let disposed = false;

  async function getDerivedKeys(explicitKey = undefined) {
    const rawKey = explicitKey !== undefined ? explicitKey : await store.getBackupKey();
    if (!isValidMasterKey(rawKey)) {
      return null;
    }
    if (cachedMasterKey === rawKey && cachedKeys) {
      return cachedKeys;
    }
    const derived = await deriveBackupKeys(rawKey);
    if (explicitKey === undefined) {
      cachedMasterKey = rawKey;
      cachedKeys = derived;
    }
    return derived;
  }

  // 応答が返らない通信を打ち切る。本文の読み取りまでを時間内に終える。
  async function requestWithTimeout(url, init, timeoutMs, readBody = null) {
    const controller = new AbortController();
    let timer = null;
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeoutImpl(() => {
        reject(new Error('通信が時間内に終わりませんでした。'));
        controller.abort();
      }, timeoutMs);
    });
    const work = (async () => {
      const response = await fetchImpl(url, { ...init, signal: controller.signal });
      const body = readBody && response.ok ? await readBody(response) : null;
      return { response, body };
    })();
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeoutImpl(timer);
    }
  }

  function clearSaveTimers() {
    if (debounceTimer !== null) {
      clearTimeoutImpl(debounceTimer);
      debounceTimer = null;
    }
    if (maxWaitTimer !== null) {
      clearTimeoutImpl(maxWaitTimer);
      maxWaitTimer = null;
    }
    firstSaveAt = null;
  }

  function clearRetryTimer() {
    if (retryTimer !== null) {
      clearTimeoutImpl(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleRetry() {
    clearRetryTimer();
    if (disposed || stoppedUntilRestart || !baseUrl) return;
    const delayMs = computeRetryDelayMs(consecutiveFailures);
    retryTimer = setTimeoutImpl(() => {
      retryTimer = null;
      void syncNow({ reason: 'retry' });
    }, delayMs);
  }

  async function buildPayloadForItem(item) {
    if (item.kind === 'entry') {
      const entry = await store.getEntry(item.targetId);
      if (!entry) return null;
      const snapshot = {
        id: entry.id,
        text: typeof entry.text === 'string' ? entry.text : '',
        createdAt: entry.createdAt || '',
        updatedAt: entry.updatedAt || ''
      };
      return {
        snapshot,
        meta: {
          kind: 'entry',
          id: snapshot.id,
          text: snapshot.text,
          createdAt: snapshot.createdAt,
          updatedAt: snapshot.updatedAt
        },
        binary: null,
        versionMs: toVersionMs(snapshot.updatedAt || snapshot.createdAt || now())
      };
    }

    if (item.kind === 'photo') {
      const photo = await store.getPhoto(item.targetId);
      if (!photo) return null;
      const binary = await readBinaryBytes(photo.blob);
      const snapshot = { id: photo.id };
      return {
        snapshot,
        meta: {
          kind: 'photo',
          id: photo.id,
          date: photo.date,
          mime: photo.mime || 'image/jpeg',
          width: photo.width,
          height: photo.height,
          createdAt: photo.createdAt
        },
        binary,
        versionMs: toVersionMs(photo.createdAt)
      };
    }

    if (item.kind === 'photometa') {
      const photo = await store.getPhoto(item.targetId);
      if (!photo) return null;
      const meta = buildPhotoMetaFromRecord(photo);
      const snapshot = {
        id: photo.id,
        date: photo.date,
        mime: photo.mime,
        width: photo.width,
        height: photo.height,
        createdAt: photo.createdAt,
        removedAt: photo.removedAt ?? null
      };
      return {
        snapshot,
        meta,
        binary: null,
        versionMs: computePhotoMetaVersionMs(photo)
      };
    }

    return null;
  }

  async function runSync() {
    let sentCount = 0;
    let failedCount = 0;

    let keys;
    try {
      keys = await getDerivedKeys();
    } catch {
      return { skipped: true, sentCount: 0, failedCount: 0, stopped: false, stopStatus: null };
    }
    if (!keys) {
      return { skipped: true, sentCount: 0, failedCount: 0, stopped: false, stopStatus: null };
    }

    let items;
    try {
      items = sortOutboxItems(await store.listOutbox());
    } catch {
      consecutiveFailures += 1;
      scheduleRetry();
      return { skipped: false, sentCount: 0, failedCount: 1, stopped: false, stopStatus: null };
    }

    if (items.length === 0) {
      consecutiveFailures = 0;
      clearRetryTimer();
      return { skipped: false, sentCount: 0, failedCount: 0, stopped: false, stopStatus: null };
    }

    for (const item of items) {
      if (disposed) break;
      let payload;
      try {
        payload = await buildPayloadForItem(item);
      } catch {
        failedCount += 1;
        continue;
      }

      if (!payload) {
        continue;
      }

      let encrypted;
      try {
        encrypted = await encryptRecord(keys, {
          meta: payload.meta,
          binary: payload.binary,
          versionMs: payload.versionMs
        });
      } catch {
        failedCount += 1;
        continue;
      }

      let response;
      try {
        ({ response } = await requestWithTimeout(
          `${baseUrl}/v1/${keys.space}/${encrypted.name}`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${keys.token}`,
              'Content-Type': 'application/octet-stream'
            },
            body: encrypted.body
          },
          TRANSFER_TIMEOUT_MS
        ));
      } catch {
        failedCount += 1;
        continue;
      }

      if (response && (response.status === 200 || response.status === 201)) {
        try {
          await store.clearOutboxIfUnchanged(item, payload.snapshot);
        } catch {
          // 印の更新に失敗しても次の回に再送すれば重複しない。
        }
        sentCount += 1;
        continue;
      }

      if (response && (response.status === 401 || response.status === 507)) {
        stoppedUntilRestart = true;
        stopStatus = response.status;
        clearSaveTimers();
        clearRetryTimer();
        return {
          skipped: false,
          sentCount,
          failedCount: failedCount + 1,
          stopped: true,
          stopStatus
        };
      }

      failedCount += 1;
    }

    if (failedCount > 0) {
      consecutiveFailures += 1;
      scheduleRetry();
    } else {
      consecutiveFailures = 0;
      clearRetryTimer();
      if (sentCount > 0 && typeof store.recordBackupSuccess === 'function') {
        try {
          const remaining = await store.listOutbox();
          if (Array.isArray(remaining) && remaining.length === 0) {
            await store.recordBackupSuccess(new Date(now()).toISOString());
          }
        } catch {
          // 状態の記録に失敗しても送信結果には影響させない。
        }
      }
    }

    return {
      skipped: false,
      sentCount,
      failedCount,
      stopped: false,
      stopStatus: null
    };
  }

  function syncNow({ reason = 'manual', allowAfterStop = false } = {}) {
    void reason;
    if (disposed || !baseUrl) {
      return Promise.resolve({
        skipped: true,
        sentCount: 0,
        failedCount: 0,
        stopped: stoppedUntilRestart,
        stopStatus
      });
    }

    if (runningPromise) {
      // 送信中に届いた依頼は、終わった直後にもう一度印を見て送る。
      rerunRequested = true;
      return runningPromise;
    }

    if (stoppedUntilRestart) {
      if (!allowAfterStop) {
        return Promise.resolve({
          skipped: true,
          sentCount: 0,
          failedCount: 0,
          stopped: true,
          stopStatus
        });
      }
      stoppedUntilRestart = false;
      stopStatus = null;
      consecutiveFailures = 0;
    }

    if (!isOnline()) {
      return Promise.resolve({
        skipped: true,
        sentCount: 0,
        failedCount: 0,
        stopped: false,
        stopStatus: null
      });
    }

    runningPromise = runUntilSettled().finally(() => {
      runningPromise = null;
    });
    return runningPromise;
  }

  async function runUntilSettled() {
    rerunRequested = false;
    let result = await runSync();
    // 失敗が残った回は再試行の予約に任せ、続けては送らない。
    while (
      rerunRequested && !disposed && !result.skipped && !result.stopped && result.failedCount === 0
    ) {
      rerunRequested = false;
      const next = await runSync();
      result = { ...next, sentCount: result.sentCount + next.sentCount };
    }
    if (typeof onSyncComplete === 'function') {
      try {
        onSyncComplete(result);
      } catch {
        // 画面側の更新失敗で同期処理自体は壊さない。
      }
    }
    return result;
  }

  function notifySaved() {
    if (disposed || !baseUrl || stoppedUntilRestart) return;

    const currentTime = now();
    if (firstSaveAt === null) {
      firstSaveAt = currentTime;
      maxWaitTimer = setTimeoutImpl(() => {
        clearSaveTimers();
        void syncNow({ reason: 'max-wait' });
      }, SAVE_MAX_WAIT_MS);
    }

    if (debounceTimer !== null) {
      clearTimeoutImpl(debounceTimer);
      debounceTimer = null;
    }

    const elapsed = Math.max(0, currentTime - firstSaveAt);
    const remainingMax = Math.max(0, SAVE_MAX_WAIT_MS - elapsed);
    const waitMs = Math.min(SAVE_DEBOUNCE_MS, remainingMax);

    debounceTimer = setTimeoutImpl(() => {
      clearSaveTimers();
      void syncNow({ reason: 'debounced-save' });
    }, waitMs);
  }

  function flushOnLeave() {
    clearSaveTimers();
    return syncNow({ reason: 'leave' });
  }

  function onOnline() {
    if (disposed || !baseUrl || stoppedUntilRestart) {
      return Promise.resolve({
        skipped: true,
        sentCount: 0,
        failedCount: 0,
        stopped: stoppedUntilRestart,
        stopStatus
      });
    }
    clearRetryTimer();
    return syncNow({ reason: 'online' });
  }

  async function listAllRemoteObjects(keys) {
    const objects = [];
    const seenCursors = new Set();
    let cursor = null;

    while (true) {
      const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
      const { response, body: page } = await requestWithTimeout(
        `${baseUrl}/v1/${keys.space}${query}`,
        { method: 'GET', headers: { Authorization: `Bearer ${keys.token}` } },
        LIST_TIMEOUT_MS,
        res => res.json()
      );

      if (response.status === 401) {
        throw new Error('控えの確認ができませんでした。鍵の設定を確かめてください。');
      }
      if (!response.ok) {
        throw new Error('控えの一覧を取れませんでした。通信を確かめてもう一度お試しください。');
      }

      const pageObjects = Array.isArray(page && page.objects) ? page.objects : [];
      for (const obj of pageObjects) {
        objects.push({
          name: obj && typeof obj.name === 'string' ? obj.name : '',
          size: Number(obj && obj.size) || 0
        });
      }

      if (!page || !page.truncated || !page.cursor || seenCursors.has(page.cursor)) {
        break;
      }
      seenCursors.add(page.cursor);
      cursor = page.cursor;
    }

    return objects;
  }

  async function restoreAll({ key } = {}) {
    if (!baseUrl) {
      throw new Error('控えの送り先が設定されていません。');
    }

    const keys = await getDerivedKeys(key);
    if (!keys) {
      throw new Error('控えの鍵が設定されていません。');
    }

    const allObjects = await listAllRemoteObjects(keys);
    const versionsByTarget = new Map();
    let failedCount = 0;
    let olderUsedCount = 0;

    for (const obj of allObjects) {
      const parsed = parseObjectName(obj.name);
      if (!parsed) {
        failedCount += 1;
        continue;
      }
      const versions = versionsByTarget.get(parsed.targetHash) || [];
      versions.push({ name: obj.name, size: obj.size, versionMs: parsed.versionMs });
      versionsByTarget.set(parsed.targetHash, versions);
    }

    // 対象ごとに新しい順。文字だけの控えを先に戻すため、対象は小さい順。
    const targets = Array.from(versionsByTarget.values());
    for (const versions of targets) {
      versions.sort((x, y) => y.versionMs - x.versionMs || (x.name < y.name ? 1 : -1));
    }
    targets.sort((x, y) => x[0].size - y[0].size);

    // 壊れた版は飛ばして1つ前の版を試す。通信の失敗では古い版に替えない。
    async function fetchNewestReadable(versions) {
      for (let index = 0; index < versions.length; index += 1) {
        const { name } = versions[index];
        let result;
        try {
          result = await requestWithTimeout(
            `${baseUrl}/v1/${keys.space}/${name}`,
            { method: 'GET', headers: { Authorization: `Bearer ${keys.token}` } },
            TRANSFER_TIMEOUT_MS,
            async res => new Uint8Array(await res.arrayBuffer())
          );
        } catch {
          return null;
        }
        if (result.response.status === 401) {
          throw new Error('控えの確認ができませんでした。鍵の設定を確かめてください。');
        }
        if (!result.response.ok) return null;
        try {
          const decrypted = await decryptRecord(keys, name, result.body);
          if (index > 0) olderUsedCount += 1;
          return decrypted;
        } catch {
          // 次に新しい版へ。
        }
      }
      return null;
    }

    const pendingPhotoMetaById = new Map();
    let restoredEntries = 0;
    // 写真は「情報」と「本体」の2つで1枚。外した写真は画面に出ないので枚数に入れない。
    const restoredPhotoRemoved = new Map();
    const notePhotoRestored = (id, removedAt) => {
      restoredPhotoRemoved.set(id, Boolean(restoredPhotoRemoved.get(id)) || removedAt != null);
    };

    for (const versions of targets) {
      const decrypted = await fetchNewestReadable(versions);
      if (!decrypted) {
        failedCount += 1;
        continue;
      }

      try {
        const { meta, binary } = decrypted;
        if (meta.kind === 'entry') {
          const entry = {
            id: meta.id,
            text: typeof meta.text === 'string' ? meta.text : '',
            createdAt: meta.createdAt || '',
            updatedAt: meta.updatedAt || ''
          };
          await store.applyRestoredEntry(entry);
          restoredEntries += 1;
        } else if (meta.kind === 'photometa') {
          const photoMeta = {
            id: meta.id,
            date: meta.date,
            mime: meta.mime || 'image/jpeg',
            width: meta.width,
            height: meta.height,
            createdAt: meta.createdAt,
            removedAt: meta.removedAt ?? null
          };
          const result = await store.applyRestoredPhotoMeta(photoMeta);
          if (result && result.needsBlob) {
            pendingPhotoMetaById.set(photoMeta.id, photoMeta);
          } else {
            notePhotoRestored(photoMeta.id, photoMeta.removedAt);
          }
        } else if (meta.kind === 'photo') {
          const pendingMeta = pendingPhotoMetaById.get(meta.id) || null;
          pendingPhotoMetaById.delete(meta.id);
          const photoMeta = {
            id: meta.id,
            date: (pendingMeta && pendingMeta.date) || meta.date,
            mime: (pendingMeta && pendingMeta.mime) || meta.mime || 'image/jpeg',
            width: (pendingMeta && pendingMeta.width) ?? meta.width,
            height: (pendingMeta && pendingMeta.height) ?? meta.height,
            createdAt: (pendingMeta && pendingMeta.createdAt) || meta.createdAt,
            removedAt: mergeRemovedAtForPair(pendingMeta, meta)
          };
          await store.applyRestoredPhoto(photoMeta, binary);
          notePhotoRestored(photoMeta.id, photoMeta.removedAt);
        } else {
          failedCount += 1;
        }
      } catch {
        failedCount += 1;
      }
    }

    // 情報だけあって本体が無い写真も、戻せなかった分として知らせる。
    failedCount = Math.max(failedCount, pendingPhotoMetaById.size);
    const restoredPhotos = Array.from(restoredPhotoRemoved.values()).filter(removed => !removed).length;

    return {
      restoredEntries,
      restoredPhotos,
      failedCount,
      olderUsedCount,
      totalLatest: targets.length
    };
  }

  function getState() {
    return {
      enabled: Boolean(baseUrl),
      running: runningPromise !== null,
      stoppedUntilRestart,
      stopStatus,
      consecutiveFailures,
      hasSaveTimer: debounceTimer !== null || maxWaitTimer !== null,
      hasRetryTimer: retryTimer !== null
    };
  }

  function dispose() {
    disposed = true;
    clearSaveTimers();
    clearRetryTimer();
  }

  return {
    syncNow,
    notifySaved,
    flushOnLeave,
    onOnline,
    restoreAll,
    getState,
    dispose
  };
}
