import { newId } from './core.js';

const MAX_LONG_EDGE = 1600;
const JPEG_QUALITY = 0.84;

export async function resizePhoto(file, date) {
  if (!file || (file.type && !file.type.startsWith('image/'))) {
    throw new Error('写真ファイルを選んでください。');
  }

  const url = URL.createObjectURL(file);
  const img = new Image();
  try {
    img.src = url;
    await img.decode();

    const naturalWidth = img.naturalWidth;
    const naturalHeight = img.naturalHeight;
    if (!naturalWidth || !naturalHeight) {
      throw new Error('写真の大きさを読み取れませんでした。');
    }

    const scale = Math.min(1, MAX_LONG_EDGE / Math.max(naturalWidth, naturalHeight));
    const width = Math.max(1, Math.round(naturalWidth * scale));
    const height = Math.max(1, Math.round(naturalHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('写真を整える準備ができませんでした。');
    }

    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    context.drawImage(img, 0, 0, width, height);

    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
    if (!blob) {
      throw new Error('写真を変換できませんでした。');
    }

    return {
      id: newId(),
      date,
      mime: blob.type || 'image/jpeg',
      width,
      height,
      blob,
      createdAt: new Date().toISOString(),
      removedAt: null
    };
  } catch {
    throw new Error('写真を追加できませんでした。別の写真でもう一度お試しください。');
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function processPhotoFiles(files, date, remainingSlots, onPhotoReady) {
  const list = Array.from(files || []);
  let addedCount = 0;
  let failedCount = 0;
  let skippedOverLimit = 0;
  let slotsLeft = Math.max(0, Number(remainingSlots) || 0);

  for (const file of list) {
    if (slotsLeft <= 0) {
      skippedOverLimit += 1;
      continue;
    }

    let photo;
    try {
      photo = await resizePhoto(file, date);
    } catch {
      failedCount += 1;
      continue;
    }

    try {
      if (typeof onPhotoReady === 'function') {
        await onPhotoReady(photo);
      }
      addedCount += 1;
      slotsLeft -= 1;
    } catch {
      failedCount += 1;
    }
  }

  return { addedCount, failedCount, skippedOverLimit };
}

export function createPhotoUrlPool() {
  const urls = new Map();

  return {
    getUrl(photo) {
      if (!photo || !photo.blob) return '';
      if (urls.has(photo.id)) return urls.get(photo.id);
      const url = URL.createObjectURL(photo.blob);
      urls.set(photo.id, url);
      return url;
    },
    revokeAll() {
      for (const url of urls.values()) {
        URL.revokeObjectURL(url);
      }
      urls.clear();
    }
  };
}
