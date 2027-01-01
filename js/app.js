import {
  AUTOSAVE_DELAY_MS,
  DEFAULT_SETTINGS,
  LIST_PAGE_SIZE,
  MAX_PHOTOS_PER_DAY,
  appendSpokenText,
  buildDiaryList,
  buildHash,
  createEntrySaveCoordinator,
  formatDateKey,
  getAdjacentDates,
  getYearFromDateKey,
  groupDiaryListByYear,
  isActivePhoto,
  mergeReloadedEntries,
  paginateItems,
  parseHash
} from './core.js';
import {
  addPhoto,
  createBackupStore,
  formatDbError,
  loadAll,
  markPhotoRemoved,
  saveEntry,
  saveSettings,
  whenSavesIdle
} from './db.js';
import { BACKUP_ENDPOINT } from './config.js';
import { createBackupSync } from './backup-sync.js';
import { createPhotoUrlPool, processPhotoFiles } from './photos.js';
import { createSpeechController } from './speech.js';
import {
  renderDoneView,
  renderFatalErrorView,
  renderHomeView,
  renderListView,
  renderReadView,
  renderUnsavedBanner,
  renderWriteView
} from './views.js';

const appRoot = document.getElementById('app');
const photoUrls = createPhotoUrlPool();

const state = {
  entries: [],
  photos: [],
  settings: { ...DEFAULT_SETTINGS },
  currentRoute: { name: 'home' },
  listVisibleCount: LIST_PAGE_SIZE
};

let writeSession = null;
let listScrollY = 0;
let appInitialized = false;
let refreshSeq = 0;
let retryingFailedSaves = false;

const backupSync = BACKUP_ENDPOINT
  ? createBackupSync({ endpoint: BACKUP_ENDPOINT, store: createBackupStore() })
  : null;

async function saveEntryAndNotifyBackup(entry, versionSnapshot) {
  const result = await saveEntry(entry, versionSnapshot);
  if (backupSync) {
    backupSync.notifySaved();
  }
  return result;
}

const saveCoordinator = createEntrySaveCoordinator({
  getEntry: getEntryByDate,
  upsertEntry: upsertEntryInMemory,
  saveEntry: saveEntryAndNotifyBackup,
  formatError: formatDbError,
  onFailedChange: () => syncUnsavedBanner()
});

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

function applyFontSize(fontSize) {
  document.documentElement.dataset.fontSize = fontSize === 'large' ? 'large' : 'normal';
}

function getEntryByDate(date) {
  return state.entries.find(item => item.id === date) || null;
}

function upsertEntryInMemory(entry) {
  const index = state.entries.findIndex(item => item.id === entry.id);
  if (index === -1) {
    state.entries.push(entry);
  } else {
    state.entries[index] = entry;
  }
}

function getActivePhotosByDate(date) {
  return state.photos
    .filter(photo => photo.date === date && isActivePhoto(photo))
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
}

function upsertPhotoInMemory(photo) {
  const index = state.photos.findIndex(item => item.id === photo.id);
  if (index === -1) {
    state.photos.push(photo);
  } else {
    state.photos[index] = photo;
  }
}

function clearAppRoot() {
  while (appRoot.firstChild) {
    appRoot.removeChild(appRoot.firstChild);
  }
}

function syncUnsavedBanner() {
  const root = appRoot.firstElementChild;
  if (!root) return;
  const existing = root.querySelector('[data-unsaved-banner="true"]');
  if (existing) {
    existing.remove();
  }
  const failedSaves = saveCoordinator.getFailedSaves();
  if (failedSaves.length === 0) return;

  const banner = renderUnsavedBanner({
    failedSaves,
    retrying: retryingFailedSaves,
    onRetry: () => {
      void handleRetryFailedSaves();
    }
  });

  const topBar = root.querySelector('.top-bar');
  if (topBar && topBar.parentNode === root) {
    root.insertBefore(banner, topBar.nextSibling);
  } else {
    root.insertBefore(banner, root.firstChild);
  }
}

