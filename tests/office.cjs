'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Office = require('../ui/office.js');
function loadUI(context) {
  vm.createContext(context);
  for (const f of ['turns', 'task-engine', 'office', 'grounding', 'artifacts', 'guidance', 'quality'])
    vm.runInContext(fs.readFileSync('ui/' + f + '.js', 'utf8'), context);
  return context;
}
const ui = loadUI({});
// Exercise the contact parser with synthetic digits generated only in the test.
const examplePhone = ['010', '0'.repeat(4), '0'.repeat(4)].join('-');

test('담당자를 찾거나 추가하는 AI 제안에서 이름을 추론하지 않는다', () => {
  const goal = '물품 접수는 2일, 포장 작업은 6일이야. 담당자는 자료에 없어. 담당자 칸을 넣은 업무표를 만들어 줘.';
  const table = '| 업무 | 날짜 | 담당자 |\n|---|---|---|\n| 물품 접수 | 2일 | 미제공 |\n| 포장 작업 | 6일 | 미제공 |';
  for (const labels of [
    ['물품 접수에 담당자 이름 추가 제안', '포장 작업 담당자 찾기'],
    ['물품 접수 항목에 담당자 추가하기', '담당자 칸에 정보 추가하기'],
    ['포장 작업 담당자 확인하기'],
    ['포장 작업 담당자는 서준으로 지정'],
  ]) {
    for (const context of [{goal,choices:labels}, {goal,decisions:labels.map(label => ({label,op:'edit'}))}]) {
      assert.equal(Office.assignmentIssue(context,table), '');
      assert.equal(Office.fitReport(context,table), table);
      assert.equal(ui.ownerWorkRows(context,table).rows.length,2);
      for (const invalid of ['찾기', '확인하기', '서준'])
        assert.match(Office.assignmentIssue(context,table.replace('6일 | 미제공','6일 | '+invalid)),/담당자/);
    }
  }
  const dated = {goal, choices:['작업별 담당자 표시', '6일 작업 담당자 정보 추가', '포장 작업 담당자 찾기']};
  const blank = table.replaceAll(' 미제공 |',' |');
  assert.equal(Office.fitReport(dated, blank), blank.replace('6일 | |','6일 | 미제공 |'));
});

test('제안 문구와 직접 정정을 구분하고 작업별 미제공 표시는 유지한다', () => {
  const goal = '접수는 2일, 포장은 6일이야. 담당자는 자료에 없어. 담당자 열을 넣은 작업표를 만들어 줘.';
  const table = '| 작업 | 날짜 | 담당자 |\n|---|---|---|\n| 접수 | 2일 | 미제공 |\n| 포장 | 6일 | 미제공 |';
  const label = '접수 담당자는 서준으로, 포장 담당자는 미제공으로 표시';
  const context = {goal, choices:[label]};
  const named = table.replace('미제공','서준');
  assert.equal(Office.assignmentIssue(context,table),'');
  assert.match(Office.assignmentIssue(context,named),/담당자/);
  assert.match(Office.assignmentIssue(context,table.replace('6일 | 미제공','6일 | 미정')),/미제공/);
  const direct = {...context,edits:[label]};
  assert.equal(Office.assignmentIssue(direct,named),'');
  assert.equal(Office.fitReport(direct,named),named);
  assert.match(Office.assignmentIssue(direct,table),/서준/);
  assert.equal(Office.assignmentIssue({goal:goal+' '+label,choices:['접수 담당자 찾기']},named),'');
});

test('자료에 이름이 없는 작업표는 날짜별 근거를 독립 대조하고 누락 시 같은 표로 다시 검토한다', async () => {
  const goal = '포장은 15일, 운송은 18일이야. 담당자는 자료에 없어. 담당자 열을 넣은 업무표로 써 줘.';
  const table = '| 날짜 | 담당자 | 업무 |\n|---|---|---|\n| 18일 | 미제공 | 운송 |\n| 15일 | | 포장 |';
  const ctx = { goal, choices:['업무표에 담당자 열 추가'], edits:[], requests:[], rules:[] };
  const checks = s => ui.ownerReviewCriteria({...ctx,criteria:[s]},table);
  for (const check of ['담당자 정보가 포함된 표가 필요하다.', '업무표에 담당자 정보를 포함해야 한다.',
    '담당자 정보가 없는 업무표를 생성해야 한다.', '자료에 담당자가 명시되지 않아 작업표가 필요하다.']) {
    const items = checks(check);
    assert.equal(items.length,2);
    assert.match(items[0],/운송.*18일/);
    assert.match(items[1],/포장.*15일/);
  }
  ctx.criteria = checks('업무표에 담당자 정보를 포함해야 한다.');
  const run = async (...replies) => {
    const prompts = [];
    const result = await ui.evaluateReview(ctx,table,{local:true, simpleWriting:true, request:p => {
      prompts.push(p);
      return JSON.stringify(replies.length === 1 ? replies[0] : replies.shift());
    }});
    return {result,prompts};
  };
  const valid = {status:'PASS', C1:'R2', C2:'R3'};
  const first = await run(valid);
  assert.ok(first.result.ok,first.result.reason);
  assert.equal(first.result.draft,table);
  assert.match(first.prompts[0],/source gives no names/);
  assert.doesNotMatch(first.prompts[0],/R1/);
  for (const wrong of [{...valid,C1:'R1'}, {...valid,C2:'R2'}, {...valid,C1:'R3',C2:'R2'},
    {status:'PASS',evidence:['R2']}, {status:'PASS',evidence:['R2,R3','R2,R3']},
    {status:'FAIL',reason:'담당자 이름이 없습니다.'}]) {
    assert.ok(!(await run(wrong)).result.ok);
    const next = await run(wrong,{status:'PASS',evidence:['R2','R3']});
    assert.ok(next.result.ok,next.result.reason);
    assert.equal(next.prompts.length,2);
    assert.match(next.prompts[1],/다시 대조/);
    assert.equal(next.result.draft,table);
  }
  const raw = ['작업표에 담당자 정보를 포함해야 한다.'];
  assert.equal(ui.ownerReviewCriteria({...ctx,criteria:raw},table.replace('미제공','윤기')),raw);
  assert.equal(ui.ownerReviewCriteria({...ctx,criteria:raw},table.replace('18일','19일')),raw);
  assert.equal(ui.ownerReviewCriteria({...ctx,criteria:raw,edits:['운송은 은하가 맡아.']},table),raw);
  assert.equal(checks('포장의 담당자 정보만 표시한다.').length,1);
});

test('날짜로 지정한 행만 자료 부재를 표시하고 그 행의 근거도 확인한다', async () => {
  const goal = '접수는 13일, 배송은 16일이야. 담당자는 자료에 없어. 담당자 열을 포함해 업무표로 써 줘.';
  const ctx = { goal, choices: ['13일 업무 담당자 정보 표시하기'], rules: [], edits: [], requests: [], criteria: ['담당자 정보 포함'] };
  const empty = '| 날짜 | 업무 | 담당자 |\n|---|---|---|\n| 16일 | 배송 | |\n| 13일 | 접수 | |';
  const marked = empty.replace('접수 | |', '접수 | 미제공 |');
  assert.equal(Office.fitReport(ctx, empty), marked);
  assert.match(Office.assignmentIssue(ctx, empty), /선택한 작업/);
  assert.equal(Office.assignmentIssue(ctx, marked), '');
  assert.equal(Office.fitReport({...ctx, edits:['담당자를 모두 공란으로 남겨 줘.']},empty), empty);
  assert.equal(Office.fitReport({...ctx, choices:['15일 업무 담당자 정보 표시']},empty), empty);
  const run = id => ui.evaluateReview(ctx, empty, {
    task: {...ctx, rules: []}, local:true, simpleWriting:true,
    request: () => JSON.stringify({status: 'PASS', evidence:[id]}),
  });
  assert.ok(!(await run('R2')).ok);
  const good = await run('R2,R3');
  assert.ok(good.ok, good.reason);
  assert.equal(good.draft, marked);
});

test('초청문에서 존재하지 않는 일정 참조만 제거하고 실제 일정과 회신 지시를 보존한다', () => {
  const ctx = {goal:'토요일 11시 책 모임 초청문을 써 줘. 장소 미정.'};
  const body = '토요일 11시 독서 모임에 초청합니다. 장소 미정입니다.';
  const extra = body + '\n\n참석을 원하시는 분은 아래 일정에 맞춰 회신해 주세요.';
  assert.match(ui.detailIssue(ctx,extra), /일정/);
  assert.equal(ui.fitInvitation(ctx,extra),body);
  const complete = extra + '\n답변 마감 금요일 6시';
  assert.equal(ui.fitInvitation(ctx,complete),complete);
  for (const change of [{edits:['회신 문구 유지']}, {choices:['연락 요청 추가']}, {source:'연락 문구를 유지하세요'}])
    assert.equal(ui.fitInvitation({...ctx,...change},extra),extra);
});

test('용기 제작 활동은 준비가 아닌 제작 시간에 배치하고 선택한 손동작을 확인한다', () => {
  const ctx = {goal:'점토로 토끼 모양 화분을 만드는 30분 체험 수업안을 작성해 줘.',
    choices:['흙을 얇게 펴서 토끼 귀 모양 만들기']};
  const prep = '0~5분: 재료 준비';
  const practice = '5~25분: 토끼 모양 만들기';
  const steps = '1. 점토 밑면을 평평하게 만들기\n2. 중앙에 홈을 파기';
  const end = '25~30분: 마감';
  const misplaced = [prep, steps, practice, end].join('\n');
  const arranged = [prep, practice, steps, end].join('\n');
  assert.match(ui.detailIssue(ctx,misplaced),/준비/);
  assert.equal(ui.fitVesselSteps(ctx,misplaced),arranged);
  assert.equal(ui.fitVesselSteps(ctx,arranged),arranged);
  assert.match(ui.detailIssue(ctx,arranged),/귀/);
  assert.equal(ui.detailIssue(ctx, arranged.replace(steps, steps + '\n3. 흙을 얇게 펴서 귀를 빚기')), '');
  assert.equal(ui.fitVesselSteps({...ctx, edits:['실습 순서를 유지해 줘.']},misplaced),misplaced);
});

test('어린이용 OX 해설은 문제를 복사하거나 확인을 떠넘기는 문구만으로 통과하지 않는다', () => {
  const ctx = {goal:'어린이용 과학 OX 퀴즈 한 개를 만들고 하단에 정답과 해설을 넣어 줘.'};
  const quiz = '물이 얼면 얼음이 된다.\n정답: O\n해설: ';
  assert.match(ui.detailIssue(ctx,quiz+'물이 얼면 얼음이 된다.'),/해설/);
  assert.match(ui.detailIssue(ctx,quiz+'물이 언다는 사실을 확인하세요.'),/해설/);
  assert.equal(ui.detailIssue(ctx,quiz+'냉동실에 물을 넣어 두면 딱딱해져요.'), '');
});

test('자료에 없는 담당자는 작업별로 대조하며 명시한 상태와 원문을 구분한다', () => {
  const goal = '입고는 2일, 출고는 6일이야. 담당자는 자료에 없어. 담당자 칸을 포함한 작업표를 작성해 줘.';
  const table = '| 날짜 | 담당자 | 업무 |\n|---|---|---|\n| 6일 | | 출고 |\n| 2일 | | 입고 |';
  const ctx = {goal};
  const marked = {goal, choices:['담당자 미정 상태를 작업표에 명시하는 방법 제안']};
  assert.equal(Office.assignmentIssue(ctx, table), '');
  assert.match(Office.assignmentIssue(marked, table), /미정/);
  const filled = table.replaceAll('| |','| 미정 |');
  assert.equal(Office.assignmentIssue(marked, filled), '');
  assert.match(Office.assignmentIssue(ctx, table.replace('| |','| 지후(가칭) |')), /담당자/);
  assert.match(Office.assignmentIssue(ctx, table.replace('담당자','비고')), /담당자/);
  assert.match(Office.assignmentIssue(ctx, table.replace('출고','입고')), /입고 날짜|출고|작업/);
  assert.equal(Office.fitReport(marked, '+ 작업표\n' + table), '작업표\n' + filled);
  assert.equal(Office.fitReport({...marked, edits:['담당자는 미정으로 쓰지 말고 공란으로 남겨.']},filled), table);
  assert.equal(Office.fitReport({...marked, edits:['담당자는 미정으로 쓰지 말고, 공란으로 남겨.']},filled), table);
  assert.equal(Office.fitReport(ctx, filled), table.replaceAll('| |','| 미제공 |'));
  assert.equal(Office.fitReport({...ctx, edits:['입고 담당자는 지후로 정정']}, filled), filled);
  assert.equal(Office.fitReport({...ctx, source:'담당 이서준'}, filled), filled);
});

test('일부 업무에만 요청한 담당자 표기를 다른 행에 적용하지 않는다', () => {
  const goal = '입고는 2일, 출고는 6일이야. 담당자는 자료에 없어. 담당자 칸을 포함한 작업표를 작성해 줘.';
  const table = '| 날짜 | 담당자 | 업무 |\n|---|---|---|\n| 6일 | | 출고 |\n| 2일 | | 입고 |';
  const partial = table.replace('2일 | |', '2일 | 미정 |');
  for (const context of [
    { goal, edits: ['입고 담당자만 미정으로 표시하고 나머지는 바꾸지 마'] },
    { goal, decisions: [{ label: '입고 담당자만 미정으로 표시' }] },
    { goal: goal + ' 입고 담당자만 미정으로 표시해.' },
    { goal, edits: ['출고 담당자는 공란으로, 입고 담당자는 미정으로 해 줘.'] },
  ]) {
    assert.equal(Office.fitReport(context, table), table);
    assert.equal(Office.fitReport(context, partial), partial);
    assert.equal(Office.assignmentIssue(context, partial), '');
    assert.match(Office.assignmentIssue(context, table), /미정/);
    assert.match(Office.assignmentIssue(context, partial.replace('| |', '| 수현 |')), /담당자/);
    assert.match(Office.assignmentIssue(context, partial.replace('6일', '5일')), /출고/);
  }
  const mixed = '입고 담당자는 지수로, 출고 담당자는 미정으로 표기해 줘.';
  const named = table.replace('2일 | |', '2일 | 지수 |').replace('| |', '| 미정 |');
  for (const context of [
    { goal, edits: [mixed] },
    { goal: goal + ' ' + mixed },
    { goal, edits: ['입고 담당자는 지수, 출고 담당자는 미정으로 표기해 줘.'] },
    { goal, edits: ['입고는 지수로, 출고 담당자는 미정으로 표기해 줘.'] },
    { goal, edits: ['입고 담당자는 지수로, 나머지 담당자는 미정으로 표기해 줘.'] },
  ]) {
    assert.equal(Office.fitReport(context, table), table);
    assert.equal(Office.fitReport(context, named), named);
    assert.equal(Office.assignmentIssue(context, named), '');
    assert.match(Office.assignmentIssue(context, named.replace('지수', '민호')), /입고/);
    assert.match(Office.assignmentIssue(context, named.replace('미정', '미제공')), /출고/);
  }
});

test('실적 추천은 분석 가능한 열만 사용하고 본문의 단어나 다른 문서는 무시한다', () => {
  const file = { name: '실적.csv', text: '라인,전월 생산량,이번 달 생산량,정지 시간\n품질,24,23,1' };
  const result = Office.indicators([file]);
  assert.deepEqual(result.options, ['생산량 변동 분석', '정지 시간과 생산량 비교', '라인별 실적 비교']);
  assert.equal(result.quality, false);
  assert.equal(Office.indicators([{ ...file, text: '라인\t생산량\t불량률' }]).quality, true);
  assert.equal(Office.indicators([{ ...file, name: '임의.txt' }]), undefined);
  assert.equal(Office.indicators([{ ...file, text: '품목,가격\n생산량,20' }]), undefined);
});

test('증감률의 부호와 연락처가 유지되며 원문과 같은 값만 생략한다', () => {
  assert.deepEqual(Office.rates(`−20.0%, +10.0% / -7%p 0% ${examplePhone}`), [
    '−20.0%',
    '+10.0%',
    '-7%p',
    '0%',
    examplePhone,
  ]);
  assert.deepEqual([...ui.checkAddedDetails('−20.0%, +10.0%, 7%', '-20.0%, -10.0%, -7%', [])], ['+10.0%', '7%']);
});

