import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createEntrySaveCoordinator,
  mergeReloadedEntries
} from '../js/core.js';
import {
  SPEECH_STOP_TIMEOUT_MS,
  createSpeechController
} from '../js/speech.js';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMemoryStore(initialEntries = []) {
  const entries = new Map();
  for (const entry of initialEntries) {
    entries.set(entry.id, entry);
  }
  return {
    entries,
    getEntry(date) {
      return entries.get(date) || null;
    },
    upsertEntry(entry) {
      entries.set(entry.id, entry);
    }
  };
}

class FakeSpeechRecognition {
  static instances = [];

  constructor() {
    this.lang = '';
    this.continuous = false;
    this.interimResults = false;
    this.maxAlternatives = 1;
    this.onresult = null;
    this.onerror = null;
    this.onend = null;
    this.startCount = 0;
    this.stopCount = 0;
    FakeSpeechRecognition.instances.push(this);
  }

  start() {
    this.startCount += 1;
  }

  stop() {
    this.stopCount += 1;
  }

  emitResult(resultIndex, items) {
    const results = items.map(({ transcript, isFinal }) =>
      Object.assign([{ transcript }], { isFinal })
    );
    if (typeof this.onresult === 'function') {
      this.onresult({ resultIndex, results });
    }
  }

  emitError(error) {
    if (typeof this.onerror === 'function') {
      this.onerror({ error });
    }
  }

  emitEnd() {
    if (typeof this.onend === 'function') {
      this.onend();
    }
  }
}

