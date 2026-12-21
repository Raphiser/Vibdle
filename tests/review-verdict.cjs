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

const line = '금요일 오후에 함께 모여요.';
const checks = ['금요일 행사', '오후 개최'];
test('용도만 반복하고 부품 수를 단정한 세 단서는 다시 쓴 후 추론과 각 단서 검증을 거친다',async()=>{
  const c=context('정답이 자전거인 수수께끼를 만들어 줘. 정답을 직접 쓰지 말고 서로 다른 단서 세 줄만 써 줘.');
  c.criteria=['세 단서'];
  const old='이동하는 데 사용됩니다.\n다섯 개의 다리가 달린 물건입니다.\n운동 용도로도 쓰입니다.';
  const fresh='바퀴 두 개가 앞뒤로 있어요.\n페달을 밟으면 앞으로 가요.\n가까운 거리를 이동할 때 타요.';
  assert.ok(ui.vaguePuzzle(c,old));
  assert.ok(!ui.vaguePuzzle(c,fresh));
  const run=async valid=>{
    const prompts=[];
    const replies=[fresh,'자전거',JSON.stringify({status:'PASS',evidence:['L1,L2,L3'],L1:true,L2:valid,L3:true})];
    const result=await ui.evaluateReview(c,old,{local:true,request:p=>{prompts.push(p);return replies.shift();}});
    assert.match(prompts[0],/구조/);
    assert.doesNotMatch(prompts[0],/다섯 개/);
    assert.doesNotMatch(prompts[1],/자전거/);
    assert.match(prompts[2],/L3/);
    return result;
  };
  assert.equal((await run(true)).draft,fresh);
  assert(!(await run(false)).ok);
});
test('잘못된 번역 한 줄만 수정하고 다른 줄을 보존한 뒤 전체 근거를 검토한다', async () => {
  const ctx = context('‘문을 열어 주세요’를 영어와 스페인어로 번역해서 그 순서대로 두 줄만 써 줘. 언어 이름은 붙이지 마.');
  ctx.criteria=['두 언어'];
  const bad='Please open the window.\nAbra la puerta, por favor.';
  const run=async (...replies)=>{
    const calls=[];
    const result=await ui.evaluateReview(ctx,bad,{local:true,request:async prompt=>{
      calls.push(prompt);
      return replies.shift() || 'FAIL';
    }});
    return {result,calls};
  };
  const pass='{"status":"PASS","evidence":["L1,L2"]}';
  const {result,calls}=await run('English: Please open the door.',pass);
  assert.ok(result.ok,result.reason);
  assert.equal(result.draft,'Please open the door.\nAbra la puerta, por favor.');
  assert.match(calls[0],/English only/);
  assert.doesNotMatch(calls[0],/window/);
  assert.match(calls[1],/검토 · 대조/);
  for (const reply of ['English: Please shut the door.', 'Spanish: Please open the door.',
    'English: Please open the door.\nPASS','English: Please open the door.'])
    assert.ok(!(await run(reply)).result.ok);
});
test('제작 장면은 고유한 대상의 사용 문장 앞에만 넣고 다른 문단과 독립 검토를 유지한다', async () => {
  const ctx=context('다람쥐를 주인공으로 그림책을 세 장면으로 구상해 줘.');
  ctx.criteria=['도토리 보관'];
  ctx.choices=['도토리를 보관하는 바구니 만들기'];
  const scene='**장면 1: 숲**\n다람쥐가 숲에 도착한다.\n**장면 2: 보관**\n다람쥐가 도토리를 바구니에 넣는다.\n**장면 3: 귀가**\n집으로 돌아간다.';
  const action='다람쥐가 가느다란 나뭇가지를 엮어 바구니를 만든다.';
  const run = line=>ui.evaluateReview(ctx,scene,{local:true,request:async p=>
    p.includes('검토 · 편집')?line:'{"status":"PASS","evidence":["L4"]}'});
  const fixed=await run(action);
  assert.ok(fixed.ok,fixed.reason);
  assert.equal(fixed.draft,scene.replace('다람쥐가 도토리',action+' 다람쥐가 도토리'));
  for (const invalid of ['바구니에 도토리를 넣는다.','바구니를 만들지 않았다.',action+'\n통과','다른 물건을 만들었다.'])
    assert.ok(!(await run(invalid)).ok);
});
test('보완안 단서 검증 실패도 재작성 대상으로 인식하며 다른 사유와 부가 필드는 거부한다', () => {
  assert.ok(ui.puzzleRepairReason('반영 전 보완안 검토 중 · 고친 단서로 지정한 정답을 독립적으로 확인하지 못했어요.'));
  assert.ok(!ui.puzzleRepairReason('반영 전 보완안 검토 중 · 요청 시간이 초과됐어요.'));
  const ctx=context('정답이 풍선인 수수께끼를 만들어 줘. 정답을 직접 쓰지 말고 다른 단서 세 줄만 써 줘.');
  const puzzle=ui.blindPuzzle(ctx,'공기를 넣으면 커져요.\n실로 묶어요.\n바늘에 찔리면 터져요.');
  assert.ok(!puzzle.prompt.includes('풍선'));
  assert.ok(!puzzle.accepts('{"answer":"풍선","tool_id":"1"}'));
  assert.ok(!puzzle.accurate('{"L1":true,"L2":false,"L3":true}'));
});
test('같은 근거는 조건별로 직접 반복할 수 있고 누락된 조건은 자동으로 채우지 않는다', () => {
  const read = text => ui.parseEvidence(text, checks, line);
  const ok = read('{"status":"PASS","C1":"L1","C2":"L1"}');
  assert.ok(ok?.ok);
  assert.equal(ok.references.length, 2);
  assert.ok(ok.references.every(group => group.length === 1 && group[0].text === line));
  for (const invalid of [
    '{"status":"PASS","C1":"L1"}',
    '{"status":"PASS","evidence":["L1"]}',
    '{"status":"PASS","C1":"L1","C2":"L2"}',
    '{"status":"PASS","C1":"L1","C2":"L1","C2":"L1"}',
    '{"status":"FAIL","status":"PASS","C1":"L1","C2":"L1"}',
    '{"status":"PASS","C1":"L1","C2":"L1","verdict":"FAIL"}',
    '{"status":"PASS","C1":"L1","C2":"L1","reason":"추가 검토 필요"}',
    '{"status":"PASS","C1":"L1","C2":"L1"}}',
  ]) assert.ok(!read(invalid), invalid);
});
test('검토 근거를 한 번만 인용한 경우 본문은 그대로 두고 조건마다 새로 검토한다', async () => {
  const requests = [];
  const result = await ui.evaluateReview({ ...context('금요일 오후에 모인다는 안내문을 써 줘.'), criteria:checks }, line, {
    local:true, simpleWriting:true, request:prompt => {
      requests.push(prompt);
      return requests.length === 1 ? '{"status":"PASS","evidence":["L1"]}' : '{"status":"PASS","C1":"L1","C2":"L1"}';
    }
  });
  assert.ok(result.ok, result.reason);
  assert.equal(result.draft, line);
  assert.equal(requests.length, 2);
  assert.match(requests[1], /C1, C2/);
  assert.ok(requests.every(prompt => prompt.includes(line)));
});

