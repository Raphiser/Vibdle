'use strict';

// Each rule is measured with ordinary wording that no rule was written for.
// A new exception belongs here first, on both the "save" and "block" side.
const test = require('node:test');
const assert = require('node:assert/strict');
const { issue, review } = require('./helpers.cjs');
const { checkGoal } = require('./goal-checks.cjs');

async function table(name, save, block) {
  const errors = [];
  for (const [goal, draft, options] of save) {
    const result = await review(goal, draft, options);
    if (!result.ok || result.draft !== draft) errors.push('막힘: ' + goal.slice(-50) + ' → ' + JSON.stringify(draft.slice(0, 80)) + ' · ' + result.reason);
  }
  for (const [goal, draft, options] of block)
    if (!issue(goal, draft, options?.edits, options?.extra)) errors.push('놓침: ' + goal.slice(-50) + ' → ' + JSON.stringify(draft.slice(0, 80)));
  assert.deepEqual(errors, [], name);
}

test('이야기 규칙은 이야기 자체를 써 달라는 요청에만 적용한다', () => table('동화', [
  ['음운 동화 규칙을 정리해 줘.', '자음이 이웃한 소리를 닮는 현상입니다.\nAssimilation makes one sound similar to another.'],
  ['이민자의 문화 동화 정책을 요약해 줘.', '정착 지원이 중심입니다.\nThe program offers language and job training.'],
  ['아동화 신상품 소개 문구를 써 줘.', '가볍고 편한 신발입니다.\nMade for kids who love to run.'],
  ['공장 반자동화 설비 소개 자료를 써 줘.', '설비를 소개합니다.\nRun the daily line with fewer steps.'],
  ['동화 구연 강사 모집 공고를 써 줘.', '강사를 모집합니다.\nWe are looking for a storytelling teacher.'],
  ['동화책 반납 안내 문자를 써 줘.', '책을 반납해 주세요.\nPlease return the book by Friday.'],
  ['그림책 작가 인터뷰 질문을 써 줘.', '작품을 어떻게 시작하셨나요?\nWhat inspired your first book?'],
], ['동화', '전래동화', '전래 동화', '창작동화', '구연동화', '잠자리 동화', '세계동화', '성장동화', '환경동화책', '그림책', '우화', '옛날이야기']
  .map(kind => ['토끼가 나오는 ' + kind + '를 써 줘.', '토끼가 걸었어요.\nThe rabbit walked along the river.'])));

const rabbit = '토끼가 숲에서 친구를 만났어요. 둘은 함께 당근을 심었어요.';
const deer = '밤마다 초롱을 켜는 사슴 동화를 써 줘.';
test('반복 설정과 파손 사실은 저장을 막지 않고 검토 모델에 확인을 맡긴다', async () => {
  const damage = '상담원이 상품 파손에 사과하고 사진을 요청하는 대화 예시를 써 줘.';
  const talk = text => '고객: ' + text + '\n상담원: 죄송합니다. 사진을 보내 주세요.';
  await table('반복·파손', [
    ...['밤마다 잠을 안 자는 아이를 위한', '저녁마다 아이와 같이 읽기 좋은', '밤마다 낭독할 짧은', '아이가 밤마다 무서워해. 용기를 주는', '저녁마다 오디오로 틀어 줄']
      .map(when => [when + ' 토끼 동화를 써 줘.', rabbit]),
    ...['어둠이 내리면 사슴은 초롱을 켰어요.', '사슴은 밤만 되면 초롱을 켰어요.', '밤이면 밤마다 사슴은 초롱을 켰어요.', '캄캄해지면 사슴은 늘 초롱을 켰어요.'].map(text => [deer, text]),
    ...['컵이 산산조각 났어요.', '액정이 나갔어요.', '접시가 두 동강 났어요.', '유리에 실금이 있어요.', '스크래치가 심해요.', '다리가 휘어 있어요.'].map(text => [damage, talk('문제가 있어요. ' + text)]),
  ], []);
  // The reviewer is told what to look for, and its answer decides.
  for (const [goal, draft, word] of [[deer, '오늘 밤 사슴이 초롱을 켰어요.', /반복되는 행동이라면/], [damage, talk('받은 상품에 문제가 있어요.'), /구체적인 파손 사실/]]) {
    for (const local of [true, false]) {
      const prompts = [];
      await review(goal, draft, { local, reply: (prompt, pass) => { prompts.push(prompt); return pass; } });
      assert.match(prompts[0], word);
    }
    const failed = await review(goal, draft, { reply: () => '{"status":"FAIL","reason":"설정이 빠졌어요."}' });
    assert.equal(failed.ok, false);
  }
});

