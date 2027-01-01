export const FORMAT_VERSION = 1;
export const IV_LENGTH = 12;
export const GCM_TAG_LENGTH = 16;
export const VALID_KINDS = Object.freeze(['entry', 'photo', 'photometa']);
export const OBJECT_NAME_RE = /^([0-9a-f]{32})\.(\d{13})\.([0-9a-f]{16})$/;

const MAX_VERSION_MS = 9999999999999;
const MASTER_KEY_BYTES = 32;
const MASTER_KEY_B64_LEN = 43;
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const BASE64URL_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
  BASE64URL_LOOKUP[BASE64URL_ALPHABET.charCodeAt(i)] = i;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const HKDF_SALT = textEncoder.encode('mainichi-diary-simple-backup-v1');
const INFO_AES_KEY = textEncoder.encode('backup:aes-gcm-v1');
const INFO_HMAC_KEY = textEncoder.encode('backup:hmac-name-v1');
const INFO_SPACE = textEncoder.encode('backup:space-v1');
const INFO_TOKEN = textEncoder.encode('backup:token-v1');

function getSubtleCrypto() {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) {
    throw new Error('この環境では暗号化の機能を使えません。');
  }
  return subtle;
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new Error('データの形式が正しくありません。');
}

export function encodeBase64Url(input) {
  const bytes = toUint8Array(input);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;

    out += BASE64URL_ALPHABET[b0 >> 2];
    out += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (has1) {
      out += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)];
    }
    if (has2) {
      out += BASE64URL_ALPHABET[b2 & 0x3f];
    }
  }
  return out;
}

export function decodeBase64Url(str) {
  if (typeof str !== 'string' || str.length === 0) {
    throw new Error('形式が正しくありません。');
  }
  const rem = str.length % 4;
  if (rem === 1) {
    throw new Error('形式が正しくありません。');
  }

  const outLen = Math.floor((str.length * 3) / 4);
  const out = new Uint8Array(outLen);
  let outIndex = 0;

  for (let i = 0; i < str.length; i += 4) {
    const c0 = str.charCodeAt(i);
    const c1 = str.charCodeAt(i + 1);
    const c2 = i + 2 < str.length ? str.charCodeAt(i + 2) : -1;
    const c3 = i + 3 < str.length ? str.charCodeAt(i + 3) : -1;

    if (c0 >= 128 || c1 >= 128) throw new Error('形式が正しくありません。');
    const v0 = BASE64URL_LOOKUP[c0];
    const v1 = BASE64URL_LOOKUP[c1];
    if (v0 < 0 || v1 < 0) throw new Error('形式が正しくありません。');

    let v2 = 0;
    let v3 = 0;
    if (c2 !== -1) {
      if (c2 >= 128) throw new Error('形式が正しくありません。');
      v2 = BASE64URL_LOOKUP[c2];
      if (v2 < 0) throw new Error('形式が正しくありません。');
    }
    if (c3 !== -1) {
      if (c3 >= 128) throw new Error('形式が正しくありません。');
      v3 = BASE64URL_LOOKUP[c3];
      if (v3 < 0) throw new Error('形式が正しくありません。');
    }

    // 余剰ビットが非ゼロなら拒否する。
    if (c2 === -1 && (v1 & 0x0f) !== 0) {
      throw new Error('形式が正しくありません。');
    }
    if (c2 !== -1 && c3 === -1 && (v2 & 0x03) !== 0) {
      throw new Error('形式が正しくありません。');
    }

    out[outIndex++] = (v0 << 2) | (v1 >> 4);
    if (c2 !== -1) {
      out[outIndex++] = ((v1 & 0x0f) << 4) | (v2 >> 2);
    }
    if (c3 !== -1) {
      out[outIndex++] = ((v2 & 0x03) << 6) | v3;
    }
  }

  return out;
}