test('不具合1: 文を変えてすぐ元の文に戻したとき保存不要なら「保存しました」になる', async () => {
  const store = createMemoryStore([
    { id: '2027-01-01', text: '最初の文', createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z' }
  ]);
  const calls = [];
  const statuses = [];

  const coordinator = createEntrySaveCoordinator({
    getEntry: date => store.getEntry(date),
    upsertEntry: entry => store.upsertEntry(entry),
    saveEntry: async (entry, version) => {
      calls.push({ entry, version });
    }
  });

  const session = coordinator.createSession({
    date: '2027-01-01',
    initialText: '最初の文',
    onStatusChange: info => statuses.push(info)
  });

  session.setText('変更した文');
  session.setText('最初の文');
  const ok = await session.flush({ updateUi: true });

  assert.equal(ok, true);
  assert.equal(calls.length, 0);
  assert.equal(statuses[statuses.length - 1].status, 'ok');
  assert.equal(statuses[statuses.length - 1].message, '保存しました');
});

test('不具合1: 別の文の保存が進行中に元の文へ戻したときも最後の文を再保存する', async () => {
  const store = createMemoryStore([
    { id: '2027-01-01', text: 'A', createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z' }
  ]);
  const deferreds = [];
  const requested = [];
  const statuses = [];
  let dbText = 'A';

  const coordinator = createEntrySaveCoordinator({
    getEntry: date => store.getEntry(date),
    upsertEntry: entry => store.upsertEntry(entry),
    saveEntry: async entry => {
      const d = createDeferred();
      deferreds.push({ text: entry.text, d });
      requested.push(entry.text);
      await d.promise;
      dbText = entry.text;
    }
  });

  const session = coordinator.createSession({
    date: '2027-01-01',
    initialText: 'A',
    onStatusChange: info => statuses.push(info)
  });

  session.setText('B');
  const pB = session.flush({ updateUi: true });
  await Promise.resolve();
  assert.deepEqual(requested, ['B']);
  assert.equal(store.getEntry('2027-01-01').text, 'B');

  // B の保存が完了する前に A（lastSavedText と同じ）に戻す
  session.setText('A');
  const pA = session.flush({ updateUi: true });
  await Promise.resolve();
  assert.deepEqual(requested, ['B', 'A']);
  assert.equal(store.getEntry('2027-01-01').text, 'A');

  // B が先に完了、A が後に完了（直列順）
  deferreds[0].d.resolve();
  await pB;
  assert.equal(statuses[statuses.length - 1].status, 'saving');
  assert.equal(store.getEntry('2027-01-01').text, 'A');

  deferreds[1].d.resolve();
  await pA;
  assert.equal(dbText, 'A');
  assert.equal(store.getEntry('2027-01-01').text, 'A');
  assert.equal(statuses[statuses.length - 1].status, 'ok');
  assert.equal(statuses[statuses.length - 1].message, '保存しました');
});

test('不具合1: 順不同で古い保存が遅れて完了してもメモリ上の最新文を上書きしない', async () => {
  const store = createMemoryStore([
    { id: '2027-01-01', text: 'A', createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z' }
  ]);
  const deferreds = [];
  const statuses = [];

  const coordinator = createEntrySaveCoordinator({
    getEntry: date => store.getEntry(date),
    upsertEntry: entry => store.upsertEntry(entry),
    saveEntry: async entry => {
      const d = createDeferred();
      deferreds.push({ text: entry.text, d });
      await d.promise;
    }
  });

  const session = coordinator.createSession({
    date: '2027-01-01',
    initialText: 'A',
    onStatusChange: info => statuses.push(info)
  });

  session.setText('B');
  const pB = session.flush({ updateUi: true });
  session.setText('A');
  const pA = session.flush({ updateUi: true });
  await Promise.resolve();

  // A が先に完了し、遅れて B が完了する
  deferreds[1].d.resolve();
  await pA;
  assert.equal(store.getEntry('2027-01-01').text, 'A');
  assert.equal(statuses[statuses.length - 1].status, 'ok');

  deferreds[0].d.resolve();
  await pB;
  assert.equal(store.getEntry('2027-01-01').text, 'A');
  assert.equal(session.lastSavedText, 'A');
});

test('不具合2: 0.5秒以内の離脱直後でもメモリが最新文になり createdAt と versions を保つ', async () => {
  const originalCreatedAt = '2027-01-01T08:00:00.000Z';
  const store = createMemoryStore([
    { id: '2027-01-01', text: '元の本文', createdAt: originalCreatedAt, updatedAt: originalCreatedAt }
  ]);
  const firstSave = createDeferred();
  const calls = [];
  let tick = 0;

  const coordinator = createEntrySaveCoordinator({
    getEntry: date => store.getEntry(date),
    upsertEntry: entry => store.upsertEntry(entry),
    now: () => `2027-01-01T09:00:0${tick++}.000Z`,
    makeId: () => 'ver-1',
    saveEntry: async (entry, version) => {
      calls.push({ entry, version });
      if (calls.length === 1) {
        await firstSave.promise;
      }
    }
  });

  const session1 = coordinator.createSession({
    date: '2027-01-01',
    initialText: '元の本文'
  });
  session1.setText('書いた直後の文');
  const leavePromise = session1.leave();

  // 非同期保存の完了前でも即座にメモリが更新され、createdAt が保たれる
  const immediatelyAfterLeave = store.getEntry('2027-01-01');
  assert.equal(immediatelyAfterLeave.text, '書いた直後の文');
  assert.equal(immediatelyAfterLeave.createdAt, originalCreatedAt);

  // すぐ「書く」を開き直しても最新文から始まる
  const session2 = coordinator.createSession({
    date: '2027-01-01',
    initialText: store.getEntry('2027-01-01').text
  });
  assert.equal(session2.currentText, '書いた直後の文');

  // 2回目の編集を先にメモリ反映した後、1回目の古い保存が完了しても上書きしない
  session2.setText('さらに直した文');
  const flush2Promise = session2.flush({ updateUi: true });
  assert.equal(store.getEntry('2027-01-01').text, 'さらに直した文');

  firstSave.resolve();
  await leavePromise;
  await flush2Promise;

  assert.equal(store.getEntry('2027-01-01').text, 'さらに直した文');
  assert.equal(store.getEntry('2027-01-01').createdAt, originalCreatedAt);
  assert.equal(calls[0].version.text, '元の本文');
  assert.equal(calls[0].version.id, 'ver-1');
});

test('不具合3: 離脱時の保存失敗を保持し、再保存成功で消え、新しい文があるときは古い文で上書きしない', async () => {
  const store = createMemoryStore([
    { id: '2027-01-01', text: '前の文', createdAt: '2027-01-01T07:00:00.000Z', updatedAt: '2027-01-01T07:00:00.000Z' }
  ]);
  const failedSnapshots = [];
  const saved = [];
  let shouldFail = true;

  const coordinator = createEntrySaveCoordinator({
    getEntry: date => store.getEntry(date),
    upsertEntry: entry => store.upsertEntry(entry),
    makeId: () => 'ver-keep',
    onFailedChange: list => failedSnapshots.push(list),
    saveEntry: async (entry, version) => {
      if (shouldFail) {
        throw new Error('保存エラー');
      }
      saved.push({ entry, version });
    }
  });

  const s1 = coordinator.createSession({ date: '2027-01-01', initialText: '前の文' });
  s1.setText('失敗する文');
  const ok1 = await s1.leave();
  assert.equal(ok1, false);
  assert.equal(store.getEntry('2027-01-01').text, '失敗する文');
  assert.equal(coordinator.getFailedSaves().length, 1);
  assert.equal(coordinator.getProtectedDates().has('2027-01-01'), true);

  // DB 再読込が走っても保存失敗中の文は消されない
  const merged = mergeReloadedEntries(
    Array.from(store.entries.values()),
    [{ id: '2027-01-01', text: '前の文', createdAt: '2027-01-01T07:00:00.000Z', updatedAt: '2027-01-01T07:00:00.000Z' }],
    coordinator.getProtectedDates()
  );
  assert.equal(merged[0].text, '失敗する文');

  // 再保存が成功すると失敗一覧から消え、versions も失われない
  shouldFail = false;
  const retriedAllOk = await coordinator.retryFailedSaves();
  assert.equal(retriedAllOk, true);
  assert.equal(coordinator.getFailedSaves().length, 0);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].entry.text, '失敗する文');
  assert.equal(saved[0].version.text, '前の文');
  assert.ok(failedSnapshots.length >= 2);

  // 古い失敗の後に同じ日の新しい文が保存成功したら、失敗は消えて古い文で上書きされない
  const slowFail = createDeferred();
  let callIndex = 0;
  const saved2 = [];
  const store2 = createMemoryStore();
  const coordinator2 = createEntrySaveCoordinator({
    getEntry: date => store2.getEntry(date),
    upsertEntry: entry => store2.upsertEntry(entry),
    saveEntry: async entry => {
      callIndex += 1;
      if (callIndex === 1) {
        await slowFail.promise;
        throw new Error('遅れて失敗');
      }
      saved2.push(entry.text);
    }
  });

  const sOld = coordinator2.createSession({ date: '2027-01-02', initialText: '' });
  sOld.setText('古い文');
  const pOld = sOld.leave();

  const sNew = coordinator2.createSession({ date: '2027-01-02', initialText: '古い文' });
  sNew.setText('新しい文');
  const pNew = sNew.flush({ updateUi: true });

  await pNew;
  slowFail.resolve();
  await pOld;

  assert.equal(store2.getEntry('2027-01-02').text, '新しい文');
  assert.deepEqual(saved2, ['新しい文']);
  assert.equal(coordinator2.getFailedSaves().length, 0);
});

test('不具合4: 手動 stop() の後に届く確定結果を二重にせず本文に入れ onend で解決する', async () => {
  FakeSpeechRecognition.instances = [];
  const finals = [];
  const interims = [];
  let endCount = 0;

  const speech = createSpeechController({
    SpeechRecognitionCtor: FakeSpeechRecognition,
    onFinal: text => finals.push(text),
    onInterim: text => interims.push(text),
    onEnd: () => {
      endCount += 1;
    }
  });

  assert.equal(speech.start(), true);
  const rec = FakeSpeechRecognition.instances[0];
  rec.emitResult(0, [{ transcript: 'きょうははれ', isFinal: false }]);

  const stopPromise = speech.stop();
  let resolved = false;
  stopPromise.then(() => {
    resolved = true;
  });

  // stop() の直後に確定結果が届く（まだ sessionToken は進んでいない）
  rec.emitResult(0, [{ transcript: '今日は晴れです', isFinal: true }]);
  await Promise.resolve();
  assert.equal(resolved, false);
  assert.deepEqual(finals, ['今日は晴れです']);

  rec.emitEnd();
  await stopPromise;
  assert.equal(resolved, true);
  assert.deepEqual(finals, ['今日は晴れです']);
  assert.equal(endCount, 1);
  assert.equal(interims[interims.length - 1], '');
});

test('不具合4: 手動 stop() 後に確定結果が来ずに onend が来たら最後の途中結果を1回だけ入れる', async () => {
  FakeSpeechRecognition.instances = [];
  const finals = [];

  const speech = createSpeechController({
    SpeechRecognitionCtor: FakeSpeechRecognition,
    onFinal: text => finals.push(text)
  });

  speech.start();
  const rec = FakeSpeechRecognition.instances[0];
  rec.emitResult(0, [{ transcript: 'さんぽしました', isFinal: false }]);

  const stopPromise = speech.stop();
  rec.emitEnd();
  await stopPromise;

  // 二重投入にならない
  rec.emitResult(0, [{ transcript: 'さんぽしました', isFinal: true }]);
  assert.deepEqual(finals, ['さんぽしました']);
});

test('不具合4: onend が来ない機種ではタイムアウトで打ち切り、途中結果を入れて遅延結果を無視する', async () => {
  assert.equal(SPEECH_STOP_TIMEOUT_MS, 1500);
  FakeSpeechRecognition.instances = [];
  const finals = [];
  let endCount = 0;

  const speech = createSpeechController({
    SpeechRecognitionCtor: FakeSpeechRecognition,
    stopTimeoutMs: 30,
    onFinal: text => finals.push(text),
    onEnd: () => {
      endCount += 1;
    }
  });

  speech.start();
  const rec = FakeSpeechRecognition.instances[0];
  rec.emitResult(0, [{ transcript: 'おやすみなさい', isFinal: false }]);

  await speech.stop();
  assert.deepEqual(finals, ['おやすみなさい']);
  assert.equal(endCount, 1);
  assert.equal(speech.isListening(), false);

  // タイムアウト後に届く確定結果・onend は無視する
  rec.emitResult(0, [{ transcript: 'おそいけっか', isFinal: true }]);
  rec.emitEnd();
  assert.deepEqual(finals, ['おやすみなさい']);
  assert.equal(endCount, 1);
});

test('不具合4: stopImmediate() は同期で途中結果を入れて遅延イベントを無視する', () => {
  FakeSpeechRecognition.instances = [];
  const finals = [];
  let endCount = 0;

  const speech = createSpeechController({
    SpeechRecognitionCtor: FakeSpeechRecognition,
    onFinal: text => finals.push(text),
    onEnd: () => {
      endCount += 1;
    }
  });

  speech.start();
  const rec = FakeSpeechRecognition.instances[0];
  rec.emitResult(0, [{ transcript: 'すぐもどる', isFinal: false }]);

  speech.stopImmediate();
  assert.deepEqual(finals, ['すぐもどる']);
  assert.equal(endCount, 1);
  assert.equal(rec.stopCount, 1);

  rec.emitResult(0, [{ transcript: 'あとからきた', isFinal: true }]);
  rec.emitEnd();
  assert.deepEqual(finals, ['すぐもどる']);
  assert.equal(endCount, 1);
});

test('不具合4: 自然終了(onend)でも未確定の途中結果が残っていれば1回だけ入れる', () => {
  FakeSpeechRecognition.instances = [];
  const finals = [];

  const speech = createSpeechController({
    SpeechRecognitionCtor: FakeSpeechRecognition,
    onFinal: text => finals.push(text)
  });

  speech.start();
  const rec = FakeSpeechRecognition.instances[0];
  rec.emitResult(0, [{ transcript: 'しぜんしゅうりょう', isFinal: false }]);
  rec.emitEnd();

  assert.deepEqual(finals, ['しぜんしゅうりょう']);
});

test('不具合5: onerror 後の onend で案内が消されず、次の start() で消える', () => {
  FakeSpeechRecognition.instances = [];
  let uiFallback = '';
  const endPayloads = [];

  const speech = createSpeechController({
    SpeechRecognitionCtor: FakeSpeechRecognition,
    onStart: () => {
      uiFallback = '';
    },
    onFallback: message => {
      uiFallback = message;
    },
    onEnd: info => {
      endPayloads.push(info);
      // app.js 同様、onEnd では fallbackMessage を渡さず UI の案内を上書きしない
    }
  });

  speech.start();
  const rec1 = FakeSpeechRecognition.instances[0];
  rec1.emitError('not-allowed');
  const messageAfterError = uiFallback;
  assert.match(messageAfterError, /許可/);
  assert.equal(speech.getFallbackMessage(), messageAfterError);

  rec1.emitEnd();
  assert.equal(uiFallback, messageAfterError);
  assert.equal(speech.getFallbackMessage(), messageAfterError);
  assert.equal(endPayloads[0].failed, true);
  assert.equal(endPayloads[0].fallbackMessage, messageAfterError);

  // 次に「声で書く」を押すとクリアされる
  speech.start();
  assert.equal(uiFallback, '');
  assert.equal(speech.getFallbackMessage(), '');
});

test('読み直しの途中で保存が終わっても、古い文に戻らない', () => {
  const at = time => `2027-01-01T${time}:00.000Z`;
  const entry = (id, text, time) => ({ id, text, createdAt: at('07:00'), updatedAt: at(time) });
  const merged = mergeReloadedEntries(
    [entry('2027-01-01', '新しい文', '09:00'), entry('2027-01-02', '初めて書いた文', '09:00'), entry('2027-01-03', '古い文', '08:00')],
    [entry('2027-01-01', '前の文', '08:00'), entry('2027-01-03', '別の画面で直した文', '09:00')]
  );
  const textOf = id => merged.find(item => item.id === id)?.text;
  assert.equal(textOf('2027-01-01'), '新しい文');
  assert.equal(textOf('2027-01-02'), '初めて書いた文');
  assert.equal(textOf('2027-01-03'), '別の画面で直した文');
});

test('失敗して終わった後に「聞き取り中」の通知を出さない（案内が消えるため）', () => {
  FakeSpeechRecognition.instances = [];
  const calls = [];
  const speech = createSpeechController({
    SpeechRecognitionCtor: FakeSpeechRecognition,
    onInterim: () => calls.push('interim'),
    onFallback: () => calls.push('fallback'),
    onEnd: () => calls.push('end')
  });
  speech.start();
  FakeSpeechRecognition.instances[0].emitError('not-allowed');
  FakeSpeechRecognition.instances[0].emitEnd();
  assert.deepEqual(calls, ['fallback', 'end']);
});
