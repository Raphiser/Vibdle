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
