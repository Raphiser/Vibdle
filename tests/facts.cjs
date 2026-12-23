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

const storyVm = require('node:vm');
const storyUI = storyVm.createContext({});
for (const f of ['turns', 'task-engine', 'office', 'grounding', 'artifacts', 'guidance', 'quality'])
  storyVm.runInContext(require('node:fs').readFileSync('ui/' + f + '.js', 'utf8'), storyUI);

test('그림책은 반복 설정과 본문 언어를 유지하고 검토 메모를 제외한다', () => {
  const c = { goal: '밤마다 초롱을 켜는 사슴과 다람쥐가 나오는 그림책을 써 줘.' };
  const ok = 'Scene 1: 매일 밤 사슴이 초롱을 켜면 다람쥐가 찾아왔어요.';
  const mixed = '1. A deer holds a lantern.\n' + ok;
  assert.match(storyUI.reviewDoubt(c, '오늘 밤 사슴이 초롱을 켰어요.'), /밤마다/);
  assert.match(storyUI.selectedEditIssue({...c,choices:['edit scene one']}, mixed), /한국어/);
  assert.match(storyUI.selectedEditIssue(c, ok + '\n이 장면들은 조건 충족을 위해 작성되었다.'), /편집/);
  assert.ok(!storyUI.selectedEditIssue(c, ok + '\n“Can you see the light?”'));
  assert.ok(!storyUI.selectedEditIssue({...c, edits:['첫 장면은 영어로 써 줘.']}, mixed));
  assert.ok(!storyUI.selectedEditIssue({...c, edits:['전부 영어로 써 줘.']}, 'Every night a deer lights a lantern.'));
  assert.ok(!storyUI.selectedEditIssue(c, '밤이 찾아올 때마다 사슴은 초롱을 켰어요.'));
  assert.ok(!storyUI.selectedEditIssue({...c, edits:['이번 한 번만 켜는 걸로 바꿔.']}, '오늘만 초롱을 켰어요.'));
});

test('거절 문장은 이름만 바꾸는 작업의 원문으로 쓸 수 없다', () => {
  const goal = '여우 두리가 산에 가는 동화를 써 줘.';
  const before = '해당 요청은 여우 두리의 이야기에 대한 직접적인 산출물을 생성하지 않습니다.';
  const edit = '주인공 이름만 누리로 바꿔 줘.';
  const context = storyUI.reviewContext({entries:[{prompt:goal,reply:before},{continuesTask:true,prompt:edit,reply:before.replace('두리','누리')}]});
  assert.match(storyUI.reviewIssue(context,before.replace('두리','누리')), /원문/);
  assert.equal(storyUI.refusedStory(goal, '“요청한 이야기를 작성할 수 없습니다.” 두리가 말했어요.'), false);
  assert.equal(storyUI.refusedStory(goal, 'I cannot find my shoes, said the fox.'), false);
});

test('제목 수정 선택은 직전 문구와 비교하지만 유지 선택은 재작성을 강제하지 않는다', async () => {
  const goal = '여행 노트 제목 두 개를 써 줘.';
  const before = '푸른 들판\n푸른 언덕';
  for (const label of ['제목 수정','제목 유지']) {
    const c = storyUI.reviewContext({entries:[{prompt:goal,reply:before},{prompt:label,decision:{operation:'edit',label},reply:before}]});
    const issue = storyUI.selectedEditIssue(c, before);
    if (label === '제목 수정') {
      assert.match(issue,/제목/);
      c.criteria = ['제목 두 개'];
      const verdict = await storyUI.evaluateReview(c,before,{local:true, request:()=>'{"status":"PASS","evidence":["L1,L2"]}'});
      assert.equal(verdict.ok,false);
    }
    else assert.ok(!issue);
    assert.ok(!storyUI.selectedEditIssue(c,'푸른 들판\n새벽 언덕'));
  }
});

