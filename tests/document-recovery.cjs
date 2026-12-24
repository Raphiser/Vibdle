'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ui = vm.createContext({});
for (const f of ['turns', 'task-engine', 'office', 'grounding', 'artifacts', 'guidance', 'quality'])
  vm.runInContext(fs.readFileSync('ui/' + f + '.js', 'utf8'), ui);
const engine = vm.runInContext('TaskEngine', ui);
function context(goal, edits = []) {
  const t = engine.reduce(null, { goal });
  t.edits = edits;
  engine.apply(t, null, [], '');
  return { ...t, choices: [], requests: edits };
}
const fix = (goal, text, edits) => ui.recoverDocument(context(goal, edits), text);
const issue = (goal, text) => ui.reviewIssue(context(goal), text);

test('only repair clock arithmetic for an exact activity and duration table', () => {
  const goal = '9시부터 10시까지 진행표를 만들어 줘. 연주 2개는 각각 15분, 합창 20분, 나머지는 인사야.';
  const draft = '**축하 행사**\n\n| 시간 | 활동 | 소요 시간 |\n|---|---|---|\n' +
    '| 09:00 - 09:15 | 연주 1 | 15분 |\n| 09:15 - 09:30 | 연주 2 | 15분 |\n' +
    '| 09:30 - 09:55 | 합창 | 20분 |\n| 09:55 - 10:05 | 인사 | 10분 |';
  assert.equal(fix(goal, draft), draft.replaceAll('09:55','09:50').replace('10:05','10:00'));
  for (const other of [draft.replace('연주 1','축사'), draft.replace('인사 |','인사 | 담당자 |'), draft+'\n예외 없음'])
    assert.equal(fix(goal, other), other);
  assert.equal(fix(goal,draft,['합창을 먼저 해 줘.']),draft);
  for (const constraint of ['합창은 두 연주 사이에 배치해.', '합창부터 먼저 진행해.', '합창이 마지막이야.']) {
    const revised = constraint + ' ' + goal;
    assert.equal(fix(revised,draft),draft);
    assert.equal(fix(revised,'시간 미정'),'시간 미정');
  }
  const picked = label => ui.recoverDocument({
    ...context(goal.replace('진행표', '지역 행사 진행표')),
    choices:[label], decisions:[{label, op:'edit'}]
  }, draft);
  assert.equal(picked('표 형식으로 지역 행사 기록 만들기'), fix(goal, draft));
  assert.equal(picked('표 형식으로 인사 시간 늘리기'), draft);
  assert.equal(picked('표로 다른 행사 기록 만들기'), draft);
});

test('only strip headings before review for ordered and aligned translations', () => {
  const goal='‘문을 열어 주세요’를 영어와 스페인어로 번역해서 그 순서대로 두 줄만 써 줘. 언어 이름은 붙이지 마.';
  const draft='**English:**\nPlease open the door.\n\n**Spanish:**\nAbra la puerta, por favor.';
  assert.equal(fix(goal,draft),'Please open the door.\nAbra la puerta, por favor.');
  for (const mismatch of [draft.replace('door','window'), draft.replace('open','shut'), draft.split('\n\n').reverse().join('\n\n')])
    assert.equal(fix(goal,mismatch),mismatch);
});

test('language headings survive a request to keep them or a negation about a different field', () => {
  const start = '‘문을 열어 주세요’를 영어와 스페인어로 번역해. ';
  const draft = 'English: Please open the door.\nSpanish: Abra la puerta, por favor.';
  for (const suffix of ['언어명은 쓰고 번호는 쓰지 마.', '언어 이름은 빼먹지 마.',
    '언어 이름을 빼지 말고 표기해.', '언어명은 적고 제목 붙이지 마.']) {
    const goal = start + suffix;
    assert.equal(fix(goal,draft),draft);
    assert.equal(ui.recoverDocument(context(goal),draft,true),draft);
    assert.ok(!issue(goal,draft));
    assert.ok(engine.compatible(context(goal),'언어명 추가'));
  }
  for (const suffix of ['언어 이름은 붙이지 마.', '언어명 없이 써 줘.', '언어 이름을 쓰지 말고 번역문만 줘.']) {
    const goal = start + suffix;
    assert.equal(fix(goal,draft),'Please open the door.\nAbra la puerta, por favor.');
    assert.match(issue(goal,draft),/언어 이름/);
    assert.ok(!engine.compatible(context(goal),'언어명 추가'));
    const edited = context(goal,['언어명은 다시 붙여 줘.']);
    assert.ok(engine.compatible(edited,'언어명 추가'));
    assert.ok(!ui.reviewIssue(edited,draft));
  }
  assert.ok(!engine.omitLanguageLabels('‘언어명을 쓰지 마’를 영어로 번역해 줘.'));
});

test('a declaration or conflicting plural in a translation is not evidence of an aligned request', () => {
  const goal = '‘문을 열어 주세요’를 영어와 스페인어로 번역해. 언어명 없이 써 줘.';
  const draft = 'English: Please open the door.\nSpanish: Abra la puerta, por favor.';
  for (const translation of [draft.replace('Please open the door','The door is open'),
    draft.replace('the door','the doors'), draft.replace('la puerta','las puertas')]) {
    assert.equal(fix(goal,translation),translation);
    assert.match(issue(goal,translation.replace(/^(English|Spanish): /gm,'')),/번역/);
  }
  for (const text of ['Could you please open the door?', 'Would you mind opening the door?', 'Open the door, please.']) {
    assert.equal(fix(goal,draft.replace('Please open the door.',text)),text+'\nAbra la puerta, por favor.');
  }
  const plural = draft.replace('the door','the doors').replace('la puerta','las puertas');
  assert.equal(fix(goal,plural),'Please open the doors.\nAbra las puertas, por favor.');
});

test('review retries, blind solving and verification share one three-request limit', async () => {
  const ctx = context('정답이 자전거인 수수께끼를 만들어 줘. 정답을 직접 쓰지 말고 서로 다른 단서 세 줄만 써 줘.');
  ctx.criteria = ['서로 다른 단서 세 줄만 써 줘.'];
  const draft = '앞뒤로 두 바퀴가 있어요.\n손잡이를 잡고 페달을 밟아요.\n길을 달려요.';
  const pass = '통과\n1|L1-L3';
  const verified = '{"L1":true,"L2":true,"L3":true}';
  const run = async (...responses) => {
    const calls = [];
    const result = await ui.evaluateReview(ctx, draft, {
      local: true,
      request: async (_, purpose) => {
        calls.push(purpose);
        return responses.shift();
      },
    });
    return { result, calls };
  };
  const success = await run(pass, '자전거', verified);
  assert(success.result.ok, success.result.reason);
  assert.equal(success.result.draft, draft);
  assert.deepEqual(success.calls, ['quality','recheck','recheck']);
  const cut = await run(null, pass, '자전거', verified);
  assert.equal(cut.result.ok, false);
  assert.match(cut.result.reason, /최대 3회/);
  assert.equal(cut.calls.length, 2);
  const wrong = await run(pass, '세발자전거', verified);
  assert(!wrong.result.ok);
  assert.equal(wrong.calls.length, 2);
  const unverified = await run(pass, '자전거', null, verified);
  assert(!unverified.result.ok);
  assert.equal(unverified.calls.length, 3);
});
test('review returns only a verdict and never mutates caller context or publishes its edits', async () => {
  const ctx = context('산책 안내문을 써 줘.');
  ctx.criteria = ['산책 안내'];
  ctx.reference = ['아침에 출발해요.'];
  const original = '산책 안내입니다.';
  const changed = '함께 산책해요.';
  const before = JSON.stringify(ctx);
  const run = (...responses) => ui.evaluateReview(ctx, original, {
    task: ctx, request: async () => responses.shift(), fitsPrompt: () => false,
  });
  const pass = await run('보완\n' + changed, '통과\n1|L1');
  assert(pass.ok, pass.reason);
  assert.equal(pass.draft, changed);
  assert.equal(JSON.stringify(ctx), before);
  const hold = await run('보완\n' + changed, '확인\n집결지가 빠졌어요.');
  assert(!hold.ok && hold.candidate);
  assert.equal(hold.draft, undefined);
  assert.equal(JSON.stringify(ctx), before);
});

test('parallel translations require distinct sentences even when both rows are cited', () => {
  const goal = '“문을 열어 주세요”를 영어와 프랑스어로 번역해 줘.';
  const same = 'English: Please open the door!\nFrançais: please open the door.';
  assert(ui.parseEvidence('PASS\nL1-L2', ['두 번역'], same)?.ok);
  assert.match(issue(goal, same), /같은 문장/);
  assert.match(ui.reviewIssue(context(goal, ['더 정중하게 써 줘.']), same), /같은 문장/);
  assert(!issue(goal, 'Please open the door.\nOuvrez la porte, merci.'));
  assert(!issue('“서울”을 영어와 프랑스어로 번역해 줘.', 'Seoul\nSeoul'));
  assert(!ui.reviewIssue(context(goal, ['영어로만 두 번 적어 줘.']), same));
});
test('emphasizing one item leaves the other in scope until the user withdraws it', () => {
  const goal = '새 음료인 딸기 소다와 청포도 소다의 맛을 메뉴판에 써 줘.';
  const ctx = {...context(goal), choices: ['딸기 소다만 강조해 줘.']};
  const one = '딸기 소다는 달콤해요.';
  assert.match(ui.reviewIssue(ctx, one), /청포도 소다/);
  assert(!ui.reviewIssue(ctx, one + ' 청포도는 산뜻해요.'));
  assert(!ui.reviewIssue({...ctx, edits: ['청포도 소다는 빼 줘.']}, one));
  assert(!ui.reviewIssue({...ctx, edits: ['딸기 소다만 남겨 줘.']}, one));
  assert.match(ui.reviewIssue({...ctx, edits: ['청포도 소다 삭제', '청포도 소다 다시 넣어 줘.']}, one), /청포도 소다/);
});
test('an object referenced in the text must still undergo its requested loss', () => {
  const ctx = {...context('여우가 주인공인 동화.'), choices: ['열쇠를 잃어버리는 장면 추가']};
  for (const text of ['여우가 열쇠를 쥐었다.', '여우가 열쇠를 잃어버리지 않았다.'])
    assert.match(ui.selectedEditIssue(ctx,text), /열쇠/);
  for (const text of ['여우가 열쇠를 잃었다.', '주머니에 있던 열쇠가 사라졌다.'])
    assert(!ui.selectedEditIssue(ctx,text));
  assert(!ui.selectedEditIssue({...ctx,edits: ['분실 장면은 빼 줘.']}, '여우가 열쇠를 쥐었다.'));
});

test('an explicit verdict can cite multiple exact pieces for one requirement, never inventing an ID', () => {
  const draft = '단풍 13개\n\n은행 4개';
  const check = (evidence) => ui.parseEvidence(JSON.stringify({status:'PASS', evidence}), ['재고 확인'], draft);
  for (const raw of [['L1','L3'], ['단풍 13개', '은행 4개'], ['단풍 13개, 은행 4개'], ['[L1,L3]']]) {
    const accepted = check(raw);
    assert(accepted?.ok, JSON.stringify(raw));
    assert.equal(accepted.references.length, 1);
    assert.equal(accepted.references[0].length, 2);
  }
  for (const bad of [['L1','L2'],['L1','L4'],['L1','FAIL'],['단풍 13개, 은행 5개'],['[L1,L0]']])
    assert(!check(bad));
  assert(!ui.parseEvidence('PASS\nL1', ['첫째','둘째'], draft));
});
test('citations with speaker and list markup are checked against the exact addressed line', () => {
  const draft = '**점원**: 도와 드릴까요?\n\n고객: 네.';
  const parse = (s) => ui.parseEvidence(s, ['점원 대사'], draft);
  assert(parse('PASS\nL1: 도와 드릴까요?')?.ok);
  assert(!parse('PASS\nL3: 도와 드릴까요?'));
  assert(!parse('PASS\nL1: 드릴까요?'));
  assert(!parse('PASS\nL1: 도와 드릴까요?\nFAIL'));
  assert(ui.parseEvidence('PASS\nL1, 1. 하늘\nL2, 2. 땅', ['첫째','둘째'], '1. 하늘\n2. 땅')?.ok);
  assert(!ui.parseEvidence('PASS\nL2, 1. 하늘\nL1, 2. 땅', ['첫째','둘째'], '1. 하늘\n2. 땅'));
});
test('a single checklist can cite the whole output only with exact content', () => {
  const check = (s) => ui.parseEvidence(s, ['두 줄'], '새벽\n저녁');
  assert(check('PASS\n새벽 , 저녁')?.ok);
  assert(check('PASS, L1, L2\n새벽\n저녁')?.ok);
  assert(!check('PASS, L1, L2\n새벽\n변조'));
  assert(!check('PASS\n저녁 , 새벽'));
  assert(!check('PASS\nL1\n검토 불가'));
});
test('reject clue repetition even when the same physical property is paraphrased', () => {
  const goal = '서로 다른 단서 세 줄로 수수께끼를 내 줘.';
  assert.match(issue(goal, '투명한 판이다.\n책상 위에 있다.\n빛이 통과한다.'), /단서/);
  assert(issue(goal, '동그랗다.\n동그랗다!\n굴러간다.'));
  assert(!issue(goal, '동그란 과일이다.\n나무에서 열린다.\n새콤한 맛이 난다.'));
  assert(!issue('짧은 산문을 써 줘.', '투명한 판이다.\n빛이 통과한다.'));
});
test('preserve source facts, correct an unambiguous formula and refuse extra assumptions', () => {
  const room = '한 줄에 11석씩 총 5줄이야. 고장 난 좌석 4석, 예약된 좌석 8석이야. 고장 난 좌석은 예약하지 않았어. 남은 좌석을 식과 함께 알려 줘.';
  assert.match(fix(room, '예약 가능한 수: 32석'), /43석/);
  assert.equal(fix(room + ' 할인은 별도야.', '보류'), '보류');
  const money = '학생 3명, 보호자 2명 각각 입장료는 1500원이야. 총액을 구해 줘.';
  assert.match(fix(money, '총액은 7500원입니다.', ['학생은 6명으로 정정해 줘.']), /12000원/);
  assert.equal(fix(money + ' 일부는 무료야.', '확인'), '확인');
  assert.match(fix('21시 20분 출발해서 3시간 15분 걸렸어. 도착 시각과 날짜를 알려 줘.', '알 수 없음'), /다음 날 00:35/);
});
test('derive ranking with ties and a unique precedence chain from user facts only', () => {
  const goal = '판매량을 많은 순으로 정리하고 공동 순위를 표시해 줘. 무 6개, 당근 12개, 배추 6개, 파 1개.';
  const result = fix(goal, '무 6개, 당근 12개, 배추 6개, 파 1개.');
  assert.match(result, /1위.*당근.*\n공동 2위.*무.*\n공동 2위.*배추.*\n4위.*파/);
  assert.equal(fix('라온은 다온 다음이고 다온은 가온 다음이야. 순서를 화살표 한 줄로 써 줘.', '라온 → 가온 → 다온'), '가온 → 다온 → 라온');
  assert.equal(fix('라온은 다온 다음이고 다온은 라온 다음이야. 순서를 화살표 한 줄로 써 줘.', '모호함'), '모호함');
});
test('apply direct edits to date order, labels and output format', () => {
  const body = '9일에 방역을 했습니다.\n4일에 점검을 했습니다.';
  assert.equal(fix('기록을 날짜순 두 줄로 정리해 줘. 9일 방역, 6일 점검.', body, ['점검은 4일로 정정해 줘.']), body.split('\n').reverse().join('\n'));
  const lineup = fix('예약 명단을 표로 정리해 줘. 봄 2명, 가을 8명.', '봄 2명, 가을 8명', ['표 대신 두 줄의 문장으로 바꿔 줘.']);
  assert.match(lineup, /봄.*2명.*\n가을.*8명/);
  assert(!lineup.includes('|'));
  const slogan = '1. 함께 나누기\n2. 함께 지키기\n3. 작은 노력';
  assert.equal(fix('환경 캠페인 표어 세 개를 써 줘.', slogan, ['두 개만 남기고 각각 함께라는 단어를 넣어 줘.']), slogan.split('\n').slice(0,2).join('\n'));
});
test('retain content when removing accidental prompts and unsupported metadata', () => {
  const goal = '그림의 대체 텍스트를 한 문장으로 써 줘.';
  assert.equal(fix(goal, goal + '\n\n왼쪽에 집이 있다.'), '왼쪽에 집이 있다.');
  assert.equal(fix('질문을 그대로 인용해 줘.', '질문을 그대로 인용해 줘.\n네.'), '질문을 그대로 인용해 줘.\n네.');
  assert.equal(fix('정비 메모를 인계문으로 작성해 줘.', '완료 전입니다.\n---\n[작성 날짜: 2031년 5월 2일]\n[작성자: 지원팀]'), '완료 전입니다.');
});
test('contract changes do not authorize an incompatible edit or erase an unedited line', () => {
  const t = context('식물 관찰 표어 다섯 개를 작성해 줘.', ['세 개만 남겨 줘.']);
  assert(!engine.compatible(t, '표어 3개 추가하기'));
  assert(engine.compatible(t, '표어 3개 맞춤법 확인'));
  const short = context('첫 줄은 아침에, 둘째 줄은 저녁에로 시작하는 두 줄짜리 시를 써 줘.');
  short.reference = ['아침에 비가 내린다\n저녁에 해가 진다'];
  assert.equal(ui.recoverDocument(short, '아침에 해가 뜬다'), '아침에 해가 뜬다\n저녁에 해가 진다');
});