export function bytesToHex(input) {
  const bytes = toUint8Array(input);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function generateMasterKey() {
  if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== 'function') {
    throw new Error('この環境では乱数を作れません。');
  }
  const bytes = new Uint8Array(MASTER_KEY_BYTES);
  globalThis.crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

export function isValidMasterKey(key) {
  if (typeof key !== 'string' || key.length !== MASTER_KEY_B64_LEN) {
    return false;
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) {
    return false;
  }
  try {
    const bytes = decodeBase64Url(key);
    return bytes.byteLength === MASTER_KEY_BYTES && encodeBase64Url(bytes) === key;
  } catch {
    return false;
  }
}

export function decodeMasterKey(key) {
  if (!isValidMasterKey(key)) {
    throw new Error('控えの鍵の形式が正しくありません。');
  }
  return decodeBase64Url(key);
}

export async function deriveBackupKeys(masterKey) {
  const subtle = getSubtleCrypto();
  const rawKey = decodeMasterKey(masterKey);

  const hkdfKey = await subtle.importKey(
    'raw',
    rawKey,
    { name: 'HKDF' },
    false,
    ['deriveKey', 'deriveBits']
  );

  const [aesKey, hmacKey, spaceBits, tokenBits] = await Promise.all([
    subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: INFO_AES_KEY },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    ),
    subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: INFO_HMAC_KEY },
      hkdfKey,
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign']
    ),
    subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: INFO_SPACE },
      hkdfKey,
      128
    ),
    subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: INFO_TOKEN },
      hkdfKey,
      256
    )
  ]);

  return {
    aesKey,
    hmacKey,
    space: bytesToHex(new Uint8Array(spaceBits)),
    token: encodeBase64Url(new Uint8Array(tokenBits))
  };
}

export async function hashToken(token) {
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('合言葉の形式が正しくありません。');
  }
  const subtle = getSubtleCrypto();
  const digest = await subtle.digest('SHA-256', textEncoder.encode(token));
  return bytesToHex(new Uint8Array(digest));
}

function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => canonicalizeValue(item));
  }
  const sorted = {};
  const keys = Object.keys(value).sort();
  for (const key of keys) {
    if (value[key] !== undefined) {
      sorted[key] = canonicalizeValue(value[key]);
    }
  }
  return sorted;
}

export function canonicalStringify(value) {
  return JSON.stringify(canonicalizeValue(value));
}

function validateMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new Error('控えのデータ形式が正しくありません。');
  }
  if (!VALID_KINDS.includes(meta.kind)) {
    throw new Error('控えの種類が正しくありません。');
  }
  if (typeof meta.id !== 'string' || meta.id.length === 0) {
    throw new Error('控えの識別子が正しくありません。');
  }
}

export function packPlaintext(meta, binary = null) {
  validateMeta(meta);
  const jsonBytes = textEncoder.encode(canonicalStringify(meta));
  if (jsonBytes.byteLength === 0 || jsonBytes.byteLength > 0xffffffff) {
    throw new Error('控えの情報の大きさが正しくありません。');
  }
  const binBytes = binary == null ? new Uint8Array(0) : toUint8Array(binary);
  const out = new Uint8Array(4 + jsonBytes.byteLength + binBytes.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, jsonBytes.byteLength, false);
  out.set(jsonBytes, 4);
  if (binBytes.byteLength > 0) {
    out.set(binBytes, 4 + jsonBytes.byteLength);
  }
  return out;
}

export function unpackPlaintext(input) {
  const bytes = toUint8Array(input);
  if (bytes.byteLength < 4) {
    throw new Error('控えのデータが壊れています。');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonLen = view.getUint32(0, false);
  if (jsonLen === 0 || 4 + jsonLen > bytes.byteLength) {
    throw new Error('控えのデータが壊れています。');
  }
  let meta;
  try {
    const jsonText = textDecoder.decode(bytes.subarray(4, 4 + jsonLen));
    meta = JSON.parse(jsonText);
  } catch {
    throw new Error('控えのデータが壊れています。');
  }
  validateMeta(meta);
  return {
    meta,
    binary: bytes.slice(4 + jsonLen)
  };
}

export function toVersionMs(value) {
  let ms = 0;
  if (typeof value === 'number' && Number.isFinite(value)) {
    ms = Math.floor(value);
  } else if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value);
    ms = Number.isFinite(parsed) ? Math.floor(parsed) : 0;
  } else if (value instanceof Date) {
    const parsed = value.getTime();
    ms = Number.isFinite(parsed) ? Math.floor(parsed) : 0;
  }
  if (ms < 0) return 0;
  if (ms > MAX_VERSION_MS) return MAX_VERSION_MS;
  return ms;
}

export async function computeTargetHash(hmacKey, kind, id) {
  const subtle = getSubtleCrypto();
  const data = textEncoder.encode(`${kind}:${id}`);
  const sig = new Uint8Array(await subtle.sign('HMAC', hmacKey, data));
  return bytesToHex(sig.subarray(0, 16));
}

