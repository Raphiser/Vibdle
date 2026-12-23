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

test('A line ending is not a substitute for the rest of a banner line', async () => {
  const ctx = context('현수막 문구 두 줄을 써 줘. 첫 줄은 ‘이웃’으로 시작하고 둘째 줄은 ‘마을’로 끝나야 해. 느낌표는 쓰지 마.');
  const short = '이웃과 걷는 길\n마을';
  const improved = '이웃과 걷는 길\n함께 돌보는 마을';
  assert.match(ui.reviewIssue(ctx,short), /문구/);
  assert.ok(!ui.reviewIssue(ctx,improved));
  for (const extra of ['둘째 줄은 한 단어만 써 줘.', '둘째 줄은 ‘마을’만 써 줘.', '두 번째 줄은 그대로 유지해.'])
    assert.ok(!ui.reviewIssue({ ...ctx,edits:[extra] },short));
  assert.ok(!ui.reviewIssue({...ctx,goal:'두 줄로 된 시를 써 줘.'},short));
  const prompts=[];
  const verdict=await ui.evaluateReview({...ctx,criteria:['첫말과 끝말']},short,{
    local:true, simpleWriting:true,
    request:prompt=>{prompts.push(prompt);return prompts.length===1?improved:'{"status":"PASS","evidence":["L1,L2"]}'}
  });
  assert.equal(verdict.draft,improved);
  assert.equal(prompts.length,2);
  assert.match(prompts[0],/편집/);
  assert.match(prompts[1],/함께 돌보는 마을/);
});
const ctx = context('독서 캠페인의 표어 네 개를 써 줘.', ['앞에서 만든 표어를 두 개만 남기고 각각 오늘이라는 단어를 넣어 줘.']);
const original = '1. 오늘도 책을 읽자\n2. 오늘 펼치는 한 권';

test('A banner retry generates just the missing modifier and preserves the first line and user suffix',async()=>{
  const c=context('현수막 문구 두 줄을 써 줘. 첫 줄은 ‘이웃’으로 시작하고 둘째 줄은 ‘마을’로 끝나야 해. 느낌표는 쓰지 마.');
  c.criteria=['두 줄'];
  const pass='{"status":"PASS","evidence":["L1,L2"]}';
  const run=async (second,answer,verdict=pass)=>{
    const bad='이웃과 걷는 길\n'+second;
    const replies=[bad,answer,verdict];
    const prompts=[];
    const result=await ui.evaluateReview(c,bad,{local:true,request:p=>{prompts.push(p);return replies.shift();}});
    return {result,prompts};
  };
  for(const second of ['마을','마을이 있는 풍경']){
    const {result,prompts}=await run(second,'함께 돌보는');
    assert.ok(result.ok,result.reason);
    assert.equal(result.draft,'이웃과 걷는 길\n함께 돌보는 마을');
    assert.match(prompts[1],/빈칸/);
    assert.match(prompts[2],/함께 돌보는 마을/);
  }
  for(const rejected of ['마을','마을에 가려면','함께 돌보는\nPASS','둘째 줄은','{"status":"PASS"}'])
    assert.ok(!(await run('마을',rejected)).result.ok);
  assert.ok(!(await run('마을','함께 돌보는','FAIL')).result.ok);
});