async function handleRetryFailedSaves() {
  if (retryingFailedSaves) return;
  retryingFailedSaves = true;
  syncUnsavedBanner();
  try {
    await saveCoordinator.retryFailedSaves({
      activeSession: writeSession ? writeSession.saveSession : null
    });
  } finally {
    retryingFailedSaves = false;
    syncUnsavedBanner();
  }
}

function renderNode(node) {
  clearAppRoot();
  appRoot.appendChild(node);
  syncUnsavedBanner();
}

function shouldIncludeYear(date) {
  const currentYear = new Date().getFullYear();
  const targetYear = getYearFromDateKey(date);
  return targetYear !== null && targetYear !== currentYear;
}

function clearWriteTimer(session) {
  if (session && session.timerId !== null) {
    window.clearTimeout(session.timerId);
    session.timerId = null;
  }
}

function scheduleAutosave(session) {
  clearWriteTimer(session);
  session.timerId = window.setTimeout(() => {
    session.timerId = null;
    if (!session.isComposing) {
      void session.saveSession.flush();
    }
  }, AUTOSAVE_DELAY_MS);
}

function leaveWriteSession() {
  if (!writeSession) return;
  const session = writeSession;
  session.speech.stop({ immediate: true });
  clearWriteTimer(session);
  if (session.isComposing) {
    session.isComposing = false;
    session.saveSession.setText(session.view.textarea.value, { markSaving: false });
  }
  writeSession = null;
  void session.saveSession.leave();
}

function goBackFallback() {
  if (state.currentRoute.name === 'read') {
    navigateWithState({ name: 'list' });
  } else if (state.currentRoute.name === 'write') {
    navigateWithState({ name: 'home' });
  } else if (state.currentRoute.name === 'done') {
    navigateWithState({ name: 'home' });
  } else if (state.currentRoute.name === 'list') {
    navigateWithState({ name: 'home' });
  }
}

function handleBackButton() {
  if (window.history.state && window.history.state.fromApp && window.history.length > 1) {
    window.history.back();
  } else {
    goBackFallback();
  }
}

function renderHome() {
  const todayKey = formatDateKey(new Date());
  const todayEntry = getEntryByDate(todayKey);
  const hasTodayText = Boolean(todayEntry && todayEntry.text && todayEntry.text.trim().length > 0);
  const hasTodayPhotos = getActivePhotosByDate(todayKey).length > 0;

  const view = renderHomeView({
    todayKey,
    hasTodayEntry: hasTodayText || hasTodayPhotos,
    fontSize: state.settings.fontSize,
    onWriteToday: () => {
      const writeDate = formatDateKey(new Date());
      navigateWithState({ name: 'write', date: writeDate });
    },
    onReadList: () => {
      state.listVisibleCount = LIST_PAGE_SIZE;
      listScrollY = 0;
      navigateWithState({ name: 'list' });
    },
    onToggleFontSize: () => {
      const nextFontSize = state.settings.fontSize === 'large' ? 'normal' : 'large';
      state.settings = { ...state.settings, fontSize: nextFontSize };
      applyFontSize(nextFontSize);
      renderHome();
      void saveSettings(state.settings).catch(() => {});
    }
  });
  renderNode(view);
}

function navigateWithState(route, { replace = false } = {}) {
  const hash = buildHash(route);
  const historyState = { fromApp: true, route };
  if (replace) {
    window.history.replaceState(historyState, '', hash);
  } else {
    window.history.pushState(historyState, '', hash);
  }
  renderRoute(route);
}

