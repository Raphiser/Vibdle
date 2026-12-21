const test = require('node:test');
const assert = require('node:assert/strict');
const turns = require('../ui/turns.js');

test('a clarification commits the question only after save, without inventing a chat entry', async () => {
  const chat = { entries: [], editing: { base: 'old' } };
  const prepare = (staged) => {
    delete staged.editing;
    staged.ask = { base: '보고서 작성' };
  };
  for (const ok of [false, true]) {
    const tx = turns.submission(chat);
    assert.equal(await tx.start(async (staged) => {
      assert.equal(chat.editing.base, 'old');
      assert.equal(staged.ask.base, '보고서 작성');
      assert.deepEqual(staged.entries, []);
      return ok;
    }, prepare), ok);
    assert.equal(tx.phase, ok ? 'saved' : 'blocked');
    assert.equal(chat.ask?.base, ok ? '보고서 작성' : undefined);
    assert.deepEqual(chat.entries, []);
  }
});

test('history excludes unfinished turns including legacy records, continuation can explicitly use a suffix', () => {
  const good = { kind: 'chat', prompt: '질문', reply: '답변' };
  const bad = [
    { pending: true },
    { error: '실패' },
    { continuing: true },
    { truncated: true },
    { partialError: '연결 끊김' },
    { kind: 'agents' },
    { responseStatus: 'cancelled' },
    { responseStatus: 'failed' },
    { responseStatus: 'partial' },
    { responseStatus: 'truncated' },
  ];
  const suffix = { ...good, reply: '이어서' };
  assert.deepEqual(turns.history([good, ...bad.map((v) => ({ ...good, ...v })), suffix]), [good, suffix]);
  assert.equal(turns.status({ ...good, truncated: true }), 'truncated');
  assert.equal(turns.status({ ...good, partialError: '중지' }, true), 'cancelled');
  assert.match(turns.exportText({ ...good, partialError: '중단' }), /미완료/);
  assert.match(turns.exportText({ ...good, truncated: true }), /출력 한도/);
  assert.equal(turns.exportText(good), '답변');
});

test('a failed initial save never authorizes sending and a retry only saves the result', async () => {
  const chat = { id: 'a', entries: [] },
    entry = { prompt: '초안', pending: true };
  const calls = [];
  const tx = turns.submission(chat, entry);
  assert.equal(
    await tx.start(async (target) => {
      calls.push(target.id);
      return false;
    }),
    false
  );
  assert.equal(tx.phase, 'blocked');
  assert.deepEqual(chat.entries, []);
  const next = turns.submission(chat, entry);
  assert.equal(
    await next.start(async (target) => {
      calls.push(target.id);
      return true;
    }),
    true
  );
  assert.equal(next.phase, 'sending');
  entry.reply = '내용';
  assert.equal(await next.finish(async () => false, false), false);
  assert.equal(next.phase, 'unsaved');
  assert.equal(entry.responseStatus, 'complete');
  assert.equal(
    await next.retry(async (target) => {
      calls.push(target.id);
      return true;
    }),
    true
  );
  assert.equal(next.phase, 'saved');
  assert.deepEqual(calls, ['a', 'a', 'a']);
  assert.deepEqual(chat.entries, [entry]);
  await assert.rejects(next.start(async () => true));
});

test('interrupted and cancelled results remain available for export only', async () => {
  for (const stopped of [false, true]) {
    const chat = { id: 'b', entries: [] },
      entry = { pending: true, prompt: 'a' };
    const tx = turns.submission(chat, entry);
    await tx.start(async () => true);
    entry.reply = '미완성';
    entry.partialError = '연결 끊김';
    await tx.finish(async () => true, stopped);
    assert.equal(entry.responseStatus, stopped ? 'cancelled' : 'partial');
    assert.deepEqual(turns.history(chat.entries), []);
  }
});

test('search follows the current document version and still finds the original answer and task results', () => {
  const e = {
    prompt: '업무',
    reply: '처음',
    artifact: { number: 2, text: '검토한 최종본' },
    results: [{ reply: '별도 작업' }],
  };
  const chat = { title: '대화', entries: [e] };
  assert.match(turns.search(chat, '최종본').excerpt, /버전 2 · 검토한 최종본/);
  e.artifact = { number: 3, text: '복원된 버전' };
  assert.equal(turns.search(chat, '최종본'), null);
  assert.match(turns.search(chat, '복원된').excerpt, /버전 3/);
  for (const term of ['업무', '처음', '대화', '별도 작업']) assert.ok(turns.search(chat, term));
});

test('guided submission stages the decision against previous entries and rolls it back on conflict', async () => {
  const original = { id: 'original', entries: [], ask: { base: '첫 요청' }, preferences: { tone: '공식' } };
  const tx = turns.submission(original, { prompt: '답변', pending: true });
  const ok = await tx.start(
    async (staged) => {
      assert.equal(staged.entries.length, 1);
      assert(!staged.ask);
      return false;
    },
    (staged) => {
      assert.equal(staged.entries.length, 0);
      delete staged.ask;
      staged.preferences.tone = '편안';
    }
  );
  assert.equal(ok, false);
  assert.equal(original.ask.base, '첫 요청');
  assert.equal(original.preferences.tone, '공식');
  assert.equal(original.entries.length, 0);
});