test('conflicting quoted times retain attribution without a definitive time', () => {
  const goal = '행사 시각이 포스터에는 7시, 문자에는 8시야. 확정하지 말고 확인 문의를 작성해 줘.';
  assert.match(issue(goal, '두 곳이 다릅니다. 확인 부탁드립니다.'), /시각/);
  assert(issue(goal, '포스터에는 8시, 문자에는 7시라고 되어 있습니다. 확인해 주세요.'));
  assert(!issue(goal, '포스터에 7시, 문자에는 8시로 나옵니다. 확인해 주실 수 있나요?'));
  const fixed = fix(goal, '행사 시작 시각이 다릅니다. 확인 부탁드립니다.');
  assert.match(fixed, /포스터.*7시.*문자.*8시/);
  assert(!issue(goal, fixed));
});
test('recover a missing role and a metadata-free answer without changing named characters', () => {
  const goal = '여우가 나오는 그림책을 써 줘. 주인공 이름은 단비야.';
  const body = '단비는 잠에서 깨어났다.';
  assert.match(fix(goal, body), /여우 단비는/);
  assert.equal(fix(goal, '토끼 구름이는 잠에서 깨어났다.'), '토끼 구름이는 잠에서 깨어났다.');
  const desc = '대체 텍스트를 한 문장으로 써 줘. 해석은 하지 마.';
  assert.equal(fix(desc,desc + '  \n\n흰 상자가 있다.'), '흰 상자가 있다.');
});
test('preserve author-specified minutes and recompute the unallocated block', () => {
  const timetable = '9시부터 10시까지 진행표를 만들어 줘. 토론 3개는 각각 10분, 질의 15분, 나머지는 정리야.';
  const bad = '09:00~09:40 토론\n09:40~10:20 질의\n10:20~10:40 정리';
  const repaired = fix(timetable,bad);
  assert.match(repaired, /09:45.*10:00.*정리.*15분/);
  assert.equal(fix(timetable.replace('3개','6개'),bad), bad);
  const lesson = '초급 체험 수업을 55분으로 구성해 줘.';
  assert.match(fix(lesson,'1. 준비 (10분)\n2. 실습 (35분)\n3. 정리 (5분)'),/정리 \(10분\)/);
  assert.equal(fix(lesson, '1. 준비 (10분)\n2. 실습'), '1. 준비 (10분)\n2. 실습');
});
test('weekday assignments are derived from complete given pairs, not guessed', () => {
  const goal = '화요일 도윤, 목요일 민지, 일요일 바다가 청소하는 순서표를 만들어 줘.';
  const result = fix(goal, '화요일 도윤, 목요일 민지, 일요일 바다가 청소하는 순서표.');
  assert.match(result, /\| 화요일 \| 도윤 \|/);
  assert.match(result, /\| 일요일 \| 바다 \|/);
  assert.equal(fix(goal.replace('목요일 민지','목요일 미정'), '보류'), '보류');
});

test('direct instructions override invented omissions and an obsolete count in a checklist', () => {
  const t = context('제목 세 개를 만들어 줘.', ['두 개만 남겨 줘.']);
  t.checks = ['세 제목에 날짜가 포함된다.'];
  engine.apply(t, null, [], '');
  assert(!t.checks[0]?.includes('세 제목'));
  const q = context('공지에는 3시, 문자에는 5시야. 서로 달라서 확정하지 말고 문의해 줘.');
  q.checks = ['두 시각을 명시하지 않고 문의문을 작성한다.'];
  engine.apply(q, null, [], '');
  assert(!q.checks.some((c) => c.includes('명시하지 않고')));
});
test('source-attributed unknown facts must survive a new version', () => {
  const goal = '물건을 소개하는 전시 캡션을 써 줘. 기증자는 알 수 없고 바닥에 낙인이 있어.';
  assert(issue(goal, '바닥에 낙인이 있다.'));
  assert(!issue(goal, '기증자 미상. 바닥에 낙인이 있다.'));
});
test('direction signs preserve stated landmarks and explicit direction without guessing a turn', () => {
  const goal = '입구에서 왼쪽 통로를 따라 출구까지 간 뒤 오른쪽 마당으로 들어가. 세 개의 화살표 표지 문구를 써 줘.';
  const result = fix(goal, '길을 따라 이동하세요.');
  assert.match(result, /←.*통로.*\n.*출구.*\n→.*마당/);
  assert.equal(fix(goal.replace('오른쪽', '상황에 따라'), '경로를 확인하세요.'), '경로를 확인하세요.');
});
test('only accept quoted JSON evidence when the line and text agree', () => {
  const body = '천장 도색\n마루 교체';
  const check = evidence => ui.parseEvidence(JSON.stringify({status:'PASS', evidence}), ['작업 설명'], body);
  assert(check(['L1: 천장 도색', 'L2: 마루 교체']));
  assert(!check(['L2: 천장 도색']));
  assert(!check(['L1: 바닥 수리']));
});
test('fresh format repair uses current constraints, without repeating an invalid example', () => {
  const ctx = context('두 문답으로 유효 기간 5일을 설명해 줘.');
  ctx.criteria = ['유효 기간'];
  ctx.reference = ['다른 잘못된 초안'];
  const draft = '잘못된 예시';
  const prompt = ui.textReviewPrompt(ctx, draft, '', false);
  assert.match(prompt, /5일/);
  assert.doesNotMatch(prompt, /잘못된/);
  assert.match(ui.textReviewPrompt(ctx, draft, '', true), /잘못된 예시/);
});
test('blind clue check receives no answer or original choices and compares a whole answer', () => {
  const ctx = context('정답이 풍선인 수수께끼를 만들어 줘. 정답을 직접 쓰지 말고 다른 단서 두 줄만 써 줘.');
  const draft = '공기를 넣으면 커져.\n바늘에 찔리면 터져.';
  const puzzle = ui.blindPuzzle(ctx, draft);
  assert(!puzzle.prompt.includes('풍선'));
  assert(puzzle.accepts('정답: 풍선.'));
  assert(!puzzle.accepts('비눗방울 아니면 풍선'));
  assert(!ui.blindPuzzle({...ctx,edits:['정답을 다른 것으로 바꿔 줘.']}, draft));
});
test('drop only explicit translation labels when the requested language sequence matches', () => {
  const goal = '‘안녕하세요’를 프랑스어와 영어로 번역해 줘. 언어 이름은 붙이지 마.';
  const corrected = (s) => ui.recoverDocument(context(goal), s, true);
  assert.equal(corrected('**French:** Bonjour.\nEnglish: Hello.'), 'Bonjour.\nHello.');
  assert.equal(corrected('**French:**\nBonjour.\n\n**English:**\nHello.'), 'Bonjour.\nHello.');
  const ambiguous = 'French:\nBonjour.\nFrench:\nSalut.';
  assert.equal(corrected(ambiguous), ambiguous);
  assert.equal(corrected('Date: lundi.\nNote: Monday.'), 'Date: lundi.\nNote: Monday.');
  assert.equal(corrected('English: Hello.\nFrench: Bonjour.'), 'English: Hello.\nFrench: Bonjour.');
});
test('reapply a user-quoted replacement to each line when editing a list', () => {
  const goal = '제목 후보를 두 개 써 줘. 두 제목 모두 ‘새벽’을 포함해야 해. 제목 하나당 한 줄로 써 줘.';
  const edits = ['‘새벽’만 ‘아침’으로 바꿔 줘.'];
  assert.equal(fix(goal, '새벽의 소리\n아침의 길', edits), '아침의 소리\n아침의 길');
});
test('reorder explicitly labelled translations only with a complete unambiguous mapping', () => {
  const ctx = context('‘안녕’을 독일어와 영어로 번역해서 그 순서대로 써 줘. 언어 이름은 붙이지 마.');
  const edited = s => ui.recoverDocument(ctx, s, true);
  assert.equal(edited('English: Hello.\nGerman: Hallo.'), 'Hallo.\nHello.');
  assert.equal(edited('English: Hello.\nEnglish: Hi.'), 'English: Hello.\nEnglish: Hi.');
});
test('exhibit captions separate unknown attribution and observed features', () => {
  const goal = '작은 종의 전시 캡션을 써 줘. 기증자는 알 수 없고 옆면에 파란 무늬가 있어. 시대를 추정하지 마.';
  const caption = fix(goal, '옆면에 파란 무늬가 있어 기증자는 알 수 없습니다.');
  assert.match(caption, /작은 종[\s\S]+기증자 미상[\s\S]+옆면에 파란 무늬/);
  assert.equal(fix(goal.replace('알 수 없고', '김씨이고'), '보관 중.'), '보관 중.');
});
test('numeric commentary cannot contradict independently correct measurements', () => {
  const goal = '2월 65cm, 4월 76cm, 6월 81cm였어. 구간별 증가량을 비교해 줘.';
  const text = '11cm와 5cm로 앞 구간이 2배 높다.';
  assert(issue(goal, text));
  assert(!issue(goal, text.replace('2배', '2.2배')));
  assert(!issue(goal, text.replace('2배', '약 2배')));
  assert.doesNotMatch(fix(goal, text), /\s2배/);
});
test('one continuous event range can include named sessions, not swapped isolated times', () => {
  const check = '연구 발표회 진행표를 10:00부터 11:00까지 작성하고 발표 2개는 각각 25분이다.';
  const evidence = '10:00 ~ 10:25 발표 1\n10:25 ~ 10:50 발표 2\n10:50 ~ 11:00 정리';
  assert.equal(engine.evidenceTimeIssue(check, evidence), '');
  assert(engine.evidenceTimeIssue(check, evidence.replace('10:25 발표', '10:13 발표')));
  assert(engine.evidenceTimeIssue('회의 10:00와 수업 11:00', '회의 11:00, 수업 10:00'));
});
test('오전·오후가 각각 적힌 진행표의 인용도 모든 구간이 이어져야 한다', () => {
  const goal = '오전 9시부터 오후 12시까지 진행표를 만들어 줘.';
  const table = '| 시간 | 활동 |\n|---|---|\n|09:00~10:00|소개|\n|10:00~12:00|진행|';
  const gap = table.replace('10:00~', '11:00~');
  const read = (text, evidence) =>
    ui.parseEvidence(JSON.stringify({status: 'PASS', evidence}), [goal, '소개와 진행'], text);
  assert.equal(issue(goal, table), '');
  assert.match(issue(goal, gap), /구간/);
  assert(!read(gap, ['R2,R3', 'R3']));
  assert(!read(table, ['R2', 'R2']));
  assert(read(table, ['R2', 'R3'])?.ok);
  const korean = table.replace('09:00~10:00', '오전 9시~오전 10시').replace('10:00~12:00', '오전 10시~오후 12시');
  assert(read(korean, ['R2', 'R3'])?.ok);
  assert(!read(korean.replace('오전 10시~', '오전 11시~'), ['R2,R3', 'R3']));
  assert.equal(fix(goal, gap), gap);
  const revised = context(goal, ['시작 시각을 오전 10시로 바꾸고 두 활동을 동시에 진행해.']);
  assert.equal(ui.reviewIssue(revised, table.replace('09:00~10:00', '10:00~11:00')), '');
});
test('발표별 실제 소요 시간을 개별 표기와 직접 요청에 각각 대조한다', () => {
  const goal = '14시부터 15시까지 동아리 발표회 진행표를 만들어 줘. 발표 2개는 각각 20분, 질문 15분, 나머지는 마무리야.';
  const table = '| 시간 | 내용 |\n|---|---|\n|14:00~14:20|발표 1 (20분)|\n|14:20~14:40|발표 2 (20분)|\n' +
    '|14:40~14:55|질문|\n|14:55~15:00|마무리|';
  const wrong = table.replaceAll('14:20', '14:15');
  const noLabels = wrong.replaceAll(' (20분)', '');
  const changed = wrong.replace('(20분)', '(15분)').replace('(20분)', '(25분)');
  const edit = ['첫 발표는 15분으로, 둘째 발표는 25분으로 바꿔 줘.'];
  assert.equal(issue(goal, table), '');
  const title = '# 14:00~15:00 동아리 발표회 진행표\n';
  assert.equal(issue(goal, title + table), '');
  assert.match(issue(goal, title + noLabels), /발표.*20분/);
  assert.match(issue(goal, title + table.replace('14:20~', '14:21~').replaceAll(' (20분)', '')), /구간/);
  assert.match(issue(goal, wrong), /15분/);
  assert.match(issue(goal, noLabels), /발표.*20분/);
  assert.match(issue(goal, changed), /발표.*20분/);
  assert.equal(ui.reviewIssue(context(goal, edit), changed), '');
  assert.match(ui.reviewIssue(context(goal, edit), wrong), /15분/);
  const read = (text, edits) => ui.parseEvidence(
    '{"status":"PASS","evidence":["R2,R3,R4,R5","R2,R3"]}', ['14시부터 15시까지 진행표', '발표 2개는 각각 20분'],
    text, {}, edits
  );
  assert(read(table)?.ok);
  assert(!read(wrong));
  assert(!read(noLabels));
  assert(read(changed, edit)?.ok);
  assert(!read(wrong, edit));
  assert.equal(fix(goal, wrong, edit), wrong);
  assert.equal(fix(goal, changed, edit), changed);
  assert.equal(fix(goal, '# 원문 제목\n' + wrong), '# 원문 제목\n' + wrong);
  assert.equal(issue(goal.replace('각각', '최대'), noLabels), '');
  const subject = goal.replace('발표 2개', '시범 2회');
  assert.match(issue(subject, noLabels.replaceAll('발표', '시범')), /시범.*20분/);
});
test('named protagonist and their species cannot be split into two unrelated characters', () => {
  const goal = '숲을 돌보는 여우가 나오는 동화를 써 줘. 주인공 이름은 구름이야.';
  assert(issue(goal, '구름은 여우에게 인사를 했다. 여우와 구름은 잠들었다.'));
  assert(!issue(goal, '여우 구름은 친구 여우에게 인사를 했다.'));
  assert(!engine.compatible(context(goal), '구름이 여우에게 인사하는 장면 넣기'));
});
test('rank requests with a permuted echoed input remove the echo and preserve ties', () => {
  const goal = '개수를 많은 순으로 정리하고 공동 순위를 표시해 줘. 포도 2개, 참외 6개, 대추 2개.';
  const text = '개수를 많은 순으로 정리하고 공동 순위를 표시해 줘. 참외 6개, 포도 2개, 대추 2개.\n1위 참외 6개\n공동 2위 포도 2개\n공동 2위 대추 2개';
  assert.equal(fix(goal, text), text.split('\n').slice(1).join('\n'));
});
test('echoed checklist must be identical, with separate supporting rows', () => {
  const parse = (criteria,evidence=['L1']) => ui.parseEvidence(JSON.stringify({ status: 'PASS', criteria, evidence }), ['날짜 표시'], '오늘은 7일입니다.');
  assert(parse(['날짜 표시']));
  assert(!parse(['시각 표시']));
  assert(!parse(['날짜 표시'], ['날짜 표시']));
});
test('ambiguous OX and incompatible follow-ups do not pass as unambiguous edits', () => {
  assert(issue('OX 퀴즈 하나와 정답을 써 줘.', '바람은 움직이는 공기라는 말은 거짓인가요, 참인가요?\n정답: O'));
  assert(!engine.compatible(context('참석 인원을 표로 정리해 줘.', ['표 대신 두 줄로 바꿔 줘.']), '표 형식으로 변환하기'));
});
test('a requested measuring table is built from independently scaled named items', () => {
  const goal = '4인분에 밀가루 150g, 우유 180ml를 써. 같은 비율로 6인분 계량표를 만들어 줘.';
  assert.match(fix(goal, '밀가루 200g\n우유 240ml'), /\| 밀가루 \| 225g \|[\s\S]+\| 우유 \| 270ml \|/);
  assert.equal(fix(goal.replace('같은 비율', '같은 비율이 아니고 별도 기준'), '다시 확인'), '다시 확인');
});
test('partial role conflict is removable only when a staff member actually asks for the same item', () => {
  const goal = '상담원이 사과하고 영수증을 요청하는 대화 예시를 써 줘.';
  const draft = '**고객:** 결제가 안 됩니다. 영수증을 보내주실 수 있나요?\n**상담원:** 죄송합니다. 영수증을 보내 주세요.';
  assert.equal(fix(goal, draft), '**고객:** 결제가 안 됩니다.\n**상담원:** 죄송합니다. 영수증을 보내 주세요.');
  assert.equal(fix(goal, draft.split('\n')[0]), draft.split('\n')[0]);
});
test('a named tie must agree with the source even after an accurate list', () => {
  const goal = '과일 판매량을 많은 순으로 정리하고 공동 순위를 표시해 줘. 포도 7개, 참외 9개, 수박 7개, 배 3개.';
  const text = '참외 9개\n포도 7개\n수박 7개\n배 3개\n참외와 포도는 각각 7개로 공동 2위입니다.';
  assert(issue(goal, text));
  assert(!issue(goal, text.replace('참외와 포도', '수박과 포도')));
  assert.match(fix(goal, text), /공동 2위 수박/);
});
test('a complete quantity list cannot justify a false three-member tie or a wrong rank', () => {
  const goal = '과일 판매량을 많은 순으로 정리하고 공동 순위를 표시해 줘. 배 7개, 사과 9개, 감 7개, 귤 3개.';
  const intro = '과일 판매량 순으로 정리하고 공동 순위를 표시해 줘. 사과 9개, 배 7개, 감 7개, 귤 3개.  \n';
  const quantities = '- 사과: 9개  \n- 배: 7개  \n- 감: 7개  \n- 귤: 3개  \n\n';
  const answer = '1위 사과 9개\n공동 2위 배 7개\n공동 2위 감 7개\n4위 귤 3개';
  const ctx = { ...context(goal), choices:['순위','사과 9개 목록 재확인'] };
  for (const summary of ['사과와 배, 감은 공동 3위, 귤은 최하위.', '배와 감은 공동 3위.', '사과는 2위, 배와 감은 공동 2위.']) {
    assert.match(ui.rankConflict(ctx,quantities+summary), /순위/);
    assert.ok(ui.reviewIssue(ctx,quantities+summary));
    for (const draft of [quantities+summary, intro+quantities+summary]) {
      assert.equal(ui.recoverDocument(ctx,draft),answer);
      assert.ok(!ui.reviewIssue(ctx,answer));
    }
  }
  for (const summary of ['사과는 1위, 배와 감은 공동 2위, 귤은 4위.', '배와 감은 공동 2위입니다.', '배와 감은 공동 2위이고 사과는 공동 3위가 아닙니다.']) {
    assert.ok(!ui.reviewIssue(ctx,quantities+summary));
    assert.equal(ui.recoverDocument(ctx,quantities+summary),quantities+summary);
  }
});
test('rank repair preserves notes and tables and respects the requested direction', () => {
  const goal = '신청 건수를 적은 순으로 정리하고 공동 순위를 표시해 줘. 북 5건, 동 3건, 서 3건, 남 8건.';
  const list = '동 3건\n서 3건\n북 5건\n남 8건\n';
  const wrong = '동과 서는 공동 2위.';
  const table = '| 순위 | 지점 | 수량 | 비고 |\n|---|---|---|---|\n| 공동 1위 | 동 | 3건 | 이전 |\n| 공동 1위 | 서 | 3건 | 유지 |\n| 3위 | 북 | 5건 | 신규 |\n| 4위 | 남 | 8건 | 유지 |';
  assert.equal(fix(goal,list+wrong),'공동 1위 동 3건\n공동 1위 서 3건\n3위 북 5건\n4위 남 8건');
  assert.ok(!issue(goal,table));
  assert.ok(!ui.rankConflict(context(goal),table.replace('순위','지난달 순위').replace('3위','4위')));
  for (const text of [table+'\n'+wrong, list+wrong+'\n각 지점의 신청 건수를 기준으로 정리했습니다.',table.replace('3위','4위'), table.replace('3위','4')]) {
    assert.equal(fix(goal,text),text);
    assert.match(issue(goal,text),/순위/);
  }
  for (const other of [goal.replace('적은 순','많은 순 또는 적은 순'),goal.replace('5건','5개'),goal.replace('북','동'),
      goal+' 밀집 순위로 적어 줘.',goal+' 본점 수량은 미정이야.'])
    assert.equal(fix(other,list+wrong),list+wrong);
  assert.equal(fix(goal,list+wrong,['동을 4건으로 바꿔 줘.']),list+wrong);
  assert.equal(ui.recoverDocument({...context(goal),source:'추가 자료'},list+wrong),list+wrong);
});
test('read time after a typographic dash and keep the choice of punctuation', () => {
  const goal = '50분 수업안을 작성해 줘.';
  const text = '**1. 준비 – 10분**\n**2. 실습 – 20분**\n**3. 마무리 – 15분**';
  assert(issue(goal, text));
  assert.match(fix(goal, text), /마무리 – 20분/);
});
test('a presentation claim cannot stand in for the second roster line', () => {
  const goal = '모임 명단을 표로 정리해 줘. 지연 4명, 지수 6명.';
  const edits = ['표 대신 두 줄의 문장으로 바꿔 줘.'];
  const text = '지연 4명, 지수 6명입니다.\n명단을 표 형식으로 작성했습니다.';
  const ctx = context(goal, edits);
  assert(ui.reviewIssue(ctx, text));
  assert.equal(fix(goal, text, edits), '지연은 4명입니다.\n지수는 6명입니다.');
  assert(!engine.compatible(ctx, '명단을 다시 표로 변환 요청'));
});
test('peer aliases do not reverse the direction of a proof request', () => {
  const goal = '상담원이 사과하고 영수증을 요청하는 대화 예시를 써 줘.';
  assert(issue(goal, '[상담원]\n죄송합니다. 영수증을 보내 주세요.\n[사용자]\n네, 영수증을 보내주세요.'));
  assert(!issue(goal, '[상담원]\n죄송합니다. 영수증을 보내 주세요.\n[사용자]\n네, 영수증을 보내겠습니다.'));
});
test('a selected growth graph survives a numeric repair and scales by measured values', () => {
  const ctx = context('3월 65cm, 6월 79cm, 8월 86cm였어. 구간별 증가량을 비교해 줘.');
  ctx.choices = ['변화 그래프 생성하기'];
  const doc = ui.recoverDocument(ctx,'14cm와 7cm로 앞이 4배다.');
  assert.match(doc,/█/);
  assert.match(doc,/14cm/);
  assert(!ui.reviewIssue(ctx,doc));
  assert(!ui.recoverDocument({...ctx,choices:[]},'잘못된 값').includes('█'));
});
test('a missing assignee is an empty field, not a reason to expose review metadata', () => {
  const goal = '재고 조사는 10일, 기기 설치는 11일이야. 담당자는 자료에 없어. 담당자 칸을 포함한 작업표를 만들어 줘.';
  const bad = '{"status":"FAIL","reply":"작업 불가"}';
  const table = fix(goal,bad);
  assert.match(table,/\| 재고 조사 \| 10일 \| 미제공 \|/);
  assert.match(table,/\| 기기 설치 \| 11일 \| 미제공 \|/);
  assert.equal(fix(goal.replace('자료에 없어','나중에 정해'),bad),bad);
});
test('self-review appended to an otherwise valid letter stays out of the deliverable', () => {
  const goal = '신제품 출시일을 문의하는 초안을 써 줘.';
  const good = '안녕하세요. 출시일을 확인 부탁드립니다.';
  const text = good + '\n\n결과 검토: 문구가 원문과 일치합니다.';
  assert.equal(fix(goal, text), good);
  assert.equal(fix(goal + ' 검토 결과도 포함해 줘.',text),text);
});
test('duration evidence preserves the original departure and derived date on separate rows', () => {
  const goal = '22시 40분 출발해서 100분 뒤 도착 시각과 날짜가 바뀌는지 알려 줘.';
  const doc = fix(goal, '도착 시간 미정');
  assert.match(doc,/22시 40분.*100분\n.*다음 날 00:20/);
  assert(!issue(goal,doc));
});
test('a reduced list is edited from the remaining items with the latest required phrase', () => {
  const ctx = context('환경 캠페인 표어 네 개를 써 줘.', ['앞에서 만든 표어를 두 개만 남기고 각각 지구라는 단어를 넣어 줘.']);
  const prompt = ui.textReviewPrompt({...ctx,criteria:[]},'1. 숲을 보호하자\n2. 물을 아끼자\n3. 쓰레기 줄이기\n4. 나무 가꾸기','',false);
  assert.match(prompt,/지구/);
  assert.match(prompt,/물을 아끼자/);
  assert.doesNotMatch(prompt,/나무 가꾸기/);
});
test('an unknown credit does not replace the explicitly described physical feature', () => {
  const goal = '도자기 한 점의 전시 캡션을 써 줘. 작가는 알 수 없고 앞면에 매화 각인이 있어. 시대를 추정하지 마.';
  const draft = '앞면에 특별한 각인이 있습니다. 작가 미상.';
  assert.match(fix(goal, draft),/매화 각인/);
});
test('only complete revised prose is proposed when the reviewer echoes an internal JSON envelope', () => {
  assert(issue('우편 안내문을 써 줘.', '{"status":"FAIL","reply":"쓸 수 없음"}'));
  assert(issue('우편 안내문을 써 줘.', '{\\"status\\": \\"FAIL\\", \\"reply\\": \\"쓸 수 없음\\"}'));
});
test('inspect parenthesized groups and the last equality after a correction', () => {
  const goal = '직원 3명, 손님 6명 각각 입장료가 5000원이야. 총액을 계산해 줘.';
  const edits = ['손님은 4명으로 정정해 줘.'];
  const ctx = context(goal, edits);
  for (const wrong of ['(직원 3명 × 5000원) + (손님 6명 × 5000원) = 35000원', '(직원 3명 × 5000원) + (손님 4명 × 5000원) = 46000원']) {
    assert(ui.reviewIssue(ctx,wrong));
    assert.match(fix(goal,wrong,edits),/35000원/);
  }
  assert(!ui.reviewIssue(ctx,'직원 3명 × 5000원 = 15,000원\n손님 4명 × 5000원 = 20,000원\n합계 35,000원'));
});
test('detect misplaced trailing keywords without dropping multi-line items', () => {
  const ctx = context('환경 표어 두 개에 각각 나무라는 단어를 넣어 줘.');
  ctx.rules = [['perItem','나무',2],['items',2]];
  assert(ui.reviewIssue(ctx,'1. 나무가 자라요\n2. 숲을 아껴요\n\n나무라는 단어를 추가했습니다.'));
  assert(!ui.reviewIssue(ctx,'1. 나무가 자라요\n2. 숲을 아껴요\n   나무가 살아요'));
});
test('duplicate ranks in a single entry do not validate one another', () => {
  const goal = '수량을 많은 순으로 정리하고 공동 순위를 표시해 줘. 강 8건, 산 6건, 물 6건.';
  const text = '1. 강 8건 (1위)\n2. 산 6건 (2위, 공동 1위)\n3. 물 6건 (2위, 공동 1위)';
  assert(issue(goal,text));
  assert.match(fix(goal,text),/공동 2위 산/);
});
test('strip invalid serialized scene wrappers only for clearly numbered prose', () => {
  const goal = '아이의 동화를 세 장면으로 써 줘.';
  const text = '["1. 기다림\n["2. 마중\n["3. 만남"]';
  assert(issue(goal,text));
  assert.equal(fix(goal,text),'1. 기다림\n2. 마중\n3. 만남');
  assert.equal(fix(goal+' JSON으로.',text),text);
});
test('separate a copied request and final table even when the preface is paraphrased', () => {
  const goal = '요일을 표로 써 줘.';
  const table = '| 요일 | 담당 |\n|---|---|\n| 월 | 박 |';
  const text = '처음 요청\n요일을 표로 작성해 줘.\n수정된 결과\n'+table;
  assert(issue(goal,text));
  assert.equal(fix(goal,text),table);
  assert.equal(fix(goal,'처음 요청\n'+goal+'\n'+table),table);
});
test('a selected comparison table includes the departure and arrival, not just two sentences', () => {
  const ctx = context('22시 40분 출발해서 100분 뒤 도착 시각과 날짜가 바뀌는지 알려 줘.');
  ctx.choices = ['출발과 도착 비교표 만들기'];
  const draft = '출발 22시 40분\n도착 다음 날 00:20입니다.';
  assert(ui.reviewIssue(ctx,draft));
  const doc = ui.recoverDocument(ctx,draft);
  assert.match(doc,/\|.*출발.*\|/);
  assert(!ui.reviewIssue(ctx,doc));
});
test('do not change a source description or substitute another quiz topic', () => {
  const ctx = context('검은 바탕에 흰 원이 있는 그림의 대체 텍스트를 한 문장으로 써 줘.');
  assert(!engine.compatible(ctx,'원 옆에 세모 그리기'));
  assert(ui.reviewIssue(ctx,'검은 바탕의 흰 원에 별을 추가한 그림이다.'));
  const task = context('풍선이 하늘로 올라간다는 내용의 OX 퀴즈 하나를 만들어 줘. 정답과 해설도 필요해.');
  assert(ui.reviewIssue(task,'문제: 비가 오면 구름이 생기나요?\n정답: O\n해설: 구름과 비는 관련됩니다.'));
});

