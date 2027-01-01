import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FORMAT_VERSION,
  IV_LENGTH,
  decryptRecord,
  deriveBackupKeys,
  encryptRecord,
  generateMasterKey,
  hashToken,
  isValidMasterKey,
  parseObjectName
} from '../js/backup-crypto.js';

function assertNoSecretsInError(err, secrets) {
  const message = err && err.message ? String(err.message) : String(err);
  for (const secret of secrets) {
    assert.equal(
      message.includes(secret),
      false,
      'エラーメッセージに秘密情報や本文が含まれています'
    );
  }
}

test('鍵の生成・検査・HKDF分岐が仕様どおりに動く', async () => {
  const key1 = generateMasterKey();
  const key2 = generateMasterKey();
  assert.notEqual(key1, key2);
  assert.equal(key1.length, 43);
  assert.equal(isValidMasterKey(key1), true);
  assert.equal(isValidMasterKey('short'), false);
  assert.equal(isValidMasterKey(`${key1}=`), false);
  assert.equal(isValidMasterKey('A'.repeat(42) + 'B'), false); // 余剰ビットが非ゼロ

  const keys1a = await deriveBackupKeys(key1);
  const keys1b = await deriveBackupKeys(key1);
  const keys2 = await deriveBackupKeys(key2);

  assert.equal(keys1a.aesKey.extractable, false);
  assert.equal(keys1a.hmacKey.extractable, false);
  assert.match(keys1a.space, /^[0-9a-f]{32}$/);
  assert.match(keys1a.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(keys1a.space, keys1b.space);
  assert.equal(keys1a.token, keys1b.token);
  assert.notEqual(keys1a.space, keys2.space);
  assert.notEqual(keys1a.token, keys2.token);
  assert.equal('masterKey' in keys1a, false);

  const digest = await hashToken(keys1a.token);
  assert.match(digest, /^[0-9a-f]{64}$/);
});

test('entry・photo・photometa の暗号化と復号の往復が一致する', async () => {
  const masterKey = generateMasterKey();
  const keys = await deriveBackupKeys(masterKey);

  const entryMeta = {
    kind: 'entry',
    id: '2027-01-01',
    text: '今日は初詣に行きました。とても暖かかったです。',
    createdAt: '2027-01-01T08:00:00.000Z',
    updatedAt: '2027-01-01T09:15:30.123Z'
  };
  const encEntry = await encryptRecord(keys, {
    meta: entryMeta,
    versionMs: Date.parse(entryMeta.updatedAt)
  });
  assert.equal(encEntry.body[0], FORMAT_VERSION);
  const parsedEntry = parseObjectName(encEntry.name);
  assert.ok(parsedEntry);
  assert.equal(parsedEntry.versionMs, Date.parse(entryMeta.updatedAt));

  const decEntry = await decryptRecord(keys, encEntry.name, encEntry.body);
  assert.deepEqual(decEntry.meta, entryMeta);
  assert.equal(decEntry.binary.byteLength, 0);

  const photoBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 250, 251]);
  const photoMeta = {
    kind: 'photo',
    id: 'photo-001',
    date: '2027-01-01',
    mime: 'image/jpeg',
    width: 1200,
    height: 900,
    createdAt: '2027-01-01T09:00:00.000Z'
  };
  const encPhoto = await encryptRecord(keys, {
    meta: photoMeta,
    binary: photoBytes,
    versionMs: Date.parse(photoMeta.createdAt)
  });
  const decPhoto = await decryptRecord(keys, encPhoto.name, encPhoto.body);
  assert.deepEqual(decPhoto.meta, photoMeta);
  assert.deepEqual(decPhoto.binary, photoBytes);

  const metaOnly = {
    kind: 'photometa',
    id: 'photo-001',
    date: '2027-01-01',
    mime: 'image/jpeg',
    width: 1200,
    height: 900,
    createdAt: '2027-01-01T09:00:00.000Z',
    removedAt: '2027-01-01T10:00:00.000Z'
  };
  const encMeta = await encryptRecord(keys, {
    meta: metaOnly,
    versionMs: Date.parse(metaOnly.removedAt)
  });
  const decMeta = await decryptRecord(keys, encMeta.name, encMeta.body);
  assert.deepEqual(decMeta.meta, metaOnly);
  assert.equal(decMeta.binary.byteLength, 0);
});