function renderWrite(date) {
  const existing = getEntryByDate(date);
  const initialText = existing && typeof existing.text === 'string' ? existing.text : '';
  const activePhotos = getActivePhotosByDate(date);

  const session = {
    date,
    timerId: null,
    isComposing: false,
    view: null,
    speech: null,
    saveSession: null
  };

  session.saveSession = saveCoordinator.createSession({
    date,
    initialText,
    onStatusChange: ({ status, message }) => {
      if (writeSession !== session || !session.view) return;
      if (status === 'saving') {
        session.view.setSaveStatus(message || '保存しています…', 'saving');
      } else if (status === 'ok') {
        session.view.setSaveError('');
        session.view.setSaveStatus(message || '保存しました', 'ok');
      } else if (status === 'error') {
        session.view.setSaveStatus(message || '保存できませんでした', 'error');
      }
    }
  });

  session.speech = createSpeechController({
    onStart: () => {
      if (writeSession !== session) return;
      session.view.setSpeechState({ listening: true, interimText: '', fallbackMessage: '' });
    },
    onInterim: interimText => {
      if (writeSession !== session) return;
      session.view.setSpeechState({ listening: true, interimText });
    },
    onFinal: finalText => {
      if (writeSession !== session) return;
      const nextText = appendSpokenText(session.view.textarea.value, finalText);
      session.view.textarea.value = nextText;
      session.saveSession.setText(nextText, { markSaving: true });
      scheduleAutosave(session);
    },
    onEnd: () => {
      if (writeSession !== session) return;
      session.view.setSpeechState({ listening: false, interimText: '' });
    },
    onFallback: message => {
      if (writeSession !== session) return;
      session.view.setSpeechState({
        listening: false,
        interimText: '',
        fallbackMessage: message
      });
    }
  });

  const view = renderWriteView({
    date,
    includeYear: shouldIncludeYear(date),
    initialText,
    photos: activePhotos,
    getPhotoUrl: photo => photoUrls.getUrl(photo),
    maxPhotos: MAX_PHOTOS_PER_DAY,
    onBack: handleBackButton,
    onInput: event => {
      session.saveSession.setText(event.target.value, { markSaving: !session.isComposing });
      if (session.isComposing) return;
      scheduleAutosave(session);
    },
    onCompositionStart: () => {
      session.isComposing = true;
      clearWriteTimer(session);
    },
    onCompositionEnd: event => {
      session.isComposing = false;
      session.saveSession.setText(event.target.value, { markSaving: true });
      scheduleAutosave(session);
    },
    onStartSpeech: () => {
      session.speech.start();
    },
    onStopSpeech: () => {
      void session.speech.stop();
    },
    onSelectPhotos: async files => {
      const targetDate = session.date;
      const currentCount = getActivePhotosByDate(targetDate).length;
      const remainingSlots = Math.max(0, MAX_PHOTOS_PER_DAY - currentCount);

      if (remainingSlots <= 0) {
        if (writeSession === session) {
          session.view.setPhotoMessage(
            `写真は1日${MAX_PHOTOS_PER_DAY}枚までです。新しく付けるときは、どれか1枚を外してからお試しください。`,
            { isError: true }
          );
        }
        return;
      }

      if (writeSession === session) {
        session.view.setPhotoBusy(true);
        session.view.setPhotoMessage('写真を入れています…');
      }

      const result = await processPhotoFiles(files, targetDate, remainingSlots, async photo => {
        await addPhoto(photo);
        if (backupSync) {
          backupSync.notifySaved();
        }
        upsertPhotoInMemory(photo);
        if (writeSession === session) {
          session.view.updatePhotos(getActivePhotosByDate(targetDate));
        }
      });

      if (writeSession !== session) return;

      session.view.setPhotoBusy(false);
      const messages = [];
      let isError = false;

      if (result.addedCount > 0) {
        messages.push(`写真を${result.addedCount}枚付けました。`);
      }
      if (result.failedCount > 0) {
        isError = true;
        messages.push(`${result.failedCount}枚の写真は入れられませんでした。別の写真でもう一度お試しください。`);
      }
      if (result.skippedOverLimit > 0) {
        isError = true;
        messages.push(`写真は1日${MAX_PHOTOS_PER_DAY}枚までのため、${result.skippedOverLimit}枚は入りませんでした。`);
      }

      session.view.setPhotoMessage(messages.join(' '), { isError });
    },
    onRemovePhoto: async photoId => {
      try {
        const updated = await markPhotoRemoved(photoId, new Date().toISOString());
        if (updated) {
          if (backupSync) {
            backupSync.notifySaved();
          }
          upsertPhotoInMemory(updated);
        }
        if (writeSession === session) {
          session.view.updatePhotos(getActivePhotosByDate(session.date));
          session.view.setPhotoMessage('写真を外しました。');
        }
      } catch (error) {
        if (writeSession === session) {
          session.view.setSaveError(formatDbError(error));
        }
      }
    },
    onFinish: async () => {
      session.view.setFinishing(true);
      clearWriteTimer(session);
      await session.speech.stop();
      if (writeSession !== session) return;
      clearWriteTimer(session);
      if (session.isComposing) {
        session.isComposing = false;
        session.saveSession.setText(session.view.textarea.value, { markSaving: false });
      }
      const ok = await session.saveSession.flush({ updateUi: true });
      if (writeSession !== session) return;
      session.view.setFinishing(false);
      if (ok) {
        navigateWithState({ name: 'done', date: session.date }, { replace: true });
      }
    }
  });

  session.view = view;
  writeSession = session;
  renderNode(view.root);
  if (session.saveSession.saveFailed) {
    view.setSaveStatus('保存できませんでした', 'error');
  }
}