test('제목의 단어 배치나 표현을 다듬는 선택은 확인과 다르다',()=>{
  const goal='독서 노트 제목 두 개를 써 줘.',before='여름의 책장\n겨울의 책장';
  for (const [label,editing] of [['단어 배치 조정 및 표현 정제',true],['제목 표현 다듬기',true],['단어 배치 확인',false],['표현 수정 여부 검토',false],['배치 그대로 유지',false]]){
    const c=storyUI.reviewContext({entries:[{prompt:goal,reply:before},{prompt:label,decision:{operation:'edit',label},reply:before}]});
    assert.equal(!!storyUI.selectedEditIssue(c,before),editing,label);
    assert.ok(!storyUI.selectedEditIssue(c,'여름의 책장\n겨울 서재'));
  }
});

test('매 장면의 끝에 반복된 설정 설명과 요청된 후렴을 구분한다',()=>{
  const goal='밤마다 초롱을 켜는 사슴이 나오는 그림책을 세 장면으로 써 줘.';
  const clause='밤이 반복되는 밤마다 이 일을 반복한다.';
  const text=['산으로 간다.','촛불을 켠다.','아침을 기다린다.'].map((s,i)=>'**Scene '+(i+1)+'**\n'+s+' '+clause).join('\n\n');
  assert.match(storyUI.selectedEditIssue({goal},text),/반복/);
  assert.ok(!storyUI.selectedEditIssue({goal:goal+' 매 장면에 같은 후렴을 넣어 줘.'},text));
  assert.ok(!storyUI.selectedEditIssue({goal},text.replace(clause,'')));
});

// Each rule below pairs ordinary documents that must be saved with real
// errors that must stay blocked, even when the review model answers PASS.
const live = (goal, edits = [], extra = {}) => {
  const Engine = storyVm.runInContext('TaskEngine', storyUI);
  const task = Engine.reduce(null, { goal });
  task.edits.push(...edits);
  Engine.apply(task, null, [], '');
  return { goal, edits, rules: task.rules, choices: [], requests: edits, ...extra };
};
async function saves(goal, draft, edits, extra, line = 'L1') {
  const context = live(goal, edits, extra);
  assert.equal(storyUI.reviewIssue(context, draft) || '', '', goal + ' → ' + draft);
  const result = await storyUI.evaluateReview({ ...context, criteria: ['요청 충족'] }, draft, {
    local: true, simpleWriting: true, request: () => '{"status":"PASS","evidence":["' + line + '"]}',
  });
  assert.equal(result.ok, true, result.reason);
}
const blocks = (goal, draft, reason, edits, extra) =>
  assert.match(storyUI.reviewIssue(live(goal, edits, extra), draft) || '', reason, goal + ' → ' + draft);

test('자동화와 운동화는 동화로 보지 않는다', async () => {
  const english = '소개합니다.\nRun the daily report flow.\n매일 정리합니다.';
  await saves('사내 업무 자동화 도구 소개 자료를 써 줘.', english);
  await saves('저녁마다 달리는 사람을 위한 운동화 소개 문구를 써 줘.', '가볍고 편안한 러닝화입니다.');
  for (const kind of ['동화', '전래동화', '창작동화', '그림책', '동화책'])
    blocks('토끼가 나오는 ' + kind + '를 써 줘.', '토끼가 걸었어요.\nThe rabbit walked along the river.', /영어/);
});

test('언어명 금지는 부사나 표기 표현이 있어도 적용한다', () => {
  const Engine = storyVm.runInContext('TaskEngine', storyUI);
  const ask = '‘문을 열어 주세요’를 영어와 스페인어로 번역해. ';
  const draft = 'English: Please open the door.\nSpanish: Abra la puerta, por favor.';
  for (const ban of ['언어 이름은 따로 붙이지 마.', '언어 이름은 절대 쓰지 마.', '언어명은 표기하지 마.',
    '언어 이름은 앞에 넣지 마.', '언어명은 번역문 앞에 절대로 적지 말아 줘.', '언어명은 생략해 줘.', '언어 이름을 적을 필요는 없어.']) {
    assert.equal(Engine.omitLanguageLabels(ask + ban), true, ban);
    blocks(ask + ban, draft, /언어 이름/);
  }
  for (const keep of ['언어명은 쓰고 번호는 쓰지 마.', '언어 이름은 빼먹지 마.', '언어명은 생략하지 마.',
    '언어명은 앞에 쓰고 번호는 붙이지 마.', '언어명은 절대 빼지 마.'])
    assert.equal(Engine.omitLanguageLabels(ask + keep), false, keep);
});