test('담당자와 기한은 같은 행의 업무로만 대조하고 애매한 문장은 추론하지 않는다', () => {
  const t = {
    goal: '회의 메모에서 담당자와 기한을 표로 정리해 줘.\n유진은 화요일까지 체크리스트 수정, 지훈은 수요일까지 샘플 8개 준비.',
  };
  const text =
    '| 업무 | 담당자 | 기한 |\n|---|---|---|\n| 샘플 8개 준비 | 지훈 | 수요일 |\n| 체크리스트 수정 | 유진 | 화요일 |';
  assert.equal(Office.assignments(t, text).length, 2);
  assert.equal(Office.assignmentIssue(t, text), '');
  assert.match(Office.assignmentIssue(t, text.replace('유진', '미정')), /유진 · 화요일/);
  assert.match(Office.assignmentIssue(t, text.replace('수요일', '목요일')), /지훈 · 수요일/);
  assert.deepEqual(Office.assignments({ ...t, edits: ['담당자를 바꿔줘'] }, text), []);
  assert.deepEqual(Office.assignments(t, text.replace('담당자', '기타')), []);
});

test('예산과 단가만 확정할 수 있을 때 인원 상한을 계산한다', () => {
  const s = '간식비는 1인당 4천 원이고 예산은 12만 원이야. 참석 인원은 아직 몰라.';
  assert.deepEqual(Office.budget(s), { unit: 4000, total: 120000, max: 30 });
  assert.equal(Office.budget(s + ' 세금 별도'), undefined);
  assert.equal(Office.budget(s + ' 교통비 500원'), undefined);
  assert.equal(Office.budget('예산은 4천 원이고 인원은 3명'), undefined);
});

test('단문 경로는 발송·도구·긴 작업을 제외하고 기기에서 공백 조건을 계산한다', () => {
  const s = '메신저 공지를 공백 포함 50자 이내 한 줄로 써 줘.';
  assert.equal(Office.shortWriting(s), true);
  for (const extra of ['발송해', '보내줘', '검색해', '파일 첨부', '@도구', '계산', '실행'])
    assert.equal(Office.shortWriting(s + extra), false);
  assert.equal(Office.shortWriting('공지 300자 이내로 작성'), false);
  assert.equal(Office.count('가 나😀', Office.limitOf([s])), 4);
  assert.equal(Office.count('가 나😀', Office.limitOf(['공백 제외 20자 이하'])), 3);
  assert.equal(Office.limitOf([s, '글자 수 제한은 없애 줘']), undefined);
});

test('시각이 다른 행을 근거로 인용할 수 없다', () => {
  const draft = '금요일 오후 4시\n본관 2층 회의실';
  for (const reply of ['통과\n1|L1', '통과\n1|금요일 오후 4시']) {
    assert.equal(ui.parseEvidence(reply, ['금요일 오후 3시'], draft), undefined);
    assert.equal(ui.parseEvidence(reply, ['금요일 오후 4시'], draft).ok, true);
  }
});

const schedule = '팀 회의는 오후 3시, 교육은 오후 4시입니다. 시간과 행사 이름을 담은 게시판 안내문을 써 줘.';
const checks = ['팀 회의는 오후 3시', '교육은 오후 4시'];
const swapped = '오늘 행사 안내\n팀 회의는 오후 4시입니다.\n교육은 오후 3시입니다.';
const correct = '오늘 행사 안내\n팀 회의는 15:00입니다.\n교육은 16:00입니다.';
const citations = ['통과\n1|L2\n2|L3', '통과\n1|L1–L2\n2|L1,L3', '통과\n1|L1,L2,L3\n2|L2-L3'];
test('행 목록·범위·인용문에서 같은 행사와 시각을 확인하고 원래 ID와 긴 행을 전부 보존한다', () => {
  for (const response of citations) {
    assert(!ui.parseEvidence(response, checks, swapped), response);
    assert(ui.parseEvidence(response, checks, correct)?.ok, response);
  }
  for (const response of ['통과\n1|L3\n2|L2', '통과\n1|L1\n2|L1', '통과\n1|오후 3시\n2|오후 4시'])
    assert(!ui.parseEvidence(response, checks, swapped), response);
  assert(!ui.parseEvidence(citations[0], checks, '행사 안내\n15:00\n16:00'));
  assert(!ui.parseEvidence(citations[0], checks, '행사 안내\n팀 회의와 교육 15:00\n교육 16:00'));
  const long = correct.replace('팀 회의', '  ' + '가'.repeat(390) + ' 팀 회의');
  const parsed = ui.parseEvidence(citations[1], checks, long);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.references)), [
    [
      { id: 'L1', text: long.split('\n')[0] },
      { id: 'L2', text: long.split('\n')[1] },
    ],
    [
      { id: 'L1', text: long.split('\n')[0] },
      { id: 'L3', text: long.split('\n')[2] },
    ],
  ]);
  assert(!ui.parseEvidence(citations[1], checks, long.replace('15:00', '16:00')));
  const table = '|행사|시각|\n|---|---|\n|팀 회의|15:00|\n|교육|16:00|';
  const reply = '{"status":"통과","evidence":["R1-R2","R1,R3"]}';
  assert(ui.parseEvidence(reply, checks, table)?.ok);
  assert(!ui.parseEvidence(reply, checks, table.replace('15:00', '16:00')));
});

// Exercise the actual review loop and the download boundary without a browser or a model.
function offlineReview(entry, response) {
  const chat = { entries: [entry] };
  const downloads = [];
  const env = {
    activeChat: () => chat,
    operation: null,
    confirming: false,
    keyUpdating: false,
    harnessBusy: false,
    fileBusy: false,
    setTimeout,
    clearTimeout,
    encoder: new TextEncoder(),
    maxPromptBytes: 1e6,
    renderControls() {},
    renderScreen() {},
    saveSessions() {},
    notifyUser() {},
    closeDialog() {},
    documentName: () => '문서.md',
    downloadText: (_, text) => downloads.push(text),
    downloads,
    requests: 0,
    chat,
  };
  loadUI(env);
  env.canReview = () => true;
  env.beginReview = async () => ({ target: 'mock', chat });
  env.reviewText = async () => {
    env.requests++;
    return response;
  };
  return env;
}

test('검토 제한 시간은 요청마다 새로 시작하고 끝나면 서버의 요청도 취소한다', async () => {
  const entry = { prompt: '산책 안내문 작성', reply: '산책해요.', criteria: ['산책'] };
  const env = offlineReview(entry, '');
  const timers = new Map(), sent = [];
  let next = 0, asked = 0;
  env.setTimeout = (run, ms) => { timers.set(++next, { run, ms }); return next; };
  env.clearTimeout = id => timers.delete(id);
  env.request = async (path, body) => { sent.push([path, JSON.parse(body).id]); return {}; };
  const op = { target: 'mock', chat: env.chat, controller: new AbortController() };
  env.beginReview = async () => op;
  env.reviewText = async () => {
    // One timer at a time, renewed when each request starts.
    assert.equal(timers.size, 1);
    assert.ok([...timers.keys()][0] > ++asked);
    op.id = 'request-' + asked;
    if (asked === 1) return null;
    [...timers.values()][0].run();
    throw Error('aborted');
  };
  await env.saveFinal(entry, entry);
  assert.equal(asked, 2);
  assert.deepEqual(sent, [['cancel', 'request-2']]);
  assert.equal(op.controller.signal.aborted, true);
  assert.match(entry.finalCheck.reason, /시간이 초과/);
  assert.equal(timers.size, 0);
  assert.deepEqual(env.downloads, []);
});

test('검토에서 본문이 바뀌거나 확인할 점이 남으면 기록하고 알린다', async () => {
  const entry = { prompt: '회의가 3시에 있다고 메일을 써 줘.', reply: '회의는 오후 3시에 있습니다.', criteria: ['회의 시각'], simpleWriting: true };
  const env = offlineReview(entry, '통과\n1|L1');
  await env.saveFinal(entry, entry);
  assert.equal(entry.finalCheck.ok, true, entry.finalCheck.reason);
  assert.match(entry.finalCheck.doubts.join(), /오후 3시/);
  assert.equal(entry.finalCheck.original, undefined);
  assert.equal(env.downloads.length, 1);
  const edited = { prompt: '산책 안내문 작성', reply: '산책해오.', criteria: ['산책'], simpleWriting: true };
  const second = offlineReview(edited, '');
  const replies = ['보완\n산책해요.', '통과\n1|L1'], notices = [];
  second.reviewText = async () => replies.shift();
  second.notifyUser = text => notices.push(text);
  await second.saveFinal(edited, edited);
  assert.equal(edited.finalCheck.ok, true, edited.finalCheck.reason);
  assert.equal(edited.finalCheck.original, '산책해오.');
  assert.match(notices.join(), /본문을 고쳤어요/);
});

test('검토 중 원문이 바뀌면 통과 판정으로 덮어쓰거나 내려받지 않는다', async () => {
  const entry = { prompt: '산책 안내문 작성', reply: '산책해요.', criteria: ['산책'] };
  const env = offlineReview(entry, '');
  env.reviewText = async () => {
    entry.reply = '산책을 미뤄요.';
    return '통과\n1|L1';
  };
  await env.saveFinal(entry, entry);
  assert.equal(entry.reply, '산책을 미뤄요.');
  assert.equal(entry.finalCheck.ok, false);
  assert.match(entry.finalCheck.reason, /원문이 변경/);
  assert.deepEqual(env.downloads, []);
});

test('수수께끼에 독립 검토 예산이 모자라면 원문 유지와 다운로드 보류를 함께 적용한다', async () => {
  const entry = {
    prompt: '정답이 자전거인 수수께끼를 만들어 줘. 정답을 직접 쓰지 말고 서로 다른 단서 세 줄만 써 줘.',
    criteria: ['서로 다른 단서 세 줄만 써 줘.'],
    reply: '앞뒤로 두 바퀴가 있어요.\n손잡이를 잡고 페달을 밟아요.\n길을 달려요.',
  };
  const before = entry.reply;
  const env = offlineReview(entry, '');
  env.sessionProfile = 'local';
  const replies = [null, '통과\n1|L1-L3', '자전거', '{"L1":true,"L2":true,"L3":true}'];
  env.reviewText = async () => replies.shift();
  await env.saveFinal(entry, entry);
  assert.equal(replies.length, 2);
  assert.equal(entry.reply, before);
  assert.equal(entry.finalCheck.ok, false);
  assert.match(entry.finalCheck.reason, /3회/);
  assert.deepEqual(env.downloads, []);
});

test('중단된 답변과 질문은 다음 문서 검토의 원문·변경 요청·참조 초안에서 제외한다', () => {
  const latest = { prompt: '계속', reply: '정상 본문', continuesTask: true };
  const chat = {
    entries: [
      { prompt: '공지 정리', reply: '처음 본문' },
      ...[
        { partialError: '오류' },
        { truncated: true },
        { responseStatus: 'cancelled' },
        { responseStatus: 'partial' },
      ].map((state) => ({ prompt: '누락할 요청', reply: '미완료 본문', ...state })),
      latest,
    ],
  };
  const env = loadUI({ activeChat: () => chat });
  const review = env.reviewContext(chat);
  assert.equal(review.goal, '공지 정리');
  assert.deepEqual([...review.reference], ['처음 본문']);
  assert.deepEqual([...review.edits], ['계속']);
  assert.deepEqual([...env.draftMaterial(latest).edits], ['계속']);
});

test('잘못된 시각과 제목 단독 근거는 자동 다운로드를 보류하고 정상 대조군만 저장한다', async () => {
  const header = '통과\n1|L1\n2|L1';
  for (const reply of [swapped, correct]) {
    for (const response of [...citations, header]) {
      const entry = { prompt: schedule, reply, criteria: checks };
      if (response === citations[1]) {
        entry.task = { id: 'schedule', goal: schedule, rules: [], edits: [], decisions: [], checks, planned: true };
        entry.artifact = { number: 1, text: reply };
        entry.versions = [entry.artifact];
      }
      const env = offlineReview(entry, response);
      await env.saveFinal(entry, entry);
      const pass = reply === correct && response !== header;
      assert.equal(entry.finalCheck.ok, pass, response);
      assert.deepEqual(env.downloads, pass ? [correct] : []);
      if (entry.task) assert.equal(entry.task.phase, pass ? 'done' : 'hold');
      if (pass) {
        assert.equal(entry.finalCheck.references.length, 2);
        assert.equal(entry.finalCheck.version, 1);
        assert(entry.finalCheck.ruleVersion);
        assert(Number.isFinite(Date.parse(entry.finalCheck.checkedAt)));
        assert(!env.staleReview(entry));
      }
    }
  }
});

test('이전 통과 문서를 열면 보완 전 원문과 검토 기록을 변경하지 않고 기기에서 재검사한다', async () => {
  const prompt = '과일 판매량을 많은 순으로 정리하고 공동 순위를 표시해 줘. 배 7개, 사과 9개, 감 7개, 귤 3개.';
  const reply = '사과 9개 — 1위\n배 7개 — 2위(공동)\n감 7개 — 2위(공동)\n귤 3개 — 4위';
  const task = { id: 'test', goal: prompt, edits: [], rules: [], decisions: [], phase: 'done' };
  const artifact = { number: 2, text: reply + '(공동)' };
  const prior = { ok: true, version: 2, model: 'old', evidence: ['사과 9개'], original: reply };
  const entry = {
    prompt,
    reply,
    criteria: ['순위'],
    task,
    artifact,
    finalCheck: prior,
    versions: [{ number: 1, text: reply }, artifact],
  };
  const env = offlineReview(entry, '통과\n1|L1');
  const snapshot = JSON.stringify(entry);
  assert(env.staleReview(entry));
  const rendered = [];
  env.element = (tag, text) => ({
    tag,
    text,
    dataset: {},
    append(...children) {
      rendered.push(...children);
    },
  });
  env.appendSourceNotice = () => {};
  env.qualityStatus(env.element('div'), entry);
  assert(rendered.some((el) => el.dataset.quality === 'hold'));
  assert(rendered.some((el) => el.text === '이전 버전에서 검토'));
  assert(rendered.some((el) => /귤 3개/.test(el.text)));
  assert(!rendered.some((el) => el.dataset.quality === 'pass'));
  await env.saveFinal(entry, entry);
  assert.equal(JSON.stringify(entry), snapshot);
  assert.equal(env.requests, 0);
  assert.deepEqual(env.downloads, []);
  env.saveDocument(entry);
  assert.deepEqual(env.downloads, [artifact.text]);
  assert.equal(env.requests, 0);
  // Only an explicit request can replace the earlier model's judgment.
  await env.saveFinal(entry, entry, undefined, true);
  assert(env.requests > 0);
  assert.equal(entry.reviewHistory[0], prior);
  assert.equal(entry.reviewHistory[0].original, reply);
  assert.equal(entry.finalCheck.ok, false);
  assert.equal(entry.finalCheck.version, 2);
  assert(entry.finalCheck.ruleVersion && entry.finalCheck.checkedAt);
  assert.deepEqual(env.downloads, [artifact.text]);
  env.restoreVersion(env.chat, entry, entry.versions[0]);
  assert.equal(entry.artifact.number, 3);
  assert.equal(entry.reviewHistory.length, 2);
  assert.equal(entry.finalCheck, undefined);
});

test('규칙 변경·문서 복원·근거 행 변경을 구별하고 승인한 현재 문서는 중복 검토하지 않는다', async () => {
  const entry = { prompt: schedule, reply: correct, criteria: checks };
  const env = offlineReview(entry, citations[1]);
  await env.saveFinal(entry, entry);
  const requests = env.requests;
  const original = JSON.parse(JSON.stringify(entry.finalCheck));
  entry.finalCheck = { ...original, ruleVersion: 1 };
  assert(env.staleReview(entry));
  assert.equal(env.localReviewIssue(env.chat, entry), '');
  await env.saveFinal(entry, entry);
  assert.equal(env.requests, requests);
  assert.deepEqual(env.downloads, [correct, correct]);
  entry.finalCheck = { ...original, version: 4 };
  assert(env.staleReview(entry));
  assert.match(env.localReviewIssue(env.chat, entry), /버전/);
  entry.finalCheck = original;
  assert(!env.staleReview(entry));
  await env.saveFinal(entry, entry);
  assert.equal(env.requests, requests);
  entry.finalCheck.references[0][1].id = 'L3';
  assert.match(env.localReviewIssue(env.chat, entry), /근거/);
  delete entry.finalCheck.references;
  entry.finalCheck.evidence = ['오늘 행사 안내', '오늘 행사 안내'];
  assert.match(env.localReviewIssue(env.chat, entry), /시각/);
});