test('a plan between two edits cannot reset an earlier direct instruction', () => {
  const first = { prompt: '품목 두 개를 써 줘.', task: { edits: [] } };
  const plan = { prompt: '네 개로 바꿔 줘.', continuesTask: true, guided: true, plan: [{}] };
  const last = { prompt: '각각 번호를 붙여 줘.', continuesTask: true, task: { edits: ['각각 번호를 붙여 줘.'] } };
  const edited = turns => [...ui.authoredMaterial([first, ...turns, last]).edits];
  assert.deepEqual(edited([plan]), [plan.prompt,last.prompt]);
  assert.deepEqual(edited([{...plan,discussion:true}]), [last.prompt]);
  assert.deepEqual(edited([{...plan,decision:{label:plan.prompt}}]), [last.prompt]);
  assert.deepEqual(edited([]), [last.prompt]);
});
test('a supplies list is not a timed segment and a missing activity duration is not zero', () => {
  const goal = '45분 강의안을 작성해 줘.';
  const plan = '1. 준비물: 종이, 펜\n2. 도입 (10분)\n3. 실습 (20분)\n4. 정리 (10분)';
  assert.match(issue(goal,plan),/40분/);
  assert.match(fix(goal,plan),/정리 \(15분\)/);
  const missing = plan.replace('준비물: 종이, 펜','자유 토의');
  assert.equal(fix(goal,missing),missing);
});
test('separate drafting commands and review appendices from standalone deliverables', () => {
  const goal = '화요일 작은 도서관에서 독서 모임을 해. 안내문을 써 줘.';
  const body = '화요일 작은 도서관에서 독서 모임을 엽니다.';
  const post = body+'\n\n---\n\n[검토 기준]\n- 원문과 일치합니다.\n[다음 작업]\n- 바꿀까요?';
  assert(issue(goal,post));
  assert.equal(fix(goal,post),body);
  const test = '사과 12개 중 5개를 먹었어. 남은 개수를 알려 줘.';
  const echo = '사과 12개 중 5개를 먹었어. 남은 수를 계산해줘.\n\n12 - 5 = 7개';
  assert(issue(test,echo));
  assert.equal(fix(test,echo),'12 - 5 = 7개');
  assert.equal(fix('검토 기준을 포함한 안내문을 써 줘.',post),post);
});
test('direction, landmark, and extra rows count even when the arrows already match', () => {
  const goal = '입구에서 왼쪽 통로를 따라 출구까지 간 뒤 오른쪽 마당으로 들어가. 세 개의 화살표 표지 문구를 써 줘.';
  const text = '← 왼쪽 길\n↑ 출구\n→ 오른쪽 장소\nWelcome';
  assert(issue(goal,text));
  const corrected = fix(goal,text);
  assert.match(corrected, /통로.*\n.*출구.*\n.*마당/);
  assert(!issue(goal,corrected));
});
test('copied captions do not constitute quiz questions and a selected object must occur in the story', () => {
  const goal = '새가 둥지를 짓는다는 내용을 OX 퀴즈 하나로 만들어 줘. 정답과 해설은 맨 아래로.';
  const text = 'OX 퀴즈\n1. 둥지를 짓는 새 그림 설명\n정답: X\n해설: 새는 둥지를 짓지 않는다.';
  assert(issue(goal,text));
  const ctx = context('숲에서 노는 여우가 나오는 그림책을 써 줘. 주인공 이름은 단비야.');
  assert(!engine.compatible(ctx,'단비와 여우가 함께 노는 장면'));
  ctx.choices = ['단비가 풀로 모자를 만드는 장면'];
  assert(ui.selectedEditIssue(ctx,'여우 단비는 풀밭에서 놀았다.'));
  assert(!ui.selectedEditIssue(ctx,'여우 단비는 풀로 모자를 만들었다.'));
});
test('ignore only a trailing full stop in a repeated criterion, never a changed condition', () => {
  const check = s => ui.parseEvidence(JSON.stringify({status:'PASS',criteria:[s],evidence:['L1']}),['수량 20개'], '수량 20개');
  assert(check('수량 20개.'));
  assert(!check('수량 30개.'));
  assert(!check('수량 20.개'));
});
test('a distinct clue and a single unambiguous JSON solution are both necessary', () => {
  const ctx = context('정답이 돛인 수수께끼를 만들어 줘. 정답을 직접 쓰지 말고 서로 다른 단서 세 줄만 써 줘.');
  const puzzle = ui.blindPuzzle(ctx,'바람을 이용합니다.');
  assert(puzzle.accepts('{"answer":"돛"}'));
  assert(!puzzle.accepts('{"answer":"돛","other":"배"}'));
  assert(ui.repeatedClue(ctx.goal, '빗속에서 하늘에서 내리는 것을 막아요.\n비를 막는 물건이에요.'));
});
test('translate in a labelled intermediate step and check the exact unlabelled document', () => {
  const ctx=context('‘열어 주세요’를 독일어와 프랑스어로 번역해서 그 순서대로 두 줄만 써 줘. 언어 이름은 붙이지 마.');
  ctx.criteria=[];
  const text='Ouvrez, s’il vous plaît.\nBitte öffnen.';
  assert.match(ui.textReviewPrompt(ctx,text,'',false), /검토 · 편집/);
  ctx.audit=true;
  assert.match(ui.textReviewPrompt(ctx,text,'',false), /검토 · 대조/);
  const check=context('09:00부터 10:00까지 진행표를 만들어 줘.');
  check.criteria=[check.goal];
  const table='| 시각 | 활동 |\n|---|---|\n|09:00~09:30|운동|\n|09:30~10:00|정리|';
  const prompt=ui.textReviewPrompt(check,table,'',true);
  assert.match(prompt, /R2,R3/);
  assert(!ui.parseEvidence('{"status":"PASS","evidence":["R2"]}',check.criteria,table));
  assert(ui.parseEvidence('{"status":"PASS","evidence":["R2,R3"]}',check.criteria,table));
});
test('an unverified future notice can be removed only when the unknown detail survives', () => {
  const goal = '동창 모임 초대장을 써 줘. 장소는 미정이야.';
  const invitation = '모임에 초대합니다. 장소는 미정입니다.';
  const body = invitation + ' 자세한 일정은 추후 안내 예정입니다.';
  assert.equal(fix(goal,body), invitation);
  assert.equal(fix(goal + ' 추후 안내 예정이라고 적어 줘.',body),body);
});

