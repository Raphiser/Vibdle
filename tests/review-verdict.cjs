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

test('첫 제한 시간을 넘긴 검토는 요청 횟수 안에서 한 번 더 시도한다', async () => {
  const late = () => Object.assign(Error('모델 서버 응답 시간 초과'), { kind: 'timeout' });
  const run = async steps => {
    let asked = 0;
    const result = await ui.evaluateReview({ ...context('산책 안내문 작성'), criteria: ['산책'] }, '산책해요.', {
      simpleWriting: true, request: async () => { const step = steps[asked++]; if (step instanceof Error) throw step; return step; },
    });
    return { ok: result.ok, asked, reason: result.reason };
  };
  assert.deepEqual(await run([late(), '통과\n1|L1']), { ok: true, asked: 2, reason: undefined });
  assert.deepEqual(await run([late(), late(), '통과\n1|L1']), { ok: false, asked: 2, reason: '모델 서버 응답 시간 초과' });
  assert.deepEqual(await run([Error('연결 실패'), '통과\n1|L1']), { ok: false, asked: 1, reason: '연결 실패' });
});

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

test('작업표의 구조화된 근거는 행과 셀 원문이 모두 일치할 때만 인용한다', async () => {
  const c=context('입고는 2일, 출고는 6일이야. 담당자는 자료에 없어. 담당자 칸을 포함한 작업표를 작성해 줘.');
  const table='| 업무 | 날짜 | 담당자 |\n|---|---|---|\n| 입고 | 2일 | 미제공 |\n| 출고 | 6일 | |';
  c.criteria=ui.ownerReviewCriteria({...c,criteria:['담당자 정보가 포함된 표가 필요하다.']},table);
  assert.equal(c.criteria.length,2);
  const a={id:'R2',task:'입고',date:'2일',assignee:'미제공'};
  const b={id:'R3',task:'출고',date:'6일',assignee:''};
  const run = reply=>ui.evaluateReview(c,table,{local:true,simpleWriting:true,request:()=>reply});
  const response=(...evidence)=>JSON.stringify({status:'PASS',evidence});
  const yes=await run(response(a,b));
  assert.ok(yes.ok,yes.reason);
  assert.deepEqual(Array.from(yes.references,g=>g[0].id),['R2','R3']);
  assert.ok((await run(response({id:a.id,description:c.criteria[0]}, {id:b.id,description:c.criteria[1]}))).ok);
  for (const wrong of [response(b,a),response(a,a),response(a),response({...a,date:'3일'},b),
    response({...a,assignee:'담당자'},b),response({...a,reason:'틀림'},b),
    response(a,b).replace('"R2"','"R1","id":"R2"'),response(a,b)+'}',response(a,b).replace('PASS','FAIL')])
    assert.ok(!(await run(wrong)).ok,wrong);
});

test('재료 수업 시간표를 다시 쓰지 않고 실습 항목에 구체적 손동작을 보완한다',async()=>{
  const c=context('초보자 도예 공방에서 흙으로 화분을 만드는 30분 수업안을 써 줘.');
  c.criteria=['화분 만들기'];
  const original='1. 준비 (5분)\n흙을 준비해요.\n2. 몸통 만들기 (20분)\n형태를 잡아요.\n3. 정리 (5분)\n책상을 닦아요.';
  const edit='바닥을 평평하게 누르고 엄지로 가운데를 파서 안쪽을 넓혀요.';
  const run=(step,pass)=>ui.evaluateReview(c,original,{local:true,simpleWriting:true,request:p=>p.includes('검토 · 편집')?step:pass});
  const proof='{"status":"PASS","evidence":["L4"]}';
  const result=await run(edit,proof);
  assert.ok(result.ok,result.reason);
  assert.equal(result.draft,original.replace('형태를 잡아요.',edit+'\n형태를 잡아요.'));
  for(const bad of ['손으로 잘 빚어요.',edit+' 10분 더 진행해요.',edit+'\nPASS','바닥을 뾰족하게 다듬고 가운데를 파서 홈을 만들어요.'])
    assert.ok(!(await run(bad,proof)).ok);
  assert.ok(!(await run(edit,'FAIL')).ok);
});