test('同じ内容を2回暗号化すると IV が違い、名前は同じになる', async () => {
  const keys = await deriveBackupKeys(generateMasterKey());
  const metaA = {
    kind: 'entry',
    id: '2027-01-02',
    text: '同じ日記の本文',
    createdAt: '2027-01-02T07:00:00.000Z',
    updatedAt: '2027-01-02T07:30:00.000Z'
  };
  const metaB = {
    updatedAt: '2027-01-02T07:30:00.000Z',
    text: '同じ日記の本文',
    id: '2027-01-02',
    createdAt: '2027-01-02T07:00:00.000Z',
    kind: 'entry'
  };

  const first = await encryptRecord(keys, { meta: metaA, versionMs: 1798875000000 });
  const second = await encryptRecord(keys, { meta: metaB, versionMs: 1798875000000 });

  assert.equal(first.name, second.name);
  const iv1 = first.body.subarray(1, 1 + IV_LENGTH);
  const iv2 = second.body.subarray(1, 1 + IV_LENGTH);
  assert.notDeepEqual(iv1, iv2);
  assert.notDeepEqual(first.body, second.body);
});

test('違う鍵・1バイト改ざん・名前の付け替え・途中切断は必ず失敗する', async () => {
  const masterKey = generateMasterKey();
  const keys = await deriveBackupKeys(masterKey);
  const otherKeys = await deriveBackupKeys(generateMasterKey());
  const secretText = 'これは秘密の日記本文です';
  const secrets = [masterKey, keys.token, secretText];

  const { name, body } = await encryptRecord(keys, {
    meta: {
      kind: 'entry',
      id: '2027-01-03',
      text: secretText,
      createdAt: '2027-01-03T01:00:00.000Z',
      updatedAt: '2027-01-03T02:00:00.000Z'
    },
    versionMs: 1798941600000
  });

  // 違う鍵
  await assert.rejects(
    decryptRecord(otherKeys, name, body),
    err => {
      assertNoSecretsInError(err, secrets);
      return true;
    }
  );

  // 1バイトの改ざん（形式番号・IV・暗号文・認証タグ）
  const positions = [0, 1, 1 + IV_LENGTH - 1, 1 + IV_LENGTH, body.byteLength - 1];
  for (const pos of positions) {
    const tampered = body.slice();
    tampered[pos] ^= 0x01;
    await assert.rejects(
      decryptRecord(keys, name, tampered),
      err => {
        assertNoSecretsInError(err, secrets);
        return true;
      }
    );
  }

  // 名前の付け替え（対象ハッシュ・時刻・内容ハッシュ）
  const parsed = parseObjectName(name);
  const renamedList = [
    `${'0'.repeat(32)}.${parsed.versionMsStr}.${parsed.contentHash}`,
    `${parsed.targetHash}.${String(parsed.versionMs + 1).padStart(13, '0')}.${parsed.contentHash}`,
    `${parsed.targetHash}.${parsed.versionMsStr}.${'f'.repeat(16)}`,
    'invalid-name'
  ];
  for (const badName of renamedList) {
    await assert.rejects(
      decryptRecord(keys, badName, body),
      err => {
        assertNoSecretsInError(err, secrets);
        return true;
      }
    );
  }

  // 途中で切れたデータ
  for (const len of [0, 1, IV_LENGTH, 1 + IV_LENGTH + 15, body.byteLength - 1]) {
    const truncated = body.subarray(0, len);
    await assert.rejects(
      decryptRecord(keys, name, truncated),
      err => {
        assertNoSecretsInError(err, secrets);
        return true;
      }
    );
  }
});
