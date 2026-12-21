const test = require('node:test');
const assert = require('node:assert/strict');
const turns = require('../ui/turns.js');
const fs = require('node:fs');
const vm = require('node:vm');

test('대화 내보내기는 AI가 작성한 답변에만 생성 표시를 한 번씩 남기고 원문을 유지한다', () => {
  const entries = [
    { kind: 'template', prompt: '양식 요청', reply: '빈 양식' },
    { kind: 'personal', prompt: '기록 찾기', reply: '일정 없음' },
    { kind: 'chat', prompt: '연결 실패', error: '연결을 확인하세요' },
    { kind: 'chat', prompt: '응답 중단', reply: '일부만', truncated: true },
    { kind: 'work', prompt: '수정', reply: '초안', artifact: { text: '{"완료":true}', number: 2 } },
    { kind: 'agents', prompt: '분할', results: [{ error: '실패' }, { reply: '작업 결과' }] },
    { kind: 'agents', prompt: '취소', results: [{ error: '실패' }] },
    { kind: 'chat', prompt: '진행 중', reply: '미저장', pending: true },
  ];
  const before = structuredClone(entries);
  const confirmations = [];
  const context = { Turns: turns, activeChat: () => ({ entries }), confirm: (message) => confirmations.push(message) };
  vm.runInNewContext(fs.readFileSync('ui/answers.js', 'utf8'), context);
  const downloads = [];
  context.downloadText = (_, content) => downloads.push(content);
  context.exportConversation();
  context.exportConversation();
  const [text, repeated] = downloads;
  assert.equal(repeated, text);
  assert.match(confirmations[0], /생성형 AI/);
  assert.equal((text.match(/## 답변 · AI 생성/g) || []).length, 3);
  assert.match(text, /## 답변\n\n빈 양식/);
  assert.match(text, /## 답변\n\n일정 없음/);
  assert.match(text, /## 답변 · AI 생성\n\n> 미완료 · 출력 한도 도달\n\n일부만/);
  assert.match(text, /## 답변 · AI 생성\n\n초안\n\n## 결과물\n\n\{"완료":true\}/);
  assert.match(text, /분할\n\n## 답변 · AI 생성[^#]*작업 결과/);
  assert.doesNotMatch(text, /미저장/);
  assert.deepEqual(entries, before);
  entries.splice(3);
  context.exportConversation();
  assert.doesNotMatch(confirmations.at(-1), /생성형 AI/);
  assert.doesNotMatch(downloads.at(-1), /AI 생성/);
});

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
