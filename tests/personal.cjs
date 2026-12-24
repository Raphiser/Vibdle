const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../ui/personal-language.js');
const now = new Date(2026, 11, 19, 12, 30);
const parse = (s, previous) => P.parse(s, now, previous);
const item = (s) => {
  const { record } = parse(s);
  assert.ok(record, s);
  return { record };
};
const find = (items, s) => {
  const { query } = parse(s);
  assert.ok(query, s);
  return P.search(items, query, now);
};

test('day-only replies stay in the requested period across month, leap day and year boundaries', () => {
  for (const [today, period, day, expected] of [
    ['2026-03-03', '다음 달', '10일', '2026-04-10'],
    ['2026-12-03', '다음 달', '10일이야', '2027-01-10'],
    ['2028-01-31', '다음 달', '29일에', '2028-02-29'],
    ['2026-12-22', '다음 주', '2일', '2027-01-02'],
  ]) {
    const date = new Date(today + 'T12:00:00');
    const pending = P.parse(period + ' 오후 2시에 회의', date).pending;
    const result = P.respond(day, date, null, pending);
    assert.deepEqual(result.record, { kind: 'schedule', text: '회의', date: expected, time: '14:00' });
  }
  for (const [month, invalid] of [[3, '31일'], [1, '29일']]) {
    const date = new Date(2026, month - 1, 3);
    const pending = P.parse('다음 달 오후 2시에 회의', date).pending;
    const result = P.respond(invalid, date, null, pending);
    assert.equal(result.pending, pending);
    assert.ok(result.message && !result.record);
  }
});

test('distinguish lunch and night and ask about contradictory times', () => {
  for (const [time, expected] of [['점심 1시', '13:00'], ['점심 열두 시', '12:00'], ['밤 1시', '01:00'], ['밤 11시 반', '23:30']])
    assert.equal(item('내일 ' + time + ' 점검 회의').record.time, expected);
  for (const time of ['밤 5시', '아침 12시', '점심 7시', '저녁 1시', '낮 10시', '오후 15시', '오전 밤 1시']) {
    const result = parse('내일 ' + time + ' 점검 회의');
    assert.ok(result.message && !result.record, time);
  }
});

test('conversational schedules, week boundaries and local clock', () => {
  assert.deepEqual(item('다음 주 수요일 오후 3시에 김부장님과 회의 있어.').record, {
    kind: 'schedule',
    date: '2026-12-23',
    time: '15:00',
    text: '김부장님과 회의',
  });
  for (const [s, date, time] of [
    ['내일 오전 9시 반 병원 예약해줘', '2026-12-20', '09:30'],
    ['모레 오후 세 시 반에 치과 예약 일정에 추가해 줘', '2026-12-21', '15:30'],
    ['다음 달 5일 팀 회식 일정 등록해줘', '2027-01-05', ''],
    ['2028-02-29 08:15 면접', '2028-02-29', '08:15'],
    ['12월 28일 14시 20분 미팅', '2026-12-28', '14:20'],
    ['내일 정오에 점심 약속', '2026-12-20', '12:00'],
    ['1월 1일 오전 12시 신년 행사', '2027-01-01', '00:00'],
    ['이번 주 월요일 오후 12시 회의', '2026-12-14', '12:00'],
    ['다음주 월요일 점심 약속', '2026-12-21', ''],
    ['일정: 1/4 17:00 가족 모임', '2027-01-04', '17:00'],
  ]) {
    const r = item(s).record;
    assert.deepEqual([r.kind, r.date, r.time], ['schedule', date, time], s);
  }
  assert.ok(parse('팀 미팅 오후 3시 일정 추가해줘').pending);
  assert.ok(parse('다음 주 회의 일정 추가해줘').pending);
  for (const s of [
    '2월 30일 치과 일정 추가해줘',
    '내일 29시 미팅',
    '내일 오후 3시 85분 회의',
    '매주 월요일 3시 회의',
    '내일 오전 9시 알림 설정해줘',
  ]) {
    assert.ok(parse(s).message, s);
  }
});

test('diaries and memos keep content, dates, punctuation and multiple lines', () => {
  assert.deepEqual(item('오늘 일기: 오늘도 즐거웠다.\n내일도 그럴까?').record, {
    kind: 'diary',
    date: '2026-12-19',
    time: '',
    text: '오늘도 즐거웠다.\n내일도 그럴까?',
  });
  assert.equal(item('어제는 스트레스를 많이 받았어. 일기로 남겨줘.').record.date, '2026-12-18');
  assert.equal(item('일기: 내일 여행 갈 생각에 설렌다.').record.date, '2026-12-19');
  assert.equal(item('오늘 일기: 1월 1일에 여행 가기로 했다.').record.date, '2026-12-19');
  assert.equal(
    item('설비 A의 이상 원인은 온도 센서 불량이었어. 기억해 둬.').record.text,
    '설비 A의 이상 원인은 온도 센서 불량이었어'
  );
  assert.equal(item('메모해 줘: 내일 회의 자료 챙기기').record.kind, 'memo');
  assert.equal(item('메모: 문자 <hello> 그대로 저장해').record.text, '문자 <hello> 그대로 저장해');
  assert.equal(item('우유랑 두부 메모해줘').record.text, '우유랑 두부');
});

