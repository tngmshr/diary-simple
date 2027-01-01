import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BACKUP_STALE_MS,
  buildChromeIntentUrl,
  buildHash,
  formatBackupTimestamp,
  formatRestoreResult,
  getBackupStatusDisplay,
  isInAppBrowser,
  parseHash,
  shouldShowInAppBrowserPrompt
} from '../js/core.js';
import { deriveBackupKeys, generateMasterKey } from '../js/backup-crypto.js';
import { createBackupSync } from '../js/backup-sync.js';
import { createMemoryR2Bucket, resolveSafeFilePath } from '../scripts/serve.mjs';
import { handleBackupRequest } from '../worker/src/index.js';
import { createBackupKeyBundle, deriveRegisteredFromLink } from '../tools/make-key.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

test('鍵の経路の読み取り: 正しい鍵・途中で切れた鍵・不正な形・buildHash', () => {
  const validKey = generateMasterKey();
  assert.deepEqual(parseHash(`#/k/${validKey}`), {
    name: 'backup-key',
    key: validKey,
    valid: true
  });

  const invalidHashes = [
    '#/k',
    '#/k/',
    `#/k/${validKey.slice(0, 20)}`,
    `#/k/${validKey}a`,
    `#/k/${validKey}/extra`,
    `#/k/${'A'.repeat(42)}B`,
    `#/k/${validKey.slice(0, 42)}!`
  ];
  for (const hash of invalidHashes) {
    assert.deepEqual(parseHash(hash), {
      name: 'backup-key',
      key: '',
      valid: false
    }, `不正な鍵ハッシュを拒否するべき: ${hash}`);
  }

  assert.equal(buildHash({ name: 'backup-key', key: validKey, valid: true }), '#/');
});

test('UA の判定: LINE・WebView・SNS アプリ・普通の Chrome・ホーム画面のアプリ', () => {
  const lineAndroid = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36 Line/14.0.0';
  const lineIos = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1 Line/14.0.0';
  const androidWebView = 'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36';
  const fbIos = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148 [FBAN/FBIOS;FBAV/440.0]';
  const fbAndroid = 'Mozilla/5.0 (Linux; Android 14) Chrome/120.0.0.0 Mobile Safari/537.36 FBAV/440.0';
  const instagram = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Instagram 310.0.0.0.0';
  const chromeAndroid = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

  assert.equal(isInAppBrowser(lineAndroid), true);
  assert.equal(isInAppBrowser(lineIos), true);
  assert.equal(isInAppBrowser(androidWebView), true);
  assert.equal(isInAppBrowser(fbIos), true);
  assert.equal(isInAppBrowser(fbAndroid), true);
  assert.equal(isInAppBrowser(instagram), true);
  assert.equal(isInAppBrowser(chromeAndroid), false);
  assert.equal(isInAppBrowser(lineAndroid, { isStandalone: true }), false);
  assert.equal(isInAppBrowser(androidWebView, { isStandalone: true }), false);

  // 保存場所に日記も写真も無いときだけ案内を出す
  assert.equal(
    shouldShowInAppBrowserPrompt({ userAgent: lineAndroid, entries: [], photos: [] }),
    true
  );
  assert.equal(
    shouldShowInAppBrowserPrompt({
      userAgent: lineAndroid,
      entries: [{ id: '2027-01-01', text: '   ' }],
      photos: [{ id: 'p1', date: '2027-01-01', removedAt: '2027-01-01T00:00:00.000Z' }]
    }),
    true
  );
  assert.equal(
    shouldShowInAppBrowserPrompt({
      userAgent: lineAndroid,
      entries: [{ id: '2027-01-01', text: '今日の日記' }],
      photos: []
    }),
    false
  );
  assert.equal(
    shouldShowInAppBrowserPrompt({
      userAgent: lineAndroid,
      entries: [],
      photos: [{ id: 'p1', date: '2027-01-01', removedAt: null }]
    }),
    false
  );
  assert.equal(
    shouldShowInAppBrowserPrompt({ userAgent: lineAndroid, isStandalone: true, entries: [], photos: [] }),
    false
  );
  assert.equal(
    shouldShowInAppBrowserPrompt({ userAgent: chromeAndroid, entries: [], photos: [] }),
    false
  );
});

