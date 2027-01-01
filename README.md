# 毎日日記（かんたん版）

## アプリを使う

https://tngmshr.github.io/diary-simple/

大きな文字と大きなボタンで使える、シンプルな日記の Web アプリ（PWA）です。  
外部ライブラリや外部通信を使わず、素の HTML / CSS / JavaScript（ES modules）で作成しています。

## 主な機能

- 今日の日付を大きく表示するホーム画面（「文字の大きさを変える」で 22px / 28px を切り替え）
- 入力後 500ms および画面離脱時の自動保存（日本語変換中の入力を壊さない）
- 音声での入力（非対応や失敗時はキーボードのマイクボタンを案内）
- 写真の添付（長辺 1600px の JPEG に縮小、1日 10 枚まで。外すときは確認後に論理削除）
- 新しい順の日記一覧（年の見出し付き、30件ずつ表示、空の日は除外）
- 1日分の表示画面（「前の日」「次の日」で日記がある日へ移動、編集画面へ移動）
- 端末内（IndexedDB）への保存と直列化、初回上書き直前の本文の控え
- オフライン起動対応（Service Worker、相対パス構成でサブパス配信に対応）

## 起動方法

```bash
npm start
```

`http://127.0.0.1:5873` でローカル用の静的サーバーが起動します。終了は `Ctrl+C` です。  
（`127.0.0.1` のみで待ち受ける開発・確認用サーバーです。`work`、`tests`、`scripts`、`outputs`、`node_modules`、ドット始まりファイルおよびリポジトリ外は配信しません。）

## テスト

```bash
npm test
```

または:

```bash
node --test tests/*.test.mjs
```

## ファイル構成

- `index.html`: アプリ本体（CSP を meta で設定、すべて相対パス）
- `manifest.webmanifest`: PWA マニフェスト（`name` / `short_name`: `毎日日記`）
- `sw.js`: Service Worker（アプリ本体の保存のみ、編集中に強制リロードしない）
- `css/app.css`: 明るい配色のスタイル（コントラスト比 4.5:1 以上、幅 320px 対応）
- `js/core.js`: 日付・一覧・重複防止・保存直列化・ルーティングの純粋関数
- `js/db.js`: IndexedDB（`mainichi-diary-simple` 版 1）の読み書き
- `js/photos.js`: 写真のリサイズと順次処理、ObjectURL 管理
- `js/speech.js`: 音声認識の制御
- `js/views.js`: 各画面の DOM 生成（`textContent` / `value` のみ使用）
- `js/app.js`: 画面遷移・自動保存・履歴管理の制御
- `scripts/serve.mjs`: 動作確認用の静的配信サーバー（`127.0.0.1:5873`）
- `icons/`: アプリアイコン
- `tests/`: 自動テスト