test('a reviewer cannot include its own rubric as part of a public deliverable', () => {
  const goal = '공연을 다음 주로 연기한다는 안내문을 작성해 줘.';
  const body = '공연을 다음 주로 연기합니다. 양해 부탁드립니다.';
  for (const title of ['**검토 기준**', '## 검토 근거', '[검토 결과]', '__자체 평가__', '### 검증 결과:']) {
    const leaked = body + '\n\n---\n' + title + '\n- 요청 사항을 반영함.\n\n**기타**\n- 원문 근거 있음';
    assert(issue(goal, leaked), title);
    assert.equal(fix(goal, leaked), body);
    assert.equal(fix(goal + ' 검토 기준과 검토 결과도 남겨 줘.', leaked), leaked);
  }
  assert.equal(fix(goal, body + '\n\n**준비물**\n- 우산'), body + '\n\n**준비물**\n- 우산');
  assert.equal(fix('다음 문구를 그대로 인용해 줘.',body), body);
});
test('a fact with a missing value is not permission for a future commitment or a new audience', () => {
  const goal = '화요일 저녁 동창 모임 초대장을 써 줘. 장소는 아직 미정이야.';
  const draft = '동료 여러분을 초대합니다.\n화요일 저녁, 장소는 아직 정해지지 않았지만 곧 결정하겠습니다.';
  assert(issue(goal,draft));
  // An unsupported promise is a warning for the reviewer and the user.
  assert.match(ui.reviewDoubt(context(goal),'화요일 저녁 동창 모임에 초대합니다. 장소는 미정입니다. 내일 확정하겠습니다.'), /약속/);
  assert(issue(goal,'화요일 저녁 동료 모임에 초대합니다. 장소는 미정입니다.'));
  assert(!issue(goal, '화요일 저녁 동창 모임에 초대합니다. 장소는 아직 정해지지 않았습니다.'));
  const fixed = fix(goal,draft);
  assert.match(fixed,/동창/);
  assert.doesNotMatch(fixed,/동료|결정하겠/);
  assert.match(fixed,/정해지지|미정/);
  const authorized = '장소는 미정입니다. 내일 결정하겠습니다.';
  assert.equal(fix(goal+' 장소는 내일 결정하겠다고 써 줘.',authorized),authorized);
});
test('handoffs must state shared status for every item, independently of which line is cited', () => {
  const goal = '인계문을 써 줘. 빨간 가방은 입구에 있고 검은 가방은 위치 미상. 두 개 모두 잠금 상태야.';
  const wrong = '빨간 가방은 입구에 있고 검은 가방은 위치 미상으로 잠금 상태입니다.';
  assert(issue(goal,wrong));
  assert(!issue(goal,'빨간 가방은 입구에 있고 검은 가방은 위치 미상입니다. 두 가방 모두 잠금 상태입니다.'));
  assert(!issue(goal,'빨간 가방은 입구에 있고 잠금 상태입니다.\n검은 가방은 위치 미상이며 잠금 상태입니다.'));
  const fixed = fix(goal,wrong);
  assert(!issue(goal,fixed));
  assert.match(fixed,/모두|둘 다|잠금.*잠금/s);
  assert.equal(fix(goal.replace('두 개 모두','하나만'),wrong),wrong);
  assert(issue(goal,'빨간 가방과 검은 가방 모두 잠금 상태가 아닙니다.'));
});
test('a container-making class needs a usable cavity and cannot balance on a pointed base', () => {
  const goal = '초보자가 흙으로 꽃병을 만드는 체험 수업안을 작성해 줘.';
  assert(issue(goal,'흙을 둥글게 빚고 꽃병 모양을 완성합니다. 바닥을 뾰족하게 합니다.'));
  assert(!issue(goal,'바닥을 평평하게 만들고 가운데를 파서 꽃을 꽂을 공간을 만듭니다.'));
  assert(!issue('완성된 꽃병에 무늬를 그리는 수업안을 작성해 줘.','물감으로 무늬를 색칠합니다.'));
});

test('ranking uses the selected table shape even when a summary describes a tie', () => {
  const ctx=context('상품 판매량을 많은 순으로 정리하고 공동 순위를 표시해 줘. 책 3개, 펜 7개, 붓 3개, 공 2개.');
  ctx.choices=['상품 목록 표 형식으로 정리하기'];
  const text='1. 펜 7개\n2. 책 3개\n3. 붓 3개\n4. 공 2개\n책과 붓 공동 2위';
  assert(ui.reviewIssue(ctx,text));
  const fixed=ui.recoverDocument(ctx,text);
  assert(ui.tableEvidence(fixed));
  assert.equal((fixed.match(/공동 2위/g)||[]).length,2);
  assert(!ui.reviewIssue(ctx,fixed));
});
test('a blind solution can have a label but overlapping or speculative clues remain invalid', () => {
  const ctx=context('정답이 자전거인 수수께끼를 만들어 줘. 정답을 직접 쓰지 말고 서로 다른 단서 세 줄만 써 줘.');
  const draft='1. 길에서 자주 등장한다.\n2. 끈이 있어 다양한 형태로 만들 수 있다.\n3. 가볍고 유연하다.';
  const puzzle=ui.blindPuzzle(ctx,draft);
  assert(puzzle.accepts('답: 자전거'));
  assert(!puzzle.accepts('답: 자전거 또는 자동차'));
  assert(ui.reviewIssue(ctx,draft));
  assert(!ui.reviewIssue(ctx,'두 바퀴가 있다.\n페달을 밟으면 움직인다.\n손잡이에 브레이크가 있다.'));
});
test('language endonyms may identify rows but duplicate identifiers cannot imply a missing language', () => {
  const ctx=context('‘닫아 주세요’를 스페인어와 프랑스어로 번역해서 그 순서대로 두 줄만 써 줘. 언어 이름은 붙이지 마.');
  const edit=s=>ui.recoverDocument(ctx,s,true);
  assert.equal(edit('Français: Fermez, s’il vous plaît.\nEspañol: Cierre, por favor.'),'Cierre, por favor.\nFermez, s’il vous plaît.');
  assert.equal(edit('Español: Uno\nSpanish: Dos'),'Español: Uno\nSpanish: Dos');
  assert(ui.reviewIssue(ctx,'Cierre los puertas, por favor.\nFermez, s’il vous plaît.'));
  assert(!ui.reviewIssue(ctx,'Cierre las puertas, por favor.\nFermez, s’il vous plaît.'));
});
test('title count edits preserve valid lines, request missing material only, and reject repeated titles', () => {
  const ctx=context('회의 제목 후보를 두 개 써 줘. 두 제목 모두 ‘산’과 ‘겨울’을 포함해야 해. 제목 하나당 한 줄로 써 줘.',
    ['제목 개수만 세 개로 바꿔 줘.','‘겨울’만 ‘봄’으로 바꿔 줘.']);
  ctx.criteria=[];
  const draft='1. 봄의 산\n2. 산에서 본 봄';
  const prompt=ui.textReviewPrompt(ctx,draft,'',false);
  assert.match(prompt,/1개만/);
  assert(!prompt.includes('겨울'));
  assert.equal(ui.completeTitles(ctx,draft,'3. 산과 봄 소식'),draft+'\n3. 산과 봄 소식');
  assert.equal(ui.completeTitles(ctx,draft,'3. 봄의 산'),undefined);
  assert(ui.reviewIssue(ctx,draft+'\n3. 봄의 산'));
  assert(!ui.reviewIssue(ctx,draft+'\n3. 산과 봄 소식'));
});
test('a shared programme interval is supported only by a fully cited continuous chain', () => {
  const table='| 시간 | 활동 |\n|---|---|\n| 13:00~13:20 | 시범 |\n| 13:20~13:50 | 실습 |\n| 13:50~14:00 | 정리 |';
  const criteria=['13시부터 14시까지 수업 진행표', '시범과 실습, 정리'];
  const read=(draft,evidence)=>ui.parseEvidence(JSON.stringify({status:'PASS',evidence}),criteria,draft);
  const result=read(table,['R2,R3','R4']);
  assert(result?.ok);
  assert.deepEqual(Array.from(result.references[0],r=>r.id),['R2','R3','R4']);
  assert(!read(table,['R2','R4']));
  assert(!read(table,['R2,R3','R1']));
  assert(!read(table.replace('13:20~','13:24~'),['R2,R3','R4']));
  assert(!read(table,['R3,R4','R2']));
});
test('correct factual quotes can be retried but the browser must not invent missing evidence', () => {
  const ctx=context('21시 50분 출발해서 45분 걸려. 날짜 변경과 도착 시각을 알려 줘.');
  ctx.criteria=['출발 시각','도착 시각'];
  const draft='출발 21시 50분 · 이동 45분\n도착은 같은 날 22:35입니다.';
  assert(!ui.parseEvidence('{"status":"PASS","evidence":["L1: 21시","L1: 도착 시각"]}',ctx.criteria,draft));
  const prompt=ui.textReviewPrompt({...ctx,retryEvidence:true},draft,'',true);
  assert.match(prompt,/L2.*22:35/);
  assert.match(prompt,/IDs only/);
  assert(ui.parseEvidence('{"status":"PASS","evidence":["L1","L2"]}',ctx.criteria,draft));
});
test('absence of a reason is compatible with PASS only when citations and edits still match', () => {
  const check=(reason,more={})=>ui.parseEvidence(JSON.stringify({status:'PASS',reason,evidence:['L1','L2'],...more}),['정원','빈자리'],'정원 12명\n남은 5명');
  assert(check('None'));
  assert(check('none'));
  assert(!check('none except first line'));
  assert(!check('none',{evidence:['L2','L3']}));
  assert(!check('none',{choices:['추가 조건']}));
  assert(!check('none',{verdict:'FAIL'}));
});
test('an unquoted target after a multiword destination is not part of the required phrase', () => {
  const ctx=context('짧은 표어 두 개를 써 줘.', ['각각 함께라는 단어를 넣어 줘.']);
  ctx.choices=['지금 표어에 함께라는 단어 추가하기'];
  assert(!ui.selectedEditIssue(ctx,'함께 달려요\n함께 웃어요'));
  assert(ui.selectedEditIssue(ctx,'달려요\n웃어요'));
  ctx.choices=['‘오늘도 함께’라는 문구 추가하기'];
  assert(ui.selectedEditIssue(ctx,'함께 달려요'));
  assert(!ui.selectedEditIssue(ctx,'오늘도 함께 달려요'));
});

test('a missing item is filled once from fresh, distinct model lines in order', () => {
  const ctx=context('노래 제목 후보를 두 개 써 줘. 두 제목 모두 ‘꿈’과 ‘하늘’을 포함해야 해. 제목 하나당 한 줄로 써 줘.',
    ['제목 개수만 세 개로 바꿔 줘.']);
  const draft='1. 하늘의 꿈\n2. 꿈과 하늘';
  const extras='꿈이 담긴 하늘\n하늘, 작은 꿈';
  assert.equal(ui.completeTitles(ctx,draft,extras),draft+'\n3. 꿈이 담긴 하늘');
  assert(!ui.completeTitles(ctx,draft,'삭제하세요.\nVibdle 최종 검토 · 편집\n꿈과 하늘'));
  assert(!ui.completeTitles(ctx,draft,'꿈과 하늘\n하늘의 꿈'));
});

test('only a title editor can unwrap a single exact marker or the next bracketed ordinal, never approve it', async () => {
  const ctx = context('회의 제목 후보를 두 개 써 줘. 두 제목 모두 ‘길’과 ‘봄’을 포함해야 해. 제목 하나당 한 줄로 써 줘.',
    ['제목 개수만 세 개로 바꿔 줘.']);
  ctx.criteria = ['제목 세 개'];
  const draft = '1. 봄의 길\n2. 길에서 본 봄';
  const title = '봄이 오는 길';
  const marker = 'Vibdle 최종 검토 · 편집\n';
  const pass = '{"status":"PASS","evidence":["L1,L2,L3"]}';
  const run = async (...replies) => {
    const prompts = [];
    const result = await ui.evaluateReview(ctx,draft,{local:true,request:async prompt=>{
      prompts.push(prompt);
      return replies.shift() ?? 'FAIL\n확인 불가';
    }});
    return {prompts,result};
  };
  for (const reply of [marker+'[3. '+title+']','[3. '+title+']',marker+title+'\n산길의 봄']) {
    const {result,prompts} = await run(reply,pass);
    assert(result.ok,reply);
    assert.equal(result.draft,draft+'\n3. '+title);
    assert.equal(prompts.length,2);
    assert(prompts[0].startsWith(marker));
    assert.match(prompts[1],/^Vibdle 최종 검토 · 대조/);
    assert(prompts[1].includes('3. '+title));
  }
  assert(!(await run(marker+title)).result.ok);
  const stale = '{"status":"PASS","evidence":["L1,L2"]}';
  assert(!(await run(marker+title,stale,stale)).result.ok);
  assert((await run(marker+title,stale,pass)).result.ok);
  for (const invalid of ['2. '+title,'[2. '+title+']','[03. '+title+']','[3. 봄의 길]','[3. '+title+']\nPASS',
    '[3. '+title+' PASS]', '3. '+title+' {"status":"PASS"}', '["'+title+'"]', marker+title,
    'Vibdle 최종 검토 · 대조\n'+title, '통과\n'+title,title+'\n'+pass, '검토 기준: '+title]) {
    const {result,prompts} = await run(marker+invalid,pass,pass);
    assert(!result.ok,invalid);
    assert(prompts[1].startsWith(marker),invalid);
  }
});