test('여러 형태라는 모호한 설명과 근거 없는 부품 수가 함께 있으면 추론 전에 단서를 새로 요청한다',()=>{
  const c=context('정답이 시계인 수수께끼를 만들어 줘. 정답을 직접 쓰지 말고 서로 다른 단서 세 줄만 써 줘.');
  c.criteria=['각기 다른 단서'];
  const bad='두 개의 날개를 가지고 있어요.\n다양한 형태로 만들어져요.\n시간을 표시해요.';
  assert.ok(ui.vaguePuzzle(c,bad));
  assert.match(ui.textReviewPrompt(c,bad,'',false),/최종 검토 · 편집/);
  assert.ok(!ui.vaguePuzzle(c,'두 개의 바늘이 있어요.\n작은 침이 돌아가요.\n시각을 알려줘요.'));
});

test('제목 보완 시 편집자가 보낸 한 줄씩의 배열은 기존 제목 전부와 정확히 대조한다',()=>{
  const c=context('메일 제목 후보를 두 개 써 줘. 두 제목 모두 ‘소식’과 ‘봄’을 포함해야 해. 제목 하나당 한 줄로 써 줘.',
    ['제목 개수만 세 개로 바꿔 줘.']);
  const draft='1. 봄 소식 모음\n2. 봄 소식 소개';
  const titles='Vibdle 최종 검토 · 편집\n["봄 소식 모음  "]\n["봄 소식 소개"]\n["봄 소식 편지"]';
  assert.equal(ui.titleEditorReply(c,draft,titles),draft+'\n3. 봄 소식 편지');
  for(const bad of [titles.replace('모음','전달'),titles.replace('편지','모음'),titles+'}',titles.replace('편지','편지","PASS')])
    assert.ok(!ui.titleEditorReply(c,draft,bad));
  assert.match(ui.textReviewPrompt({...c,verifyTitles:true,criteria:['표제 세 개']},draft+'\n3. 봄 소식 편지','',true),/C1/);
});

test('용도에 맞는 편집 요청은 역할, 정답 형식과 확인된 사실을 구분한다',()=>{
  for (const [goal,draft,required] of [
    ['상담원이 파손된 물건에 대해 사과하고 영수증을 요청하는 대화 예시를 써 줘.', '상담원: 죄송합니다. 영수증을 보내 주세요.',/고객은.*요청/],
    ['달이 지구를 돈다는 내용을 어린이용 OX 퀴즈로 만들어 줘. 정답과 해설은 맨 아래로.', '달은 어디를 도나요?',/정답:.*해설:/s],
    ['옛 사진의 전시 캡션을 써 줘. 촬영자는 알 수 없어. 시대를 추정하지 마.', '촬영 미상',/상징/],
  ]) {
    const c={...context(goal),criteria:[],repairRequired:true};
    assert.match(ui.textReviewPrompt(c,draft,'대조',false),required);
  }
});

test('보완 지시가 사용자가 요청하지 않은 역할·사과·순서와 줄을 만들지 않는다',()=>{
  for (const [goal,unwanted] of [
    ['상담원과 관리자의 교대 시간에 대한 대화 예시를 두 줄로 써 줘.',/고객|사과와 자료/],
    ['상담원이 교환에 대해 사과하고 구입일을 요청하지 않는 대화 예시를 써 줘.',/사과와 자료/],
    ['전시 캡션을 한 문장으로 써 줘. 제작자는 미상이야.',/별도 줄/],
    ['OX 퀴즈를 만들어 줘. 정답과 해설을 문항 앞에 넣어.',/문항 다음 줄/],
    ['책을 영어로 번역해. 언어명은 제목에 넣어.',/no labels/],
  ]) {
    const c={...context(goal),criteria:[],repairRequired:true};
    assert.doesNotMatch(ui.textReviewPrompt(c,'내용','대조',false),unwanted);
  }
});

