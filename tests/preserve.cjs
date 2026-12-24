'use strict';

// Documents the user must be able to keep, paired with real mistakes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { UI, live, issue, review, received } = require('./helpers.cjs');

const untouched = (goal, draft) => assert.equal(received(goal, draft), draft, goal);
async function saved(goal, draft, options) {
  assert.equal(issue(goal, draft, options?.edits, options?.extra), '', goal + ' → ' + draft);
  const result = await review(goal, draft, options);
  assert.equal(result.ok, true, goal + ' → ' + result.reason);
  assert.equal(result.draft, draft, goal);
}
const blocked = (goal, draft, pattern = /./, edits, extra) =>
  assert.match(issue(goal, draft, edits, extra), pattern, goal + ' → ' + draft);
// A guess about meaning is a warning. It never stops a save by itself.
const doubted = (goal, draft, pattern, edits, extra) => {
  assert.equal(issue(goal, draft, edits, extra), '', goal + ' → ' + draft);
  assert.match(UI.reviewDoubt(live(goal, edits, extra), draft), pattern, goal + ' → ' + draft);
};

test('검토 결과나 수정 내역이라는 절이 있어도 뒤쪽 본문을 지우지 않는다', () => {
  untouched('신규 협력사 선정 보고서를 써 줘.', '# 신규 협력사 선정 보고서\n\n## 개요\n협력사 후보를 비교했습니다.\n\n## 검토 결과\n두 후보 모두 기본 조건을 충족했습니다. 납기 대응은 가나상사가 더 안정적입니다.\n\n## 다음 단계\n- 계약 조건 협의\n- 시범 거래 진행');
  untouched('신규 협력사 선정 보고서를 써 줘.', '# 선정 보고서\n\n협력사 후보를 비교했습니다.\n\n## 검토 결과\n두 후보 모두 사용자 요청 조건을 충족했습니다.\n\n| 후보 | 납기 |\n|---|---|\n| 가나상사 | 3일 |');
  untouched('사내 규정 개정 안내문을 써 줘.', '**사내 규정 개정 안내**\n\n규정이 일부 바뀌었습니다.\n\n**수정 내역**\n- 휴가 신청 절차를 간단하게 바꾸는 조건을 추가했습니다.\n- 서식을 하나로 합쳤습니다.\n\n궁금한 점은 인사팀에 문의해 주세요.');
  untouched('협력사 비교 자료를 써 줘.', '후보 두 곳을 비교했습니다.\n\n## 검토 결과\n가나상사는 납기 조건을 충족했습니다.');
  // The model's own review of the request is still removed.
  const body = '행사를 안내합니다. 자세한 내용은 본문을 확인해 주세요.';
  assert.equal(received('행사 안내문을 써 줘.', body + '\n\n---\n**검토 결과**\n- 사용자 요청의 조건을 모두 충족합니다.\n- 원문과 일치합니다.'), body);
});

test('안내문과 메일을 계산식이나 표 하나로 바꾸지 않는다', () => {
  untouched('성인 3명, 어린이 2명이 참가하고 참가비는 1인당 15,000원이야. 총액을 넣은 참가 안내문을 써 줘.', '**참가 안내**\n\n안녕하세요. 이번 행사에 성인 3명, 어린이 2명이 참가합니다.\n\n- 1인당 참가비: 15,000원\n- 총액: 75,000원\n\n감사합니다.');
  untouched('월요일 민지, 화요일 준호가 맡는 청소 당번표를 알리는 메일을 써 줘.', '제목: 청소 당번 안내\n\n안녕하세요. 이번 주 청소 당번을 알려 드립니다.\n\n- 월요일: 민지\n- 화요일: 준호\n\n협조해 주셔서 감사합니다.');
  untouched('견적서 확인은 3일, 발주는 5일이야. 담당자는 자료에 없어. 작업표를 넣은 안내 메일을 써 줘.', '제목: 일정 안내\n\n안녕하세요. 견적서 확인은 3일, 발주는 5일입니다. 담당자는 자료에 없습니다.');
  // The bare calculation is still completed.
  assert.match(received('성인 3명, 어린이 2명이고 1인당 15,000원이야. 총액을 계산해 줘.', '총액은 70,000원입니다.'), /= 75000원/);
});

