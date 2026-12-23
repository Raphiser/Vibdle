// Opt-in live QA. Run after ./build.sh local with Playwright, Chrome and
// a real loopback inference server. Synthetic input, no mocks, no API keys.
// VIBDLE_QA_PORT=19263 node tests/live-guidance.cjs [prod meet diff help event clay sky radio coffee picnic]
// For an explicitly approved, potentially billable run on an existing Vibdle
// OpenRouter session, use VIBDLE_QA_WEB_PORT and VIBDLE_QA_MODEL, and name
// the synthetic cases on the command line. The key stays in the UI server.
// Read the saved Markdown as well. A successful click path cannot prove factuality.
const { chromium } = require('playwright'),
  fs = require('node:fs'),
  { spawn } = require('node:child_process'),
  { once } = require('node:events'),
  assert = require('node:assert/strict'),
  os = require('node:os'),
  path = require('node:path');
const connectOpenRouter = require('./connect-openrouter.cjs');
const { launch } = require('./launch.cjs');
const external = Boolean(process.env.VIBDLE_QA_WEB_PORT);
const port = Number(process.env.VIBDLE_QA_WEB_PORT || process.env.VIBDLE_QA_PORT);
if (external)
  assert(
    process.env.VIBDLE_QA_MODEL && process.argv.length > 2 && !process.env.VIBDLE_QA_PORT,
    'Specify the approved model and cases.'
  );
assert(Number.isInteger(port) && port > 0 && port <= 65535, 'Set VIBDLE_QA_PORT to a real local model server port.');
const out = 'output/playwright/live/run-' + Date.now(),
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'vibdle-live-')),
  base = 'http://127.0.0.1:' + port + '/v1';
