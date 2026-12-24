const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../ui/task-engine.js');
const root = () =>
  E.reduce(null, {
    id: 'a',
    goal: '포스터에 호두, 사과 순서대로 두 줄만 써 줘. 숫자는 빼 줘.',
    checks: ['순서', '두 줄'],
  });
const model = {
  kind: 'document',
  rules: [
    ['order', '호두', '사과'],
    ['lines', 2],
  ],
  actions: [
    [1, 'check'],
    [2, 'patch', 2, 2],
  ],
};
const labels = ['순서 검증', '둘째 줄 다듬기'];
test('두 시각이 모두 있어도 요청한 행사와 일치해야 한다', () => {
  const t = { goal: '팀 회의는 오후 3시, 교육은 오후 4시입니다. 시간과 행사 이름을 담은 게시판 안내문을 써 줘.' };
  const wrong = '오늘 행사 안내\n팀 회의는 오후 4시입니다.\n교육은 오후 3시입니다.';
  assert.deepEqual(E.scheduleConflict(t, wrong.replace('오후 4시', '**오후 4시**')), {
    event: '팀회의', expected: '오후 3시', actual: '오후 4시', clause: '팀 회의는 오후 4시입니다',
  });
  assert.equal(E.scheduleConflict(t, '교육은 16:00입니다.').actual, undefined);
  assert.equal(E.scheduleConflict(t, '팀 회의는 오후 3시, 교육은 오후 4시'), undefined);
  assert.equal(E.scheduleConflict({...t, edits: ['회의를 16:00로 옮겨 줘.']}, wrong), undefined);
  for (const doc of [
    wrong,
    '회의: 16:00, 교육: 15:00',
    '팀 회의 및 교육 15:00, 16:00',
    '|행사|시간|\n|---|---|\n|교육|15:00|\n|팀 회의|16:00|',
    '회의는 오후 3시, 교육은 오후 4시\n교육은 오후 3시입니다.',
  ])
    assert.match(E.timeIssue(t, doc), /행사|시각/);
  for (const doc of [
    '오늘 행사 안내\n팀 회의는 오후 3시입니다.\n교육은 오후 4시입니다.',
    '교육은 16:00, 팀 회의는 15:00',
    '|행사|시간|\n|---|---|\n|교육|16:00|\n|팀 회의|15:00|',
  ])
    assert.equal(E.timeIssue(t, doc), '', doc);
  assert.equal(E.timeIssue({ goal: '회의는 오후 3시부터 오후 4시까지입니다.' }, '15:00~16:00 회의'), '');
  const talks = { goal: '낭독은 오후 1시, 토론은 오후 2시' };
  assert.match(E.timeIssue(talks, '토론 13:00 / 낭독 14:00'), /시각/);
  assert.equal(E.timeIssue(talks, '토론 14:00 / 낭독 13:00'), '');
  assert.equal(E.evidenceTimeIssue('회의는 오후 3시', '팀 회의 15:00'), '');
  assert.match(E.evidenceTimeIssue('회의는 오후 3시', '인사팀 회의 15:00\n교육팀 회의 16:00'), /시각/);
  assert.equal(
    E.evidenceTimeIssue(
      '연습 일시 목요일 오후 2시',
      '금요일 오후 4시, 합창 연습입니다.',
      E.timeChange({ goal: '목요일 오후 2시 연습', edits: ['금요일 오후 4시로 바꿔 줘.'] })
    ),
    ''
  );
});
test('model state is optional; impossible predicates and unknown operations are ignored', () => {
  assert.equal(E.decode('[]'), undefined);
  assert.equal(E.decode('{"rules":[],"actions":[]}'), undefined);
  const t = E.apply(
    root(),
    {
      ...model,
      rules: [
        ['exec', '사과'],
        ['has', '없는 말'],
        ['lines', 200],
        ['prefix', 'a'],
      ],
      actions: [
        [3, 'edit'],
        [1, 'tool'],
        [1, 'check'],
        [1, 'check'],
        [2, 'patch', -1, 9],
      ],
    },
    labels,
    '호두'
  );
  assert.deepEqual(t.rules, [['noDigits'], ['lines', 2]]);
  assert.deepEqual(t.actions, [{ op: 'check', label: labels[0], revision: 1 }]);
  assert.equal(E.decode('~~~'), undefined);
});
test('typed edits retire only the indicated constraints; buttons cannot overwrite conditions', () => {
  const first = E.apply(root(), model, labels, '호두\n사과');
  const second = E.reduce(first, { edit: '사과만 포도로 바꿔', checks: ['포도 사용'] });
  E.apply(
    second,
    { ...model, rules: [['has', '포도']], replacement: ['사과', '포도'], retired: [1], keep: [2] },
    labels,
    '호두\n포도',
    second.edits[0],
    '호두\n사과'
  );
  const third = E.reduce(second, { decision: { op: 'check', label: '확인' }, checks: ['사과 사용'] });
  E.apply(third, model, labels, '호두\n포도');
  assert.deepEqual(third.checks, ['포도 사용', '두 줄']);
  assert.equal(E.problems(third.rules, '호두\n포도').length, 0);
  assert(E.problems(third.rules, '호두\n사과').length > 0);
  assert.deepEqual(first.edits, []);
  assert.deepEqual(first.rules[0], model.rules[0]);
  assert.deepEqual(first.decisions, []);
});
test('operations affect only the selected range; a replacement cannot silently discard surrounding lines', () => {
  const a = E.apply(root(), model, labels, '호두\n사과').actions[1];
  assert.equal(E.splice('호두\n사과', '새 사과', a), '호두\n새 사과');
  assert(!E.splice('호두', '다른 것', a));
  assert(!E.splice('앞부분 전체가 이미 들어 있는 줄\n사과', '앞부분 전체가 이미 들어 있는 줄\n배', a));
});
test('safe formatting repairs and fixed arithmetic grammar', () => {
  assert.equal(E.prepare({ rules: [['lines', 2]] }, '먼저. 다음.'), '먼저.\n다음.');
  assert.equal(E.prepare({ rules: [['noDigits']] }, '1. A\n2. B'), 'A\nB');
  assert.equal(E.prepare({ rules: [['noDigits']] }, '100.35 cm'), '100.35 cm');
  assert(E.arithmetic('3 + 4 × 5 = 35').length);
  assert(!E.arithmetic('3 + 4 × 5 = 23').length);
  assert(E.arithmetic('45,000 + 2,000 = 40,000원').length);
  assert(!E.arithmetic('45,000 + 2,000 = 47,000원').length);
  assert(!E.arithmetic('금액: (100-45) × 10 = 550').length);
});
test('automatic verification is scoped to explicit requests', () => {
  assert.equal(E.problems([['each', '아침']], '아침\n저녁').length, 1);
  assert.equal(E.problems([['order', '하늘', '땅']], '땅 하늘').length, 1);
  assert.equal(
    E.problems(
      [
        ['prefix', '첫'],
        ['suffix', '끝'],
      ],
      '첫마디 끝'
    ).length,
    0
  );
  assert.equal(E.problems([['maxChars', 2]], '🌞🌝').length, 0);
  assert.deepEqual(
    E.apply(root(), undefined, labels, '호두').actions.map((a) => a.op),
    ['check', 'edit']
  );
});
test('source facts and own words do not imply exact spelling or line counts', () => {
  const t = E.reduce(null, { goal: '한 줄에 의자가 9개씩 5줄이야. 각 행의 수량과 좌석 합계를 표로 정리해 줘.' });
  for (const v of [
    ['has', '좌석 합계'],
    ['each', '수량'],
    ['lines', 5],
    ['order', '좌석', '표'],
    ['suffix', '.'],
  ])
    assert.equal(E.ruleOf(v, t), undefined);
  assert.deepEqual(E.apply(t, undefined, [], '다섯 줄').rules, []);
  assert.equal(E.operation('하나의 표로 바꾸기', 'check'), 'edit');
  assert.equal(E.operation('필수 정보 누락 확인', 'edit'), 'check');
});
test('quoted boundaries, correction priority and local repair survive a malformed plan', () => {
  const t = E.reduce(null, { goal: '두 줄로 써 줘. 첫 줄은 ‘산’으로 시작하고 둘째 줄은 ‘노을’로 끝나야 해.' });
  E.apply(t, undefined, [], '산에서\n바라보는 노을');
  assert.equal(E.problems(t.rules, '산에서\n바라보는 노을').length, 0);
  assert(E.problems(t.rules, '산에서\n노을이 진다').length);
  const second = E.reduce(t, { edit: '앞에서 쓴 글을 세 줄로 바꿔 줘.' });
  E.apply(second, undefined, [], '산에서\n바라보는 노을\n그리고 집', second.edits[0], '산에서\n바라보는 노을');
  assert.equal(E.problems(second.rules, '산에서\n바라보는 노을\n그리고 집').length, 0);
});
test('ambiguous retrieval keeps its original approval path, required symbols remain visible', () => {
  assert.equal(E.operation('수량 확인'), 'edit');
  assert.equal(E.operation('수량 확인', 'check'), 'check');
  const t = E.reduce(null, { goal: '출발점과 종점을 화살표로 연결해 줘. 느낌표는 쓰지 마.' });
  E.apply(t, undefined, [], '출발점 종점');
  assert.equal(E.problems(t.rules, '출발점 종점!').length, 2);
  assert.equal(E.problems(t.rules, '출발점 → 종점').length, 0);
});
test('per-item counts do not restrict the whole document', () => {
  const t = E.reduce(null, { goal: '지역별 후보를 하나당 한 줄로 세 개 써 줘.' });
  E.apply(t, { ...model, rules: [['lines', 1]] }, [], 'A\nB\nC');
  assert.equal(E.problems(t.rules, 'A\nB\nC').length, 0);
});