test('Chrome 用アドレス: 鍵あり・なし・クエリ保持', () => {
  const validKey = generateMasterKey();
  assert.equal(
    buildChromeIntentUrl(`https://example.github.io/diary-simple/?openExternalBrowser=1#/k/${validKey}`),
    `intent://example.github.io/diary-simple/?openExternalBrowser=1#/k/${validKey}#Intent;scheme=https;package=com.android.chrome;end`
  );
  assert.equal(
    buildChromeIntentUrl('https://example.github.io/diary-simple/'),
    'intent://example.github.io/diary-simple/#Intent;scheme=https;package=com.android.chrome;end'
  );
  assert.equal(
    buildChromeIntentUrl('https://example.github.io/diary-simple/?openExternalBrowser=1#/k/short'),
    'intent://example.github.io/diary-simple/?openExternalBrowser=1#Intent;scheme=https;package=com.android.chrome;end'
  );
  assert.equal(
    buildChromeIntentUrl('https://example.github.io/diary-simple/?openExternalBrowser=1', validKey),
    `intent://example.github.io/diary-simple/?openExternalBrowser=1#/k/${validKey}#Intent;scheme=https;package=com.android.chrome;end`
  );
  assert.equal(buildChromeIntentUrl('javascript:alert(1)'), '');
});

test('状態の1行: 鍵なし・未送信・成功・401・507・7日超えの境目', () => {
  const warningText = '控えを預けられていません。日記はこのスマホに残っています。家族に知らせてください。';

  assert.equal(getBackupStatusDisplay({ hasKey: false }), null);

  assert.deepEqual(
    getBackupStatusDisplay({ hasKey: true, lastSuccessAt: null, keyAddedAt: '2027-01-01T00:00:00.000Z' }),
    { level: 'normal', text: '控え: これから預けます' }
  );

  const localTime = new Date(2027, 0, 1, 10, 20, 0, 0);
  assert.equal(formatBackupTimestamp(localTime), '1月1日 10時20分');
  assert.deepEqual(
    getBackupStatusDisplay({
      hasKey: true,
      lastSuccessAt: localTime.toISOString(),
      now: localTime.getTime() + 60_000
    }),
    { level: 'normal', text: '控え: 1月1日 10時20分に預けました' }
  );

  assert.deepEqual(
    getBackupStatusDisplay({ hasKey: true, lastSuccessAt: localTime.toISOString(), stopStatus: 401 }),
    { level: 'warning', text: warningText }
  );
  assert.deepEqual(
    getBackupStatusDisplay({ hasKey: true, lastSuccessAt: localTime.toISOString(), stopStatus: 507 }),
    { level: 'warning', text: warningText }
  );

  // 7日超えの境目（最後の成功基準）
  const baseMs = localTime.getTime();
  assert.deepEqual(
    getBackupStatusDisplay({
      hasKey: true,
      lastSuccessAt: localTime.toISOString(),
      hasPendingOutbox: true,
      now: baseMs + BACKUP_STALE_MS
    }),
    { level: 'normal', text: '控え: 1月1日 10時20分に預けました' }
  );
  assert.deepEqual(
    getBackupStatusDisplay({
      hasKey: true,
      lastSuccessAt: localTime.toISOString(),
      hasPendingOutbox: true,
      now: baseMs + BACKUP_STALE_MS + 1
    }),
    { level: 'warning', text: warningText }
  );
  // 未送信が無ければ 10日経っても警告しない
  assert.deepEqual(
    getBackupStatusDisplay({
      hasKey: true,
      lastSuccessAt: localTime.toISOString(),
      hasPendingOutbox: false,
      now: baseMs + BACKUP_STALE_MS + 3 * 24 * 60 * 60 * 1000
    }),
    { level: 'normal', text: '控え: 1月1日 10時20分に預けました' }
  );

  // 7日超えの境目（成功なし → 鍵を入れた日時基準）
  const addedMs = Date.parse('2027-01-01T00:00:00.000Z');
  assert.deepEqual(
    getBackupStatusDisplay({
      hasKey: true,
      lastSuccessAt: null,
      keyAddedAt: '2027-01-01T00:00:00.000Z',
      hasPendingOutbox: true,
      now: addedMs + BACKUP_STALE_MS
    }),
    { level: 'normal', text: '控え: これから預けます' }
  );
  assert.deepEqual(
    getBackupStatusDisplay({
      hasKey: true,
      lastSuccessAt: null,
      keyAddedAt: '2027-01-01T00:00:00.000Z',
      hasPendingOutbox: true,
      now: addedMs + BACKUP_STALE_MS + 1
    }),
    { level: 'warning', text: warningText }
  );

  // 戻す結果の文言
  assert.deepEqual(
    formatRestoreResult({ restoredEntries: 0, restoredPhotos: 0, failedCount: 0, olderUsedCount: 0, totalLatest: 0 }),
    { headline: '控えはまだありませんでした。', notes: [], hasFailures: false }
  );
  assert.deepEqual(
    formatRestoreResult({ restoredEntries: 3, restoredPhotos: 2, failedCount: 1, olderUsedCount: 1, totalLatest: 6 }),
    {
      headline: '日記を3日分、写真を2枚戻しました。',
      notes: [
        '最新の控えが壊れていたため、1つ前の版で戻した分が1件あります。',
        '戻せなかった分が1件あります。今ある日記は消えていません。'
      ],
      hasFailures: true
    }
  );
});