test('자료를 제공할 고객의 반말·존대 요청과 제출 의사를 구분한다',()=>{
  const c=context('상담원이 파손에 사과하고 사진을 요청하는 대화 예시를 써 줘.');
  const intro='상담원: 죄송합니다. 사진을 보내 주세요.\n고객: ';
  for (const ending of ['보내줘.', '보내 줘!', '보내 주십시오.', '보내줄래?', '첨부해 줘요.'])
    assert.match(ui.reviewIssue(c,intro+'사진을 '+ending),/역할/,ending);
  for (const ending of ['보내드릴게요.', '보내면 될까요?', '보내줘서 고마워요.', '보내 주셨나요?'])
    assert.ok(!ui.reviewIssue(c,intro+'사진을 '+ending),ending);
});

test('흙 수업의 마무리 구간이 사라지면 명확하게 긴 미지정 단계 하나만 조절한다',()=>{
  const c=context('흙으로 꽃병을 만드는 40분 공방 수업안을 작성해 줘.');
  const draft='**1. 시작 (5분)**\n**2. 준비 (10분)**\n**3. 몸통 만들기 (15분)**\n**4. 장식 (10분)**\n**5. 마무리 (5분)**';
  const fixed=draft.replace('15분','10분');
  assert.equal(ui.balancedLesson(c,draft),fixed);
  assert.ok(!ui.balancedLesson({...c,goal:c.goal+' 장식 10분은 유지.'},draft));
  assert.ok(!ui.balancedLesson({...c,choices:['몸통 시간 유지']},draft));
  assert.ok(!ui.balancedLesson(c,draft.replace('장식 (10분)','장식 (15분)')));
  const correction=ui.focusedCorrection(c,fixed,ui.reviewIssue(c,fixed));
  const action='손바닥으로 밑면을 평평하게 다지고 엄지로 가운데를 눌러서 안쪽을 넓혀요.';
  assert.equal(correction.merge(action),fixed.replace('10분)**\n**4','10분)**\n'+action+'\n**4'));
  assert.match(ui.reviewIssue(c,correction.merge(action)+'\n**검토 결과**\n- 요청한 시간을 지켰습니다.'),/검토|편집/);
});

test('기능만 반복한 일반적인 수수께끼는 구체적인 단서로 보완하고 독립적으로 다시 푼다',()=>{
  const c=context('정답이 장갑인 수수께끼를 만들어 줘. 정답을 직접 쓰지 말고 서로 다른 단서 세 줄만 써 줘.');
  assert.ok(ui.vaguePuzzle(c,'날이 추울 때 자주 사용하는 물건\n찬바람을 막는 모양\n하나의 덮개가 추위로부터 지켜낸다'));
  assert.ok(!ui.vaguePuzzle(c,'손을 지켜 주는 물건\n손가락 다섯이 각자 자리를 찾아요\n두 짝으로 나뉘어요'));
});