test('자료와 전송 안내를 분리하고 같은 시간으로 변경하라는 제안을 숨긴다', () => {
  const t = { goal: '금요일 오후 3시 교육', edits: ['시간만 오후 4시로 바꿔 줘.'] };
  const entry = { task: t, reply: '금요일 오후 4시 교육' };
  const file = { name: '생산.csv', text: '라인,전월 생산량,이번 달 생산량\nA,20,30' };
  ui.rememberDocuments(entry, [file], '원문, 지시 아님\n' + file.text);
  const get = vm.runInContext('e=>sourceFields.get(e)', ui);
  assert.equal(get(entry).options[0], '생산량 변동 분석');
  assert.equal(get({ ...entry }), undefined);
  const filter = vm.runInContext('Office.redundant', ui);
  assert(filter('장소와 두 줄 구성은 유지하고 시간만 오후 4시로 고쳐 출력하기', entry));
  assert(!filter('오후 5시로 바꾸기', entry));
});

test('표의 열, 행, 증감률 부호를 원문과 비교한다', () => {
  const source = '지침, 원본\n[자료.csv]\n라인,전월 생산량(개),이번 달 생산량(개)\nA라인,1500,1200';
  const doc =
    '|라인|전월 생산량(개)|이번 달 생산량(개)|증감(개)|증감률|\n|---|---|---|---|---|\n|A라인|1,500|1,200|−300|−20.0%|';
  const check = (d, s = source) => Office.comparisons(d, s)[0];
  assert(check(doc).verified);
  assert(!check(doc, '').verified);
  assert.match(check(doc.replace('−20', '+20')).issue, /증감률/);
  assert.match(check(doc.replace('−300', '+300')).issue, /증감량/);
  assert.match(check(doc.replace('1,200', '1,250')).issue, /원자료/);
  assert.equal(check(doc.replace('이번 달 생산량', '이번 달 판매량')), undefined);
  assert.equal(check(doc.replace('1,500', '0').replace('−300', '1200'), ''), undefined);
});

test('동률이 아닌 수량과 공지 시간 오류를 잡는다', () => {
  const t = { goal: '판매량을 많은 순으로 정리하고 공동 순위를 표시해 줘. 배 7개, 사과 9개, 감 7개, 귤 3개.' };
  assert.match(Office.rankIssue(t, '감 7개 — 2위(공동)\n귤 3개 — 4위(공동)'), /귤 3개/);
  assert(!Office.rankIssue(t, '배 7개 — 공동 2위\n귤 3개 — 4위'));
  const c = { goal: '11시부터 13시까지 청소 안내를 50자 이내로 작성해 줘.' };
  assert(Office.intervalIssue(c, '청소 11~14시'));
  assert(!Office.intervalIssue(c, '청소 11~13시'));
});

const tallyFile = { name: '기록.csv', text: '요일,수량(개)\n월요일,12\n화요일,0\n수요일,9\n목요일,24\n금요일,5' };
const tallyGoal = '수량의 합계, 평균, 최솟값, 최댓값과 해당 요일을 표에 담아 줘.';
test('CSV와 TSV의 첫 수치 행을 보존하고 머리글만 집계에서 제외한다', () => {
  const table = (sum, mean, min) =>
    '|항목|값|\n|---|---|\n|합계|' + sum + '|\n|평균|' + mean + '|\n|최솟값|' + min + '|\n|최댓값|30|';
  for (const [name, sep] of [['수량.csv', ','], ['수량.tsv', '\t']]) {
    for (const header of [true, false]) {
      for (const col of [0, 1, 2]) {
        const row = (name, value) => [value, name + sep + value, value + sep + name][col];
        const text = [header && row('항목', '수량'), row('가', '10'), row('나', '20'), row('다', '30')]
          .filter(Boolean).join('\r\n');
        const tally = Office.aggregateSource({name, text});
        assert.equal(tally.count, 3);
        assert.equal(tally.header, header);
        const ctx = {goal:tallyGoal, tally};
        assert(Office.aggregateCheck(ctx,table(60,20,10)).verified);
        assert.match(Office.aggregateCheck(ctx,table(50,25,20)).issue,/60/);
        const zero = Office.aggregateSource({name, text:text.replace('10','0')});
        assert.equal(zero.zeros, 1);
        assert.equal(zero.values[2], 0);
      }
    }
  }
  for (const text of ['NA\n1\n2','-\n1\n2','10,20\n20,30','합계,10\n가,20\n나,30'])
    assert.equal(Office.aggregateSource({name:'data.csv',text}), undefined);
});
const tallyTable =
  '|항목|값|근거|\n|---|---|---|\n|합계|50개|12+0+9+24+5|\n|평균|10개|50 ÷ 5|\n|최솟값|0개 (화요일)|0|\n|최댓값|24개 (목요일)|24|';
test('첨부 원본의 단일 숫자 열로 0을 포함해 네 값을 검산하고 잘못된 값과 요일을 거부한다', () => {
  const tally = Office.aggregateSource(tallyFile);
  assert.deepEqual(tally.values, [50, 10, 0, 24]);
  const context = { goal: tallyGoal, tally, choices: [], requests: [], criteria: ['집계'] };
  assert(Office.aggregateCheck(context, tallyTable).verified);
  assert.equal(ui.reviewIssue(context, tallyTable), '');
  assert.match(ui.reviewPrompt(context, tallyTable, ''), /합계 R2, 평균 R3, 최솟값 R4, 최댓값 R5/);
  for (const [a, b, why] of [
    ['50개', '49개', '50개'],
    ['10개', '12.5개', '10개'],
    ['0개 (화', '5개 (화', '0개'],
    ['24개', '24원', '24개'],
    ['화요일', '수요일', '화요일'],
    [' (목요일)', '', '목요일'],
  ]) {
    assert(ui.reviewIssue(context, tallyTable.replace(a, b)).includes(why), a);
  }
  assert(!Office.aggregateCheck(context, tallyTable.split('\n').slice(0, 4).join('\n')).verified);
  assert(!Office.aggregateCheck({ ...context, edits: ['화요일 제외'] }, tallyTable));
  assert(!Office.aggregateCheck({ ...context, goal: tallyGoal + ' 0 제외' }, tallyTable));
  const entry = { fileNames: ['기록.csv'] };
  ui.rememberDocuments(entry, [tallyFile], tallyFile.text);
  assert.equal(ui.taskTally([entry]).count, 5);
  assert.equal(ui.taskTally([{ ...entry }]), undefined);
  assert.equal(ui.taskTally([entry, entry]), undefined);
  assert(!JSON.stringify(entry).includes('월요일'));
});
test('따옴표와 천 단위, 음수, 동률을 읽고 다중 열이나 비어 있는 값에는 인증하지 않는다', () => {
  const read = (text) => Office.aggregateSource({ ...tallyFile, text });
  const parsed = read('요일,수량\n"월요일","1,000"\n수요일,-1\n금요일,-1');
  assert.deepEqual(parsed.values, [998, 332.666666666667, -1, 1000]);
  assert.deepEqual(parsed.minDays, ['수요일', '금요일']);
  assert.deepEqual(read('구분\t수량\n가\t1.5\n나\t0.5').values, [2, 1, 0.5, 1.5]);
  for (const text of [
    '수량,금액\n1,9\n2,3',
    '요일,수량\n금요일,\n토요일,4',
    '품목,수량\n합계,3',
    '수량\n1\n"2',
    '품목,수량,가격\n가,1,2',
  ])
    assert(!read(text), text);
});
test('한 쌍의 원자료에서 처리율과 미처리 건수를 검산하며 목표치는 계산하지 않는다', () => {
  const t = { goal: '문의 60건 중 48건을 처리했어. 처리율과 미처리도 적어 줘.' };
  const doc = '처리율 80%, 미처리 12건';
  assert.equal(Office.processingCheck(t, doc).value, '80%');
  assert.match(Office.processingCheck(t, doc.replace('80', '85')).issue, /80%/);
  assert.match(Office.processingCheck(t, doc.replace('12', '15')).issue, /12건/);
  assert(!Office.processingCheck({ goal: t.goal.replace('처리했어', '처리 예정') }, doc));
  assert(!Office.processingCheck({ goal: t.goal + t.goal }, doc));
});
test('근거 범위는 본문의 모든 행을 확인하고 부정확한 참조에 조건별 사유를 남긴다', () => {
  for (const ids of ['L3~L6', 'L3-L6', 'L3–6', 'L3, L4'])
    assert(ui.parseEvidence('통과\n1|' + ids, ['집계'], tallyTable).ok);
  for (const ids of ['L1~L4', 'L2', 'L6~L3', 'L3~L99999999999', 'L7', 'L3, L9', '없는 인용문', '|---|']) {
    const detail = {};
    assert(!ui.parseEvidence('통과\n1|' + ids, ['집계'], tallyTable, detail), ids);
    assert.match(detail.reason, /1번 조건/);
  }
  const detail = {};
  assert(!ui.parseEvidence('통과\n1|L3', ['합계', '평균'], tallyTable, detail));
  assert.match(detail.reason, /2개.*1개/);
});

test('빈 줄과 구분선에는 인용 번호를 주지 않고 표의 모양과 행 순서는 유지한다', () => {
  const draft = tallyTable + '\n\n이번 주 집계';
  const context = { goal: tallyGoal, requests: [], choices: [], criteria: ['집계', '최저'] };
  const prompt = ui.reviewPrompt(context, draft, '');
  const rows = JSON.parse(prompt.split('\n').at(-1)).draft;
  assert.equal(Object.values(rows).join('\n'), draft);
  assert.equal(rows.layout2, '|---|---|---|');
  assert.equal(rows.layout7, '');
  assert.equal(rows.R6, '이번 주 집계');
  const parse = (evidence) => ui.parseEvidence(JSON.stringify({ status: '통과', evidence }), context.criteria, draft);
  assert.deepEqual([...parse(['R2', 'R4']).evidence], ['|합계|50개|12+0+9+24+5|', '|최솟값|0개 (화요일)|0|']);
  for (const invalid of [['R2', 'layout7'], ['R2', 'R7'], ['R2'], ['L2', 'R4']]) assert(!parse(invalid));
  assert(!parse(['R2', 'layout2']));
});
test('각 항목 한 문장인 보고에서 검산된 별도 지표만 합치고 새 정보와 원문 근거는 보존한다', () => {
  const goal = '주간 보고를 작성해 줘. 문의 60건 중 48건 처리. 처리율과 미처리 건수 계산. 각 항목은 한 문장씩.';
  const core =
    '성과: 문의 60건 중 48건을 처리했습니다.\n문제: 미처리 12건은 대기 중입니다.\n계획: 다음 주 재확인합니다.';
  const extra = core + '\n\n처리율 80%, 미처리 12건.';
  const result = Office.fitReport({ goal }, extra);
  assert.equal(result, core.replace('처리했습니다.', '처리했습니다(처리율 80%).'));
  assert(Office.reportIssue({ goal }, extra));
  assert(!Office.reportIssue({ goal }, result));
  for (const text of [
    extra + ' 금요일에 완료 예정.',
    extra.replace('80%', '77%'),
    extra.replace('12건.', '15건.'),
    extra.replace('미처리 12건은', '처리 대기는'),
  ])
    assert.equal(Office.fitReport({ goal }, text), text);
  assert.equal(Office.fitReport({ goal: goal + ' 처리율은 따로 써 줘.' }, extra), extra);
});

test('표의 근거는 잘못된 조건과 연결하지 않고 실제 인용만 문서 순서로 표시한다', () => {
  const entry = {
    reply: tallyTable,
    finalCheck: { evidence: ['|평균|10개|50 ÷ 5|', '|합계|50개|12+0+9+24+5|', '|평균|10개|50 ÷ 5|', '없는 문장'] },
  };
  assert.deepEqual([...ui.tableCitations(entry)], ['|합계|50개|12+0+9+24+5|', '|평균|10개|50 ÷ 5|']);
  assert.equal(entry.finalCheck.evidence.length, 4);
  assert.equal(ui.tableCitations({ ...entry, reply: '일반 문장' }), undefined);
});

const Grounding = require('../ui/grounding.js');
const sourceContext = (goal, extra = {}) => ({ goal, edits: [], requests: [], choices: [], ...extra });
test('문의 성격과 구매 결정은 별개다. 발주 문구와 명시된 구매 상태는 남긴다', () => {
  const goal = '납기 문의 메일 작성. 확정된 발주가 아니야.';
  const text =
    '납품이 가능할까요?\n참고로 이번 문의는 확정된 발주가 아니며, 아직 구매 결정은 이루어지지 않았습니다.\n감사합니다.';
  const ctx = sourceContext(goal);
  assert.match(ui.reviewIssue(ctx, text), /구매 결정/);
  const result = Grounding.prepare(ctx, text);
  assert.equal(result, '납품이 가능할까요?\n참고로 이번 문의는 확정된 발주가 아닙니다.\n감사합니다.');
  assert.equal(ui.reviewIssue(ctx, result), '');
  assert.equal(Grounding.prepare(ctx, result), result);
  for (const more of [
    { edits: ['구매 결정은 아직 안 했어.'] },
    { source: '구매 결정은 아직 이루어지지 않았습니다.' },
  ]) {
    const supplied = { ...ctx, ...more };
    assert.equal(Grounding.prepare(supplied, text), text);
    assert.equal(Grounding.issue(supplied, text), '');
  }
});
test('이전 모델 답변, 추천, 확인 조건을 사용자 진술로 인정하지 않는다', () => {
  const claim = '내부 승인이 완료됐습니다.';
  const c = sourceContext('견적 문의 메일을 써 줘.', {
    reference: [claim],
    requests: [claim],
    choices: [claim],
    criteria: [claim],
  });
  assert.match(ui.reviewIssue(c, claim), /내부 승인/);
  assert.equal(ui.reviewIssue({ ...c, source: claim }, claim), '');
  assert.match(ui.reviewIssue({ ...c, source: claim, edits: ['내부 승인은 아직 보류 중이야.'] }, claim), /내부 승인/);
  assert.match(
    ui.reviewIssue({ ...c, choices: [`담당자 연락처 ${examplePhone}`] }, `담당자 연락처 ${examplePhone}`),
    /연락처/
  );
});
test('접수와 승인, 조치와 약속, 예정과 완료는 구분한다', () => {
  for (const [source, reply] of [
    ['교환 요청 접수', '교환이 승인되었습니다.'],
    ['환불 접수', '환불 처리가 완료됐습니다.'],
    ['계약 체결 예정', '계약을 체결했습니다.'],
    ['도입 여부 검토 중', '도입을 확정했습니다.'],
    ['예약 확정 아님', '예약 확정'],
    ['배송 지연', '내일 다시 발송하겠습니다.'],
    ['결과 확인 중', '확인 후 별도로 연락드리겠습니다.'],
    ['검토 중', '영업일 기준 3일 이내에 처리됩니다.'],
  ]) {
    assert(Grounding.issue({ goal: source + '을 고객 답장으로 작성해 줘.' }, reply), reply);
  }
  assert(
    !Grounding.issue({ goal: '진행 상황을 안내하는 메일. 금요일에 연락하겠다고 써 줘.' }, '금요일에 연락드리겠습니다.')
  );
  assert(
    !Grounding.issue(
      { goal: '관련 문의 답장에 교환 요청 접수만 안내해 줘.' },
      '교환 요청이 접수되었습니다. 불편을 드려 죄송합니다.'
    )
  );
});
test('근거 없는 원인과 날짜·시각·수량을 막고 근거 있는 변환과 창작은 허용한다', () => {
  const goal = '공지를 작성해 줘. 3월 8일 오후 2시, 참석자 20명.';
  for (const extra of [
    '원인은 서버 과부하입니다.',
    '자료 공급 지연 때문에 중단됐습니다.',
    '3월 9일',
    '오후 3시',
    '21명',
    '예산 30만 원',
  ])
    assert(Grounding.issue({ goal }, extra), extra);
  assert.equal(Grounding.issue({ goal }, '3월 8일 14:00에 20명이 참석합니다.'), '');
  assert.equal(Grounding.issue({ goal: '보고용으로 합계도 계산해 줘. 20건과 5건.' }, '총 25건입니다.'), '');
  assert.equal(
    Grounding.issue(
      { goal: '가상의 고객 상담 사례를 창작해 줘.' },
      '교환이 승인되었습니다. 2일 이내에 발송하겠습니다.'
    ),
    ''
  );
  assert.equal(
    Grounding.issue(
      { goal: '날짜와 함께 공지를 정리해 줘.', source: '4월 3일, 시스템 점검으로 인한 중단' },
      '4월 3일 시스템 점검으로 인해 중단됩니다.'
    ),
    ''
  );
});
test('근거 대조용 원본은 현재 업무의 직접 편집과 첨부만 사용하고 파일 누락 시 확인을 중단한다', () => {
  const turn = { prompt: '자료를 정리해 줘.', fileNames: ['가상.txt'], reply: '추측' };
  const more = [turn, { prompt: '승인 완료', decision: { label: '승인 완료' } }, { prompt: '검토 중' }];
  assert.equal(ui.authoredMaterial(more), undefined);
  ui.rememberDocuments(turn, [{ name: '가상.txt', text: '사용자 자료' }], '사용자 자료');
  const material = ui.authoredMaterial(more);
  assert.equal(material.source, '사용자 자료');
  assert.deepEqual([...material.edits], ['검토 중']);
  assert(!JSON.stringify(material).includes('승인 완료'));
  assert(!JSON.stringify(turn).includes('사용자 자료'));
});

