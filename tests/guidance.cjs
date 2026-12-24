'use strict';

// Which next step a failed request offers first, and which tasks run again.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { UI } = require('./helpers.cjs');
const run = (code) => vm.runInContext(code, UI);
run("var status = { profile: 'local' }; var element = () => ({}); var attachedFiles = () => []; var selectedTools = () => [];");
const first = (entry, profile = 'local') => {
  UI.status = { profile };
  return Array.from(run('failureActions')(entry));
};

test('오류의 원인을 고칠 수 있는 일을 먼저 추천한다', () => {
  for (const [kind, local, api = local] of [
    ['empty', '다른 모델 선택'], ['request', '다른 모델 선택'], ['credit', '다른 모델 선택'],
    ['server', '다시 시도'], ['rate', '다시 시도'], ['busy', '다시 시도'], ['timeout', '다시 시도'], ['approval', '다시 시도'],
    ['auth', '연결 설정', 'API 키 바꾸기'], ['settings', '연결 설정'], ['context', '질문 수정'], ['tool', '질문 수정'],
    ['refused', '연결 확인'], ['dns', '연결 확인'], ['tls', '연결 확인'], ['connection', '연결 확인'],
  ]) {
    assert.equal(first({ error: '오류', errorKind: kind })[0], local, kind);
    assert.equal(first({ error: '오류', errorKind: kind }, 'openrouter')[0], api, kind + ' · API');
  }
  assert.ok(first({ error: '오류', errorKind: 'server' }).includes('담당자에게 전달할 오류 복사'));
});

test('종류가 없는 이전 기록은 문구로 원인을 찾는다', () => {
  for (const [error, action] of [
    ['HTTP 401 응답', '연결 설정'], ['HTTP 429 응답', '다시 시도'], ['HTTP 404 응답', '다른 모델 선택'], ['HTTP 503 응답', '다시 시도'],
    ['모델 서버 연결 실패', '연결 확인'], ['문맥 한도를 넘었습니다', '질문 수정'],
    ['답변이 비어 있거나 도구 파서 설정을 확인해야 합니다.', '다른 모델 선택'],
  ]) assert.equal(first({ error })[0], action, error);
  assert.deepEqual(first({ error: 'x', responseStatus: 'cancelled' }), ['다시 시도', '질문 수정']);
});

test('답변이 없는 작업만 다시 실행 대상으로 고른다', () => {
  const entry = {
    kind: 'agents', tasks: ['가', '나', '다', '라'],
    results: [{ reply: '끝' }, { error: '실패' }, { reply: '잘린 답', truncated: true }],
  };
  assert.deepEqual(Array.from(run('failedTasks')(entry)), ['나', '라']);
  assert.equal(run('followUp')(entry).options[0], '실패한 작업만 다시 실행');
  entry.results = entry.tasks.map(() => ({ reply: '끝' }));
  assert.ok(!run('followUp')(entry).options.includes('실패한 작업만 다시 실행'));
});
