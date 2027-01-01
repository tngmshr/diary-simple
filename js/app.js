import {
  AUTOSAVE_DELAY_MS,
  DEFAULT_SETTINGS,
  LIST_PAGE_SIZE,
  MAX_PHOTOS_PER_DAY,
  appendSpokenText,
  buildDiaryList,
  buildHash,
  formatDateKey,
  getAdjacentDates,
  getYearFromDateKey,
  groupDiaryListByYear,
  isActivePhoto,
  newId,
  paginateItems,
  parseHash
} from './core.js';
import {
  addPhoto,
  formatDbError,
  loadAll,
  markPhotoRemoved,
  saveEntry,
  saveSettings
} from './db.js';
import { createPhotoUrlPool, processPhotoFiles } from './photos.js';
import { createSpeechController } from './speech.js';
import {
  renderDoneView,
  renderFatalErrorView,
  renderHomeView,
  renderListView,
  renderReadView,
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

function renderNode(node) {
  clearAppRoot();
  appRoot.appendChild(node);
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

function buildVersionSnapshotIfNeeded(session, currentText, nowIso) {
  if (session.versionSaved || session.versionPending) return null;
  if (!session.initialText || session.initialText.trim().length === 0) return null;
  if (currentText === session.initialText) return null;
  return {
    id: newId(),
    date: session.date,
    text: session.initialText,
    savedAt: nowIso
  };
}

function flushWriteSession(session, { updateUi = true } = {}) {
  if (!session) return Promise.resolve(true);
  clearWriteTimer(session);

  const currentText = session.currentText;
  if (currentText === session.lastSavedText && !session.saveFailed) {
    return session.inFlightPromise || Promise.resolve(true);
  }

  const nowIso = new Date().toISOString();
  const existing = getEntryByDate(session.date);
  const entry = {
    id: session.date,
    text: currentText,
    createdAt: existing && existing.createdAt ? existing.createdAt : nowIso,
    updatedAt: nowIso
  };

  const versionSnapshot = buildVersionSnapshotIfNeeded(session, currentText, nowIso);
  if (versionSnapshot) {
    session.versionPending = true;
  }

  const revision = session.revision;
  if (updateUi && writeSession === session) {
    session.view.setSaveStatus('保存しています…', 'saving');
  }

  const promise = saveEntry(entry, versionSnapshot)
    .then(() => {
      if (versionSnapshot) {
        session.versionSaved = true;
        session.versionPending = false;
      }
      upsertEntryInMemory(entry);
      if (revision >= session.lastSavedRevision) {
        session.lastSavedText = currentText;
        session.lastSavedRevision = revision;
      }
      session.saveFailed = false;
      if (writeSession === session && session.revision === revision) {
        session.view.setSaveError('');
        session.view.setSaveStatus('保存しました', 'ok');
      }
      return true;
    })
    .catch(error => {
      if (versionSnapshot) {
        session.versionPending = false;
      }
      session.saveFailed = true;
      if (writeSession === session) {
        session.view.setSaveStatus('保存できませんでした', 'error');
        session.view.setSaveError(formatDbError(error));
      }
      return false;
    });

  session.inFlightPromise = promise;
  return promise;
}

function scheduleAutosave(session) {
  clearWriteTimer(session);
  session.timerId = window.setTimeout(() => {
    session.timerId = null;
    if (!session.isComposing) {
      void flushWriteSession(session);
    }
  }, AUTOSAVE_DELAY_MS);
}

function leaveWriteSession() {
  if (!writeSession) return;
  const session = writeSession;
  writeSession = null;
  session.speech.stop();
  clearWriteTimer(session);
  if (session.currentText !== session.lastSavedText) {
    void flushWriteSession(session, { updateUi: false });
  }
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
    initialText,
    currentText: initialText,
    lastSavedText: initialText,
    revision: 0,
    lastSavedRevision: 0,
    timerId: null,
    isComposing: false,
    versionSaved: false,
    versionPending: false,
    saveFailed: false,
    inFlightPromise: null,
    view: null,
    speech: null
  };

  session.speech = createSpeechController({
    onStart: () => {
      if (writeSession !== session) return;
      session.view.setSpeechState({ listening: true, interimText: '' });
    },
    onInterim: interimText => {
      if (writeSession !== session) return;
      session.view.setSpeechState({ listening: true, interimText });
    },
    onFinal: finalText => {
      if (writeSession !== session) return;
      const nextText = appendSpokenText(session.view.textarea.value, finalText);
      session.view.textarea.value = nextText;
      session.currentText = nextText;
      session.revision += 1;
      session.view.setSaveStatus('保存しています…', 'saving');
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
      session.currentText = event.target.value;
      session.revision += 1;
      if (session.isComposing) return;
      session.view.setSaveStatus('保存しています…', 'saving');
      scheduleAutosave(session);
    },
    onCompositionStart: () => {
      session.isComposing = true;
      clearWriteTimer(session);
    },
    onCompositionEnd: event => {
      session.isComposing = false;
      session.currentText = event.target.value;
      session.revision += 1;
      session.view.setSaveStatus('保存しています…', 'saving');
      scheduleAutosave(session);
    },
    onStartSpeech: () => {
      session.speech.start();
    },
    onStopSpeech: () => {
      session.speech.stop();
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
      session.speech.stop();
      if (session.isComposing) {
        session.isComposing = false;
        session.currentText = session.view.textarea.value;
      }
      session.view.setFinishing(true);
      const ok = await flushWriteSession(session, { updateUi: true });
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

function renderList() {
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
      renderList();
      window.scrollTo(0, y);
    },
    onWriteToday: () => {
      navigateWithState({ name: 'write', date: formatDateKey(new Date()) });
    }
  });
  renderNode(view);
  window.scrollTo(0, listScrollY);
}

function renderRead(date) {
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
  window.scrollTo(0, 0);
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
  writeSession.speech.stop();
  clearWriteTimer(writeSession);
  if (writeSession.currentText !== writeSession.lastSavedText) {
    void flushWriteSession(writeSession, { updateUi: true });
  }
}

async function startApp() {
  try {
    const data = await loadAll();
    state.entries = data.entries;
    state.photos = data.photos;
    state.settings = { ...DEFAULT_SETTINGS, ...data.settings };
    applyFontSize(state.settings.fontSize);

    const initialRoute = parseHash(window.location.hash);
    if (!window.location.hash) {
      window.history.replaceState({ fromApp: true, route: initialRoute }, '', buildHash(initialRoute));
    }
    renderRoute(initialRoute);
  } catch (error) {
    renderNode(
      renderFatalErrorView({
        message: formatDbError(error),
        onRetry: () => void startApp()
      })
    );
  }
}

window.addEventListener('popstate', handleLocationChange);
window.addEventListener('hashchange', handleLocationChange);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    handleLeaveLifecycle();
  }
});
window.addEventListener('pagehide', () => {
  handleLeaveLifecycle();
  photoUrls.revokeAll();
});

registerServiceWorker();
void startApp();
