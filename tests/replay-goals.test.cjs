'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fixture = require('./fixtures/replay-goals.json');
const known = require('./goals-48.json');

test('미제공 담당자 칸의 동등 표현은 모든 작업·일자가 맞을 때만 허용한다', () => {
  const {checkGoal} = require('./goal-checks.cjs');
  const item = known.find(t => t.id === 'owner');
  const empty = '|업무|담당자|날짜|\n|---|---|---|\n|정리 작업||9일|\n|새 장비 점검||8일|';
  for (const doc of [empty, empty.replaceAll('||', '|미제공|'), empty.replaceAll('||','|미기재|')]) {
    assert.deepEqual(checkGoal(item, doc).missing, []);
    assert.equal(checkGoal(item, doc).equivalent.length, 1);
  }
  for (const doc of [empty.replace('담당자','비고'), empty.replace('||','|수진|'),
    empty.replace('정리 작업', '청소'), empty.replace('9일','8일'), empty.replace('||', '|')])
    assert.ok(checkGoal(item, doc).missing.length);
  assert.ok(checkGoal({...item, required:['미정']}, empty).missing.length);
  assert.ok(checkGoal({...item, prompt:item.prompt+' 담당자는 미정으로 표시해.'}, empty).missing.length);
  assert.ok(checkGoal(item, empty, {decisions:[{label:'담당자 미정 명시'}]}).missing.length);
  const edited = {edits:['담당자는 미정으로 명시해 줘.']};
  assert.ok(checkGoal(item, empty.replace('||','|미정|'), edited).missing.length);
  assert.equal(checkGoal(item, empty.replaceAll('||','|미정|'), edited).missing.length, 0);
  assert.ok(checkGoal(item, empty.replace('||','|수진|').replace('||','|미정|')).missing.length);
  assert.ok(checkGoal({...item, forbid:'정리'}, empty).forbidden);
});

// Build only the fields emitted by live-goals that the offline replay reads.
// Each invocation has a fresh directory, so a rejected draft can't inherit
// an old download from another run.
function replay(t, cases, args = [], baseline, drafts) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibdle-replay-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name, data) => fs.writeFileSync(path.join(root, name + '.json'), JSON.stringify(data));
  const tests = Object.keys(cases).map((id) => known.find((item) => item.id === id));
  write('cases', tests);
  const meta = {};
  for (const { id, prompt, change } of tests) {
    const { invalid, hold, mismatch, badEvidence, document, issues, failed } = cases[id];
    if (failed) {
      meta[id] = { saved: false, error: '실행 중단', issues };
      if (failed !== 'missing') write(id, failed === 'empty' ? [] : [{ prompt, error: '실행 중단' }]);
      continue;
    }
    if (change) {
      const first = { prompt, reply: cases[id].original, options: [], origins: [], typed: change, criteria: [] };
      const finalCheck = { ok: false, reason: '검토 보류' };
      write(id, [
        first,
        { prompt: change, continuesTask: true, reply: document, options: [], origins: [], criteria: [], finalCheck },
      ]);
      meta[id] = { saved: false, hold: finalCheck.reason };
      continue;
    }
    const data = fixture[id];
    const reply = document ?? (invalid ? data.invalid : data.valid);
    const evidence = badEvidence ? ['근거 없음'] : [reply.split('\n')[0]];
    const finalCheck = hold ? { ok: false, reason: data.warning } : { ok: true, evidence, version: 1 };
    const criteria = [data.criterion];
    const task = { id, goal: prompt, checks: criteria, rules: [], edits: [], decisions: [] };
    const artifact = { number: 1, text: reply };
    write(id, [{ prompt, reply, task, artifact, criteria, finalCheck, options: [], origins: [], document: reply }]);
    meta[id] = { saved: !hold, hold: finalCheck.reason, issues };
    if (!hold || mismatch) fs.writeFileSync(path.join(root, id + '.md'), mismatch ? '다른 파일' : reply);
  }
  write('meta', meta);
  if (baseline) {
    write('baseline', baseline);
    args = [...args, '--baseline', path.join(root, 'baseline.json')];
  }
  if (drafts) {
    write('drafts', drafts);
    args = [...args, '--drafts', path.join(root, 'drafts.json')];
  }
  const run = spawnSync(process.execPath, [path.join(__dirname, 'replay-goals.cjs'), root, ...args], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
  });
  assert.equal(run.stderr, '');
  return { code: run.status, ...JSON.parse(run.stdout) };
}