test('본문을 다듬을 때 제목과 인물 이름을 해치지 않는다', () => {
  untouched('동물 친구들이 나오는 동화를 써 줘. 주인공 이름은 하니야.', '하니의 숲속 소풍\n\n하니는 아침 일찍 숲으로 갔어요. 토끼와 다람쥐가 하니를 반겨 주었어요.');
  const mail = received('초대장에는 2시, 포스터에는 3시로 적혀 있어. 어느 쪽인지 확인하는 문의 메일을 써 줘.', '제목: 행사 시각 문의\n\n안녕하세요.\n행사 시각을 확인하고 싶습니다.');
  assert.ok(mail.startsWith('제목: 행사 시각 문의\n'), mail);
});

test('기간의 시작일과 끝나는 날을 모두 대조한다', async () => {
  const goal = '건강 검진 안내문을 써 줘. 기간은 3월 2일부터 3월 20일까지고 장소는 한빛병원이야.';
  const draft = when => '건강 검진 안내\n\n기간: ' + when + '\n장소: 한빛병원';
  for (const when of ['3월 2일부터 3월 20일까지', '3월 2일 ~ 3월 20일', '3월 2일~3월 20일', '3월 2일부터 20일까지', '3월 2일(월)부터 3월 20일(금)까지'])
    await saved(goal, draft(when));
  for (const when of ['3월 5일부터 3월 20일까지', '4월 2일부터 3월 20일까지', '3월 2일부터 3월 25일까지', '3월 2일부터 25일까지', '3월 5일~3월 20일'])
    blocked(goal, draft(when), /날짜/);
  const holiday = '우리 가게는 11월 3일부터 5일까지 쉬어. 휴무 안내 문자를 써 줘.';
  for (const when of ['11월 3일부터 5일까지', '11월 3일부터 11월 5일까지', '11월 3일~5일']) await saved(holiday, when + ' 쉽니다.');
  blocked(holiday, '11월 3일부터 11월 6일까지 쉽니다.', /날짜/);
  await saved('12월 31일부터 1월 2일까지 휴무라고 안내 문자를 써 줘.', '12월 31일부터 1월 2일까지 쉽니다.');
});

test('같은 날짜와 시각을 다르게 적어도 저장한다', async () => {
  for (const [when, written] of [['12/24(목) 14:00', '12월 24일 목요일 오후 2시'], ['2026-12-24 14:00', '12월 24일 오후 2시'], ['2026.12.24. 14:00', '12월 24일 오후 2시'], ['12월 24일 14시 30분', '12월 24일 오후 2시 30분']]) {
    const goal = '회의는 ' + when + '이야. 회의 안내문을 써 줘.';
    await saved(goal, '회의 안내\n\n' + written + '에 회의를 엽니다.');
    blocked(goal, '회의 안내\n\n' + written.replace('24일', '25일') + '에 회의를 엽니다.', /날짜/);
    blocked(goal, '회의 안내\n\n' + written.replace('오후 2시', '오후 3시') + '에 회의를 엽니다.', /시각/);
  }
  await saved('이틀 안에 답을 달라고 메일을 써 줘.', '제목: 회신 요청\n\n2일 이내에 회신해 주세요.');
  blocked('이틀 안에 답을 달라고 메일을 써 줘.', '제목: 회신 요청\n\n3일 이내에 회신해 주세요.', /소요/);
  await saved('택배는 평일 2~3일 걸린다고 고객 안내 문구를 써 줘.', '평일 기준 2~3일 걸립니다.');
});

test('원문의 수를 더하거나 뺀 값은 지어낸 수치가 아니다', async () => {
  for (const [goal, right, wrong] of [
    ['지난달 매출은 300만 원이고 이번 달은 360만 원이야. 짧은 매출 보고를 써 줘.', '이번 달 매출은 360만 원입니다. 지난달 300만 원보다 60만 원(20%) 증가했습니다.', '이번 달 매출은 360만 원입니다. 지난달 300만 원보다 70만 원(20%) 증가했습니다.'],
    ['개발팀 12명, 영업팀 8명이 참석해. 워크숍 안내문을 써 줘.', '개발팀 12명, 영업팀 8명 등 총 20명이 참석합니다.', '개발팀 12명, 영업팀 8명 등 총 25명이 참석합니다.'],
    ['상품이 3개 중 1개만 왔다고 판매자에게 문의하는 메일을 써 줘.', '주문한 3개 중 1개만 도착했습니다. 나머지 2개의 배송을 확인해 주세요.', '주문한 3개 중 1개만 도착했습니다. 나머지 4개의 배송을 확인해 주세요.'],
    ['예산 50만 원 중 32만 원을 썼다고 보고서를 써 줘.', '예산 50만 원 중 32만 원을 썼습니다. 남은 예산은 18만 원입니다.', '예산 50만 원 중 32만 원을 썼습니다. 남은 예산은 28만 원입니다.'],
    ['설문 응답 120건을 정리한 결과, 만족 90건, 불만족 30건이야. 요약해 줘.', '응답 120건 중 만족은 90건으로 75%입니다.', '응답 120건 중 만족은 90건으로 85%입니다.'],
    ['참가비는 1만 5천원이야. 안내문을 써 줘.', '참가비는 15,000원입니다.', '참가비는 5,000원입니다.'],
    ['직원 4명과 인턴 2명의 점심값이 각각 9,000원이야. 합계를 넣은 정산 요청 메일을 써 줘.', '직원 4명과 인턴 2명의 점심값은 각각 9,000원이고 합계는 54,000원입니다.', '직원 4명과 인턴 2명의 점심값은 각각 9,000원이고 합계는 45,000원입니다.'],
  ]) { await saved(goal, right); blocked(goal, wrong); }
  // Without wording that signals a calculation, a coincidence is not proof.
  doubted('개발팀 12명, 영업팀 8명이 참석해. 워크숍 안내문을 써 줘.', '디자인팀 20명이 참석합니다.', /20명/);
});