const table = '| 업무 | 날짜 |\n|---|---|\n| 점검 | 10일 |\n| 제출 | 11일 |';
test('자료 행과 선택 사항을 그대로 되풀이한 경우만 중복 필드를 허용한다', () => {
  const choices = ['날짜별로 정리'];
  const read = extra => ui.parseEvidence(JSON.stringify({
    status:'PASS', evidence:['R2,R3'], ...extra
  }), ['일정 정리'], table, {}, [], choices);
  assert.ok(read({actions:choices, ids:['R2','R3']})?.ok);
  assert.ok(read({id_range:'R2-R3'})?.ok);
  assert.ok(!read({actions:['일정 추가']}));
  assert.ok(!read({ids:['R2']}));
  assert.ok(!read({ids:['R3','R2']}));
  assert.ok(!read({evidence:['R4']}));
  assert.ok(!read({evidence:['R1']}));
  assert.ok(!read({evidence:['L2']}));
  assert.ok(!read({evidence:['layout2']}));
});

const riddle = context('정답이 자전거인 수수께끼를 만들어 줘. 정답을 직접 쓰지 말고 서로 다른 단서 세 줄만 써 줘.');
const clues = '두 바퀴가 있다.\n페달을 밟으면 움직인다.\n손잡이에 브레이크가 있다.';
async function judge(answer, extra) {
  const requests = [];
  const verdict = { status:'PASS', evidence:['L1,L2,L3'], L1:true, L2:true, L3:true, ...extra };
  const replies = [clues, answer, JSON.stringify(verdict)];
  const result = await ui.evaluateReview({ ...riddle, criteria:['서로 다른 세 가지 단서'] }, '자전거입니다.', {
    local:true, simpleWriting:true, request:prompt => {
      requests.push(prompt);
      return replies.shift();
    }
  });
  assert.ok(requests.length <= 3);
  assert.doesNotMatch(requests[1], /자전거/);
  return result;
}
test('수수께끼 보완 뒤 정답을 가린 풀이와 단서별 검토, 인용을 모두 마쳐야 통과한다', async () => {
  const result = await judge('자전거');
  assert.ok(result.ok, result.reason);
  assert.equal(result.draft, clues);
  assert.equal(result.references[0].length, 3);
  assert.ok(!(await judge('오토바이')).ok);
  for (const invalid of [{L2:false}, {L3:undefined}, {L2:'true'}, {status:'FAIL'}, {evidence:[]}, {evidence:['L4']}])
    assert.ok(!(await judge('자전거', invalid)).ok, JSON.stringify(invalid));
});
test('머리글의 일부만 잘라 인용해도 신규 검토와 보관본 대조에서 자료 행으로 인정하지 않는다', () => {
  for (const text of ['업무', '업무 | 날짜']) {
    const criteria = ['작업 정보'];
    const reply = JSON.stringify({status:'PASS', evidence:[text]});
    assert.ok(!ui.parseEvidence(reply, criteria, table));
    const entry = {criteria, reply:table, finalCheck:{evidence:[text],references:[[{id:'L1',text,quote:true}]]}};
    assert.ok(ui.recordedEvidenceIssue(entry));
    delete entry.finalCheck.references;
    assert.ok(ui.recordedEvidenceIssue(entry));
  }
  assert.ok(ui.parseEvidence('{"status":"PASS","evidence":["10일"]}', ['작업 정보'], table)?.ok);
});
test('메뉴 비교표 끝에 붙은 별도 권유는 표 밖으로 옮겨 셀과 문구를 보존한다', () => {
  const ctx = context('카페 신메뉴인 딸기차와 보리차의 맛을 메뉴판에 써 줘.');
  ctx.choices = ['맛을 비교하는 표 생성'];
  const rows = '| 음료 | 특징 |\n|---|---|\n| 딸기차 | 달콤함 |\n| 보리차 | 고소함 |';
  const line = '두 음료의 향과 맛을 비교해 보세요.';
  const bad = rows + '\n| ' + line + ' |';
  assert.ok(ui.reviewIssue(ctx,bad));
  const fixed = ui.recoverDocument(ctx,bad);
  assert.equal(fixed,rows+'\n\n'+line);
  assert.ok(!ui.reviewIssue(ctx,fixed));
  assert.equal(ui.recoverDocument(ctx,rows),rows);
  assert.equal(ui.recoverDocument(ctx,rows+'\n| 새 메뉴 |'),rows+'\n| 새 메뉴 |');
});
test('편집자가 대괄호로 공방 이름을 적은 한국어 수업안과 JSON을 구분한다', async () => {
  const input = context('도예 공방에서 초보자가 흙으로 컵을 만드는 30분 체험 수업안을 짜 줘.');
  input.criteria = ['컵 만들기'];
  const corrected='[초급 공방] 흙으로 컵 만들기 30분\n0~5분: 흙 준비\n5~25분: 바닥을 평평하게 만들고 엄지로 중앙에 홈을 파서 컵을 빚어요.\n25~30분: 정리';
  const run = candidate => ui.evaluateReview(input,'흙으로 컵 만들기 30분 수업안', {
    local:true, simpleWriting:true, request:p=>p.startsWith('Vibdle 최종 검토 · 편집') ? candidate : '{"status":"PASS","evidence":["L3"]}'
  });
  const fixed=await run(corrected);
  assert.ok(fixed.ok,fixed.reason);
  assert.equal(fixed.draft,corrected);
  assert.ok(!(await run('["초급 공방"]\n'+corrected)).ok);
  assert.ok(!(await run('[통과]\n'+corrected)).ok);
});
test('그림책에서 만든 물건은 제목 아래 장면에도 제작 과정이 드러나야 한다', () => {
  const ctx={...context('다람쥐가 나오는 그림책을 세 장면으로 구상해 줘.'), choices:['도토리를 보관하는 바구니 만들기']};
  const scene='**장면 1: 바구니 만들기**\n다람쥐가 도토리를 바구니에 넣는다.\n**장면 2: 귀가**\n다람쥐가 집에 온다.\n**장면 3: 저녁**\n친구와 저녁을 먹는다.';
  assert.match(ui.selectedEditIssue(ctx,scene), /바구니/);
  assert.ok(!ui.selectedEditIssue(ctx,scene.replace('다람쥐가','다람쥐가 잔가지로 바구니를 엮는다. 그리고')));
  assert.ok(!ui.selectedEditIssue({...ctx,edits:['만드는 과정은 생략해 줘.']},scene));
  assert.ok(!ui.selectedEditIssue({...ctx,choices:['도토리를 모으는 장면 만들기']},scene));
});
test('메뉴 보완에서 지시문과 실제 선택 목록이 앞에 붙으면 문구만 남기고 별도 검토한다', () => {
  const c=context('딸기차와 보리차의 맛을 메뉴판에 써 줘.');
  c.choices=['딸기차의 향을 강조'];
  const menu='딸기차: 달콤한 향기가 납니다.\n보리차: 고소한 맛이 납니다.';
  const echo='메뉴마다 이름을 원문 그대로 먼저 적고 한 줄씩 맛과 향을 묘사하세요.\n메뉴 이름이나 추천 문구로 재료, 원산지, 제조 방식을 추측하지 마세요.\n';
  const doc=echo+JSON.stringify({choices:c.choices})+'\n\n'+menu;
  assert.ok(ui.reviewIssue(c,doc));
  assert.equal(ui.recoverDocument(c,doc),menu);
  const fake=doc.replace('딸기차의 향을 강조','새로운 조건');
  assert.ok(ui.reviewIssue(c,ui.recoverDocument(c,fake)));
  assert.ok(ui.reviewIssue(c,echo+menu));
  assert.ok(ui.reviewIssue(c,menu+'\n{"criteria":["본문"]}'));
  assert.ok(!ui.reviewIssue(context('JSON 형식으로 choices 배열을 작성해 줘.'),'{"choices":["하나"]}'));
});
test('담당자 미제공과 일부 행 공란은 재검토 때 자료 부재가 근거임을 안내한다', () => {
  const ctx=context('입고는 2일, 출고는 6일이야. 담당자는 자료에 없어. 담당자 칸을 포함한 작업표를 작성해 줘.');
  ctx.criteria=['담당자 열을 둔다.'];
  const table='| 업무 | 날짜 | 담당자 |\n|---|---|---|\n| 입고 | 2일 | 미제공 |\n| 출고 | 6일 | |';
  assert.match(ui.textReviewPrompt(ctx,table,'',false), /missing source|source gives no/);
  assert.ok(ui.reviewIssue(ctx,table.replace('미제공','영희')));
});
test('상담 대화의 대괄호 화자를 일반 편집문으로 읽어 해결책을 검증한다', async () => {
  const c=context('상담원이 파손된 물건에 대해 사과하고 영수증을 요청하는 대화 예시를 써 줘.');
  const fixed='[담당자]: 죄송합니다. 영수증을 제출해 주시겠어요?\n[고객]: 네, 보내드리겠습니다.';
  const result=await ui.evaluateReview({...c,criteria:['영수증 요청']},'고객: 영수증을 보내 주세요.\n직원: 네.', {
    local:true, simpleWriting:true, request:p=>p.includes('· 편집')?fixed:'{"status":"PASS","evidence":["L1"]}'
  });
  assert.ok(result.ok,result.reason);
  assert.equal(result.draft,fixed);
});
test('모호한 AI 담당자 조건만 원문에 맞춰 명확히 하고 이전 판정과 구체적인 지시는 유지한다', () => {
  const goal='입고는 2일, 출고는 6일이야. 담당자는 자료에 없어. 담당자 칸을 포함한 작업표를 작성해 줘.';
  const draft='| 작업 | 날짜 | 담당자 |\n|---|---|---|\n| 입고 | 2일 | 미제공 |\n| 출고 | 6일 | 미제공 |';
  const criteria=['자료에 담당자 정보가 없어야 한다.', '작업표에 담당자 칸이 포함되어야 한다', '작업표에 담당자 정보가 포함되어야 한다.', '입고는 2일이다'];
  const ctx={...context(goal),criteria};
  const clarified=ui.ownerReviewCriteria(ctx,draft);
  assert.equal(clarified.length, criteria.length);
  assert.match(clarified[0],/이름/);
  assert.match(clarified[1],/열/);
  assert.match(clarified[2],/이름/);
  assert.equal(clarified[3],criteria[3]);
  assert.equal(criteria[0],'자료에 담당자 정보가 없어야 한다.');
  assert.equal(ui.ownerReviewCriteria({...ctx,edits:['출고 담당자는 윤아로 지정해 줘.']},draft),criteria);
  assert.equal(ui.ownerReviewCriteria({...ctx,choices:['각 담당자를 미정으로 표시해 줘.']},draft),criteria);
  assert.equal(ui.ownerReviewCriteria(ctx,draft.replace('미제공','진아')),criteria);
  assert.equal(ui.ownerReviewCriteria({...ctx,source:'담당자 정보 있음'},draft),criteria);
});