const venueGoal = '독서 모임 초대장을 써 줘. 장소는 아직 정해지지 않았어.';
test('사용자가 직접 정정한 장소와 이름은 확정의 근거다', async () => {
  const fixed = '독서 모임에 초대합니다. 장소는 시청 도서관으로 확정되었습니다.';
  for (const edit of ['장소는 시청 도서관이야.', '장소는 시청 도서관으로 해 줘.', '장소를 시청 도서관으로 바꿔 줘.', '장소는 시청 도서관입니다.']) {
    await saves(venueGoal, fixed, [edit]);
    blocks(venueGoal, fixed.replace('시청 도서관', '중앙 공원'), /장소/, [edit]);
  }
  blocks(venueGoal, fixed, /장소/, ['장소는 시청 도서관이야.', '장소는 중앙 공원으로 바꿔 줘.']);
  blocks(venueGoal, fixed, /장소/, ['장소는 시청 도서관이 아니야.']);
  blocks(venueGoal, fixed, /장소/);
  const caption = '옛 책의 전시 캡션을 써 줘. 저자는 알 수 없어.';
  const Facts = storyVm.runInContext('Grounding', storyUI);
  assert.equal(Facts.issue(live(caption, ['저자는 김하늘이야.']), '저자는 김하늘입니다. 표지에 꽃 문양이 있습니다.'), '');
  blocks(caption, '저자는 박바다입니다. 표지에 꽃 문양이 있습니다.', /저자/, ['저자는 김하늘이야.']);
});

test('다른 항목의 확정을 장소의 확정으로 보지 않는다', async () => {
  const invite = '독서 모임에 초대합니다. 장소는 아직 미정입니다. ';
  await saves(venueGoal + ' 진행자는 김하늘이야.', invite + '이제 진행자는 김하늘로 확정됐습니다.');
  await saves(venueGoal + ' 참가비는 무료야.', invite + '현재는 참가비 무료로 확정됐습니다.');
  for (const text of ['지금은 도서관으로 확정됐습니다.', '이제 작은 도서관으로 확정됐습니다.', '현재는 어린이 도서관으로 정해졌습니다.'])
    blocks(venueGoal, invite + text, /장소/);
});

test('사용자가 알려 준 시대와 상징은 추정이 아니다', async () => {
  const era = '조선 시대 책의 전시 캡션을 써 줘. 제작 연대는 추정하지 마.';
  await saves(era, '조선 시대의 책입니다. 표지가 낡았습니다.');
  await saves('박물관 도자기 전시 설명을 써 줘. 1890년대 작품이야. 제작 시기를 추정하지 마.', '1890년대에 만든 도자기입니다.');
  for (const text of ['고려 시대의 책입니다.', '조선 후기의 책입니다.', '18세기의 책입니다.', '조선 시대의 책으로 18세기에 만들었습니다.'])
    blocks(era, text, /시대|연대/);
  blocks('옛 책의 전시 캡션을 써 줘. 제작 연대는 추정하지 마. 조선 시대인지 확실하지 않아.', '조선 시대의 책입니다.', /시대|연대/);
  const symbol = '연꽃 그림의 전시 캡션을 써 줘. 연꽃은 순수를 상징해.';
  await saves(symbol, '순수를 상징하는 연꽃을 그린 작품입니다.');
  await saves('연꽃 그림의 전시 캡션을 써 줘. 순수를 상징하는 연꽃이야.', '연꽃은 순수를 상징합니다.');
  for (const text of ['부귀를 상징하는 연꽃을 그린 작품입니다.', '부귀와 순수를 상징하는 연꽃입니다.', '매화는 순수를 상징합니다.',
    '연꽃은 순수를 상징하고 부귀를 상징합니다.'])
    blocks(symbol, text, /상징/);
});