test('상담원과 고객 모두 정중히 자료를 요구해도 고객의 요청 방향 오류를 놓치지 않는다',async()=>{
  const c=context('담당자가 배송 지연을 사과하고 영수증을 요청하는 대화 예시를 써 줘.');
  const turn='\n담당자: 죄송합니다. 영수증을 제출해 주실 수 있을까요?';
  for (const request of ['영수증을 요청드립니다.', '영수증을 요청합니다.', '영수증을 보내주시기 바랍니다.', '영수증 제출을 부탁드립니다.', '영수증을 주시겠어요?']) {
    const text='고객: 불편을 드려 사과드립니다. '+request+turn;
    assert.match(ui.reviewIssue(c,text),/역할/,request);
    const result=await ui.evaluateReview({...c,criteria:['자료 요청']},text,{local:true,request:()=> '{"status":"PASS","evidence":["L1,L2"]}'});
    assert.ok(!result.ok);
  }
  for(const response of ['영수증을 첨부했습니다.', '영수증을 보내겠습니다. 확인 부탁드립니다.', '영수증을 보내면 되나요?', '영수증 양식을 요청드립니다.'])
    assert.ok(!ui.reviewIssue(c,'고객: '+response+turn),response);
  assert.ok(!ui.reviewIssue(context('담당자가 배송 지연을 사과하고 영수증을 요청하며 고객도 영수증을 요청하는 대화 예시를 써 줘.'),'고객: 영수증을 요청합니다.'+turn));
});

test('원문의 동작과 맞지 않는 스페인어 동사나 관사를 모델의 승인만으로 저장하지 않는다',async()=>{
  const c=context('‘문을 열어 주세요’를 스페인어와 영어로 번역해서 그 순서대로 두 줄만 써 줘. 언어 이름은 붙이지 마.');
  const pass='{"status":"PASS","evidence":["L1,L2"]}';
  c.criteria=['두 언어 번역'];
  const english='Open the door, please.';
  for (const bad of ['Open el puerta.', 'Open la puerta, por favor.', 'Abra el puerta.', 'Abra los puertas.']) {
    const draft=bad+'\n'+english;
    assert.match(ui.reviewIssue(c,draft),/스페인어/);
    assert.ok(!(await ui.evaluateReview(c,draft,{local:true,request:()=>pass})).ok);
  }
  const replies=['Spanish: Abra la puerta, por favor.',pass];
  const result=await ui.evaluateReview(c,'Open el puerta.\n'+english,{local:true,simpleWriting:true,request:()=>replies.shift()});
  assert.ok(result.ok,result.reason);
  assert.equal(result.draft,'Abra la puerta, por favor.\n'+english);
  const rev=context(c.goal.replace('문을 열어','창문을 닫아'));
  for(const bad of ['Closer el ventana, por favor.', 'Closer la ventana.', 'Cierre una ventanas.', 'Close la ventana.'])
    assert.match(ui.reviewIssue(rev,bad+'\nClose the window.'), /스페인어/);
  assert.ok(!ui.reviewIssue(rev,'Por favor, cierre la ventana.\nClose the window, please.'));
  assert.ok(!ui.reviewIssue(rev,'Por favor, cierra el ventanal.\nShut the window, please.'));
  assert.ok(!ui.reviewIssue(c,'Abra la puerta, por favor.\nOpen the door, please.'));
});

test('숫자 범위가 있는 렌더링된 목록도 실제 인용 행 전체와 일치할 때만 근거가 된다',()=>{
  const draft='**변화량**\n\n- **2월 ~ 4월**: 6cm 증가 (10cm → 16cm)  \n- **4월 ~ 7월**: 4cm 증가 (16cm → 20cm)';
  const evidence=['L1: 변화량','L3: 2월 ~ 4월: 6cm 증가 (10cm → 16cm)','L4: 4월 ~ 7월: 4cm 증가 (16cm → 20cm)'];
  const check=(lines,body=draft)=>ui.parseEvidence(JSON.stringify({status:'PASS',evidence:lines}),['두 구간의 차이'],body);
  assert.deepEqual(Array.from(check(evidence).references[0],q=>q.id),['L1','L3','L4']);
  for (const [a,b] of [['6cm','9cm'],['L3','L4'],['2월 ~ 4월','4월 ~ 2월'],['6cm 증가','6cm 감소']])
    assert.ok(!check(evidence.map(s=>s.replace(a,b)))?.ok);
  assert.ok(!check(evidence,draft.replace('2월 ~ 4월','~~2월 ~ 4월~~'))?.ok);
  assert.ok(!check(['L1: 변화량','L3: 2월 ~ 4월: 6cm 증가']));
});