test('backup-sync: 印が0件で送信完了したときだけ成功日時を記録する', async () => {
  const masterKey = generateMasterKey();
  const recorded = [];
  const entries = new Map([
    ['2027-01-01', { id: '2027-01-01', text: '晴れ', createdAt: '2027-01-01T01:00:00.000Z', updatedAt: '2027-01-01T01:00:00.000Z' }]
  ]);
  const outbox = new Map([
    ['entry:2027-01-01', { id: 'entry:2027-01-01', kind: 'entry', targetId: '2027-01-01' }]
  ]);
  const fixedNow = Date.parse('2027-01-01T01:20:00.000Z');
  let mode = 'ok';

  const store = {
    async getBackupKey() { return masterKey; },
    async listOutbox() { return Array.from(outbox.values()); },
    async getEntry(id) { return entries.get(id) || null; },
    async getPhoto() { return null; },
    async clearOutboxIfUnchanged(item) {
      if (mode === 'leave-outbox') return false;
      outbox.delete(item.id);
      return true;
    },
    async recordBackupSuccess(iso) { recorded.push(iso); }
  };

  let completedCount = 0;
  const sync = createBackupSync({
    endpoint: 'http://127.0.0.1:5873/backup-api',
    store,
    now: () => fixedNow,
    onSyncComplete: () => { completedCount += 1; },
    fetch: async () => {
      if (mode === '401') return new Response('unauthorized', { status: 401 });
      return new Response('Created', { status: 201 });
    }
  });

  // 401 停止時は記録しない
  mode = '401';
  await sync.syncNow();
  assert.deepEqual(recorded, []);
  assert.equal(completedCount, 1);

  // 送信後に印が残っていたら記録しない
  mode = 'leave-outbox';
  await sync.syncNow({ reason: 'startup', allowAfterStop: true });
  assert.deepEqual(recorded, []);
  assert.equal(completedCount, 2);

  // 印が 0 件になったら記録する
  mode = 'ok';
  await sync.syncNow({ reason: 'startup', allowAfterStop: true });
  assert.deepEqual(recorded, ['2027-01-01T01:20:00.000Z']);
  assert.equal(completedCount, 3);
  sync.dispose();
});