test('자연스러운 표현과 형식을 저장 오류로 보지 않는다', async () => {
  for (const [goal, draft, line] of [
    ['엑셀 단축키를 신입 사원용으로 정리해 줘.', 'Excel에서 저장은 Ctrl+S입니다.'],
    ['Notion 사용법을 신입 사원용으로 정리해 줘.', 'Notion에서 페이지를 만듭니다. Template을 고르면 편합니다.'],
    ['정원이 40명인데 모집 안내문을 써 줘.', '모집 안내\n\n정원은 40명입니다.'],
    ['비가 와서 행사를 취소한다고 안내문을 써 줘.', '행사 취소 안내\n\n우천으로 인해 행사를 취소합니다.'],
    ['회의 내용을 정리하고 마지막에 한 줄로 요약해 줘. 예산과 일정을 논의했어.', '- 예산 논의\n- 일정 논의\n\n요약: 예산과 일정을 논의했습니다.'],
    ['쉼표로 구분된 데이터를 표로 바꿔 줘. 사과,3 배,5', '| 과일 | 수량 |\n|---|---|\n| 사과 | 3 |\n| 배 | 5 |', 'L3'],
    ['근무표 변경 안내 문자를 써 줘.', '안녕하세요. 근무표가 변경되었습니다. 확인 부탁드립니다.'],
    ['면접 예상 질문 3개와 답변 요령을 써 줘.', '1. 지원 동기는 무엇인가요?\n- 경험을 구체적으로 말하세요.\n2. 강점은 무엇인가요?\n- 사례를 드세요.\n3. 갈등을 어떻게 풀었나요?\n- 결과를 함께 말하세요.'],
    ['전화 01012345678을 넣어 명함 문구를 써 줘.', '전화 010-1234-5678'],
  ]) await saved(goal, draft, { line });
  blocked('전화 01012345678을 넣어 명함 문구를 써 줘.', '전화 010-1234-9999', /연락처/);
  blocked('행사 안내문을 써 줘.', '행사 주문을preferred 진행합니다.', /영어/);
  assert.equal(issue('git 사용법을 정리해 줘.', '변경을 commit하고 결과를 push합니다.'), '');
  doubted('행사 안내문을 써 줘.', '행사를 cancel합니다. 자세한 내용은 확인해 주세요.', /영어/);
  blocked('팀별 근무표를 만들어 줘. 월요일은 민지, 화요일은 준호.', '월요일은 민지, 화요일은 준호입니다.', /표/);
});

test('출발 시각에 이동 시간을 더한 도착 시각은 근거가 있다', async () => {
  const goal = '버스가 15시 40분에 출발하고 50분 걸려. 도착 시각을 넣은 안내 메일을 써 줘.';
  const mail = at => '제목: 버스 도착 안내\n\n안녕하세요. 버스는 15시 40분에 출발해 ' + at + '에 도착합니다.';
  await saved(goal, mail('16시 30분'));
  untouched(goal, mail('16시 30분'));
  blocked(goal, mail('16시 20분'), /16:30/);
});