test('line count release works when planning failed or repeats a stale condition', () => {
  const base = E.apply(
    E.reduce(null, { goal: '공지 두 줄로 써 줘.', checks: ['정확히 두 줄로 작성'] }),
    undefined,
    [],
    '가\n나'
  );
  for (const edit of ['줄 수 제한은 없애 줘.', '줄 제한을 풀어 줘.', '줄 수 제한 해제']) {
    const t = E.reduce(base, { edit });
    E.apply(t, { rules: [['lines', 2]] }, [], '가\n나\n다', edit, '가\n나');
    assert.deepEqual(t.gaps, []);
    assert(!t.checks.some((v) => v.includes('두 줄')));
  }
  const edit = '세 줄로 바꿔 줘.';
  const changed = E.apply(E.reduce(base, { edit }), undefined, [], '가\n나\n다', edit, '가\n나');
  assert.deepEqual(changed.rules, [['lines', 3]]);
});

test('an unambiguous time edit retires the old value and keeps the weekday and location', () => {
  const goal = '사내 교육은 금요일 오후 3시, 장소는 본관 2층 회의실. 두 줄로 써 줘.';
  const edit = '시간만 오후 4시로 바꿔 줘.';
  const text = '금요일 오후 4시\n본관 2층 회의실';
  const first = E.apply(
    E.reduce(null, { goal, checks: ['금요일 오후 3시', '본관 2층 회의실'] }),
    undefined,
    [],
    text.replace('4시', '3시')
  );
  const t = E.reduce(first, { edit, checks: ['시간을 오후 4시로 수정'] });
  E.apply(t, { keep: [1, 2], rules: [], actions: [] }, [], text, edit, text.replace('4시', '3시'));
  assert(!t.checks.join().includes('3시'));
  assert.match(t.checks.join(), /금요일/);
  assert.match(t.checks.join(), /본관/);
  assert.equal(E.timeIssue(t, text), '');
  assert.equal(E.timeIssue(t, text.replace('오후 4시', '16:00')), '');
  assert(E.timeIssue(t, text.replace('4시', '3시')));
  assert(E.timeIssue(t, text.replace('4시', '4시 30분')));
  assert(!E.timeChange({ goal: '오후 3시부터 오후 5시까지', edits: [edit] }));
  assert(!E.timeChange({ goal, edits: ['오후 4시로 바꾸면 어떨까?'] }));
});

