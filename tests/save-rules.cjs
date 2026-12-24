'use strict';
// Rules that nothing else in the suite noticed when they were removed.
// Each row has a document the rule must hold and a close one it must accept.
const test = require('node:test');
const assert = require('node:assert/strict');
const { UI, Grounding, live, issue, Engine } = require('./helpers.cjs');
const table = '| 항목 | 수량 |\n|---|---|\n| 사과 | 3개 |\n| 배 | 5개 |';
const shop = '새벽상점 소개글을 써 줘. 채소를 팔아.', shopText = '새벽상점은 신선한 채소를 파는 가게입니다.';

const report = '생산 실적 보고서를 써 줘. 가동 정지 시간이 3시간이었어.';
const script = '30초 오프닝 대본을 써 줘.', lines = ['진행자: 안녕하세요, 새벽 라디오입니다.', '진행자: 오늘 첫 곡을 소개합니다.'];
const rules = [
  ['분량 시각 표시', /분량 검수를 요청했습니다/, script, lines.join('\n'), '0:00–0:15 ' + lines[0] + '\n0:15–0:30 ' + lines[1], ['분량도 확인해 줘.']],
  ['분량 시각 범위', /마지막 종료 시점을 30초로/, script, '0:00–0:15 ' + lines[0] + '\n0:15–0:40 ' + lines[1], '0:00–0:15 ' + lines[0] + '\n0:15–0:30 ' + lines[1]],
  ['공동 순위', /수량이 다른 항목을 공동 순위로/, '판매량을 공동 순위까지 넣어 표와 요약으로 정리해 줘. 사과 12개, 배 10개, 귤 10개.',
    '| 순위 | 과일 | 판매량 |\n|---|---|---|\n| 1위 | 사과 | 12개 |\n| 공동 2위 | 배 | 10개 |\n| 공동 2위 | 귤 | 10개 |\n\n사과와 배가 공동 2위입니다.',
    '| 순위 | 과일 | 판매량 |\n|---|---|---|\n| 1위 | 사과 | 12개 |\n| 공동 2위 | 배 | 10개 |\n| 공동 2위 | 귤 | 10개 |\n\n배와 귤이 공동 2위입니다.'],
  ['문항 수', /요청한 문제 수보다/, 'OX 퀴즈 하나만 만들어 줘. 주제는 물의 상태 변화야.',
    '1. 물은 0도에서 언다. (O/X)\n정답: O\n해설: 순수한 물은 1기압에서 0도에 얼어요.\n\n2. 물은 100도에서 끓는다. (O/X)\n정답: O\n해설: 1기압에서 100도에 끓어요.',
    '1. 물은 0도에서 언다. (O/X)\n정답: O\n해설: 순수한 물은 1기압에서 0도에 얼어요.'],
  ['거절한 이야기', /요청한 이야기 본문이 없어요/, '우정을 다룬 동화를 써 줘.', '죄송합니다. 요청하신 내용은 작성할 수 없습니다.',
    '토끼 한 마리가 숲에서 길 잃은 새를 만났습니다. 토끼는 새를 둥지까지 데려다주었습니다.'],
  ['대화의 역할', /대화의 역할이 바뀌었어요/, '상담원이 배송 지연을 사과하고 주문 번호를 요청하는 대화를 써 줘.',
    '고객: 배송이 늦어 죄송합니다. 주문 번호를 알려 주세요.\n상담원: 네, 알겠습니다.', '고객: 배송이 늦어요.\n상담원: 배송이 늦어 죄송합니다. 주문 번호를 알려 주세요.'],
  ['검토 행 번호', /검토 행 ID/, shop, 'L1: ' + shopText, shopText],
  ['중복 표', /같은 표를 중복/, '재고를 표로 정리해 줘. 사과 3개, 배 5개.', table + '\n\n' + table, table],
  ['시간 범위', /시작과 마감 범위/, '9시부터 12시까지 워크숍 진행표를 만들어 줘. 인사, 실습, 정리 순서야.',
    '9:00-10:00 인사\n10:00-12:00 실습\n12:00-13:00 정리', '9:00-10:00 인사\n10:00-11:30 실습\n11:30-12:00 정리'],
  ['한 문장', /한 문장만/, '회사 소개를 한 문장으로 써 줘. 이름은 새벽상점, 채소를 팔아.', '새벽상점은 채소를 파는 가게입니다. 매일 신선합니다.', '새벽상점은 채소를 파는 가게입니다.'],
  ['글자 수 메모', /글자 수 메모/, '300자 이내로 새벽상점 소개글을 써 줘. 채소를 팔아.', shopText + '\n(공백 포함 22자)', shopText],
  ['판정 문구', /판정 문구를 섞지/, shop, '통과\n' + shopText, shopText],
  ['메일 편집 설명', /메일 뒤에 붙은 편집 설명/, '회의 일정을 알리는 메일을 써 줘. 회의는 3월 4일이야.',
    '제목: 회의 일정 안내\n\n안녕하세요. 회의는 3월 4일에 열립니다.\n\n수정 사항:\n- 문장을 다듬음', '제목: 회의 일정 안내\n\n안녕하세요. 회의는 3월 4일에 열립니다.'],
  ['안내와 체크리스트', /안내 본문을 먼저 쓰고 체크리스트/, '참가자에게 보낼 안내문과 체크리스트를 함께 써 줘. 물과 모자는 각자 준비해.',
    '- [ ] 물\n- [ ] 모자', '참가자 여러분, 물과 모자는 각자 준비해 주세요.\n\n- [ ] 물\n- [ ] 모자'],
  ['근거 없는 위치', /구체적인 위치 “가장자리”/, '전시 캡션을 써 줘. 도자기에 이름이 새겨져 있어.', '도자기의 가장자리에 새겨진 이름이 보입니다.', '도자기에 새겨진 이름이 보입니다.'],
  ['없는 기록', /기록 자체가 없다고/, '전시 캡션을 써 줘. 나무 상자이고 제작자는 알 수 없어.', '나무 상자. 제작자는 기록되어 있지 않다. 제작자 미상.', '나무 상자. 제작자는 미상이다.'],
  ['수정 과정 설명', /수정 과정을 설명하는/, shop, '직전 결과\n' + shopText, shopText],
  ['편집 지시 복사', /편집 지시가 복사/, shop, '수정할 문제: 문장이 어색함\n' + shopText, shopText],
  ['참가자 준비물', /참가자가 직접 준비할 물품/, '참가자에게 보낼 안내문과 체크리스트를 함께 써 줘. 물과 모자는 각자 준비해.',
    '이번 산책에 함께해 주셔서 감사합니다.\n\n- [ ] 물\n- [ ] 모자', '참가자 여러분, 물과 모자는 각자 준비해 주세요.\n\n- [ ] 물\n- [ ] 모자'],
];
for (const [name, message, goal, bad, good, edits] of rules) test('저장 규칙 · ' + name, () => {
  assert.match(issue(goal, bad, edits), message);
  assert.equal(issue(goal, good, edits), '');
});