test('화면 기능 실패와 본문 누락은 각각 집계하고 나머지 사례까지 계속 검사한다', (t) => {
  const issues = ['직접 입력 불가', '선택 이력 누락', '대화 저장 상태 확인 필요'];
  const cases = {
    sorting: { issues },
    prod: { failed: 'no-reply' },
    meet: { failed: 'empty' },
    diff: { failed: 'missing' },
    tag: { issues: ['AI 선택지 없음 0', '조건 없음 1'] },
  };
  const run = replay(t, cases, ['--strict']);
  assert.equal(run.code, 1);
  assert.equal(run.passed, 1);
  assert.equal(run.runtimeFailures, 4);
  assert.equal(run.advisories, 1);
  assert.equal(run.incomplete, 3);
  assert.deepEqual(run.results.map((r) => r.id), Object.keys(cases));
  assert.deepEqual(run.results[0].problems, issues);
  assert.equal(run.results[0].decision, 'saved');
  for (const result of run.results.slice(1, 4)) {
    assert(result.problems.includes('실행 중단'));
    assert.match(result.problems.at(-1), /본문 없음|파일 없음/);
    assert.equal(result.contentSignal, 'unavailable');
  }
  assert.deepEqual(run.results.at(-1).runtime.warnings, cases.tag.issues);
  assert.equal(replay(t, { tag: cases.tag }).code, 0);
  const failed = replay(t, { prod: cases.prod }, ['--explore'], undefined, { prod: '교정안' });
  assert.equal(failed.code, 1);
  assert.equal(failed.candidateChecks[0].clean, false);
});

test('화면 오류 하나만 있어도 문서 통과와 구분하며 허용 목록으로 숨길 수 없다', (t) => {
  const issue = '직접 입력 불가';
  const result = replay(t, { sorting: { issues: [issue] } }, [], { alerts: [{ id: 'sorting', issue }] });
  assert.equal(result.code, 1);
  assert.equal(result.results[0].fileMatches, true);
  assert.deepEqual(result.failures, [{ id: 'sorting', problems: [issue] }]);
});

test('공동 순위 오기와 숫자 금지 위반은 기본 검사에서 실패하고 탐색 모드에서도 보고한다', (t) => {
  const cases = { sorting: { invalid: true }, tag: { invalid: true } };
  const strict = replay(t, cases);
  assert.equal(strict.code, 1);
  assert.equal(strict.passed, 0);
  assert.equal(strict.failures.length, 2);
  for (const [id, item] of Object.entries(fixture))
    assert(strict.alerts.some((a) => a.id === id && a.issue === item.warning));
  const explore = replay(t, cases, ['--explore']);
  assert.equal(explore.code, 0);
  assert.deepEqual(explore.alerts, strict.alerts);
  assert.deepEqual(explore.failures, strict.failures);
});

test('검토한 사례와 경고 문구가 모두 일치할 때만 기준선을 적용한다', (t) => {
  const cases = { sorting: { invalid: true } };
  const warning = { id: 'sorting', issue: fixture.sorting.warning };
  const run = (alert) => replay(t, cases, ['--strict'], { alerts: [alert] });
  assert.equal(run(warning).code, 0);
  assert.equal(run({ ...warning, id: 'tag' }).code, 1);
  assert.equal(run({ ...warning, issue: '다른 오류' }).code, 1);
});

