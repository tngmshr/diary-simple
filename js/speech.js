import { createSpeechResultProcessor } from './core.js';

const FALLBACK_MESSAGE = 'キーボードのマイクの印を押すと、声で書けます。下のボタンを押すと入力欄へ移れます。';

function getSpeechRecognitionConstructor() {
  if (typeof window === 'undefined') return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

export function createSpeechController({
  onStart,
  onInterim,
  onFinal,
  onEnd,
  onFallback
} = {}) {
  let recognition = null;
  let listening = false;
  let sessionToken = 0;

  function notifyFallback(message = FALLBACK_MESSAGE) {
    if (typeof onFallback === 'function') {
      onFallback(message);
    }
  }

  function finishSession(token) {
    if (token !== sessionToken) return;
    recognition = null;
    if (listening) {
      listening = false;
      if (typeof onEnd === 'function') onEnd();
    }
  }

  function stop() {
    sessionToken += 1;
    const current = recognition;
    recognition = null;
    const wasListening = listening;
    listening = false;

    if (current) {
      try {
        current.stop();
      } catch {
        // すでに止まっていても続行する。
      }
    }
    if (wasListening && typeof onEnd === 'function') {
      onEnd();
    }
  }

  function start() {
    if (listening) return true;

    const SpeechRecognitionCtor = getSpeechRecognitionConstructor();
    if (!SpeechRecognitionCtor) {
      notifyFallback(FALLBACK_MESSAGE);
      return false;
    }

    let instance;
    try {
      instance = new SpeechRecognitionCtor();
    } catch {
      notifyFallback(FALLBACK_MESSAGE);
      return false;
    }

    const token = sessionToken + 1;
    sessionToken = token;
    const processor = createSpeechResultProcessor();
    let failed = false;

    instance.lang = 'ja-JP';
    instance.continuous = false;
    instance.interimResults = true;
    instance.maxAlternatives = 1;

    instance.onresult = event => {
      if (token !== sessionToken) return;
      const { finalText, interimText } = processor.process(event);
      if (finalText && typeof onFinal === 'function') {
        onFinal(finalText);
      }
      if (typeof onInterim === 'function') {
        onInterim(interimText);
      }
    };

    instance.onerror = event => {
      if (token !== sessionToken) return;
      const errorCode = event && event.error ? String(event.error) : '';
      if (errorCode === 'aborted') return;
      failed = true;
      if (errorCode === 'not-allowed' || errorCode === 'service-not-allowed') {
        notifyFallback('声を使う許可がありません。キーボードのマイクの印を押すと、声で書けます。');
      } else if (errorCode === 'no-speech') {
        notifyFallback('声が聞き取れませんでした。もう一度押すか、キーボードのマイクの印を押すと、声で書けます。');
      } else {
        notifyFallback(FALLBACK_MESSAGE);
      }
    };

    instance.onend = () => {
      if (token !== sessionToken) return;
      if (typeof onInterim === 'function') {
        onInterim('');
      }
      finishSession(token);
      if (!failed) {
        // 正常終了時はそのまま待機状態に戻る。
      }
    };

    recognition = instance;
    listening = true;
    if (typeof onStart === 'function') {
      onStart();
    }

    try {
      instance.start();
      return true;
    } catch {
      listening = false;
      recognition = null;
      if (typeof onEnd === 'function') onEnd();
      notifyFallback(FALLBACK_MESSAGE);
      return false;
    }
  }

  return {
    start,
    stop,
    isListening() {
      return listening;
    }
  };
}