test('자모가 나뉜 원문도 같은 글자로 대조한다', async () => {
  for (const [goal, source, draft, line] of [
    ['첨부한 자료를 두 문장으로 요약해 줘.', '회의는 오전 10시에 시작합니다. 담당자는 박지훈입니다.', '담당자는 박지훈입니다. 회의는 오전 10시에 시작합니다.'],
    ['첨부 내용으로 공지문을 써 줘.', '점검일은 12월 30일 화요일입니다. 장소는 본관 2층입니다.', '12월 30일 화요일에 본관 2층에서 점검합니다.'],
    ['첨부 자료로 안내 메일을 써 줘.', '환불은 구매일부터 7일 안에 신청합니다.', '안녕하세요. 환불은 구매일부터 7일 안에 신청하실 수 있습니다. 감사합니다.'],
  ]) for (const form of ['NFC', 'NFD']) await saved(goal, draft, { line, extra: { source: source.normalize(form) } });
  blocked('행사 안내문을 50자 이내로 써 줘.'.normalize('NFD'), '가'.repeat(80), /50자/);
});

const caption = '옛 책의 전시 캡션을 써 줘. 저자는 알 수 없어.';
const named = '저자는 김하늘입니다. 표지에 꽃 문양이 있습니다.';
const invite = '독서 모임 초대장을 써 줘. 장소는 아직 정해지지 않았어.';
const settled = '독서 모임에 초대합니다. 장소는 시청 도서관으로 확정되었습니다.';
const authorEdits = ['저자 이름은 김하늘이야.', '저자: 김하늘', '저자는 김하늘 작가야.', '알고 보니 저자가 김하늘이었어.', '저자가 김하늘이래.',
  '저자는 김하늘이라고 해.', '저자 확인했어. 김하늘이야.', '저자는 김하늘로 적어 줘.', '저자에 김하늘이라고 넣어 줘.', '저자는 김하늘이고 표지는 파란색이야.',
  '저자는 김하늘 맞아.', '저자는 김하늘임', '저자는 김하늘.', '찾아보니 저자는 김하늘이더라.', '저자를 김하늘로 써 줘.', '저자가 김하늘로 밝혀졌어.', '저자는 김하늘이니까 넣어 줘.', '지은이는 김하늘이야.'];
const venueEdits = ['장소: 시청 도서관', '장소는 시청 도서관으로 정해졌어.', '시청 도서관에서 하기로 했어.', '장소는 시청 도서관이고 시간은 3시야.',
  '장소는 시청 도서관으로 넣어 줘.', '장소는 시청 도서관으로 할게.', '장소가 시청 도서관으로 잡혔어.', '모임 장소는 시청 도서관이야.',
  '장소는 시청 도서관으로 부탁해.', '장소 정해졌어! 시청 도서관이야.'];

test('사용자의 정정은 문장 틀이 아니라 담긴 값으로 알아본다', async () => {
  for (const edit of authorEdits) {
    await saved(caption, named, { edits: [edit] });
    blocked(caption, named.replace('김하늘', '박바다'), /저자/, [edit]);
  }
  for (const edit of venueEdits) {
    await saved(invite, settled, { edits: [edit] });
    blocked(invite, settled.replace('시청 도서관', '중앙 공원'), /장소/, [edit]);
  }
  for (const edit of ['저자가 김하늘은 아니야.', '저자를 김하늘이라고 쓰지 마.', '저자가 김하늘인지 확실하지 않아.', '저자는 김하늘 말고 미상으로 해 줘.'])
    blocked(caption, named, /저자/, [edit]);
});

test('검토 모델이 사용자의 정정을 되돌린 수정안은 저장하지 않는다', async () => {
  for (const [goal, draft, edit, bad] of [
    [caption, named, '저자는 김하늘이야.', '저자는 미상입니다. 표지에 꽃 문양이 있습니다.'],
    [caption, named, '저자는 김하늘이야.', '저자는 알려지지 않았습니다. 표지에 꽃 문양이 있습니다.'],
    [invite, settled, '시청 도서관에서 하기로 했어.', '독서 모임에 초대합니다. 장소는 아직 미정입니다.'],
    ['팀 회의 공지를 써 줘. 회의실은 3층이야.', '팀 회의를 5층 회의실에서 엽니다.', '회의실은 5층으로 바꿔 줘.', '팀 회의를 3층 회의실에서 엽니다.'],
    ['거래처에 보낼 감사 메일을 써 줘. 받는 사람은 박지훈 과장이야.', '박지훈 부장님께\n도와주셔서 감사합니다.', '과장이 아니라 부장이야.', '박지훈 과장님께\n도와주셔서 감사합니다.'],
    ['제품 소개를 두 문장으로 써 줘. 가격은 3만 원이야.', '새 제품을 소개합니다. 가격은 2만 5천 원입니다.', '가격은 2만 5천 원으로 해 줘.', '새 제품을 소개합니다. 가격은 3만 원입니다.'],
  ]) for (const local of [true, false]) {
    let calls = 0;
    const result = await review(goal, draft, { edits: [edit], local, simpleWriting: local,
      reply: (_, pass) => ++calls === 1 ? '보완\n' + bad : local ? pass : '통과\n1|L1' });
    assert.notEqual(result.ok && result.draft, bad, edit);
  }
  // Rewording around the corrected value is still allowed.
  const better = '5층 회의실에서 팀 회의를 엽니다.';
  const result = await review('팀 회의 공지를 써 줘. 회의실은 3층이야.', '팀 회의를 5층 회의실에서 엽니다.', { edits: ['회의실은 5층으로 바꿔 줘.'],
    reply: (() => { let n = 0; return (_, pass) => ++n === 1 ? '보완\n' + better : pass; })() });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.draft, better);
});