test('a count-only edit and then a literal substitution retain original titles unless a further change was requested', async () => {
  const goal = '회의 제목 후보를 두 개 써 줘. 두 제목 모두 ‘길’과 ‘봄’을 포함해야 해. 제목 하나당 한 줄로 써 줘.';
  const edit = '앞에서 쓴 제목 개수만 세 개로 바꿔 줘.';
  const swap = '그대로 두고 ‘봄’만 ‘가을’로 바꿔 줘.';
  const first = '1. 봄의 길\n2. 길에서 본 봄';
  const altered = '1. 봄의 산길\n2. 봄과 숲길';
  const current = altered.replaceAll('봄','가을');
  const turns = [
    {prompt:goal,reply:first,criteria:[]},
    {prompt:edit,reply:altered,continuesTask:true,criteria:[]},
    {prompt:swap,reply:current,continuesTask:true,criteria:['제목 세 개']},
  ];
  const ctx = ui.reviewContext({entries:turns});
  const proposed = 'Vibdle 최종 검토 · 편집\n';
  const replies = [proposed+'[3. 가을의 길]',proposed+'가을이 오는 길\n새로운 길의 가을','{"status":"PASS","evidence":["L1,L2,L3"]}'];
  const result = await ui.evaluateReview(ctx,current,{local:true,request:async()=>replies.shift()});
  assert(result.ok,result.reason);
  assert.equal(result.draft,first.replaceAll('봄','가을')+'\n3. 가을이 오는 길');
  assert.equal(replies.length,0);
  assert.equal(turns[2].reply,current);
  const explicit = [...turns,{continuesTask:true,prompt:'산길과 숲길을 꼭 남겨 줘.',reply:current,criteria:[]}];
  assert(!ui.reviewContext({entries:explicit}).preservedTitles);
  const selected = [...turns,{decision:{operation:'edit',label:'산길과 숲길을 꼭 남겨 줘.'},prompt:'산길과 숲길을 꼭 남겨 줘.',reply:current,criteria:[]}];
  assert(!ui.reviewContext({entries:selected}).preservedTitles);
});
test('discard only the conflicting subordinate instruction in an editable class plan', () => {
  const goal = '도예 공방에서 찰흙으로 꽃병을 만드는 수업안을 작성해 줘.';
  const wrong = '1. 만들기\n - 아래쪽 끝을 뾰족하게 다듬기.\n - 속을 파고 바닥을 평평하게 다듬기.';
  assert(issue(goal,wrong));
  assert.doesNotMatch(fix(goal,wrong),/뾰족/);
  assert(!issue(goal,fix(goal,wrong)));
  assert.equal(fix('꽃병 만들기 수업에서 실제 했던 작업을 기록해 줘.', wrong),wrong);
  assert.equal(fix(goal,wrong.replace('뾰족하게 다듬기','뾰족하게 하지 않기')),wrong.replace('뾰족하게 다듬기','뾰족하게 하지 않기'));
});
test('a blind answer cannot override a failed, incomplete or non-boolean clue check', () => {
  const ctx = context('정답이 시계인 수수께끼를 만들어 줘. 정답을 직접 쓰지 말고 서로 다른 단서 세 줄만 써 줘.');
  const puzzle = ui.blindPuzzle(ctx, '둥근 모양입니다.\n시간을 알려 줍니다.\n스스로 날아다닙니다.');
  assert(puzzle.accepts('시계'));
  assert(!puzzle.prompt.includes('시계'));
  assert(puzzle.verify.includes('시계'));
  assert(!puzzle.accurate('{"L1":true,"L2":true,"L3":false}'));
  assert(!puzzle.accurate('{"L1":true,"L2":true}'));
  assert(!puzzle.accurate('{"L1":true,"L2":true,"L3":"true"}'));
  assert(!puzzle.accurate('{"L1":false,"L1":true,"L2":true,"L3":true}'));
  assert(puzzle.accurate('{"L1":true,"L2":true,"L3":true}'));
});
test('a design description carrying a keyword does not count as another title', () => {
  const ctx=context('자연 관찰 수첩 표지 제목 3개. 각각 나무라는 말을 넣고 숫자는 빼 줘.');
  const draft='나무의 시간\n나무가 자라는 이야기.\n이 표지는 나무의 변화를 담기 위한 공간이다.';
  const titles='나무의 시간\n나무 아래서\n나무와 해';
  assert(ui.reviewIssue(ctx,draft));
  ctx.reference=[titles];
  ctx.choices=['나무의 시간 표지로 만들기'];
  assert.equal(ui.recoverDocument(ctx,draft),titles);
  assert(!ui.reviewIssue(ctx,titles));
  assert.equal(ui.recoverDocument({...ctx,edits:['제목 대신 표지 설명으로 바꿔 줘.']},draft),draft);
  assert(!issue('이 그림의 제목과 설명을 적어 줘.','봄\n이 표지는 봄날의 풍경입니다.'));
});
test('remove an unsupported standalone collective menu claim without changing item descriptions', () => {
  const goal = '카페의 두 음료를 비교하는 메뉴판 문구를 써 줘.';
  const menu = '라테는 고소해요.\n에이드는 시원해요.';
  const claim = '두 음료 모두 신선한 재료로 만든 제품입니다.';
  const original=menu+'\n'+claim+'\n\n에이드는 시원해요.';
  assert.equal(fix(goal,original),menu);
  assert.equal(fix(goal+' 두 음료 모두 신선한 재료를 사용해.',original),original);
});
test('a second riddle repair changes approach and still uses the requested answer', () => {
  const ctx=context('정답이 자전거인 수수께끼를 만들어 줘. 정답을 직접 쓰지 말고 서로 다른 단서 세 줄만 써 줘.');
  ctx.criteria=[];
  const bad='자전거입니다.';
  const first=ui.textReviewPrompt(ctx,bad,'',false);
  const again=ui.textReviewPrompt({...ctx,retryEdit:true},bad,'',false);
  assert.notEqual(first,again);
  assert.match(again,/자전거/);
  assert.doesNotMatch(again,/자전거입니다/);
});
test('an invalid closing brace must not turn a free-form verdict into an approval', () => {
  const draft='바다에 갔습니다.';
  assert(!ui.parseEvidence('{"status":"PASS","evidence":["L1"]}}',['여행'],draft));
  assert(!ui.parseEvidence('{"status":"PASS","evidence":["L1"],"tool_id":"1"}',['여행'],draft));
});
test('editorial fields at the end of a message need no section heading', () => {
  const ctx='발표 일정을 묻는 메일 초안을 써 줘.';
  const body='안녕하세요. 일정을 알려 주실 수 있을까요?';
  for (const note of ['**근거**: 서로 다른 날짜로 제시됨.\n**판정**: 날짜 확인을 위해 문의 작성.',
                      '판정: 미확인\n근거: 요청에 날짜가 없음.',
                      '모든 내용은 제공된 자료 기반으로 작성되었으며, 추가 정보를 포함하지 않습니다.']) {
    const original=body+'\n\n---  \n'+note;
    assert(issue(ctx,original));
    assert.equal(fix(ctx,original),body);
    assert.equal(fix(ctx+' 판정과 근거까지 남겨 줘.',original),original);
  }
  const letter=body+'\n근거: 당사자 간 합의에 따름.';
  assert.equal(fix(ctx,letter),letter);
});
test('no future announcement can be inferred from an unknown value', () => {
  const msg='워크숍 초대장을 써 줘. 장소는 미정이야.';
  const base='월요일에 만나요. 장소는 아직 정해지지 않았습니다.';
  const extra=base+' 자세한 일정과 장소는 추후 공지 예정입니다.';
  assert.equal(fix(msg,extra),base);
  assert.equal(fix(msg+' 추후 공지 예정이라고 적어 줘.',extra),extra);
});
test('a shortened one-section answer cannot satisfy a whole lesson', () => {
  const ctx=context('50분 체험 수업안을 구성해 줘.');
  const piece='**미니 실습 (15분)**\n- 양쪽 색을 맞춰 칠하기.';
  const previous='**1. 도입 (10분)**\n- 예시 보여주기\n\n**2. 미니 실습 (15분)**\n- 색칠하기\n\n**3. 발표 (25분)**\n- 서로 공유';
  assert(ui.reviewIssue(ctx,piece));
  const merged=ui.recoverDocument({...ctx,reference:[previous]},piece);
  assert.equal(merged,previous.replace('- 색칠하기','- 양쪽 색을 맞춰 칠하기.'));
  assert.equal(ui.recoverDocument({...ctx,reference:[previous,piece.replace('양쪽','양옆')]},piece),merged);
  assert(!ui.reviewIssue(ctx,merged));
  assert(!issue('50분 수업안에서 실습 단계만 써 줘.',piece));
  assert.equal(ui.recoverDocument({...ctx,edits:['실습만 남겨 줘.'],reference:[previous]},piece),piece);
  assert.equal(ui.recoverDocument({...ctx,reference:[previous]},piece.replace('미니','중급')),piece.replace('미니','중급'));
});
test('restore only a uniquely identified scene and keep the rest of the story', () => {
  const ctx=context('달을 찾는 그림책을 세 장면으로 구상해 줘.');
  ctx.reference=['**Scene 1: 시작**\n저녁이 됐다.\n\n**Scene 2: 숲**\n길을 걷는다.\n\n**Scene 3: 달**\n하늘에서 달을 찾았다.'];
  const single='**Scene 2: 숲**\n반딧불이를 따라간다.';
  assert.equal(ui.recoverDocument(ctx,single),ctx.reference[0].replace('길을 걷는다.','반딧불이를 따라간다.'));
  assert(ui.reviewIssue(ctx,ctx.reference[0]+'\n**Scene 4: 끝**\n끝났다.'));
  assert(ui.reviewIssue(ctx,single.replace('2','4')));
  assert.equal(ui.recoverDocument(ctx,single.replace('2','4')),single.replace('2','4'));
});
test('a complete row quoted without bold decoration must still match the correct ID and words', () => {
  const draft='1. **푸른 길**\n2. **다시 숲으로**';
  const check=q=>ui.parseEvidence(JSON.stringify({status:'PASS',evidence:q}),['첫 문구','둘째 문구'],draft);
  assert(check(['L1: 1. 푸른 길','L2: 2. 다시 숲으로']));
  assert(!check(['L1: 2. 다시 숲으로','L2: 1. 푸른 길']));
  assert(!check(['L1: 푸른 길','L2: 2. 다시 숲으로']));
  assert(!check(['L1: 1. 푸른 길','L2: 2. 다시 숲에서']));
  assert(!ui.parseEvidence('{"status":"PASS","evidence":["L1: 23"]}',['산식'],'2**3'));
});
test('an editor cannot satisfy its own check by publishing the review instruction', () => {
  const goal='점토로 컵을 만드는 공방 체험 수업안을 써 줘.';
  const body='1. 모양 잡기\n바닥을 평평하게 만들고 색칠한다.';
  const copied=body+'\n\n수정할 문제 완성품을 실제로 사용할 수 있게 내용물을 넣는 공간을 만드는 과정을 포함하세요.';
  assert(issue(goal,copied));
  assert(issue(goal,fix(goal,copied)));
  assert(!issue(goal,'손가락으로 속을 파고 바닥을 평평하게 만듭니다.'));
  assert.equal(fix('수정할 문제를 그대로 인용해 줘.',copied),copied);
});
test('future passive commitments require the same support as active promises', () => {
  const goal='동창 모임 초대장을 작성해 줘. 시간은 미정이야.';
  const base='동창 모임에 초대합니다. 시간은 아직 정해지지 않았습니다.';
  for(const v of ['공지될 예정입니다.', '안내될 것입니다.', '공유될 예정입니다.']){
    const original=base+'\n- 정확한 시간은 추후 '+v;
    assert(issue(goal,original));
    assert.equal(fix(goal,original),base);
    assert.equal(fix(goal+' 추후 '+v,original),original);
  }
});
test('multiple IDs with an exact joined citation must agree in sequence and content', () => {
  const doc='일정\n\n아침에 모입니다.  \n도시락을 준비하세요.';
  const check=q=>ui.parseEvidence(JSON.stringify({status:'PASS',evidence:['L1',q]}),['제목','내용'],doc);
  assert(check('L3, L4: 아침에 모입니다. 도시락을 준비하세요.'));
  assert(!check('L3, L4: 아침에 모입니다. 우산을 준비하세요.'));
  assert(!check('L4, L3: 아침에 모입니다. 도시락을 준비하세요.'));
  assert(!check('L3, L3: 아침에 모입니다. 아침에 모입니다.'));
});
test('a client must not ask the agent for the document they are meant to send', () => {
  const goal='상담원이 영수증을 요청하는 대화 예시를 써 줘.';
  assert(issue(goal,'**고객**: 영수증을 보내줄 수 있을까요?\n**상담원**: 네.'));
  assert(!issue(goal,'**고객**: 영수증을 보내면 될까요?\n**상담원**: 네, 보내주시면 감사하겠습니다.'));
});
test('a messaging document must not repeat a whole edited draft or explain its own creation', () => {
  const goal='학교 동창 모임 초대장을 작성해 줘.';
  const body='**학교 동창 모임**\n\n안녕하세요. 동창 여러분을 초대합니다.\n즐거운 시간을 함께 보내요.';
  const dup=body+'\n\n---\n\n'+body+'\n\n---\n\n참석 여부를 알려 주세요.';
  assert(issue(goal,dup));
  assert.equal(fix(goal,dup),body+'\n\n참석 여부를 알려 주세요.');
  const meta='로 시작하는 새로운 편지를 작성하는 것은 요구사항과 일치합니다.\n제안된 형식에 맞춰 새 초대장을 작성합니다.';
  assert(issue(goal,body+'\n\n'+meta));
  assert.equal(fix(goal,body+'\n\n'+meta),body);
  assert.equal(fix('편지 두 개를 그대로 인용해 줘.',dup),dup);
});
test('reject an editor label before a complete table and keep an explicitly requested label', () => {
  const table='| 항목 | 수량 |\n|---|---|\n| 책 | 4 |', raw='직전 결과\n'+table;
  assert(issue('책 4개를 표로 만들어 줘.',raw));
  assert.equal(fix('책 4개를 표로 만들어 줘.',raw),table);
  assert.equal(fix('직전 결과라고 맨 위에 써 줘.',raw),raw);
});
test('handoff modifiers cannot move to an item or silently add a negative action claim', () => {
  const goal='작은 학교 인계 메모를 써 줘. 빨간 가방은 입구에 있고 검은 가방은 위치 미상. 두 개 모두 잠금 상태야.';
  const ok='작은 학교 인계문\n빨간 가방은 입구에 있고 검은 가방은 위치 미상입니다. 두 가방 모두 잠금 상태입니다.';
  assert(!issue(goal,ok));
  assert(issue(goal,ok.replace('빨간 가방','작은 빨간 가방')));
  assert(issue(goal,ok.replace('미상','미정')));
  assert(issue(goal,ok+'\n추가 조치는 수행하지 않음.'));
  assert(!issue(goal+' 추가 조치는 수행하지 않았어.',ok+'\n추가 조치는 수행하지 않음.'));
});
test('evidence labels may repeat verified IDs, never additional claims or substitutions', () => {
  const parse=(data)=>ui.parseEvidence(JSON.stringify({status:'PASS',evidence:['ID L1','ID L2'],...data}),['이름','인원'],'노을\n세 명');
  assert(parse({}));
  assert(parse({id_list:['L1','L2']}));
  assert(!parse({id_list:['L1','L3']}));
  assert(!parse({id_list:['L1','L2'],reason:'취소'}));
  assert(!parse({id_list:['L1','L2'],note:'내용이 잘못됨'}));
  assert(!parse({id_list:['L1','L2'],evidence:['L1']}));
});
test('a copied calculation request is not a deliverable when followed by a formula', () => {
  const goal='남은 상자의 수를 식으로 계산해 줘. 처음에는 상자 12개가 있었고 5개를 썼어.';
  const draft='처음에는 상자 12개가 있었고 5개를 썼어. 남은 상자의 수를 계산해줘. 다음과 같이 계산했어:\n12 - 5 = 7개';
  assert(issue(goal,draft));
  assert(!issue(goal,'처음에는 상자 12개가 있었고 5개를 썼어.\n12 - 5 = 7개'));
});
test('a polite request with an object is not an informal reflexive command', () => {
  const ctx=context('‘책을 덮어 주세요’를 스페인어와 영어로 번역해서 그 순서대로 두 줄만 써 줘. 언어 이름은 붙이지 마.');
  assert(ui.reviewIssue(ctx,'Por favor, cerrate el libro.\nPlease close the book.'));
  assert(!ui.reviewIssue(ctx,'Por favor, cierre el libro.\nPlease close the book.'));
  assert(!ui.reviewIssue(ctx,'Por favor, trate el libro con cuidado.\nPlease handle the book with care.'));
});

test('clear object and action reversals are rejected in either translation order', () => {
  const goal='‘문을 열어 주세요’를 영어와 스페인어로 번역해서 그 순서대로 두 줄만 써 줘. 언어 이름은 붙이지 마.';
  const good='Please open the door.\nAbra la puerta, por favor.';
  assert(!issue(goal,good));
  for (const [word,other] of [['door','window'], ['puerta','ventana'], ['open','shut'], ['Abra','Cierre']])
    assert.match(issue(goal,good.replace(word,other)),/번역/,word);
  const window=goal.replace('문을 열어','창문을 닫아').replace('영어와 스페인어','스페인어와 영어');
  assert.match(issue(window,'Cierra la puerta, por favor.\nPlease close the window.'),/대상/);
  assert.match(issue(window,'Por favor, cierre la ventana.\nCould you open the window?'),/동작/);
  assert(!issue(window,'Por favor, cierre la ventana.\nPlease do not leave the window open.'));
  assert(!issue(window.replace('창문을 닫아','창문을 닫지 말아'),'No cierre la ventana.\nDo not close the window.'));
  assert(!issue(window.replace('창문을 닫아','문 대신 창문을 닫아'),'Cierre la ventana, no la puerta.\nClose the window instead of the door.'));
  assert(!ui.reviewIssue(context(window,['창문 대신 문으로 번역해 줘.']),'Por favor, cierre la puerta.\nPlease close the door.'));
});