// Wording alone cannot settle these. The reviewer and the user are told what
// to check, and the document can still be saved.
const doubts = [
  ['막연한 조치', /대조할 기록과 점검 방법/, report, '정지 시간은 3시간입니다.\n\n후속 조치: 원인 확인 후 개선', '정지 시간은 3시간입니다.\n\n후속 조치: 정비 기록을 대조해 정지 원인을 분류합니다.'],
  ['향후 약속', /약속/, '회의 장소가 아직 미정이라고 알리는 문자를 써 줘.', '회의 장소는 아직 미정입니다. 확인되는 대로 다시 정리하겠습니다.', '회의 장소는 아직 미정입니다.'],
  ['추정한 원인', /원인으로 제시한 내용/, '생산 지연을 알리는 메일을 써 줘.', '생산이 늦어졌습니다. 담당자 교체 때문입니다.', '생산이 늦어졌습니다.'],
  ['오전·오후 추측', /오후 3시/, '회의가 3시에 있다고 메일을 써 줘.', '회의는 오후 3시에 있습니다.', '회의는 3시에 있습니다.'],
];
for (const [name, message, goal, bad, good, edits] of doubts) test('확인 요청 · ' + name, () => {
  assert.equal(issue(goal, bad, edits), '');
  assert.match(UI.reviewDoubt(live(goal, edits), bad), message);
  assert.equal(UI.reviewDoubt(live(goal, edits), good), '');
});

test('저장 규칙 · 첫말과 끝말, 전체 글자 수', () => {
  const problems = (rule, text) => Engine.problems([rule], text).join();
  assert.match(problems(['prefix', '안녕하세요'], '반갑습니다'), /첫 부분을/);
  assert.equal(problems(['prefix', '안녕하세요'], '안녕하세요. 반갑습니다'), '');
  assert.match(problems(['suffix', '감사합니다'], '안녕하세요'), /끝 부분을/);
  assert.equal(problems(['suffix', '감사합니다'], '안녕하세요. 감사합니다'), '');
  assert.match(problems(['maxChars', 5], '여섯글자예요'), /5자 이내/);
  assert.equal(problems(['maxChars', 6], '여섯글자예요'), '');
});

test('저장 규칙 · 초대한 대상', () => {
  const goal = '학부모 모임 초대장을 써 줘. 장소는 강당, 시간은 오후 2시야.';
  const text = who => who + ' 모임에 초대합니다.\n\n장소: 강당\n시간: 오후 2시';
  assert.match(Grounding.issue({ goal }, text('졸업생')), /초대한 대상을 원문과 동일하게/);
  assert.notEqual(issue(goal, text('졸업생')), '');
  assert.equal(issue(goal, text('학부모')), '');
});

test('저장 규칙 · 비교표에서 빠진 수치', () => {
  const extra = { source: '생산량은 100개에서 120개로 늘었다.', changes: [{ label: '생산량', before: 100, after: 120, delta: 20, unit: '개' }] };
  const goal = '첨부 자료를 비교표로 정리해 줘.';
  const rows = row => '| 항목 | 이전 | 이후 | 증감 |\n|---|---|---|---|\n' + row;
  assert.equal(issue(goal, rows('| 생산량 | 100개 | 120개 | +20개 |'), [], extra), '');
  assert.match(issue(goal, rows('| 생산량 | 확인 | 확인 | 확인 |'), [], extra), /누락된 수치와 단위를 기존 비교표에 복원하세요\. 생산량 100 → 120 \(\+20개\)/);
});

test('저장한 문서를 다시 열 때 대화와 근거를 확인한다', () => {
  const entry = { kind: 'work', prompt: shop, reply: shopText, criteria: ['채소를 판다', '이름을 적는다'], finalCheck: { ok: true, evidence: [shopText, shopText] } };
  const check = (e, entries = [e]) => UI.localReviewIssue({ entries }, e);
  assert.equal(check(entry), '');
  assert.match(check({ ...entry, finalCheck: { ok: true, evidence: [shopText] } }), /근거와 조건의 수가 달라요/);
  assert.match(check(entry, []), /검토한 대화를 찾을 수 없어요/);
  assert.match(check({ ...entry, error: '연결 끊김' }), /완료된 답변만/);
  assert.match(UI.readableReason('판정을 구분하지 못했어요.'), /문서에 문제가 있다는 뜻은 아니에요/);
});