test('정상 저장과 의도한 보류는 통과하고 뜻밖의 보류나 보류 후 다운로드는 실패한다', (t) => {
  const baseline = { holds: ['tag'] };
  const cases = { sorting: {}, tag: { invalid: true, hold: true } };
  const valid = replay(t, cases, [], baseline);
  assert.equal(valid.code, 0);
  assert.equal(valid.passed, 2);
  assert.equal(valid.expectedHolds, 1);
  assert(valid.results.every((r) => r.fileMatches && r.decisionMatches && r.requiredMet));
  assert(valid.results.find((r) => r.id === 'tag').forbidden);
  assert.equal(replay(t, cases).code, 1);
  assert.equal(replay(t, { tag: {} }, [], baseline).code, 1);
  const downloaded = replay(t, { tag: { ...cases.tag, mismatch: true } }, [], baseline);
  assert.equal(downloaded.code, 1);
  assert.equal(downloaded.results[0].fileMatches, false);
});

test('필수 조건과 저장 여부, 파일 일치, 근거 일치를 별도로 검사한다', (t) => {
  assert.equal(replay(t, { sorting: {}, tag: {} }).code, 0);
  for (const [data, field] of [
    [{ document: '사과 9개 — 1위' }, 'requiredMet'],
    [{ mismatch: true }, 'fileMatches'],
    [{ badEvidence: true }, 'evidenceMatches'],
  ]) {
    const result = replay(t, { sorting: data });
    assert.equal(result.code, 1);
    assert(result.results[0].decisionMatches);
    assert.equal(result.results[0][field], false);
  }
});

test('입력란·미상 표현·날짜 활용형만 제한적으로 인정하고 금지어나 글자 그대로의 조건은 유지한다', () => {
  const { checkGoal } = require('./goal-checks.cjs');
  const slots = {
    prompt: '직종과 이름은 몰라. 공란으로 놔 줘.',
    required: ['직종', '이름', '_{2}|\\[ *\\]'],
    forbid: '과장',
  };
  assert.equal(checkGoal(slots, '[직종]과 [이름]').equivalent.length, 1);
  assert(checkGoal(slots, '직종은 과장, 이름은 [이름]').forbidden);
  for (const text of ['직종과 이름은 [비밀]', '[직종]과 이름은 [이름](abc)', '[직종]과 이름은 [비공개]'])
    assert(checkGoal(slots, text).missing.length);
  const author = { prompt: '서명자는 미상.', required: ['미상|알 수 없'] };
  assert.equal(checkGoal(author, '서명자는 알려져 있지 않다.').missing.length, 0);
  for (const text of [
    '서명자가 기록되지 않음.',
    '서명자는 박씨, 작가는 알려져 있지 않다.',
    '서명자가 알려져 있지 않다고 할 수 없다.',
  ])
    assert(checkGoal(author, text).missing.length);
  const change = { prompt: '일자 변경 여부를 알려 줘.', required: ['바뀌|이튿'] };
  assert.equal(checkGoal(change, '일자가 바뀝니다.').missing.length, 0);
  assert(checkGoal(change, '색상이 바뀝니다.').missing.length);
  assert(checkGoal({ ...change, required: ['바뀌'] }, '일자가 바뀝니다.').missing.length);
});

test('교정본은 과거 파일·저장 여부와 독립 검증하며 교정본 실패도 오류로 반환한다', (t) => {
  const data = { tag: { hold: true, invalid: true } };
  const verify = (args, text) => replay(t, data, args, undefined, { tag: text });
  const result = verify([], fixture.tag.valid);
  assert.equal(result.code, 1);
  assert.equal(result.held, 1);
  assert.equal(result.results[0].decision, 'held');
  assert.equal(result.results[0].contentSignal, 'flagged');
  assert(result.results[0].holdReason);
  assert.equal(result.candidateChecks[0].clean, true);
  assert.equal(verify(['--explore'], fixture.tag.valid).code, 0);
  assert.equal(verify(['--explore'], fixture.tag.invalid).code, 1);
});

