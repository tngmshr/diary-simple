import {
  deriveBackupKeys,
  generateMasterKey,
  hashToken,
  isValidMasterKey
} from '../js/backup-crypto.js';
import { parseHash } from '../js/core.js';

export function normalizeAppBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error('アプリの公開 URL を入れてください。');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('アプリの公開 URL の形が正しくありません。');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('アプリの公開 URL は https:// または http:// で始めてください。');
  }
  parsed.search = '';
  parsed.hash = '';
  if (!parsed.pathname.endsWith('/') && !parsed.pathname.endsWith('.html')) {
    parsed.pathname += '/';
  }
  return parsed.toString();
}

export function buildKeyLink(appUrl, masterKey) {
  if (!isValidMasterKey(masterKey)) {
    throw new Error('鍵の形が正しくありません。');
  }
  return `${normalizeAppBaseUrl(appUrl)}?openExternalBrowser=1#/k/${masterKey}`;
}

export async function createBackupKeyBundle(appUrl, { masterKey = generateMasterKey() } = {}) {
  const link = buildKeyLink(appUrl, masterKey);
  const keys = await deriveBackupKeys(masterKey);
  const tokenHash = await hashToken(keys.token);
  return {
    link,
    registered: `${keys.space}:${tokenHash}`,
    space: keys.space
  };
}

export async function deriveRegisteredFromLink(linkText) {
  if (typeof linkText !== 'string' || linkText.trim().length === 0) {
    throw new Error('前に作ったリンクを貼ってください。');
  }
  const trimmed = linkText.trim();
  const hashIndex = trimmed.indexOf('#');
  const hashPart = hashIndex >= 0 ? trimmed.slice(hashIndex) : '';
  const route = parseHash(hashPart);
  if (route.name !== 'backup-key' || !route.valid) {
    throw new Error('リンクから鍵を読み取れませんでした。途中で切れていないか確かめてください。');
  }
  const keys = await deriveBackupKeys(route.key);
  const tokenHash = await hashToken(keys.token);
  return {
    registered: `${keys.space}:${tokenHash}`,
    space: keys.space
  };
}

async function copyFieldText(inputEl, feedbackEl) {
  const text = inputEl.value;
  if (!text) return;
  feedbackEl.className = 'copy-feedback';
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
    } else {
      inputEl.focus();
      inputEl.select();
      const copied = typeof document.execCommand === 'function' && document.execCommand('copy');
      if (!copied) {
        throw new Error('copy-failed');
      }
    }
    feedbackEl.textContent = 'コピーしました。';
  } catch {
    feedbackEl.className = 'copy-feedback is-error';
    feedbackEl.textContent = 'コピーできませんでした。欄を選んで手動でコピーしてください。';
  }
}

function showError(boxEl, textEl, message) {
  if (!message) {
    textEl.textContent = '';
    boxEl.hidden = true;
    return;
  }
  textEl.textContent = message;
  boxEl.hidden = false;
}

function initMakeKeyPage() {
  const hostWarning = document.getElementById('host-warning');
  const toolBody = document.getElementById('tool-body');
  const hostname = window.location.hostname;
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') {
    if (hostWarning) hostWarning.hidden = false;
    if (toolBody) toolBody.hidden = true;
    return;
  }

  const appUrlInput = document.getElementById('app-url');
  const btnGenerate = document.getElementById('btn-generate');
  const generateError = document.getElementById('generate-error');
  const generateErrorText = document.getElementById('generate-error-text');
  const generateResult = document.getElementById('generate-result');
  const outLink = document.getElementById('out-link');
  const outRegistered = document.getElementById('out-registered');
  const btnCopyLink = document.getElementById('btn-copy-link');
  const copyLinkFeedback = document.getElementById('copy-link-feedback');
  const btnCopyRegistered = document.getElementById('btn-copy-registered');
  const copyRegisteredFeedback = document.getElementById('copy-registered-feedback');

  const existingLinkInput = document.getElementById('existing-link');
  const btnRederive = document.getElementById('btn-rederive');
  const rederiveError = document.getElementById('rederive-error');
  const rederiveErrorText = document.getElementById('rederive-error-text');
  const rederiveResult = document.getElementById('rederive-result');
  const outRederived = document.getElementById('out-rederived');
  const btnCopyRederived = document.getElementById('btn-copy-rederived');
  const copyRederivedFeedback = document.getElementById('copy-rederived-feedback');

  btnGenerate.addEventListener('click', async () => {
    showError(generateError, generateErrorText, '');
    copyLinkFeedback.textContent = '';
    copyRegisteredFeedback.textContent = '';
    btnGenerate.disabled = true;
    try {
      const bundle = await createBackupKeyBundle(appUrlInput.value);
      outLink.value = bundle.link;
      outRegistered.value = bundle.registered;
      generateResult.hidden = false;
    } catch (error) {
      generateResult.hidden = true;
      showError(generateError, generateErrorText, error && error.message ? error.message : '鍵を作れませんでした。');
    } finally {
      btnGenerate.disabled = false;
    }
  });

  btnCopyLink.addEventListener('click', () => {
    void copyFieldText(outLink, copyLinkFeedback);
  });

  btnCopyRegistered.addEventListener('click', () => {
    void copyFieldText(outRegistered, copyRegisteredFeedback);
  });

  btnRederive.addEventListener('click', async () => {
    showError(rederiveError, rederiveErrorText, '');
    copyRederivedFeedback.textContent = '';
    btnRederive.disabled = true;
    try {
      const result = await deriveRegisteredFromLink(existingLinkInput.value);
      outRederived.value = result.registered;
      rederiveResult.hidden = false;
    } catch (error) {
      rederiveResult.hidden = true;
      showError(rederiveError, rederiveErrorText, error && error.message ? error.message : '②を出し直せませんでした。');
    } finally {
      btnRederive.disabled = false;
    }
  });

  btnCopyRederived.addEventListener('click', () => {
    void copyFieldText(outRederived, copyRederivedFeedback);
  });
}

if (typeof document !== 'undefined') {
  initMakeKeyPage();
}