test('read and negative requests never write; no invented events', () => {
  for (const s of [
    '최근 메모',
    '최근 기록',
    '오늘 메모',
    '오늘 쓴 메모',
    '내일 일정 있어',
    '내일 일정 확인',
    '다음주 일정',
    '저장된 메모 알려줘',
    '어제 일기',
    '일정 뭐 있지?',
    '다음 주 월요일은?',
    '지금까지 적은 일기 정리해줘',
    '메모 삭제해 줘',
    '내일 회의 5시로 변경해 줘',
    '여행 메모 기억해?',
  ]) {
    const intent = parse(s);
    assert.ok(intent.query && !intent.record, s);
  }
  assert.ok(parse('회사 코드는 기록하지 마').message);
  assert.ok(parse('개인 비서 사용법').suggest);
  assert.ok(parse('메모: ').message);
  assert.equal(find([], '내일 일정 알려줘').length, 0);
});

test('cancellations, changes, negatives and questions take precedence over event titles', () => {
  const meeting = item('내일 오후 3시 회의 있어');
  assert.deepEqual(meeting.record, { kind: 'schedule', date: '2026-12-20', time: '15:00', text: '회의' });
  const memo = item('메모: 내일 회의 없어요');
  assert.deepEqual(memo.record, { kind: 'memo', date: '2026-12-19', time: '', text: '내일 회의 없어요' });
  for (const text of [
    '내일 오후 3시 회의 취소됐어',
    '내일 회의가 취소되었습니다.',
    '내일 회의 취소해 주세요',
    '내일 회의 변경됐어요',
    '내일 일정 있습니까',
    '내일 일정 확인 부탁드립니다',
    '내일 회의가 잡혔나요',
    '내일 오후 3시 회의 맞지',
    '내일 회의 없나요',
  ]) {
    assert.deepEqual(find([meeting, memo], text), [meeting], text);
  }
  const pending = parse('오후 3시 회의 일정 추가해줘').pending;
  for (const text of [
    '내일 회의 없어요',
    '내일 회의 없음',
    '내일 회의 안 해요',
    '내일 오전 9시 회의 안 합니다',
    '내일 오후 3시 회의 아닌데',
    '내일 회의를 하지 않습니다',
    '내일 일정 잡지 마',
    '내일 3시 회의 취소하지 마',
    '내일 회의가 연기됐어',
    '내일 회의 취소됐어',
    '내일 일정 있습니까',
  ]) {
    for (const intent of [parse(text), P.respond(text, now, null, pending)]) {
      assert.ok(intent.query || intent.message, text);
      assert.ok(!intent.record && !intent.pending && !intent.suggest, text);
    }
  }
  const body = '내일 29시 회의 취소됐어.\n내일 회의 없어요? 저장하지 마';
  assert.equal(item('오늘 일기: ' + body).record.text, body);
  assert.equal(P.respond('메모: ' + body, now, null, pending).record.text, body);
  assert.equal(item('내일 회의가 취소됐어 메모해줘').record.text, '내일 회의가 취소됐어');
});

test('past calendar searches resolve in the requested year even across New Year', () => {
  for (const [text, date] of [
    ['지난 12월 10일 일정 확인해줘', '2026-12-10'],
    ['저번 12/25 일정 알려줘', '2025-12-25'],
    ['작년 1월 2일 일정 보여줘', '2025-01-02'],
    ['지난해 12월 15일 일정 확인', '2025-12-15'],
    ['올해 3월 10일 일정 있습니까', '2026-03-10'],
    ['12월 10일 일정 있었어?', '2026-12-10'],
    ['지난 2024년 12월 10일 일정 확인해줘', '2024-12-10'],
  ]) {
    const r = item(date + ' 영업 회의');
    assert.deepEqual(find([r], text), [r], text);
  }
  const january = new Date(2027, 0, 3, 12);
  assert.equal(P.parse('지난 12월 10일 일정 확인해줘', january).query.range.start, '2026-12-10');
  assert.equal(item('12월 10일 영업 회의 일정 등록해줘').record.date, '2027-12-10');
});