test('원인 점검 질문, 요청한 서약, 원본에서 검산한 증감량은 새 사실로 오인하지 않는다', () => {
  assert(
    !Grounding.issue(
      { goal: '첨부 실적 분석', source: '생산량' },
      '- 정지 시간이 발생한 시점과 생산 감소 시점의 일치 여부'
    )
  );
  assert(!Grounding.issue({ goal: '가입 서약을 정리해 줘.' }, '자리를 확인하겠습니다.'));
  assert(!Grounding.issue({ goal: '정리해 줘. 30만 원' }, '300,000원'));
  const source = '라인,이전,현재\nA,45,35';
  const text = '|항목|이전|현재|증감|\n|---|---|---|---|\n|A|45개|35개|-10개|';
  const ctx = sourceContext('표로 정리', { source, changes: ui.verifiedChanges(text, source) });
  assert.equal(ui.reviewIssue(ctx, text), '');
  assert(Grounding.issue(ctx, text + '\\n예산 300만 원'));
});

test('미정 안건을 확정으로 바꾸거나 기록에 없는 후속 업무를 붙이지 않는다', () => {
  const ctx = sourceContext('회의 기록에서 결론과 남은 업무를 정리해 줘.', {
    source: '도입 여부는 결론을 내리지 않았다. 수요는 지은이 조사한다.',
  });
  const note = '도입 여부는 아직 결정되지 않았습니다.\n- 지은의 수요 조사';
  assert.equal(ui.reviewIssue(ctx, note), '');
  assert.match(ui.reviewIssue(ctx, '도입 여부는 이미 결정되었습니다.'), /도입 결정/);
  const action = '1. 지은의 조사 결과 확인 및 반영';
  assert.match(ui.reviewDoubt(ctx, note + '\n' + action), /후속 업무/);
  assert.equal(ui.reviewIssue({ ...ctx, edits: ['조사 결과는 확인 후 반영하기로 했어.'] }, action), '');
  assert.equal(ui.reviewIssue({ ...ctx, edits: ['후속 조치도 제안해 줘.'] }, '제안\n' + action), '');
  assert.equal(ui.reviewIssue(ctx, '조사 결과는 아직 확인하지 않았습니다.'), '');
});

test('답장 전체 문장 상한은 인사까지 세고 단락별 한도나 수정 전 상한은 제외한다', () => {
  const ctx = sourceContext('고객에게 답장 본문을 세 문장 이내로 작성해 줘.');
  const doc = '접수됐습니다. 불편을 드려 죄송합니다. 사진을 보내 주세요.';
  const four = '안녕하세요, 고객님. ' + doc;
  assert.match(ui.reviewIssue(ctx, four), /4문장.*3문장/);
  assert.equal(ui.reviewIssue(ctx, doc), '');
  assert.equal(ui.reviewIssue({ ...ctx, edits: ['4문장 이하로 변경해 줘.'] }, four), '');
  assert.equal(ui.reviewIssue({ ...ctx, edits: ['문장 수 제한은 없애 줘.'] }, four), '');
  for (const goal of ['항목마다 세 문장 이내로 작성', '표 아래는 두 문장 이내로 요약', '각 문단은 2문장 이하']) {
    assert.equal(ui.reviewIssue(sourceContext(goal), four), '');
  }
});

test('새로 추가한 성분과 미상 사유, 빠진 등장인물을 원문 기준으로 점검한다', () => {
  const check = (goal, draft, edits = [], source) =>
    ui.reviewIssue({ goal, edits, source, requests: [], choices: [] }, draft);
  const menu = '딸기 스무디 맛을 메뉴판에 소개해 줘.';
  assert.match(check(menu, '딸기와 진한 요구르트의 조합.'), /요구르트/);
  assert.match(check(menu, '바나나가 더해진 메뉴입니다.'), /바나나/);
  assert.equal(check(menu, '달콤함과 상큼함의 조합.'), '');
  assert.equal(check(menu, '바나나가 더해진 메뉴입니다.', [], '재료는 딸기와 바나나'), '');
  assert.equal(check('새로운 메뉴 조합을 제안해 줘.', '바나나가 더해진 메뉴입니다.'), '');
  const unknown = '이 도자기의 작가는 알 수 없어. 전시 문구를 써 줘.';
  assert.match(check(unknown, '작가의 이름이 남아 있지 않다.'), /작가/);
  assert.equal(check(unknown, '작가는 알려져 있지 않습니다.'), '');
  assert.equal(check(unknown, '작가의 이름이 기록되어 있지 않다.', [], '작가의 이름이 기록되어 있지 않음.'), '');
  const story = '바다를 나는 펭귄이 등장하는 이야기를 써 줘. 주인공 이름은 겨울이야.';
  assert.match(check(story, '겨울은 바다를 날았다.'), /펭귄/);
  assert.equal(check(story, '펭귄 겨울은 바다를 날았다.'), '');
  assert.equal(check(story, '물개 겨울은 바다를 날았다.', ['펭귄 대신 물개로 바꿔']), '');
});

test('직접 지정된 앞뒤 관계와 선택한 형식을 대조하고 명시적 변경을 우선한다', () => {
  const goal = '라온은 나래 다음이고 나래는 가람 다음이야. 순서를 화살표로 보여 줘.';
  const context = { goal, choices: [], requests: [] };
  assert.match(ui.reviewIssue(context, '나래 → 라온 → 가람'), /순서/);
  assert.match(ui.reviewIssue(context, '가람 → 라온'), /순서/);
  assert.equal(ui.reviewIssue(context, '가람 → 나래 → 라온'), '');
  const edit = { goal: '세 제품의 장단점을 설명해 줘.', choices: ['단점을 표로 정리하기'], requests: [] };
  assert.match(ui.reviewIssue(edit, '종류별로 무게가 다릅니다.'), /표/);
  assert.equal(ui.reviewIssue(edit, '| 제품 | 단점 |\n|---|---|\n| 하나 | 무겁다 |'), '');
  assert.equal(ui.reviewIssue({ ...edit, edits: ['표 대신 문장으로 바꿔 줘.'] }, '서술문입니다.'), '');
  assert.equal(ui.reviewIssue({ ...edit, choices: ['도표로 정리할지 확인하기'] }, '서술문입니다.'), '');
  const phrase = { ...edit, choices: ['본문에 해류 순환이라는 표현을 넣어 주세요', '표현 점검하기'] };
  assert.match(ui.reviewIssue(phrase, '해류는 순환합니다.'), /해류 순환/);
  assert.equal(ui.reviewIssue(phrase, '해류 순환에 대해 알아봐요.'), '');
});

test('원문 순서를 깨는 보완안과 깨진 인용 응답을 승인하지 않고 실제 사유를 알린다', async () => {
  const entry = { prompt: '준은 솔 다음이야. 순서를 화살표로 써 줘.', reply: '솔 → 준', criteria: ['순서'] };
  const env = offlineReview(entry, '');
  const attempts = ['보완\n준 → 솔', '확인\n1|L1', '1|L1'];
  const prompts = [];
  env.reviewText = async (_, prompt) => {
    prompts.push(prompt);
    return attempts.shift();
  };
  await env.saveFinal(entry, entry);
  assert.equal(prompts.length, 3);
  assert(prompts.every((p) => JSON.parse(p.split('\n').at(-1)).draft.L1 === entry.reply));
  assert.equal(entry.finalCheck.ok, false);
  assert.match(entry.finalCheck.reason, /판정.*근거|근거.*판정/);
  assert.deepEqual(env.downloads, []);
});

test('과거 모델이 붙인 잘못된 규칙은 재검토에서 복원하지 않고 원래 이력은 유지한다', async () => {
  const prompt = '해안에서 관찰한 파도에 대해 한 줄로 써 줘.';
  const task = {
    id: 'sample',
    goal: prompt,
    edits: [],
    decisions: [],
    rules: [['each', '해안']],
    checks: ['파도를 묘사한다'],
  };
  const entry = { prompt, task, reply: '파도가 밀려온다.', criteria: task.checks };
  const env = offlineReview(entry, '통과\n1|L1');
  await env.saveFinal(entry, entry);
  assert.equal(entry.finalCheck.ok, true);
  assert.deepEqual(env.downloads, [entry.reply]);
  assert.deepEqual(task.rules, [['each', '해안']]);
});

test('수량 근거가 서로 뒤바뀌거나 단위가 같아도 값이 다르면 통과하지 않는다', () => {
  const criteria = ['노랑 재고 20개', '회색 재고 6개'];
  const draft = '노랑 20개\n회색 6개';
  assert.equal(ui.parseEvidence('통과\n1|L2\n2|L1', criteria, draft), undefined);
  assert(ui.parseEvidence('통과\n1|L1\n2|L2', criteria, draft)?.ok);
  assert.match(
    ui.recordedEvidenceIssue({ reply: draft, criteria, finalCheck: { evidence: ['노랑 20개', '노랑 20개'] } }),
    /수량/
  );
});

test('선택한 비교·단계별 설명의 누락과 제공되지 않은 정보의 상태 단정을 구분한다', () => {
  const ctx = {
    goal: '구독은 월 단위야. 문답으로 써 줘.',
    requests: [],
    choices: ['구독과 구매의 차이를 문답으로 비교하기'],
  };
  assert.match(ui.reviewIssue(ctx, '구독은 월 단위입니다.'), /구매/);
  assert.equal(ui.reviewIssue(ctx, '구독은 월 단위이며 구매는 정보가 없습니다.'), '');
  const plan = { goal: '총 32명에서 이탈 7명과 결석 3명을 빼 줘.', requests: [], choices: ['계산을 단계별로 설명'] };
  assert.match(ui.reviewIssue(plan, '32 - 7 - 3 = 22명'), /단계/);
  assert.equal(ui.reviewIssue(plan, '이탈 7명을 빼면 25명, 결석 3명을 제외하면 22명입니다.'), '');
  const event = { goal: '내일 행사 안내문 작성', requests: [], choices: [] };
  assert.match(ui.reviewIssue(event, '내일 행사입니다. 준비물은 확정되지 않아 공지에 포함하지 않았습니다.'), /확정/);
  assert.equal(
    ui.reviewIssue(
      { ...event, goal: event.goal + ' 준비물은 미정.' },
      '준비물은 확정되지 않아 공지에 포함하지 않았습니다.'
    ),
    ''
  );
});

test('이름만 바꿔 달라는 요청 후 확인 답변이 본문을 대체하면 원문과 대조한다', () => {
  const goal = '나비 구름이가 들판을 나는 짧은 동화';
  const edit = '주인공 이름만 햇살이로 바꿔 줘.';
  const first = { prompt: goal, reply: '나비 구름이는 들판 위를 날았다. 구름이는 꽃을 보았다.' };
  const second = { prompt: edit, continuesTask: true, reply: first.reply.replaceAll('구름이', '햇살이') };
  const latest = { prompt: '이름 확인', decision: { label: '이름 확인' }, reply: '햇살이입니다.' };
  const chat = { entries: [first, second, latest] };
  assert.match(ui.localReviewIssue(chat, latest), /본문/);
  latest.reply = second.reply;
  assert.equal(ui.localReviewIssue(chat, latest), '');
  latest.reply = second.reply.replace('햇살이는', '햇살이가');
  assert.match(ui.localReviewIssue(chat, latest), /본문/);
});

test('보완 후 근거 검토 실패는 기존 본문에 대한 지적으로 표시하지 않는다', async () => {
  const entry = { prompt: '안내문을 써 줘.', reply: '본문', criteria: ['안내'] };
  const env = offlineReview(entry, '');
  const replies = ['보완\n새 본문', '통과\n1|L8', '통과\n1|L9'];
  env.reviewText = async () => replies.shift();
  await env.saveFinal(entry, entry);
  assert.equal(entry.reply, '본문');
  assert.match(entry.finalCheck.reason, /반영 전 보완안.*L9/);
  assert.equal(entry.finalCheck.ok, false);
  assert.deepEqual(env.downloads, []);
});

test('단순 확인은 검토 기능을 끈 경우에도 전체 문서와 대화 답변을 분리한다', async () => {
  const goal = '어제 운동한 이야기를 짧게 써 줘.';
  const base = { prompt: goal, reply: '아침에 산길을 따라 걸었다. 저녁에는 수영했다.', criteria: ['운동 이야기'] };
  const entry = { prompt: '운동 종목 확인하기', reply: '걷기와 수영입니다.', guided: true, criteria: ['확인'] };
  const chat = { entries: [base, entry] };
  const env = loadUI({
    activeChat: () => chat,
    operation: null,
    crypto: require('node:crypto'),
    status: { keyRevision: 8 },
  });
  const engine = vm.runInContext('TaskEngine', env);
  const label = entry.prompt;
  base.task = engine.reduce(null, { id: 'draft', goal, checks: base.criteria });
  engine.apply(base.task, { kind: 'document', actions: [[1, 'check']], rules: [] }, [label], base.reply);
  env.commitVersion(chat, base, base.reply, '첫 초안');
  base.next = { screened: true, options: [label] };
  const choice = { label, action: env.boundAction(base, label) };
  entry.decision = { label, operation: choice.action.op };
  assert.equal(env.actionRequest(label, choice, base), label);
  await env.materialize(chat, entry, base, choice, 8);
  assert(entry.discussion);
  assert.equal(entry.artifact, base.artifact);
  assert.equal(entry.reply, '걷기와 수영입니다.');
  assert.equal(entry.task.decisions.at(-1).label, label);
});

test('수식의 단위 생략과 직접 정정한 수량은 허용하고 무관한 수정은 인용 근거를 바꾸지 않는다', () => {
  assert.equal(ui.citationIssue('한 묶음 11장씩', '11 × 4 = 44장'), '');
  assert.equal(ui.citationIssue('수량이 17개', '수량 23개', undefined, ['수량만 23개로 고쳐 줘.']), '');
  assert.match(ui.citationIssue('수량이 17개', '수량 23개', undefined, ['상자만 23개로 고쳐 줘.']), /수량/);
});

