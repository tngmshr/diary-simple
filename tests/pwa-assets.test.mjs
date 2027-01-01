import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSafeFilePath } from '../scripts/serve.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

function extractSwAssets(swSource) {
  const match = /const\s+ASSETS\s*=\s*\[([\s\S]*?)\];/.exec(swSource);
  assert.ok(match, 'sw.js に ASSETS 配列が見つかりません');
  return [...match[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
}

test('sw.js: ASSETS のファイルがすべて実在し、サブパス用の相対パスで skipWaiting を呼ばない', async () => {
  const swSource = await readFile(resolve(repoRoot, 'sw.js'), 'utf8');
  const assets = extractSwAssets(swSource);

  assert.ok(assets.includes('./'));
  assert.ok(assets.includes('./index.html'));
  assert.ok(assets.includes('./manifest.webmanifest'));
  assert.ok(!/skipWaiting\s*\(/.test(swSource), '編集中に切り替わらないよう skipWaiting は使わない');

  for (const asset of assets) {
    assert.ok(asset.startsWith('./'), `相対パスではありません: ${asset}`);
    assert.ok(!asset.includes('..'), `上位ディレクトリ参照を含んでいます: ${asset}`);
    const targetPath = asset === './'
      ? resolve(repoRoot, 'index.html')
      : resolve(repoRoot, asset.slice(2));
    const info = await stat(targetPath);
    assert.ok(info.isFile(), `ASSETS のファイルが見つかりません: ${asset}`);
  }
});

test('manifest.webmanifest: 必須項目と相対アイコンパスが正しい', async () => {
  const raw = await readFile(resolve(repoRoot, 'manifest.webmanifest'), 'utf8');
  const manifest = JSON.parse(raw);

  assert.equal(manifest.name, '毎日日記');
  assert.equal(manifest.short_name, '毎日日記');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.lang, 'ja');
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.scope, './');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);

  for (const icon of manifest.icons) {
    assert.ok(icon.src.startsWith('./'), `アイコンパスが相対ではありません: ${icon.src}`);
    const info = await stat(resolve(repoRoot, icon.src.slice(2)));
    assert.ok(info.isFile(), `アイコンが存在しません: ${icon.src}`);
  }
});

test('index.html: CSP・相対パス・インラインスクリプト禁止を満たす', async () => {
  const html = await readFile(resolve(repoRoot, 'index.html'), 'utf8');

  assert.match(html, /<meta[^>]+http-equiv="Content-Security-Policy"/i);
  assert.match(html, /default-src 'self'/);
  assert.match(html, /img-src 'self' blob:/);

  const refs = [...html.matchAll(/\b(?:href|src)="([^"]+)"/gi)].map(m => m[1]);
  assert.ok(refs.length > 0);
  for (const ref of refs) {
    assert.ok(ref.startsWith('./'), `サブパスで動かない参照があります: ${ref}`);
    assert.ok(!/^https?:\/\//i.test(ref), `外部URLがあります: ${ref}`);
  }

  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0][1], /type="module"/);
  assert.match(scripts[0][1], /src="\.\/js\/app\.js"/);
  assert.equal(scripts[0][2].trim(), '', 'インラインスクリプトを含めないこと');
});

test('サブパス配信: 相対パスを /diary-simple/ 配下に解決できる', async () => {
  const swSource = await readFile(resolve(repoRoot, 'sw.js'), 'utf8');
  const assets = extractSwAssets(swSource);
  const subPathBase = 'https://example.invalid/diary-simple/';

  for (const asset of assets) {
    const resolved = new URL(asset, subPathBase);
    assert.ok(
      resolved.pathname.startsWith('/diary-simple/'),
      `サブパス外に出ます: ${asset} -> ${resolved.pathname}`
    );
  }

  assert.equal(new URL('./', subPathBase).pathname, '/diary-simple/');
  assert.equal(new URL('./sw.js', subPathBase).pathname, '/diary-simple/sw.js');
});

test('js/*.js: innerHTML を使わず、写真 input に capture を付けない', async () => {
  const files = ['app.js', 'core.js', 'db.js', 'photos.js', 'speech.js', 'views.js'];
  for (const name of files) {
    const source = await readFile(resolve(repoRoot, 'js', name), 'utf8');
    assert.ok(!/\binnerHTML\b/.test(source), `${name} に innerHTML があります`);
    assert.ok(!/\bouterHTML\b/.test(source), `${name} に outerHTML があります`);
    assert.ok(!/insertAdjacentHTML/.test(source), `${name} に insertAdjacentHTML があります`);
    assert.ok(!/\bfetch\s*\(\s*['"]https?:/i.test(source), `${name} に外部通信があります`);
  }

  const viewsSource = await readFile(resolve(repoRoot, 'js', 'views.js'), 'utf8');
  assert.ok(!/\bcapture\s*:/.test(viewsSource), '写真 input に capture を付けないこと');
});

test('serve.mjs: リポジトリ外や内部ディレクトリを配信しない', () => {
  assert.equal(resolveSafeFilePath(repoRoot, '/').status, 200);
  assert.equal(resolveSafeFilePath(repoRoot, '/index.html').status, 200);
  assert.equal(resolveSafeFilePath(repoRoot, '/js/app.js').status, 200);
  assert.equal(resolveSafeFilePath(repoRoot, '/icons/icon.svg').status, 200);

  assert.equal(resolveSafeFilePath(repoRoot, '/../SPEC.md').status, 403);
  assert.equal(resolveSafeFilePath(repoRoot, '/%2e%2e/secret.txt').status, 403);
  assert.equal(resolveSafeFilePath(repoRoot, '/.gitignore').status, 403);
  assert.equal(resolveSafeFilePath(repoRoot, '/work/reference/db.js').status, 403);
  assert.equal(resolveSafeFilePath(repoRoot, '/tests/core.test.mjs').status, 403);
  assert.equal(resolveSafeFilePath(repoRoot, '/scripts/serve.mjs').status, 403);
  assert.equal(resolveSafeFilePath(repoRoot, '/outputs/data.txt').status, 403);
  assert.equal(resolveSafeFilePath(repoRoot, '/..\\etc\\passwd').status, 403);
});