test('첫 메시지의 일정 변경은 기간과 구분하고 날짜와 시각을 함께 대조한다', () => {
  const goal = '교육을 월요일 오후 2시에서 수요일 오전 9시 30분으로 최종 변경했어.';
  const bad = '| 교육 | 월요일 오후 2시 ~ 수요일 오전 9시 30분 |\n| 자료 | 금요일 |';
  const t = E.reduce(null, { goal, checks: ['월요일 오후 2시부터 수요일 오전 9시 30분까지 교육'] });
  E.apply(t, undefined, [], bad);
  assert.match(t.gaps[0], /최종 일정/);
  assert(!t.checks.join().includes('부터'));
  assert.equal(E.prepare(t, bad), bad.replace(' ~ ', ' → '));
  assert.equal(E.timeIssue(t, E.prepare(t, bad)), '');
  for (const wrong of [
    '월요일 오후 2시',
    '월요일 오전 9시 30분',
    '수요일 09:00',
    '수요일 09:30 → 월요일 14:00',
    '월요일 14:00부터 수요일 09:30까지 진행',
    '월요일 오후 2시, 수요일 오전 9시 30분',
    '수요일 09:30 취소',
  ])
    assert(E.timeIssue(t, wrong), wrong);
  for (const ok of [
    '수요일 09:30',
    '수요일 오전 9시 반',
    '변경 전 월요일 14:00 / 변경 후 수요일 09:30',
    '기존 월요일 14:00, 최종 수요일 09:30',
  ])
    assert.equal(E.timeIssue(t, ok), '', ok);
});
test('실제 기간과 변경 제안, 복수 일정은 임의로 바꾸지 않는다', () => {
  for (const goal of [
    '오전 10시부터 오후 3시까지 진행한다.',
    '오전 10시에서 오후 3시로 변경할까?',
    '오전 10시에서 오후 3시로 변경하지 마.',
    '오전 10시에서 오후 3시로 변경을 검토 중.',
    '오전 10시에서 오후 3시로 변경. 오후 7시 행사도 안내.',
  ]) {
    assert.equal(E.scheduleChange({ goal }), undefined, goal);
  }
  const goal = '설명회는 화요일 오전 10시에서 목요일 오후 3시로 변경.';
  assert.equal(E.scheduleChange({ goal, edits: ['금요일로 바꿔 줘.'] }), undefined);
  assert(E.timeIssue({ goal, edits: ['장소만 수정해 줘.'] }, '화요일 오전 10시'));
  const canceled = { goal: '예약은 화요일 오전 10시 취소, 금요일 오전 10시로 확정했습니다.' };
  assert(E.timeIssue(canceled, '화요일 오전 10시'));
  assert.equal(E.timeIssue(canceled, '금요일 오전 10시'), '');
});

test('표 아래 한 줄은 표 자체에 적용하지 않고 잘못된 모델 규칙도 거절한다', () => {
  const doc = '| 항목 | 내용 |\n|---|---|\n| 금액 | 3만원 |\n\n동일한 조건';
  const t = E.reduce(null, { goal: '바뀐 내용을 표에 넣고 그대로인 조건은 표 아래에 한 줄로 따로 표시해 줘.' });
  E.apply(t, { rules: [['lines', 1]] }, [], doc);
  assert.deepEqual(t.gaps, []);
  assert.equal(E.ruleOf(['lines', 1], t), undefined);
  assert.match(E.problems(t.rules, doc + '\n추가 문장')[0], /표 아래.*2줄/);
  assert.match(E.problems(t.rules, doc.split('\n\n')[0])[0], /표 아래.*0줄/);
  assert.match(E.problems(t.rules, '본문 한 줄')[0], /표와/);
  const edit = '표 아래 설명은 두 줄로 바꿔 줘.';
  const next = E.apply(E.reduce(t, { edit }), null, [], doc + '\n추가 문장', edit, doc);
  assert.deepEqual(next.gaps, []);
  assert.equal(next.rules.filter((r) => r[0] === 'tableNote').length, 1);
});
test('표 위와 아래의 조건은 전체 문서 조건 및 변경 내역과 독립적으로 검사한다', () => {
  const doc = '제목\n| A | B |\n|---|---|\n| A | B |\n메모';
  const t = E.reduce(null, {
    goal: '전체는 다섯 줄로 써 줘. 표 위에 한 줄로 제목을, 표 아래에 두 자 이내로 설명을 써 줘.',
  });
  E.apply(
    t,
    {
      rules: [
        ['lines', 1],
        ['maxChars', 2],
      ],
    },
    [],
    doc
  );
  assert.deepEqual(t.gaps, []);
  assert(!E.problems(t.rules, doc).length);
  assert(E.problems(t.rules, doc + '\n추가').some((s) => s.includes('정확히 5줄')));
  assert(E.problems(t.rules, doc.replace('메모', '긴 메모')).some((s) => s.includes('표 아래')));
  const partial = E.reduce(null, { goal: '표 아래에는 공백 제외 2자 이내로 적어 줘. 제목은 한 줄로 써 줘.' });
  E.apply(
    partial,
    {
      rules: [
        ['lines', 1],
        ['maxChars', 2],
      ],
    },
    [],
    doc.replace('메모', '메 모')
  );
  assert.deepEqual(partial.gaps, []);
  assert.equal(E.ruleOf(['maxChars', 2], partial), undefined);
});

test('강조한 시각을 바로잡아도 나머지 메모와 조건은 보존한다', () => {
  const goal = '회의를 화요일 오전 9시에서 수요일 오후 2시로 변경했어.';
  const text = '**결정** · **화요일 오전 9시**부터 **수요일 오후 2시**까지';
  const t = E.reduce(null, { goal, checks: ['화요일 오전 9시부터 수요일 오후 2시까지, 다과 10개'] });
  E.apply(t, undefined, [], text);
  assert.equal(E.prepare(t, text), '**결정** · **화요일 오전 9시** → **수요일 오후 2시**');
  assert.match(t.checks[0], /다과 10개/);
  assert(!E.timeIssue(t, goal));
  assert(E.timeIssue(t, '화요일 오전 9시에서 수요일 오후 2시까지'));
});