test('통과 응답이 반복돼도 보완 과정의 숫자·순위·기호 손실을 승인하지 않는다', async () => {
  for (const [prompt, reply, bad] of [
    ['파일 이름 두 개를 각각 한 줄로. 숫자는 빼 줘.', '하늘\n바다', '1. 하늘\n2. 바다'],
    [
      '공동 순위를 표시해 줘. 배 8개, 감 4개, 귤 4개.',
      '배 8개 1위\n감 4개 공동 2위\n귤 4개 공동 2위',
      '배 8개 공동 1위\n감 4개 공동 2위\n귤 4개 공동 2위',
    ],
    ['경로를 화살표로 보여 줘.', '입구 → 강당', '입구에서 강당으로'],
  ]) {
    const entry = { prompt, reply, criteria: ['내용'] };
    const env = offlineReview(entry, '');
    const replies = ['보완\n' + bad, '통과\n1|L1', '통과\n1|L1'];
    env.reviewText = async () => replies.shift();
    await env.saveFinal(entry, entry);
    assert.deepEqual(env.downloads, [reply]);
    assert.equal(entry.reply, reply);
  }
});

test('과거 보류의 원래 사유와 현재 기기 판정을 분리하고 자동 승인이나 전송을 하지 않는다', () => {
  const entry = {
    prompt: '내용을 한 줄로 써 줘.',
    reply: '한 줄입니다.',
    finalCheck: { ok: false, reason: '예전 보류 사유', ruleVersion: 1 },
  };
  const env = offlineReview(entry, '통과');
  const before = JSON.stringify(entry);
  const rendered = [];
  env.element = (tag, text) => ({
    tag,
    text,
    dataset: {},
    append(...children) {
      rendered.push(...children);
    },
  });
  env.appendSourceNotice = () => {};
  env.qualityStatus(env.element('div'), entry);
  assert.equal(JSON.stringify(entry), before);
  assert.equal(env.requests, 0);
  assert(rendered.some((el) => el.dataset.quality === 'hold'));
  assert(rendered.some((el) => el.text?.includes('예전 보류 사유')));
  assert(rendered.some((el) => el.text?.includes('기기 검사')));
  assert.deepEqual(env.downloads, []);
});

test('검증받은 후보만 동작에 연결하며 외부에서 만든 문구와 잘못된 인덱스는 추가할 수 없다', () => {
  const engine = vm.runInContext('TaskEngine', ui);
  const nonce = require('node:crypto').randomUUID();
  const labels = ['첫 항목 ' + nonce + ' 검토', nonce + ' 문단을 표로 바꾸고 확인', nonce + ' 편집'];
  const task = engine.reduce(null, { goal: '자료를 정리해 줘.', id: nonce });
  engine.apply(
    task,
    {
      rules: [],
      actions: [
        [2, 'check'],
        [1, 'check'],
        [2, 'edit'],
        [6, 'repair'],
        ['새 문구', 'edit'],
      ],
    },
    labels,
    '내용'
  );
  assert.deepEqual(Array.from(task.actions, (a) => a.label).sort(), labels.slice(0, 2).sort());
  assert.equal(task.actions.find((a) => a.label === labels[1]).op, 'edit');
  assert.equal(task.actions.find((a) => a.label === labels[0]).op, 'check');
  assert.deepEqual(
    Array.from(
      engine.apply(engine.reduce(null, { goal: '자료' }), { rules: [], actions: [[1, 'edit']] }, [], '내용').actions
    ),
    []
  );
});

test('검토 판정 키와 번호가 다른 형식이어도 실제 행의 근거만 승인한다', () => {
  const parse = (raw) => ui.parseEvidence(raw, ['개장', '마감'], '문 열기\n문 닫기');
  assert.deepEqual(
    [...(parse('{"verdict":"통과","evidence":["1|L1","2|L2"]}')?.evidence || [])],
    ['문 열기', '문 닫기']
  );
  assert(parse('{"status":"PASS","evidence":["L1","L2"],"reason":null}')?.ok);
  for (const bad of [
    '{"verdict":"통과","status":"FAIL","evidence":["L1","L2"]}',
    '{"status":"FAIL","status":"PASS","evidence":["L1","L2"]}',
    '{"verdict":"통과","evidence":["2|L1","1|L2"]}',
    '{"status":"PASS","evidence":["L1","L2"],"reason":"검사 실패"}',
    '{"status":"PASS","evidence":["L1","L3"]}',
    '{"status":"PASS","evidence":["L1","L2"],"draft":"다른 문서"}',
    '{"status":"FAIL","evidence":["L1","L2"]}',
  ])
    assert(!parse(bad), bad);
  assert.equal(ui.parseReview('{"status":"FAIL","reason":"누락","evidence":["L2"]}')?.reason, '누락');
  assert(!ui.parseReview('{"status":"FAIL","status":"PASS"}'));
});
test('수정이 필요한 원문은 근거를 인용해도 승인되지 않고 한 번의 저장에 새 검토본만 받는다', async () => {
  const entry = { prompt: '두 줄로 적어 줘.', reply: '첫 줄\n두 번째 줄', criteria: [] };
  const env = offlineReview(entry, '');
  env.reviewText = async () => '{"verdict":"PASS","evidence":["1|L1"]}';
  await env.saveFinal(entry, entry);
  assert.equal(entry.finalCheck.ok, true);
  assert.equal(env.downloads.length, 1);
});
test('내용이 바뀌어도 기존 수량·형식과 변경된 원문을 재대조한다', () => {
  const check = (goal, text, edits = []) => ui.reviewIssue({ goal, edits, requests: [], choices: [] }, text);
  assert(check('은색은 재고 6개, 주황은 4개야. 각각 재고 문구를 작성해 줘.', '은색 재고 6개'));
  assert(check('은색은 재고 6개, 주황은 4개야. 각각 재고 문구를 작성해 줘.', '은색 4개\n주황 6개'));
  assert(!check('은색은 재고 6개, 주황은 4개야. 각각 재고 문구를 작성해 줘.', '은색 6개\n주황 4개'));
  assert(check('대기 순번 3개를 CSV만 줘.', '이름,번호\n민아,3\n[[VIBDLE_NEXT]{}'));
  assert(check('물 360ml, 가루 30g은 3인분이야. 같은 비율로 4인분 계량해 줘.', '물 1440ml, 가루 120g'));
  assert(!check('물 360ml, 가루 30g은 3인분이야. 같은 비율로 4인분 계량해 줘.', '물 480ml, 가루 40g'));
  assert(
    check(
      '한 줄에 9석씩 5줄이야. 고장 2석, 예약 20석. 고장 난 좌석은 예약하지 않았어. 추가 예약 가능한 수는?',
      '45 - 2 - 20 = 23석. 추가 예약 가능 수는 21석입니다.'
    )
  );
  assert(check('4월 110cm, 8월 132cm, 11월 145cm야. 구간별 증가량을 비교해 줘.', '4월~8월 12cm, 8월~11월 13cm 증가'));
  assert(!check('4월 110cm, 8월 132cm, 11월 145cm야. 구간별 증가량을 비교해 줘.', '4월~8월 22cm, 8월~11월 13cm 증가'));
});

test('점검할 문서가 원요청의 퀴즈 형식과 날짜 순서, 부정 조건을 어기면 저장을 막는다', () => {
  const check = (goal, text) => ui.reviewIssue({ goal, edits: [], choices: [], requests: [] }, text);
  assert(check('OX 퀴즈 한 문제와 정답을 써 줘.', '질문입니다.\nA. 하나\nB. 둘\n정답 A'));
  assert(!check('OX 퀴즈 한 문제와 정답을 써 줘.', '질문입니다. (O/X)\n정답 O'));
  assert(check('날짜순 정리. 10일에 검사, 7일에 준비.', '10일 검사\n7일 준비'));
  assert(!check('날짜순 정리. 10일에 검사, 7일에 준비.', '7일 준비\n10일 검사'));
  assert(check('교환 절차 정리. 배송은 다루지 마.', '배송은 제외합니다.'));
});
test('후속 작업은 직전 버전에서 이미 충족한 원문 수량을 잃을 수 없다', () => {
  const task = { goal: '소형은 재고 3개, 대형은 재고 8개야.', edits: [], rules: [] };
  const full = '소형 3개\n대형 8개';
  assert.equal(ui.losesRequirement?.(task, full, '소형 3개'), true);
  assert.equal(ui.losesRequirement?.(task, full, '대형 8개\n소형 3개'), false);
});

test('독립 재검토에 이전 검토자의 추측과 중복된 전송용 편집 지시를 섞지 않는다', () => {
  const ctx = {
    goal: '공지 한 줄',
    edits: ['한 줄로 줄여'],
    criteria: [],
    requests: ['초안 전체', '전송용 부가 설명'],
    choices: [],
    gaps: ['응답에서 추측한 문제'],
    audit: true,
    reference: ['이전 초안'],
  };
  const prompt = ui.textReviewPrompt(ctx, '공지입니다.', '', true);
  assert.doesNotMatch(prompt, /응답에서 추측|전송용 부가 설명|이전 초안/);
  assert.match(prompt, /한 줄로 줄여/);
});

test('간단한 판정도 실제 행과 조건의 개수·순서를 지키고 모순은 거절한다', () => {
  const draft = '연두 14개\n자주 2개';
  const check = (raw, checks = []) => ui.parseEvidence(raw, checks, draft);
  assert(check('PASS\nL1, L2')?.ok);
  assert(check('PASS\nL1\nL2', ['연두 14개', '자주 2개'])?.ok);
  assert(!check('PASS\nL2\nL1', ['연두 14개', '자주 2개']));
  for (const raw of ['PASS\nL3', 'PASS\nL1\nFAIL', 'PASS\nL1: 틀림', 'FAIL\nL2', 'PASS\nL1\n2|L2']) {
    assert(!check(raw), raw);
  }
  assert.equal(ui.parseReview('FAIL\n항목 누락')?.reason, '항목 누락');
});

test('완성본에서 메타 평가나 역할이 뒤바뀐 발화를 구분한다', () => {
  const check = (goal, text) => ui.reviewIssue({ goal, edits: [], requests: [], choices: [] }, text);
  assert(check('안내문을 써 줘.', '오늘은 휴무입니다.\n결과 확인: 요구 조건을 전부 반영했습니다.'));
  assert(!check('검토 메모도 포함해서 작성해 줘.', '진행 중\n검토 메모: 수정했습니다.'));
  const goal = '직원이 고객에게 사과하고 서류를 요청하는 대화문을 써 줘.';
  assert(check(goal, '**고객:** 죄송합니다. 서류를 보내주세요.\n**직원:** 고맙습니다.'));
  assert(!check(goal, '직원: 죄송합니다. 서류를 보내주세요.\n고객: 지금 보낼게요.'));
});

test('한 줄 판정은 순서에 맞는 행 ID와 실제 인용만 인정한다', () => {
  const check = (raw, conditions = []) => ui.parseEvidence(raw, conditions, '합계 12개\n잔여 3개');
  assert(check('PASS, L1, L2')?.ok);
  assert(check('PASS, L1, L2', ['합계 및 잔여 수량'])?.ok);
  assert(check('PASS L1: 합계 12개, L2: 잔여 3개', ['합계 12개', '잔여 3개'])?.ok);
  assert(check('PASS\nL1: 합계 12개')?.ok);
  assert(!check('PASS, L1', ['합계 12개', '잔여 3개']));
  assert(!check('PASS, L2, L1', ['합계 12개', '잔여 3개']));
  for (const bad of ['PASS L1: 잔여 3개', 'PASS L1: 합계 12개, FAIL', 'PASS L1, L0', 'PASS L1\nFAIL', 'PASS L1, 통과'])
    assert(!check(bad), bad);
});

test('수업 단계가 명확한 경우에만 분을 합계와 대조한다', () => {
  const goal = '목공 55분 체험 수업안을 작성해 줘.';
  const check = (text, edits = []) => ui.reviewIssue({ goal, edits, choices: [], requests: [] }, text);
  const body = '**1. 소개 (10분)**\n- 도구 소개\n**2. 만들기 (25분)**\n**3. 정리 (10분)**';
  assert.match(check(body + '\n총 55분'), /45분/);
  assert(!check(body.replace('25분', '35분')));
  assert(!check(body, ['수업 시간을 45분으로 변경해 줘.']));
  assert(!check(body + '\n4. 추가 토론'));
  assert(!check('도구를 소개하고 만들기 25분, 마지막 정리 10분을 포함합니다.'));
});
test('작성 자료에 없는 제품 원료의 품질과 자체 점검 메모는 검토에서 걸러낸다', () => {
  const check = (goal, text) => ui.reviewIssue({ goal, edits: [], choices: [], requests: [] }, text);
  const goal = '레몬차의 향을 메뉴판 문구로 써 줘.';
  assert(check(goal, '국내산 과일로 만들었습니다.'));
  assert(check(goal, '신선한 재료만 사용합니다.'));
  assert(!check('국내산 과일을 써. ' + goal, '국내산 과일로 만들었습니다.'));
  assert(!check(goal, '상큼한 향으로 시작하는 오후'));
  assert(check('독서회 공지를 써 줘.', '책을 가져오세요.\n[근거]\n- 안내가 원문과 일치합니다.'));
});

test('문답 개수는 번호만 붙인 진술문을 세지 않는다', () => {
  const check = (text) => ui.reviewIssue({ goal: '접수 절차를 두 문답으로 설명해 줘.', choices: [], requests: [] }, text);
  assert(check('**질문 1**\n접수해요.\n**질문 2**\n확인해요.'));
  assert(!check('문: 어떻게 접수하나요?\n답: 서면으로요.\n문: 답변은요?\n답: 내일입니다.'));
});

test('고객과 직원 양쪽에서 같은 증빙 제출을 요구하거나 완성본에 작성 지시가 남으면 보류한다', () => {
  const check = (goal, text) => ui.reviewIssue({ goal, edits: [], choices: [], requests: [] }, text);
  const goal = '직원이 사과하고 영수증을 요청하는 대화문을 써 줘.';
  assert(check(goal, '[직원]\n죄송합니다. 영수증을 보내 주세요.\n[고객]\n영수증을 보내주세요.'));
  assert(!check(goal, '[직원]\n죄송합니다. 영수증을 보내 주세요.\n[고객]\n영수증을 보내겠습니다.'));
  assert(check('빵의 계량표를 만들어 줘.', '- 밀가루 95g\n- 물 70ml'));
  assert(check('여행기를 써 줘.', 'I cannot fulfill this request.'));
});

test('첫 답변이 계획 실행 결과이면 다음 직접 정정도 검산에 포함한다', async () => {
  const goal = '학생 5명, 교사 3명 각각 1000원이야. 총액을 계산해 줘.';
  const base = { prompt: goal, reply: '8000원', plan: {}, criteria: ['합계'] };
  const entry = { prompt: '학생은 3명으로 정정해 줘.', reply: '총액은 6000원입니다.', continuesTask: true, guided: true, criteria: [] };
  const chat = { entries: [base, entry] };
  const env = loadUI({ activeChat: () => chat, operation: null, crypto: require('node:crypto'), status: { keyRevision: 1 } });
  await env.materialize(chat, entry, base, null, 1);
  assert.deepEqual([...entry.task.edits], [entry.prompt]);
  assert.equal(env.localReviewIssue(chat, entry), '');
  assert.match(Grounding.issue(env.authoredMaterial(chat.entries), '총액 계산 결과는 9000원.'), /6000/);
});
test('설명에 없는 인과관계와 검토 데이터가 본문에 섞이면 붙잡는다', () => {
  const check = (goal, text) => ui.reviewIssue({ goal, edits: [], requests: [], choices: [] }, text);
  const goal = '낡은 종이의 제작자는 미상이고 왼쪽에 낙인이 있다. 전시 캡션으로 써 줘.';
  assert(check(goal, '낙인이 있어 제작자를 알 수 없습니다.'));
  assert(!check(goal, '낙인이 있고 제작자는 미상입니다.'));
  assert(check('경비 합계를 알려 줘.', '총합 50원\nevidence: 20 + 30\nstatus: UNVERIFIED'));
});

test('이전 기록의 직접 정정은 복구하되 모델 버튼 문구를 원자료로 쓰지 않는다', () => {
  const goal = '분류해서 보여 줘.';
  const turns = [
    { prompt: goal, reply: '표', plan: {} },
    { prompt: 'A는 3명으로 바꿔 줘.', continuesTask: true },
    { prompt: '수량 4명', decision: { label: '수량 4명' }, continuesTask: true, task: { goal, edits: [] } },
  ];
  assert.deepEqual(Array.from(ui.authoredMaterial(turns).edits), [turns[1].prompt]);
});