test('읽는 때는 이야기의 반복 설정이 아니다', async () => {
  await saves('저녁마다 아이에게 읽어 줄 토끼 동화를 써 줘.', '토끼가 숲에서 친구를 만났어요. 둘은 함께 당근을 심었어요.');
  await saves('밤마다 초롱을 켜는 사슴이 나오는 그림책 제목을 세 개 써 줘.', '사슴의 초롱\n초롱을 켠 사슴\n숲속의 작은 사슴');
  const lantern = '밤마다 초롱을 켜는 사슴 동화를 써 줘.';
  await saves(lantern, '사슴: 초롱을 켜는 주인공\n다람쥐: 친구', ['등장인물 목록만 정리해 줘.']);
  await saves(lantern, '해가 지면 사슴은 초롱을 켰어요.');
  // Only a doubt for the reviewer, never a reason to refuse the file.
  for (const [goal, draft, edits] of [[lantern, '오늘 밤 사슴이 초롱을 켰어요.'], [lantern, '오늘 밤 사슴이 초롱을 켰어요.', ['사슴의 이름은 두리로 해 줘.']],
    ['밤마다 아이에게 책을 읽어 주는 곰이 나오는 그림책을 써 줘.', '곰이 오늘 책을 읽었어요.']])
    assert.match(storyUI.reviewDoubt(live(goal, edits), draft), /밤마다/);
});

test('편집 버튼의 이름을 제목 문구로 강제하지 않는다', () => {
  const goal = '식물 관찰 노트 표지 제목 3개. 각각 잎이라는 말을 넣고 숫자는 빼 줘.';
  const before = '나뭇잎의 아침\n작은 잎의 꿈\n잎을 따라';
  const after = '나뭇잎의 아침 산책\n작은 잎의 긴 꿈\n잎을 따라 걷기';
  const issue = label => storyUI.reviewIssue(storyUI.reviewContext({ entries: [
    { prompt: goal, reply: before },
    { prompt: label, decision: { operation: 'edit', label }, reply: after },
  ] }), after) || '';
  for (const label of ['잎과 꽃 균형 맞추기', '잎의 느낌 살리기', '잎의 의미 구체화']) assert.equal(issue(label), '', label);
  assert.match(issue('잎이 그린 풍경'), /잎이 그린 풍경/);
});

test('OX의 뜻을 설명한 안내는 정답 노출이 아니다', async () => {
  const goal = '과학 OX 퀴즈 하나를 써 줘. 정답과 해설은 맨 아래로.';
  const end = '물은 얼면 고체가 된다.\n\n정답: O\n해설: 얼음은 모양을 유지하는 고체야.';
  for (const guide of ['다음 문장이 맞으면 O, 틀리면 X', '맞으면 O, 틀리면 X를 고르세요.', 'O는 맞음, X는 틀림'])
    await saves(goal, guide + '\n' + end);
  blocks(goal, end.replace('된다.', '된다. (O)'), /OX/);
  blocks(goal, end.replace('된다.', '된다.\nO'), /OX/);
  blocks(goal, '다음 문장이 맞으면 O, 틀리면 X\n\n정답: O\n해설: 얼음은 고체야.', /OX/);
});

test('등장인물 소개는 장면 수에서 제외한다', async () => {
  const goal = '여우 그림책을 세 장면으로 구상해 줘.';
  const cast = '**등장인물**\n여우와 곰입니다.\n\n', two = '**출발**\n여우가 떠난다.\n\n**만남**\n곰을 만난다.';
  await saves(goal, cast + two + '\n\n**귀가**\n집에 돌아온다.');
  blocks(goal, cast + two, /3개 장면/);
  blocks(goal, two, /3개 장면/);
});

test('한 줄로 이어 쓴 순위는 순위 뒤의 항목과 짝짓는다', async () => {
  const goal = '과일 판매량을 많은 순으로 정리하고 공동 순위를 표시해 줘. 사과 12개, 배 10개, 귤 5개.';
  for (const text of ['1위 사과 12개 2위 배 10개 3위 귤 5개', '1위 사과 12개, 2위 배 10개, 3위 귤 5개', '사과 12개 1위, 배 10개 2위, 귤 5개 3위'])
    await saves(goal, text);
  for (const text of ['1위 배 10개 2위 사과 12개 3위 귤 5개', '배 10개 1위, 사과 12개 2위, 귤 5개 3위']) blocks(goal, text, /순위/);
});