test('ambiguous meeting offers a lookup and a preview, never an automatic write', () => {
  const meeting = item('내일 오후 3시 회의 있어');
  for (const text of ['내일 회의', '내일 회의 있어요', '내일 오후 3시 회의인 것 같아']) {
    const intent = parse(text);
    assert.ok(!intent.record && !intent.pending, text);
    assert.equal(intent.suggest.kind, 'schedule', text);
    assert.equal(intent.suggest.date, '2026-12-20');
    assert.deepEqual(P.search([meeting], intent.suggest.query, now), [meeting]);
  }
  assert.equal(item('내일 회의 일정 추가해줘').record.text, '회의');
});

test('answering new conversations scans the full record set, not chat turns', () => {
  const memo = item('설비 A의 이상 원인은 온도 센서 불량이었어. 기억해 둬.');
  const diary = item('어제는 프로젝트 때문에 스트레스를 많이 받았어. 일기로 남겨줘.');
  const a = item('내일 오후 3시 치과 진료');
  const b = item('내일 오전 9시 외부 회의');
  const c = item('다음 주 수요일 오후 3시 김부장님과 회의');
  const items = [
    memo,
    diary,
    a,
    b,
    c,
    item('메모: 설비 B 정기점검'),
    item('오늘 오전 10시 미팅'),
    ...Array.from({ length: 30 }, (_, i) => item('메모: 물품 구매 ' + i)),
  ];
  assert.deepEqual(find(items, '예전에 설비 A에서 발생했던 문제가 뭐였지?'), [memo]);
  assert.deepEqual(find(items, '어제 적은 일기 보여 줘'), [diary]);
  assert.deepEqual(find(items, '이번 달에 내가 주로 어떤 일로 스트레스받았어?'), [diary]);
  assert.deepEqual(find(items, '내일 무슨 일정이 있어?'), [b, a]);
  assert.deepEqual(find(items, '내일 뭐 하기로 했지?'), [b, a]);
  assert.deepEqual(find(items, '다음주 목요일은 무슨 일정이야?'), []);
  assert.deepEqual(find(items, '다음 주 일정이 어떻게 되지?'), [c]);
  assert.deepEqual(find(items, '다가오는 일정 보여줘'), [b, a, c]);
  assert.deepEqual(find(items, '치과 예약 언제야?'), [a]);
  assert.deepEqual(find(items, '김부장님과의 회의가 언제지?'), [c]);
  const prev = parse('오늘 일정 알려줘').query;
  assert.deepEqual(P.search(items, parse('그럼 내일은?', prev).query, now), [b, a]);
});

test('a pending event accepts a date but does not swallow a new question or different record', () => {
  const pending = parse('다음 주 오후 세 시 치과 예약').pending;
  const respond = (s) => P.respond(s, now, null, pending);
  assert.deepEqual(respond('화요일').record, {
    kind: 'schedule',
    date: '2026-12-22',
    time: '15:00',
    text: '치과 예약',
  });
  assert.ok(respond('취소').message);
  assert.ok(respond('2월 30일').pending);
  assert.ok(respond('내일 뭐 있어?').query);
  assert.equal(respond('내일 아침 9시 수영').record.text, '수영');
  assert.equal(item('기억해줘 내 차는 지하 2층에 주차했어').record.kind, 'memo');
  assert.ok(parse('일기 쓰지 마').message);
});

test('short requests, recent results and multiple dates', () => {
  const items = [
    item('다음 주 수요일 오후 3시 팀 회의'),
    item('오늘 일기: 즐거운 하루였다.'),
    item('메모: 우유 사기'),
  ];
  assert.deepEqual(find(items, '최근 기록 2개 보여줘'), [items[2], items[1]]);
  assert.deepEqual(find(items, '다음 주엔 뭐해야돼?'), [items[0]]);
  for (const s of ['내일 일정 있어요', '내일 오후 3시 일정', '지난주 메모 전부 불러줘'])
    assert.ok(parse(s).query, s);
  for (const s of ['내일 10시 운동, 모레 11시 미팅', '내일 오전 9시랑 11시 회의', '내일 알림 맞춰줘'])
    assert.ok(parse(s).message, s);
  assert.equal(parse('오늘 일기 작성해줘').prefix, '오늘 일기: ');
  assert.equal(parse('메모: ').prefix, '메모: ');
  assert.equal(parse('내일 3시를 기억해줘').prefix, '일정: 내일 3시 ');
});

