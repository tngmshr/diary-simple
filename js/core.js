export const DB_NAME = 'mainichi-diary-simple';
export const DB_VERSION = 1;
export const MAX_PHOTOS_PER_DAY = 10;
export const LIST_PAGE_SIZE = 30;
export const AUTOSAVE_DELAY_MS = 500;
export const DEFAULT_SETTINGS = Object.freeze({ fontSize: 'normal' });
export const WEEKDAYS_JA = Object.freeze(['日', '月', '火', '水', '木', '金', '土']);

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