test('verify an already aligned translation as written and still require the independent verdict', async () => {
  const ctx=context('‘창문을 닫아 주세요’를 스페인어와 영어로 번역해서 그 순서대로 두 줄만 써 줘. 언어 이름은 붙이지 마.');
  ctx.criteria=['두 언어를 순서대로'];
  for (const draft of ['Por favor, cierra la ventana.\nPlease shut the window.',
    '¿Podría cerrar la ventanilla, por favor?\nWould you mind closing the window?',
    'Cierre el ventanal, por favor.\nKindly close the window.',
    'Por favor, cerrar la ventana.\nPlease close the window.']) {
    const prompts=[];
    const result=await ui.evaluateReview(ctx,draft,{local:true,request:async prompt=>{
      prompts.push(prompt);
      return '{"status":"PASS","evidence":["L1,L2"]}';
    }});
    assert.equal(result.draft,draft);
    assert.equal(prompts.length,2);
    assert(prompts.every(p=>p.startsWith('Vibdle 최종 검토 · 대조\n')));
  }
  const bad='Por favor, cierre la puerta.\nPlease shut the window.';
  assert.match(ui.textReviewPrompt(ctx,bad,'',false),/검토 · 편집/);
  assert.match(ui.textReviewPrompt(ctx,'Please close the window.\nCierre la ventana.','',false),/검토 · 편집/);
  assert.equal(ui.recoverDocument(ctx,bad,true),bad);
  const held=await ui.evaluateReview(ctx,bad,{local:true,request:async()=>'{"status":"PASS","evidence":["L1,L2"]}'});
  assert(!held.ok);
});

test('title editor may return a JSON list of individual strings, never a verdict or instruction', () => {
  const ctx=context('회의 제목 후보를 두 개 써 줘. 두 제목 모두 ‘산’과 ‘겨울’을 포함해야 해. 제목 하나당 한 줄로 써 줘.',
    ['제목 개수만 세 개로 바꿔 줘.','‘겨울’만 ‘봄’으로 바꿔 줘.']);
  const draft='1. 봄의 산\n2. 산에서 본 봄';
  assert.equal(ui.titleArrayEdit(ctx,draft,'["봄의 산","새로운 산의 봄"]'),draft+'\n3. 새로운 산의 봄');
  assert.equal(ui.titleArrayEdit(ctx,draft,'{"titles":["새로운 산의 봄"]}'),draft+'\n3. 새로운 산의 봄');
  assert(!ui.titleArrayEdit(ctx,draft,'{"titles":["새로운 산의 봄"],"status":"PASS"}'));
  for (const bad of ['[]','["봄의 산"]','[{"title":"산과 봄"}]','["봄 산\\n새로운 제목"]','["산과 가을"]',
    '["산과 봄", 2]','["산과 봄"] 반영','["산과 봄","PASS"]','["산과 봄","검토 기준: 산과 봄"]']) {
    assert(!ui.titleArrayEdit(ctx,draft,bad),bad);
  }
  assert(!ui.titleArrayEdit(context('표어를 써 주세요.'),draft,'["새로운 산의 봄"]'));
});
test('a dialogue with a representative needs interaction even if the checklist covers only one voice',()=>{
  const goal='직원이 안내문을 요청하는 대화 예시를 작성해 줘.';
  assert(issue(goal,'안녕하세요. 안내문을 부탁드립니다.'));
  assert(issue(goal,'직원: 안녕하세요.\n직원: 안내문을 부탁드립니다.'));
  assert(!issue(goal,'직원: 안내문을 부탁드립니다.\n방문자: 여기 있어요.'));
  assert(!issue(goal,'“안내문을 부탁드립니다.” “여기 있어요.”'));
  assert(!issue('직원이 안내문을 요청하는 대화에서 직원의 대사만 써 줘.','안내문을 부탁드립니다.'));
});
test('creative writing must not start with reviewer objections or end in failure details',()=>{
  const goal='구름을 돌보는 새를 주인공으로 그림책을 구성해 줘.';
  assert(issue(goal,'잘못된 요청입니다. 캐릭터가 모순됩니다.\n1. 새가 구름을 덮는다.'));
  assert(issue(goal,'1. 새가 구름을 덮는다.\n실패: 잘못된 캐릭터 명시'));
  assert(!issue(goal,'1. 새가 구름을 덮는다.\n2. 구름이 기지개를 켠다.'));
  assert(!issue('실패: 잘못된 캐릭터 명시를 원문 그대로 인용해 줘.','실패: 잘못된 캐릭터 명시'));
});
test('repeated references to one line still require the reviewer to cite each criterion',()=>{
  const criteria=['식','답'], body='9 + 4 = 13개';
  assert(!ui.parseEvidence('{"status":"PASS","evidence":["L1"]}',criteria,body));
  assert(ui.parseEvidence('{"status":"PASS","evidence":["L1","L1"]}',criteria,body));
  assert(!ui.parseEvidence('{"status":"PASS","evidence":["L1","L2"]}',criteria,body));
});

test('a bilingual edit may label all rows in either of the requested languages',()=>{
  const goal='‘자리에 앉아 주세요’를 스페인어와 영어로 번역해서 그 순서대로 두 줄만 써 줘. 언어 이름은 붙이지 마.';
  const one='Español: Siéntese, por favor.';
  assert.equal(ui.unlabelTranslations(goal,'Inglés: Please sit down.\n'+one),'Siéntese, por favor.\nPlease sit down.');
  for (const other of ['Alemán: A', '영어: A\nInglés: B','Spanish: A','프랑스어: A'])
    assert.equal(ui.unlabelTranslations(goal,one+'\n'+other),one+'\n'+other);
});
test('handoff can restore a lost unknown location only with an unambiguous object and explicit source',()=>{
  const goal='보관함 인계 메모를 써 줘. 빨간 가방은 입구에 있고 검은 가방은 위치 미상. 두 개 모두 잠금 상태야.';
  const text='빨간 가방은 입구에 있고 검은 가방은 위치 미정. 두 가방 모두 잠금 상태야.';
  assert.equal(fix(goal,text),text.replace('미정','미상'));
  assert.equal(fix(goal.replace('미상','미정'),text),text);
  const wrong='빨간 가방은 위치 미정. 검은 가방은 입구에 있음. 두 가방 모두 잠금 상태야.';
  assert.equal(fix(goal,wrong),wrong);
});
test('long repeated narrative fragments require a rewrite unless repetition is requested',()=>{
  const goal='곤충을 주인공으로 짧은 동화를 써 줘.';
  const again='아침 햇살에 눈을 반짝이며 형형색색 꽃들을 바라봤다.';
  const text=['풀밭에 도착했다.','기다렸다.','또 기다렸다.','출발했다.'].map(line=>line+' '+again).join(' ');
  assert(issue(goal,text));
  assert(!issue(goal+' 후렴을 반복해 줘.',text));
  assert(!issue(goal,again+' 산책을 마쳤다.'));
});
test('a paraphrase of a workshop rubric cannot stand in for a construction step',()=>{
  const goal='점토로 화분을 만드는 공방 체험 수업안을 써 줘.';
  assert(issue(goal,'쓰임새에 맞게 내용물을 넣는 공간을 만드는 과정을 설명하고 안정적인 받침을 다듬는 방법을 포함한다.'));
  assert(issue(goal,'구멍을 만들지 않는다. 밑면은 넓게 한다.'));
  assert(!issue(goal,'코일을 여러 층 쌓아 속이 빈 몸통을 만들어요. 바닥을 단단히 다져요.'));
  assert(!issue(goal,'나무 도구로 중앙을 누르며 오목하게 빚고 입구를 넓힌다.'));
  assert(!issue(goal,'엄지로 구멍을 내고 가장자리를 부드럽게 다듬는다.'));
});
test('a flat base instruction can precede or follow the adjective, and must be affirmative',()=>{
  const goal='흙으로 꽃병을 만드는 공방 수업안을 써 줘.';
  const draft='손으로 속을 파고 평평한 밑면을 유지한다.\n- 모양 유지: 아래쪽 끝을 뾰족하게 다듬기.';
  assert.equal(fix(goal,draft),draft.split('\n')[0]);
  for (const text of [draft.replace('유지한다','유지하지 않는다'),draft.replace('평평한 밑면을 유지한다','밑면을 평평하게 만들지 않는다')])
    assert.equal(fix(goal,text),text);
});

test('notice repair drops only unsupported qualifiers and standalone future promises', () => {
  const goal = '수요일 오후 3시에 운동회가 있어. 안내문을 만들어 줘.';
  const confirmed = '수요일 오후 3시에 운동회가 있습니다.';
  const extra = '다음 주 ' + confirmed + '\n참석 여부는 별도로 공지됩니다.';
  assert.equal(fix(goal,extra), confirmed);
  assert.equal(fix('다음 주 ' + goal, '다음 주 ' + confirmed), '다음 주 ' + confirmed);
  assert.equal(fix(goal,extra,['다음 주 일정이야.']),extra);
  assert.equal(ui.recoverDocument({...context(goal),source:extra},extra),extra);
  const mixed = confirmed + '\n참석 여부는 별도로 공지됩니다. 복장은 편하게 준비하세요.';
  assert.equal(fix(goal,mixed),mixed);
});

test('restore an omitted menu row only when the previous pair and both names are grounded', () => {
  const goal = '새 음료인 딸기 소다와 청포도 소다의 맛을 메뉴판에 써 줘.';
  const ctx = {...context(goal), choices:['딸기 소다를 강조해 줘.']};
  const revised = '딸기 소다: 새콤달콤해요.';
  const recover = prior => ui.recoverDocument({...ctx,reference:[prior]},revised);
  const prior = '딸기 소다: 달콤해요.\n청포도 소다: 산뜻해요.';
  assert.equal(recover(prior),revised + '\n청포도 소다: 산뜻해요.');
  assert.equal(recover(prior.replace('청포도','자몽')),revised);
  assert.equal(recover(prior.replace('산뜻해요','청포도와 우유의 만남')),revised);
  assert.equal(recover(prior + '\n특별 할인 행사'),revised);
  assert.equal(ui.recoverDocument({...ctx,reference:[prior],edits:['청포도 소다는 빼 줘.']},revised),revised);
});

test('an OX answer must select just one alternative', () => {
  const goal = 'OX 퀴즈 하나와 정답을 써 줘.';
  const prompt = '바람은 움직이는 공기다.\n정답: ';
  for (const ambiguous of ['O / X', 'OX', '×, ○', '(X·O)'])
    assert(issue(goal,prompt + ambiguous),ambiguous);
  assert(!issue(goal,prompt + 'O'));
});

test('an OX quiz cannot use truth markers to name two quantities or unrelated answers',()=>{
  const goal='과학 OX 퀴즈 한 문제를 만들어 줘. 정답과 해설도 넣어 줘.';
  for (const text of [
    '**OX 퀴즈**\n**1. 곤충의 다리는 몇 개인가요?**  \nO (6개)  \nX (8개)\n\n**정답 및 해설**\n- **정답: O (6개)**',
    '첫 번째 계절은 무엇일까요?\n- O: 봄\n- X: 겨울\n정답: O',
    '소금과 설탕 중 골라 보세요.\n(O) 소금\n(X) 설탕\n정답: X',
    '방향을 고르세요. O(동쪽) / X(서쪽)\n정답: X',
    '사진의 새를 고르세요. O(참새) X(제비)\n정답: O',
    '문제: 꽃잎의 색을 고르세요.\n○ : 파랑\n× : 노랑\n정답: ○',
    '문제: 열매가 익는 계절을 고르세요.\nX. 가을\nO. 여름\n정답: X',
    '시간은 얼마인가요? (O/X)\n정답: O (1시간)',
    '문제: 한 반의 학생 수는 몇 명일까요?\n정답: O',
  ]) assert.match(issue(goal,text+'\n해설: 관찰 결과입니다.'),/OX/,text);
  const changed = context(goal,['객관식으로 형식을 바꿔 줘.']);
  assert(!ui.reviewIssue(changed,'색깔은 무엇인가요?\nO(빨강) X(파랑)\n정답: O'));
});

test('real OX statements and yes-or-no questions keep their truth labels and explanations',()=>{
  const goal='과학 OX 퀴즈 한 문제를 만들어 줘. 정답과 해설도 넣어 줘.';
  for (const draft of [
    '**OX 퀴즈**\n**1. 곤충은 다리가 여섯 개이다.**  \nO (맞음)  \nX (틀림)\n\n**정답 및 해설**\n- **정답: O (맞음)**',
    '곤충은 다리가 6개인가요? (O/X)\n정답: O',
    '정사각형에는 꼭짓점이 4개 있다. O(참) / X(거짓)\n정답: O',
    '토끼는 포유류일까요?\n○ : 그렇다\n× : 아니다\n정답: ○',
    '2 × 3은 6이다.\nO. 맞습니다\nX. 틀립니다\n정답: O',
    '물이 얼면 얼음이 된다.\nO (True)\nX (False)\n정답: O',
    '어떤 새들은 날지 못하나요? (O/X)\n정답: O',
    '우리는 언제나 같은 속도로 걷는다. (O/X)\n정답: X',
  ]) assert(!issue(goal,draft+'\n해설: 무엇일까요? 답은 관찰 결과를 보면 알 수 있어요.'),draft);
});

test('OX 문제의 소개문과 미리 노출한 판정을 실제 문항과 두 선택지로 오인하지 않는다', async()=>{
  const goal='초등학생용 과학 OX 퀴즈 하나를 써 줘. 정답과 해설은 맨 아래로.';
  const contextQuiz={...context(goal),criteria:['문제와 풀이']};
  const stem='물은 얼면 고체가 된다.';
  const key='\n정답: O\n해설: 얼음은 모양을 유지하는 고체야.';
  const meta='물이 얼면 고체가 된다는 것을 맞히는 OX 퀴즈입니다.';
  for (const before of [meta+'\nO',meta,meta+'\n(O/X)','OX 퀴즈\nO / X',stem+'\nO',stem+'\n- **X**',
    stem+' (O)',stem+'\n[×]',stem+'\nO / X\nO',stem+'\nO\nO','정답: O\n'+stem]) {
    assert.match(issue(goal,before+key),/OX|정답/,before);
  }
  for (const before of [stem,stem+' (O/X)',stem+'\nO\nX',stem+'\n- ×\n- ○',stem+'\nO(참)\nX(거짓)',
    stem+'\n(O) / (X)',stem+' (O) (X)','2 × 3은 6이다. (O/X)']) assert.equal(issue(goal,before+key),'',before);
  assert.equal(issue('이 OX 문제의 정답만 알려 줘.', '정답: O'),'');
  assert.equal(issue('과학 OX 퀴즈 하나를 만들어 줘. 정답과 해설을 문항 앞에 넣어.',key.trim()+'\n'+stem),'');
  assert.match(issue(goal,meta+'\nO(참)\nX(거짓)'+key),/OX/);
  const pass='{"status":"PASS","evidence":["L1"]}';
  const raw=meta+'\nO'+key;
  assert(!(await ui.evaluateReview(contextQuiz,raw,{local:true,request:()=>pass})).ok);
  const replies=[stem+' (O/X)'+key,pass];
  const corrected=await ui.evaluateReview(contextQuiz,raw,{local:true,request:()=>replies.shift()});
  assert.equal(corrected.draft,stem+' (O/X)'+key);
  assert.equal(replies.length,0);
});

test('한 문항의 명시적 참·거짓 기호만 바꾸고 정답과 해설은 독립적으로 재검토한다',async()=>{
  const goal='어린이용 과학 OX 퀴즈 하나로 만들어 줘. 정답과 해설은 맨 아래로.';
  const ctx={...context(goal),criteria:['정답과 해설이 맞는지 확인']};
  const heading='**OX 퀴즈**\n\n1. 물은 얼면 고체가 된다.';
  const reason='얼음은 모양을 유지하는 고체야.';
  const raw=heading+'  \n   A. 참  \n   B. 거짓  \n\n---\n\n**정답**  \nA  \n\n**해설**  \n'+reason;
  const expected=heading+' (O/X)\n\n정답: O\n해설: '+reason;
  assert.equal(fix(goal,raw),expected);
  assert.equal(fix(goal,expected),expected);
  const reversed=raw.replace('A. 참','A. 거짓').replace('B. 거짓','B. 참');
  assert.equal(fix(goal,reversed),expected.replace('정답: O','정답: X'));
  assert.equal(fix(goal,reversed.replace('\nA  ','\nB  ')),expected);
  for (const invalid of [raw.replace('A. 참','A. 거짓'),raw.replace('A. 참','B. 참'),raw.replace('A. 참','A. 액체'),
    raw.replace('\nA  ','\nA / B '),raw.replace('\nA  ','\nC  '),raw+'\n\n해설: 다른 내용',raw.replace('1.','2.')]) {
    assert.equal(fix(goal,invalid),invalid);
  }
  assert.equal(fix(goal,raw,['보기는 그대로 유지해 줘.']),raw);
  assert.equal(ui.recoverDocument({...ctx,source:'별도 자료'},raw),raw);
  assert.equal(fix(goal+' A/B 표기를 유지해.',raw),raw);
  assert.match(issue(goal,expected.replace(reason,'물은 얼면 고체가 된다.')),/해설/);
  const messages=[];
  const result=await ui.evaluateReview(ctx,raw,{local:true,request:(prompt,purpose)=>{
    messages.push({prompt,purpose});
    return '{"status":"PASS","evidence":["L3,L5,L6"]}';
  }});
  assert.equal(result.draft,expected);
  assert.equal(messages.length,2);
  for (const {purpose,prompt} of messages) {
    assert.equal(purpose,'recheck');
    assert.match(prompt,/검토 · 대조/);
    assert(!prompt.includes('A. 참'));
  }
  assert(!(await ui.evaluateReview(ctx,raw,{local:true,request:()=> 'FAIL'})).ok);
});