test('본문 맨 앞에 복사된 작성 지시와 의도적인 인용을 구별한다', () => {
  const goal = '연습실 정리 순서를 세 줄로 작성해 줘.';
  const text = goal + '\n정리한다.\n청소한다.\n확인한다.';
  const check = (goal) => ui.reviewIssue({ goal, choices: [], requests: [] }, text);
  assert.match(check(goal), /지시/);
  assert(!check('원래 질문을 인용하고 답해 줘. ' + goal.replace('세 줄로 ', '')));
});

test('텍스트에 붙은 내부 계획은 분리하지만 사용자 문서로 요청한 JSON은 유지한다', () => {
  const raw = '안내문\n\n---\n\n{\n "review": false, "reason": "단일 작업"\n}';
  const engine = vm.runInContext('TaskEngine', ui);
  const t = engine.reduce(null, { goal: '소식을 알려 줘.' });
  assert.equal(engine.prepare(t, raw), '안내문');
  assert(ui.reviewIssue({ goal: t.goal, choices: [], requests: [] }, raw));
  assert.equal(engine.prepare({ ...t, goal: 'JSON 예시를 붙여 줘.' }, raw), raw);
  const content = '안내문\n{"review": false, "reason": "소개", "article": 1}';
  assert.equal(engine.prepare(t, content), content);
});
test('필수 단계 제목에 추가라는 동사가 있어도 시간 합계를 확인한다', () => {
  const goal = '목공 65분 체험 수업안을 작성해 줘.';
  const body = '**1. 소개 (15분)**\n**2. 부품 추가 (25분)**\n**3. 조립 (15분)**';
  assert.match(ui.reviewIssue({ goal, edits: [], choices: [], requests: [] }, body), /55분/);
});
test('대사를 추가하라는 지시 이후 실제 발화가 사라지면 보류한다', () => {
  const ctx = { goal: '짧은 동화를 써 줘.', choices: ['둘이 대화하는 장면을 추가해 줘.'], requests: [] };
  assert(ui.reviewIssue(ctx, '친구들은 물가에 앉아 있었다.'));
  assert(!ui.reviewIssue(ctx, '“내일 볼까?” 친구가 물었다.'));
  assert(!ui.reviewIssue({ ...ctx, edits: ['대사 없이 묘사해 줘.'] }, '친구들은 물가에 앉아 있었다.'));
});

test('동점인 항목의 순위를 구분하지 않으며 별도 표시된 공동 순위는 허용한다', () => {
  const ctx = { goal: '공동 순위를 적어 줘. 주황 9점, 빨강 6점, 연두 6점.' };
  assert(Office.rankIssue(ctx, '공동 순위:\n1. 주황 9점\n2. 빨강 6점\n3. 연두 6점'));
  assert(!Office.rankIssue(ctx, '1위 주황 9점\n공동 2위 빨강 6점\n공동 2위 연두 6점'));
  assert(!Office.rankIssue(ctx, '1. 주황 9점\n2. 빨강 6점, 연두 6점 (공동 2위)'));
  assert(Office.rankIssue(ctx, '주황 9점, 빨강 6점, 연두 6점.'));
  assert(!Office.rankIssue(ctx, '1위 주황 9점\n2위 빨강 6점\n2위 연두 6점'));
  assert(!Office.rankIssue(ctx, '|순위|색|점수|\n|---|---|---|\n|1|주황|9|\n|2|빨강|6|\n|2|연두|6|'));
});
test('일부 양만 바꾸는 제안도 사용자가 준 값 또는 비율 계산으로 뒷받침되어야 한다', () => {
  const engine = vm.runInContext('TaskEngine', ui);
  const t = engine.reduce(null, { goal: '3인분에 가루 120g, 물 180ml야. 같은 비율로 4인분을 계산해 줘.' });
  assert(!engine.compatible(t, '가루 ' + 480 + 'g으로 수정'));
  assert(engine.compatible(t, '가루 ' + 160 + 'g으로 수정'));
  assert(engine.compatible(t, '물 양 검토'));
});

test('개수를 직접 정정하면 머리말과 후보도 최신 수를 따라야 한다', () => {
  const engine = vm.runInContext('TaskEngine', ui);
  const t = { goal: '제목 세 개 만들어 줘.', edits: ['두 개만 남겨 줘.'], choices: [], requests: [] };
  assert(ui.reviewIssue(t, '제목 세 개입니다.\n1. 바다\n2. 산'));
  assert(!engine.compatible(t, '제목 하나 더 만들기'));
  assert(engine.compatible(t, '제목 다듬기'));
  assert(ui.reviewIssue(t, 'I am a foundation model. I do not write fiction.\n1. 바다\n2. 산'));
});
test('최신 정정과 충돌한 수량 후보를 제외하되 검토 요청은 허용한다', () => {
  const engine = vm.runInContext('TaskEngine', ui);
  const t = { goal: '학생 7명과 교사 3명 합계', edits: ['학생은 5명으로 정정'] };
  assert(!engine.compatible(t, '학생 ' + 7 + '명으로 계산'));
  assert(engine.compatible(t, '학생 5명 확인'));
  assert(engine.compatible(t, '교사 3명 확인'));
});

test('명확한 동작 세 개를 그대로 나열하면 역순 요구를 위반한다', () => {
  const ctx = { goal: '책을 사고 편지를 쓰고 밥을 먹었어. 역순으로 정리해 줘.', choices: [], requests: [] };
  assert(ui.reviewIssue(ctx, '1. 책 구매\n2. 편지 작성\n3. 밥 먹기'));
  assert(!ui.reviewIssue(ctx, '1. 밥 먹기\n2. 편지 작성\n3. 책 구매'));
  assert(!ui.reviewIssue({ ...ctx, edits: ['시간순으로 바꿔 줘.'] }, '책 구매\n편지 작성\n밥 먹기'));
});
test('제작자 미상과 미기재를 구분하고 근거 없는 구체적 위치를 거부한다', () => {
  const ctx = { goal: '제작자는 미상이야. 뒷면에 낙인이 있는 콜라주 전시 설명을 써 줘.', choices: [], requests: [] };
  assert(ui.reviewIssue(ctx, '제작자의 이름이나 서명이 명시되지 않았다.'));
  assert(ui.reviewIssue(ctx, '낙인이 작품 끝자락에 위치한다.'));
  assert(!ui.reviewIssue(ctx, '뒷면에 낙인이 있으며 제작자는 미상이다.'));
});

test('그룹 이름 끝의 글자와 조사를 구별해 정정값을 대조한다', () => {
  const engine = vm.runInContext('TaskEngine', ui);
  const t = { goal: '어린이 7명과 교사 3명 합계', edits: ['어린이는 5명으로 정정'] };
  assert(!engine.compatible(t, '교사 3명, 어린이 ' + 7 + '명 합계'));
  assert(engine.compatible(t, '어린이 5명 확인'));
  assert(!engine.compatible({ goal: '전기에 대한 OX 문제', edits: [] }, '용량을 묻는 짧은 질문'));
});

test('좌석 계산의 단위 생략은 검산된 식에서만 허용한다', () => {
  const goal = '한 줄에 9석씩 총 5줄. 고장 난 좌석 2석, 예약된 좌석 20석. 고장 난 좌석은 예약하지 않았어. 남은 좌석 수를 식과 함께 알려 줘.';
  const check = (s) => Grounding.quantityIssue({ goal }, s);
  assert(!check('45 - 2 - 20 = 23개'));
  assert(check('45 - 2 - 20 = 23개. 남은 좌석 수는 21개'));
  assert(check('45 - 2 - 20 = 21개'));
  assert(check('45 - 2 - 20 = 23명'));
});

test('불확실한 시각을 다른 언어의 오전·오후로 확정하거나 본문 언어가 바뀌면 저장하지 않는다', () => {
  const goal = '문에는 5시, 초대장에는 6시야. 정확한 행사 시각을 문의하는 메일을 써 줘.';
  const check = (draft, prompt = goal) => ui.reviewIssue({ goal: prompt, choices: [], requests: [] }, draft);
  assert(check('회신 문의\nThe notice shows 5 p.m. and the card says 6 p.m. We will update you later.'));
  assert(check('문에는 5 PM이라고 쓰여 있습니다. 어느 쪽이 맞을까요?'));
  assert(check('**확인**\nHello, we will send you the details when they become available.'));
  assert(!check('문에는 5시, 초대장에는 6시라고 되어 있는데 언제 시작하나요?'));
  assert(!check('Which time should we use for this event?', goal + ' 영어로 작성해.'));
});

test('명칭을 바꿔 되풀이한 작성 지시와 실제 대사를 구별한다', () => {
  const goal = '고양이 가을이가 골목을 둘러보는 이야기를 써 줘.';
  const edits = ['주인공의 이름만 여름이로 바꿔 줘.'];
  const check = (text) => ui.reviewIssue({ goal, edits, choices: [], requests: edits }, text);
  assert.match(check(goal.replace('가을이', '여름이') + '\n여름이가 골목에 들어섰다.'), /지시/);
  assert(!check('여름이가 모퉁이에서 속삭였다. “같이 걸어 줘.”'));
  assert(!check('내가 길을 잃으면 사람들에게 알려 줘. 여름이는 친구와 약속했다.'));
});

test('굵은 영문 장면 번호와 단계 접미사가 있는 시간표를 대조한다', () => {
  const ctx = { goal: '세 장면의 그림책을 만들어 줘.', edits: [], choices: [], requests: [] };
  const first = '**Scene 1: 아침**\n해가 떴다.';
  assert.match(ui.reviewIssue(ctx, first), /3개 장면/);
  assert(!ui.reviewIssue(ctx, first + '\n**Scene 2: 점심**\n더웠다.\n**Scene 3: 저녁**\n달이 떴다.'));
  ctx.goal = '초급 목공 수업을 50분으로 만들어 줘.';
  const short = '**1단계: 준비 (10분)**\n**2단계: 조립 (25분)**\n**3단계: 정리 (10분)**';
  assert.match(ui.reviewIssue(ctx, short), /45분/);
  assert(!ui.reviewIssue(ctx, short.replace('25분', '30분')));
  assert(!ui.reviewIssue(ctx, short.replace('조립', '동시 진행')));
});

test('OX를 제목에만 쓰고 선택형 답을 낸 문제는 승인하지 않는다', () => {
  const goal = '과학 OX 퀴즈 하나를 작성하고 마지막에 정답을 알려 줘.';
  const check = (text) => ui.reviewIssue({ goal, edits: [], requests: [], choices: [] }, text);
  assert.match(check('**OX 퀴즈**\n어느 쪽일까요?\n- □ 첫째\n- □ 둘째\n**정답:** □ 둘째'), /OX/);
  assert(!check('**OX 퀴즈**\n물은 액체인가요? (O/X)\n**정답:** O'));
  assert(!check('물은 기체인가요?\n정답은 X입니다.'));
});

test('대체 텍스트에 새 물체를 넣는 편집과 원래 물체의 설명 보충을 구별한다', () => {
  const engine = vm.runInContext('TaskEngine', ui);
  const t = { goal: '푸른 나무가 있는 그림의 대체 텍스트를 작성해 줘.', edits: [] };
  assert(!engine.compatible(t, '언덕에 꽃 두 개 배치하기'));
  assert(engine.compatible(t, '나무의 위치 설명 추가하기'));
  assert(engine.compatible({ goal: '그림을 수정해 줘.', edits: [] }, '언덕에 꽃 두 개 배치하기'));
});
test('검토 시 편집용 요청의 전체 복제는 거절하고 일반적인 제목은 허용한다', () => {
  const ctx = { goal: '짧은 업무 안내를 작성해 줘.', edits: [], requests: [], choices: [] };
  assert.match(ui.reviewIssue(ctx, '처음 요청\n자료\n직전 결과\n글\n수정 요청\n내용'), /편집 지시/);
  assert(!ui.reviewIssue(ctx, '수정 요청\n업무 양식을 작성해 주세요.'));
});

test('언어 이름을 제외하라는 번역 요청에서는 문장 뒤의 빈 번역 표지도 확인한다', () => {
  const goal = '짧은 인사를 두 언어로 번역해 줘. 언어 이름은 붙이지 마.';
  const check = (text) => ui.reviewIssue({ goal, edits: [], requests: [], choices: [] }, text);
  assert.match(check('Bonjour à toute la classe in English:  \nHello to the whole class in French:'), /언어 이름/);
  assert(!check('Bonjour !\nHello!'));
});

test('쉼표로 묶은 품목에 명시한 각각의 수량은 모든 품목에 적용한다', () => {
  const ctx = { goal: '판매량을 정리해 줘. 수박 6개, 오이 6개, 호박 3개.', edits: [], choices: [], requests: [] };
  const body = '1. 수박, 오이: 각각 6개\n2. 호박: 3개';
  assert(!ui.reviewIssue(ctx, body));
  assert(ui.reviewIssue(ctx, body.replace('6개', '5개')));
  assert(ui.reviewIssue(ctx, body.replace('각각', '합계')));
  assert(ui.reviewIssue(ctx, body.replace('호박: 3개', '수박: 3개')));
});

test('총 수업 시간이 맞아도 별도 요약의 분 단위 평균과 최댓값을 대조한다', () => {
  const ctx = { goal: '60분 수업안을 작성해 줘.', edits: [], requests: [], choices: [] };
  const body = '1. 소개 (10분)\n2. 실습 (30분)\n3. 발표 (20분)\n\n**시간 요약**\n- 평균: 20분\n- 최댓값: 30분';
  assert(!ui.reviewIssue(ctx, body));
  assert.match(ui.reviewIssue(ctx, body.replace('평균: 20분', '평균: 60분')), /평균/);
  assert.match(ui.reviewIssue(ctx, body.replace('최댓값: 30분', '최댓값: 60분')), /최댓값/);
});

test('수정 요청 뒤에 문장이 붙어도 작성용 프롬프트의 세 제목이 노출되면 보류한다', () => {
  const ctx = { goal: '안내를 작성해 줘.', edits: [], requests: [], choices: [] };
  assert.match(ui.reviewIssue(ctx, '처음 요청\n초안1\n직전 결과\n초안2\n수정 요청을 반영해 정리했습니다.'), /편집 지시/);
  assert(!ui.reviewIssue(ctx, '수정 요청을 반영해 정리했습니다.'));
});

test('이스케이프된 검토 상태를 업무 본문과 구분하며 JSON 예시는 허용한다', () => {
  const response = '{\\"status\\":\\"UNVERIFIED\\",\\"result\\":\\"데이터\\"}';
  const check = (goal) => ui.reviewIssue({ goal, edits: [], requests: [], choices: [] }, response);
  assert.match(check('결과를 정리해 줘.'), /검토 상태/);
  assert(!check('이스케이프된 JSON 예시를 작성해 줘.'));
});

test('구간별 차이가 맞더라도 시작값과 끝값에 반대되는 증감 표현을 검토에서 막는다', () => {
  const goal = '나무 키가 2월 64cm, 4월 76cm, 7월 81cm야. 구간별 성장량을 비교해 줘.';
  const ctx = {goal, edits:[], choices:['성장량 요약'], requests:[], rules:[]};
  const first = '**2월~4월**: 64cm에서 76cm로 12cm 증가';
  const next = '**4월~7월**: 76cm에서 81cm로 5cm 증가';
  const good = first + '\n' + next;
  assert(!ui.reviewIssue(ctx,good));
  assert(!ui.reviewIssue(ctx,'2월~4월: 76cm - 64cm = 12cm 증가\n4월~7월: 81cm - 76cm = 5cm 증가'));
  const wrong = good.replace('76cm에서 81cm로','81cm에서 76cm로');
  assert.match(ui.reviewIssue(ctx,wrong),/증감 방향/);
  assert.match(ui.reviewIssue(ctx,good.replace('12cm 증가','12cm 감소')),/증감 방향/);
  assert.match(Office.intervalIssue(ctx,first+'\n'+next.replace('증가','감소했습니다.')),/증감 방향/);
});