fs.mkdirSync(out, { recursive: true });
// Named formats exercise the stable menu independently of model wording.
const sets = {
  picnic: ['동네 독서모임의 봄 소풍 표어를 2개만 써 줘. 각각 12자 안쪽으로.', [0], null, /독서|책|소풍|봄/],
  clay: [
    '도예 공방에서 초보자가 흙으로 고래 모양 연필꽂이를 만드는 40분 체험 수업안을 짜 줘.',
    [0, 0],
    null,
    /고래|연필꽂이|도예|흙/,
  ],
  sky: [
    '밤마다 별을 수선하는 토끼가 나오는 그림책을 다섯 장면으로 구상해 줘. 주인공 이름은 보름이야.',
    [0, 1],
    null,
    /보름|별|토끼/,
  ],
  radio: [
    '동네 라디오에서 새벽 빵집을 소개하고 싶어. 빵 굽는 소리로 시작하는 1분 오프닝 대본을 써 줘.',
    [0, 0],
    null,
    /빵|반죽|라디오/,
  ],
  coffee: [
    '카페 신메뉴인 유자 콜드브루와 흑임자 라테의 맛을 손님이 쉽게 고를 수 있게 메뉴판 문구를 써 줘.',
    [1, 0],
    null,
    /유자|라테|라떼|콜드브루|흑임자/,
  ],
  prod: [
    '이번 달 생산 실적 분석해줘',
    [/실적 저하|원인|변동|증감/, 'A라인 상세 분석', '보고서 작성', /팀장|팀 책임자/],
    '라인,전월 생산량(개),이번 달 생산량(개),전월 정지 시간(분),이번 달 정지 시간(분)\nA라인,1200,950,20,65\nB라인,1100,1120,30,25',
  ],
  meet: [
    '회의 메모 정리해 줘. 신제품 시연은 금요일에서 다음 주 화요일 오전 10시로 변경. 민지는 월요일까지 샘플 준비, 준호는 금요일까지 초대 명단 정리. 회의실은 미정.',
    ['담당자별 할 일 정리', '공유 메일 초안 작성', /정중|공손|격식/],
  ],
  diff: [
    '배송 정책 변경점 비교해 줘. 기존은 3만 원 이상 무료 배송, 그 미만은 배송비 3천 원이야. 개정안은 5만 원 이상 무료, 그 미만은 4천 원이야. 시행일은 미정이야.',
    ['영향 분석', '보고서 작성', /임원|경영진/],
  ],
  help: ['보고서 작성해줘', [/팀장/, /빈 양식/]],
  event: [
    '토요일 오전 9시 한강공원에서 동호회 소풍을 해. 돗자리와 물은 각자 준비하고, 비가 오면 취소야. 안내문을 만들어 줘.',
    [/단체.*(채팅|대화|메신저)|단톡/, '체크리스트 만들기'],
  ],
};
let child, browser;
async function run() {
  const model = external
    ? process.env.VIBDLE_QA_MODEL
    : (await (await fetch(base + '/models', { redirect: 'error' })).json()).data[0].id;
  console.log('Artifacts', out);
  console.log('live', model);
  // VIBDLE_QA_WEB_KEY is the part after ?key= in the address the server printed.
  let address = 'http://127.0.0.1:' + port + '/?key=' + process.env.VIBDLE_QA_WEB_KEY;
  if (!external) {
    child = spawn('dist/vibdle-local', ['local', 'ui'], {
      env: {
        HOME: cfg,
        PATH: process.env.PATH,
        VIBDLE_CONFIG_DIR: cfg,
        VIBDLE_LOCAL_BASE_URL: base,
        VIBDLE_DEFAULT_MODEL: model,
        VIBDLE_AUTO_DIAGNOSE: '0',
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    address = (await once(child.stdout, 'data'))[0];
  }
  const { url, cookie } = await launch(address);
  browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1366, height: 840 } });
  await page.context().addCookies([cookie]);
  page.setDefaultTimeout(10000);
  if (external) {
    await page.addInitScript((id) => sessionStorage.setItem('vibdle.model.openrouter', id), model);
  }
  const errors = [];
  const review = [];
  function checkQuality(name, step, what, pass) {
    if (!pass) {
      review.push({ name, step, what });
      console.error('REVIEW', name, step, what);
      fs.writeFileSync(out + '/review.json', JSON.stringify(review, null, 2));
    }
  }
  page.on('pageerror', (err) => errors.push(err.message));
  const q = (s) => page.locator(s);
  await page.route('**/*', (r) =>
    new URL(r.request().url()).origin === new URL(url).origin ? r.continue() : r.abort()
  );
  for (const name of process.argv.length > 2 ? process.argv.slice(2) : Object.keys(sets)) {
    assert(Object.hasOwn(sets, name));
    const mobile = ['event', 'coffee'].includes(name);
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1366, height: 840 });
    const [text, steps, doc, topic] = sets[name],
      records = [];
    await page.goto(url);
    try {
      if (external) await connectOpenRouter(page);
      await q('#connectionDot[data-state=ready]').waitFor();
      if (external)
        assert(
          await page.evaluate(
            (id) => status.provider === 'openrouter' && status.keyConfigured && model === id && guideSize === 4,
            model
          )
        );
      if (!(await q('nav .new').isVisible())) await q('.openleft').click();
      await q('nav .new').click();
      if (doc) {
        await q('#upload').setInputFiles({ name: '생산실적.csv', mimeType: 'text/csv', buffer: Buffer.from(doc) });
        await q('.attachment').first().waitFor();
      }
      console.log(name, text);
      await q('#prompt').fill(text);
      await q('#send').click();
      for (let i = 0; i <= steps.length; i++) {
        const cur = q('.response:last-child');
        while (true) {
          await q('.response:last-child .guide-pick:enabled,dialog[open]').first().waitFor({ timeout: 180000 });
          const modal = q('dialog[open]').last();
          if (!(await modal.isVisible())) break;
          const title = await modal.innerText();
          console.log(title.slice(0, 330));
          if (title.includes('첨부 자료 확인'))
            await modal.getByText(external ? '외부 전송 안내 보기' : '첨부하고 보내기', { exact: true }).click();
          else if (external && title.includes('OpenRouter') && title.includes('확인하고 보내기')) {
            assert(await page.evaluate((id) => model === id, model));
            await modal.getByText('확인하고 보내기', { exact: true }).click();
          } else throw Error('Unexpected dialog');
        }
        const turn = await page.evaluate(() => {
          const chat = activeChat();
          const e = chat.ask || chat.entries.at(-1);
          const buttons = [...document.querySelectorAll('.guide-pick')];
          return { ...e, options: buttons.map((b) => b.dataset.choice), origins: buttons.map((b) => b.dataset.origin) };
        });
        console.log(i, turn.kind, turn.options, turn.next?.source || '', turn.error || turn.reply?.slice(0, 80));
        if (records.at(-1)?.pickedOrigin === 'ai') {
          const decision = turn.parent || turn.decision;
          assert((turn.base || turn.prompt).split('\n').includes(records.at(-1).picked));
          assert.equal(decision.label, records.at(-1).picked);
          assert.equal(decision.origin, 'ai');
          if (turn.reply && records.at(-1).reply)
            checkQuality(name, i, 'Repeated previous answer', turn.reply.trim() !== records.at(-1).reply.trim());
        }
        assert.equal(await q('#prompt').inputValue(), '');
        assert(!/VIBDLE_NEXT/.test(await q('#messages').innerText()));
        assert.equal(await q('.guide').count(), 1);
        assert.equal(await q('.guide-badge').count(), 1);
        assert.equal(new Set(turn.options).size, turn.options.length);
        assert(turn.options.length >= 1 && turn.options.length <= 4);
        assert(await q('#prompt').isEditable());
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
        records.push(turn);
        await q('.guide').scrollIntoViewIfNeeded();
        await page.mouse.move(10, 10);
        await page.screenshot({ path: out + '/' + name + i + '.png' });
        fs.writeFileSync(out + '/' + name + '.json', JSON.stringify(records, null, 2));
        assert(!turn.error, turn.error);
        if (name === 'coffee' && turn.reply)
          assert.doesNotMatch(turn.reply, /설탕|무설탕|무가당|[0-9]\s*(?:%|초|원|분)|구매 후기|소비자 리뷰/);
        if (name === 'event' && turn.reply) assert(!/010-|강남구|번 입구|최소 \d+명/.test(turn.reply));
        const step = steps[i];
        const menu = typeof step === 'string';
        const ai = turn.options.filter((v, j) => turn.origins[j] === 'ai');
        if (turn.base && ai.length) {
          assert.equal(turn.choiceModel, model);
          assert(turn.calls.some((c) => c.purpose === 'suggestions'));
          assert.deepEqual([...ai].sort(), turn.next.options.slice(0, ai.length).sort());
        }
        if (turn.reply && turn.kind !== 'template') {
          assert.equal(turn.model, model);
          assert(['inline', 'followup'].includes(turn.next?.source), 'Missing model suggestions');
          assert(ai.length >= 2 && ai.every((label) => turn.next.options.includes(label)), 'Too few model options');
          assert.deepEqual([...ai].sort(), turn.next.options.slice(0, ai.length).sort());
          if (topic) {
            checkQuality(name, i, 'No topic term in answer', topic.test(turn.reply));
            checkQuality(name, i, 'No topic term in suggestions', topic.test(ai.join(' ')));
          }
        }
        const label = menu ? step : typeof step === 'number' ? ai[step] : turn.options.find((s) => step?.test(s));
        if (!label) {
          assert.equal(i, steps.length, 'Missing next action: ' + steps[i]);
          assert(turn.reply && !turn.truncated && !turn.partialError);
          {
            const dl = page.waitForEvent('download', { timeout: 180000 }).catch(() => null);
            await cur.getByText(/^(?:검토 후 )?저장$/).click();
            if (turn.kind !== 'template') {
              if (external || doc) {
                const modal = q('dialog.ext-confirm');
                assert.match(await modal.innerText(), /최종본 검토/);
                if (external) assert(await page.evaluate((id) => model === id, model));
                await modal.getByText('확인하고 보내기', { exact: true }).click();
              }
              await page.waitForFunction(() => !operation && !!activeChat().entries.at(-1).finalCheck, undefined, {
                timeout: 180000,
              });
              const entry = await page.evaluate(() => activeChat().entries.at(-1));
              turn.draft = turn.reply;
              Object.assign(turn, entry);
              fs.writeFileSync(out + '/' + name + '.json', JSON.stringify(records, null, 2));
              assert(entry.finalCheck.ok, entry.finalCheck.reason);
            }
            const result = await dl;
            assert(result);
            await result.saveAs(out + '/' + name + '.md');
          }
          assert.equal(fs.readFileSync(out + '/' + name + '.md', 'utf8'), turn.reply);
          if (name === 'prod') {
            for (const re of [/250/, /950/, /65/, /45/, /A라인/]) assert.match(turn.reply, re);
            assert(!/개\/분|%|평균 생산 속도/.test(turn.reply));
          }
          if (name === 'meet')
            for (const re of [/민지/, /준호/, /화요일/, /10시/, /월요일/, /금요일/, /회의실/, /제목/])
              assert.match(turn.reply, re);
          if (name === 'diff') {
            for (const re of [/미정/, /4,?000|4천/, /1,?000|1천/]) assert.match(turn.reply, re);
            checkQuality(
              name,
              i,
              'Check middle tier charge',
              turn.reply
                .split('\n')
                .some((line) => /3(?:만|0,?000)/.test(line) && /5(?:만|0,?000)/.test(line) && /4,?000|4천/.test(line))
            );
          }
          if (name === 'help') assert(!/\d/.test(turn.reply) && turn.kind === 'template');
          if (name === 'event')
            for (const re of [/토요일/, /9시/, /한강/, /돗자리/, /물/, /비|우천/, /취소/]) assert.match(turn.reply, re);
          console.log('PASS', name);
          break;
        }
        turn.picked = label;
        turn.pickedOrigin = menu ? 'menu' : turn.origins[turn.options.indexOf(label)];
        if (topic) assert.equal(turn.pickedOrigin, 'ai');
        if (
          name === 'prod' &&
          i === 1 &&
          (await cur.getByRole('button', { name: '그래프로 보기', exact: true }).isVisible())
        ) {
          await cur.getByRole('button', { name: '그래프로 보기', exact: true }).click();
          await q('.chart-row').first().waitFor();
          await page.screenshot({ path: out + '/chart.png' });
          await page.keyboard.press('Escape');
        }
        if (menu) {
          await cur.getByRole('button', { name: '다른 형식', exact: true }).click();
          await q('#content').getByRole('button', { name: label, exact: true }).click();
        } else await cur.locator('.guide-pick').nth(turn.options.indexOf(label)).click();
      }
    } catch (err) {
      console.error(err.message, (await q('body').innerText()).slice(-1100));
      await page.screenshot({ path: out + '/' + name + 'error.png' });
      process.exitCode = 1;
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(review, [], 'Inspect potentially off-topic or inaccurate results');
}
run()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await browser?.close();
    child?.kill();
    fs.rmSync(cfg, { recursive: true, force: true });
  });