test('an unsupported multiple-choice format stays on hold until a fresh OX candidate is independently reviewed',async()=>{
  const ctx=context('과학 OX 퀴즈 하나와 정답을 써 줘.');
  ctx.criteria=['참과 거짓을 구분할 수 있다.'];
  const draft='곤충의 다리 개수는 얼마인가요?\nO (6개)\nX (8개)\n정답: O';
  const fixed='곤충은 다리가 여섯 개이다.\n정답: O';
  const pass='{"status":"PASS","evidence":["L1,L2"]}';
  const run=async replies=>{
    const prompts=[];
    const result=await ui.evaluateReview(ctx,draft,{local:true,request:async prompt=>{
      prompts.push(prompt);
      return replies.shift() || pass;
    }});
    return {result,prompts};
  };
  assert(!(await run([pass,pass,pass])).result.ok);
  assert(!(await run([draft,draft,pass])).result.ok);
  const {result,prompts}=await run([fixed,pass]);
  assert.equal(result.draft,fixed);
  assert.match(prompts[0],/검토 · 편집/);
  assert.match(prompts[1],/검토 · 대조/);
  assert(!prompts[1].includes('8개'));
});

test('a title retry retains the latest constraints without teaching the editor to echo rejected lines', () => {
  const ctx = context('안내 제목 후보를 두 개 써 줘. 두 제목 모두 ‘산’과 ‘겨울’을 포함해야 해. 제목 하나당 한 줄로 써 줘.',
    ['제목 개수만 세 개로 바꿔 줘.','‘겨울’만 ‘봄’으로 바꿔 줘.']);
  ctx.criteria = ['세 제목'];
  const draft = '1. 봄의 산\n2. 산에서 본 봄';
  const retry = ui.textReviewPrompt({...ctx,retryEdit:true},draft,'',false);
  assert.match(retry,/산/);
  assert.match(retry,/봄/);
  assert.doesNotMatch(retry,/겨울|산에서 본 봄/);
  assert(!ui.completeTitles(ctx,draft,draft));
});

test('a workshop rewrite keeps the requested time and choice without repeating the faulty step', () => {
  const goal = '점토로 컵을 만드는 30분 공방 수업안을 써 줘.';
  const ctx = {...context(goal),choices:['서로의 작품 감상하기'],criteria:['교실에서 따라 할 수 있는 과정']};
  const draft = '도입 5분\n컵 빚기 20분\n- 바닥을 뾰족하게 만듭니다.\n작품 감상 5분';
  const prompt = ui.textReviewPrompt(ctx,draft,'',false);
  assert(prompt.includes(goal));
  assert(prompt.includes(ctx.choices[0]));
  assert.match(prompt,/컵 빚기 20분/);
  assert.doesNotMatch(prompt,/뾰족하게/);
});
test('검토용 메모가 붙은 문의 초안은 근거 항목의 요청 여부와 본문을 구별한다', () => {
  const goal='공연 시간이 안내판에는 1시, 예매 내역에는 5시야. 확정하지 말고 문의를 써 줘.';
  const main='공연이 안내판에는 1시, 예매 내역에는 5시로 나옵니다. 실제 시각을 확인해 주세요.';
  const memo=main+'\n\n---\n\n**근거 및 확인 사항**  \n- 안내판은 1시\n- 사용자 요청에 따라 시간 확정 금지';
  assert.equal(fix(goal,memo),main);
  assert.equal(fix(goal+' 근거 및 확인 사항도 적어 줘.',memo),memo);
  const facts=memo.replace('사용자 요청에 따라 시간 확정 금지','예매 내역은 5시');
  assert.equal(fix(goal,facts),facts);
});

test('서로 다른 시각을 문의하는 발신자를 수신자로 뒤바꾸지 않는다', () => {
  const goal='개막식이 포스터에는 4시, 공지에는 6시로 나와. 확정하지 말고 문의 초안을 써 줘.';
  const facts='포스터에는 4시, 공지에는 6시로 나와 있습니다. ';
  const ask=facts+'정확한 개막 시각을 알려 주세요.';
  assert.match(issue(goal,facts+'정확한 시각을 확인해야 합니다. 문의 부탁드립니다.'), /직접 요청/);
  assert.equal(issue(goal,ask),'');
  const memo=ask+'\n\n[작성 기준 요약]\n- 출처 비교\n- 미확정 상태 유지';
  assert.equal(fix(goal,memo),ask);
  assert.equal(fix(goal+' 작성 기준 요약도 붙여 줘.',memo),memo);
  assert.equal(fix(goal,memo+'\n다른 내용'),memo+'\n다른 내용');
});

test('a menu name is not proof of ingredients in descriptions of blends or pairings', () => {
  const goal = '콩 라테의 맛을 메뉴판에 소개해 줘.';
  const claim = '콩 라테는 담백한 콩이 따뜻한 우유와 조화를 이룹니다.';
  for (const [body,ingredient] of [
    [claim,'우유'], ['콩 라테는 코코넛과 어우러져 부드러워요.','코코넛'],
    ['콩 라테는 콩과 꿀의 조화가 돋보여요.','꿀'],
    ['콩 라테는 우유와 콩의 부드러운 조합입니다.','우유'],
    ['콩 라테는 아몬드를 곁들여 고소해요.','아몬드'],
    ['콩 라테: 콩이 바닐라와 어우러져요.','바닐라'],
    ['콩 라테는 코코넛으로 만든 음료입니다.','코코넛'],
    ['콩 라테는 얼음과 바닐라가 어우러져요.','바닐라'],
  ]) assert.match(issue(goal,body),new RegExp(ingredient),body);
  assert(!issue(goal+' 원료는 콩과 우유야.',claim));
  assert(!issue(goal+' 코코넛을 사용해.', '콩 라테는 코코넛으로 만든 음료입니다.'));
  assert(!issue(goal, '콩 라테는 두 가지가 어우러져요.'));
  assert(!ui.reviewIssue({...context(goal),source:'재료: 콩, 우유'},claim));
  assert(!ui.reviewIssue(context(goal,['우유도 원료야.']),claim));
  assert(ui.reviewIssue({...context(goal),choices:['우유의 맛을 강조하세요.']},claim));
  for (const body of [
    '콩 라테는 우유와 어우러지지 않습니다.', '콩 라테는 우유를 넣지 않습니다.',
    '콩 라테는 우유와 조화를 이루나요?', '콩 라테는 우유처럼 부드러워요.',
    '콩 라테는 은은한 단맛과 조화를 이룹니다.', '콩 라테는 향과 맛이 어우러져요.',
    '콩 라테는 산미와 부드러운 풍미의 조화가 좋아요.', '콩 라테는 쿠키와 잘 어울려요.',
    '콩 라테는 고소함과 부드러움이 어우러집니다.',
    '콩 라테에 원하시면 얼음을 넣어 드세요.', '콩 라테에 바나나를 곁들여 보세요.'
  ]) assert(!issue(goal,body),body);
  assert(!issue('새로운 라테 맛을 개발할 메뉴 조합을 추천해 줘.',claim));
});

test('a repeated menu entry or whole paragraph may be removed without discarding unique text', () => {
  const goal = '새 음료인 딸기 소다와 청포도 소다의 맛을 메뉴판에 써 줘.';
  const a = '딸기 소다는 상큼한 과일 향을 느낄 수 있어요.';
  const b = '청포도 소다: 산뜻한 맛으로 마무리해요.';
  const pair = a+'\n'+b;
  const last = '상큼한 음료를 고르세요.';
  const repeated = pair+'\n\n'+a+'  \n'+b+'\n'+last;
  assert.match(issue(goal,repeated),/반복|중복/);
  assert.equal(fix(goal,repeated),pair+'\n\n'+last);
  const paragraph = pair+'\n'+last;
  assert.equal(fix(goal,paragraph+'\n\n'+paragraph),paragraph);
  assert.equal(fix(goal,pair+'\n'+a),pair);
  assert.equal(fix(goal,pair+'\n'+a+' '+last),pair+'\n'+a+' '+last);
  assert.equal(fix(goal+' 매 단락에 메뉴 이름과 설명을 반복해 줘.',repeated),repeated);
  assert.equal(fix(goal+' 내용을 그대로 인용해 줘.',repeated),repeated);
  assert.equal(ui.recoverDocument({...context(goal),source:repeated},repeated),repeated);
  const table = '| 특징 | 음료 |\n|---|---|\n| 상큼 | 딸기 소다 |\n| 상큼 | 청포도 소다 |';
  assert.equal(fix(goal,table),table);
  assert(!issue(goal,table));
  const parallel = '딸기 소다\n차갑게 드세요.\n청포도 소다\n차갑게 드세요.';
  assert.equal(fix(goal,parallel),parallel);
  assert(!issue(goal,parallel));
});
test('상담원이 증빙 제출을 요청하는 것과 고객이 자료를 원하는지 묻는 것은 다르다', () => {
  const goal='상담원이 파손 배송 건에 사과하고 사진을 요청하는 대화 예시를 써 줘.';
  const text='김현아: 불편을 드려 죄송합니다. 사진을 원하시는 건지 확인해 주시겠어요?\n한결: 네, 사진이 필요합니다.';
  assert.match(issue(goal,text), /요청/);
  assert.ok(!issue(goal, '김현아: 죄송합니다. 파손된 부분의 사진을 보내주시겠어요?\n한결: 네.'));
  assert.ok(!issue(goal, '담당자: 죄송합니다. 사진을 원하시는지부터 확인할게요. 파손 사진을 첨부해 주실래요?\n고객: 네.'));
  assert.ok(!issue(goal,'상담원: 죄송합니다. 사진을 부탁드릴게요.\n고객: 네.'));
});
test('인계문에서 생성 과정에 대한 괄호 메모만 빼고 요청한 주석은 보존한다', () => {
  const goal = '보관 기록을 인계문으로 만들어 줘.';
  const text = '보관 위치 미상';
  const draft = text+'\n\n[이 내용은 제공된 정보 기반으로 작성됨. 추가 설명이나 해석은 포함되지 않음.]';
  assert.equal(fix(goal,draft),text);
  assert.equal(fix(goal+' 작성 근거도 남겨 줘.',draft),draft);
  assert.equal(fix(goal,text+'\n[물품은 포함되지 않음.]'),text+'\n[물품은 포함되지 않음.]');
});
test('인원수 정정 뒤 다시 적은 계산 요청과 실제 산식을 분리한다', () => {
  const goal = '일반 3명, 학생 4명 각각 1000원이야. 총액을 계산해 줘.';
  const edits = ['학생은 2명으로 정정해 줘.'];
  const sums='일반 3 × 1000 = 3000\n학생 2 × 1000 = 2000\n합계 5000원';
  const text=goal.replace('4명','2명')+'\n\n'+sums;
  assert.equal(fix(goal,text,edits),sums);
  assert.equal(fix(goal+' 질문도 그대로 써 줘.',text,edits),text);
  assert.equal(ui.draftingRemnants(context(goal,edits),text.replace('2명','8명')),text.replace('2명','8명'));
});
test('특정 제목 유지 선택은 직전 제목 목록에 실제로 있는 문구만 복원한다', () => {
  const ctx=context('표지 제목 3개를 써 줘. 각각 꿈이라는 말을 넣고 숫자는 빼 줘.');
  const before='꿈과 희망\n꿈이 머무는 곳\n꿈의 시작';
  const newer='여름의 꿈\n가을의 꿈\n겨울의 꿈';
  ctx.choices=['꿈이 머무는 곳 제목 유지'];
  ctx.reference=[before];
  assert.equal(ui.recoverDocument(ctx,newer),before);
  assert.ok(ui.selectedEditIssue(ctx,newer));
  assert.ok(!ui.selectedEditIssue(ctx,before));
  assert.equal(ui.recoverDocument({...ctx,reference:[]},newer),newer);
  assert.equal(ui.recoverDocument({...ctx,edits:['겨울을 넣어 줘.']},newer),newer);
  assert.equal(ui.recoverDocument({...ctx,choices:['이전 제목 유지']},newer),newer);
});
test('순위 앞의 재진술은 모든 수량이 실제 순위에도 있는 경우에만 제거한다', () => {
  const goal='과일 판매량을 순서대로 정리하고 순위를 표시해 줘. 배 7개, 사과 9개.';
  const intro='판매량 정리하고 순위 표시해 줘. 사과 9개, 배 7개.';
  const ranks='1위 사과 9개\n2위 배 7개';
  assert.equal(fix(goal,intro+'\n\n'+ranks),ranks);
  assert.equal(fix(goal,intro+'\n\n1위 사과 9개'),intro+'\n\n1위 사과 9개');
});

test('제목 수를 늘린 뒤 추가 선택을 해도 기존 문구와 순서, 새로 생성한 마지막 제목을 보존한다', () => {
  const goal='잡지 제목 후보를 두 개 써 줘. 두 제목 모두 ‘달’과 ‘마을’을 포함해야 해. 제목 하나당 한 줄로 써 줘.';
  const count='제목 개수만 세 개로 바꿔 줘.';
  const swap='‘마을’만 ‘해변’으로 바꿔 줘.';
  const initial='1. 마을 위의 달  \n2. 달이 뜨는 마을';
  const drift='1. 마을 달 소식\n2. 마을 달 안내';
  const firstTwo=initial.replaceAll('마을','해변');
  const newer=drift.replaceAll('마을','해변');
  const more='\n3. 해변에 비친 달';
  const entries=[
    {prompt:goal,reply:initial,criteria:[]},
    {prompt:count,reply:drift,continuesTask:true,criteria:[]},
    {prompt:swap,reply:newer,continuesTask:true,criteria:[]},
    {prompt:'설명 추가하기',reply:newer,decision:{operation:'edit',label:'설명 추가하기'},criteria:[]},
    {prompt:'잡지 제목 후보 추가하기',reply:newer+more,decision:{operation:'edit',label:'잡지 제목 후보 추가하기'},criteria:[]},
  ];
  const expanded=ui.reviewContext({entries:entries.slice(0,2)});
  assert.equal(expanded.preservedTitles,initial);
  assert.equal(ui.retainTitles(expanded,initial,drift+'\n3. 달과 마을 풍경'),initial+'\n3. 달과 마을 풍경');
  assert.equal(ui.retainTitles(expanded,initial,drift+'\n3. 다른 제목'),initial);
  assert.equal(ui.reviewContext({entries:entries.slice(0,4)}).preservedTitles,firstTwo);
  const ctx=ui.reviewContext({entries});
  assert.equal(ctx.preservedTitles,firstTwo+more);
  assert.match(ui.reviewIssue(ctx,newer+more),/기존 제목/);
  assert(!ui.reviewIssue(ctx,firstTwo+more));
  assert.equal(entries.at(-1).reply,newer+more);
  entries.at(-1).decision.label='기존 제목을 다른 문구로 교체';
  assert(!ui.reviewContext({entries}).preservedTitles);
});

test('이야기 확장에서 새로 반복한 짧은 동작만 덜어 내며 뒤의 이름 변경은 본문을 그대로 보존한다', () => {
  const before='여우 별이가 작은 섬에 도착했다.';
  const goal='여우 별이가 섬에 가는 동화를 써 줘.';
  const ctx={...context(goal),choices:['이야기를 더 길게 써 줘'],reference:[before]};
  const first=' 별이는 가만히 앉았다. 파도가 일었다. 빛이 멀리서 반짝였다.';
  const last=' 별이는 빛을 따라 집으로 돌아왔다.';
  const draft=before+first+' 별이는 조용히 앉았다. 별이는 가만히 앉았다.'+last;
  const fixed=before+first+last;
  assert.equal(ui.recoverDocument(ctx,draft),fixed);
  assert.match(ui.reviewIssue(ctx,draft),/같은 동작/);
  assert(!ui.reviewIssue(ctx,fixed));
  for(const extra of [{goal:goal+' 반복 구조를 사용해.'},{choices:['주인공 이름 바꾸기']},
      {edits:['주인공 이름만 다온이로 바꿔 줘.']},{reference:[]},{source:'원작'}]) {
    assert.equal(ui.recoverDocument({...ctx,...extra},draft),draft);
  }
  const distinct=draft.replace('조용히 앉았다','바위에 앉았다');
  assert.equal(ui.recoverDocument(ctx,distinct),distinct);
  assert.equal(engine.replacementText(fixed,['별이','다온이']),fixed.replaceAll('별이','다온이'));
});