const compile = (goal, rules = [], draft = '', checks = []) =>
  E.apply(E.reduce(null, { goal, checks }), { rules }, [], draft);
function revise(base, edit, previous, draft, plan = {}) {
  return E.apply(E.reduce(base, { edit }), plan, [], draft, edit, previous);
}

test('단어 교체 검사는 이전 값과 새 값을 모두 보존한다', () => {
  const goal = '제목마다 ‘봄’을 넣어 줘.';
  const edit = '‘봄’만 ‘가을’로 바꿔 줘.';
  const check = '‘봄’이 ‘가을’로 바뀌어야 한다';
  const base = compile(goal, [], '봄 산책');
  const t = E.reduce(base, {edit, checks: [check]});
  E.apply(t, null, [], '가을 산책', edit, '봄 산책');
  assert(t.checks.includes(check), t.checks);
});

test('자료·계산 재료·번역 원문·형식명은 문구나 순서 규칙으로 강제하지 않는다', () => {
  for (const [goal, draft, rules] of [
    [
      '주문 7건과 취소 2건이야. 순주문을 계산해 줘.',
      '5건',
      [
        ['has', '7건'],
        ['each', '취소'],
        ['order', '주문', '취소'],
      ],
    ],
    [
      '건물 주소와 소유자 열을 쓰는 CSV만 출력해 줘.',
      '주소,소유자\n서관,민지',
      [
        ['has', 'CSV'],
        ['each', '주소'],
      ],
    ],
    [
      '‘급행’을 프랑스어와 영어로 번역해서 그 순서대로 두 줄로 써 줘.',
      'express\nexpress',
      [
        ['has', '급행'],
        ['order', '프랑스어', '영어'],
      ],
    ],
    ['기차와 버스 운행 내역을 이용객이 많은 순서대로 정리해 줘.', '버스\n기차', [['order', '기차', '버스']]],
    [
      '교환은 가능해. 보상은 약속하지 마.',
      '교환이 가능합니다. 보상은 검토 중입니다.',
      [
        ['omit', '보상'],
        ['suffix', '.'],
      ],
    ],
  ]) {
    const t = compile(goal, rules, draft);
    assert.deepEqual(t.gaps, [], goal);
    assert(!t.rules.some(([op]) => op !== 'lines'), goal);
    const stale = { ...t, rules };
    const next = E.apply(E.reduce(stale, { decision: { label: '검수' } }), { rules }, [], draft);
    assert.deepEqual(next.gaps, [], goal);
    assert.deepEqual(stale.rules, rules);
  }
});

test('같은 문장 안의 포함·금지 표현과 정답을 감추라는 지시를 따로 읽는다', () => {
  const t = compile(
    '‘강’은 포함하고 ‘산’은 쓰지 마.',
    [
      ['omit', '강'],
      ['has', '산'],
    ],
    '넓은 강'
  );
  assert.deepEqual(t.gaps, []);
  assert.equal(E.problems(t.rules, '산').length, 2);
  const edited = revise(t, '‘산’도 포함해 줘.', '넓은 강', '산과 강');
  assert.deepEqual(edited.gaps, []);
  assert(E.problems(edited.rules, '강').length);
  const quiz = compile(
    '정답이 풍선인 문제를 내 줘. 정답을 직접 쓰지 말고 단서 두 줄만 보여 줘.',
    [
      ['has', '풍선'],
      ['omit', '풍선'],
    ],
    '둥글어\n바람을 넣어'
  );
  assert.deepEqual(quiz.gaps, []);
  assert(E.problems(quiz.rules, '풍선\n바람을 넣어').length);
  assert.deepEqual(compile('‘희망’을 영어로 번역해 줘. 제목을 포함해 줘.', [['has', '희망']], 'Hope').gaps, []);
});

test('각 항목의 표현과 한 줄 형식을 유지하면서 수량과 용어를 순차적으로 변경한다', () => {
  const first = '초록빛 봄 산책\n봄에는 초록빛';
  const second = first + '\n초록빛으로 물든 봄';
  const third = second.replaceAll('봄', '가을');
  const t = compile(
    '제목 후보를 두 개 써 줘. 두 제목 모두 ‘초록빛’과 ‘봄’을 포함해야 해. 제목 하나당 한 줄로 작성해 줘.',
    [
      ['lines', 1],
      ['order', '초록빛', '봄'],
    ],
    first,
    ['제목 후보 2개 작성', '각 제목은 한 줄로 작성', '두 제목 모두 ‘초록빛’과 ‘봄’을 포함한다.']
  );
  const more = revise(t, '제목 개수만 세 개로 늘려 줘.', first, second, { rules: [['lines', 1]], retired: [1, 2] });
  const final = revise(more, '‘봄’만 ‘가을’로 바꿔 줘.', second, third);
  for (const task of [t, more, final]) assert.deepEqual(task.gaps, []);
  assert(!final.checks.some((q) => /2개|두 제목/.test(q)));
  assert(final.checks.includes('각 제목은 한 줄로 작성'));
  assert(!final.checks.some((q) => /가을.*가을/.test(q)));
  assert(E.problems(final.rules, third.split('\n').slice(1).join('\n')).length);
  assert(E.problems(final.rules, third.replace('초록빛', '')).length);
  assert(E.problems(final.rules, third.replace('가을', '')).length);
  assert(E.problems(final.rules, third + ' 봄').length);
  const restored = compile(t.goal);
  restored.edits = [...final.edits];
  E.apply(
    restored,
    {
      rules: [
        ['has', '봄'],
        ['lines', 1],
      ],
    },
    [],
    third
  );
  assert.deepEqual(restored.gaps, []);
  assert(E.problems(restored.rules, third.replace('가을', '')).length);
});