function renderDone(date) {
  const view = renderDoneView({
    date,
    includeYear: shouldIncludeYear(date),
    onBack: handleBackButton,
    onGoHome: () => navigateWithState({ name: 'home' }, { replace: true })
  });
  renderNode(view);
}

function renderList({ preserveScroll = false } = {}) {
  const allItems = buildDiaryList(state.entries, state.photos);
  const { visible, hasMore } = paginateItems(allItems, state.listVisibleCount);
  const groups = groupDiaryListByYear(visible);

  const view = renderListView({
    groups,
    hasMore,
    onBack: handleBackButton,
    onSelectDate: date => {
      listScrollY = window.scrollY;
      navigateWithState({ name: 'read', date });
    },
    onLoadMore: () => {
      const y = window.scrollY;
      state.listVisibleCount += LIST_PAGE_SIZE;
      renderList({ preserveScroll: true });
      window.scrollTo(0, y);
    },
    onWriteToday: () => {
      navigateWithState({ name: 'write', date: formatDateKey(new Date()) });
    }
  });
  renderNode(view);
  if (!preserveScroll) {
    window.scrollTo(0, listScrollY);
  }
}

function renderRead(date, { preserveScroll = false } = {}) {
  const allItems = buildDiaryList(state.entries, state.photos);
  const sortedDatesDesc = allItems.map(item => item.date);
  const { prevDate, nextDate } = getAdjacentDates(sortedDatesDesc, date);
  const entry = getEntryByDate(date);
  const photos = getActivePhotosByDate(date);

  const view = renderReadView({
    date,
    entry,
    photos,
    getPhotoUrl: photo => photoUrls.getUrl(photo),
    prevDate,
    nextDate,
    onBack: handleBackButton,
    onPrevDate: targetDate => navigateWithState({ name: 'read', date: targetDate }, { replace: true }),
    onNextDate: targetDate => navigateWithState({ name: 'read', date: targetDate }, { replace: true }),
    onEditDate: () => navigateWithState({ name: 'write', date })
  });
  renderNode(view);
  if (!preserveScroll) {
    window.scrollTo(0, 0);
  }
}

function renderRoute(route) {
  const prevRoute = state.currentRoute;
  if (prevRoute.name === 'write' && writeSession) {
    leaveWriteSession();
  }

  state.currentRoute = route;
  if (route.name === 'home') {
    renderHome();
    window.scrollTo(0, 0);
  } else if (route.name === 'write') {
    renderWrite(route.date);
    window.scrollTo(0, 0);
  } else if (route.name === 'done') {
    renderDone(route.date);
    window.scrollTo(0, 0);
  } else if (route.name === 'list') {
    renderList();
  } else if (route.name === 'read') {
    renderRead(route.date);
  } else {
    renderHome();
    window.scrollTo(0, 0);
  }
}

