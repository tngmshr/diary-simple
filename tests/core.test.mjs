import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendSpokenText,
  buildDiaryList,
  buildHash,
  createSaveQueue,
  createSpeechResultProcessor,
  formatDateKey,
  formatDisplayDate,
  getAdjacentDates,
  getWeekdayJa,
  groupDiaryListByYear,
  paginateItems,
  parseDateKey,
  parseHash
} from '../js/core.js';

test('日付: 現地時刻で0時前後と年またぎを正しく扱う', () => {
  const beforeMidnight = new Date(2026, 11, 31, 23, 59, 59, 999);
  const atMidnight = new Date(2027, 0, 1, 0, 0, 0, 0);
  const justAfterMidnight = new Date(2027, 0, 1, 0, 0, 1, 0);

  assert.equal(formatDateKey(beforeMidnight), '2026-12-31');
  assert.equal(formatDateKey(atMidnight), '2027-01-01');
  assert.equal(formatDateKey(justAfterMidnight), '2027-01-01');
});

test('日付: 曜日・表示形式・うるう年・不正日付を正しく扱う', () => {
  assert.equal(getWeekdayJa('2027-01-01'), '金');
  assert.equal(getWeekdayJa('2026-12-31'), '木');
  assert.equal(formatDisplayDate('2027-01-01'), '1月1日（金）');
  assert.equal(formatDisplayDate('2027-01-01', { includeYear: true }), '2027年1月1日（金）');

  assert.ok(parseDateKey('2024-02-29') instanceof Date);
  assert.equal(parseDateKey('2026-02-29'), null);
  assert.equal(parseDateKey('2026-02-30'), null);
  assert.equal(parseDateKey('2026-13-01'), null);
  assert.equal(parseDateKey('2026-1-1'), null);
  assert.equal(getWeekdayJa('2026-02-30'), '');
});

test('一覧: 新しい順に並び、本文も有効な写真も無い日を除外する', () => {
  const entries = [
    { id: '2026-12-30', text: '年末の買い物' },
    { id: '2026-12-31', text: '   \n\t ' },
    { id: '2027-01-01', text: '明けましておめでとう' },
    { id: '2026-12-28', text: '' }
  ];
  const photos = [
    { id: 'p1', date: '2026-12-28', removedAt: null },
    { id: 'p2', date: '2026-12-31', removedAt: '2026-12-31T12:00:00.000Z' },
    { id: 'p3', date: '2027-01-01', removedAt: null }
  ];

  const list = buildDiaryList(entries, photos);
  assert.deepEqual(
    list.map(item => item.date),
    ['2027-01-01', '2026-12-30', '2026-12-28']
  );
  assert.equal(list[0].hasPhotos, true);
  assert.equal(list[0].photoCount, 1);
  assert.equal(list[1].hasPhotos, false);
  assert.equal(list[2].preview, '');
  assert.equal(list[2].photoCount, 1);

  const groups = groupDiaryListByYear(list);
  assert.deepEqual(
    groups.map(group => ({ year: group.year, dates: group.items.map(item => item.date) })),
    [
      { year: 2027, dates: ['2027-01-01'] },
      { year: 2026, dates: ['2026-12-30', '2026-12-28'] }
    ]
  );
});

test('一覧: 30件ずつのページ分け', () => {
  const items = Array.from({ length: 65 }, (_, i) => ({ date: `2026-01-${String(i).padStart(2, '0')}` }));
  const page1 = paginateItems(items, 30);
  assert.equal(page1.visible.length, 30);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.remaining, 35);

  const page3 = paginateItems(items, 90);
  assert.equal(page3.visible.length, 65);
  assert.equal(page3.hasMore, false);
  assert.equal(page3.remaining, 0);
});

test('前の日・次の日: 日記がある日だけへ移る', () => {
  const datesDesc = ['2027-01-05', '2027-01-01', '2026-12-30'];

  assert.deepEqual(getAdjacentDates(datesDesc, '2027-01-05'), {
    prevDate: '2027-01-01',
    nextDate: null
  });
  assert.deepEqual(getAdjacentDates(datesDesc, '2027-01-01'), {
    prevDate: '2026-12-30',
    nextDate: '2027-01-05'
  });
  assert.deepEqual(getAdjacentDates(datesDesc, '2026-12-30'), {
    prevDate: null,
    nextDate: '2027-01-01'
  });
  assert.deepEqual(getAdjacentDates(datesDesc, '2027-01-03'), {
    prevDate: '2027-01-01',
    nextDate: '2027-01-05'
  });
});