test('개수는 구조가 분명한 목록에서만 세고 단어는 각 항목별로 대조한다', () => {
  const t = compile('표어 네 개를 제시해 줘.');
  const edit = '세 개만 남기고 각각 달빛이라는 말을 넣어 줘.';
  const draft = '1. 달빛 아래\n   함께 걸어요\n2. 달빛은 반짝여요\n3. 밝은 달빛을 보세요';
  const j = revise(t, edit, '', draft, {
    rules: [
      ['lines', 3],
      ['has', '표어'],
    ],
  });
  assert.deepEqual(j.gaps, []);
  assert(E.problems(j.rules, draft.replace('밝은 달빛', '달')).length);
  assert(E.problems(j.rules, draft + '\n4. 달빛을 기다려요').length);
  assert.deepEqual(E.problems(j.rules, '달빛을 따라 / 오늘의 달빛 / 달빛 향기'), []);
});

test('문서의 형식을 바꾸면 이전 표 조건은 폐기하고 개별 자료는 유지한다', () => {
  const table = '|명칭|인원|\n|---|---|\n|지부|2명|';
  const t = compile('참석자 수를 표로 정리해 줘.', [], table, ['참석자 수를 표 형식으로 정리한다', '지부는 2명이다']);
  const text = '지부 인원은 두 명입니다. 총원도 두 명입니다.';
  const j = revise(t, '표 대신 두 줄의 문장으로 바꿔 줘.', table, text, { keep: [1, 2], rules: [['has', '표']] });
  assert(!j.checks.join().includes('표 형식으로'));
  assert(j.checks.includes('지부는 2명이다'));
  assert(E.problems(j.rules, text).length);
  assert.deepEqual(E.problems(j.rules, E.prepare(j, text)), []);
});

test('직접 정한 새 이름은 재검사에도 유지하고 그 외 단어의 치환 제안은 거절한다', () => {
  const before = '아기 새 구름이가 날았다.\n구름이는 둥지를 찾았다.';
  const after = before.replaceAll('구름이', '파랑이');
  const t = compile('아기 새 구름이가 등장하는 짧은 글을 써 줘.', [], before, ['구름이가 등장한다']);
  const edit = '주인공 이름만 파랑이로 바꿔 줘.';
  const next = revise(t, edit, before, after, { replacement: ['아기 새', '파랑이'], rules: [['has', '구름이']] });
  assert.deepEqual(next.replacement, ['구름이', '파랑이']);
  assert.deepEqual(next.gaps, []);
  assert(!next.checks.join().includes('구름이'));
  assert(E.problems(next.rules, after + ' 구름이가 돌아왔다.').length);
  const restored = E.reduce(null, { goal: t.goal });
  restored.edits = [edit];
  E.apply(restored, { rules: [['has', '아기 새 구름이']] }, [], before);
  assert(restored.gaps.some((s) => s.includes('파랑이')));
  const different = revise(t, edit, before, '파랑이는 바다에서 놀았다.', { replacement: ['아기 새', '파랑이'] });
  assert.equal(different.replacement, undefined);
});

test('주인공 이름만 바꾸면 선택으로 바뀐 직전 장면과 조사, 줄바꿈까지 유지한다', () => {
  const goal = '들쥐 솔이가 들판을 여행하는 짧은 동화를 써 줘.';
  const first = '들쥐 솔이는 들판을 여행했다.\n솔이는 휘파람을 불었다.';
  const before = first.replace('여행했다', '누비며 노래했다');
  const edit = '앞에서 쓴 동화의 주인공 이름만 하늬로 바꿔 줘.';
  const base = compile(goal, [], before, ['들쥐 솔이가 들판을 여행한다.']);
  for (const draft of [
    first.replaceAll('솔이', '하늬'),
    goal.replace('솔이', '하늬') + '\n\n들쥐 하늬는 들판에서 놀았다.',
  ]) {
    const task = E.reduce(base, { edit, checks: ['이전 작업의 연장이다.', '새 이야기가 필요하다.'] });
    E.apply(task, { replacement: ['들판', '하늬'] }, [], draft, edit, before);
    assert.deepEqual(task.replacement, ['솔이', '하늬']);
    assert.equal(E.replacementText(before, task.replacement), '들쥐 하늬는 들판을 누비며 노래했다.\n하늬는 휘파람을 불었다.');
    assert(task.checks.every(s => !/솔이|연장|새 이야기/.test(s)));
    assert(task.checks.some(s => s.includes('하늬')));
    assert(!E.compatible(task, '하늬의 첫걸음을 묘사하는 새로운 장면 작성'));
    assert(E.compatible(task, '주인공 이름 변경 확인'));
    const kept = before.replaceAll('솔이', '하늬');
    assert(E.onlyNameParticlesChanged(task, kept, kept.replace('하늬는', '하늬가')));
    assert(!E.onlyNameParticlesChanged(task, kept, kept.replace('휘파람', '나팔')));
  }
  for (const draft of ['하늬가 자고 있었다.', '들쥐 하늬로봇이 외출했다.']) {
    assert.equal(revise(base, edit, before, draft).replacement, undefined);
  }
  const compound = before + ' 솔이별이 반짝였다.';
  assert.equal(revise(base, edit, compound, first.replaceAll('솔이','하늬')).replacement, undefined);
  assert.equal(revise(base, edit + ' 그리고 모험도 추가해 줘.', before, first.replaceAll('솔이','하늬')).replacement, undefined);
});

test('여러 줄의 첫마디와 끝마디는 각 위치에서 검증한다', () => {
  const t = compile('세 줄로 써 줘. 첫 줄은 아침엔, 둘째 줄은 저녁엔으로 시작하고 마지막 줄은 ‘안녕’으로 끝내 줘.');
  const text = '아침엔 걷고\n저녁엔 달리고\n이제 안녕';
  assert.deepEqual(E.problems(t.rules, text), []);
  for (const changed of [
    text.replace('아침엔', '오늘 아침엔'),
    text.replace('저녁엔', '밤엔'),
    text.replace('안녕', '안녕히'),
  ])
    assert(E.problems(t.rules, changed).length);
  const each = compile('각 줄은 ‘!’로 끝내 줘.');
  assert(E.problems(each.rules, '좋아.\n가자!').length);
  assert.deepEqual(E.problems(each.rules, '좋아!\n가자!'), []);
});