function handleLocationChange() {
  const nextRoute = parseHash(window.location.hash);
  if (buildHash(state.currentRoute) === buildHash(nextRoute)) {
    return;
  }
  renderRoute(nextRoute);
}

function handleLeaveLifecycle() {
  if (!writeSession) return;
  const session = writeSession;
  session.speech.stop({ immediate: true });
  clearWriteTimer(session);
  if (session.isComposing) {
    session.isComposing = false;
    session.saveSession.setText(session.view.textarea.value, { markSaving: false });
  }
  if (session.saveSession.shouldFlushOnLifecycle()) {
    void session.saveSession.flush({ updateUi: true });
  }
}

async function refreshNonWriteView() {
  if (!appInitialized || state.currentRoute.name === 'write' || writeSession) return;
  const seq = ++refreshSeq;
  const protectedBeforeLoad = saveCoordinator.getProtectedDates();
  let data;
  try {
    data = await loadAll();
  } catch {
    return;
  }
  if (seq !== refreshSeq || state.currentRoute.name === 'write' || writeSession) return;

  state.entries = mergeReloadedEntries(
    state.entries,
    data.entries,
    new Set([...protectedBeforeLoad, ...saveCoordinator.getProtectedDates()])
  );
  state.photos = mergeReloadedEntries(state.photos, data.photos);
  state.settings = { ...DEFAULT_SETTINGS, ...data.settings };
  applyFontSize(state.settings.fontSize);

  const scrollX = window.scrollX;
  const scrollY = window.scrollY;
  const route = state.currentRoute;
  if (route.name === 'home') {
    renderHome();
  } else if (route.name === 'list') {
    renderList({ preserveScroll: true });
  } else if (route.name === 'read') {
    renderRead(route.date, { preserveScroll: true });
  } else if (route.name === 'done') {
    renderDone(route.date);
  }
  window.scrollTo(scrollX, scrollY);
}

async function startApp() {
  try {
    const data = await loadAll();
    state.entries = data.entries;
    state.photos = data.photos;
    state.settings = { ...DEFAULT_SETTINGS, ...data.settings };
    applyFontSize(state.settings.fontSize);
    appInitialized = true;

    const initialRoute = parseHash(window.location.hash);
    if (!window.location.hash) {
      window.history.replaceState({ fromApp: true, route: initialRoute }, '', buildHash(initialRoute));
    }
    renderRoute(initialRoute);
    if (backupSync) {
      void backupSync.syncNow({ reason: 'startup', allowAfterStop: true }).catch(() => {});
    }
  } catch (error) {
    renderNode(
      renderFatalErrorView({
        message: formatDbError(error),
        onRetry: () => void startApp()
      })
    );
  }
}

function flushBackupOnLeave() {
  if (!backupSync) return;
  void whenSavesIdle()
    .catch(() => {})
    .then(() => backupSync.flushOnLeave())
    .catch(() => {});
}

window.addEventListener('popstate', handleLocationChange);
window.addEventListener('hashchange', handleLocationChange);
window.addEventListener('online', () => {
  if (backupSync) {
    void backupSync.onOnline().catch(() => {});
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    handleLeaveLifecycle();
    flushBackupOnLeave();
  } else if (document.visibilityState === 'visible') {
    void refreshNonWriteView();
  }
});
window.addEventListener('pagehide', event => {
  handleLeaveLifecycle();
  flushBackupOnLeave();
  if (!event.persisted) {
    photoUrls.revokeAll();
  }
});
window.addEventListener('pageshow', event => {
  if (event.persisted) {
    void refreshNonWriteView();
  }
});

registerServiceWorker();
void startApp();