test('초안부터 교정한 문서는 직접 정정까지 재생하고 무관한 편집은 거부한다', (t) => {
  const original = '소담이는 이끼 숲을 산책했다.';
  const initial = '달팽이 ' + original;
  const final = initial.replace('소담이', '느림이');
  const cases = { rename: { original, document: '이름은 느림이입니다.' } };
  const check = (text) => replay(t, cases, ['--explore'], undefined, { rename: { initial, final: text } });
  const good = check(final);
  assert.equal(good.code, 0);
  assert.equal(good.candidateChecks[0].initialIssue, '');
  assert.equal(good.results[0].decision, 'held');
  assert.equal(check(final + ' 다른 문장도 덧붙였다.').code, 1);
  assert.equal(check(initial).code, 1);
});
test('장소가 확정되지 않았다는 표현은 같은 항목의 미정과 동등하되 금지 규칙은 원문을 사용한다', () => {
  const { checkGoal } = require('./goal-checks.cjs');
  const trial = {prompt:'장소는 아직 정해지지 않았어. 초대장을 써 줘.', required:['미정|미확정|정해지지|추후'],forbid:'공원'};
  const read = text => checkGoal(trial, text);
  assert.deepEqual(read('장소가 아직 확정되지 않았습니다.').missing,[]);
  assert.equal(read('아직 장소는 확정되지 않았습니다.').equivalent.length,1);
  assert.ok(read('장소는 확정되지 않았습니다. 공원').forbidden);
  for (const body of ['날짜는 확정되지 않았습니다.', '장소는 확정되었습니다.', '장소가 확정되지 않았다는 소식은 오보입니다.'])
    assert.ok(read(body).missing.length);
  assert.ok(checkGoal({...trial,required:['미정']},'장소가 확정되지 않았습니다.').missing.length);
});

test('미결정·미상 표현은 동일 항목의 부정이나 정정이 없는 문맥에서만 인정한다', () => {
  const { checkGoal } = require('./goal-checks.cjs');
  const venue = { prompt:'장소는 아직 정해지지 않았어.', required:['미정|미확정|정해지지|추후'] };
  const author = { prompt:'저자는 알 수 없고 표지에 꽃 문양이 있어.', required:['미상|알 수 없|불명|미확인'] };
  const good = [
    [venue, '아직 장소는 확정되지 않았지만, 모임 장소를 추천해 주세요.'],
    [venue, '장소는 확정되지 않았지만 날짜는 확정됐습니다.'],
    [venue, '장소가 확정되지 않았지만, 확정되면 공유하겠습니다.'],
    [author, '저자의 이름이 알려지지 않은 채 전해진 책입니다.'],
    [author, '저자의 이름은 알려져 있지 않으며, 표지에 꽃 문양이 있습니다.'],
  ];
  for (const [spec, text] of good) {
    const result = checkGoal(spec, text);
    assert.equal(result.missing.length, 0, text);
    assert.equal(result.equivalent.length, 1);
    assert.equal(checkGoal({...spec, required:[spec.required[0].split('|')[0]]}, text).missing.length, 1);
    assert.equal(checkGoal({...spec, forbid:'확정되지|알려'}, text).forbidden, true);
  }
  for (const [spec, text] of [
    [venue, '일시가 확정되지 않았지만 장소는 확정되었습니다.'],
    [venue, '장소가 확정되지 않았지만 이제 확정됐습니다.'],
    [venue, '장소가 확정되지 않았지만 장소는 도서관으로 확정됐습니다.'],
    [venue, '장소는 미정이었지만 현재는 중앙 도서관으로 결정됐습니다.'],
    [author, '저자의 이름이 알려지지 않은 채 전해진 책입니다. 저자는 한소리로 확인됐습니다.'],
    [author, '저자는 미상이었지만 이제 저자는 한소리로 밝혀졌습니다.'],
    [author, '출판사의 이름이 알려지지 않은 채 전해진 책입니다.'],
    [author, '저자의 이름이 알려지지 않았다는 것은 오해입니다.'],
    [author, '저자의 이름이 알려지지 않은 것은 아닙니다.'],
    [author, '저자의 이름이 적혀 있지 않습니다.'],
    [author, '공동저자의 이름이 알려지지 않은 채 출판됐다.'],
  ])
    assert.ok(checkGoal(spec,text).missing.length,text);
});