test('A copied label cannot disguise an existing title and a complete numbered list must preserve the prefix',async()=>{
  const c=context('회의 제목 후보를 두 개 써 줘. 두 제목 모두 ‘길’과 ‘봄’을 포함해야 해. 제목 하나당 한 줄로 써 줘.',
    ['제목 개수만 세 개로 바꿔 줘.']);
  c.criteria=['세 가지 제목'];
  const base='1. 봄의 길.\n2. 길에서 본 봄';
  const echo='새로운 제목 1. 봄의 길.';
  const marker='Vibdle 최종 검토 · 편집\n';
  assert.match(ui.reviewIssue(c,base+'\n3. '+echo),/반복/);
  assert(!ui.titleEditorReply(c,base,marker+echo+'\n새 제목 2: 길에서 본 봄'));
  const full='[1. 봄의 길.]\n[2. 길에서 본 봄]\n[3. 봄 산책길]';
  for(const bad of [full.replace('1.','2.'),full.replace('봄의 길.','길과 봄'),full.replace('3.','2.'),
    full.replace('봄 산책길','봄의 길'),full.replace('봄 산책길','봄 산책길 PASS'),full+'\nPASS'])
    assert(!ui.titleEditorReply(c,base,marker+bad),bad);
  const run=async evidence=>{
    const replies=[marker+full,evidence,evidence];
    return ui.evaluateReview(c,base,{local:true,request:()=>replies.shift()});
  };
  const ok=await run('{"status":"PASS","evidence":["L1,L2,L3"]}');
  assert.equal(ok.draft,base+'\n3. 봄 산책길');
  assert(!(await run('{"status":"PASS","evidence":["L1,L2"]}')).ok);
});
const choice = '책은 친구다, 오늘도 읽자';
test('A slogan selected after a count change survives review and does not displace the required word',()=>{
  const request = {...ctx,choices:[choice], sloganEdit:{label:choice, before:original}};
  assert.match(ui.reviewIssue(request, original),/선택/);
  assert.ok(!ui.reviewIssue(request, '1. '+choice+'\n2. 오늘 시작하는 독서'));
  assert.ok(ui.reviewIssue(request, '1. '+choice+'\n2. 책을 읽자'));
  const editor=ui.textReviewPrompt({...request,criteria:['표어 수량']},original,'',false);
  assert.match(editor,/책은 친구다/);
  assert.match(editor,/독서/);
  assert.match(editor,/2/);
  assert.ok(!ui.reviewIssue({...ctx,choices:[choice]},original),'stale selection does not override later edits');
});
test('Selecting a rewrite requires new wording, not new numbering or reordered slogans',()=>{
  const label = '기존 표어 2개 다시 쓰기';
  const request={...ctx,choices:[label],sloganEdit:{label,before:'다음과 같습니다.\n\n'+original+'\n\n이상입니다.'}};
  assert.match(ui.reviewIssue(request, '1. 오늘 펼치는 한 권!\n2. 오늘도 책을 읽자'),/다시/);
  assert.ok(!ui.reviewIssue(request,'1. 오늘 펼친 책이 내일의 길\n2. 독서는 오늘부터'));
  assert.ok(!ui.reviewIssue({...request,sloganEdit:{label:'표어 확인하기',before:original}},original));
});

test('Repeated guessing questions are revised before a blind solve unless the format was requested',()=>{
  const goal='정답이 수박인 수수께끼를 만들어 줘. 정답을 직접 쓰지 말고 서로 다른 단서 세 줄만 써 줘.';
  const draft='둥근 나는 누구일까?\n시원한 나는 무엇일까요?\n줄무늬가 있어요.';
  assert.match(ui.reviewIssue(context(goal),draft),/구체적인 단서/);
  assert.ok(!ui.repeatedClue(goal+' 질문으로 써 줘.',draft));
});

test('A collapsed two-line banner needs two new phrases and an independent review',async()=>{
  const c=context('현수막 문구 두 줄을 써 줘. 첫 줄은 ‘이웃’으로 시작하고 둘째 줄은 ‘마을’로 끝나야 해. 느낌표는 쓰지 마.');
  c.criteria=['두 줄'];
  const bad='이웃, 마을';
  const run=async (pair,review='{"status":"PASS","evidence":["L1,L2"]}')=>{
    const replies=[bad,pair,review];
    const prompts=[];
    const result=await ui.evaluateReview(c,bad,{local:true,request:p=>{prompts.push(p);return replies.shift();}});
    return {result,prompts};
  };
  const {result,prompts}=await run('이웃과 걷는 길 | 함께 돌보는');
  assert.ok(result.ok,result.reason);
  assert.equal(result.draft,'이웃과 걷는 길\n함께 돌보는 마을');
  assert.match(prompts[1],/두 빈칸/);
  assert.match(prompts[2],/함께 돌보는 마을/);
  for (const invalid of ['하나뿐','첫 줄 | 둘째 줄','걷는 길 | 마을','이웃의 길 | 걷는 마을 | 세 줄','걷는 길 | PASS'])
    assert.ok(!(await run(invalid)).result.ok);
  assert.ok(!(await run('이웃과 걷는 길 | 함께 돌보는','FAIL')).result.ok);
});