test('오전·오후가 없는 1~7시는 저장하기 전에 되묻는다', () => {
  for (const [text, answer, date, time, title] of [
    ['내일 3시 회의', '오후', '2026-12-20', '15:00', '회의'],
    ['내일 세 시 반 치과 진료', '오후요', '2026-12-20', '15:30', '치과 진료'],
    ['내일 7시 저녁 약속', '저녁이야', '2026-12-20', '19:00', '저녁 약속'],
    ['내일 6시 출발', '오전입니다.', '2026-12-20', '06:00', '출발'],
    ['내일 3시 회의', '오후 4시', '2026-12-20', '16:00', '회의'],
    ['내일 3시 회의', '15시', '2026-12-20', '15:00', '회의'],
  ]) {
    const asked = parse(text);
    assert.ok(!asked.record && /오전.*오후/.test(asked.message), text);
    // The question survives a saved and reopened conversation.
    const { record } = P.respond(answer, now, null, JSON.parse(JSON.stringify(asked.pending)));
    assert.deepEqual([record?.date, record?.time, record?.text], [date, time, title], text + ' → ' + answer);
  }
  const noDate = P.respond('오후', now, null, parse('3시 회의 일정 추가해줘').pending);
  assert.equal(noDate.pending.time, '15:00');
  assert.equal(P.respond('내일', now, null, noDate.pending).record.time, '15:00');
  const dated = P.respond('내일 3시', now, null, parse('팀 회의 일정 추가해줘').pending);
  assert.ok(!dated.record && dated.pending.unclear);
  assert.match(P.respond('취소', now, null, dated.pending).message, /취소/);
  for (const text of ['내일 03시 점검 회의', '내일 9시 회의', '내일 15시 회의', '내일 새벽 3시 출발']) assert.ok(parse(text).record, text);
  assert.ok(parse('내일 3시 회의 몇 시야?').query);
});

test('short event titles and explicit memo dates', () => {
  assert.equal(item('12월 25일 크리스마스 파티').record.kind, 'schedule');
  assert.equal(item('내일 오후 3시 민지와 약속').record.time, '15:00');
  assert.equal(item('12월 17일 메모: 소모품 수령').record.date, '2026-12-17');
  assert.deepEqual(parse('최근에 작성한 메모 보여줘').query.words, []);
});

test('낱말에 든 글자를 시각이나 날짜로 읽지 않는다', () => {
  const now = new Date(2026, 11, 23, 10);
  const record = text => P.parse(text, now).record;
  for (const [text, title, time] of [
    ['내일 중요한 시험 있어', '중요한 시험', ''], ['내일 동네 시장 가기', '동네 시장 가기', ''], ['내일 만두 시식회', '만두 시식회', ''],
    ['내일 모두 시청에서 만나기', '모두 시청에서 만나기', ''], ['내일 필요한 시설 점검', '필요한 시설 점검', ''],
    ['내일 오후 3시 중요한 시험', '중요한 시험', '15:00'], ['내일 9시 동네 시장 가기', '동네 시장 가기', '09:00'],
    ['내일 새벽 세 시 치과', '치과', '03:00'], ['내일 오후 두시에 회의', '회의', '14:00'], ['내일 오후 3시반 회의', '회의', '15:30'], ['내일 10시부터 교육', '교육', '10:00'],
  ]) {
    const found = record(text);
    assert.ok(found, text + ' → ' + JSON.stringify(P.parse(text, now)));
    assert.equal(found.time, time, text);
    assert.equal(found.date, '2026-12-24', text);
    assert.ok(found.text.includes(title.split(' ').at(-1)), text + ' → ' + found.text);
  }
  assert.notEqual(record('2.5톤 트럭 예약')?.date, '2027-02-05');
  assert.equal(record('2.5 트럭 예약')?.date, '2027-02-05');
});

test('‘지 마’로 이어지는 낱말을 부정으로 읽지 않는다', () => {
  const now = new Date(2026, 11, 23, 10);
  for (const text of ['내일 소식지 마감', '내일 공지 마감', '내일 편지 마무리']) assert.equal(P.parse(text, now).record?.date, '2026-12-24', text);
  for (const text of ['내일 회의 가지 마', '내일 회의 하지 말고', '내일 회의 못 가', '내일 회의 하지 마세요']) assert.equal(P.parse(text, now).record, undefined, text);
});

test('문서 작성 요청을 메모로 저장하지 않는다', () => {
  for (const text of ['보고서 작성해 줘', '거래처에 보낼 메일 써 줘', '회의 안내문 작성해 줘', '제안서 초안 써 주세요']) {
    const result = P.parse(text, new Date(2026, 11, 23));
    assert.equal(result.record, undefined, text);
    assert.match(result.message, /대화/, text);
  }
  assert.equal(P.parse('메모 작성해 줘: 보고서 제출', new Date(2026, 11, 23)).record?.kind, 'memo');
  assert.equal(P.parse('보고서 제출 기억해 줘', new Date(2026, 11, 23)).record?.kind, 'memo');
});