test('증감 방향은 동일 단위의 명시적인 두 수치로만 판단하고 인용과 부정은 제외한다', () => {
  const check = (text, goal='측정한 결과를 정리해 줘.', source='') =>
    Office.intervalIssue({goal,source,edits:[]},text);
  assert.match(check('12.5kg에서 10.2kg으로 2.3kg 증가했다.'),/증감 방향/);
  assert.match(check('−9℃에서 -3℃로 하락했다.'),/증감 방향/);
  assert.match(check('총 1,250명에서 1,590명으로 340명 감소'),/증감 방향/);
  assert.match(check('재고는 18개에서 12개로 늘었다.'),/증감 방향/);
  for (const text of [
    '2kg에서 600g으로 1.4kg 감소', '1분에서 90초로 증가', '45개에서 30개로 15개 감소했다.',
    '10개에서 9개로 증가하지 않았다.', '10개에서 9개로 1개 증가한 것이 아니다.',
    '10개에서 9개로 1개 증가?', '순위가 8위에서 3위로 상승했다.', '5개에서 5개로 증가',
    '20~30cm에서 25cm로 증가', '농도는 6%에서 3%로 4kg 증가',
    '“10개에서 9개로 1개 증가”라는 표현을 수정하세요.', '10개에서 9개 증가',
  ]) assert.equal(check(text),'',text);
  const original = '10개에서 9개로 1개 증가';
  assert(!check(original,'다음 기록을 옮겨 줘. '+original));
  assert(!check(original,'자료 내용을 정리해 줘.',original));
  assert(!check(original,'원문을 그대로 인용해 줘.'));
  assert.match(check(original+' \n별도 5개에서 7개로 감소','원문 기록은 '+original),/증감 방향/);
});

test('초대문은 실제로 명시된 연락 경로만 가리키고 선택한 장소 제안 요청을 전달한다', () => {
  const goal = '토요일 오후 3시 독서 모임 초대장을 써 줘. 장소는 아직 정해지지 않았어.';
  const text = '토요일 오후 3시 독서 모임에 초대합니다. 장소가 아직 확정되지 않았지만, 함께 정해 보면 좋겠습니다.';
  const ask = ' 모임에 좋은 장소를 추천해 주세요.';
  const contact = ' 참석을 원하시면 아래 연락처로 메시지를 보내세요.';
  const ctx = {goal, choices:['장소 제안 요청'], edits:[], requests:[]};
  assert.match(ui.reviewIssue(ctx, text + contact), /연락처/);
  assert.match(ui.reviewIssue(ctx, text), /장소/);
  assert.equal(ui.reviewIssue(ctx, text + ask), '');
  assert.equal(ui.reviewIssue({...ctx, choices:[]}, text), '');
  assert.equal(ui.reviewIssue({...ctx, edits:['장소 요청은 삭제해.']},text), '');
  const address = 'book@example.org';
  const withContact = {...ctx, source:'담당자 이메일 ' + address};
  assert.match(ui.reviewIssue(withContact,text + ask + contact), /연락처/);
  assert.equal(ui.reviewIssue(withContact,text + ask + contact + '\n' + address), '');
  assert.match(ui.reviewIssue(withContact,address + '\n' + text + ask + contact), /연락처/);
  assert.equal(ui.reviewIssue(withContact,address + '\n' + text + ask + contact.replace('아래','위')), '');
  assert.equal(Grounding.issue({goal:'임의로 만든 가상 인물의 대화 예시를 써 줘.'}, contact), '');
});

test('전시 설명은 관찰한 특징, 상징 해석, 연대 기록의 부재를 서로 구분한다', () => {
  const ctx = {
    goal:'오래된 책의 전시 캡션을 작성해 줘. 저자는 미상이고 표지에 꽃 문양이 있다. 시대를 추정하지 마.',
    choices:['보존 기록과 과거 의미를 설명하기'], edits:[], requests:[],
  };
  const text = '저자의 이름이 알려지지 않은 채 전해진 책입니다. 표지에 꽃 문양이 있습니다.';
  const symbolism = '꽃 문양은 이 책의 역사적 가치를 상징합니다.';
  const era = '연대에 대한 직접적인 정보는 포함되어 있지 않습니다.';
  const check = (extra, source='') => ui.reviewIssue({...ctx, source},text+' '+extra);
  assert.equal(check(''), '');
  assert.match(check(symbolism), /상징/);
  assert.match(check('꽃 문양이 특별한 의미를 나타냅니다.'), /상징/);
  assert.match(check(era), /연대|시대/);
  assert.match(check('제작 시기가 기록되어 있지 않습니다.'), /연대|시대/);
  assert.equal(check(era,era), '');
  assert.equal(check(symbolism,symbolism), '');
  assert.equal(check(symbolism, symbolism.replace('상징합니다.', '상징한다.')), '');
  assert.match(check(symbolism,'꽃 문양은 평화를 상징한다.'), /상징/);
  assert.match(check('이 책은 18세기에 제작된 것으로 보입니다.'), /시대|연대/);
  assert.match(check('이 책은 조선 시대에 제작되었습니다.'), /시대|연대/);
  assert.match(check('제작 연도에 대한 기록은 남아 있지 않습니다.'), /시대|연대/);
  assert.equal(check('어떤 의미를 상징하는지 확인할 수 없습니다.'), '');
  assert.equal(check('어느 시대의 책인지는 알 수 없습니다.'), '');
  assert.equal(Grounding.issue({goal:'가상의 전시를 상상해서 캡션을 써 줘.'},symbolism), '');
  assert.equal(Grounding.issue({goal:'전시 작품의 상징을 자유롭게 해석해 줘.'},symbolism), '');
});

test('장소 미정 뒤에 확정 장소를 덧붙일 때는 직접 정정이나 원자료가 필요하다', () => {
  const goal = '수요일 동창 모임 초대장을 작성해 줘. 장소는 아직 정해지지 않았어.';
  const ctx = {goal, edits:[], choices:['장소 제안 요청'], requests:[]};
  const text = '장소는 확정되지 않았지만, 좋은 장소를 추천해 주세요. ';
  for (const end of ['장소는 도서관으로 확정됐습니다.', '현재는 중앙 도서관으로 결정됐습니다.', '모임 장소가 정해졌습니다.'])
    assert.match(ui.reviewIssue(ctx, text + end), /장소/, end);
  assert.match(Grounding.issue({goal},'장소가 확정되지 않았지만, 도서관으로 확정됐습니다.'), /장소/);
  for (const end of ['장소가 도서관으로 확정되면 좋겠습니다.', '날짜는 수요일로 확정됐습니다.', '장소는 아직 확정되지 않았습니다.', '장소가 정해졌다면 알려주세요.'])
    assert.equal(ui.reviewIssue(ctx, text + end), '', end);
  assert.equal(Grounding.issue({goal},'현재는 수요일로 확정됐습니다. 장소는 아직 미정입니다.'),'');
  const confirmed = '모임 장소는 도서관으로 확정됐습니다.';
  assert.equal(Grounding.issue({goal, source:'장소는 도서관으로 확정됐다.'}, confirmed), '');
  assert.equal(Grounding.issue({goal, edits:['장소가 도서관으로 확정됐어.']}, confirmed), '');
  assert.match(Grounding.issue({goal, source:'장소는 도서관으로 확정되지 않았다.'}, confirmed), /장소/);
  assert.match(Grounding.issue({goal, choices:[confirmed]}, confirmed), /장소/);
});

test('미상인 인물의 이름을 확정했다는 문구가 기존 미상 표현으로 가려지지 않는다', () => {
  const goal = '책의 전시 캡션을 써 줘. 저자는 알 수 없어.';
  const text = '저자의 이름이 알려지지 않은 채 전해진 책입니다. ';
  const end = '이제 저자는 한소리로 확인됐습니다.';
  for (const addition of [end,'현재 저자의 이름은 한소리로 밝혀졌습니다.', '저자는 한소리입니다.'])
    assert.match(Grounding.issue({goal},text+addition), /저자/, addition);
  assert.equal(Grounding.issue({goal,source:'저자는 한소리로 확인됐다.'},text+end), '');
  assert.match(Grounding.issue({goal,source:'저자는 이봄으로 확인됐다.'},text+end), /저자/);
  for (const ok of ['저자는 미상입니다.', '출판사는 봄출판사로 확인됐습니다.', '저자의 이름이 밝혀지지 않았습니다.', '공동저자는 한소리입니다.'])
    assert.equal(Grounding.issue({goal},text+ok),'',ok);
});

test('초대문의 빈 연락처 표식이나 만들어낸 주소로는 연락 안내를 뒷받침할 수 없다', () => {
  const goal = '독서 모임 초대장을 써 줘.';
  const invitation = '독서 모임에 초대합니다. 아래 연락처로 메시지를 주세요.\n';
  for (const placeholder of ['연락처: 미정','연락처: [이메일]','연락처: 없음','연락처: 홍길동','이메일: madeup@example.org'])
    assert.match(Grounding.issue({goal},invitation + placeholder),/연락처/,placeholder);
  for (const source of ['이메일: book@example.org','전화: '+examplePhone,'카카오톡: book_club','https://example.org/contact'])
    assert.equal(Grounding.issue({goal,source},invitation+source), '',source);
});

test('시대 추정을 금지한 전시 설명은 출처에 없는 왕조 시기도 거부한다', () => {
  const goal = '오래된 책의 전시 설명을 작성해 줘. 시대를 추정하지 마.';
  for (const text of ['조선 후기 제작된 것으로 보입니다.', '고려 말의 작품입니다.', '조선 초기에 제작됐습니다.'])
    assert.match(Grounding.issue({goal},text), /시대|연대/,text);
  const fact = '조선 후기 제작된 책입니다.';
  assert.equal(Grounding.issue({goal,source:fact},fact),'');
  assert.equal(Grounding.issue({goal},'독서 후기를 남긴 책입니다.'),'');
});

test('결정되지 않은 장소를 확정한 것처럼 쓰지 않고 명시된 장소 정정만 반영한다', () => {
  const goal = '독서 모임 초대장을 써 줘. 장소는 아직 결정되지 않았어.';
  const check = (text, extra={}) => Grounding.issue({goal,...extra}, text);
  const claim = '장소는 도서관으로 결정됐습니다.';
  assert.match(check(claim), /장소/);
  assert.match(check('장소가 아직 결정되지 않았지만, 별관으로 확정됐습니다.'), /장소/);
  assert.match(check('장소는 아직 결정되지 않았습니다. 지금은 도서관으로 확정됐습니다.'), /장소/);
  assert.match(check('장소는 아직 결정되지 않았습니다. 도서관으로 확정됐습니다.'), /장소/);
  assert.equal(check('장소는 아직 결정되지 않았습니다.'),'');
  assert.equal(check('장소는 결정되지 않았지만 일정은 확정됐습니다.'),'');
  assert.equal(check(claim,{source:'장소가 도서관으로 결정됐습니다.'}),'');
  assert.equal(check(claim,{edits:['장소는 도서관으로 확정됐어.']}),'');
});

test('등수의 숫자를 판매량으로 읽지 않고 각 품목의 실제 수량은 필수로 확인한다', () => {
  const goal = '과일 판매량을 정리해 줘. 귤 12개, 자두 1개.';
  const check = text => Grounding.quantityIssue({goal},text);
  const quantities = '귤 12개, 자두 1개. ';
  for (const suffix of ['귤은 1위, 자두는 2위.', '귤은 1 위이고 자두는 2 위입니다.','귤은 15위입니다.'])
    assert.equal(check(quantities + suffix),'',suffix);
  assert.match(check('귤 12개, 자두는 1위입니다.'),/수량/);
  assert.match(check(quantities+'귤은 15개입니다.'),/수량/);
  assert.match(check('귤은 12위, 자두는 1위.'), /수량/);
});

test('메뉴판의 혼합 재료를 감각 묘사나 곁들임 추천과 구별한다', () => {
  const goal = '검은콩 라테의 맛을 메뉴판에 소개해 줘.';
  const check = (text,extra={}) => ui.reviewIssue({goal,edits:[],choices:[],requests:[],...extra}, text);
  const blend = '진한 검은콩의 깊은 맛과 부드러운 우유가 조화를 이룹니다.';
  assert.match(check(blend), /우유.*재료/);
  assert.match(check(blend,{choices:['우유의 부드러움 강조']}), /우유/);
  assert.match(check(blend,{source:'우유처럼 부드러운 맛입니다.'}), /우유/);
  assert.match(check(blend,{edits:['우유는 들어가지 않아.']}), /우유/);
  assert.match(check('검은콩과 달콤한 시럽이 조화를 이룬 음료입니다.'), /시럽/);
  assert.match(check('따뜻한 두유와 검은콩이 조화를 이뤄요.'), /두유/);
  assert.equal(check(blend,{source:'원재료는 검은콩과 우유입니다.'}),'');
  assert.equal(check(blend,{edits:['우유도 들어가.']}),'');
  assert.equal(check(blend,{goal:goal+' 우유와 검은콩을 사용해.'}),'');
  assert.equal(check(blend,{goal:'카페 메뉴판에 실을 음료 조합을 추천해 줘.'}),'');
  assert.equal(check(blend,{goal:'다음 문장을 다른 말로 바꿔 줘.'}),'');
  const pair = '카페 메뉴인 매실차와 검은콩 라테의 맛을 고르기 쉽게 메뉴판 문구를 써 줘.';
  assert.match(check('**매실차**\n향긋한 매실 향\n\n**검은콩 라테**\n'+blend,{goal:pair}), /우유/);
  for (const text of ['고소함과 부드러움이 조화를 이룹니다.','우유처럼 부드러워요.',
    '우유를 닮은 풍미와 고소한 맛이 조화를 이룹니다.', '검은콩과 우유가 조화를 이루지 않습니다.',
    '검은콩과 우유가 조화를 이루나요?', '빵과 따뜻한 우유가 잘 어울려요.'])
    assert.equal(check(text),'',text);
});

test('음료의 맛과 만난 재료는 실제 조합과 페어링·비유·부정을 구별한다',()=>{
  const goal='카페 신메뉴인 검은콩 라테와 대추차 맛을 고를 수 있게 메뉴판 문구를 써 줘.';
  const ctx={goal,edits:[],choices:[],requests:[]};
  const intro='검은콩 라테: 진한 검은콩의 풍미';
  const line=intro+'와 부드러운 우유가 만난 특별한 경험.';
  const first='대추차: 달콤한 향이 나는 차.';
  const full=first+'  \n'+line;
  assert.match(ui.reviewIssue(ctx,full),/우유.*재료/);
  assert.match(Grounding.issue(ctx,'두유와 검은콩이 만나 고소한 맛을 냅니다.'),/두유/);
  assert.match(Grounding.issue(ctx,'고소한 맛과 시럽이 만나는 음료.'),/시럽/);
  assert.equal(Grounding.prepare(ctx,full),first+'  \n'+intro+'.');
  assert.equal(ui.reviewIssue(ctx,Grounding.prepare(ctx,full)),'');
  for(const text of ['부드러운 우유가 만난 듯한 고소함.', '우유가 만난 것처럼 고소해요.', '시럽과 우유가 만난 음료는 아닙니다.',
    '우유가 만나지 않는 풍미.', '우유가 만난다면 어떨까요?', '우유가 만난다면 부드러울 거예요.',
    '함께 곁들일 빵과 우유가 만난 추천 세트.', '빵과 우유가 만난 페어링을 추천해요.',
    '빵과 우유가 만난 조합을 함께 즐겨 보세요.', '초콜릿과 두유가 만난 맛이 아니에요.']) {
    assert.equal(Grounding.issue(ctx,text),'',text);
    assert.equal(Grounding.prepare(ctx,text),text);
  }
  for(const extra of [{source:'재료는 검은콩과 우유.'},{edits:['우유도 넣어.']},{goal:goal+' 우유도 넣었어.'},
    {goal:'메뉴판에 넣을 음료 페어링을 추천해 줘.'}]) {
    assert.equal(Grounding.issue({...ctx,...extra},line),'');
    assert.equal(Grounding.prepare({...ctx,...extra},line),line);
  }
  const mixed=line+' 달지 않아요.';
  assert.equal(Grounding.prepare(ctx,mixed),mixed);
});