test('두 줄 모두 지정 단어만 남았을 때 각 줄의 내용을 복구하고 독립 판정한다',async()=>{
  const c=context('행사 현수막 문구 두 줄을 써 줘. 첫 줄은 ‘오늘’로 시작하고 둘째 줄은 ‘미래’로 끝나야 해. 느낌표는 쓰지 마.');
  const bad='오늘  \n미래';
  const run=async(answer,pass='{"status":"PASS","evidence":["L1,L2"]}')=>{
    const prompts=[];const replies=[answer,pass];
    const result=await ui.evaluateReview({...c,criteria:['두 줄']},bad,{local:true,request:p=>{prompts.push(p);return replies.shift();}});
    return {result,prompts};
  };
  for(const answer of ['오늘 함께 심는 씨앗 | 내일 자라날','오늘 함께 심는 씨앗\n내일 자라날 미래']){
    const {result,prompts}=await run(answer);
    assert.match(prompts[0],/두 빈칸/);
    assert.ok(result.ok,result.reason);
    assert.equal(result.draft,'오늘 함께 심는 씨앗\n내일 자라날 미래');
    assert.match(prompts[1],/내일 자라날 미래/);
  }
  for (const answer of ['오늘 | 내일 자라날', '오늘도 | 미래', '오늘 함께\n내일 | PASS','오늘도\n다음\n다른 줄'])
    assert.ok(!(await run(answer)).result.ok);
  assert.ok(!(await run('오늘 함께 심는 씨앗 | 내일 자라날','FAIL')).result.ok);
});

test('번호 없는 완결된 표어에서 단어가 두 번 나와도 네 개를 두 개로 보지 않는다',()=>{
  const c=context('등교 캠페인의 표어 네 개를 써 줘.', ['표어를 두 개만 남기고 각각 오늘이라는 단어를 넣어 줘.']);
  const two='오늘은 걸어서 학교로.\n오늘도 친구와 함께!';
  assert.ok(!ui.reviewIssue(c,two));
  assert.match(ui.reviewIssue(c,'걸으면서 건강하게.\n'+two+'\n매일 걷기를 실천해요.'),/개|수량/);
  assert.match(ui.reviewIssue(c,'무사히 등교하자  \n오늘은 걸어서  \n오늘도 함께  \n안전한 하루'),/개|수량/);
  assert.ok(!ui.reviewIssue(c,'1. 오늘은 걸어서\n친구와 함께.\n2. 오늘은 자전거로\n튼튼한 등굣길.'));
  assert.ok(!ui.reviewIssue({...c,edits:[...c.edits,'각 표어를 두 줄로 나누어 써 줘.']},'오늘은 걸어서.\n친구와 함께.\n오늘은 자전거로.\n튼튼한 등굣길.'));
});

