import {
  DB_NAME,
  DB_VERSION,
  DEFAULT_SETTINGS,
  computeEntryRestorePlan,
  computePhotoMetaMerge,
  createSaveQueue,
  isRecordSameVersion,
  makeOutboxId
} from './core.js';

const STORES = ['entries', 'photos', 'versions', 'settings', 'outbox'];
let opening;
let persistRequested = false;

function ensureStoragePersistOnce() {
  if (persistRequested) return;
  persistRequested = true;
  try {
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      navigator.storage.persist().catch(() => {});
    }
  } catch {
    // 端末側で非対応でも保存は続ける。
  }
}

export function openDB() {
  if (!opening) {
    opening = new Promise((resolve, reject) => {
      let request;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (error) {
        opening = undefined;
        reject(error);
        return;
      }

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('entries')) {
          db.createObjectStore('entries', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('photos')) {
          const photosStore = db.createObjectStore('photos', { keyPath: 'id' });
          photosStore.createIndex('date', 'date', { unique: false });
        }
        if (!db.objectStoreNames.contains('versions')) {
          const versionsStore = db.createObjectStore('versions', { keyPath: 'id' });
          versionsStore.createIndex('date', 'date', { unique: false });
        }
        if (!db.objectStoreNames.contains('settings')) {
          db.createObjectStore('settings', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('outbox')) {
          db.createObjectStore('outbox', { keyPath: 'id' });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          opening = undefined;
        };
        resolve(db);
      };

      request.onerror = () => {
        opening = undefined;
        reject(request.error);
      };

      request.onblocked = () => {
        opening = undefined;
        reject(new Error('ほかに開いている画面を閉じてから、もう一度お試しください。'));
      };
    });
  }
  return opening;
}

async function runTransaction(storeNames, action, mode = 'readwrite') {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = value => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const finishReject = error => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    let tx;
    try {
      tx = db.transaction(storeNames, mode);
    } catch (error) {
      finishReject(error);
      return;
    }

    let resultValue;
    tx.oncomplete = () => finishResolve(resultValue);
    tx.onerror = () => finishReject(tx.error || new Error('保存できませんでした。'));
    tx.onabort = () => finishReject(tx.error || new Error('保存を中断しました。'));

    try {
      action(tx, value => {
        resultValue = value;
      });
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // 中断に失敗してもエラーとして返す。
      }
      finishReject(error);
    }
  });
}

const saveQueue = createSaveQueue(task => {
  ensureStoragePersistOnce();
  return task();
});

export async function loadAll() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const data = {};
    const tx = db.transaction(['entries', 'photos', 'settings'], 'readonly');

    for (const name of ['entries', 'photos', 'settings']) {
      const request = tx.objectStore(name).getAll();
      request.onsuccess = () => {
        data[name] = request.result || [];
      };
    }

    tx.oncomplete = () => {
      const prefs = (data.settings || []).find(item => item.id === 'preferences');
      resolve({
        entries: data.entries || [],
        photos: data.photos || [],
        settings: {
          ...DEFAULT_SETTINGS,
          ...(prefs && prefs.value ? prefs.value : {})
        }
      });
    };

    tx.onerror = () => reject(tx.error || new Error('日記を開けませんでした。'));
    tx.onabort = () => reject(tx.error || new Error('日記を開けませんでした。'));
  });
}

export function saveEntry(entry, versionSnapshot = null) {
  return saveQueue.enqueue(() =>
    runTransaction(['entries', 'versions', 'outbox'], tx => {
      tx.objectStore('entries').put(entry);
      if (versionSnapshot) {
        tx.objectStore('versions').put(versionSnapshot);
      }
      tx.objectStore('outbox').put({
        id: makeOutboxId('entry', entry.id),
        kind: 'entry',
        targetId: entry.id
      });
    })
  );
}

