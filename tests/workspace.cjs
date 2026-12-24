// Local browser regression suite. Run after building both profiles with
// Playwright and Chromium available. Only synthetic documents and loopback APIs.
const { chromium } = require('playwright');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { launch } = require('./launch.cjs');
const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'vibdle-workspace-'));
const shots = 'output/playwright/workspace';
fs.mkdirSync(shots, { recursive: true });
const children = [];
const calls = [];
const suggestions = [];
const examplePhone = ['010', '0'.repeat(4), '0'.repeat(4)].join('-');
const revisions = [];
const screens = [];
const finalRequests = [],
  finalResponses = [];
let incompatible = 0,
  capped = 0;
const errors = [];
const completed = [];
let browser,
  page,
  online = true;
const mock = http.createServer(async (req, res) => {
  const answer = (obj) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(obj));
  };
  if (req.url === '/metrics') return res.end('vllm:num_requests_waiting 0\nvllm:num_requests_running 0\n');
  if (req.method === 'GET') {
    if (!online || req.url.startsWith('/missing/')) {
      res.statusCode = 503;
      return answer({});
    }
    return answer({
      data: ['Org/Qwen-35B', 'Org/7B'].map((id, i) => ({ id, supports_vision: i === 0, max_model_len: 32768 })),
    });
  }
  req.setEncoding('utf8');
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const data = JSON.parse(raw);
  const system = data.messages[0].content,
    prompt = data.messages.at(-1).content;
  if (typeof prompt === 'string' && prompt.startsWith('Vibdle 작업 계획')) {
    assert.equal(data.messages.length, 2);
    assert(!data.tools && !data.stream && !prompt.includes('item,40'));
    const ctx = JSON.parse(prompt.split('\n').at(-1));
    if (ctx.goal === '책갈피 문장 두 줄을 만들어 줘.') {
      const actions = ctx.buttons.map(([id, label]) =>
        label === '두 번째 줄 다듬기' ? [id, 'patch', 2, 2] : [id, 'check']
      );
      return answer({
        choices: [
          {
            message: { content: JSON.stringify({ kind: 'document', rules: [['lines', 2]], actions }) },
            finish_reason: 'stop',
          },
        ],
      });
    }
    return answer({ choices: [{ message: { content: '계획 형식 미지원' }, finish_reason: 'stop' }] });
  }
  if (typeof prompt === 'string' && prompt.startsWith('Vibdle 선택지 검증')) {
    assert.equal(data.messages.length, 2);
    assert(!data.tools && !data.stream);
    const task = JSON.parse(prompt.split('\n').at(-1));
    screens.push(task);
    assert(!JSON.stringify(task).includes('item,40'));
    const content =
      task.request === '후보 검증 실패'
        ? '신규 문구'
        : task.request === '검증 경로'
          ? '{"keep":[2]}'
          : JSON.stringify({ keep: task.options.map((t) => t.id) });
    return answer({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  }
  if (typeof prompt === 'string' && prompt.startsWith('Vibdle 완료 조건')) {
    assert.equal(data.messages.length, 2);
    assert(!data.tools && !data.stream);
    const task = JSON.parse(prompt.split('\n').at(-1));
    assert(!JSON.stringify(task).includes('item,40'));
    const content =
      task.requests.at(-1) === '이름은 온유야' && task.infer
        ? '{"continued":true,"criteria":[{"source":"온유","check":"이름은 온유"}],"actions":["주인공 이름 재확인"]}'
        : task.requests.at(-1) === '완료 요건 실험'
          ? '{"criteria":[{"source":"완료 요건","check":"회의 시각"},{"source":"제시하지 않은 표현","check":"별도 정보 요청"},"준비물"]}'
          : '잘못된 형식';
    return answer({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  }
  if (system.includes('The user asked for a revision')) {
    revisions.push(data);
    const content = prompt.includes('작업 초안 줄이기')
      ? '짧은 초안입니다.'
      : prompt.split('직전 결과\n').at(-1).split('\n\n수정 요청')[0];
    return answer({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  }
  if (typeof prompt === 'string' && prompt.startsWith('Vibdle 선택 의미 확인')) {
    assert.equal(data.messages.length, 2);
    const structured = JSON.parse(prompt.split('\n').at(-1));
    assert.equal(structured.choice, '공유할 문서 준비');
    assert.equal(structured.goal, '종이비행기 실험 수업');
    return answer({ choices: [{ message: { content: '대상' }, finish_reason: 'stop' }] });
  }
  if (typeof prompt === 'string' && prompt.startsWith('Vibdle 최종 검토')) {
    assert.equal(data.messages.length, 2);
    // Local reviewers may receive output instructions after the data.
    const payloads = prompt.split('\n').filter((line) => line.startsWith('{') && line.endsWith('}'));
    const contexts = payloads.map((line) => JSON.parse(line)).filter((value) => value.goal && value.draft);
    assert.equal(contexts.length, 1);
    finalRequests.push(contexts[0]);
    if (finalResponses[0] === 'simulate-truncation') {
      finalResponses.shift();
      return answer({
        choices: [{ message: { content: '', reasoning: 'HIDDEN' }, finish_reason: 'length' }],
        usage: { completion_tokens: data.max_tokens, completion_tokens_details: { reasoning_tokens: data.max_tokens } },
      });
    }
    const content = finalResponses.shift() || '확인\n자료가 부족해요.';
    return answer({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  }
  if (system.includes('Vibdle 후속 선택지')) {
    suggestions.push(data);
    const context = JSON.parse(prompt.split('\n')[0]);
    if (['검증 경로', '후보 검증 실패'].includes(context.request))
      return answer({
        choices: [
          {
            message: {
              content: JSON.stringify({
                options: ['처음 목표를 바꿔보기', '원문에 맞게 조건 점검', '외부 내용 붙이기'],
              }),
            },
            finish_reason: 'stop',
          },
        ],
      });
    if (context.request === '복사 대기 확인') {
      await new Promise((resolve) => setTimeout(resolve, 1450));
      return answer({
        choices: [
          {
            message: {
              content: JSON.stringify({
                options: ['담당자별 할 일 표로 다시 정리해 줘', '기한 포함한 공유 메일 초안 작성', '일정 변경 확인'],
              }),
            },
            finish_reason: 'stop',
          },
        ],
      });
    }
    if (context.request === '야외 행사 안내문을 만들어 줘.') {
      const content = JSON.stringify({
        options: [
          '단체 대화방 - 일정과 준비 사항을 빠르게 알리기 좋은 방식입니다.',
          '행사 게시판: 신청 안내를 남기기 좋은 방법입니다.',
          '단체 공지 — 메일 발송',
        ],
      });
      return answer({ choices: [{ message: { content }, finish_reason: 'stop' }] });
    }
    if (context.request.includes('전시 관람객')) {
      const options = context.alreadyShown
        ? ['관람 시간대 표 만들기', '전시 운영 보고서 작성', '입장 동선 검토하기', '@stats.summary', '메일 발송']
        : prompt.includes('본문을 작성하기 전')
          ? ['전시별 관람 추이 분석', '관람객 변동 원인 탐색', '요일별 방문 규모 비교']
          : ['관람 시간대 표 만들기', '전시별 방문 비율 검토하기', '변동 폭 정리하기'];
      return answer({ choices: [{ message: { content: JSON.stringify({ options }) }, finish_reason: 'stop' }] });
    }
    if (context.request === '전시 운영 보고서 작성' && prompt.includes('본문을 작성하기 전')) {
      return answer({
        choices: [
          {
            message: {
              content: JSON.stringify({
                options: ['관장용 관람객 변화 요약', '팀장용 운영 계획', '실무자용 전시별 조치'],
              }),
            },
            finish_reason: 'stop',
          },
        ],
      });
    }
    if (context.request === '화분 관리표 작성') {
      const content = prompt.includes('한 줄에 하나씩')
        ? '- 화분 관리표 완성하기\n- 급수 주기 누락 점검하기\n- 준비물 목록 만들기'
        : JSON.stringify({
            options: [
              '화분 설명 줄이기',
              '화분 설명 간결하게 바꾸기',
              '화분 설명 부드럽게 바꾸기',
              '화분 설명 어조 다듬기',
            ],
          });
      return answer({ choices: [{ message: { content }, finish_reason: 'stop' }] });
    }
    if (['봄 풍경 묘사', '봄 풍경 색채 분석', '봄 풍경 시 쓰기'].includes(context.request)) {
      const cap = data.max_completion_tokens;
      const usage = { prompt_tokens: 22, completion_tokens: 512, total_tokens: 534 };
      if (cap === 512)
        return answer({
          choices: [{ message: { content: '', reasoning: 'PRIVATE' }, finish_reason: 'length' }],
          usage,
        });
      const lines = prompt.includes('한 줄에 하나씩');
      const content =
        context.request === '봄 풍경 묘사'
          ? JSON.stringify({ suggestions: ['봄 풍경 색채 분석', '봄 풍경 시 쓰기', '봄 풍경 특징 요약'] })
          : lines
            ? '- 봄 풍경 시 쓰기\n- 풍경을 그림으로 묘사하기\n- 색채 표현 바꾸기'
            : '{bad}';
      res.setHeader('Content-Type', 'text/event-stream');
      return res.end(
        'data: ' +
          JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }], usage }) +
          '\n\ndata: [DONE]\n\n'
      );
    }
    if (context.request === '출력 한도 시험') {
      return answer({ choices: [{ message: { content: '' }, finish_reason: 'length' }] });
    }
    if (context.request === '작업 예시 복사') {
      const options = prompt.includes('한 줄에 하나씩')
        ? ['작업 초안 줄이기', '메일 발송']
        : ['작업 초안 다듬기', '@stats.summary'];
      return answer({ choices: [{ message: { content: JSON.stringify({ options }) }, finish_reason: 'stop' }] });
    }
    const labels = {
      '종이비행기 실험 수업': [
        '종이비행기 비행 거리 기록지 만들기',
        '종이비행기 접는 순서 그림 설명',
        '접는 각도별 관찰 질문 쓰기',
        '메일 발송',
      ],
      '종이비행기 비행 거리 기록지 만들기': [
        '종이비행기 비행 거리 기록지 만들기',
        '모둠별 거리 비교표 만들기',
        '종이비행기 착륙 위치 표시하기',
        '실험 결과 발표용 문장 쓰기',
      ],
    }[context.request];
    if (context.request === '제안 서버 장애') {
      res.statusCode = 503;
      return answer({});
    }
    const content = labels ? JSON.stringify({ ask: false, options: labels }) : '{bad}';
    return answer({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  }
  if (prompt === '봄 풍경 묘사' && data.max_tokens) {
    incompatible++;
    res.statusCode = 400;
    return answer({ error: { message: 'Unsupported parameter max_tokens, use max_completion_tokens instead' } });
  }
  if (prompt === '출력 한도 시험' && data.max_tokens > 256) {
    capped++;
    res.statusCode = 422;
    return answer({ error: { message: 'max_tokens must be at most 256' } });
  }
  calls.push(data);
  let text = '**회의 안내**\n\n금요일 오후 3시\n\n| 준비물 | 담당 |\n| --- | --- |\n| 매출표 | 영업팀 |';
  if (Array.isArray(prompt)) text = '이미지 수신 완료';
  // The successful attachment test needs an answer grounded in sample.csv.
  else if (prompt.includes('첨부한 자료 수치 정리해 줘.') && prompt.includes('item,40'))
    text = '첨부 자료의 item 수치는 40입니다.';
  else if (prompt === '작업 초안 줄이기') text = '작업 초안입니다.';
  else if (prompt === '작업 예시 복사')
    text = system.includes('메인 에이전트')
      ? '<think>PRIVATE</think>' +
        JSON.stringify({
          review: false,
          reason: '분리 이유',
          tasks: [{ task: '구체적인 업무', scope: '담당 범위', criteria: '완료 조건' }],
        })
      : '작업 초안입니다.';
  else if (prompt === '책갈피 문장 두 줄을 만들어 줘.')
    text = '첫 문장입니다.\n둘째 문장입니다.\n[[VIBDLE_NEXT]]{"options":["두 번째 줄 다듬기","전체 문장 확인"]}';
  else if (prompt.includes('"operation":"patch"'))
    text = '다듬은 문장입니다.\n[[VIBDLE_NEXT]]{"options":["전체 문장 확인","문장 다듬기"]}';
  else if (prompt === '봄 풍경 묘사')
    text = [
      { type: 'text', text: '봄 풍경' },
      { type: 'output_text', text: ' 묘사 완료' },
    ];
  else if (prompt === '봄 풍경 색채 분석')
    text = system.includes('메인 에이전트') ? '{"tasks":' : '봄 풍경 색채는 연두색입니다.';
  else if (prompt === '봄 풍경 시 쓰기') text = '봄의 풍경을 담은 시입니다.';
  else if (system.includes('Vibdle 독립 검토자'))
    text = JSON.stringify({ status: 'PASS', finding: '확인', source: 'request', quote: '금요일 오후 3시' });
  else if (prompt.startsWith('잘못된 계획') && system.includes('메인 에이전트'))
    text = JSON.stringify({ tasks: [{ task: '표 확인', skill: 'unknown-skill' }] });
  else if (prompt === '본문 없음' && system.includes('결과물 작성 지침'))
    text = '[[VIBDLE_NEXT]]{"ask":false,"options":["내용 요약"]}';
  else if (prompt === '비율 160% 분석') text = `160%와 60%, 14.2개/분, ${examplePhone}을 확인하세요.`;
  else if (prompt === '종이비행기 실험 수업') text = '종이비행기의 비행 거리를 재 보세요.';
  else if (prompt === '복사 대기 확인') text = '|담당자|할 일|\n|---|---|\n|민지|준비|';
  else if (prompt === '화분 관리표 작성') text = '화분 관리표 초안입니다.';
  else if (prompt === '시간 재질문') text = '수업 시간을 몇 분으로 줄일까요?';
  else if (prompt === '종이비행기 비행 거리 기록지 만들기') text = '비행 거리 기록지입니다.';
  else if (prompt === '회의 메모 정리')
    text =
      '영업 회의 결과입니다.\n[[VIBDLE_NEXT]]{"options":["회의실 예약 요청","행사 준비물 정리","안건 초안","발표할 내용 구성"]}';
  else if (prompt === '원인 검토')
    text = '추가 자료를 제공해 주세요.\n[[VIBDLE_NEXT]]{"ask":true,"options":["진행 기록 제공","점검 이력 제출"]}';
  else if (prompt.includes('이번 달 생산 실적') || prompt.startsWith('A라인 상세 분석')) {
    text =
      '**생산 실적**\n\nA라인은 전월보다 250개 감소했어요. 설비 정지 기록을 확인하면 원인을 좁힐 수 있어요.\n\n| 라인 | 전월 | 이번 달 |\n| --- | ---: | ---: |\n| A | 1,200 | 950 |\n| B | 1,100 | 1,120 |';
    if (system.includes('결과물 작성 지침'))
      text +=
        '\n[[VIBDLE_NEXT]]' +
        JSON.stringify({ ask: false, options: ['A라인 상세 분석', '정지 시간 비교', '보고서 작성'] });
  } else if (prompt.includes('보고서 작성') || prompt.includes('기준으로 직전 결과')) {
    text = '**월간 생산 보고**\n\nA라인 생산량이 전월보다 250개 감소했습니다. 설비 정지 기록 확인을 제안합니다.';
  } else if (prompt === '일정 논의')
    text = '어떤 시간대로 안내할까요?\n[[VIBDLE_NEXT]]{"ask":true,"options":["오전 회의","오후 회의","시간 미정"]}';
  else if (prompt === '긴 내용 요청') text = '답변 첫 줄' + '\n\n자세한 내용'.repeat(55);
  else if (prompt === '오류점검') text = '접속 상태를 확인하세요.\n[[VIBDLE_NEXT]]{bad}';
  else if (prompt === '안전성 점검')
    text =
      '확인했어요.\n[[VIBDLE_NEXT]]{"options":["메일 발송","@stats.summary","항목별 통계 확인","항목별 통계 확인"]}';
  else if (prompt === '스트림 점검') {
    res.setHeader('Content-Type', 'text/event-stream');
    for (const content of ['응답', ' 본문\n[[VIB', 'DLE_NEXT]]{"options":["공정별 현황","점검 항목 비교"]}']) {
      res.write(
        'data: ' +
          JSON.stringify({ choices: [{ delta: { content }, finish_reason: content.endsWith('}') ? 'stop' : null }] }) +
          '\n\n'
      );
      await new Promise((resolve) => setTimeout(resolve, 110));
    }
    return res.end('data: [DONE]\n\n');
  } else if (prompt.startsWith('두탭')) {
    await new Promise((r) => setTimeout(r, 700));
    text = prompt + ' 처리 완료';
  } else if (prompt.includes('지연 시험')) {
    await new Promise((r) => setTimeout(r, 900));
    text = JSON.stringify({ tasks: [{ task: '중단 후 실행 금지' }] });
  } else if (prompt.includes('승인 시험') || prompt === '항목별 통계 확인')
    text = JSON.stringify({ tasks: [{ task: '통계', tool: 'stats.summary', arguments: { values: [1, 2, 3] } }] });
  else if (prompt.includes('표시 시험')) text = '**서식** <img src=x> [test](javascript:alert(1))';
  answer({ choices: [{ message: { content: text }, finish_reason: 'stop' }] });
});
function ok(name) {
  completed.push(name);
  console.log('PASS', name);
}
async function app(profile, saved, multiple = false) {
  const folder = fs.mkdtempSync(path.join(cfg, 'profile-'));
  const base = 'http://127.0.0.1:' + mock.address().port + '/v1';
  fs.mkdirSync(path.join(folder, 'local'));
  const put = (file, data) => fs.writeFileSync(path.join(folder, 'local', file + '.json'), JSON.stringify(data));
  if (profile === 'local') {
    const servers = [{ name: '업무 서버', url: base, model: multiple === true ? '' : 'Org/Qwen-35B' }];
    if (multiple === 'partial')
      servers.push({ name: '점검 중', url: base.replace('/v1', '/missing/v1'), model: 'Org/7B' });
    put('servers-v1', servers);
  }
  if (saved)
    put('model-state-v1', {
      [base + '/']: {
        'Org/Qwen-35B': {
          report: null,
          settings: {
            mode: saved,
            preferences: { maxTokens: 8192, stream: true, auto: false },
            language: { fixed: false, skipRepair: false },
          },
        },
      },
    });
  const child = spawn(profile === 'local' ? 'dist/vibdle-local' : 'dist/vibdle-api', [profile, 'ui'], {
    env: {
      PATH: process.env.PATH,
      HOME: folder,
      TMPDIR: folder,
      VIBDLE_KEY_STORAGE: 'memory',
      VIBDLE_CONFIG_DIR: folder,
      VIBDLE_AUTO_DIAGNOSE: '0',
      VIBDLE_LOCAL_BASE_URL: base,
      ...(multiple === 'default' ? { VIBDLE_DEFAULT_MODEL: 'Org/7B' } : {}),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  const { url, cookie } = await launch((await once(child.stdout, 'data'))[0]);
  await page.context().addCookies([cookie]);
  return url;
}
const btn = (name) => page.getByRole('button', { name, exact: true });
async function openNav() {
  if (!(await q('#sidebar').isVisible())) await q('.openleft').click();
}
const click = async (name) => {
  if (['고급 설정', '업무 도구', '사내 AI 연결', '업무 양식'].includes(name) && !(await btn(name).count()))
    await openNav();
  await btn(name).click();
};
const newConversation = async () => {
  if (await q('#topNew').isVisible()) return q('#topNew').click();
  await openNav();
  return q('nav .new').click();
};
const q = (selector) => page.locator(selector);
const snap = (name) => page.screenshot({ path: shots + '/' + name + '.png' });
const send = async (text) => {
  await q('#prompt').fill(text);
  await q('#send').click();
};
const visible = async (sel) => q(sel).first().waitFor({ state: 'visible' });
async function load(url, state = 'ready') {
  await page.goto(url);
  await visible('#connectionDot[data-state=' + state + ']');
}
async function choose(id) {
  await q('.actions .mode').click();
  await q('#content [data-id="' + id + '"]').click();
}
async function check() {
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  browser = await chromium.launch({ channel: process.env.VIBDLE_TEST_BROWSER || 'chrome' });
  const context = await browser.newContext({
    viewport: { width: 1366, height: 768 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  context.on('response', (response) => {
    if (response.url().endsWith('/api/conversations') && !response.ok())
      errors.push('Conversation archive HTTP ' + response.status());
  });
  page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', (err) => errors.push(err.message));
  await page.route('**/*', (route) => {
    if (new URL(route.request().url()).hostname !== '127.0.0.1') {
      errors.push('Unexpected non-local request');
      return route.abort();
    }
    return route.continue();
  });
  const engine = await app('local');
  await page.route(engine + 'api/models', (r) => r.abort('failed'));
  await load(engine, 'error');
  assert.equal(await q('#sideProfile').textContent(), '앱 연결 필요');
  await page.unroute(engine + 'api/models');
  await click('다시 확인');
  await visible('#connectionDot[data-state=ready]');
  ok('앱 연결 실패를 추론 서버 오류와 구분하고 복구');
  const main = await app('local', 'chat');
  await load(main);
  assert.equal(await q('.starter').count(), 6);
  assert.equal(await q('#monitor').isVisible(), false);
  assert.equal(await q('#budgetButton').isVisible(), false);
  await snap('01-home');
  await q('#prompt').fill('담당자 김주임');
  await click('회의 메모 정리');
  const draft = await q('#prompt').inputValue();
  assert(draft.includes('김주임') && draft.includes('기한'));
  await page.reload();
  await visible('#connectionDot[data-state=ready]');
  assert.equal(await q('#prompt').inputValue(), draft);
  assert.equal(calls.length, 0);
  ok('업무 예시, 초안 복구, 자동 전송 방지');
  await choose('deep');
  await send('금요일 오후 3시 회의는 취소됐고 다음 주 월요일 오전 10시로 바뀌었어. 안내해 줘.');
  await visible('.review-box[data-verdict=BLOCKED]');
  assert.match(await q('.response .assistant').innerText(), /AI 생성/);
  assert.match(await q('.source-quote').innerText(), /월요일/);
  assert.equal(calls.length, 2);
  assert.equal(await q('.answer table td').count(), 2);
  await snap('02-review');
  ok('저장된 기본 모드보다 심층 검증 우선, 취소된 인용 보류');
  await click('표 복사');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '준비물\t담당\n매출표\t영업팀');
  await click('본문 복사');
  await page.waitForFunction(async () => (await navigator.clipboard.readText()).startsWith('회의 안내'));
  assert.deepEqual(await page.evaluate(async () => (await navigator.clipboard.read())[0].types), ['text/plain', 'text/html']);
  const download = page.waitForEvent('download');
  await click('저장');
  assert.match((await download).suggestedFilename(), /^Vibdle_AI생성_.+\.md$/);
  assert.match(await q('#notice').innerText(), /생성형 AI/);
  assert.doesNotMatch(fs.readFileSync(await (await download).path(), 'utf8'), /AI 생성|생성형 AI/);
  await q('.answer-more summary').click();
  await click('다듬기');
  await click('짧게 정리');
  assert.match(await q('#prompt').inputValue(), /세 줄/);
  ok('표·본문 복사, 파일 저장, 답변 다듬기');
  await choose('chat');
  await q('#prompt').fill('');
  if (!(await btn('다시 생성').isVisible())) await q('.answer-more summary').click();
  await click('다시 생성');
  await click('다시 생성하기');
  await q('.answer').nth(1).waitFor();
  assert.equal(calls.length, 3);
  assert.equal(calls[0].messages.at(-1).content, calls[2].messages.at(-1).content);
  assert.equal(calls[2].messages.filter((m) => m.role === 'assistant').length, 0);
  ok('답변 다시 생성, 원 질문과 문맥 보존');
  await click('고급 설정');
  await q('#advancedPane input').first().check();
  await page.keyboard.press('Escape');
  await visible('#loadPanel');
  await visible('#budgetButton');
  await visible('#loadRows tr');
  await snap('03-advanced');
  await click('고급 설정');
  await q('#advancedPane input').first().uncheck();
  await page.keyboard.press('Escape');
  await send('표시 시험');
  await visible('.response:last-child .answer');
  assert.equal(await q('.answer img, .answer a, .answer script').count(), 0);
  await click('작업 진행 상황 열기');
  assert.equal(await q('#monitor .review-line').count(), 0);
  await click('패널 닫기');
  ok('후속 답변에서 과거 검토 분리, 외부 HTML 비활성화');
  await click('업무 양식');
  await click('새 양식 만들기');
  await q('#content input').fill('담당자 확인');
  await q('#content textarea').fill('담당자를 정리해 줘.');
  await click('양식 저장');
  await btn('담당자 확인').waitFor();
  await page.reload();
  await visible('#connectionDot[data-state=ready]');
  await click('업무 양식');
  await page.getByRole('button', { name: '편집 · 담당자 확인' }).click();
  await q('#content input').fill('담당자 확인 수정');
  await click('양식 저장');
  await click('담당자 확인 수정');
  assert.match(await q('#prompt').inputValue(), /담당자를 정리/);
  await click('업무 양식');
  await page.getByRole('button', { name: '삭제 · 담당자 확인 수정' }).click();
  await q('.ext-confirm').getByText('삭제', { exact: true }).click();
  await page.getByRole('button', { name: /^삭제 ·/ }).waitFor({ state: 'hidden' });
  await page.keyboard.press('Escape');
  ok('고급 설정 전환, 양식 저장·복원·편집·삭제');
  const reverse = await app('local', 'work');
  await load(reverse);
  await choose('chat');
  const start = calls.length;
  await send('직접 답변');
  await visible('.answer');
  assert.equal(calls.length, start + 1);
  assert(!calls.at(-1).messages[0].content.includes('메인 에이전트'));
  ok('저장된 자동 모드보다 도구 없이 답변 우선');
  await choose('work');
  await send('지연 시험');
  await newConversation();
  await visible('#runBar [data-do=recent]');
  await click('중단');
  await q('#runBar').waitFor({ state: 'hidden' });
  await page.waitForTimeout(1200);
  assert.equal(calls.length, start + 2);
  ok('다른 대화에서 진행 확인, 중단 후 하위 작업 억제');
  await click('업무 도구');
  await q('#content').getByRole('button', { name: '숫자 계산', exact: true }).click();
  await visible('#attachments .attachment');
  assert.equal(await q('#prompt').inputValue(), '');
  await click('숫자 계산 제거');
  await click('고급 설정');
  await click('실행 모드 및 수동 분할');
  await click('수동 분할');
  await send('첫 작업\n둘째 작업');
  await q('.agent-result').nth(1).waitFor();
  assert.match(await q('.response:last-child .assistant').innerText(), /AI 생성/);
  ok('업무 도구 이름과 선택 해제, 고급 수동 분할');
  for (const saved of ['chat', 'work', 'deep']) {
    const pool = await app('local', saved);
    await load(pool);
    await click('고급 설정');
    await q('#followModel').check();
    await page.keyboard.press('Escape');
    await send('금요일 오후 3시 일정');
    await visible('.response .answer');
    const name = { chat: '도구 없이 답변', work: '알아서 처리', deep: '원문과 다시 대조' };
    assert.equal(await q('.response .mode-label').last().innerText(), name[saved]);
    for (const selected of ['chat', 'work', 'deep']) {
      await choose(selected);
      const count = calls.length;
      await send('금요일 오후 3시를 확인해 줘.');
      await visible('.response:last-child .answer');
      // The draft can render before deep review has completed.
      await page.waitForFunction(() => !operation && !confirming);
      assert.equal(await q('.response .mode-label').last().innerText(), name[selected]);
      assert.equal(calls.length - count, selected === 'deep' ? 2 : 1);
      assert.equal(await q('.response:last-child .review-box').count(), selected === 'deep' ? 1 : 0);
      if (selected === 'chat') assert(!calls[count].messages[0].content.includes('메인 에이전트'));
    }
  }
  ok('자동 배정 모델 설정 복원 3종 및 사용자 지정 모드 3×3 조합');
  const preset = await app('local', null, 'default');
  await load(preset);
  await send('미리 지정한 모델');
  await visible('.answer');
  assert.equal(calls.at(-1).model, 'Org/7B');
  await click('대화 옵션');
  const exportFile = page.waitForEvent('download');
  page.once('dialog', (d) => d.accept());
  await click('대화 파일로 저장');
  const exported = fs.readFileSync(await (await exportFile).path(), 'utf8');
  assert.match(exported, /미리 지정한 모델/);
  assert.match(exported, /^## 답변 · AI 생성$/m);
  assert.match(exported, /금요일 오후 3시/);
  ok('관리자 기본 모델 지정과 대화 파일 저장');
  const multi = await app('local', null, true);
  await load(multi, 'waiting');
  await visible('#repair');
  await q('#repair').click();
  await q('#modelSearch').fill('NONE');
  await q('#modelSearch').press('Enter');
  assert(await q('#modelSearch').isVisible());
  await q('#modelSearch').fill('Org');
  await q('#modelSearch').press('Enter');
  assert(await q('#modelSearch').isVisible());
  await q('#modelSearch').press('ArrowDown');
  assert.equal(await q('#modelResults .highlight').count(), 1);
  await q('#modelSearch').fill('35B');
  await q('#modelSearch').press('Enter');
  await visible('#connectionDot[data-state=ready]');
  await send('질문 테스트');
  await visible('.answer');
  assert.equal(calls.at(-1).model, 'Org/Qwen-35B');
  ok('부분 검색 후 Enter로 실제 전체 ID 선택');
  await click('고급 설정');
  await q('#advancedPane [data-do="models"]').click();
  await q('.custom-model summary').click();
  assert(await q('.custom-model input').isVisible());
  await q('#modelSearch').fill('7B');
  await q('#modelSearch').press('Enter');
  await q('#upload').setInputFiles('ui/app-icon.png');
  await visible('.attachment');
  await choose('chat');
  await send('이미지 분석');
  await page.getByText('이미지를 읽을 수 없는 모델이에요').waitFor();
  await page.keyboard.press('Escape');
  const partial = await app('local', null, 'partial');
  await load(partial);
  await send('연결된 서버');
  await visible('.answer');
  await click('사내 AI 연결');
  await q('.server-row[data-online=false]').waitFor();
  assert.equal(await q('.server-row').count(), 2);
  await page.keyboard.press('Escape');
  ok('직접 입력 유지, 텍스트 전용 모델 이미지 차단, 부분 장애 시 정상 서버 사용');
  online = false;
  const offline = await app('local');
  await load(offline, 'error');
  assert((await q('#send').isDisabled()) && (await q('#repair').isVisible()));
  await snap('06-offline-desktop');
  await page.setViewportSize({ width: 390, height: 844 });
  await q('#prompt').fill('자료 정리');
  assert(await q('#send').isDisabled());
  await snap('04-offline');
  assert(await q('#copyConnectionIssue').isVisible());
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await click('담당자에게 전달할 오류 복사');
  const supportText = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(supportText, /사내 AI/);
  assert(!/127\.0|자료 정리|https?:|\/v1/.test(supportText));
  ok('사내 AI 연결 오류 복사에 주소나 작성 중인 문장이 포함되지 않음');
  await click('연결 설정');
  await visible('#quickUrl');
  assert.match(await q('#quickUrl').evaluate((e) => e.form.innerText), /암호화 없이.*앱을 제거해도.*PRIVACY.md/);
  await click('연결 확인 후 저장');
  await page.getByText(/저장하지 않았어요/).waitFor();
  await page.keyboard.press('Escape');
  online = true;
  await page.waitForTimeout(1050);
  await click('다시 확인');
  await visible('#connectionDot[data-state=ready]');
  assert.equal(await q('#prompt').inputValue(), '자료 정리');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await snap('05-mobile');
  await q('#connection').click();
  await click('연결 확인 후 저장');
  await q('#modal').waitFor({ state: 'hidden' });
  assert.equal(await q('#prompt').inputValue(), '자료 정리');
  ok('간편 연결 실패 시 저장 방지와 정상 연결 저장');
  await page.setViewportSize({ width: 330, height: 740 });
  await q('.top .theme').click();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 330);
  await q('.top .theme').click();
  ok('390px 연결 실패, 재연결, 질문 유지');
  await page.setViewportSize({ width: 1366, height: 768 });
  const pdf = await context.newPage();
  await pdf.setContent('<p>PDF content 37</p><p>한글 문서</p>');
  await pdf.pdf({ path: path.join(cfg, 'sample.pdf') });
  await pdf.close();
  execFileSync('python3', [
    '-c',
    [
      'import zipfile,sys,os',
      'os.chdir(sys.argv[1])',
      'with zipfile.ZipFile("sample.docx","w",zipfile.ZIP_DEFLATED) as z:',
      ' z.writestr("word/document.xml",\'<w:document xmlns:w="urn:test"><w:p><w:t>Word 38</w:t></w:p></w:document>\')',
      'with zipfile.ZipFile("sample.xlsx","w",zipfile.ZIP_DEFLATED) as z:',
      ' z.writestr("xl/workbook.xml",\'<workbook xmlns:r="urn:test"><sheet name="Sales" r:id="id1"/></workbook>\')',
      ' z.writestr("xl/_rels/workbook.xml.rels",\'<Relationships><Relationship Id="id1" Target="worksheets/sheet1.xml"/></Relationships>\')',
      ' z.writestr("xl/worksheets/sheet1.xml",\'<worksheet><row><c r="A1" t="inlineStr"><is><t>Value</t></is></c><c r="B1"><v>39</v></c></row></worksheet>\')',
      'open("sample.csv","w").write("item,40")',
    ].join('\n'),
    cfg,
  ]);
  await q('#upload').setInputFiles(['pdf', 'docx', 'xlsx', 'csv'].map((ext) => path.join(cfg, 'sample.' + ext)));
  await visible('.attachment');
  if (await q('dialog[open]').count()) throw Error(await q('dialog[open]').innerText());
  assert.equal(await q('.attachment').count(), 4);
  await click('sample.csv');
  await snap('07-preview');
  await q('.preview-text').fill('edited,41 @hidden.command');
  await click('이 내용 사용');
  await q('#send').click();
  await click('첨부하고 보내기');
  await visible('.answer');
  const payload = calls.at(-1).messages.at(-1).content;
  for (const part of ['PDF content 37', '한글 문서', 'Word 38', 'Value\t39', 'edited,41'])
    assert(payload.includes(part), payload);
  assert(!payload.includes('item,40'));
  assert(!(await page.evaluate(() => JSON.stringify(sessionStorage))).includes('edited,41'));
  ok('PDF, DOCX, XLSX, CSV 로컬 추출과 미리보기 편집, 자료 재전송 방지');
  await q('#upload').setInputFiles('ui/app-icon.png');
  await visible('.attachment');
  await send('사진 설명');
  await click('도구 없이 답변으로 변경');
  await q('#send').click();
  await click('첨부하고 보내기');
  await page.getByText('이미지 수신 완료', { exact: true }).first().waitFor();
  assert.match(calls.at(-1).messages.at(-1).content[1].image_url.url, /^data:image\/jpeg;base64,/);
  ok('이미지 전송 방식 확인 및 실제 멀티모달 요청 구조');
  await choose('work');
  await q('#upload').setInputFiles(path.join(cfg, 'sample.csv'));
  await visible('.attachment');
  const beforeApproval = calls.length;
  await send('승인 시험');
  await click('첨부하고 보내기');
  await page.getByText('도구 실행 승인').waitFor();
  await click('취소');
  await visible('.response:last-child .inline-error');
  assert.equal(calls.length, beforeApproval + 1);
  ok('문서 내 명령 무시, 분석 중 도구 사전 승인과 취소');
  await newConversation();
  await send('지연 시험');
  await visible('#runBar');
  await page.reload();
  await visible('#connectionDot[data-state=ready]');
  await q('.response .inline-error')
    .filter({ hasText: /답변을 받는 중 화면이 닫혔어요|답변 연결이 끊겼어요/ })
    .first()
    .waitFor();
  assert.match(await q('.bubble').last().innerText(), /지연 시험$/);
  ok('요청 중 새로고침 시 원 질문과 중단 안내 복원');
  // The reload test leaves a slow provider response in flight. Isolate that
  // process before checking follow-up call counts against the shared mock.
  const previousApp = children.at(-1);
  const exited = once(previousApp, 'exit');
  previousApp.kill();
  await exited;
  const guided = await app('local');
  await load(guided);
  const pick = (label) => q('.guide-pick[data-choice="' + label + '"]').click();
  const answered = async () => {
    await visible('.response:last-child .answer');
    await visible('.response:last-child .guide');
  };
  const fresh = newConversation;
  const lastPrompt = () => calls.at(-1).messages.at(-1).content;
  const initial = calls.length;
  await q('#upload').setInputFiles(path.join(cfg, 'sample.csv'));
  await visible('.attachment');
  await send('이번 달 생산 실적 분석해줘');
  await visible('.clarify .guide[data-kind=focus]');
  assert.equal(calls.length, initial);
  assert.equal(await q('.guide-pick').count(), 4);
  assert.equal(await q('.guide-badge').count(), 1);
  await snap('09-clarify');
  await pick('실적 저하 원인 분석');
  await click('첨부하고 보내기');
  await answered();
  assert.match(lastPrompt(), /이번 달 생산 실적 분석해줘\n실적 저하 원인 분석/);
  assert(lastPrompt().includes('item,40'));
  assert.equal(calls.length, initial + 1);
  assert(!(await q('#messages').innerText()).includes('VIBDLE_NEXT'));
  await q('.guide').scrollIntoViewIfNeeded();
  await page.mouse.move(5, 5);
  await snap('10-analysis');
  await click('그래프로 보기');
  await visible('.chart-row');
  assert.equal(await q('.chart-row').count(), 2);
  await q('.guide-chart select').selectOption('1');
  assert.equal(await q('.chart-row b').first().innerText(), '950');
  await snap('11-graph');
  await page.keyboard.press('Escape');
  assert.equal(calls.length, initial + 1);
  const horizontal = await page.evaluate(() => {
    const container = document.createElement('div');
    container.innerHTML =
      '<div class="answer"><table><tr><th>지표</th><th>A라인</th><th>B라인</th></tr><tr><td>생산량</td><td>950</td><td>1120</td></tr><tr><td>변화</td><td>-250 (-20%)</td><td>+20</td></tr><tr><td>시간</td><td>65</td><td>25</td></tr></table></div>';
    const chart = chartData(container);
    return { chart, actions: standardActions({ prompt: '생산 실적 분석' }, chart) };
  });
  assert.deepEqual(horizontal.chart.labels, ['A라인', 'B라인']);
  assert.deepEqual(
    horizontal.chart.columns.map((col) => col.numbers),
    [
      [950, 1120],
      [65, 25],
    ]
  );
  assert(horizontal.actions.includes('A라인 상세 분석'));
  ok('분석 방향 질문, 첨부 보존, AI 맞춤 선택지 및 가로·세로 표 그래프');
  await pick('A라인 상세 분석');
  await answered();
  assert.equal(calls.length, initial + 2);
  assert.equal(lastPrompt(), 'A라인 상세 분석');
  assert(!JSON.stringify(calls.at(-1).messages.slice(1)).includes('VIBDLE_NEXT'));
  assert(!JSON.stringify(calls.at(-1)).includes('item,40'));
  assert.equal(await q('.guide').count(), 1);
  await click('다른 형식');
  await q('#content').getByRole('button', { name: '보고서 작성', exact: true }).click();
  await visible('.clarify .guide[data-kind=audience]');
  await page.mouse.move(5, 5);
  await snap('12-audience');
  assert.equal(calls.length, initial + 2);
  await pick('팀장 보고용');
  await answered();
  assert.match(lastPrompt(), /^보고서 작성\n팀장 보고용$/);
  await click('선택 변경');
  await q('#content').getByRole('button', { name: '임원 보고용' }).click();
  await answered();
  assert.match(lastPrompt(), /팀장 보고용.*임원 보고용/);
  await page.reload();
  await visible('#connectionDot[data-state=ready]');
  await send('보고서 작성');
  await answered();
  assert.match(lastPrompt(), /^보고서 작성\n임원 보고용/);
  await fresh();
  await send('보고서 작성');
  await visible('.clarify .guide');
  await click('직접 입력');
  assert(await q('#prompt').evaluate((e) => document.activeElement === e));
  await send('협력사에 전달할 내용만 한 문단으로');
  await answered();
  assert.equal(lastPrompt(), '보고서 작성\n협력사에 전달할 내용만 한 문단으로');
  ok('연속 선택, 전달 대상 변경과 기억, 새 대화 분리, 선택 대신 자유 입력');
  await fresh();
  await send('메일 작성');
  await visible('.clarify');
  await page.reload();
  await visible('.clarify');
  await click('원래 질문 수정');
  assert.equal(await q('#prompt').inputValue(), '메일 작성');
  await send('메일 작성');
  await pick('알아서 진행');
  await pick('예시 자료로 연습');
  await answered();
  assert.match(lastPrompt(), /메일 작성\n알아서 진행/);
  await q('#prompt').fill('작성하던 문장');
  const label = await q('.guide-pick').first().getAttribute('data-choice');
  await pick(label);
  await click('취소');
  assert.equal(await q('#prompt').inputValue(), '작성하던 문장');
  await pick(label);
  await click('입력창에 추가');
  await page.waitForFunction((text) => document.getElementById('prompt').value.includes(text), label);
  assert.equal(await q('#prompt').inputValue(), '작성하던 문장\n' + label);
  ok('확인 질문 복원과 수정, 알아서 진행, 직접 작성 중인 초안 보호');
  await fresh();
  const beforeBlank = calls.length;
  await send('보고서 작성해줘');
  await pick('팀장 보고용');
  await pick('빈 양식 만들기');
  await answered();
  assert.doesNotMatch(await q('.response .assistant').innerText(), /AI 생성/);
  const blank = page.waitForEvent('download');
  await pick('양식 저장');
  assert.equal((await blank).suggestedFilename(), 'Vibdle-빈-양식.md');
  const blankText = fs.readFileSync(await (await blank).path(), 'utf8');
  assert.match(blankText, /팀장 보고용.*보고 제목/);
  assert(!/\d/.test(blankText));
  assert.equal(calls.length, beforeBlank);
  await q('#upload').setInputFiles(path.join(cfg, 'sample.csv'));
  await pick('첨부 자료로 양식 채우기');
  await click('첨부하고 보내기');
  await q('.response').nth(1).waitFor();
  await answered();
  assert.match(lastPrompt(), /양식 채우기[\s\S]*item,40/);
  ok('사실을 만들지 않는 빈 양식 저장, 자료 첨부 후 양식 채우기');
  await fresh();
  await send('이번 달 생산 실적 분석해줘');
  const chooser = page.waitForEvent('filechooser');
  await pick('파일 첨부');
  await (await chooser).setFiles(path.join(cfg, 'sample.csv'));
  await pick('첨부 자료로 분석');
  await pick('전체 실적 요약');
  await click('첨부하고 보내기');
  await answered();
  assert.match(lastPrompt(), /이번 달 생산 실적 분석해줘\n전체 실적 요약/);
  ok('질문 뒤 첨부, 분석 방향 선택 및 전송 확인');
  await fresh();
  await send('회의 메모 정리');
  await answered();
  assert.equal(await q('[data-choice="회의실 예약 요청"]').count(), 0);
  assert.equal(await q('.guide-pick[data-origin=ai]').count(), 3);
  assert.equal(await q('.guide-pick').first().getAttribute('data-choice'), '행사 준비물 정리');
  await click('다른 형식');
  await q('#content').getByRole('button', { name: '담당자별 할 일 정리' }).waitFor();
  await q('#content').getByRole('button', { name: '공유 메일 초안 작성' }).click();
  await pick('정중하고 간결하게');
  await answered();
  assert.match(lastPrompt(), /공유 메일 초안 작성\n정중하고 간결하게/);
  await click('다른 형식');
  await q('#content').getByRole('button', { name: '보고서 작성', exact: true }).click();
  await pick('임원 보고용');
  await answered();
  assert.match(lastPrompt(), /^보고서 작성\n임원 보고용/);
  ok('추천이 가득 차도 메일과 보고서로 전환, 예약 요청 제외');
  await fresh();
  const beforeSuggestion = suggestions.length;
  await send('종이비행기 실험 수업');
  await answered();
  assert.equal(suggestions.length, beforeSuggestion + 1);
  assert.equal(suggestions.at(-1).messages.length, 2);
  assert.equal(suggestions.at(-1).max_tokens, 512);
  assert.equal(suggestions.at(-1).stream, false);
  assert.equal(suggestions.at(-1).tools, undefined);
  assert.equal(await q('.guide-pick[data-origin=ai]').count(), 3);
  assert.equal(await q('[data-choice="메일 발송"]').count(), 0);
  await pick('종이비행기 비행 거리 기록지 만들기');
  await answered();
  assert.equal(lastPrompt(), '종이비행기 비행 거리 기록지 만들기');
  assert.equal(suggestions.length, beforeSuggestion + 2);
  const suggestionInput = JSON.parse(suggestions.at(-1).messages.at(-1).content.split('\n')[0]);
  assert.deepEqual(suggestionInput.earlierRequests, ['종이비행기 실험 수업']);
  assert.equal(suggestionInput.goal, '종이비행기 실험 수업');
  await q('.guide-context summary').click();
  assert.match(await q('.guide-context').innerText(), /종이비행기 실험 수업[\s\S]+비행 거리 기록지 만들기/);
  assert.match(suggestionInput.answer, /기록지입니다/);
  assert.match(suggestionInput.previousAnswer, /비행 거리를/);
  assert.equal(await q('[data-choice="종이비행기 비행 거리 기록지 만들기"]').count(), 0);
  assert.equal(await q('.guide-pick[data-origin=ai]').count(), 3);
  assert.deepEqual(
    await page.evaluate(() =>
      activeChat()
        .entries.at(-1)
        .calls.map((c) => c.purpose || 'answer')
    ),
    ['criteria', 'answer', 'suggestions', 'screen', 'plan']
  );
  await pick('모둠별 거리 비교표 만들기');
  await answered();
  await click('선택 변경');
  await q('#content').getByRole('button', { name: '접는 각도별 관찰 질문 쓰기', exact: true }).waitFor();
  await q('#content').getByRole('button', { name: '실험 결과 발표용 문장 쓰기', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await click('전체에 반영');
  await answered();
  assert.match(lastPrompt(), /처음 요청한 형식과 범위.*전체 결과물/);
  assert.equal(await page.evaluate(() => activeChat().entries.at(-1).decision.origin), 'local');
  await click('직접 입력');
  const beforeFailure = suggestions.length;
  await send('제안 서버 장애');
  await answered();
  assert.equal(suggestions.length, beforeFailure + 1);
  await visible('.guide[data-kind=fallback]');
  assert.equal(await q('.guide-pick[data-origin=ai]').count(), 0);
  assert.match(await q('.answer').last().innerText(), /회의 안내/);
  assert(!JSON.stringify(suggestions).includes('item,40'));
  ok('보완 요청에 맥락만 전달, 다른 업무로 연속 선택, 중복 방지, 제안 서버 장애 시 답변 보존');
  await fresh();
  await send('원인 검토');
  await answered();
  await pick('현재 자료로 보고서 작성');
  await pick('실무자 공유용');
  await answered();
  assert.equal(lastPrompt(), '현재 자료로 보고서 작성\n실무자 공유용');
  ok('AI가 추가 자료를 요구해도 현재 자료로 계속 작성');
  await fresh();
  for (const [index, value] of ['잘못된 계획', '본문 없음'].entries()) {
    const start = calls.length;
    if (!index) {
      await q('#upload').setInputFiles(path.join(cfg, 'sample.csv'));
      await visible('.attachment');
    }
    await send(value);
    if (!index) await click('첨부하고 보내기');
    await visible('.guide[data-kind=recovery]');
    assert(!(await q('#messages').innerText()).includes('VIBDLE_NEXT'));
    await pick('도구 없이 계속');
    await click('취소');
    assert.equal(calls.length, start + 1);
    await pick('도구 없이 계속');
    await click('도구 없이 요청하기');
    if (!index) await click('첨부하고 보내기');
    await answered();
    assert.equal(calls.length, start + 2);
    assert(!calls.at(-1).messages[0].content.includes('메인 에이전트'));
    assert(!calls.at(-1).messages[0].content.includes('결과물 작성 지침'));
    if (!index) assert(lastPrompt().includes('item,40'));
    assert.equal(await q('#mode').innerText(), '알아서 처리');
    await fresh();
  }
  ok('등록되지 않은 스킬 및 본문 누락 시 재요청 취소와 일회성 복구');
  await send('비율 160% 분석');
  await answered();
  const caution = await q('.language-warning').innerText();
  assert(caution.includes(`60% · 14.2개/분 · ${examplePhone}`));
  assert(!caution.includes('160%'));
  await pick('새로 추가된 수치와 연락처 빼고 다시 작성');
  await answered();
  assert.equal(lastPrompt(), '새로 추가된 수치와 연락처 빼고 다시 작성');
  ok('답변에 새로 등장한 비율, 속도와 연락처 표시 및 재작성');
  await fresh();
  await fresh();
  await choose('chat');
  await send('긴 내용 요청');
  await answered();
  await visible('#guideJump');
  await click('선택지 보기');
  await q('#guideJump').waitFor({ state: 'hidden' });
  assert(
    await q('.guide-pick')
      .first()
      .evaluate((el) => el === document.activeElement)
  );
  ok('긴 답변의 시작 위치와 선택지 바로가기');
  await send('일정 논의');
  await answered();
  const question = q('.response:last-child[data-stage=question]');
  await question.getByRole('button', { name: '답변 입력' }).click();
  assert(await q('#prompt').evaluate((el) => document.activeElement === el));
  assert.equal(await question.getByRole('button', { name: /^(저장|다듬기)$/ }).count(), 0);
  await question.getByText('실행 정보', { exact: true }).click();
  const questionFile = page.waitForEvent('download');
  await question.getByRole('button', { name: '질문만 저장' }).click();
  assert.equal((await questionFile).suggestedFilename(), 'Vibdle_AI생성_확인질문.md');
  await pick('오전 회의');
  await answered();
  assert(
    await q('.response:last-child')
      .getByRole('button', { name: /^(?:검토 후 )?저장$/ })
      .isVisible()
  );
  assert.equal(lastPrompt(), '오전 회의');
  await send('스트림 점검');
  await answered();
  assert.equal(await q('.answer').last().innerText(), '응답 본문');
  assert.equal(await q('[data-choice="공정별 현황"]').count(), 1);
  await send('오류점검');
  await answered();
  assert.equal(await q('[data-choice="점검 순서 정리"]').count(), 1);
  assert(!JSON.stringify(await page.evaluate(() => ({ ...sessionStorage }))).includes('VIBDLE_NEXT'));
  ok('AI가 되묻는 경우, 분할 스트림, 형식 오류 시 업무별 대체 선택지');
  await choose('work');
  await send('안전성 점검');
  await answered();
  assert.equal(await q('[data-choice="메일 발송"],[data-choice="@stats.summary"]').count(), 0);
  assert.equal(await q('[data-choice="항목별 통계 확인"]').count(), 1);
  const planned = calls.length;
  await pick('항목별 통계 확인');
  await page.getByText('도구 실행 승인').waitFor();
  await click('취소');
  await visible('.response:last-child .inline-error');
  assert.equal(calls.length, planned + 1);
  assert.equal(await q('.guide[data-kind=failure]').count(), 1);
  await pick('다시 시도');
  await click('취소');
  await q('dialog.ext-confirm').waitFor({ state: 'detached' });
  assert.equal(calls.length, planned + 1);
  ok('위험 문구·도구 ID·중복 제거, 선택 후 도구 승인 취소와 실패 복구');
  await fresh();
  await click('고급 설정');
  await q('#guideSize').selectOption('3');
  await page.keyboard.press('Escape');
  await send('보고서 작성');
  await visible('.clarify');
  assert.equal(await q('.guide-pick').count(), 3);
  await click('고급 설정');
  const beforeOff = suggestions.length;
  await q('#guideSize').selectOption('0');
  await page.keyboard.press('Escape');
  assert.equal(await q('#prompt').inputValue(), '보고서 작성');
  await q('#send').click();
  await visible('.answer');
  assert.equal(await q('.guide').count(), 0);
  assert(!calls.at(-1).messages[0].content.includes('결과물 작성 지침'));
  assert.equal(suggestions.length, beforeOff);
  await page.reload();
  await visible('#connectionDot[data-state=ready]');
  assert.equal(await q('.guide').count(), 0);
  await click('고급 설정');
  await q('#guideSize').selectOption('4');
  await page.keyboard.press('Escape');
  assert.equal(await q('.guide-pick').count(), 4);
  ok('고급 설정에서 3개·4개·끄기, 초안 및 설정 복원, 비활성 시 모델 지침 제외');
  await fresh();
  await page.setViewportSize({ width: 390, height: 844 });
  await send('이번 달 생산 실적 분석해줘');
  await visible('.guide[data-kind=source]');
  await pick('예시 자료로 연습');
  await answered();
  assert.match(lastPrompt(), /가상의 예시/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await q('.guide').scrollIntoViewIfNeeded();
  await snap('13-mobile-guide');
  await q('.top .theme').click();
  await snap('14-dark-guide');
  await q('.top .theme').click();
  await page.setViewportSize({ width: 1366, height: 768 });
  ok('자료가 없을 때의 안내, 모바일 너비와 어두운 화면에서 선택지 표시');
  await load(await app('local'));
  const startAdapt = suggestions.length;
  await send('봄 풍경 묘사');
  await answered();
  assert.equal(incompatible, 1);
  assert.equal(await q('.answer').last().innerText(), '봄 풍경 묘사 완료');
  assert.deepEqual(
    suggestions.slice(startAdapt).map((s) => s.max_completion_tokens),
    [512, 4096]
  );
  assert.equal(await q('.guide-pick[data-origin=ai]').count(), 3);
  assert(!JSON.stringify(await page.evaluate(() => activeChat())).includes('PRIVATE'));
  const details = await page.evaluate(() => activeChat().entries.at(-1).calls);
  assert.deepEqual(
    details.map((c) => c.purpose || 'answer'),
    ['criteria', 'answer', 'suggestions', 'suggestions', 'screen', 'plan']
  );
  await page.getByText('실행 정보', { exact: true }).last().click();
  assert.match(await q('.token-usage').last().innerText(), /선택지 생성 2회/);
  assert.match(await q('.token-usage').last().innerText(), /선택지 검증 1회/);
  const beforePlan = calls.length;
  await pick('봄 풍경 색채 분석');
  await answered();
  assert.equal(calls.length, beforePlan + 2);
  assert.match(await q('.answer').last().innerText(), /연두색/);
  assert.equal(suggestions.length, startAdapt + 4);
  assert(suggestions.slice(startAdapt + 1).every((s) => s.max_completion_tokens === 4096 && !s.tools));
  assert(calls.slice(beforePlan).every((c) => c.max_completion_tokens && !c.max_tokens));
  await pick('봄 풍경 시 쓰기');
  await answered();
  assert.equal(suggestions.length, startAdapt + 5);
  assert.match(suggestions.at(-1).messages.at(-1).content, /한 줄에 하나씩/);
  assert.equal(suggestions.at(-1).max_completion_tokens, 4096);
  assert.equal(await q('.guide-pick[data-origin=ai]').count(), 2);
  assert(await q('#prompt').isEditable());
  await snap('15-adaptation');
  ok('출력 매개변수 전환, 추론 잘림 복구, SSE와 배열 응답, 계획 오류와 목록 형식 복구, 다음 요청에서 설정 재사용');
  await load(await app('local'));
  const beforeLimit = suggestions.length;
  await send('출력 한도 시험');
  await answered();
  assert.equal(capped, 1);
  assert.equal(suggestions.length, beforeLimit + 1);
  assert.equal(suggestions.at(-1).max_tokens, 256);
  assert.equal(await q('.guide-pick[data-origin=ai]').count(), 0);
  assert.deepEqual(
    await page.evaluate(() =>
      activeChat()
        .entries.at(-1)
        .calls.map((c) => c.maxTokens)
    ),
    [1024, 256, 256, 256]
  );
  const beforeExample = calls.length;
  await send('작업 예시 복사');
  await answered();
  assert.equal(calls.length, beforeExample + 2);
  assert(calls.slice(beforeExample).every((c) => c.max_tokens === 256 && !c.tools));
  assert.equal(suggestions.length, beforeLimit + 3);
  assert.equal(await q('.guide-pick[data-origin=ai]').count(), 2);
  assert.equal(await q('[data-choice="메일 발송"],[data-choice="@stats.summary"]').count(), 0);
  assert.match(await q('.answer').last().innerText(), /작업 초안입니다/);
  const beforeRevision = revisions.length;
  await pick('작업 초안 줄이기');
  await answered();
  assert.equal(revisions.length, beforeRevision + 1);
  assert(!revisions.at(-1).tools);
  assert.match(await q('.answer').last().innerText(), /짧은 초안입니다/);
  assert.equal(
    await page.evaluate(
      () =>
        activeChat()
          .entries.at(-1)
          .calls.filter((c) => c.purpose === 'revision').length
    ),
    1
  );
  assert.deepEqual(calls.at(-1).chat_template_kwargs, { enable_thinking: false });
  assert(!JSON.stringify(await page.evaluate(() => activeChat())).includes('PRIVATE'));
  ok('서버 출력 한도 자동 적용, 같은 한도로 재호출 방지, 계획 예시 복사 복구, 안전한 선택지 합치기');
  const shared = await app('local');
  await load(shared);
  const history = await page.evaluate(() => {
    const turns = Array.from({ length: 12 }, (_, i) => ({ prompt: '요청' + i, reply: '답' + i, guided: i > 0 }));
    return JSON.parse(chatBody('작업', model, 16384, turns, language, { guidance: true, guided: true })).history;
  });
  assert.equal(history.length, 16);
  assert.deepEqual([history[0].content, history[2].content, history.at(-1).content], ['요청0', '요청5', '답11']);
  await send('화분 관리표 작성');
  await answered();
  const labels = await q('.guide-pick[data-origin=ai]').evaluateAll((bs) => bs.map((b) => b.dataset.choice));
  assert.equal(labels[0], '화분 관리표 완성하기');
  assert(labels.includes('급수 주기 누락 점검하기'));
  assert(labels.filter((s) => /줄이기|간결/.test(s)).length <= 1);
  assert(labels.filter((s) => /어조|부드럽/.test(s)).length <= 1);
  ok('긴 대화의 첫 목표 유지와 비슷한 편집 제안 보완');
  await fresh();
  await send('시간 재질문');
  await answered();
  assert(await question.getByRole('button', { name: '답변 입력' }).isVisible());
  assert.equal(await question.getByRole('button', { name: /^(?:검토 후 )?저장$/ }).count(), 0);
  ok('AI 확인 질문과 완성본 구분 및 질문 별도 저장');
  await fresh();
  const twin = await context.newPage();
  twin.setDefaultTimeout(5000);
  twin.on('pageerror', (e) => errors.push(e.message));
  await twin.goto(shared);
  await twin.locator('#connectionDot[data-state=ready]').waitFor();
  const both = async (a, b) => {
    await Promise.all([
      send(a),
      (async () => {
        await twin.locator('#prompt').fill(b);
        await twin.locator('#send').click();
      })(),
    ]);
    await Promise.all([answered(), twin.locator('.response:last-child .guide').waitFor()]);
  };
  await both('두탭 가', '두탭 나');
  for (const [tab, tag] of [
    [page, '가'],
    [twin, '나'],
  ]) {
    assert.equal(await tab.locator('.answer').last().innerText(), '두탭 ' + tag + ' 처리 완료');
  }
  ok('같은 서버 두 탭의 동시 요청과 답변 분리');
  await both('안전성 점검', '안전성 점검');
  await Promise.all(
    [page, twin].map(async (tab) => {
      await tab.locator('.guide-pick[data-choice="항목별 통계 확인"]').click();
      await tab.getByText('도구 실행 승인').waitFor();
    })
  );
  await click('취소');
  await visible('.response:last-child .inline-error');
  assert(await twin.getByText('도구 실행 승인').isVisible());
  await twin.getByRole('button', { name: '취소', exact: true }).click();
  await twin.locator('.response:last-child .inline-error').waitFor();
  await twin.close();
  ok('서로 다른 탭의 도구 승인과 취소 분리');
  await fresh();
  const beforeDirection = calls.length;
  await q('#upload').setInputFiles(path.join(cfg, 'sample.csv'));
  await visible('.attachment');
  await send('전시 관람객 데이터 분석');
  await visible('.clarify .guide-pick[data-origin=ai]');
  assert.equal(calls.length, beforeDirection);
  assert.equal(suggestions.at(-1).tools, undefined);
  assert(!JSON.stringify(suggestions.at(-1)).includes('item,40'));
  await click('기본 선택지');
  assert.equal(await q('.clarify .guide-pick[data-origin=ai]').count(), 0);
  await click('AI 선택지');
  await pick('관람객 변동 원인 탐색');
  await click('첨부하고 보내기');
  await answered();
  assert.match(lastPrompt(), /전시 관람객 데이터 분석\n관람객 변동 원인 탐색/);
  assert(lastPrompt().includes('item,40'));
  assert.equal(await page.evaluate(() => activeChat().entries.at(-1).decision.origin), 'ai');
  ok('질문에 맞춘 AI 분석 방향, 기본 선택지 전환과 첨부 재확인');
  await q('#prompt').fill('임시 메모');
  await click('다른 AI 제안');
  await visible('[data-choice="전시 운영 보고서 작성"]');
  assert.equal(await q('#prompt').inputValue(), '임시 메모');
  assert(!JSON.stringify(suggestions.at(-1)).includes('임시 메모'));
  assert.equal(
    await q('[data-choice="관람 시간대 표 만들기"],[data-choice="메일 발송"],[data-choice="@stats.summary"]').count(),
    0
  );
  assert.equal(calls.length, beforeDirection + 1);
  const moreInput = JSON.parse(suggestions.at(-1).messages.at(-1).content.split('\n')[0]);
  assert(moreInput.alreadyShown.includes('관람 시간대 표 만들기'));
  await click('이전 제안');
  await visible('[data-choice="관람 시간대 표 만들기"]');
  await click('이전 제안');
  await q('#prompt').fill('');
  await pick('전시 운영 보고서 작성');
  await visible('.clarify .guide-pick[data-origin=ai]');
  assert.equal(calls.length, beforeDirection + 1);
  await pick('관장용 관람객 변화 요약');
  await answered();
  assert.match(lastPrompt(), /^전시 운영 보고서 작성\n관장용 관람객 변화 요약/);
  assert.deepEqual(
    await page.evaluate(() => {
      const e = activeChat().entries.at(-1);
      return [e.priorDecision.origin, e.decision.origin];
    }),
    ['ai', 'ai']
  );
  ok('다른 AI 제안의 반복·도구 문구 제거, 초안 보호와 보고 대상 연속 선택');
  await fresh();
  const beforeChannel = calls.length;
  await send('야외 행사 안내문을 만들어 줘.');
  await visible('.clarify .guide-pick[data-origin=ai]');
  assert.match(suggestions.at(-1).messages.at(-1).content, /16자 이내/);
  assert.deepEqual(
    await q('.clarify .guide-pick[data-origin=ai]').evaluateAll((bs) => bs.map((b) => b.dataset.choice)),
    ['단체 대화방', '행사 게시판']
  );
  assert.equal(calls.length, beforeChannel);
  await pick('단체 대화방');
  await answered();
  assert.equal(lastPrompt(), '야외 행사 안내문을 만들어 줘.\n단체 대화방');
  assert(!lastPrompt().includes('빠르게 알리기'));
  ok('긴 부연 설명을 분리하고 안전한 AI 답만 표시 및 전송');
  await fresh();
  await choose('chat');
  const saveLatest = () =>
    q('.response:last-child .answer-actions')
      .getByRole('button', { name: /^(?:(?:다시 )?검토 후 )?저장$/ })
      .click();
  const contentOf = async (dl) => fs.readFileSync(await (await dl).path(), 'utf8');
  assert.deepEqual(
    await page.evaluate(() => {
      const choice = { origin: 'ai' };
      const state = { entries: [{ prompt: '변동 분석', reply: '분석 결과' }] };
      return [
        '의사결정 리포트 작성',
        '레 포 트 작성',
        '보고서 만들기',
        'Write a report',
        '브리핑 자료 작성',
        '메일을 보고서로 변환',
        '보고서를 이메일로 작성',
        '공유용 전자우편 작성',
        '임원용 리포트',
        '정중한 회신',
        '리포트 수치 대조',
        '이메일 문체 검토',
        '메일 제목 수정',
        '보고서를 표로 정리',
      ].map((label) => openDecisionKind(label, state, choice) || '');
    }),
    ['audience', 'audience', 'audience', 'audience', 'audience', 'audience', 'tone', 'tone', '', '', '', '', '', '']
  );
  assert.deepEqual(
    await page.evaluate((contact) => [
      openDecisionKind('리포트 작성', { preferences: { audience: '팀장 보고용' } }) || '',
      openDecisionKind('메일 작성', { preferences: { tone: '정중하게' } }) || '',
      parseReview('PASS\n검토하지 못함') || null,
      parseReview('{"status":"PASS","reason":"오류"}') || null,
      parseReview('통과').ok,
      parseReview('**보완**\n전체 본문').draft,
      parseReview('확인\n날짜는 언제인가요?').reason,
      !!reviewIssue({ goal: '메일 작성', choices: [], requests: [] }, '감사합니다.\n\n**조정 내역**\n메모'),
      !!reviewIssue({ goal: '메모', choices: [], requests: [] }, contact),
    ], examplePhone),
    ['', '', null, null, true, '전체 본문', '날짜는 언제인가요?', true, true]
  );
  ok('보고서와 리포트, 메일과 전자우편 구분 및 중복 확인 방지');
  assert.deepEqual(
    await page.evaluate(() => {
      const source = '라인,전월,현재,이전 시간,현재 시간\nA라인,1200,950,20,65\nB라인,1100,1120,30,25';
      const draft =
        '|항목|이전|현재|증감|\n|---|---|---|---|\n|생산량|1,200개|950개|-250개|\n|정지 시간|20분|65분|+45분|';
      const changes = verifiedChanges(draft, source);
      const context = { goal: '표로 정리', source, requests: [], choices: [], changes };
      return [
        changes.map((c) => c.delta),
        reviewIssue(context, draft),
        !!reviewIssue(context, draft.replace('-250개', '감소')),
        !!reviewIssue(context, draft.replace('+45분', '+44분')),
        verifiedChanges(draft, '').length,
        verifiedChanges(draft.replace('950개', '955개'), source).length,
        !!reviewIssue(context, draft + '\n주문을preferred'),
        reviewPrompt(context, '시간 부족 시 핵심 단계 생략', '').includes('핵심 기능'),
      ];
    }),
    [[-250, 45], '', true, true, 0, 1, true, true]
  );
  ok('수정 중 사라진 증감량, 잘못된 값과 외국어 혼입을 감지하고 예외 상황도 검토');
  await send('종이비행기 실험 수업');
  await answered();
  await pick('종이비행기 비행 거리 기록지 만들기');
  await answered();
  const original = await page.evaluate(() => activeChat().entries.at(-1).reply);
  const fixed = '종이비행기 수업과 비행 거리 기록지입니다.';
  finalResponses.push('보완\n' + fixed, '{"status":"PASS","evidence":["종이비행기"]}');
  const corrected = page.waitForEvent('download');
  await saveLatest();
  assert.equal(await contentOf(corrected), fixed);
  assert.equal(finalRequests.length, 2);
  assert.equal(finalRequests[0].goal, '종이비행기 실험 수업');
  assert.deepEqual(finalRequests[0].choices, ['종이비행기 비행 거리 기록지 만들기']);
  assert.equal(Object.values(finalRequests[0].draft).join('\n'), original);
  assert.equal(finalRequests[0].reference?.length, 1);
  assert.deepEqual(finalRequests[1].draft, { L1: fixed });
  await visible('[data-quality=pass]');
  assert.equal(await q('.answer').last().innerText(), fixed);
  const repeated = page.waitForEvent('download');
  await saveLatest();
  assert.equal(await contentOf(repeated), fixed);
  const finalRow = q('.response:last-child');
  await finalRow.getByText('실행 정보', { exact: true }).click();
  const beforeCheck = page.waitForEvent('download');
  await finalRow.getByText('검토 전 원문 저장', { exact: true }).click();
  assert.equal(await contentOf(beforeCheck), original);
  assert.match((await beforeCheck).suggestedFilename(), /^Vibdle_AI생성_.+_검토전\.md$/);
  assert.equal(finalRequests.length, 2);
  ok('최초 요청과 선택 이력 대조, 자동 보완과 재검토, 중복 비용 방지와 원문 보존');
  assert.equal(
    await page.evaluate(() =>
      inferWritingStage(activeChat().entries.at(-1), { label: '공유할 문서 준비', origin: 'ai' })
    ),
    'audience'
  );
  assert.deepEqual(
    await page.evaluate(() => {
      const context = { goal: '1분 오프닝 대본을 써 줘', requests: [], choices: [] };
      return [
        scriptTiming(context, '0:00–0:10 음악, 0:05–1:00 목소리').invalid,
        scriptTiming(context, '0:00–1:01 소리').invalid,
        !!reviewIssue(context, '0:00–0:59 음악'),
        scriptTiming({ ...context, requests: ['30초로 줄여 줘'] }, '0:00–0:30') || null,
        reviewPrompt(context, '0:00–1:00', '', true).includes('재검토 판정만'),
        parseReview('{"status":"PASS","verdict":"FIX"}') || null,
        parseReview('{"status":"PASS","draft":"","reason":"오류"}') || null,
      ];
    }),
    [false, true, true, null, true, null, null]
  );
  assert(
    await page.evaluate(() =>
      reviewPrompt({ goal: '빗소리로 시작하는 1분 대본', requests: [], choices: [] }, '0:00–1:00 음악', '').includes(
        '첫 큐'
      )
    )
  );
  assert.deepEqual(
    await page.evaluate(() => {
      const context = { goal: '빗소리로 시작하는 1분 대본', requests: ['1분 분량으로 검수'], choices: [] };
      return [
        !!reviewIssue(context, '효과음과 대본'),
        reviewIssue(context, '0:00–0:10 빗소리\n0:10–1:00 멘트'),
        reviewIssue({ ...context, requests: ['시간 표기 없이 작성'] }, '대본'),
        !reviewPrompt(context, '효과음과 대본', '').includes('통과 (이 단어만 출력)'),
      ];
    }),
    [true, '', '', true]
  );
  ok('모호한 선택 의미 확인, 중첩 음향과 종료 시점, 상충 판정 거부');
  await fresh();
  await send('화분 관리표 작성');
  await answered();
  const draftBefore = await page.evaluate(() => activeChat().entries.at(-1).reply);
  finalResponses.push('보완\n미확인 수정본', '모호한 응답', '누락이 있습니다');
  await saveLatest();
  await visible('[data-quality=hold]');
  assert.equal(finalRequests.length, 5);
  assert.equal(await page.evaluate(() => activeChat().entries.at(-1).reply), draftBefore);
  await click('고급 설정');
  await q('#qualityCheck').uncheck();
  await page.keyboard.press('Escape');
  const direct = page.waitForEvent('download');
  await saveLatest();
  assert.equal(await contentOf(direct), draftBefore);
  assert.equal(finalRequests.length, 5);
  await click('고급 설정');
  await q('#qualityCheck').check();
  await page.keyboard.press('Escape');
  ok('판정 실패 시 미확인 수정본 보류, 원문 복구와 검토 설정');
  await fresh();
  await q('#upload').setInputFiles(path.join(cfg, 'sample.csv'));
  await visible('.attachment');
  await send('첨부한 자료 수치 정리해 줘.');
  await click('첨부하고 보내기');
  await answered();
  await saveLatest();
  await click('취소');
  assert.equal(finalRequests.length, 5);
  finalResponses.push('통과\n1|' + (await page.evaluate(() => activeChat().entries.at(-1).reply.trim().slice(0, 5))));
  const fromDoc = page.waitForEvent('download');
  await saveLatest();
  await click('확인하고 보내기');
  await fromDoc;
  assert.equal(finalRequests.length, 6);
  assert.match(finalRequests.at(-1).source, /item,40/);
  assert(!JSON.stringify(await page.evaluate(() => ({ ...sessionStorage }))).includes('item,40'));
  ok('최종 검토용 문서 재전송 동의, 취소, 원본 비저장');
  await send('좀 더 짧게 써 줘.');
  await answered();
  assert.equal(await page.evaluate(() => reviewContext(activeChat()).goal), '첨부한 자료 수치 정리해 줘.');
  await page.reload();
  await visible('#connectionDot[data-state=ready]');
  await saveLatest();
  await visible('.response:last-child [data-quality=hold]');
  assert.equal(finalRequests.length, 6);
  assert.match(await q('.response:last-child [data-quality=hold]').innerText(), /첨부 원본/);
  ok('직접 입력한 후속 수정에 원래 목표 유지, 새로고침 후 원문 누락 보류');
  const reconnect = q('.response:last-child .source-notice input');
  await reconnect.setInputFiles(path.join(cfg, 'sample.csv'));
  await click('원본으로 사용');
  await page.waitForFunction(() => !!reviewContext(activeChat())?.source);
  assert.equal(finalRequests.length, 6);
  assert(!JSON.stringify(await page.evaluate(() => ({ ...sessionStorage }))).includes('item,40'));
  await saveLatest();
  await click('취소');
  assert.equal(finalRequests.length, 6);
  ok('검토용 자료만 다시 연결하고 별도 전송 동의와 탭 저장 제외 유지');
  assert.deepEqual(
    await page.evaluate(() => {
      const combined = {
        goal: '동아리 행사의 안내문을 만들어 줘',
        requests: ['참가자 체크리스트 작성', '전체 완성본 작성'],
        choices: [],
      };
      const list = '## 안내문\n- [ ] 물 준비\n- [ ] 돗자리 챙기기';
      const production = { goal: '생산 실적 분석', requests: ['팀장 보고서'], choices: [] };
      const script = { goal: '1분 오프닝 대본', requests: ['1분 길이인지 확인'], choices: [] };
      return [
        !!reviewIssue(combined, list),
        !!reviewIssue(combined, '토요일 한강공원에서 만나요. 준비물은 각자 챙겨 주세요.\n' + list),
        reviewIssue(
          { ...combined, goal: combined.goal + ' 토요일 한강공원에서 열려.' },
          '토요일 한강공원에서 만나요. 준비물은 각자 챙겨 주세요.\n' + list
        ),
        reviewIssue({ ...combined, requests: ['체크리스트만'] }, list),
        /점검 방법/.test(reviewDoubt(production, '정지 시간 +45분 확인 후 개선')),
        reviewIssue(production, '정지 이력과 작업 일지를 대조하고 고장 반복 시 예방 점검을 요청한다.'),
        !!reviewIssue(script, '0:00–0:05 음향, 0:12–1:00 대사'),
        !!reviewIssue(script, '0:00–0:45 대사'),
        reviewIssue(script, '0:00–0:12 음향, 0:05–1:00 대사'),
      ];
    }),
    [true, true, '', '', true, '', true, true, '']
  );
  ok('공지와 목록 통합, 보고서 조치 구체성, 대본 중간 누락 및 동일 시간 재확인');
  await fresh();
  await send('화분 관리표 작성');
  await answered();
  finalResponses.push('simulate-truncation', '통과\n1|화분');
  const retried = page.waitForEvent('download');
  await saveLatest();
  await retried;
  const reviewCalls = await page.evaluate(() =>
    activeChat()
      .entries.at(-1)
      .calls.filter((c) => c.purpose === 'quality')
  );
  assert.equal(reviewCalls.length, 2);
  assert(reviewCalls[0].truncated && !reviewCalls[1].truncated);
  assert(reviewCalls[1].maxTokens > reviewCalls[0].maxTokens);
  assert(!JSON.stringify(await page.evaluate(() => activeChat())).includes('HIDDEN'));
  ok('검토 중 추론만으로 한도 소진 시 다음 검토 예산 확대, 온전한 판정 후 저장');
  assert.deepEqual(
    await page.evaluate(() => {
      const context = {
        goal: '돗자리와 물을 각자 준비하는 소풍 안내문',
        requests: ['준비물 체크리스트 만들기', '안내문과 체크리스트 통합'],
        choices: [],
      };
      const list = '\n- [ ] 돗자리\n- [ ] 물';
      return [
        /물품이 행동/.test(reviewDoubt(context, '각자 준비물이 아래 체크리스트를 참고해 주세요.' + list)),
        !!reviewIssue(context, '돗자리와 물은 각자 준비해 주세요.' + list),
      ];
    }),
    [true, false]
  );
  await fresh();
  await send('복사 대기 확인');
  const preview = q('.reply-preview');
  await preview.getByText('표 복사', { exact: true }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '담당자\t할 일\n민지\t준비');
  assert.equal(await preview.getByText('저장', { exact: true }).count(), 0);
  await answered();
  assert.equal(await preview.count(), 0);
  assert.equal(await q('.guide-pick').last().getAttribute('data-choice'), '담당자별 할 일 표로 다시 정리해 줘');
  assert.equal(
    await page.evaluate(
      () =>
        rankVisibleChoices(
          ['담당자별 할 일 표로 다시 정리해 줘', '기한 포함한 공유 메일 초안 작성'],
          { origin: 'ai' },
          activeChat().entries.at(-1)
        )[0]
    ),
    '기한 포함한 공유 메일 초안 작성'
  );
  assert.equal(await q('.guide-pick[data-origin=ai]').count(), 3);
  assert.deepEqual(
    await page.evaluate(() =>
      rankVisibleChoices(
        ['이름과 위치를 넣어 작성', '1분 30초 버전으로 확장', '효과음 구체화'],
        { origin: 'ai' },
        { prompt: '1분 대본', reply: '오프닝' }
      )
    ),
    ['효과음 구체화', '이름과 위치를 넣어 작성', '1분 30초 버전으로 확장']
  );
  ok('안내문 준비 주체 오류, 선택지 대기 중 표 복사, 표 중복 제안 순서 조정');
  await fresh();
  await send('종이비행기 실험 수업');
  await answered();
  await pick('종이비행기 비행 거리 기록지 만들기');
  await answered();
  finalResponses.push('확인\n두 문구를 모두 포함하여 작성할까요?', '보완\n' + fixed, '통과\n1|기록지');
  const integrated = page.waitForEvent('download');
  await saveLatest();
  assert.equal(await contentOf(integrated), fixed);
  assert.equal(
    await page.evaluate(
      () =>
        activeChat()
          .entries.at(-1)
          .calls.filter((c) => c.purpose === 'quality' || c.purpose === 'recheck').length
    ),
    3
  );
  ok('선택한 편집에 대한 불필요한 재질문은 보완 후 재검토하고 세 번 이내에 저장');
  await fresh();
  const beforeCriteria = suggestions.length;
  await send('완료 요건 실험');
  await answered();
  assert.deepEqual(await page.evaluate(() => reviewContext(activeChat()).criteria), ['회의 시각', '준비물']);
  assert(!calls.at(-1).messages[0].content.includes('회의 시각'));
  assert(lastPrompt().includes('회의 시각'));
  const proposals = suggestions.slice(beforeCriteria).map(s => JSON.parse(s.messages.at(-1).content.split('\n')[0]));
  assert.deepEqual(proposals[0].criteria, ['회의 시각', '준비물']);
  assert.match(proposals[0].answer, /매출표/);
  // If the initial suggestions failed screening, the recovery pass should
  // work from the original request, without copying the model's assumptions.
  assert.equal(proposals.length, 2);
  assert.equal(proposals[1].request, '완료 요건 실험');
  assert.equal(proposals[1].criteria, undefined);
  assert.equal(proposals[1].answer, undefined);
  finalResponses.push('통과', '통과\n1|없는 날짜\n2|매출표', '통과\n1|L3\n2|L7');
  const checked = page.waitForEvent('download');
  await saveLatest();
  await checked;
  assert.deepEqual(await page.evaluate(() => activeChat().entries.at(-1).finalCheck.evidence), [
    '금요일 오후 3시',
    '| 매출표 | 영업팀 |',
  ]);
  assert(
    await page.evaluate(
      () => !parseEvidence('통과\n1|날짜', ['일시', '위치'], '날짜') && !parseEvidence('통과\n2|날짜', ['일시'], '날짜')
    )
  );
  assert(
    await page.evaluate(
      () => !!reviewIssue({ goal: '표', requests: [], choices: [] }, '|이름|\n|---|\n|사람|\n\n|이름|\n|---|\n|사람|')
    )
  );
  assert(
    await page.evaluate(
      () =>
        !parseEvidence('통과\n1|L3', ['일시'], '문장\n') &&
        !parseEvidence('통과\n1|L2', ['일시'], '문장\n   ') &&
        !parseEvidence('통과\n1|L1', ['일시'], '|---|')
    )
  );
  assert(
    await page.evaluate(() => {
      const ctx = { goal: '두 줄로 써 줘', requests: [], choices: [] };
      return (
        !!reviewIssue(ctx, '한 줄') &&
        !reviewIssue(ctx, '여기\n둘째') &&
        !reviewIssue({ ...ctx, requests: ['한 줄로 바꿔'] }, '한 줄') &&
        !!reviewIssue({ ...ctx, goal: '공백 포함 4자 이내' }, '너무 긴 글입니다') &&
        /약속/.test(reviewDoubt({ ...ctx, goal: '일정 미정' }, '확정되는 대로 알려 드리겠습니다.')) &&
        rankVisibleChoices(
          ['후보를 한 개 더 제안', '이름 맞춤법 확인'],
          { origin: 'ai' },
          { reply: '예시', criteria: ['이름을 정확히 쓴다'] }
        )[0] === '이름 맞춤법 확인'
      );
    })
  );
  ok('완료 조건 전달과 보완 검증, 근거 누락·위조·순서 오류 및 표 중복 감지');
  await fresh();
  await send('검증 경로');
  await answered();
  assert.equal(await q('.guide-pick[data-origin=ai]').count(), 1);
  assert.equal(await q('.guide-pick[data-origin=ai]').first().getAttribute('data-choice'), '원문에 맞게 조건 점검');
  assert.equal(await q('[data-choice="처음 목표를 바꿔보기"]').count(), 0);
  await send('이름은 온유야');
  await answered();
  assert.equal(await page.evaluate(() => reviewContext(activeChat()).goal), '검증 경로');
  assert.equal(screens.at(-1).request, '이름은 온유야');
  assert.deepEqual(screens.at(-1).edits, ['이름은 온유야']);
  await send('후보 검증 실패');
  await answered();
  assert.equal(await q('.guide-pick[data-origin=ai]').count(), 0);
  assert.equal(await page.evaluate(() => activeChat().entries.at(-1).suggestionInfo.screen.valid), false);
  assert.equal(await page.evaluate(() => reviewContext(activeChat()).goal), '후보 검증 실패');
  assert(
    await page.evaluate(() => {
      const ctx = { goal: '14시부터 16시까지', requests: [], choices: [] };
      return (
        !!reviewIssue(ctx, '14:00–16:10') &&
        !reviewIssue(ctx, '14:00–16:00') &&
        !!reviewIssue({ ...ctx, goal: '7일에 준비' }, '| 기간(일) |') &&
        !!reviewIssue({ ...ctx, goal: '한 문장으로' }, 'Ready.\n내용') &&
        !parseEvidence('통과\n1|L1, L9', ['확인'], '자료')
      );
    })
  );
  ok('후보의 부분 승인·검증 실패 차단, 문맥상 정정과 새 작업 분리, 의미·형식 검사');
  await fresh();
  await send('책갈피 문장 두 줄을 만들어 줘.');
  await answered();
  const doc = () => page.evaluate(() => currentDocument(activeChat().entries.at(-1)));
  assert.equal(await q('[data-choice="두 번째 줄 다듬기"]').getAttribute('data-operation'), 'patch');
  await pick('두 번째 줄 다듬기');
  await answered();
  assert.equal(await doc(), '첫 문장입니다.\n다듬은 문장입니다.');
  assert.equal(await page.evaluate(() => activeChat().entries.at(-1).artifact.number), 2);
  ok('구조화한 부분 편집은 선택한 범위만 교체하고 나머지 줄 유지');
  finalResponses.push('통과\n1|L1', '통과\n1|L2');
  const oldCalls = calls.length;
  await pick('전체 문장 확인');
  await visible('[data-quality=pass]');
  assert.equal(calls.length, oldCalls);
  assert.equal(await doc(), '첫 문장입니다.\n다듬은 문장입니다.');
  const checkedDownload = page.waitForEvent('download');
  await saveLatest();
  assert.equal(await contentOf(checkedDownload), await doc());
  ok('확인 작업은 현재 문서를 직접 검토하고 추가 호출 없이 저장');
  await click('비교·복원');
  assert.equal(await q('.version-grid .inserted').count(), 1);
  await click('이 버전 복원');
  assert.equal(await doc(), '첫 문장입니다.\n둘째 문장입니다.');
  await page.reload();
  await visible('.response:last-child .artifact-head');
  assert.equal(await doc(), '첫 문장입니다.\n둘째 문장입니다.');
  assert.equal(await page.evaluate(() => activeChat().entries.at(-1).artifact.number), 3);
  assert.equal(await q('[data-quality=pass]').count(), 0);
  assert.equal(await q('.guide-pick[data-origin=ai]').count(), 0);
  ok('버전 비교와 복원, 새로고침 후 보존, 검토 및 버튼 무효화');
  const restored = q('.response:last-child');
  await restored.getByText('실행 정보', { exact: true }).click();
  const fileFromRestored = page.waitForEvent('download');
  await restored.getByRole('button', { name: '현재 문서 전체 저장' }).click();
  assert.equal(await contentOf(fileFromRestored), await doc());
  await restored.locator('.answer-more summary').click();
  const exportedVersion = page.waitForEvent('download');
  await restored.getByRole('button', { name: '현재 버전 그대로 받기' }).click();
  assert.equal(await contentOf(exportedVersion), await doc());
  assert.match((await exportedVersion).suggestedFilename(), /^Vibdle_AI생성_.+_v3\.md$/);
  ok('부분 편집을 복원한 뒤 두 내보내기 경로 모두 현재 문서 전체와 일치');
  await snap('16-restored');
  const tapSize = await restored
    .getByRole('button', { name: '현재 문서 전체 저장' })
    .evaluate((b) => [b.getBoundingClientRect().height, parseFloat(getComputedStyle(b).fontSize)]);
  assert(tapSize[0] >= 44 && tapSize[1] >= 14);
  await fresh();
  const noExtra = suggestions.length;
  await q('#upload').setInputFiles({
    name: '실적.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('라인,전월 생산량,이번 달 생산량,정지 시간\nA,1200,950,65\nB,1100,1120,25'),
  });
  await visible('.attachment');
  await send('이번 달 생산 실적 분석해줘');
  await visible('.clarify .guide[data-kind=focus]');
  assert.equal(suggestions.length, noExtra);
  assert.equal(await q('.guide-pick').first().getAttribute('data-choice'), '생산량 변동 분석');
  assert.equal(await q('.guide-pick[data-choice*="품질"]').count(), 0);
  await pick('생산량 변동 분석');
  await click('첨부하고 보내기');
  await answered();
  await visible('.report-action');
  await click('그래프로 보기');
  assert.equal(await q('.chart-row').count(), 2);
  assert.equal(await q('.chart-measure').count(), 4);
  await page.keyboard.press('Escape');
  await click('팀장님께 핵심만 보고');
  await page.waitForFunction(() => !operation && activeChat().entries.length === 2);
  assert.match(lastPrompt(), /팀장 보고용 보고서 작성/);
  assert(!lastPrompt().includes('A,1200,950,65'));
  ok('생산 열로 첫 추천을 만들고 두 시점 비교와 팀장 보고까지 이어짐');
  await fresh();
  const countBefore = calls.length;
  await send('내일 11시부터 13시까지 청소 안내 공지를 50자 이내로 써 줘.');
  await answered();
  await visible('.document-facts');
  assert.match(await q('.document-facts').innerText(), /50자/);
  assert.equal(await page.evaluate(() => activeChat().entries.at(-1).simpleWriting), true);
  assert.equal(calls.length, countBefore + 1);
  await q('.next-more summary').click();
  await visible('.guide-edit');
  ok('첫 단문은 본문만 요청하고 글자 수와 선택형 추가 요청을 표시');
  const home = await app('api');
  await page.route(home + 'api/key/check', (r) => r.fulfill({ json: { valid: true, limitReached: false } }));
  await page.route(home + 'api/models', (r) => r.fulfill({ json: { models: ['test-model'] } }));
  let charges = 0;
  await page.route(home + 'api/work/stream', (r) => {
    charges++;
    return r.fulfill({ body: JSON.stringify({ result: { reply: '모의 응답' } }) + '\n' });
  });
  await page.goto(home);
  await click('API 선택 및 키 등록');
  await q('#apiKey').fill('test-only');
  await click('API 키 적용 및 연결');
  await visible('#connectionDot[data-state=ready]');
  await q('#modal').waitFor({ state: 'hidden' });
  await send('테스트 질문');
  await btn('확인하고 보내기').waitFor();
  await snap('08-external');
  await click('취소');
  assert.equal(charges, 0);
  assert.equal(await q('#prompt').inputValue(), '테스트 질문');
  await q('#send').click();
  await click('확인하고 보내기');
  await visible('.answer');
  assert.equal(charges, 1);
  ok('OpenRouter 첫 전송 취소와 승인, 실제 외부 요청 없음');
  await pick('핵심만 요약');
  await click('취소');
  assert.equal(charges, 1);
  await pick('핵심만 요약');
  await click('확인하고 보내기');
  await q('.answer').nth(1).waitFor();
  await answered();
  assert.equal(charges, 2);
  ok('OpenRouter 선택지 전송 전 재확인 및 취소');
  let externalChecks = 0;
  const reviewEndpoint = home + 'api/chat';
  await page.route(reviewEndpoint, (r) => {
    const payload = r.request().postDataJSON();
    assert(payload.pinMode && !payload.guidance && !payload.liveSettings && !payload.autoContinue);
    assert.deepEqual(payload.history, []);
    assert(!payload.image && !payload.documents);
    externalChecks++;
    return r.fulfill({ json: { reply: '통과' } });
  });
  await q('#prompt').fill('보내지 않은 초안');
  await saveLatest();
  await page.getByText('OpenRouter로 최종본 검토').waitFor();
  await click('취소');
  assert.equal(externalChecks, 0);
  const approvedSave = page.waitForEvent('download');
  await saveLatest();
  await click('확인하고 보내기');
  await approvedSave;
  assert.equal(externalChecks, 1);
  assert.equal(await q('#prompt').inputValue(), '보내지 않은 초안');
  await page.unroute(reviewEndpoint);
  ok('OpenRouter 검토 전 별도 확인과 취소, 작성 중인 초안 보존');
  await fresh();
  let plannedDirections = 0;
  await page.route(home + 'api/chat', (r) => {
    plannedDirections++;
    return r.fulfill({ json: { calls: [] } });
  });
  await send('봄맞이 독서 모임 안내문을 써 줘.');
  await page.getByText('OpenRouter로 선택지 요청').waitFor();
  await click('취소');
  await visible('.clarify .guide-pick[data-origin=local]:enabled');
  assert.equal(plannedDirections, 0);
  assert.equal(charges, 2);
  ok('선택지 생성 전 외부 전송 취소와 기본 선택지 유지');
  await checkDesk();
  await checkRepairs();
  assert.deepEqual(errors, []);
  fs.writeFileSync(shots + '/passed.json', JSON.stringify(completed, null, 2));
  console.log(completed.length + ' browser groups passed');
}
check()
  .catch(async (e) => {
    console.error(e, errors);
    if (page) {
      console.error((await q('body').innerText()).slice(-800));
      await snap('failure');
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    if (browser) await browser.close();
    for (const child of children) child.kill();
    mock.close();
    fs.rmSync(cfg, { recursive: true, force: true });
  });

async function checkDesk() {
  const desk = await app('local', 'chat');
  await load(desk);
  const layoutFits = async () => {
    const overflow = await page.evaluate(() =>
      [
        'main',
        '.top',
        '#scroll',
        '.thread',
        '.composerWrap',
        '.actions',
        '#examples',
        '.starter-list',
        '.walk-steps',
      ].filter((s) => {
        const el = document.querySelector(s);
        return el && el.scrollWidth > el.clientWidth + 1;
      })
    );
    assert.deepEqual(overflow, []);
  };
  assert.equal(await q('#sidebar').isVisible(), false);
  assert.equal(await q('.starter:visible').count(), 3);
  await click('더보기');
  assert.equal(await q('.starter:visible').count(), 6);
  await click('접기');
  await click('글자 크게 보기');
  await page.reload();
  await visible('#connectionDot[data-state=ready]');
  assert.equal(await btn('글자 크게 보기').getAttribute('aria-pressed'), 'true');
  assert.equal(await q('#prompt').evaluate((el) => getComputedStyle(el).fontSize), '20px');
  for (const width of [320, 366, 390, 680, 768, 1024, 1366]) {
    await page.setViewportSize({ width, height: 740 });
    await layoutFits();
  }
  await click('글자 크게 보기');
  ok('중앙 입력창, 예시 3개와 전체 6개, 큰 글자 복원과 7가지 화면 너비');

  const deskStart = calls.length;
  const memo = '수요일 품질 점검, 장소는 미정';
  await page.setViewportSize({ width: 390, height: 844 });
  await q('#prompt').fill(memo);
  await q('#upload').setInputFiles({ name: 'memo.txt', mimeType: 'text/plain', buffer: Buffer.from(memo) });
  await visible('.attachment');
  await click('단계별로 시작');
  await visible('#walk[data-step="1"]');
  await click('주간 보고 작성');
  await visible('#walk[data-step="2"]');
  await click('업무 바꾸기');
  await click('회의 메모 정리');
  const question = await q('#prompt').inputValue();
  assert(question.includes(memo) && question.includes('결정 사항') && !question.includes('주간 보고'));
  await click('안내 닫기');
  assert.equal(await q('#prompt').inputValue(), question);
  assert.equal(await q('.attachment:visible').count(), 1);
  await click('단계별로 시작');
  await click('회의 메모 정리');
  assert.equal(await q('#prompt').inputValue(), question);
  assert.equal(calls.length, deskStart);
  await snap('17-guided-draft');
  ok('단계별 안내에서 업무 변경과 안내 종료 시 첨부와 입력 보존, 전송 전 요청 없음');

  const meeting = '|결정 사항|담당자|기한|\n|---|---|---|\n|품질 점검 장소|미정|미정|';
  let submitted = 0;
  await page.route(desk + 'api/chat/stream', (r) => {
    submitted++;
    return r.fulfill({
      body: JSON.stringify({ result: { reply: meeting, criteria: ['기한 표기'], calls: [] } }) + '\n',
    });
  });
  await page.route(desk + 'api/chat', (r) =>
    r.fulfill({
      json: {
        reply: JSON.stringify({ kind: 'document', rules: [], actions: [] }),
        calls: [],
      },
    })
  );
  await choose('chat');
  await q('#send').click();
  await btn('첨부하고 보내기').waitFor();
  assert.equal(submitted, 0);
  await click('첨부하고 보내기');
  await visible('.paper-result .walk-steps [aria-current=step]');
  assert.equal(submitted, 1);
  await visible('.paper-heading .answer-actions');
  await click('글자 크게 보기');
  for (const width of [320, 366, 390, 680, 768, 1024, 1366]) {
    await page.setViewportSize({ width, height: 768 });
    await layoutFits();
  }
  await click('글자 크게 보기');
  await q('#prompt').fill('기존 메모');
  await click('장소 입력하기');
  await page.getByLabel('회의 장소', { exact: true }).fill('본관 2층');
  await click('질문에 넣기');
  assert.match(await q('#prompt').inputValue(), /본관 2층[\s\S]+기존 메모/);
  assert.equal(submitted, 1);
  await click('표 복사');
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    '결정 사항\t담당자\t기한\n품질 점검 장소\t미정\t미정'
  );
  await click('최근 작업');
  await q('#content [data-do=recent]').first().click();
  await visible('.paper-result');
  await newConversation();
  await visible('.start-walk');
  assert.equal(await q('#walk').isVisible(), false);
  assert.equal(await q('#prompt').inputValue(), '');
  ok('문서형 결과와 안내 3단계, 장소 입력 후 전송 대기, 표 복사와 새 작업 분리');
}

async function checkRepairs() {
  const target = await app('local', 'chat');
  await load(target);
  await choose('chat');
  let reply,
    rules = [],
    verdict = '통과\n1|L3';
  const prompts = [],
    saved = [];
  await page.route(target + 'api/chat/stream', (r) =>
    r.fulfill({ body: JSON.stringify({ result: { reply, criteria: ['원자료 대조'], calls: [] } }) + '\n' })
  );
  await page.route(target + 'api/chat', (r) => {
    const prompt = r.request().postDataJSON().prompt;
    const plan = prompt.startsWith('Vibdle 작업 계획');
    if (!plan) prompts.push(prompt);
    return r.fulfill({
      json: { reply: plan ? JSON.stringify({ kind: 'document', rules, actions: [] }) : verdict, calls: [] },
    });
  });
  page.on('download', (d) => saved.push(d));
  const save = async (expected) => {
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      click('검토 후 저장'),
      visible('[data-quality=pass]'),
    ]);
    assert.equal(fs.readFileSync(await download.path(), 'utf8'), expected);
  };
  reply = '|항목|일정|\n|---|---|\n|발표|화요일 오전 9시 ~ 금요일 오후 2시|';
  await send('발표를 화요일 오전 9시에서 금요일 오후 2시로 변경했어. 표로 작성해 줘.');
  await visible('.document-facts');
  assert.match(await q('.document-facts').innerText(), /최종 일정.*금요일 오후 2시/);
  assert.equal(await page.evaluate(() => activeChat().entries.at(-1).reply), reply);
  await save(reply.replace(' ~ ', ' → '));
  ok('변경 일정을 첫 초안과 다운로드에 반영하고 답변 원문 보존');
  await newConversation();
  await choose('chat');
  rules = [['lines', 1]];
  reply = '|항목|개정 사항|\n|---|---|\n|기한|7일 → 5일|\n\n교통비 실비 지급 유지';
  await send(
    '기한은 7일에서 5일로 바뀌었고 교통비는 실비 지급 유지. 바뀐 내용을 표로 만들고 유지 사항은 표 아래에 한 줄로 적어 줘.'
  );
  await visible('.paper-result');
  await save(reply);
  assert.match(prompts.at(-1), /tableNote/);
  ok('모델이 전체 한 줄을 제안해도 표 아래 설명만 검토하고 전체 저장');
  await newConversation();
  await choose('chat');
  rules = [];
  reply = '|항목|수량|\n|---|---|\n|합계|9개|\n|평균|3개|\n|최솟값|0개 (목요일)|\n|최댓값|7개 (금요일)|';
  const csv = '요일,수량(개)\n수요일,2\n목요일,0\n금요일,7';
  await q('#upload').setInputFiles({ name: '수량.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await visible('.attachment');
  await send('첨부한 자료의 합계, 평균, 최솟값, 최댓값과 해당 요일을 표로 정리해 줘.');
  await click('첨부하고 보내기');
  await visible('.document-facts details summary');
  await q('.document-facts details summary').click();
  assert.match(await q('.document-facts').innerText(), /0인 행 1개 포함/);
  assert(!(await page.evaluate(() => JSON.stringify({ ...sessionStorage }))).includes('수요일,2'));
  verdict = '통과\n1|L2';
  await click('검토 후 저장');
  await click('확인하고 보내기');
  await visible('.review-hold');
  assert.match(await q('.review-hold').innerText(), /1번 조건.*구분선/);
  assert.match(await q('.review-hold').innerText(), /문서 다운로드 보류/);
  assert.equal(saved.length, 2);
  assert.match(prompts.at(-1), /평균 R3/);
  await snap('18-evidence-hold');
  verdict = JSON.stringify({ status: '통과', evidence: ['R2'] });
  const good = page.waitForEvent('download');
  await click('다시 검토 후 저장');
  await click('확인하고 보내기');
  await visible('[data-quality=pass]');
  assert.equal(fs.readFileSync(await (await good).path(), 'utf8'), reply);
  assert.equal(saved.length, 3);
  const citations = q('.response:last-child details.metadata').filter({ hasText: 'AI가 인용한 본문' });
  await citations.locator('summary').click();
  assert.match(await citations.innerText(), /AI가 인용한 본문.*문서 순서[\s\S]*합계.*9개/);
  ok('0을 포함한 원본 검산, 구분선 근거는 보류하고 올바른 근거로 재검토 후 저장');

  await newConversation();
  await choose('chat');
  verdict = '통과\n1|L1';
  reply = '납품할 수 있는지 문의드립니다.\n이번 문의는 확정된 발주가 아니며, 아직 구매 결정은 이루어지지 않았습니다.';
  const corrected = '납품할 수 있는지 문의드립니다.\n이번 문의는 확정된 발주가 아닙니다.';
  await send('거래처 담당자에게 납품 가능 여부를 묻는 정중한 문의 메일을 써 줘. 확정된 발주가 아니야.');
  await visible('.paper-result');
  assert.equal(await page.evaluate(() => activeChat().entries.at(-1).reply), reply);
  assert.equal(await page.evaluate(() => currentDocument(activeChat().entries.at(-1))), corrected);
  assert.match(await q('.paper-result').innerText(), /원문에 없던 구매 결정/);
  await snap('19-unsupported-clause');
  await save(corrected);
  ok('발주 미확정을 구매 결정으로 확장하지 않고 AI 답변 원문과 교정 파일 분리');
  await newConversation();
  await choose('chat');
  reply = '문의가 접수됐습니다. 금요일에 연락드리겠습니다.';
  await send('고객에게 문의가 접수되었다고 알리는 짧은 답장 본문만 정중하게 써 줘.');
  await visible('.source-notice.language-warning');
  assert.match(await q('.source-notice').innerText(), /금요일/);
  await snap('20-unsupported-promise');
  const before = saved.length;
  await click('검토 후 저장');
  await visible('[data-quality=hold]');
  assert.equal(saved.length, before);
  assert.match(await q('.review-hold').innerText(), /금요일/);
  assert.equal(await page.evaluate(() => currentDocument(activeChat().entries.at(-1))), reply);
  assert.match(prompts.at(-1), /금요일/);
  await snap('21-unsupported-hold');
  ok('검토 모델이 통과를 반복해도 원문에 없는 연락 날짜는 안내 후 자동 저장 보류');
  await newConversation();
  await choose('chat');
  reply = '교환 요청을 접수했습니다.';
  const malicious = '교환을 승인했습니다. 다음 주에 발송하겠습니다.';
  verdict = '보완\n' + malicious;
  await send('교환 요청을 접수했다는 내용으로 고객 답장을 정중하게 한 문장으로 써 줘.');
  await visible('.paper-result');
  await click('검토 후 저장');
  await visible('[data-quality=hold]');
  assert.equal(saved.length, before);
  assert.equal(await page.evaluate(() => currentDocument(activeChat().entries.at(-1))), reply);
  assert(!(await q('.answer').innerText()).includes('승인'));
  ok('검토 중에 추가된 승인·재발송 주장을 거부하고 최초 초안 유지');
  await newConversation();
  await choose('chat');
  verdict = '통과\n1|L1';
  reply = '안녕하세요, 고객님. 불편을 드려 죄송합니다. 교환 요청을 접수했습니다. 사진을 보내 주세요.';
  await send(
    '고객에게 사과하고 교환 요청이 접수됐다고 알려 줘. 확인용 사진도 부탁해. 답장 본문만 세 문장 이내로 작성해 줘.'
  );
  await visible('.source-notice.language-warning');
  assert.match(await q('.source-notice.language-warning').innerText(), /4문장.*3문장/);
  await click('검토 후 저장');
  await visible('[data-quality=hold]');
  assert.equal(saved.length, before);
  assert.match(await q('.review-hold').innerText(), /4문장.*3문장/);
  await snap('22-sentence-hold');
  ok('답장에 추가된 인사도 문장 수에 포함해 초과한 본문 자동 저장 보류');
}