test('현수막 끝말이 앞에 오면 유효한 첫 줄만 보존하고 두 번째 조각을 다시 생성한다',async()=>{
  const c=context('현수막 문구 두 줄을 써 줘. 첫 줄은 ‘햇살’로 시작하고 둘째 줄은 ‘나무’로 끝나야 해. 느낌표는 쓰지 마.');
  const run=async(answer,verdict)=>{
    const replies=['햇살이 내리는 길  \n| 나무의 그림자',answer,verdict],prompts=[];
    const result=await ui.evaluateReview({...c,criteria:['두 줄']},'햇살\n나무',{local:true,request:p=>{prompts.push(p);return replies.shift();}});
    return {result,prompts};
  };
  const {result,prompts}=await run('마을을 품은','{"status":"PASS","evidence":["L1,L2"]}');
  assert.ok(result.ok,result.reason);
  assert.equal(result.draft,'햇살이 내리는 길\n마을을 품은 나무');
  assert.match(prompts[1],/햇살이 내리는 길/);
  assert.match(prompts[2],/마을을 품은 나무/);
  assert.ok(!(await run('마을을 품은','FAIL')).result.ok);
  assert.ok(!(await run('나무의 그림자','{"status":"PASS","evidence":["L1,L2"]}')).result.ok);
});

test('수량을 줄이는 표어 편집은 필수어가 이미 들어간 후보를 먼저 검토한다',async()=>{
  const c={...ctx,criteria:['두 개의 표어']};
  const draft='1. 책 읽는 사람\n2. 오늘 읽는 책\n3. 오늘 펼치는 새 이야기\n4. 읽기의 기쁨';
  const fixed='1. 오늘 읽는 책\n2. 오늘 펼치는 새 이야기';
  const prompts=[];
  const result=await ui.evaluateReview(c,draft,{local:true,simpleWriting:true,request:p=>{
    prompts.push(p);return '{"status":"PASS","evidence":["L1,L2"]}';
  }});
  assert.ok(result.ok,result.reason);
  assert.equal(result.draft,fixed);
  assert.match(prompts[0],/오늘 펼치는 새 이야기/);
  assert.doesNotMatch(prompts[0],/최종 검토 · 편집/);
  assert.match(ui.shortCopyPrompt(c,draft,[]),/중복|겹치/);
  assert.ok(!ui.keepMatchingSlogans({...c,choices:['마지막 두 개 유지']},draft));
  assert.ok(!ui.keepMatchingSlogans({...c,edits:['앞에 두 개만 남기고 각각 오늘을 넣어 줘.']},draft));
  assert.ok(!ui.keepMatchingSlogans(c,draft.replace('읽기의 기쁨','독서의 기쁨')));
  assert.ok(!ui.keepMatchingSlogans(c,draft+'\n별도 요청'));
  assert.ok(!ui.keepMatchingSlogans(c,draft.replace('읽기의 기쁨','오늘의 독서')));
  assert.ok(!(await ui.evaluateReview(c,draft,{local:true,simpleWriting:true,request:()=> 'FAIL'})).ok);
});

test('새 수수께끼 단서는 물체 하나의 실제 부품과 동작을 연결하도록 유도한다',()=>{
  const c=context('정답이 선풍기인 수수께끼를 만들어 줘. 정답을 직접 쓰지 말고 서로 다른 단서 세 줄만 써 줘.');
  const prompt=ui.textReviewPrompt({...c,criteria:['단서'],repairRequired:true},'나를 맞혀 봐.','대조',false);
  assert.match(prompt,/같은 (?:부분|부품)/);
  assert.match(prompt,/첫 줄/);
});

test('표어 말미에 필수어를 덧붙여 뜻을 겹치면 재검토한다',()=>{
  const c=context('재사용 캠페인의 표어 네 개를 써 줘.', ['표어를 두 개만 남기고 각각 다시라는 단어를 넣어 줘.']);
  const draft='1. 다시 쓰는 유리병\n2. 자원을 아껴요, 다시 재사용';
  assert.match(ui.reviewIssue(c,draft),/겹치/);
  assert.ok(!ui.reviewIssue(c,draft.replace('다시 재사용','다시 쓰는 습관')));
  assert.ok(!ui.shortCopyIssue({...c,source:'인용'},draft));
});