export function addPhoto(photo) {
  return saveQueue.enqueue(() =>
    runTransaction(['photos', 'outbox'], tx => {
      tx.objectStore('photos').put(photo);
      const outbox = tx.objectStore('outbox');
      outbox.put({
        id: makeOutboxId('photo', photo.id),
        kind: 'photo',
        targetId: photo.id
      });
      outbox.put({
        id: makeOutboxId('photometa', photo.id),
        kind: 'photometa',
        targetId: photo.id
      });
    })
  );
}

export function markPhotoRemoved(photoId, removedAt = new Date().toISOString()) {
  return saveQueue.enqueue(() =>
    runTransaction(['photos', 'outbox'], (tx, setResult) => {
      const store = tx.objectStore('photos');
      const request = store.get(photoId);
      request.onsuccess = () => {
        const current = request.result;
        if (!current) {
          setResult(null);
          return;
        }
        const updated = { ...current, removedAt };
        store.put(updated);
        tx.objectStore('outbox').put({
          id: makeOutboxId('photometa', photoId),
          kind: 'photometa',
          targetId: photoId
        });
        setResult(updated);
      };
    })
  );
}

export function saveSettings(value) {
  return saveQueue.enqueue(() =>
    runTransaction(['settings'], tx => {
      tx.objectStore('settings').put({ id: 'preferences', value });
    })
  );
}

export async function loadBackupSettings() {
  return runTransaction(['settings'], (tx, setResult) => {
    const request = tx.objectStore('settings').get('backup');
    request.onsuccess = () => {
      const record = request.result;
      setResult(record && record.value ? record.value : null);
    };
  }, 'readonly');
}

export async function getBackupKey() {
  const settings = await loadBackupSettings();
  return settings && typeof settings.key === 'string' && settings.key.length > 0
    ? settings.key
    : null;
}

export function saveBackupKeyIfEmpty(key, nowIso = new Date().toISOString()) {
  return saveQueue.enqueue(() =>
    runTransaction(['settings', 'entries', 'photos', 'outbox'], (tx, setResult) => {
      const settingsStore = tx.objectStore('settings');
      const outboxStore = tx.objectStore('outbox');
      const getReq = settingsStore.get('backup');

      getReq.onsuccess = () => {
        const existing = getReq.result;
        if (existing && existing.value && typeof existing.value.key === 'string' && existing.value.key.length > 0) {
          setResult({ saved: false });
          return;
        }

        settingsStore.put({
          id: 'backup',
          value: { key, createdAt: nowIso }
        });

        settingsStore.put({
          id: 'backup-status',
          value: { keyAddedAt: nowIso, lastSuccessAt: null }
        });

        const entriesReq = tx.objectStore('entries').getAll();
        entriesReq.onsuccess = () => {
          const entries = entriesReq.result || [];
          for (const entry of entries) {
            if (!entry || !entry.id) continue;
            outboxStore.put({
              id: makeOutboxId('entry', entry.id),
              kind: 'entry',
              targetId: entry.id
            });
          }
        };

        const photosReq = tx.objectStore('photos').getAll();
        photosReq.onsuccess = () => {
          const photos = photosReq.result || [];
          for (const photo of photos) {
            if (!photo || !photo.id) continue;
            outboxStore.put({
              id: makeOutboxId('photo', photo.id),
              kind: 'photo',
              targetId: photo.id
            });
            outboxStore.put({
              id: makeOutboxId('photometa', photo.id),
              kind: 'photometa',
              targetId: photo.id
            });
          }
        };

        setResult({ saved: true });
      };
    })
  );
}

export function listOutbox() {
  return runTransaction(['outbox'], (tx, setResult) => {
    const request = tx.objectStore('outbox').getAll();
    request.onsuccess = () => {
      setResult(request.result || []);
    };
  }, 'readonly');
}

