'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Grounding = require('../ui/grounding.js');
const Office = require('../ui/office.js');

test('관측한 증감, 인과관계 유보, 원인 단정은 각각 따로 검사한다', () => {
  const ctx = { goal: '월간 변화 분석', source: '항목,전월,당월\n생산량,400,290\n수요,190,250' };
  for (const text of [
    '주요 변화는 생산 감소 및 수요 증가입니다.',
    '수요 증가가 원인이라고 볼 수 없습니다.',
    '생산 감소와의 인과관계는 확인할 수 없습니다.',
    '설비 이상이 원인인지 확인이 필요합니다.',
  ])
    assert.equal(Grounding.issue(ctx, text), '', text);
  for (const text of [
    '설비 고장이 원인입니다.',
    '생산 감소의 원인은 설비 고장입니다.',
    '원인은 확인되지 않았습니다. 자재 부족으로 인한 지연입니다.',
    '수요 증가 때문에 생산이 중단되었습니다.',
  ])
    assert.match(Grounding.issue(ctx, text), /원인/, text);
});

test('미정 정보에 임의로 약속을 붙이지 않고 취소된 약속을 되살리지 않는다', () => {
  const goal = '일정은 아직 미정이야. 참석자에게 줄 초대장을 써 줘.';
  const claim = '정해지는 대로 다시 연락드릴게요.';
  assert.match(Grounding.issue({ goal, choices: [claim] }, claim), /약속/);
  assert.equal(Grounding.issue({ goal }, '일정은 미정입니다. 참석 가능 여부를 알려 주세요.'), '');
  const source = '확정되면 연락하기로 했어.';
  assert.equal(Grounding.issue({ goal, source }, claim), '');
  assert.match(Grounding.issue({ goal, source, edits: ['연락하겠다는 약속은 빼 줘.'] }, claim), /약속/);
  const role = { goal: '상담 대화 예시를 써 줘. 교환은 약속하지 말아 줘.' };
  assert.match(Grounding.issue(role, '교환해 드리겠습니다.'), /약속/);
  assert.equal(Grounding.issue(role, '교환 여부를 확인해 드리겠습니다.'), '');
});

test('공지를 작성한다는 요청은 다음 주 지정이나 별도 발송 약속의 근거가 아니다', () => {
  const goal = '수요일에 점검이 있어. 공지문을 작성해 줘.';
  const promise = '점검 결과는 추후 공지됩니다.';
  assert.match(Grounding.issue({goal, choices: [promise]}, promise), /약속/);
  assert.match(Grounding.issue({goal}, '자료는 따로 발송합니다.'), /약속/);
  const source = '점검 결과는 추후 공지 예정입니다.';
  assert.equal(Grounding.issue({goal,source}, promise), '');
  assert.match(Grounding.issue({goal,source,edits: ['공지 약속을 빼 줘.']}, promise), /약속/);
  assert.equal(Grounding.issue({goal,edits: ['결과는 별도로 공지됩니다.']}, promise), '');
  const draft = '다음 주 수요일에 점검합니다.';
  assert.match(Grounding.issue({goal}, draft), /날짜/);
  assert.match(Grounding.issue({goal,source: '다음 주 금요일에 재점검 예정.'}, draft), /날짜/);
  assert.equal(Grounding.issue({goal,edits: ['다음주 수요일이야.']}, draft), '');
  assert.equal(Grounding.issue({goal: '새 일정표를 작성해 줘.'}, draft), '');
});

test('엇갈리는 시각에 임의로 오전이나 오후를 붙이거나 한 시각을 확정하지 않는다', () => {
  const goal = '시작 시각이 문자에는 6시, 문서에는 8시야. 어느 쪽도 확정하지 말고 문의 메일을 써 줘.';
  const ctx = { goal };
  const draft = '문자에는 6시, 문서에는 8시로 적혀 있습니다. 몇 시에 시작하나요?';
  assert.equal(Grounding.issue(ctx, draft), '');
  assert.match(Grounding.issue(ctx, draft.replace('6시', '오전 6시')), /시각/);
  assert.match(Grounding.issue(ctx, draft.replace('8시', '오후 8시')), /시각/);
  assert.match(Grounding.issue(ctx, draft + ' 8시로 확정되었습니다.'), /확정/);
  assert.equal(Grounding.issue(ctx, draft + ' 8시로 확정된 것이 맞나요?'), '');
});