test('같은 활동을 여러 번 묶은 시간은 횟수를 곱해 비교한다', async () => {
  const table = (talk, next, rest) => '| 시간 | 활동 | 소요 시간 |\n|---|---|---|\n| 09:00 | 발표 | ' + talk + '분 |\n| ' + next + ' | 질의응답 | ' + rest + '분 |';
  for (const times of ['20분씩 2회', '20분씩 두 번']) {
    const goal = '9시부터 10시까지 진행표를 만들어 줘. 발표 ' + times + ', 나머지는 질의응답이야.';
    await saves(goal, table(40, '09:40', 20), [], {}, 'L3');
    blocks(goal, table(30, '09:30', 30), /발표/);
  }
  blocks('9시부터 10시까지 진행표를 만들어 줘. 발표 20분, 나머지는 질의응답이야.', table(40, '09:40', 20), /발표/);
});

test('대표번호와 괄호가 있는 전화번호도 연락처다', async () => {
  const text = '독서 모임에 초대합니다. 장소는 미정입니다. 아래 연락처로 연락 주세요.\n';
  for (const phone of ['1588-1234', '(02) 123-4567', '02-123-4567', '010-1234-5678'])
    await saves(venueGoal, text + phone, [], { source: '연락처 ' + phone });
  blocks(venueGoal, text, /연락처/, [], { source: '연락처 1588-1234' });
  blocks(venueGoal, text + '1588-9999', /연락처/, [], { source: '연락처 1588-1234' });
});

test('구체적인 손상 상태는 파손 사실로 인정한다', async () => {
  const goal = '상담원이 상품 파손에 사과하고 사진을 요청하는 대화 예시를 써 줘.';
  const talk = text => '고객: ' + text + '\n상담원: 죄송합니다. 사진을 보내 주세요.';
  for (const text of ['받은 상자에 문제가 있어요. 모서리가 찌그러졌고 화면에 금이 갔어요.', '컵에 금이 간 문제가 있어요.', '컵에 문제가 있어요. 손잡이가 떨어져 나갔어요.'])
    await saves(goal, talk(text));
  for (const text of ['받은 상품에 문제가 있어요.', '안녕하세요. 상품에 문제가 있어요. 지금 교환하고 싶어요.']) assert.match(storyUI.reviewDoubt(live(goal), talk(text)), /파손/);
});

test('처음에 모른다고 한 항목도 직접 정정하면 미상 표시를 요구하지 않는다', async () => {
  const goal = '옛 책의 전시 캡션을 써 줘. 저자는 알 수 없어.';
  const named = '저자는 김하늘입니다. 표지에 꽃 문양이 있습니다.';
  for (const edit of ['저자는 김하늘이야.', '저자를 김하늘로 바꿔 줘.', '저자는 김하늘로 확인됐어.']) {
    await saves(goal, named, [edit]);
    await saves(goal, '김하늘이 쓴 책입니다. 표지에 꽃 문양이 있습니다.', [edit]);
    blocks(goal, named.replace('김하늘', '박바다'), /저자/, [edit]);
  }
  await saves(goal, named, ['저자는 김하늘이야.', '문장을 짧게 다듬어 줘.']);
  for (const edits of [[], ['표지는 파란색이야.'], ['저자는 김하늘이 아니야.'], ['저자는 김하늘이야.', '저자는 다시 미상으로 해 줘.'],
    ['저자는 김하늘이야.', '다시 보니 저자는 알 수 없어.']])
    blocks(goal, '표지에 꽃 문양이 있습니다.', /저자/, edits);
  const two = '옛 책의 전시 캡션을 써 줘. 저자는 알 수 없어. 출판사는 몰라.';
  blocks(two, named, /출판사/, ['저자는 김하늘이야.']);
});