test('声の入力: resultIndex と Android の重複確定を防ぎ、途中結果を分離する', () => {
  const processor = createSpeechResultProcessor();

  const interimEvent = {
    resultIndex: 0,
    results: [Object.assign([{ transcript: 'きょうは' }], { isFinal: false })]
  };
  assert.deepEqual(processor.process(interimEvent), {
    finalText: '',
    interimText: 'きょうは'
  });

  const finalEvent1 = {
    resultIndex: 0,
    results: [Object.assign([{ transcript: '今日は晴れです' }], { isFinal: true })]
  };
  assert.deepEqual(processor.process(finalEvent1), {
    finalText: '今日は晴れです',
    interimText: ''
  });

  // 同じ resultIndex で再び確定が届いても足さない
  assert.deepEqual(processor.process(finalEvent1), {
    finalText: '',
    interimText: ''
  });

  // Android のように別 index で同じ確定文が重複送信されても足さない
  const duplicateAndroidEvent = {
    resultIndex: 1,
    results: [
      Object.assign([{ transcript: '今日は晴れです' }], { isFinal: true }),
      Object.assign([{ transcript: '今日は晴れです' }], { isFinal: true })
    ]
  };
  assert.deepEqual(processor.process(duplicateAndroidEvent), {
    finalText: '',
    interimText: ''
  });

  // 新しい発話の確定結果は足される
  const nextEvent = {
    resultIndex: 2,
    results: [
      Object.assign([{ transcript: '今日は晴れです' }], { isFinal: true }),
      Object.assign([{ transcript: '今日は晴れです' }], { isFinal: true }),
      Object.assign([{ transcript: '散歩しました' }], { isFinal: true })
    ]
  };
  assert.deepEqual(processor.process(nextEvent), {
    finalText: '散歩しました',
    interimText: ''
  });

  assert.equal(appendSpokenText('', 'おはよう'), 'おはよう');
  assert.equal(appendSpokenText('朝ごはん', 'おみそ汁'), '朝ごはん\nおみそ汁');
  assert.equal(appendSpokenText('朝ごはん\n', 'おみそ汁'), '朝ごはん\nおみそ汁');
});

test('保存の直列化: 遅い保存の後に新しい保存が必ず残る', async () => {
  let savedText = '';
  let active = 0;
  let maxActive = 0;
  const order = [];

  const queue = createSaveQueue(async ({ text, delayMs, shouldFail = false }) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push(`start:${text}`);
    await new Promise(resolve => setTimeout(resolve, delayMs));
    active -= 1;
    order.push(`end:${text}`);
    if (shouldFail) {
      throw new Error('模擬エラー');
    }
    savedText = text;
  });

  const p1 = queue.enqueue({ text: '古い内容', delayMs: 60 });
  const p2 = queue.enqueue({ text: '途中の失敗', delayMs: 10, shouldFail: true });
  const p3 = queue.enqueue({ text: '新しい内容', delayMs: 5 });

  await p1;
  await assert.rejects(p2, /模擬エラー/);
  await p3;
  await queue.whenIdle();

  assert.equal(maxActive, 1);
  assert.equal(savedText, '新しい内容');
  assert.equal(queue.getPendingCount(), 0);
  assert.deepEqual(order, [
    'start:古い内容',
    'end:古い内容',
    'start:途中の失敗',
    'end:途中の失敗',
    'start:新しい内容',
    'end:新しい内容'
  ]);
});

test('ハッシュルーティング: 生成と解析が一致する', () => {
  assert.deepEqual(parseHash(''), { name: 'home' });
  assert.deepEqual(parseHash('#/'), { name: 'home' });
  assert.deepEqual(parseHash('#/list'), { name: 'list' });
  assert.deepEqual(parseHash('#/write/2027-01-01'), { name: 'write', date: '2027-01-01' });
  assert.deepEqual(parseHash('#/done/2027-01-01'), { name: 'done', date: '2027-01-01' });
  assert.deepEqual(parseHash('#/read/2026-12-31'), { name: 'read', date: '2026-12-31' });
  assert.deepEqual(parseHash('#/write/2026-02-30'), { name: 'home' });

  assert.equal(buildHash({ name: 'home' }), '#/');
  assert.equal(buildHash({ name: 'list' }), '#/list');
  assert.equal(buildHash({ name: 'write', date: '2027-01-01' }), '#/write/2027-01-01');
  assert.equal(buildHash({ name: 'done', date: '2027-01-01' }), '#/done/2027-01-01');
  assert.equal(buildHash({ name: 'read', date: '2026-12-31' }), '#/read/2026-12-31');
});