test('그림책에서 소제목과 본문으로 나뉜 장면도 요청한 개수와 대조한다',()=>{
  const c={goal:'그림책을 세 장면으로 구상해 줘.',edits:[],choices:[],rules:[],requests:[]};
  const two='**시작**\n아이들이 만난다.\n\n**여행**\n둘이 산으로 간다.';
  assert.match(ui.reviewIssue(c,two),/장면/);
  assert.ok(!ui.reviewIssue(c,two+'\n\n**끝**\n집으로 돌아온다.'));
});

test('선택한 표지 제목은 한 항목에 반영하되 기능 버튼이나 직접 정정은 문구로 쓰지 않는다', async()=>{
  const goal='식물 관찰 노트 표지 제목 3개. 각각 잎이라는 말을 넣고 숫자는 빼 줘.';
  const before='나뭇잎의 아침\n작은 잎의 꿈\n잎을 따라';
  const label='잎이 그린 풍경';
  const make=(text, operation='edit',extra=[])=>ui.reviewContext({entries:[
    {prompt:goal,reply:before},
    {prompt:text,decision:{operation,label:text},reply:before,criteria:['제목 세 개']},
    ...extra
  ]});
  const c=make(label);
  const fixed=before.replace('잎을 따라',label);
  assert.match(ui.reviewIssue(c,before),/선택한 제목/);
  assert.ok(!ui.reviewIssue(c,fixed));
  assert.ok(!ui.selectedEditIssue(c,fixed.replace(label,'“'+label+'”')));
  const checked=make(label,'edit',[{prompt:'점검',decision:{label:'점검',operation:'check'},reply:before}]);
  assert.match(ui.selectedEditIssue(checked,before),/선택한 제목/);
  for (const action of ['잎 표현 확인','잎 단어 재배치 적용','잎을 넣은 제목 만들기','잎을 더 강조하기','잎이 그린 풍경 2','잎으로 시작하는 문구'])
    assert.ok(!ui.selectedEditIssue(make(action),before),action);
  assert.ok(!ui.selectedEditIssue(make(label,'check'),before));
  assert.ok(!ui.selectedEditIssue(make(label,'edit',[{continuesTask:true,prompt:'앞에서 쓴 제목을 그대로 두자.',reply:before}]),before));
  const pass='{"status":"PASS","evidence":["L1,L2,L3"]}';
  const prompts=[];
  const result=await ui.evaluateReview(c,before,{local:true,request:p=>{prompts.push(p);return prompts.length===1?fixed:pass;}});
  assert.equal(result.draft,fixed,result.reason);
  assert.match(prompts[0],/선택한 제목/);
  assert.equal(prompts.length,2);
  assert.ok(!(await ui.evaluateReview(c,before,{local:true,request:()=>pass})).ok);
});

test('재작성 버튼은 기존 표현을 고치도록 요청하고 필수어를 의도적으로 되풀이할 수 있다',()=>{
  const label='문구 재작성 확인 버튼';
  const before='1. 오늘, 책은 오늘 읽자\n2. 오늘 만나는 독서';
  const c={...ctx,choices:[label],sloganEdit:{label,before}};
  assert.match(ui.reviewIssue(c,before),/다시 쓰기/);
  assert.ok(!ui.reviewIssue(c,'1. 오늘 한 줄, 오늘 한 권\n2. 오늘 만나는 독서'));
  const prompt=ui.shortCopyPrompt(c,before,[label]);
  assert.match(prompt,/필수어.*덧붙이지/);
  assert.match(prompt,/어순/);
  assert.match(ui.shortCopyIssue({...c,sloganEdit:{before,label:'표어를 다시 작성해 주세요'}},before),/다시 쓰기/);
  for(const action of ['재작성 여부 확인','다시 쓰기 취소','문구 재작성 방법 보기','재작성 조건 점검'])
    assert.ok(!ui.shortCopyIssue({...c,sloganEdit:{before,label:action}},before),action);
});