test('구분 기호와 각 표지의 기호를 요구사항에 맞게 확인한다', () => {
  const slash = compile('글자를 쉼표 대신 빗금으로 구분해 줘.');
  assert.deepEqual(E.problems(slash.rules, 'A/B/C'), []);
  assert(E.problems(slash.rules, 'A,B/C').length);
  assert(E.problems(slash.rules, 'A B C').length);
  const t = compile('두 개의 화살표 표지 문구를 작성해 줘.');
  assert.deepEqual(E.problems(t.rules, '→ 강의실\n← 사무실'), []);
  assert(E.problems(t.rules, '→ 강의실\n사무실').length);
  assert.deepEqual(compile('화살표의 뜻을 설명해 줘.').rules, []);
});

test('도착 시각과 날짜 변경 여부를 함께 확인하고 복잡한 경로나 일정은 건너뛴다', () => {
  const trip = { goal: '23시 42분에 출발해 28분을 걸었어. 도착 시각과 날짜가 바뀌는지 알려 줘.' };
  for (const answer of [
    '이튿날 00:10입니다.',
    '도착 시각은 0시 10분이고 날짜가 하루 바뀌었습니다.',
    '자정을 넘겨 오전 12시 10분에 도착해요.',
  ])
    assert.equal(E.timeIssue(trip, answer), '', answer);
  for (const answer of ['당일 00:10', '다음 날 00:01', '0시 10분', '0시 10분. 날짜는 바뀌지 않았어요.'])
    assert(E.timeIssue(trip, answer), answer);
  const day = { goal: '오후 2시 30분 출발해 1시간 15분 걸렸어. 도착 시간과 날짜 변경 여부를 알려 줘.' };
  assert.equal(E.timeIssue(day, '당일 15:45'), '');
  assert(E.timeIssue(day, '다음 날 15:45'));
  assert.equal(E.timeIssue({ goal: trip.goal + ' 경유 2회, 시차 있음.' }, '추가 확인'), '');
  assert.equal(
    E.evidenceTimeIssue('출발 시각이 23시 42분임', '출발 시각은 23시 42분이고, 도착 시각은 0시 10분입니다.'),
    ''
  );
});

test('편집 후 확인은 편집으로 분류하고 기존 편집 결과 점검은 읽기 전용으로 둔다', () => {
  for (const action of [
    '표로 바꾸고 검토',
    '정리한 뒤 확인하기',
    '내용을 수정한 후 검증',
    '다시 쓰고 검수하기',
    'Rewrite then review',
  ]) {
    assert.equal(E.operation(action, 'check'), 'edit', action);
    assert.equal(E.operation(action), 'edit', action);
  }
  for (const action of ['작성 결과 확인', '수정 내역 검토', '내용 반영 여부 점검']) {
    assert.equal(E.operation(action, 'edit'), 'check', action);
  }
});

test('한 줄에 하나씩 표기한 식별자는 앞자리 0과 마스킹 범위를 지킨다', () => {
  const goal = '식별자는 0008, 0142, 0101이야. 앞자리 0을 보존해 한 줄에 하나씩 식별자만 써 줘.';
  const t = compile(
    goal,
    [
      ['each', '0008'],
      ['lines', 1],
    ],
    '0008\n0142\n0101'
  );
  assert.deepEqual(t.gaps, []);
  for (const doc of ['8\n142\n101', '0008\n0142', '0008, 0142, 0101', '목록\n0008\n0142\n0101'])
    assert(E.problems(t.rules, doc).length);
  const mask = '코드 GH-54321과 JK-13579에서 끝 세 자리만 별표 세 개로 가려 줘. 코드만 한 줄에 하나씩 적어 줘.';
  const m = compile(
    mask,
    [
      ['has', 'GH-54321'],
      ['omit', 'JK-13579'],
    ],
    'GH-54***\nJK-13***'
  );
  assert.deepEqual(m.gaps, []);
  assert(!JSON.stringify(m.rules).includes('54321'));
  for (const doc of ['GH-54321\nJK-13***', 'GH-54***\nJK-13**', 'GH-54***\nJK-31***'])
    assert(E.problems(m.rules, doc).length);
});

test('사용자의 숫자 제한 변경을 우선하고 표기법과 원자료 개수를 고유명사·목록으로 해석하지 않는다', () => {
  const t = compile('숫자를 사용하지 마.', [], '1. 모두');
  assert(t.gaps.length);
  const next = revise(t, '숫자는 허용해 줘.', '모두', '1. 모두');
  assert.deepEqual(next.gaps, []);
  assert(revise(next, '숫자는 넣지 마.', '1. 모두', '2. 전부').gaps.length);
  assert.deepEqual(compile('후보 세 개 중 하나를 골라 줘.').rules, []);
  assert.deepEqual(compile('이름을 영어로 바꿔 줘.').rules, []);
});

test('한글 이름을 바꿀 때 받침 차이로 조사를 고쳐야 하면 기계적으로 치환하지 않는다', () => {
  assert.equal(E.replacementText('하늬는 하늬의 꿈을 꿨다.', ['하늬', '나래']), '나래는 나래의 꿈을 꿨다.');
  assert.equal(E.replacementText('지윤은 산에 올랐다.', ['지윤', '도현']), '도현은 산에 올랐다.');
  assert.equal(E.replacementText('하늬는 달린다.', ['하늬', '지윤']), undefined);
  assert.equal(E.replacementText('지윤은 달린다.', ['지윤', '하늬']), undefined);
  assert.equal(E.replacementText('A+A', ['A', 'B']), 'B+B');
  assert.equal(E.replacementText('그대로', undefined), undefined);
  const before = '지윤은 먼저 출발했다. 지윤이 문을 열었다.';
  const after = '하늬는 먼저 출발했다. 하늬가 문을 열었다.';
  const base = compile('지윤이 출발하는 글을 써 줘.');
  const t = revise(base, '이름만 하늬로 고쳐 줘.', before, after);
  assert.deepEqual(t.replacement, ['지윤', '하늬']);
  assert.deepEqual(t.gaps, []);
});