export function getEntryForBackup(id) {
  return runTransaction(['entries'], (tx, setResult) => {
    const request = tx.objectStore('entries').get(id);
    request.onsuccess = () => {
      setResult(request.result || null);
    };
  }, 'readonly');
}

export function getPhotoForBackup(id) {
  return runTransaction(['photos'], (tx, setResult) => {
    const request = tx.objectStore('photos').get(id);
    request.onsuccess = () => {
      setResult(request.result || null);
    };
  }, 'readonly');
}

export function clearOutboxIfUnchanged(item, sentSnapshot) {
  const storeName = item && item.kind === 'entry' ? 'entries' : 'photos';
  return saveQueue.enqueue(() =>
    runTransaction([storeName, 'outbox'], (tx, setResult) => {
      const request = tx.objectStore(storeName).get(item.targetId);
      request.onsuccess = () => {
        const current = request.result || null;
        if (isRecordSameVersion(item.kind, current, sentSnapshot)) {
          tx.objectStore('outbox').delete(item.id);
          setResult(true);
        } else {
          setResult(false);
        }
      };
    })
  );
}

export function applyRestoredEntry(remoteEntry) {
  return saveQueue.enqueue(() =>
    runTransaction(['entries', 'versions'], (tx, setResult) => {
      const entriesStore = tx.objectStore('entries');
      const versionsStore = tx.objectStore('versions');
      const entryReq = entriesStore.get(remoteEntry.id);

      entryReq.onsuccess = () => {
        const localEntry = entryReq.result || null;
        const versionsReq = versionsStore.index('date').getAll(remoteEntry.id);
        versionsReq.onsuccess = () => {
          const existingVersions = versionsReq.result || [];
          const plan = computeEntryRestorePlan(localEntry, remoteEntry, existingVersions);
          if (plan.entryToPut) {
            entriesStore.put(plan.entryToPut);
          }
          if (plan.versionToPut) {
            versionsStore.put(plan.versionToPut);
          }
          setResult({
            applied: Boolean(plan.entryToPut || plan.versionToPut),
            winner: plan.winner
          });
        };
      };
    })
  );
}

export function applyRestoredPhotoMeta(remoteMeta) {
  return saveQueue.enqueue(() =>
    runTransaction(['photos'], (tx, setResult) => {
      const store = tx.objectStore('photos');
      const req = store.get(remoteMeta.id);
      req.onsuccess = () => {
        const localPhoto = req.result || null;
        if (!localPhoto) {
          setResult({ applied: false, needsBlob: true });
          return;
        }
        const merged = computePhotoMetaMerge(localPhoto, remoteMeta);
        if (merged.changed) {
          store.put(merged.photo);
          setResult({ applied: true, needsBlob: false });
        } else {
          setResult({ applied: false, needsBlob: false });
        }
      };
    })
  );
}

function toStoredPhotoBlob(binaryOrBlob, mime) {
  if (typeof Blob !== 'undefined' && binaryOrBlob instanceof Blob) {
    return binaryOrBlob;
  }
  if (typeof Blob !== 'undefined') {
    return new Blob([binaryOrBlob], { type: mime || 'image/jpeg' });
  }
  return binaryOrBlob;
}

export function applyRestoredPhoto(remoteMeta, binaryOrBlob) {
  return saveQueue.enqueue(() =>
    runTransaction(['photos'], (tx, setResult) => {
      const store = tx.objectStore('photos');
      const req = store.get(remoteMeta.id);
      req.onsuccess = () => {
        const localPhoto = req.result || null;
        if (localPhoto) {
          const merged = computePhotoMetaMerge(localPhoto, remoteMeta);
          if (merged.changed) {
            store.put(merged.photo);
            setResult({ applied: true, created: false });
          } else {
            setResult({ applied: false, created: false });
          }
          return;
        }

        const photo = {
          id: remoteMeta.id,
          date: remoteMeta.date,
          mime: remoteMeta.mime || 'image/jpeg',
          width: remoteMeta.width,
          height: remoteMeta.height,
          blob: toStoredPhotoBlob(binaryOrBlob, remoteMeta.mime),
          createdAt: remoteMeta.createdAt,
          removedAt: remoteMeta.removedAt ?? null
        };
        store.put(photo);
        setResult({ applied: true, created: true });
      };
    })
  );
}