test('인계문의 빈칸은 서식 요청 시에만 보존하고 별개 사실이 섞인 줄은 임의로 지우지 않는다',()=>{
  const goal='인계 메모를 써 줘. 열쇠는 책상 위에 있어.';
  const ctx={goal,edits:[],choices:[],requests:[]};
  const fact='열쇠는 책상 위에 있습니다.';
  const date='작성일: [날짜]';
  const user='[사용자 이름] 확인 및 기록 필요.';
  const draft='인계문\n'+date+'\n\n'+fact+'\n\n'+user;
  for(const bad of [date,user,'작성자: [이름]','[담당자 이름]이 열쇠를 받습니다.'])
    assert.match(Grounding.issue(ctx,fact+'\n'+bad),/빈칸/);
  assert.equal(Grounding.prepare(ctx,draft),'인계문\n\n'+fact);
  assert.equal(ui.reviewIssue(ctx,Grounding.prepare(ctx,draft)),'');
  const mixed=fact+'\n[사용자 이름] 확인 및 기록 필요. 출입문은 잠금 상태입니다.';
  assert.equal(Grounding.prepare(ctx,mixed),mixed);
  assert.match(Grounding.issue(ctx,mixed),/빈칸/);
  for(const extra of [{goal:goal+' 작성 양식으로.'},{edits:['이름과 날짜는 빈 칸으로 둬.']},
    {choices:['서식 만들기']},{goal:goal+' 날짜와 이름은 비워 둬.'},{source:draft},
    {goal:goal+' 날짜와 이름은 직접 채울 수 있게 해 줘.'},{goal:goal+' [날짜]와 [사용자 이름]을 넣어.'}]) {
    assert.equal(Grounding.issue({...ctx,...extra},draft),'');
    assert.equal(Grounding.prepare({...ctx,...extra},draft),draft);
  }
  assert.match(Grounding.issue({...ctx,goal:'[야간] '+goal},draft),/빈칸/);
  assert.match(Grounding.issue(ctx,fact+'\n· 작성일: [작성 날짜]'),/빈칸/);
  assert.equal(Grounding.prepare(ctx,fact+'\n· 작성일: [작성 날짜]'),fact);
});

test('상충하는 두 시각을 근거 없이 둘 다 미확정으로 단정하지 않는다', async () => {
  const goal = '독서회 시작 시간이 입장권에는 4시, 포스터에는 6시야. 어느 쪽도 확정하지 말고 문의 메일을 써 줘.';
  const ctx = {goal, edits:[],choices:[],requests:[],criteria:['시각 확인']};
  const intro = '입장권에는 4시, 포스터에는 6시로 나와 있습니다.';
  const question = '정확한 시작 시각을 알려 주세요.';
  const expected = intro+'\n'+question;
  for (const claim of ['두 시간 모두 현재 확정되지 않은 상태입니다.', '현재 두 시각 모두 미확정입니다.', '시작 시간은 아직 정해지지 않았습니다.']) {
    const raw = [intro,claim,question,'','—','*근거: 입장권과 포스터의 시각, 미확정 상태 강조*'].join('\n');
    assert.match(ui.reviewIssue(ctx,raw),/미확정|미정/);
    assert.equal(Grounding.prepare(ctx,raw), expected);
    assert.equal(Grounding.prepare({...ctx,source:claim},raw),raw);
    assert.ok(!Grounding.issue({...ctx,edits:[claim]},claim));
    const bad = intro+' '+claim+' '+question;
    assert.match(Grounding.issue(ctx,bad),/미확정|미정/);
    assert.equal(Grounding.prepare(ctx,bad),bad);
  }
  for (const q of ['일정이 미정인가요?', '혹시 시간이 아직 확정되지 않았다면 알려주세요.', '현재 어느 쪽인지 알 수 없습니다.', '정확한 시간이 확정되지 않았는지 확인 부탁드립니다.']) {
    assert.equal(Grounding.issue(ctx,intro+'\n'+q),'',q);
    assert.equal(Grounding.prepare(ctx,intro+'\n'+q),intro+'\n'+q);
  }
  assert.match(Grounding.issue(ctx,expected+'\n*근거: 안내된 시간 비교*'),/근거/);
  assert.equal(Grounding.prepare({...ctx,goal:goal+' 작성 근거도 적어 줘.'},expected+'\n*근거: 안내된 시간 비교*'),expected+'\n*근거: 안내된 시간 비교*');
  for (const extra of ['두 시간 중 실제 시간은 미정입니다.', '*근거: 안내된 시간 비교. 입구는 남쪽입니다.*']) {
    const mixed = expected+'\r\n'+extra+'  \r\n';
    assert.equal(Grounding.prepare(ctx,mixed),mixed);
    assert.ok(Grounding.issue(ctx,mixed));
  }
  assert.equal(ui.reviewIssue(ctx,expected),'');
  const raw = intro+'\n두 시간 모두 확정되지 않았습니다.\n'+question;
  const reviewed = await ui.evaluateReview(ctx,raw,{local:true,request:()=> '{"status":"PASS","evidence":["L1,L2"]}'});
  assert.ok(reviewed.ok,reviewed.reason);
  assert.equal(reviewed.draft,expected);
  assert.ok(!(await ui.evaluateReview(ctx,raw,{local:true,request:()=> 'FAIL'})).ok);
});

test('대체 텍스트는 묘사만 남기고 모델이 반복한 생성 지시문을 통과시키지 않는다', async () => {
  const scene = '회색 바탕 왼쪽에 녹색 원이 있고 오른쪽에 별 둘이 있는';
  const goal = scene+' 사진의 대체 텍스트를 한 문장으로 써 줘. 해석은 붙이지 마.';
  const ctx = {goal,edits:[],choices:[],requests:[],criteria:['사진 묘사']};
  const raw = scene+' 대체 텍스트를 한 문장으로 작성해 줘.';
  const expected = scene+' 사진입니다.';
  for (const text of [raw,goal,'대체 텍스트로 그림을 한 문장으로 설명해 주세요.',scene+' 이미지 설명을 작성하세요.'])
    assert.match(Grounding.issue(ctx,text),/대체 텍스트/,text);
  const result = await ui.evaluateReview(ctx,raw,{local:true,request:()=> '{"status":"PASS","evidence":["L1"]}'});
  assert.ok(result.ok,result.reason);
  assert.equal(result.draft, expected);
  const wrong = raw.replace('녹색','빨간색');
  assert.ok(!(await ui.evaluateReview(ctx,wrong,{local:true,request:()=> '{"status":"PASS","evidence":["L1"]}'})).ok);
  assert.equal(Grounding.issue(ctx,expected),'');
  assert.equal(Grounding.issue(ctx,'‘대체 텍스트를 작성하세요’라는 문구가 보이는 그림입니다.'),'');
  assert.equal(Grounding.issue({goal:'대체 텍스트를 요청할 프롬프트를 써 줘.'},raw),'');
});

test('초대장에 알리지 않은 후속 연락을 추가하지 않으며 명시적인 안내는 보존한다',()=>{
  const goal='내일 저녁 독서 모임 초대장을 써 줘. 장소는 아직 정해지지 않았어.';
  const ctx={goal,edits:[],choices:[]};
  for (const note of ['자세한 내용은 추후 알려드리겠습니다.', '상세 일정은 나중에 공지하겠습니다.', '자세한 일정은 추후 안내드리겠습니다.']) {
    const body='내일 저녁 독서 모임에 초대합니다. 장소는 아직 결정되지 않았습니다.';
    const raw=body+' '+note;
    assert.match(ui.reviewIssue(ctx,raw),/약속/);
    assert.equal(ui.fitInvitation(ctx,raw),body);
    assert.equal(ui.fitInvitation({...ctx,choices:['추후 공지 추가']},raw),raw);
    assert.equal(ui.fitInvitation({...ctx,goal:goal+' 자세한 사항을 알려드리겠다고 써 줘.'},raw),raw);
    assert.equal(ui.fitInvitation({...ctx,edits:['일정은 나중에 알린다고 써 줘.']},raw),raw);
    assert.equal(ui.fitInvitation({...ctx,source:note},raw),raw);
  }
});

test('인계문의 정확한 물건에만 위치 미상을 복구하고 임의의 날짜와 자기 검토를 분리한다',()=>{
  const goal='작업장 인계문을 작성해 줘. 노란 가방은 입구에 있고 검은 가방은 위치 미상. 둘 다 잠금 상태야.';
  const ctx={goal,edits:[],choices:[],requests:[],rules:[]};
  const facts='노란 가방은 입구에 있으며 잠금 상태이다.\n검은 가방은 위치 미상이며 잠금 상태이다.';
  const raw='인계문\n날짜: 미정  \n\n'+facts.replace('위치 미상','위치 미정')+'\n\n검토 결과, 제공된 설명과 실제 자료 간 일치 여부가 확인되었다. 사진은 첨부되지 않았다.';
  const fix=(c,txt)=>Grounding.prepare(c,ui.recoverDocument(c,txt));
  const repaired=fix(ctx,raw);
  assert.match(repaired,/검은 가방은 위치 미상이며/);
  assert.doesNotMatch(repaired,/날짜|검토 결과/);
  assert.equal(ui.reviewIssue(ctx,repaired),'');
  assert.match(Grounding.issue(ctx,facts+'\n날짜: 미정'),/날짜/);
  assert.match(Grounding.issue(ctx,facts+'\n검토 결과, 제공된 설명과 실제 자료 간 일치 여부가 확인되었다.'),/검토/);
  const requested={...ctx,goal:goal+' 날짜와 검토 결과도 작성해 줘.'};
  assert.match(fix(requested,raw),/날짜: 미정/);
  assert.match(fix(requested,raw),/검토 결과/);
  assert.match(fix(ctx,raw.replace('검은 가방은 위치', '노란 가방은 위치')),/노란 가방은 위치 미정/);
  const mixed = facts+'\r\n검토 결과, 제공된 설명과 실제 자료 간 일치 여부가 확인되었다. 열쇠는 책상 위에 있다.  \r\n';
  assert.equal(Grounding.prepare(ctx,mixed),mixed);
  assert.match(Grounding.issue(ctx,mixed),/검토/);
});

test('인계일을 결정하지 않았다고 사용자가 밝힌 경우 미정 상태를 유지한다',()=>{
  const ctx={goal:'인계일은 미정이야. 예산 검토가 진행 중이야. 이 내용을 반영한 인계 메모를 작성해 줘.'};
  const raw='인계일자: 미정\n예산 검토를 진행 중입니다.';
  assert.equal(Grounding.prepare(ctx,raw),raw);
  assert.equal(Grounding.issue(ctx,raw),'');
});

test('주최 측이 밝힌 결정 전 상태를 삭제하지 않는다',()=>{
  const goal='행사 시작이 표에는 3시, 초대장에는 4시야. 어느 쪽도 확정하지 말고 문의 메일을 써 줘.';
  const draft='표에는 3시, 초대장에는 4시로 나옵니다.\n시작 시간은 아직 정해지지 않았습니다.\n예정 시각을 알려 주세요.';
  for(const fact of ['아직 결정 전이라고 밝혔어.', '아직 시간을 정하지 못했어.', '확정 전이야.', '아직 정해진 게 없어.']){
    const ctx={goal:goal+' 주최 측은 '+fact+' 이 사실도 적어 줘.'};
    assert.equal(Grounding.prepare(ctx,draft),draft);
    assert.equal(Grounding.issue(ctx,draft),'');
  }
});

test('상충한 일정의 미확정 주장을 이유절과 상담 요약 안에서도 걸러낸다',async()=>{
  const ctx={goal:'시작 시간이 공지에는 1시, 문자에는 5시야. 어느 쪽도 확정하지 말고 문의를 써 줘.',
    choices:['시간 비교를 명확히 정리해'],edits:[],requests:[],criteria:['두 시각과 문의']};
  const rows='공지: 시작 시간 1시  \n문자: 시작 시간 5시';
  for(const claim of ['어느 쪽도 확정되지 않았으므로, 정확한 시작 시간에 대한 확인이 필요하다.',
    '양쪽 모두 미정이라 정확한 시간을 알려 주세요.', '시각이 아직 확정되지 않아 확인 부탁드립니다.',
    '일정이 확정되지 않은 관계로 알려주세요.', '현재 결정되지 않았기 때문에 다시 문의드립니다.']){
    const raw=rows+'\n'+claim;
    assert.match(Grounding.issue(ctx,raw),/미확정/,claim);
  }
  const summary=rows+'\n정확한 시작 시각 확인이 필요합니다.';
  assert.match(Grounding.issue(ctx,summary),/요청/);
  const raw='요청된 시간 비교 정리 결과\n\n'+rows+'\n어느 쪽도 확정되지 않았으므로, 정확한 시작 시간에 대한 확인이 필요하다.';
  const result=Grounding.prepare(ctx,raw);
  assert.match(result,/공지: 시작 시간 1시[\s\S]*문자: 시작 시간 5시[\s\S]*확인해 주세요/);
  assert.doesNotMatch(result,/정리 결과|확정되지/);
  assert.ok(!ui.reviewIssue(ctx,result));
  assert.equal(Grounding.prepare(ctx,raw.replace('확인이 필요하다.', '정문 앞에서 만나요.')),raw.replace('확인이 필요하다.', '정문 앞에서 만나요.'));
  for(const text of ['시각이 미정이라면 추후 알려 주세요.', '일정이 아직 확정되지 않아도 답변을 부탁드립니다.', '아직 확정되지 않았다면 언제 결정되나요?', '시간이 아직 미정인지 확인해 주세요.', '시작 시간이 확정되지 않았나요?','제가 정확한 시각을 알 수 없어 문의드립니다.'])
    assert.ok(!Grounding.issue(ctx,rows+'\n'+text),text);
  assert.ok(!(await ui.evaluateReview(ctx,raw,{local:true,request:()=> 'FAIL'})).ok);
});

test('대체 텍스트에 장면과 필드명이 두 번 붙으면 정확히 같은 장면만 한번 남긴다',()=>{
  const scene='초록색 배경 왼쪽에 큰 원 하나, 앞에 작은 원 둘이 있는';
  const ctx={goal:scene+' 그림의 대체 텍스트를 한 문장으로 써 줘.',edits:[],choices:[],requests:[]};
  const prefix=scene+' 그림의 대체 텍스트는 ';
  const body=scene+' 이미지입니다.';
  assert.equal(ui.recoverDocument(ctx,prefix+body),scene+' 그림입니다.');
  const changed=prefix+body.replace('초록색','갈색');
  assert.equal(ui.recoverDocument(ctx,changed),changed);
  assert.equal(ui.recoverDocument({...ctx,choices:['문구 그대로 유지']},prefix+body),prefix+body);
  assert.equal(ui.recoverDocument(ctx,prefix+body+' 부연 설명.'),prefix+body+' 부연 설명.');
});

test('맛이 재료와 함께 조화를 이룬다는 진술도 원자료와 대조한다',()=>{
  const goal='제주차의 맛을 메뉴판에 쓸 한 문장으로 적어 줘.';
  const sentence='제주차의 향이 따뜻한 두유와 함께 조화를 이룹니다.';
  assert.match(Grounding.issue({goal},sentence),/두유/);
  assert.ok(!Grounding.issue({goal:goal+' 두유가 들어 있어.'},sentence));
  assert.ok(!Grounding.issue({goal},sentence.replace('두유','산미')));
  assert.ok(!Grounding.issue({goal},sentence.replace('조화를 이룹니다','조화를 이루지 않습니다')));
  assert.ok(!Grounding.issue({goal:goal+' 페어링을 추천해 줘.'},sentence));
});

test('‘8일부터’를 날짜로 읽고 ‘3일부’는 읽지 않는다', () => {
  const wrong = line => ui.reviewIssue(sourceContext('교정은 8일, 인쇄는 10일이야. 작업 안내를 정리해 줘.'), line);
  assert.match(wrong('교정은 9일부터 합니다.\n인쇄는 10일에 합니다.'), /교정 날짜를 8일로/);
  assert.equal(wrong('교정은 8일부터 합니다.\n인쇄는 10일에 합니다.'), '');
  // "3일부 신문" is an edition, not a deadline for the work named beside it.
  assert.doesNotMatch(wrong('교정은 3일부 신문을 따릅니다.\n인쇄는 10일에 합니다.'), /교정 날짜를/);
});