test('요청이 아니라 대상을 다룬 결과와 내역은 본문에 남긴다', () => {
  for (const [goal, draft] of [
    ['지원 사업 서류 심사 결과를 알리는 안내문을 써 줘.', '지원 사업 서류 심사 안내\n\n검토 결과: 보완 필요\n\n보완할 서류\n- 사업자등록증 사본\n\n제출처: 총무팀'],
    ['홈페이지 시안 수정 사항을 고객에게 알리는 메일을 써 줘.', '안녕하세요, 고객님.\n\n요청하신 시안을 수정했습니다.\n\n수정 내역:\n- 로고 위치 변경\n- 색상 변경\n\n감사합니다.\n홍길동 드림'],
    ['사내 챗봇 도입 보고서를 써 줘.', '# 사내 챗봇 도입 보고서\n\n## 개요\n사내 문의 응대에 챗봇을 시범 적용했습니다.\n\n## 검토 결과\n\n사용자 응답 속도와 보안 조건을 모두 충족해 도입을 권장합니다.'],
    ['검수 보고서를 써 줘. 제품 200개 중 불량 6개.', '# 검수 보고서\n\n불량은 6개입니다.\n\n## 검토 결과\n요구 조건을 충족한 제품은 194개입니다.'],
    ['입고 검사 성적서를 써 줘.', '입고 검사 성적서\n\n품목: 축 부품\n\n판정: 합격\n근거: 치수 오차가 허용 범위 이내'],
    ['총무팀 김민수 이름으로 주차장 공사 공지를 써 줘.', '주차장 공사 공지\n\n지하 주차장 공사로 이용이 제한됩니다.\n\n[작성자: 총무팀 김민수]'],
  ]) { untouched(goal, draft); assert.equal(issue(goal, draft), '', goal); }
  // An invented author line and a comment on the answer itself still go.
  const notice = '주차장 공사 공지\n\n지하 주차장 공사로 이용이 제한됩니다.';
  assert.equal(received('주차장 공사 공지를 써 줘.', notice + '\n\n[작성자: 홍길동]'), notice);
  assert.equal(received('주차장 공사 공지를 써 줘.', notice + '\n\n검토 결과: 사용자 요청을 모두 반영했습니다.'), notice);
});

test('표나 계산 하나로 함께 쓴 설명을 지우지 않는다', () => {
  untouched('월요일 민지, 화요일 준호가 맡는 청소 당번표를 만들고 청소할 때 지킬 점도 써 줘.', '월요일은 민지, 화요일은 준호입니다.\n\n지킬 점\n- 쓰레기는 분리해서 버립니다.\n- 창문을 닫고 나갑니다.');
  untouched('견적서 확인은 3일, 발주는 5일이야. 담당자는 자료에 없어. 작업표와 주의할 점을 써 줘.', '견적서 확인은 3일, 발주는 5일입니다.\n\n주의할 점\n- 견적 유효 기간을 살펴보세요.');
  // With nothing else to lose, the missing table is still completed.
  assert.match(received('월요일 민지, 화요일 준호가 맡는 청소 당번표를 만들어 줘.', '월요일은 민지, 화요일은 준호입니다.'), /\| 월요일 \| 민지 \|/);
});

test('같은 글자가 끝없이 이어진 답변도 바로 검사한다', () => {
  for (const filler of [' ', '7', '-', '\n']) {
    const started = Date.now();
    assert.match(issue('행사 안내문을 써 줘.', '행사 안내' + filler.repeat(60000) + '끝'), /지나치게 길게/);
    received('행사 안내문을 써 줘.', '행사 안내' + filler.repeat(60000) + '끝');
    assert.ok(Date.now() - started < 1500, JSON.stringify(filler));
  }
});