const end = '물은 얼면 고체가 된다.\n\n정답: O\n해설: 얼음은 모양을 유지하는 고체야.';
const quiz = '과학 OX 퀴즈 하나를 써 줘. 정답과 해설은 맨 아래로.';
test('OX 답하는 방법과 정답 노출을 구분한다', () => table('OX',
  ['맞으면 O, 틀리면 X로 답해 보세요.', 'O 또는 X로 답하세요.', '맞다고 생각하면 O, 아니면 X에 동그라미 하세요.', 'O(맞다) / X(틀리다)', '문장을 읽고 O인지 X인지 맞혀 보세요.', '정답은 아래에 있어요.']
    .map(guide => [quiz, guide + '\n' + end]),
  ['된다. [O]', '된다. → O', '된다. (정답 O)', '된다. (정답: O)', '된다. O', '된다. (맞음)', '된다. (참)'].map(text => [quiz, end.replace('된다.', text)])));

const fox = '여우 그림책을 세 장면으로 구상해 줘.';
const S = [['출발', '여우가 떠난다.'], ['만남', '곰을 만난다.'], ['귀가', '집에 돌아온다.']];
const nth = ['첫', '두', '세'], named = ['하나', '둘', '셋'];
const forms = {
  '굵은 장면 번호': (s, i) => '**장면 ' + (i + 1) + ': ' + s[0] + '**\n' + s[1],
  '번호 목록': (s, i) => i + 1 + '. ' + s[0] + ' - ' + s[1],
  '제목줄 장면 번호': (s, i) => '### 장면 ' + (i + 1) + '\n' + s[1],
  '첫 번째 장면': (s, i) => nth[i] + ' 번째 장면: ' + s[1],
  '1장면': (s, i) => '## ' + (i + 1) + '장면 ' + s[0] + '\n' + s[1],
  '장면 하나': (s, i) => '장면 ' + named[i] + '\n' + s[1],
  '제목줄만': s => '### ' + s[0] + '\n' + s[1],
  '굵은 제목': s => '**' + s[0] + '**\n' + s[1],
  '글머리표 장면': (s, i) => '- 장면 ' + (i + 1) + ': ' + s[1],
  '굵은 말머리': s => '**' + s[0] + '**: ' + s[1],
  '대괄호 제목': s => '[' + s[0] + ']\n' + s[1],
};
const join = (form, n) => S.slice(0, n).map(form).join('\n\n');
const extras = { '맺음말': '\n\n아이와 함께 천천히 읽어 보세요.', '제목 있는 안내': '\n\n**읽어 줄 때**\n목소리를 바꿔 보세요.', '준비물': '\n\n준비물\n1. 색연필\n2. 종이', '연령': '\n\n권장 연령 3세 이상.' };
test('장면 수는 표기 방식과 덧붙인 안내에 상관없이 센다', async () => {
  const sheet = n => '| 장면 | 내용 |\n|---|---|\n' + S.slice(0, n).map((s, i) => '| ' + (i + 1) + ' | ' + s[1] + ' |').join('\n');
  const save = [[fox, sheet(3), { line: 'L3' }], [fox, '# 여우의 하루\n\n' + join(forms['제목줄 장면 번호'], 3), { line: 'L3' }], [fox, S.map(s => s[1]).join('\n\n')]];
  const block = [[fox, sheet(2)]];
  for (const form of Object.values(forms)) for (const extra of ['', ...Object.values(extras)]) {
    save.push([fox, join(form, 3) + extra]);
    block.push([fox, join(form, 2) + extra]);
  }
  await table('장면 수', save, block);
  // Plain paragraphs cannot be counted reliably, so the reviewer is asked.
  const prompts = [];
  await review(fox, S.slice(0, 2).map(s => s[1]).join('\n\n'), { reply: (prompt, pass) => { prompts.push(prompt); return pass; } });
  assert.match(prompts[0], /3개 장면/);
});

test('재검사 도구는 맺음말의 숫자나 “세상”을 장면 수로 세지 않는다', () => {
  const missing = text => checkGoal({ prompt: fox, required: ['3|세'] }, text).missing.length;
  for (const [name, form] of Object.entries(forms)) {
    assert.equal(missing(join(form, 3)), 0, name);
    for (const extra of Object.values(extras)) assert.equal(missing(join(form, 2) + extra), 1, name + extra);
  }
  assert.equal(missing(join(forms['굵은 제목'], 2) + '\n\n세상은 넓어요. 사과 3개를 먹었어요.'), 1);
});

