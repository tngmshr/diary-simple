import { DB_NAME, DB_VERSION, DEFAULT_SETTINGS, createSaveQueue } from './core.js';

const STORES = ['entries', 'photos', 'versions', 'settings'];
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
    runTransaction(['entries', 'versions'], tx => {
      tx.objectStore('entries').put(entry);
      if (versionSnapshot) {
        tx.objectStore('versions').put(versionSnapshot);
      }
    })
  );
}

export function addPhoto(photo) {
  return saveQueue.enqueue(() =>
    runTransaction(['photos'], tx => {
      tx.objectStore('photos').put(photo);
    })
  );
}

export function markPhotoRemoved(photoId, removedAt = new Date().toISOString()) {
  return saveQueue.enqueue(() =>
    runTransaction(['photos'], (tx, setResult) => {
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