test('상담원에게 지정한 파손 사과 및 증빙 요청을 고객의 증빙 요구로 바꾸지 않는다',()=>{
  const c=context('상담원이 상품 파손에 사과하고 사진을 요청하는 대화 예시를 써 줘.');
  const turn='상담원: 파손되어 죄송합니다. 사진을 보내주시겠어요?\n고객: ';
  for (const line of ['네, 알아보겠습니다. 사진이 필요해요.','사진이 필요합니다.','사진을 부탁합니다.'])
    assert.match(ui.reviewIssue(c,turn+line),/역할/);
  for(const line of ['사진이 필요해요?', '사진이 필요하군요. 보내 드릴게요.', '그럼 바로 보내겠습니다.'])
    assert.ok(!ui.reviewIssue(c,turn+line),line);
  assert.match(ui.reviewDoubt(c,'상담원: 배송에 문제가 생겨 죄송합니다. 사진을 보내 주세요.\n고객: 네.'),/파손/);
});

test('한 줄에 설명을 붙인 실습 단계에서도 유일한 제작 단계만 확장한다',()=>{
  const c=context('도예 공방에서 흙으로 컵을 만드는 30분 수업안을 작성해 줘.');
  const draft='1. 준비 (5분): 흙 준비.\n2. 몸통 만들기 (20분): 형태 성형.\n3. 정리 (5분): 자리 정돈.';
  const fix=ui.focusedCorrection(c,draft,ui.reviewIssue(c,draft));
  const detail='엄지로 중앙을 눌러서 안쪽을 넓히고 바닥은 평평하게 다집니다.';
  assert.equal(fix.merge(detail),draft.replace('성형.', '성형.\n'+detail));
  assert.ok(!ui.focusedCorrection(c,draft.replace('정리','컵 만들기'),ui.reviewIssue(c,draft)));
});

test('제작 동작을 언급한 편집 지시나 시간만 남은 빈 실습은 수업 본문으로 통과하지 않는다',()=>{
  const c=context('점토로 꽃병을 만드는 30분 체험 수업안을 작성해 줘.');
  const hand='손바닥으로 밑면을 평평하게 다진 뒤 엄지로 가운데를 눌러 홈을 파고 벽을 넓히세요.';
  const body='1. 준비 (5분)\n- 흙을 나누어 주세요.\n2. 몸통 만들기 (15분)\n- '+hand+
    '\n3. 장식 실습 (5분)\n- 나뭇잎 무늬를 찍으세요.\n4. 정리 (5분)\n- 도구를 닦으세요.';
  const editor='손바닥으로 밑면을 평평하게 다진 뒤 엄지로 가운데를 눌러 홈을 파고 벽을 넓히는 동작을 구체적으로 설명하세요.';
  for(const step of [editor, '안쪽을 빚는 실제 손동작과 안정적인 바닥을 만드는 과정을 작성하세요.',
    '엄지로 흙 가운데를 눌러 홈을 만드는 법을 설명하세요.'])
    assert.match(ui.reviewIssue(c,body+'\n- '+step),/편집 지시/);
  assert.match(ui.reviewIssue(c,body.replace(hand,editor)),/편집 지시/);
  assert.match(ui.reviewIssue(c,body.replace('나뭇잎 무늬를 찍으세요.','')),/실습|빈 단계/);
  assert.match(ui.reviewIssue(c,body.split('\n- 나뭇잎')[0]+'\n4. 정리 (5분)'),/실습|빈 단계/);
  for(const step of [hand, '짝에게 꽃병을 만든 과정을 구체적으로 설명하세요.', '관찰 일지에 작업 과정을 작성하세요.',
    '교사: 학생들에게 바닥이 갈라지지 않게 다지는 방법을 설명하세요.'])
    assert.ok(!ui.reviewIssue(c,body+'\n- '+step),step);
  assert.ok(!ui.reviewIssue(c,body.replace('장식 실습 (5분)\n- 나뭇잎 무늬를 찍으세요.','나뭇잎 무늬를 찍기 (5분)')));
  assert.ok(!ui.reviewIssue(c,body.replace('정리 (5분)\n- 도구를 닦으세요.','작업대 정리 (5분)')));
});