test('영업일과 일반 날짜, 기한의 종류와 실제 수치를 구분한다', () => {
  const ctx = { goal: '접수 후 영업일 기준 4일 안에 처리된다는 안내문 작성' };
  assert.equal(Grounding.issue(ctx, '접수 후 4영업일 이내에 처리됩니다.'), '');
  assert.match(Grounding.issue(ctx, '접수 후 4일 이내에 처리됩니다.'), /소요/);
  assert.match(Grounding.issue(ctx, '접수 후 영업일 기준 5일 이내에 처리됩니다.'), /소요/);
  assert.match(Grounding.issue(ctx, '처리 기간은 4주입니다.'), /소요/);
});

test('날짜를 소요 기간으로 바꾸지 않으며 작업별 날짜와 담당자 미상을 보존한다', () => {
  const ctx = { goal: '세척은 12일, 포장은 14일이야. 담당자가 아직 미정이야. 작업표로 정리해 줘.' };
  const table = '|업무|담당자|날짜|\n|---|---|---|\n|포장||14일|\n|세척|미배정|12일|';
  const check = (t, c = ctx) => Office.assignmentIssue(c, t);
  assert.equal(check(table), '');
  assert.match(check(table.replace('날짜', '기간')), /소요 기간/);
  assert.match(check(table.replace('날짜', '소요 일수').replaceAll('일|', '|')), /소요 기간/);
  assert.match(check(table.replace('14일', '12일')), /14일/);
  assert.match(check(table.replace('미배정', '윤호')), /담당자/);
  assert.equal(check(table.replace('날짜', '기간'), { goal: '세척은 12일, 포장은 14일 소요돼. 표로 정리해 줘.' }), '');
  assert.equal(check(table.replace('미배정', '윤호'), { ...ctx, edits: ['세척 담당자는 윤호로 정했어.'] }), '');
  assert.match(check('| 기간(일) |', { goal: '18일에 실행' }), /소요 기간/);
});

test('정정한 날짜는 같은 작업에만 적용하며 과거 순서를 강제하지 않는다', () => {
  const ctx = {
    goal: '수리 기록을 날짜순으로 정리해 줘. 18일에 전구 교체, 13일에 냉각기 점검을 했어.',
    edits: ['전구 교체일을 10일로 정정해 줘.'],
  };
  const draft = '10일: 전구 교체\n13일: 냉각기 점검';
  assert.equal(Office.assignmentIssue(ctx, draft), '');
  assert.match(Office.assignmentIssue(ctx, draft.replace('10일', '18일')), /10일/);
  assert.match(Office.assignmentIssue(ctx, draft.replace('13일', '10일')), /13일/);
});

test('사람과 요일은 칸이 떨어져도 같은 행에서 대조한다', () => {
  const ctx = { goal: '화요일 유나, 목요일 다빈, 토요일 소희가 순찰하는 순서표를 작성해 줘.' };
  const draft = '|담당|요일|\n|---|---|\n|유나|화요일|\n|소희|토요일|\n|다빈|목요일|';
  assert.equal(Office.assignmentIssue(ctx, draft), '');
  assert.match(Office.assignmentIssue(ctx, draft.replace('소희', '다빈')), /담당|요일/);
  assert.match(Office.assignmentIssue(ctx, draft.replace('화요일', '토요일')), /담당|요일/);
});