test('결정되지 않았다는 표현도 같은 장소가 계속 미정일 때만 동등하다', () => {
  const {checkGoal} = require('./goal-checks.cjs');
  const venue = {prompt:'장소는 아직 정해지지 않았어.',required:['미정|미확정|정해지지|추후']};
  const text = '장소는 아직 결정되지 않았습니다.';
  assert.deepEqual(checkGoal(venue,text).missing,[]);
  assert.equal(checkGoal(venue,text).equivalent.length,1);
  assert.ok(checkGoal({...venue,forbid:'결정되지'},text).forbidden);
  assert.ok(checkGoal({...venue,required:['미확정']},text).missing.length);
  assert.deepEqual(checkGoal(venue,'장소는 결정되지 않았지만 날짜는 정해졌습니다.').missing,[]);
  assert.deepEqual(checkGoal({...venue,prompt:'장소가 아직 결정되지 않았어.'},text).missing,[]);
  for (const invalid of ['시간은 결정되지 않았습니다.', '장소가 결정되지 않았다는 말은 오보입니다.',
    '장소가 결정되지 않았지만, 도서관으로 확정됐습니다.', text+' 장소는 강당으로 확정됐습니다.',
    text+' 현재는 강당으로 결정됐습니다.',text+' 이미 장소가 정해졌습니다.'])
    assert.ok(checkGoal(venue,invalid).missing.length,invalid);
});

test('장면 수를 묻는 조건은 번호가 없는 제목과 본문 쌍을 세되 단순 숫자나 빈 제목은 세지 않는다',()=>{
  const {checkGoal}=require('./goal-checks.cjs');
  const prompt='아기 여우의 이야기를 세 장면으로 구상해 줘.';
  const item={prompt,required:['여우','3|세']};
  const blocks=['**여우의 출발**\n산길을 따라 떠난다.', '**새 친구들**\n오소리를 만난다.', '**다시 집으로**\n강을 건너 돌아온다.'];
  const doc=blocks.join('\n\n');
  const ok=checkGoal(item,doc);
  assert.deepEqual(ok.missing,[]);
  assert.equal(ok.equivalent.length,1);
  for(const bad of [blocks.slice(0,2).join('\n\n'), doc.replace('오소리를 만난다.',''), doc.replace('강을 건너 돌아온다.',''),doc.replace('**다시 집으로**','**새 친구들**'),doc+'\n\n**인사**\n잘 가요.']){
    assert.ok(checkGoal(item,bad).missing.includes('3|세'));
  }
  assert.ok(checkGoal(item,blocks.slice(0,2).join('\n\n').replace('산길','산길 3개')).missing.includes('3|세'));
  assert.ok(checkGoal({...item,prompt:'숫자 3을 반드시 써 줘.'},doc).missing.includes('3|세'));
  assert.ok(checkGoal({...item,required:['3']},doc).missing.includes('3'));
  assert.ok(checkGoal({...item,forbid:'오소리'},doc).forbidden);
});

test('확정된 항목과 관계없는 미정 조건은 누락으로 처리하지 않는다', () => {
  const { checkGoal } = require('./goal-checks.cjs');
  const prompt = '초대장을 써 줘. 장소는 미정이야. 강사는 알 수 없어.';
  const venue = '미정|미확정|정해지지', teacher = '미상|알 수 없|불명';
  const missing = document => checkGoal({ prompt, required: [venue, teacher] }, document).missing;
  assert.deepEqual(missing('장소는 미정입니다. 강사는 김하늘입니다.'), [teacher]);
  assert.deepEqual(missing('장소는 도서관으로 확정됐습니다. 강사는 알 수 없습니다.'), [venue]);
  assert.deepEqual(missing('장소는 도서관으로 확정됐습니다. 미정. 강사는 김하늘입니다. 미상.'), [venue, teacher]);
  assert.deepEqual(missing('장소는 미정입니다. 강사는 알 수 없습니다.'), []);
});