test('이미 끝난 개명의 재선택으로 주인공이나 본문을 임의로 다시 바꾸지 않는다', () => {
  const t={edits:['주인공 이름만 보리로 바꿔 줘.'],replacement:['두리','보리']};
  const body='보리가 강을 건넜다.';
  assert(ui.repeatedRename(t,body,'기존 소설의 주인공 이름을 보리로 변경'));
  assert(!ui.repeatedRename(t,body,'주인공 이름을 다리로 변경'));
  assert(!ui.repeatedRename(t,body,'이름을 보리로 바꾸고 장면 추가'));
  assert(!ui.repeatedRename(t,'두리가 강을 건넜다.','주인공 이름을 보리로 변경'));
});

test('A single numbered scene edit preserves the rest of a complete numbered storyboard',()=>{
  const old='1. 새벽이 밝는다.\n2. 바다를 건넌다.\n3. 고향으로 돌아온다.';
  const c={...context('그림책을 세 장면으로 써 줘.'),reference:[old]};
  const edit='2. 파도를 타고 웃으며 바다를 건넌다.';
  assert.equal(ui.recoverDocument(c,edit),old.replace('2. 바다를 건넌다.',edit));
  for(const reference of [[old.slice(old.indexOf('2.'))],[old.replace('1.','2.')]])
    assert.equal(ui.recoverDocument({...c,reference},edit),edit);
  assert.equal(ui.recoverDocument(c,'4. 밖으로 나온다.'),'4. 밖으로 나온다.');
});
test('Lesson editing instructions and bare button labels cannot be published',()=>{
  const label='도예 수업의 실습 설명 수정';
  const c={...context('초보자가 점토로 강아지 화분을 만드는 수업을 준비해 줘.'),choices:[label]};
  const body='흙을 손으로 빚어 바닥을 평평하게 만들고 중앙에 홈을 파기';
  for(const line of ['준비만','선택한 부위와 손동작을 포함해 실제로 빚는 순서',label])
    assert.match(ui.reviewIssue(c,body+'\n'+line),/편집 지시/);
  assert.ok(!ui.detailIssue(c,body));
});
test('A new follow-up commitment is removed without losing the venue status',()=>{
  const c=context('6시 모임 초대장을 써 줘. 장소는 미정.');
  const s='6시에 모여요. 장소는 미정입니다.';
  const extra=s+' 자세한 내용은 추후 안내드리겠습니다.';
  assert.equal(ui.fitInvitation(c,extra),s);
  assert.equal(ui.fitInvitation({...c,edits:['추후 안내 얘기는 그대로 두세요.']},extra),extra);
  assert.equal(ui.fitInvitation({...c,choices:['장소 추후 공지 추가']},extra),extra);
});

test('A rain cancellation must not quietly become a forecast cancellation',()=>{
  const goal='수요일 오전 10시 소풍 안내문을 써 줘. 비가 오면 취소야.';
  const text='수요일 오전 10시 소풍입니다. 비가 오면 취소합니다.';
  const forecasts=text+'\n※ 비 예보 시 활동 중단\n※ 날씨 변화에 따라 계획 조정 가능';
  assert.match(issue(goal,forecasts),/예보/);
  assert.equal(fix(goal,forecasts),text);
  assert.equal(fix(goal+' 예보 시 활동도 중단해.',forecasts),forecasts);
  assert.equal(fix(goal,text+'\n※ 비 예보 시 우산 준비'),text+'\n※ 비 예보 시 우산 준비');
});
test('Generated preambles cannot substitute for requested copy',()=>{
  assert.match(issue('대체 텍스트 한 문장을 써 줘.', '중앙에 원 하나가 있는 그림의 대체 텍스트는 다음과 같다.'),/대체/);
  assert.match(issue('‘문을 열어 주세요’를 스페인어와 영어로 번역해서 언어 이름은 붙이지 마.',
    'Open the door in Spanish: Abra la puerta.\nOpen the door in English: Open the door.'),/언어/);
  const goal='들판의 고양이에 대한 그림책을 두 장면으로 써 줘.';
  const story='장면 1. 고양이가 보인다.\n장면 2. 고양이가 달린다.';
  const note='\n\n---\n**Verification**\n- 모든 내용이 원문 조건에 부합합니다.';
  assert.equal(fix(goal,story+note),story);
  assert.equal(fix(goal+' 검증 부분까지 써 줘.',story+note),story+note);
});
test('Story actions need their requested actor',()=>{
  const ctx={...context('주인공 하늘이 나오는 그림책을 만들어 줘.'), choices:['하늘이 신나는 노래를 부르는 장면 작성']};
  assert.match(ui.reviewIssue(ctx,'친구들이 노래를 한다. 하늘은 웃으며 그 노래를 듣는다.'),/노래/);
  assert.ok(!ui.reviewIssue(ctx,'하늘은 노래를 부른다.'));
});

test('repair proposed clock cells and linked arithmetic together, retaining title and notes of uncertain meaning', () => {
  const goal = '9시부터 10시까지 진행표를 만들어 줘. 연주 2개는 각각 15분, 합창 20분, 나머지는 인사야.';
  const ctx = {...context(goal), choices:['시간 배분 점검']};
  const draft = '**축하 행사**\n\n| 시각 | 활동 | 소요 시간 |\n|---|---|---|\n' +
    '| 09:00~09:15 | 연주 1 | 15분 |\n| 09:15~09:30 | 연주 2 | 15분 |\n' +
    '| 09:30~09:50 | 합창 | 20분 |\n| 09:50~10:00 | 인사 | 15분 |\n\n**계산 근거**  \n' +
    '- 총 활동 시간: 15 + 15 + 20 + 15 = 70분  \n- 시작 시각: 09:00  \n- 종료 시각: 10:00  \n' +
    '- 남은 시간: 70분 - 60분 = 15분 → 인사 활동으로 사용  \n- 각 활동은 순차적으로 시작 시각에 포함됨.';
  const result = ui.recoverDocument(ctx, draft);
  assert.match(result,/인사 \| 10분/);
  assert.match(result,/15 \+ 15 \+ 20 \+ 10 = 60분/);
  assert.doesNotMatch(result,/70분/);
  assert.ok(!ui.reviewIssue(ctx,result));
  const wrongSummary = result.replace('10 = 60분','15 = 65분');
  assert.match(engine.timeIssue(ctx,wrongSummary),/60분/);
  assert.equal(ui.recoverDocument(ctx,wrongSummary),result);
  const wrongLeft = result.replace('50분 = 10분','45분 = 15분');
  assert.match(engine.timeIssue(ctx,wrongLeft),/10분/);
  assert.equal(ui.recoverDocument(ctx,wrongLeft),result);
  const staleLeft = result.replace('60분 - 50분','70분 - 60분');
  assert.match(engine.timeIssue(ctx,staleLeft),/10분/);
  assert.equal(ui.recoverDocument(ctx,staleLeft),result);
  assert.equal(ui.recoverDocument({...ctx,choices:['인사 시간 늘리기']},draft),draft);
  for (const other of [draft+'\n- 피아노 준비',draft.replace('인사 활동','특강 활동'),draft.replace('합창 |','합창 | 담당 |')])
    assert.equal(ui.recoverDocument(ctx,other),other);
});

test('balance inline stage descriptions preserving instructions and ambiguous durations', () => {
  const goal = '종이 꽃 만들기 30분 수업안을 짜 줘.';
  const draft = '1. 준비 (5분): 도구 확인.\n2. 종이 자르기 (15분): 안전 가위로 자르기.\n3. 정리 (5분): 주변 정리.';
  assert.match(engine.timeIssue(context(goal),draft),/25분/);
  assert.equal(fix(goal,draft),draft.replace('정리 (5분)','정리 (10분)'));
  const wide = draft.replaceAll('(','（').replaceAll('):','）：').replaceAll('\n','\r\n');
  assert.equal(fix(goal,wide),wide.replace('정리 （5분','정리 （10분'));
  for (const other of [draft.replace('도구','2분 동안 도구'), draft.replace('정리.', '동시 진행.')])
    assert.equal(fix(goal,other),other);
  assert.equal(fix(goal+' 준비는 5분.',draft),draft);
  assert.equal(ui.recoverDocument({...context(goal),choices:['정리는 5분 유지']},draft),draft);
});

test('tie joined by conjunction consumes a rank while independent notes are preserved', () => {
  const goal = '과일 판매량을 많은 순으로 정리하고 공동 순위를 표시해 줘. 밤 6개, 자두 8개, 감 6개, 귤 4개.';
  const draft = goal.replace('량을','량')+'\n\n1. 자두: 8개  \n2. 밤 및 감: 6개 (공동 2위)  \n3. 귤: 4개';
  assert.match(issue(goal,draft),/작성 요청/);
  assert.ok(!issue(goal,fix(goal,draft)));
  assert.ok(!ui.rankConflict(context(goal+' 요청문도 포함해.'),draft));
  assert.match(fix(goal,draft),/4위.*귤/);
  assert.equal(fix(goal,draft+'\n비고: 수확 전'),draft+'\n비고: 수확 전');
});

test('trim a seat calculation preamble only when verbatim and the full proof survives', () => {
  const facts = '좌석이 한 줄에 9석씩 총 7줄이야. 고장 난 좌석이 3개고 예약된 좌석이 29개야. 고장 난 좌석은 예약하지 않았어.';
  const goal = facts+' 추가 예약 가능한 수를 식과 함께 알려 줘.';
  const result = '추가 예약 가능한 수는 31석이다. 계산식: 9 × 7 − 3 − 29 = 31석.';
  const draft = facts+' '+result;
  assert.equal(fix(goal,draft),result);
  assert.equal(fix(goal+' 원문도 포함해.',draft),draft);
  assert.equal(ui.recoverDocument({...context(goal),choices:['문제와 풀이를 함께 정리']},draft),draft);
  assert.equal(fix(goal,draft.replace('않았어','않았어요')),draft.replace('않았어','않았어요'));
});

test('장면 표제와 바로 뒤의 장면 번호를 대조하고 과거 장면 회상은 허용한다',()=>{
  const goal='아침마다 종을 치는 소녀의 동화를 세 장면으로 써 줘.';
  const start='**Scene 1**\n아침마다 종을 친다.\n\n**Scene 2**\n종이 울린다.\n\n**Scene 3**\n';
  assert.match(issue(goal,start+'두 번째 장면에서 바람처럼 달려간다.'),/장면 번호/);
  assert.ok(!issue(goal,start+'세 번째 장면에서 종을 놓는다.'));
  assert.ok(!issue(goal,start+'두 번째 장면에서 들은 종소리를 떠올린다.'));
  assert.ok(!issue(goal,start+'아이들은 두 번째 종소리를 기다린다.'));
});
test('수수께끼가 용도만 되풀이하며 개수 비유를 유일한 모양 단서로 쓰면 교정을 시도한다',()=>{
  const goal='정답이 선풍기인 수수께끼를 세 줄로 써 줘. 정답은 쓰지 마.';
  const text='1. 바람을 일으키는 데 쓰이며, 두 개의 날개처럼 보인다.\n2. 여름에 자주 사용되고 색이 다양하다.\n3. 더울 때 찾는다.';
  assert.ok(ui.vaguePuzzle(context(goal),text));
  assert.ok(!ui.vaguePuzzle(context(goal+' 비유를 포함해.'),text));
  assert.ok(!ui.vaguePuzzle(context(goal),text.replace('두 개의 날개처럼','둥근 모양으로')));
});

test('공손한 직접 요청을 두 언어 모두 사전식 동작으로 축약하면 어조를 보완한다',()=>{
  const goal='‘문을 열어 주세요’를 영어와 스페인어로 번역해서 그 순서대로 두 줄만 써 줘. 언어 이름은 붙이지 마.';
  const bare='open the door\nabrir la puerta';
  assert.match(issue(goal,bare),/공손/);
  assert.ok(!issue(goal.replace('열어 주세요','열어 줘'),bare));
  assert.ok(!issue(goal,'Please open the door.\nPor favor, abrir la puerta.'));
  assert.ok(!issue(goal,'Could you open the door?\nAbra la puerta.'));
});

test('시작만 적은 진행표는 소요 시간으로 다음 시각과 최종 종료를 검증한다',()=>{
  const goal='16시부터 17시까지 지역 행사 진행표를 작성해 줘. 연주 2개는 각각 15분, 합창 20분, 나머지는 인사야.';
  const draft='| 시간 | 활동 | 소요 시간 |\n|---|---|---|\n| 16:00 | 연주 1 | 15분 |\n| 16:15 | 연주 2 | 15분 |\n| 16:30 | 합창 | 20분 |\n| 16:50 | 인사 | 10분 |';
  const bad=draft.replace('16:30','16:35').replace('16:50','17:00').replace('10분','20분');
  for(const header of ['시간','시각','시작 시각','시작 시간']){
    const t=s=>s.replace('| 시간 |','| '+header+' |');
    assert.ok(!issue(goal,t(draft)));
    for(const wrong of [bad,draft.replace('16:30','16:35'),draft.replace('16:30','16:25'),
      draft.replace('10분','15분'),draft.replace('10분','5분'),draft.replace('16:00','16:01'),
      draft.replace('20분','15분').replace('16:50','16:45').replace('10분','15분')])
      assert.ok(issue(goal,t(wrong)),t(wrong));
    const label='시간 구간과 활동 분량의 일치 여부 검사 후 조정';
    const fixed=ui.recoverDocument({...context(goal),choices:[label],decisions:[{label,op:'edit'}]},t(bad));
    assert.match(fixed,/16:30[^|]*\| 합창 \| 20분/);
    assert.match(fixed,/16:50[^|]*\| 인사 \| 10분/);
    assert.ok(!issue(goal,fixed));
    assert.equal(fix(goal,fixed),fixed);
    if (header.startsWith('시작')) assert.equal(fixed,t(draft));
  }
  for(const c of [context(goal,['시간은 그대로 두고 표만 정리해 줘.']),
    {...context(goal),source:'앞선 자료'}, {...context(goal),choices:['인사 시작 시간을 당겨 줘']}])
    assert.equal(ui.recoverDocument(c,bad),bad);
  for(const other of [bad.replace('합창','합주'),bad.replace('활동 |','활동 | 담당 |'),bad+'\n유의 사항',
    bad.replace('16:00','16:00~16:15'),bad.replace('| 시간 |','| 종료 시각 |')])
    assert.equal(fix(goal,other),other);
  assert.ok(!issue(goal,bad.replace('| 시간 |','| 종료 시각 |')));
  for(const special of ['동시 진행 가능. ', '휴식과 공백을 넣어 줘. ', '이전 기록을 인용해. ']) {
    assert.ok(!issue(special+goal,bad));
    assert.equal(fix(special+goal,bad),bad);
  }
});

test('시작 시각 표의 열 순서와 단위를 확인하고 복구 범위를 넘는 자료는 보존한다',()=>{
  const goal='16시부터 17시까지 진행표를 만들어 줘. 연주 2개는 각각 15분, 합창 20분, 나머지는 인사야.';
  const table='| 활동 | 시작시각 | 소요 시간(분) | 장소 |\n|---|---|---|---|\n' +
    '| 연주 1 | 16:00 | 15 | 본관 |\n| 연주 2 | 16:15 | 15 | 본관 |\n| 합창 | 16:30 | 20 | 본관 |\n| 인사 | 16:50 | 10 | 본관 |';
  assert.ok(!issue(goal,table));
  for(const bad of [table.replace('16:30','16:31'),table.replace('16:50','16:49'),table.replace('10 |','20 |'),
      table.replace('16:50','16:99'),table.replace('16:00 | 15','16:00 | 10').replace('16:15 | 15','16:10 | 20')]) {
    assert.ok(issue(goal,bad),bad);
    assert.equal(fix(goal,bad),bad);
    assert.ok(!issue(goal,bad.replace('소요 시간(분)','점수')));
  }
});

test('시작 시각만 요청한 경우 종료 시각을 새 열이나 구간으로 붙이지 않는다',()=>{
  const goal='시작 시각만 보여 줘. 16시부터 17시까지 시간표를 만들어 줘. 연주 2개는 각각 15분, 합창 20분, 나머지는 인사야.';
  const draft='| 시각 | 활동 | 소요 |\n|---|---|---|\n| 16:00 | 연주 1 | 15분 |\n| 16:15 | 연주 2 | 15분 |\n| 16:30 | 합창 | 20분 |\n| 16:50 | 인사 | 20분 |';
  assert.equal(fix(goal,draft),draft.replace('인사 | 20분','인사 | 10분'));
});

test('독립적인 운행 시간과 대체 프로그램의 간격은 하나의 연속 행사로 합산하지 않는다',()=>{
  const table='| 시간 | 활동 | 소요 시간 |\n|---|---|---|\n| 16:00 | 수업 | 45분 |\n| 16:15 | 미술 실습 | 45분 |';
  assert.ok(!issue('16시부터 17시까지 둘 중 하나를 고르는 선택 프로그램 시간표를 써 줘.',table));
  const bus = table.replace('활동','노선').replace('수업','동부').replace('미술 실습','서부');
  // Grounding separately requires a source for real departures.
  assert.ok(!engine.timeIssue(context('16시부터 17시까지 출발하는 버스 시간표를 작성해 줘.'),bus));
  assert.ok(!issue('16시부터 17시까지 행사를 동시에 진행하는 시간표야.',table));
});
