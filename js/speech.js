import { createSpeechResultProcessor } from './core.js';

export const SPEECH_STOP_TIMEOUT_MS = 1500;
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
  onFallback,
  SpeechRecognitionCtor,
  stopTimeoutMs = SPEECH_STOP_TIMEOUT_MS,
  setTimeoutFn = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeoutFn = id => globalThis.clearTimeout(id)
} = {}) {
  let activeSession = null;
  let sessionToken = 0;
  let lastFallbackMessage = '';

  function notifyFallback(message = FALLBACK_MESSAGE) {
    lastFallbackMessage = message;
    if (typeof onFallback === 'function') {
      onFallback(message);
    }
  }

  function emitFinal(session, text) {
    const cleaned = String(text || '').trim();
    if (!cleaned || cleaned === session.lastCommitted) return;
    session.lastCommitted = cleaned;
    if (typeof onFinal === 'function') {
      onFinal(cleaned);
    }
  }

  function finalizeSession(session, { flushPendingInterim = true, stopInstance = false } = {}) {
    if (!session || session.ended) return;
    session.ended = true;

    if (session.stopTimerId !== null) {
      clearTimeoutFn(session.stopTimerId);
      session.stopTimerId = null;
    }

    if (flushPendingInterim && session.lastInterim) {
      const pending = session.lastInterim;
      session.lastInterim = '';
      emitFinal(session, pending);
    } else {
      session.lastInterim = '';
    }

    sessionToken += 1;
    if (activeSession === session) {
      activeSession = null;
    }

    if (stopInstance && session.instance) {
      try {
        session.instance.stop();
      } catch {
        // すでに止まっていても続行する。
      }
    }

    // 途中の言葉は onEnd 側で消す。ここで onInterim を呼ぶと「聞き取り中」の表示に戻り、失敗の案内が消える。
    if (typeof onEnd === 'function') {
      onEnd({ failed: session.failed, fallbackMessage: session.fallbackMessage });
    }

    if (session.resolveStop) {
      const resolve = session.resolveStop;
      session.resolveStop = null;
      resolve();
    }
  }

  function stop({ immediate = false } = {}) {
    const session = activeSession;
    if (!session || session.ended) {
      return Promise.resolve();
    }

    if (immediate) {
      finalizeSession(session, { flushPendingInterim: true, stopInstance: true });
      return Promise.resolve();
    }

    if (session.stopping) {
      return session.stopPromise || Promise.resolve();
    }

    session.stopping = true;
    session.stopPromise = new Promise(resolve => {
      session.resolveStop = resolve;
    });

    session.stopTimerId = setTimeoutFn(() => {
      session.stopTimerId = null;
      finalizeSession(session, { flushPendingInterim: true, stopInstance: false });
    }, stopTimeoutMs);

    try {
      session.instance.stop();
    } catch {
      finalizeSession(session, { flushPendingInterim: true, stopInstance: false });
    }

    return session.stopPromise;
  }

  function stopImmediate() {
    return stop({ immediate: true });
  }

  function start() {
    if (activeSession && !activeSession.ended) return true;

    lastFallbackMessage = '';

    const Ctor = SpeechRecognitionCtor !== undefined ? SpeechRecognitionCtor : getSpeechRecognitionConstructor();
    if (!Ctor) {
      notifyFallback(FALLBACK_MESSAGE);
      return false;
    }

    let instance;
    try {
      instance = new Ctor();
    } catch {
      notifyFallback(FALLBACK_MESSAGE);
      return false;
    }

    const token = sessionToken + 1;
    sessionToken = token;
    const session = {
      token,
      instance,
      processor: createSpeechResultProcessor(),
      lastInterim: '',
      lastCommitted: '',
      stopping: false,
      ended: false,
      failed: false,
      fallbackMessage: '',
      stopTimerId: null,
      stopPromise: null,
      resolveStop: null
    };

    instance.lang = 'ja-JP';
    instance.continuous = false;
    instance.interimResults = true;
    instance.maxAlternatives = 1;

    instance.onresult = event => {
      if (token !== sessionToken || session.ended) return;
      const { finalText, interimText } = session.processor.process(event);
      if (finalText) {
        emitFinal(session, finalText);
        session.lastInterim = interimText;
      } else if (interimText) {
        session.lastInterim = interimText;
      } else {
        const results = event && event.results ? event.results : [];
        const startIndex = Math.max(0, Number(event && event.resultIndex) || 0);
        for (let i = startIndex; i < results.length; i += 1) {
          if (results[i] && results[i].isFinal) {
            session.lastInterim = '';
            break;
          }
        }
      }
      if (typeof onInterim === 'function') {
        onInterim(interimText);
      }
    };

    instance.onerror = event => {
      if (token !== sessionToken || session.ended) return;
      const errorCode = event && event.error ? String(event.error) : '';
      if (errorCode === 'aborted') return;
      session.failed = true;
      let message = FALLBACK_MESSAGE;
      if (errorCode === 'not-allowed' || errorCode === 'service-not-allowed') {
        message = '声を使う許可がありません。キーボードのマイクの印を押すと、声で書けます。';
      } else if (errorCode === 'no-speech') {
        message = '声が聞き取れませんでした。もう一度押すか、キーボードのマイクの印を押すと、声で書けます。';
      }
      session.fallbackMessage = message;
      notifyFallback(message);
    };

    instance.onend = () => {
      if (token !== sessionToken || session.ended) return;
      finalizeSession(session, { flushPendingInterim: true, stopInstance: false });
    };

    activeSession = session;
    if (typeof onStart === 'function') {
      onStart();
    }

    try {
      instance.start();
      return true;
    } catch {
      session.failed = true;
      session.fallbackMessage = FALLBACK_MESSAGE;
      finalizeSession(session, { flushPendingInterim: false, stopInstance: false });
      notifyFallback(FALLBACK_MESSAGE);
      return false;
    }
  }

  return {
    start,
    stop,
    stopImmediate,
    isListening() {
      return Boolean(activeSession && !activeSession.ended);
    },
    getFallbackMessage() {
      return lastFallbackMessage;
    }
  };
}