const fruit = '과일 판매량을 많은 순으로 정리하고 공동 순위를 표시해 줘. 사과 12개, 배 10개, 귤 5개.';
test('순위를 다르게 적어도 항목과 순위를 짝짓는다', () => {
  const forms = [
    (a, b) => '1위는 ' + a + '개, 2위는 ' + b + '개, 3위는 귤 5개입니다.', (a, b) => '1등 ' + a + '개, 2등 ' + b + '개, 3등 귤 5개',
    (a, b) => '1위: ' + a.replace(' ', '(') + '개), 2위: ' + b.replace(' ', '(') + '개), 3위: 귤(5개)',
    (a, b) => a.replace(' ', '(') + '개) > ' + b.replace(' ', '(') + '개) > 귤(5개)',
  ];
  return table('순위', forms.map(form => [fruit, form('사과 12', '배 10')]), forms.map(form => [fruit, form('배 10', '사과 12')]));
});

const rota = (talk, next, rest) => '| 시간 | 활동 | 소요 시간 |\n|---|---|---|\n| 09:00 | 발표 | ' + talk + '분 |\n| ' + next + ' | 질의응답 | ' + rest + '분 |';
test('반복 활동의 시간은 표현이 달라도 횟수를 곱한다', () => {
  const goals = ['발표 20분씩 2번', '발표는 20분씩 2회', '20분짜리 발표 2개', '발표 2회(각 20분)', '발표 2회 각 20분', '발표 20분 × 2회', '발표 20분씩 두 차례', '발표 두 번 20분씩']
    .map(text => '9시부터 10시까지 진행표를 만들어 줘. ' + text + ', 나머지는 질의응답이야.');
  return table('반복 시간', goals.map(goal => [goal, rota(40, '09:40', 20), { line: 'L3' }]), goals.map(goal => [goal, rota(30, '09:30', 30)]));
});

const venue = '독서 모임 초대장을 써 줘. 장소는 아직 정해지지 않았어.';
const contact = '독서 모임에 초대합니다. 장소는 미정입니다. 아래 연락처로 연락 주세요.\n';
test('연락처는 구분 기호가 달라도 같은 번호로 비교한다', () => table('연락처',
  ['031)123-4567', '+82-10-1234-5678', '010.1234.5678', '01012345678', '1588 1234', '070-1234-5678', 'club@example.com'].map(p => [venue, contact + p, { extra: { source: '연락처 ' + p } }]),
  ['031)123-9999', '010.9999.5678', '1588 9999', 'fake@example.com'].map(p => [venue, contact + p, { extra: { source: '연락처 031)123-4567, 010.1234.5678, 1588 1234, club@example.com' } }])));

const era = '조선 시대 책의 전시 캡션을 써 줘. 제작 연대는 추정하지 마.';
test('준 시대는 받아들이고 추정한 시대는 막는다', () => table('시대',
  ['조선시대의 책입니다. 표지가 낡았습니다.', '이 책은 조선 시대 것으로 전합니다.', '조선의 책입니다. 현대의 관람객도 읽을 수 있습니다.'].map(text => [era, text]),
  ['조선 중기의 책입니다.', '조선 말의 책입니다.', '약 200년 전 책입니다.', '19세기에 펴낸 책입니다.', '근대의 책입니다.', '일제강점기에 만든 책입니다.'].map(text => [era, text])));

test('언어 이름을 빼 달라는 말을 여러 표현으로 알아듣는다', () => {
  const ask = '‘문을 열어 주세요’를 영어와 스페인어로 번역해. ', labels = 'English: Please open the door.\nSpanish: Abra la puerta, por favor.';
  return table('언어명',
    ['언어 이름도 같이 써 줘.', '언어 이름은 빼지 말아 줘.', '언어 이름은 지우지 마.', '언어명을 앞에 붙여 줘.', '언어명은 빠뜨리지 마.', '언어명은 쓰고 번호는 쓰지 마.'].map(text => [ask + text, labels]),
    ['언어 이름은 안 써도 돼.', '언어 이름은 필요 없어.', '언어명 빼줘.', '언어 표시는 하지 마.', '어느 언어인지는 쓰지 마.', '언어 이름 없이 번역문만 줘.', '언어명은 안 적어도 괜찮아.', '언어 이름 같은 건 달지 마.', '언어 이름은 넣을 필요 없어.'].map(text => [ask + text, labels]));
});