test('make-key: 出力する space:hash が worker の認証を通り、安全性条件も満たす', async () => {
  const bundle = await createBackupKeyBundle('https://diary.example.invalid/diary-simple');
  assert.match(bundle.link, /^https:\/\/diary\.example\.invalid\/diary-simple\/\?openExternalBrowser=1#\/k\/[A-Za-z0-9_-]{43}$/);
  assert.match(bundle.registered, /^[0-9a-f]{32}:[0-9a-f]{64}$/);

  const rederived = await deriveRegisteredFromLink(bundle.link);
  assert.equal(rederived.registered, bundle.registered);
  assert.equal(rederived.space, bundle.space);

  const hashPart = bundle.link.slice(bundle.link.indexOf('#'));
  const route = parseHash(hashPart);
  assert.equal(route.name, 'backup-key');
  assert.equal(route.valid, true);
  const keys = await deriveBackupKeys(route.key);

  const origin = 'https://diary.example.invalid';
  const bucket = createMemoryR2Bucket();
  const env = {
    BACKUP_BUCKET: bucket,
    REGISTERED: bundle.registered,
    ALLOWED_ORIGIN: origin
  };
  const objectName = `${'a'.repeat(32)}.${String(1798800000000).padStart(13, '0')}.${'b'.repeat(16)}`;

  const putRes = await handleBackupRequest(
    new Request(`https://api.example.invalid/v1/${keys.space}/${objectName}`, {
      method: 'PUT',
      headers: {
        Origin: origin,
        Authorization: `Bearer ${keys.token}`,
        'Content-Type': 'application/octet-stream'
      },
      body: new Uint8Array([1, 2, 3, 4])
    }),
    env
  );
  assert.equal(putRes.status, 201);

  const getRes = await handleBackupRequest(
    new Request(`https://api.example.invalid/v1/${keys.space}/${objectName}`, {
      method: 'GET',
      headers: {
        Origin: origin,
        Authorization: `Bearer ${keys.token}`
      }
    }),
    env
  );
  assert.equal(getRes.status, 200);
  assert.deepEqual(new Uint8Array(await getRes.arrayBuffer()), new Uint8Array([1, 2, 3, 4]));

  // HTML の CSP・インライン禁止、JS の秘密漏えい禁止、serve.mjs での配信許可
  const html = await readFile(resolve(repoRoot, 'tools/make-key.html'), 'utf8');
  assert.match(html, /default-src 'self'/);
  assert.match(html, /img-src 'self' blob:/);
  assert.match(html, /object-src 'none'/);
  assert.match(html, /base-uri 'self'/);
  assert.equal(/<style\b/i.test(html), false);
  assert.equal(/\sstyle=/i.test(html), false);
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0][2].trim(), '');

  const js = await readFile(resolve(repoRoot, 'tools/make-key.js'), 'utf8');
  assert.equal(/\binnerHTML\b|\bouterHTML\b|insertAdjacentHTML/.test(js), false);
  assert.equal(/\blocalStorage\b|\bsessionStorage\b/.test(js), false);
  assert.equal(/\bconsole\./.test(js), false);
  assert.equal(/\bfetch\s*\(/.test(js), false);

  assert.equal(resolveSafeFilePath(repoRoot, '/tools/make-key.html').status, 200);
  assert.equal(resolveSafeFilePath(repoRoot, '/tools/make-key.js').status, 200);
});

test('sw.js: 版番号が v7 で tools/ を含めず、検索部分つきの画面読み込みに控えの index.html を返す', async () => {
  const swSource = await readFile(resolve(repoRoot, 'sw.js'), 'utf8');
  assert.match(swSource, /const CACHE = `\$\{CACHE_PREFIX\}v7`;/);
  assert.equal(swSource.includes('make-key'), false);

  const listeners = new Map();
  const matchCalls = [];
  const cachedIndexResponse = { kind: 'cached-index' };
  let networkFetchCalls = 0;

  const context = {
    URL,
    Request,
    self: {
      registration: { scope: 'https://example.invalid/diary-simple/' },
      addEventListener(type, fn) {
        listeners.set(type, fn);
      }
    },
    caches: {
      async open() {
        return { async addAll() {} };
      },
      async keys() { return []; },
      async delete() { return true; },
      async match(req, options) {
        matchCalls.push({ req, options });
        if (
          req === 'https://example.invalid/diary-simple/index.html' &&
          options &&
          options.ignoreSearch === true
        ) {
          return cachedIndexResponse;
        }
        return undefined;
      }
    },
    fetch() {
      networkFetchCalls += 1;
      return Promise.resolve({ kind: 'network' });
    }
  };

  vm.runInNewContext(swSource, context);
  const fetchListener = listeners.get('fetch');
  assert.equal(typeof fetchListener, 'function');

  // ?openExternalBrowser=1 つきのナビゲーションはキャッシュの index.html を返す
  let respondedPromise = null;
  fetchListener({
    request: {
      method: 'GET',
      mode: 'navigate',
      url: 'https://example.invalid/diary-simple/?openExternalBrowser=1'
    },
    respondWith(promise) {
      respondedPromise = promise;
    }
  });
  assert.ok(respondedPromise);
  const result = await respondedPromise;
  assert.equal(result, cachedIndexResponse);
  assert.equal(networkFetchCalls, 0);
  assert.equal(matchCalls.length, 1);
  assert.equal(matchCalls[0].req, 'https://example.invalid/diary-simple/index.html');
  assert.equal(matchCalls[0].options.ignoreSearch, true);

  // tools/ 配下は SW が横取りしない
  let toolsIntercepted = false;
  fetchListener({
    request: {
      method: 'GET',
      mode: 'navigate',
      url: 'https://example.invalid/diary-simple/tools/make-key.html'
    },
    respondWith() {
      toolsIntercepted = true;
    }
  });
  assert.equal(toolsIntercepted, false);
});