test('첫말 교체 뒤에도 위치와 행사별 인용 시각은 정확해야 한다', () => {
  const base = compile('첫 줄은 ‘바다’로 시작해 줘.');
  const changed = revise(base, '‘바다’를 ‘산호’로 바꿔 줘.', '바다 앞', '산호 앞');
  assert.deepEqual(changed.gaps, []);
  assert(E.problems(changed.rules, '앞 산호').length);
  const check = '출발 시각은 21:45';
  assert.equal(E.evidenceTimeIssue(check, '출발은 21:45, 도착은 22:30'), '');
  assert(E.evidenceTimeIssue(check, '출발은 22:30, 도착은 21:45'));
});

test('자료의 나열과 결과 순서를 구분하고 형식 변경 뒤 부분 길이와 해제한 상한을 재적용하지 않는다', () => {
  const inventory = compile(
    '재고는 사과, 오렌지, 참외야. 판매량이 많은 순서대로 정리해 줘.',
    [['order', '사과', '오렌지']],
    '오렌지, 사과, 참외'
  );
  assert.deepEqual(inventory.rules, []);
  const table = compile('표 아래 설명을 한 줄로 적어 줘.', [], '', ['표 아래 설명 한 줄']);
  const prose = revise(table, '표 대신 두 줄의 문장으로 작성해 줘.', '', '기록 A\n기록 B');
  assert.deepEqual(prose.gaps, []);
  assert(!prose.checks.some((q) => q.includes('표 아래')));
  const limited = compile('한글로 3자 이내로 써 줘.', [['maxChars', 3]], '맑음');
  const released = revise(limited, '글자 수 제한을 없애 줘.', '맑음', '오후부터 맑음', { rules: [['maxChars', 3]] });
  assert.deepEqual(released.gaps, []);
});

test('일부 이름만 바뀐 편집에서도 원문과 구조가 일치하면 빠진 이름을 모두 복원한다', () => {
  const before = '고양이 누리가 걷는다. 누리는 마당에 있다.';
  const t = compile('고양이 누리가 등장하는 동화를 써 줘.', [], before);
  const partial = revise(t, '이름만 미루로 고쳐 줘.', before, before.replace('누리', '미루'));
  assert.deepEqual(partial.replacement, ['누리', '미루']);
  assert.equal(E.replacementText(before, partial.replacement), '고양이 미루가 걷는다. 미루는 마당에 있다.');
  assert.equal(revise(t, '이름만 미루로 고쳐 줘.', before, '거리엔 미루가 있다. 누리는 뛴다.').replacement, undefined);
});

test('AI가 제시한 시작 순서가 원문 관계와 충돌하면 표시하지 않는다', () => {
  const [first, last] = ['한별', '봄이'];
  const task = compile(last + '는 ' + first + ' 다음이야. 순서를 보여 줘.');
  assert.equal(E.compatible?.(task, last + '부터 시작'), false);
  assert.equal(E.compatible?.(task, first + '부터 시작'), true);
});
test('요청한 CSV 외곽 코드 블록과 명시적인 마스킹 범위만 정리한다', () => {
  const raw = '상품,재고\n봉투,6';
  const t = compile('상품과 재고를 CSV만 줘.');
  assert.equal(E.prepare(t, '\x60\x60\x60csv\n' + raw + '\n\x60\x60\x60'), raw);
  const masked = compile(
    '식별자 FW-4356과 EV-2367의 마지막 세 자리만 별표 세 개로 가려 줘. 번호만 한 줄에 하나씩 써 줘.'
  );
  assert.equal(E.prepare(masked, 'FW-****\nEV-****'), 'FW-4***\nEV-2***');
});

test('모델의 단일 작업 튜플도 검증한 후보 번호를 보존한다',()=>{
 const modelPlan=E.decode(JSON.stringify({kind:'document',rules:[],actions:[1,'edit']}));
 assert.deepEqual(modelPlan.actions,[[1,'edit']]);
});

test('명시된 선후 관계의 역방향 제안은 형식과 무관하게 거절한다', () => {
  const [a, b] = ['첫팀', '푸른팀'];
  const task = compile(b + '은 ' + a + ' 다음이야. 순서를 보여 줘.');
  for (const join of [' 다음으로 ', ' → ', ' 다음에 ']) {
    assert.equal(E.compatible(task, [b, a].join(join)), false);
    assert.equal(E.compatible(task, [a, b].join(join)), true);
  }
  assert.equal(E.compatible(task, task.goal), true);
});

test('사용자가 고친 구성과 개수는 새 후보에도 적용한다', () => {
  const task = compile('제목 네 개 만들어 줘.');
  task.edits = ['그중 두 개만 남겨 줘.'];
  assert(!E.compatible(task, '제목 ' + 6 + '개 생성'));
  assert(E.compatible(task, '제목 ' + 2 + '개 다듬기'));
  const table = compile('자료를 표로 바꿔 줘.');
  table.edits = ['표 대신 문장으로 고쳐 줘.'];
  assert(!E.compatible(table, '자료 표 생성'));
  assert(!E.compatible(table, '두 항목을 표로 보여 주기'));
  assert(!E.compatible(table, '표 형식의 항목 수정'));
  assert(E.compatible(table, '표 형식에서 문장으로 바꾸기'));
  assert(E.compatible(table, '표를 문장으로 변환'));
  const story = compile('토끼 모아가 나오는 짧은 동화.');
  story.edits = ['주인공 이름만 토리로 바꿔 줘.'];
  assert(!E.compatible(story, '새로운 이야기 쓰기'));
  assert(!E.compatible(story, '모아의 후속편 만들기'));
  assert(E.compatible(story, '토리의 이름 확인'));
  assert(!E.compatible(compile('동물 OX 퀴즈 하나로 만들어 줘.'), '추가 질문 만들기'));
});