test('손동작 문장 보완을 재시도해도 기존 수업 본문을 유지하고 새 검토를 요청한다',async()=>{
  const c=context('흙으로 컵을 만드는 30분 수업안을 짜 줘.');
  c.criteria=['컵 실습'];
  const draft='1. 준비 (5분)\n- 물을 담습니다.\n2. 몸통 만들기 (20분)\n- 흙을 반죽합니다.\n3. 정리 (5분)\n- 도구를 닦습니다.';
  const echo='엄지로 가운데를 눌러 구멍을 만들고 밑면을 평평하게 다지는 동작을 구체적으로 설명하세요.';
  const action='밑면은 손으로 평평하게 다지고 엄지로 가운데를 눌러 안쪽을 넓히세요.';
  const correction=ui.focusedCorrection(c,draft,ui.reviewIssue(c,draft));
  assert.ok(!correction.merge(echo));
  for (const line of correction.prompt.split('\n')) assert.ok(!correction.merge(line),line);
  const second=ui.focusedCorrection({...c,retryEdit:true},draft,ui.reviewIssue(c,draft));
  assert.notEqual(second.prompt,correction.prompt);
  assert.ok(second.merge('손으로 밑면을 평평하게 다지기 → 엄지로 가운데를 눌러 속을 넓히기.'));
  assert.equal(second.merge(action),draft.replace('- 흙을',action+'\n- 흙을'));
  const seen=[];
  const result=await ui.evaluateReview(c,draft,{local:true,simpleWriting:true,request:(prompt,purpose)=>{
    seen.push([prompt,purpose]);
    return seen.length===1 ? echo : seen.length===2 ? action : 'FAIL';
  }});
  assert.equal(seen.length,3);
  assert.equal(seen[2][1],'recheck');
  for(const line of [action,'물을 담습니다.','흙을 반죽합니다.','도구를 닦습니다.']) assert.ok(seen[2][0].includes(line),line);
  assert.ok(!seen[2][0].includes(echo));
  assert.ok(!result.ok);
});

test('마지막 검토 답변이 내놓은 새 수정안은 다시 확인하지 못했으므로 저장하지 않는다', async () => {
  const goal = '신제품 발표회 안내문을 써 줘. 장소는 3층 회의실, 시간은 오후 2시야.';
  const draft = '신제품 발표회 안내\n\n장소: 3층 회의실\n시간: 오후 2시\n많은 참석 바랍니다.';
  const added = draft.replace('많은 참석 바랍니다.', '전 직원은 노트북을 지참해 주세요.');
  for (const local of [false, true]) {
    const replies = ['보완\n' + draft + '\n문의: 총무팀', '판정하기 어렵네요', '보완\n' + added];
    let calls = 0;
    const result = await ui.evaluateReview({ ...context(goal), criteria: ['장소와 시간을 정확히 적는다'] }, draft,
      { local, request: async () => replies[calls++] });
    assert.equal(calls, 3);
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.draft || '', /노트북/);
  }
});

test('여러 줄 정규식은 빈 줄이 많은 문서에서도 빠르다', () => {
  const goal = '회의 결과를 정리해 줘. 장소는 3층 회의실이야.';
  const draft = '회의 결과\n' + '\n'.repeat(5000) + '장소: 3층 회의실';
  const started = performance.now();
  ui.reviewIssue(context(goal), draft);
  assert.ok(performance.now() - started < 1500, Math.round(performance.now() - started) + 'ms');
});