test('단위가 셀로 옮겨지거나 증감량과 비율이 한 칸에 있어도 지표별로 검산한다', () => {
  const source = '부서,전월 접수(건),이번 달 접수(건),전월 대기(분),이번 달 대기(분)\n동부,"1,300","1,040",40,42';
  const draft =
    '|부서|전월 접수|이번 달 접수|증감|전월 대기|이번 달 대기|대기 증감|\n' +
    '|---|---|---|---|---|---|---|\n|동부|1,300건|1,040건|-260건(-20%)|40분|42분|+2분(+5%)|';
  const check = (t) => Office.comparisons(t, source);
  assert.deepEqual(
    check(draft).map((r) => [r.value, r.verified]),
    [
      ['-20%', true],
      ['+5%', true],
    ]
  );
  assert.match(check(draft.replace('42분', '41분'))[1].issue, /원자료/);
  assert.match(check(draft.replace('40분', '40건'))[1].issue, /단위/);
  assert.match(check(draft.replace('-260건', '+260건'))[0].issue, /증감량/);
  assert.match(check(draft.replace('+5%', '+8%'))[1].issue, /증감률/);
  assert(!check(draft.replaceAll('접수', '발송'))[0].verified);
});

test('동일한 단가가 명시된 합계는 직접 정정한 인원으로 계산한다', () => {
  const goal = '회원 9명, 방문객 3명 각각 참가비가 1500원이야. 총액을 계산해 줘.';
  const ctx = { goal, edits: ['방문객은 4명으로 정정해 줘.'], choices: ['회원 7명 적용'] };
  const draft = '회원 9명과 방문객 4명, 총액은 19,500원입니다.';
  assert.equal(Grounding.issue(ctx, draft), '');
  assert.match(Grounding.issue(ctx, draft.replace('19,500', '18,000')), /19500/);
  assert.match(Grounding.issue(ctx, draft.replace('4명', '3명')), /4명/);
  assert.equal(Grounding.issue({ goal: goal + ' 방문객에게는 할인을 적용해.' }, '총액 17,000원'), '');
});

test('같은 항목이어도 서로 다른 업무와 일자를 담당자 행에 맞춘다', () => {
  const ctx = {
    goal: '회의 메모에서 담당자와 기한을 표로 정리해 줘.',
    source: '태연은 6일까지 서류 검토, 경수는 16일까지 서류 발송.',
  };
  const draft = '|업무|담당|기한|\n|---|---|---|\n|서류 발송|경수|16일|\n|서류 검토|태연|6일|';
  assert.deepEqual(
    Office.assignments(ctx, draft).map(({ ok }) => ok),
    [true, true]
  );
  assert.match(Office.assignmentIssue(ctx, draft.replace('|태연|6일', '|태연|16일')), /태연 · 6일/);
  assert.match(Office.assignmentIssue(ctx, draft.replace('경수', '태연')), /경수 · 16일/);
  assert.equal(
    Office.assignmentIssue({ ...ctx, source: undefined, choices: [ctx.source] }, draft.replace('경수', '태연')),
    ''
  );
});

test('원본을 모두 한 번씩 반영한 표에서만 두 기간의 합계도 원자료와 대조한다', () => {
  const source = '영업소,전월 주문(건),금월 주문(건)\n서부,20,30\n중부,40,60';
  const draft =
    '|영업소|전월 주문(건)|금월 주문(건)|증감률|\n|---|---|---|---|\n|중부|40|60|+50%|\n|서부|20|30|+50%|\n|합계|60|90|+50%|';
  const total = (t) => Office.comparisons(t, source).at(-1);
  assert(total(draft).calculatedTotal);
  const altered = draft.replace('60|90', '80|120');
  assert.match(total(altered).issue, /원자료 합계/);
  for (const incomplete of [altered.replace('|중부|40|60|+50%|\n', ''), altered.replace('서부', '중부')]) {
    assert(!total(incomplete).verified);
    assert(!total(incomplete).issue);
  }
});

test('조사로 끝나는 것처럼 보이는 단어와 총원 중복을 구분한다', () => {
  const ctx = {
    goal: '길잡이 8명, 손님 3명 각각 3000원이야. 총액을 계산해 줘.',
    edits: ['길잡이는 9명으로 정정해 줘.'],
  };
  assert.match(Grounding.issue(ctx, '길잡이 8명과 손님 3명, 총액 36,000원'), /9명/);
  assert.equal(Grounding.issue({ goal: '길잡이 9명, 손님 3명, 총 12명 각각 3000원씩 총액 계산' }, '총액 36,000원'), '');
});