test('이미 정해진 퀴즈 유형과 이동 방향을 거스르는 제안을 거부한다', () => {
  const t = compile('하늘에 관한 OX 퀴즈 하나를 만들어 줘.');
  assert(!E.compatible(t, '색상을 묻는 질문'));
  assert(E.compatible(t, '색상이 맞는지 OX로 묻기'));
  const route = compile('복도까지 간 뒤 왼쪽 대기실로 들어가. 표지 문구를 써 줘.');
  assert(!E.compatible(route, '복도에서 오른쪽으로 이동'));
  assert(E.compatible(route, '복도에서 왼쪽으로 이동'));
});

test('단일 퀴즈의 문제 번호와 문항 수를 풀이 분량과 구별한다', () => {
  const t = compile('초등학생용 OX 퀴즈 하나로 만들어 줘.');
  for (const q of ['OX 퀴즈 문제 2 생성', '세 번째 문제 만들기', '2번 문제 작성', '다음 문제 추가', '두 문항으로 늘리기'])
    assert.equal(E.compatible(t, q), false, q);
  for (const q of ['문제 1 수정', '문제 2줄로 다듬기', '해설 두 문장으로 작성', '정답 확인'])
    assert.equal(E.compatible(t, q), true, q);
  t.edits = ['문제를 두 개로 늘려 줘.'];
  assert(E.compatible(t, '문제 2 생성'));
});

test('경로 표지의 단일 지점 이름과 좌우 방향은 함께 보존한다', () => {
  const t = compile('역에서 왼쪽 통로를 지나 오른쪽 출구로 가는 표지를 써 줘.');
  assert(!E.compatible(t, '오른쪽 통로를 이용하기'));
  assert(E.compatible(t, '오른쪽 출구까지 안내'));
  const both = compile('왼쪽 통로와 오른쪽 통로를 비교해 줘.');
  assert(E.compatible(both, '오른쪽 통로 안내'));
});

test('모든 단계에 시간이 있으면 중복 번호로 검산이 생략되지 않는다', () => {
  const task = compile('50분짜리 워크숍 수업안을 짜 줘.');
  const text = '1. 설명 (15분)\n2. 준비 (10분)\n2. 실습 (20분)\n3. 평가 (15분)';
  assert.match(E.timeIssue(task, text), /60분/);
  assert.match(E.timeIssue(task, text.replace('20분', '10분')), /번호/);
});

test('모델이 종명을 고치거나 지난 초안을 덧붙여도 이름만 직전 본문에서 바꾼다', () => {
  const goal='해달 여울이가 섬을 찾는 짧은 동화를 써 줘.';
  const edit='이전 동화의 주인공 이름만 모래로 바꿔 줘.';
  const first='해달 여울이는 바다를 건넜다.';
  const previous='해달 여울이는 작은 섬에서 친구를 만났다.\n여울이가 조개를 건넸다.';
  const expected=previous.replaceAll('여울이','모래');
  const t=compile(goal,[],first,['해달 여울이가 섬을 찾아야 한다.']);
  for(const bad of [first+'\n\n'+previous, previous.replace('해달','모래'), previous.replace('해달','모래').replace('여울이가','모래가')]){
    const changed=revise(t,edit,previous,bad,{replacement:['해달','모래']});
    assert.deepEqual(changed.replacement,['여울이','모래']);
    assert.equal(E.replacementText(previous,changed.replacement),expected);
    assert.deepEqual(E.problems(changed.rules,expected),[]);
    assert(E.problems(changed.rules,bad).length>0);
  }
});

test('주인공 둘이나 다른 이름이 붙은 직전본은 이름 추정을 보류한다', async () => {
  const goal='토끼 미리와 여우 나루가 함께 나오는 동화를 써 줘.';
  const edit='주인공 이름만 소리로 바꿔 줘.';
  const previous='여우 나루가 강으로 갔다. 토끼 미리가 따라갔다.';
  const draft=previous.replaceAll('나루','소리');
  assert.equal(revise(compile(goal,[],previous),edit,previous,draft).replacement,undefined);
  assert.equal(E.storyRename('여우 나루가 떠나는 이야기.',edit,'여우 모모가 떠났다.'),null);
  assert.equal(E.storyRename('여우 나루가 떠나는 이야기.',edit,'여우 나루가 소리와 떠났다.'),null);
  const vm=require('node:vm'), fs=require('node:fs');
  const ui=vm.createContext({});
  for(const f of ['turns','task-engine','office','grounding','artifacts','guidance','quality'])
    vm.runInContext(fs.readFileSync('ui/'+f+'.js','utf8'),ui);
  const entries=[{prompt:goal,reply:previous,criteria:[]},{prompt:edit,reply:draft,criteria:[],continuesTask:true}];
  const ctx=ui.reviewContext({entries});
  assert.match(ui.reviewIssue(ctx,draft),/주인공/);
  const result=await ui.evaluateReview(ctx,draft,{local:true,request:async()=>assert.fail('모호한 주인공을 모델이 추정함')});
  assert.equal(result.ok,false);
  assert.match(result.reason,/주인공/);
});

test('범위의 끝 시각에 줄여 쓴 오전·오후를 이어서 대조한다', () => {
  for (const [check, right, wrong] of [
    ['회의 시간은 오후 2시부터 4시까지', '회의는 오후 2시부터 오후 4시까지 진행합니다.', '회의는 오후 2시부터 오후 5시까지 진행합니다.'],
    ['회의 시간은 오후 2시부터 오후 4시까지', '회의는 오후 2시부터 4시까지 진행합니다.', '회의는 오후 3시부터 4시까지 진행합니다.'],
    ['교육 시간은 오전 10시~12시', '교육은 오전 10시부터 오후 12시까지입니다.', '교육은 오전 10시부터 오후 1시까지입니다.'],
  ]) {
    assert.equal(E.evidenceTimeIssue(check, right), '', check);
    assert.notEqual(E.evidenceTimeIssue(check, wrong), '', check);
  }
});
