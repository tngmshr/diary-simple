import { isValidMasterKey } from './backup-crypto.js';

export const DB_NAME = 'mainichi-diary-simple';
export const DB_VERSION = 2;
export const MAX_PHOTOS_PER_DAY = 10;
export const LIST_PAGE_SIZE = 30;
export const AUTOSAVE_DELAY_MS = 500;
export const BACKUP_STALE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_SETTINGS = Object.freeze({ fontSize: 'normal' });
export const WEEKDAYS_JA = Object.freeze(['日', '月', '火', '水', '木', '金', '土']);
const IN_APP_BROWSER_MARKERS = Object.freeze(['Line/', '; wv)', 'FBAN', 'FBAV', 'Instagram']);

export function newId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const time = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 10);
  return `${time}-${rand}`;
}

export function formatDateKey(date = new Date()) {
  const target = date instanceof Date ? date : new Date(date);
  const year = target.getFullYear();
  const month = String(target.getMonth() + 1).padStart(2, '0');
  const day = String(target.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function parseDateKey(dateKey) {
  if (typeof dateKey !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(year, month - 1, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }
  return date;
}

export function getYearFromDateKey(dateKey) {
  const date = parseDateKey(dateKey);
  return date ? date.getFullYear() : null;
}

export function getWeekdayJa(dateKey) {
  const date = parseDateKey(dateKey);
  return date ? WEEKDAYS_JA[date.getDay()] : '';
}

export function formatDisplayDate(dateKey, { includeYear = false } = {}) {
  const date = parseDateKey(dateKey);
  if (!date) return '';
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const weekday = WEEKDAYS_JA[date.getDay()];
  return includeYear
    ? `${year}年${month}月${day}日（${weekday}）`
    : `${month}月${day}日（${weekday}）`;
}

export function isActivePhoto(photo) {
  return Boolean(photo && photo.removedAt == null);
}

export function hasEntryText(entry) {
  return Boolean(entry && typeof entry.text === 'string' && entry.text.trim().length > 0);
}

export function makePreview(text, maxLength = 60) {
  if (typeof text !== 'string') return '';
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength)}…`;
}

export function buildDiaryList(entries = [], photos = []) {
  const entryMap = new Map();
  const dateSet = new Set();

  for (const entry of entries) {
    if (!entry || !parseDateKey(entry.id)) continue;
    entryMap.set(entry.id, entry);
    dateSet.add(entry.id);
  }

  const photoCountMap = new Map();
  for (const photo of photos) {
    if (!isActivePhoto(photo) || !parseDateKey(photo.date)) continue;
    dateSet.add(photo.date);
    photoCountMap.set(photo.date, (photoCountMap.get(photo.date) || 0) + 1);
  }

  const items = [];
  for (const date of dateSet) {
    const entry = entryMap.get(date) || null;
    const text = entry && typeof entry.text === 'string' ? entry.text : '';
    const photoCount = photoCountMap.get(date) || 0;
    const hasText = text.trim().length > 0;
    if (!hasText && photoCount === 0) continue;
    items.push({
      date,
      year: getYearFromDateKey(date),
      text,
      preview: makePreview(text),
      photoCount,
      hasPhotos: photoCount > 0,
      entry
    });
  }

  items.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return items;
}

export function groupDiaryListByYear(items = []) {
  const groups = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (!last || last.year !== item.year) {
      groups.push({ year: item.year, items: [item] });
    } else {
      last.items.push(item);
    }
  }
  return groups;
}

export function paginateItems(items = [], visibleCount = LIST_PAGE_SIZE) {
  const limit = Math.max(0, visibleCount);
  const visible = items.slice(0, limit);
  const remaining = Math.max(0, items.length - visible.length);
  return {
    visible,
    hasMore: remaining > 0,
    remaining
  };
}

export function getAdjacentDates(sortedDatesDesc = [], currentDate) {
  let prevDate = null;
  let nextDate = null;

  const index = sortedDatesDesc.indexOf(currentDate);
  if (index !== -1) {
    nextDate = index > 0 ? sortedDatesDesc[index - 1] : null;
    prevDate = index < sortedDatesDesc.length - 1 ? sortedDatesDesc[index + 1] : null;
    return { prevDate, nextDate };
  }

  for (const date of sortedDatesDesc) {
    if (date > currentDate) {
      nextDate = date;
    } else if (date < currentDate) {
      prevDate = date;
      break;
    }
  }

  return { prevDate, nextDate };
}

export function createSpeechResultProcessor() {
  const processedIndices = new Set();
  let lastFinalTranscript = '';

  return {
    process(event) {
      const results = event && event.results ? event.results : [];
      const startIndex = Math.max(0, Number(event && event.resultIndex) || 0);
      const finalParts = [];
      const interimParts = [];

      for (let i = startIndex; i < results.length; i += 1) {
        const result = results[i];
        if (!result || !result[0]) continue;
        const transcript = String(result[0].transcript || '').trim();
        if (!transcript) continue;

        if (result.isFinal) {
          if (processedIndices.has(i)) continue;
          processedIndices.add(i);
          if (transcript === lastFinalTranscript) continue;
          lastFinalTranscript = transcript;
          finalParts.push(transcript);
        } else {
          interimParts.push(transcript);
        }
      }

      return {
        finalText: finalParts.join(''),
        interimText: interimParts.join('')
      };
    }
  };
}

export function appendSpokenText(currentText, spokenText) {
  const base = typeof currentText === 'string' ? currentText : '';
  const addition = typeof spokenText === 'string' ? spokenText.trim() : '';
  if (!addition) return base;
  if (!base) return addition;
  if (/[\n\r\s]$/.test(base)) return `${base}${addition}`;
  return `${base}\n${addition}`;
}

export function createSaveQueue(saveFn) {
  let tail = Promise.resolve();
  let pendingCount = 0;

  return {
    enqueue(payload) {
      pendingCount += 1;
      const run = () => Promise.resolve().then(() => saveFn(payload));
      const next = tail.then(run, run);
      tail = next.then(
        () => {
          pendingCount -= 1;
        },
        () => {
          pendingCount -= 1;
        }
      );
      return next;
    },
    whenIdle() {
      return tail;
    },
    getPendingCount() {
      return pendingCount;
    }
  };
}

export function mergeReloadedEntries(currentEntries = [], reloadedEntries = [], protectedDates = new Set()) {
  const byId = new Map();
  for (const entry of reloadedEntries) {
    if (!entry || !entry.id) continue;
    byId.set(entry.id, entry);
  }
  const protectedSet = protectedDates instanceof Set ? protectedDates : new Set(protectedDates);
  for (const entry of currentEntries) {
    if (!entry || !entry.id) continue;
    const reloaded = byId.get(entry.id);
    // 読み込み中に保存が終わった日は、読み込んだ内容の方が古いことがある。新しい方を残す。
    const isNewer = !reloaded || String(entry.updatedAt || '') > String(reloaded.updatedAt || '');
    if (protectedSet.has(entry.id) || isNewer) {
      byId.set(entry.id, entry);
    }
  }
  return Array.from(byId.values());
}

export function createEntrySaveCoordinator({
  getEntry,
  upsertEntry,
  saveEntry,
  formatError = err => (err && err.message ? String(err.message) : '保存できませんでした。'),
  now = () => new Date().toISOString(),
  makeId = newId,
  onFailedChange = () => {}
} = {}) {
  let seqCounter = 0;
  const latestSeqByDate = new Map();
  const lastSavedSeqByDate = new Map();
  const inFlightByDate = new Map();
  const failedByDate = new Map();

  function decrementInFlight(date) {
    const next = Math.max(0, (inFlightByDate.get(date) || 0) - 1);
    if (next === 0) {
      inFlightByDate.delete(date);
    } else {
      inFlightByDate.set(date, next);
    }
  }

  function getFailedSaves() {
    return Array.from(failedByDate.values()).map(({ date, entry, errorMessage }) => ({
      date,
      entry,
      errorMessage
    }));
  }

  function getProtectedDates() {
    const dates = new Set();
    for (const [date, count] of inFlightByDate.entries()) {
      if (count > 0) dates.add(date);
    }
    for (const date of failedByDate.keys()) {
      dates.add(date);
    }
    return dates;
  }

  function createSession({ date, initialText = '', onStatusChange = () => {} }) {
    const existingFailed = failedByDate.get(date) || null;
    const state = {
      date,
      initialText,
      currentText: initialText,
      lastSavedText: initialText,
      lastRequestedText: initialText,
      inFlightCount: 0,
      latestRequestSeq: 0,
      lastSavedSeq: 0,
      lastInFlightPromise: null,
      versionSaved: false,
      versionPending: false,
      carryoverVersionSnapshot: existingFailed ? existingFailed.versionSnapshot : null,
      saveFailed: Boolean(existingFailed),
      statusDirty: false,
      active: true
    };

    function buildVersionSnapshot(currentText, nowIso) {
      if (state.versionSaved || state.versionPending) return null;
      if (state.carryoverVersionSnapshot) return state.carryoverVersionSnapshot;
      if (!state.initialText || state.initialText.trim().length === 0) return null;
      if (currentText === state.initialText) return null;
      return {
        id: makeId(),
        date,
        text: state.initialText,
        savedAt: nowIso
      };
    }

    function needsSave() {
      if (state.saveFailed) return true;
      if (state.currentText !== state.lastRequestedText) return true;
      if (state.currentText !== state.lastSavedText && state.inFlightCount === 0) return true;
      return false;
    }

    function setText(text, { markSaving = true } = {}) {
      state.currentText = text;
      if (markSaving && state.active) {
        state.statusDirty = true;
        onStatusChange({ status: 'saving', message: '保存しています…', error: '' });
      }
    }

    function shouldFlushOnLifecycle() {
      return needsSave() || state.statusDirty;
    }

    function flush({ updateUi = true } = {}) {
      if (!needsSave()) {
        if (state.inFlightCount > 0) {
          return state.lastInFlightPromise || Promise.resolve(true);
        }
        state.statusDirty = false;
        if (updateUi && state.active) {
          onStatusChange({ status: 'ok', message: '保存しました', error: '' });
        }
        return Promise.resolve(true);
      }

      const currentText = state.currentText;
      const nowIso = now();
      const existing = typeof getEntry === 'function' ? getEntry(date) : null;
      const entry = {
        id: date,
        text: currentText,
        createdAt: existing && existing.createdAt ? existing.createdAt : nowIso,
        updatedAt: nowIso
      };

      const versionSnapshot = buildVersionSnapshot(currentText, nowIso);
      if (versionSnapshot) {
        state.versionPending = true;
      }

      const seq = ++seqCounter;
      latestSeqByDate.set(date, seq);
      state.latestRequestSeq = seq;
      state.lastRequestedText = currentText;
      state.inFlightCount += 1;
      inFlightByDate.set(date, (inFlightByDate.get(date) || 0) + 1);

      if (typeof upsertEntry === 'function') {
        upsertEntry(entry);
      }

      if (updateUi && state.active) {
        state.statusDirty = true;
        onStatusChange({ status: 'saving', message: '保存しています…', error: '' });
      }

      const promise = Promise.resolve()
        .then(() => saveEntry(entry, versionSnapshot))
        .then(() => {
          state.inFlightCount = Math.max(0, state.inFlightCount - 1);
          decrementInFlight(date);

          if (versionSnapshot) {
            state.versionSaved = true;
            state.versionPending = false;
            state.carryoverVersionSnapshot = null;
          }

          if (seq >= (lastSavedSeqByDate.get(date) || 0)) {
            lastSavedSeqByDate.set(date, seq);
          }

          if (seq >= (latestSeqByDate.get(date) || 0)) {
            if (typeof upsertEntry === 'function') {
              upsertEntry(entry);
            }
            if (failedByDate.delete(date)) {
              onFailedChange(getFailedSaves());
            }
          }

          if (seq >= state.lastSavedSeq) {
            state.lastSavedSeq = seq;
            state.lastSavedText = currentText;
          }

          if (seq >= state.latestRequestSeq) {
            state.saveFailed = false;
          }

          if (
            state.active &&
            !state.saveFailed &&
            state.currentText === state.lastSavedText &&
            state.currentText === state.lastRequestedText &&
            (state.inFlightCount === 0 || seq >= state.latestRequestSeq)
          ) {
            state.statusDirty = false;
            onStatusChange({ status: 'ok', message: '保存しました', error: '' });
          }

          return true;
        })
        .catch(error => {
          state.inFlightCount = Math.max(0, state.inFlightCount - 1);
          decrementInFlight(date);

          if (versionSnapshot) {
            state.versionPending = false;
          }

          const isLatestForDate = seq >= (latestSeqByDate.get(date) || 0);
          if (isLatestForDate) {
            const errorMessage = formatError(error);
            failedByDate.set(date, {
              date,
              entry,
              versionSnapshot,
              errorMessage,
              seq
            });
            onFailedChange(getFailedSaves());

            if (seq >= state.latestRequestSeq) {
              state.saveFailed = true;
            }
            if (state.active && seq >= state.latestRequestSeq) {
              state.statusDirty = false;
              onStatusChange({ status: 'error', message: '保存できませんでした', error: errorMessage });
            }
          }

          return false;
        });

      state.lastInFlightPromise = promise;
      return promise;
    }

    function leave() {
      state.active = false;
      if (needsSave()) {
        return flush({ updateUi: false });
      }
      return state.lastInFlightPromise || Promise.resolve(true);
    }

    return {
      get date() {
        return state.date;
      },
      get currentText() {
        return state.currentText;
      },
      get lastSavedText() {
        return state.lastSavedText;
      },
      get lastRequestedText() {
        return state.lastRequestedText;
      },
      get active() {
        return state.active;
      },
      get saveFailed() {
        return state.saveFailed;
      },
      setText,
      shouldFlushOnLifecycle,
      flush,
      leave
    };
  }

  async function retryFailedSaves({ activeSession = null } = {}) {
    const items = Array.from(failedByDate.values());
    for (const item of items) {
      if (activeSession && activeSession.active && activeSession.date === item.date) {
        await activeSession.flush({ updateUi: true });
        continue;
      }

      const latestSeq = latestSeqByDate.get(item.date) || 0;
      if (item.seq < latestSeq) {
        const lastSavedSeq = lastSavedSeqByDate.get(item.date) || 0;
        if (lastSavedSeq >= latestSeq && failedByDate.delete(item.date)) {
          onFailedChange(getFailedSaves());
        }
        continue;
      }

      const retrySeq = ++seqCounter;
      latestSeqByDate.set(item.date, retrySeq);
      inFlightByDate.set(item.date, (inFlightByDate.get(item.date) || 0) + 1);

      const nowIso = now();
      const existing = typeof getEntry === 'function' ? getEntry(item.date) : null;
      const baseEntry = existing || item.entry;
      const retryEntry = {
        ...baseEntry,
        id: item.date,
        createdAt:
          existing && existing.createdAt
            ? existing.createdAt
            : item.entry && item.entry.createdAt
              ? item.entry.createdAt
              : nowIso,
        updatedAt: nowIso
      };

      try {
        await saveEntry(retryEntry, item.versionSnapshot);
        decrementInFlight(item.date);
        if (retrySeq >= (lastSavedSeqByDate.get(item.date) || 0)) {
          lastSavedSeqByDate.set(item.date, retrySeq);
        }
        if (retrySeq >= (latestSeqByDate.get(item.date) || 0)) {
          if (typeof upsertEntry === 'function') {
            upsertEntry(retryEntry);
          }
          if (failedByDate.delete(item.date)) {
            onFailedChange(getFailedSaves());
          }
        }
      } catch (error) {
        decrementInFlight(item.date);
        if (retrySeq >= (latestSeqByDate.get(item.date) || 0)) {
          const errorMessage = formatError(error);
          failedByDate.set(item.date, {
            date: item.date,
            entry: retryEntry,
            versionSnapshot: item.versionSnapshot,
            errorMessage,
            seq: retrySeq
          });
          onFailedChange(getFailedSaves());
        }
      }
    }
    return failedByDate.size === 0;
  }

  return {
    createSession,
    getFailedSaves,
    getProtectedDates,
    retryFailedSaves
  };
}

export function parseHash(hash = '') {
  const raw = typeof hash === 'string' ? hash.replace(/^#/, '') : '';
  const cleaned = raw.replace(/^\/+/, '');
  if (!cleaned) return { name: 'home' };

  const parts = cleaned.split('/');
  if (parts[0] === 'list' && parts.length === 1) {
    return { name: 'list' };
  }
  if (parts[0] === 'write' && parts.length === 2 && parseDateKey(parts[1])) {
    return { name: 'write', date: parts[1] };
  }
  if (parts[0] === 'done' && parts.length === 2 && parseDateKey(parts[1])) {
    return { name: 'done', date: parts[1] };
  }
  if (parts[0] === 'read' && parts.length === 2 && parseDateKey(parts[1])) {
    return { name: 'read', date: parts[1] };
  }
  if (parts[0] === 'k') {
    const candidate = parts.length === 2 ? parts[1] : '';
    if (isValidMasterKey(candidate)) {
      return { name: 'backup-key', key: candidate, valid: true };
    }
    return { name: 'backup-key', key: '', valid: false };
  }
  return { name: 'home' };
}

export function buildHash(route) {
  if (!route || route.name === 'home') return '#/';
  if (route.name === 'list') return '#/list';
  if (route.name === 'write' && parseDateKey(route.date)) return `#/write/${route.date}`;
  if (route.name === 'done' && parseDateKey(route.date)) return `#/done/${route.date}`;
  if (route.name === 'read' && parseDateKey(route.date)) return `#/read/${route.date}`;
  return '#/';
}

export function makeOutboxId(kind, targetId) {
  return `${kind}:${targetId}`;
}

export function isRecordSameVersion(kind, current, snapshot) {
  if (!current || !snapshot) return false;
  if (kind === 'entry') {
    return (
      current.updatedAt === snapshot.updatedAt &&
      current.text === snapshot.text &&
      current.createdAt === snapshot.createdAt
    );
  }
  if (kind === 'photo') {
    return current.id === snapshot.id;
  }
  if (kind === 'photometa') {
    return (
      (current.removedAt ?? null) === (snapshot.removedAt ?? null) &&
      current.date === snapshot.date &&
      current.createdAt === snapshot.createdAt &&
      current.mime === snapshot.mime &&
      current.width === snapshot.width &&
      current.height === snapshot.height
    );
  }
  return false;
}

export function computeEntryRestorePlan(
  localEntry,
  remoteEntry,
  existingVersions = [],
  { makeId = newId, now = () => new Date().toISOString() } = {}
) {
  if (!localEntry) {
    return { entryToPut: remoteEntry, versionToPut: null, winner: 'remote' };
  }

  const localText = typeof localEntry.text === 'string' ? localEntry.text : '';
  const remoteText = typeof remoteEntry.text === 'string' ? remoteEntry.text : '';
  const localTime = Date.parse(localEntry.updatedAt || '') || 0;
  const remoteTime = Date.parse(remoteEntry.updatedAt || '') || 0;

  function maybeVersion(loserEntry, winnerText) {
    if (!hasEntryText(loserEntry)) return null;
    if (loserEntry.text === winnerText) return null;
    if (existingVersions.some(item => item && item.text === loserEntry.text)) return null;
    return {
      id: makeId(),
      date: loserEntry.id,
      text: loserEntry.text,
      savedAt: now()
    };
  }

  if (remoteTime > localTime) {
    return {
      entryToPut: remoteEntry,
      versionToPut: maybeVersion(localEntry, remoteText),
      winner: 'remote'
    };
  }

  if (localTime > remoteTime) {
    return {
      entryToPut: null,
      versionToPut: maybeVersion(remoteEntry, localText),
      winner: 'local'
    };
  }

  if (localText === remoteText) {
    return { entryToPut: null, versionToPut: null, winner: 'same' };
  }

  return {
    entryToPut: null,
    versionToPut: maybeVersion(remoteEntry, localText),
    winner: 'local'
  };
}

export function computePhotoMetaMerge(localPhoto, remoteMeta) {
  const localRemoved = localPhoto && localPhoto.removedAt != null ? localPhoto.removedAt : null;
  const remoteRemoved = remoteMeta && remoteMeta.removedAt != null ? remoteMeta.removedAt : null;

  let mergedRemoved = localRemoved;
  if (localRemoved !== null && remoteRemoved !== null) {
    const localTime = Date.parse(localRemoved) || 0;
    const remoteTime = Date.parse(remoteRemoved) || 0;
    if (remoteTime < localTime || (remoteTime === localTime && String(remoteRemoved) < String(localRemoved))) {
      mergedRemoved = remoteRemoved;
    }
  } else if (localRemoved === null && remoteRemoved !== null) {
    mergedRemoved = remoteRemoved;
  }

  if (mergedRemoved === localRemoved) {
    return { changed: false, photo: localPhoto };
  }
  return {
    changed: true,
    photo: { ...localPhoto, removedAt: mergedRemoved }
  };
}

export function hasLocalDiaryData(entries = [], photos = []) {
  return buildDiaryList(entries, photos).length > 0;
}

export function isInAppBrowser(userAgent = '', { isStandalone = false } = {}) {
  if (isStandalone) return false;
  if (typeof userAgent !== 'string' || userAgent.length === 0) return false;
  return IN_APP_BROWSER_MARKERS.some(marker => userAgent.includes(marker));
}

export function shouldShowInAppBrowserPrompt({
  userAgent = '',
  isStandalone = false,
  entries = [],
  photos = []
} = {}) {
  return isInAppBrowser(userAgent, { isStandalone }) && !hasLocalDiaryData(entries, photos);
}

export function buildChromeIntentUrl(currentUrl, key = undefined) {
  let url;
  try {
    url = new URL(currentUrl);
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return '';
  }
  const scheme = url.protocol === 'http:' ? 'http' : 'https';
  let resolvedKey = '';
  if (key !== undefined) {
    resolvedKey = isValidMasterKey(key) ? key : '';
  } else {
    const parsed = parseHash(url.hash);
    if (parsed.name === 'backup-key' && parsed.valid) {
      resolvedKey = parsed.key;
    }
  }
  const hashPart = resolvedKey ? `#/k/${resolvedKey}` : '';
  return `intent://${url.host}${url.pathname}${url.search}${hashPart}#Intent;scheme=${scheme};package=com.android.chrome;end`;
}

export function formatBackupTimestamp(value) {
  if (value == null || value === '') return '';
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${month}月${day}日 ${hours}時${minutes}分`;
}

export function getBackupStatusDisplay({
  hasKey = false,
  lastSuccessAt = null,
  keyAddedAt = null,
  hasPendingOutbox = false,
  stopStatus = null,
  now = Date.now()
} = {}) {
  if (!hasKey) return null;

  const isHardStopped = stopStatus === 401 || stopStatus === 507;
  const baselineRaw = lastSuccessAt || keyAddedAt;
  const baselineMs = baselineRaw != null
    ? (typeof baselineRaw === 'number' ? baselineRaw : Date.parse(baselineRaw))
    : NaN;
  const nowMs = typeof now === 'number' ? now : Date.parse(now);
  const isOverdue = Boolean(hasPendingOutbox)
    && Number.isFinite(baselineMs)
    && Number.isFinite(nowMs)
    && (nowMs - baselineMs) > BACKUP_STALE_MS;

  if (isHardStopped || isOverdue) {
    return {
      level: 'warning',
      text: '控えを預けられていません。日記はこのスマホに残っています。家族に知らせてください。'
    };
  }

  const formatted = lastSuccessAt ? formatBackupTimestamp(lastSuccessAt) : '';
  if (formatted) {
    return {
      level: 'normal',
      text: `控え: ${formatted}に預けました`
    };
  }
  return {
    level: 'normal',
    text: '控え: これから預けます'
  };
}

export function formatRestoreResult(result = {}) {
  const restoredEntries = Number(result.restoredEntries) || 0;
  const restoredPhotos = Number(result.restoredPhotos) || 0;
  const failedCount = Number(result.failedCount) || 0;
  const olderUsedCount = Number(result.olderUsedCount) || 0;
  const totalLatest = Number(result.totalLatest) || 0;

  if (totalLatest === 0 && failedCount === 0) {
    return {
      headline: '控えはまだありませんでした。',
      notes: [],
      hasFailures: false
    };
  }

  const notes = [];
  if (olderUsedCount > 0) {
    notes.push(`最新の控えが壊れていたため、1つ前の版で戻した分が${olderUsedCount}件あります。`);
  }
  if (failedCount > 0) {
    notes.push(`戻せなかった分が${failedCount}件あります。今ある日記は消えていません。`);
  }

  return {
    headline: `日記を${restoredEntries}日分、写真を${restoredPhotos}枚戻しました。`,
    notes,
    hasFailures: failedCount > 0
  };
}