export function loadBackupStatus() {
  return runTransaction(['settings'], (tx, setResult) => {
    const request = tx.objectStore('settings').get('backup-status');
    request.onsuccess = () => {
      const record = request.result;
      setResult(record && record.value ? record.value : null);
    };
  }, 'readonly');
}

export function saveBackupStatus(patch = {}) {
  return saveQueue.enqueue(() =>
    runTransaction(['settings'], (tx, setResult) => {
      const store = tx.objectStore('settings');
      const request = store.get('backup-status');
      request.onsuccess = () => {
        const record = request.result;
        const existing = record && record.value ? record.value : {};
        const nextValue = {
          keyAddedAt: existing.keyAddedAt ?? null,
          lastSuccessAt: existing.lastSuccessAt ?? null,
          ...patch
        };
        store.put({ id: 'backup-status', value: nextValue });
        setResult(nextValue);
      };
    })
  );
}

export function recordBackupSuccess(nowIso = new Date().toISOString()) {
  return saveBackupStatus({ lastSuccessAt: nowIso });
}

export function loadBackupSummary() {
  return runTransaction(['settings', 'outbox'], (tx, setResult) => {
    const settingsStore = tx.objectStore('settings');
    const outboxStore = tx.objectStore('outbox');
    let backupRecord = null;
    let statusRecord = null;
    let pendingCount = 0;

    const backupReq = settingsStore.get('backup');
    backupReq.onsuccess = () => {
      backupRecord = backupReq.result && backupReq.result.value ? backupReq.result.value : null;
    };

    const statusReq = settingsStore.get('backup-status');
    statusReq.onsuccess = () => {
      statusRecord = statusReq.result && statusReq.result.value ? statusReq.result.value : null;
    };

    const outboxReq = outboxStore.count();
    outboxReq.onsuccess = () => {
      pendingCount = Number(outboxReq.result) || 0;
    };

    const finishSummary = () => {
      const hasKey = Boolean(
        backupRecord && typeof backupRecord.key === 'string' && backupRecord.key.length > 0
      );
      const keyAddedAt = (statusRecord && statusRecord.keyAddedAt)
        || (backupRecord && backupRecord.createdAt)
        || null;
      const lastSuccessAt = (statusRecord && statusRecord.lastSuccessAt) || null;
      setResult({
        hasKey,
        keyAddedAt,
        lastSuccessAt,
        pendingCount
      });
    };

    outboxReq.addEventListener('success', finishSummary);
  }, 'readonly');
}

export function createBackupStore() {
  return {
    getBackupKey,
    saveBackupKeyIfEmpty,
    recordBackupSuccess,
    listOutbox,
    getEntry: getEntryForBackup,
    getPhoto: getPhotoForBackup,
    clearOutboxIfUnchanged,
    applyRestoredEntry,
    applyRestoredPhotoMeta,
    applyRestoredPhoto
  };
}

export function whenSavesIdle() {
  return saveQueue.whenIdle();
}

export function formatDbError(error) {
  const name = error && error.name ? String(error.name) : '';
  if (name === 'QuotaExceededError') {
    return '端末の空き容量が足りず、保存できませんでした。不要な写真やアプリを減らしてから、もう一度お試しください。';
  }
  if (name === 'SecurityError' || name === 'InvalidStateError') {
    return '保存する場所を開けませんでした。少し待ってから、もう一度お試しください。';
  }
  return '保存できませんでした。画面を閉じずに、少し待ってからもう一度お試しください。';
}

export const STORE_NAMES = Object.freeze([...STORES]);