export async function computeContentHash(hmacKey, plaintextBytes) {
  const subtle = getSubtleCrypto();
  const data = toUint8Array(plaintextBytes);
  const sig = new Uint8Array(await subtle.sign('HMAC', hmacKey, data));
  return bytesToHex(sig.subarray(0, 8));
}

export async function makeObjectName(hmacKey, kind, id, versionMs, plaintextBytes) {
  if (!VALID_KINDS.includes(kind) || typeof id !== 'string' || id.length === 0) {
    throw new Error('控えの名前を作れませんでした。');
  }
  const [targetHash, contentHash] = await Promise.all([
    computeTargetHash(hmacKey, kind, id),
    computeContentHash(hmacKey, plaintextBytes)
  ]);
  const versionStr = String(toVersionMs(versionMs)).padStart(13, '0');
  return `${targetHash}.${versionStr}.${contentHash}`;
}

export function parseObjectName(name) {
  if (typeof name !== 'string') return null;
  const match = OBJECT_NAME_RE.exec(name);
  if (!match) return null;
  return {
    targetHash: match[1],
    versionMsStr: match[2],
    versionMs: Number(match[2]),
    contentHash: match[3]
  };
}

function buildAad(space, name) {
  return textEncoder.encode(`${FORMAT_VERSION}|${space}|${name}`);
}

export async function encryptRecord(keys, { meta, binary = null, versionMs = 0 }) {
  const subtle = getSubtleCrypto();
  if (!keys || !keys.aesKey || !keys.hmacKey || typeof keys.space !== 'string') {
    throw new Error('控えの鍵が用意できていません。');
  }

  const plaintext = packPlaintext(meta, binary);
  const name = await makeObjectName(keys.hmacKey, meta.kind, meta.id, versionMs, plaintext);
  const iv = new Uint8Array(IV_LENGTH);
  globalThis.crypto.getRandomValues(iv);
  const aad = buildAad(keys.space, name);

  const cipherBuffer = await subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: aad,
      tagLength: GCM_TAG_LENGTH * 8
    },
    keys.aesKey,
    plaintext
  );
  const cipherBytes = new Uint8Array(cipherBuffer);

  const body = new Uint8Array(1 + IV_LENGTH + cipherBytes.byteLength);
  body[0] = FORMAT_VERSION;
  body.set(iv, 1);
  body.set(cipherBytes, 1 + IV_LENGTH);

  return { name, body };
}

export async function decryptRecord(keys, name, bodyBytes) {
  const subtle = getSubtleCrypto();
  if (!keys || !keys.aesKey || !keys.hmacKey || typeof keys.space !== 'string') {
    throw new Error('控えの鍵が用意できていません。');
  }

  const parsed = parseObjectName(name);
  if (!parsed) {
    throw new Error('控えの名前が正しくありません。');
  }

  const bytes = toUint8Array(bodyBytes);
  if (bytes.byteLength < 1 + IV_LENGTH + GCM_TAG_LENGTH) {
    throw new Error('控えのデータが壊れています。');
  }
  if (bytes[0] !== FORMAT_VERSION) {
    throw new Error('控えの形式に対応していません。');
  }

  const iv = bytes.subarray(1, 1 + IV_LENGTH);
  const ciphertext = bytes.subarray(1 + IV_LENGTH);
  const aad = buildAad(keys.space, name);

  let plaintextBuffer;
  try {
    plaintextBuffer = await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: aad,
        tagLength: GCM_TAG_LENGTH * 8
      },
      keys.aesKey,
      ciphertext
    );
  } catch {
    throw new Error('控えを元に戻せませんでした。');
  }

  const plaintext = new Uint8Array(plaintextBuffer);
  const unpacked = unpackPlaintext(plaintext);

  const [expectedTargetHash, expectedContentHash] = await Promise.all([
    computeTargetHash(keys.hmacKey, unpacked.meta.kind, unpacked.meta.id),
    computeContentHash(keys.hmacKey, plaintext)
  ]);
  if (
    expectedTargetHash !== parsed.targetHash ||
    expectedContentHash !== parsed.contentHash
  ) {
    throw new Error('控えのデータが一致しません。');
  }

  return {
    meta: unpacked.meta,
    binary: unpacked.binary,
    versionMs: parsed.versionMs,
    name
  };
}
