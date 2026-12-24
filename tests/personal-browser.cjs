// Run after both builds with the same Chrome/Playwright setup as workspace.cjs.
// Exercise actual restarts with fresh browser contexts and temporary profiles.
const assert = require('node:assert/strict');
const { launch } = require('./launch.cjs');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibdle-personal-'));
const errors = [];
const badRequests = [];
async function run(browser, profile, test) {
  const binary = profile === 'local' ? 'dist/vibdle-local' : 'dist/vibdle-api';
  const child = spawn(binary, [profile, 'ui'], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      VIBDLE_KEY_STORAGE: 'memory',
      VIBDLE_CONFIG_DIR: root,
      VIBDLE_LOCAL_BASE_URL: 'http://127.0.0.1:0/v1',
      VIBDLE_AUTO_DIAGNOSE: '0',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const ctx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  try {
    const { url, cookie } = await launch((await once(child.stdout, 'data'))[0]);
    await ctx.addCookies([cookie]);
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    p.setDefaultTimeout(4000);
    await p.route('**/*', (r) => {
      const req = r.request();
      const address = req.url();
      if (
        !address.startsWith(url) ||
        /\/api\/(chat|work|deep|agents)/.test(address) ||
        /미전송초안/.test(req.postData() || '') ||
        (!['api/personal', 'api/personal/conversations'].includes(address.slice(url.length)) &&
          /시제품|서랍|시험일기/.test(req.postData() || ''))
      ) {
        badRequests.push(address);
        return r.abort();
      }
      if (address.endsWith('/api/models')) return r.fulfill({ status: 503, json: { error: 'offline' } });
      return r.continue();
    });
    await p.goto(url);
    await p.locator('.personal-link').click();
    await p.locator('#personalNote').filter({ hasText: 'AI 전송 없음' }).waitFor();
    const prompt = p.locator('#personalPrompt');
    const answers = p.locator('.personal-answer');
    const ready = () =>
      p.waitForFunction(() => !!status && !$('personalPrompt').readOnly && !$('personal').hidden);
    await ready();
    async function send(text) {
      await ready();
      const count = await answers.count();
      await prompt.fill(text);
      await prompt.press('Enter');
      await answers.nth(count).waitFor();
      await ready();
      return answers.nth(count).innerText();
    }
    await test(p, send, ready);
    assert.equal(
      await p.evaluate(() => /시제품|서랍|시험일기|미전송초안/.test(JSON.stringify([sessionStorage, localStorage]))),
      false
    );
  } finally {
    await ctx.close();
    if (child.exitCode === null) {
      const stopped = once(child, 'exit');
      child.kill();
      await stopped;
    }
  }
}

(async () => {
  const browser = await chromium.launch({ channel: process.env.VIBDLE_TEST_BROWSER || 'chrome' });
  try {
    for (const profile of ['local', 'api']) {
      await run(browser, profile, async (p, send) => {
        assert.match(await send('최근 기록 보여줘'), /찾지 못/);
        assert.match(await send('다음 주 수요일 오후 3시 시제품 회의 일정 추가해줘'), /15:00/);
        assert.match(await send('오늘 일기: 시험일기 첫 줄\n셋째 날도 맑음'), /시험일기/);
        assert.match(await send('메모: 열쇠는 현관 서랍 <img src=x>'), /서랍/);
        assert.equal(await p.locator('.record-text img').count(), 0);
        assert.match(await send('메모: 열쇠는 현관 서랍 <img src=x>'), /이미/);
        await p.locator('#personalNew').click();
        await p.locator('.personal-answer').first().waitFor({ state: 'detached' });
        assert.match(await send('다음 주 일정 알려줘'), /시제품 회의/);
        assert.match(await send('오늘 일기 보여줘'), /셋째 날도/);
        await p.reload();
        await p.locator('#personalPrompt').waitFor();
        await p.locator('.personal-answer').nth(1).waitFor();
        assert.match(await send('열쇠 어디에 뒀지?'), /현관 서랍/);
        await p.locator('#backToDesk').click();
        assert.equal(await p.locator('#prompt').inputValue(), '');
        assert.equal(await p.locator('#recent button').count(), 0);
      });
      await run(browser, profile, async (p, send) => {
        assert.equal(await p.locator('.personal-answer').count(), 3);
        assert.match(await p.locator('#personalMessages').innerText(), /현관 서랍/);
        await p.locator('#personalHistory').click();
        assert.equal(await p.locator('.personal-thread').count(), 2);
        await p.locator('.personal-thread').last().locator('button').first().click();
        await p.locator('.personal-answer').nth(4).waitFor();
        assert.match(await send('다음주 수요일에 뭐 있어?'), /시제품 회의/);
        assert.match(await send('오늘 일기 보여줘'), /시험일기/);
        assert.match(await send('열쇠 어디에 뒀지?'), /서랍/);
        await p.setViewportSize({ width: 390, height: 844 });
        await p.locator('#personalLibrary').click();
        const list = p.locator('.personal-list');
        await list.locator('.personal-card').nth(2).waitFor();
        assert.equal(await list.locator('.personal-card').count(), 3);
        await p.getByRole('searchbox').fill('서랍');
        await list.getByRole('button', { name: /^삭제 · .*서랍/ }).click();
        await p.locator('#modal').getByRole('button', { name: '취소', exact: true }).click();
        await list.locator('.personal-card').first().waitFor();
        assert.equal(await p.getByRole('searchbox').inputValue(), '서랍', '취소하면 찾던 기록함으로 돌아간다');
        await list.getByRole('button', { name: '수정' }).click();
        await p.locator('.personal-editor textarea').fill('열쇠는 신발장 위에 있음');
        await p.locator('.personal-editor button').click();
        await p.locator('dialog').waitFor({ state: 'hidden' });
        assert.match(await send('열쇠 어디에 뒀지?'), /신발장/);
        await p.locator('.personal-card').last().getByRole('button', { name: '삭제' }).click();
        await p.locator('.personal-delete').click();
        await p.locator('dialog').waitFor({ state: 'hidden' });
        assert.match(await send('열쇠 어디에 뒀지?'), /찾지 못/);
        assert.match(await send('오후 세 시 병원 예약 일정 추가해줘'), /어느 날짜/);
        assert.equal(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      });
      await run(browser, profile, async (p, send) => {
        assert.match(await p.locator('#personalPrompt').getAttribute('placeholder'), /날짜/);
        assert.match(await send('모레'), /15:00/);
        assert.match(await send('글피 3시 상담 일정 추가해줘'), /오전 3시인가요, 오후 3시인가요/);
        await p.setViewportSize({ width: 390, height: 844 });
        await p.locator('#personalHistory').click();
        await p.locator('.personal-thread').first().getByRole('button', { name: '삭제' }).click();
        await p.getByRole('button', { name: '대화 삭제', exact: true }).click();
        await p.locator('dialog').waitFor({ state: 'hidden' });
        assert.equal(await p.locator('.personal-answer').count(), 0);
        assert.match(await send('모레 일정 알려줘'), /병원/);
        assert.equal(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      });
      const dir = path.join(root, profile === 'api' ? 'openrouter' : profile);
      const records = () => fs.readFileSync(path.join(dir, 'personal-v1.json'), 'utf8');
      const saved = JSON.parse(records());
      assert.deepEqual(
        saved.map((i) => i.record.kind),
        ['schedule', 'diary', 'schedule']
      );
      await run(browser, profile, async (p, send, ready) => {
        assert.match(await send('내일 오후 3시 회의 있어'), /15:00/);
        const before = records();
        assert.match(await send('내일 오후 3시 회의 취소됐어'), /아직 변경하지 않았어요/);
        assert.match(await send('내일 회의 없어요'), /추가하거나 변경하지 않았어요/);
        assert.match(await send('내일 일정 있습니까'), /15:00/);
        assert.equal(records(), before);
        await send('내일 회의');
        const choice = p.locator('.personal-answer').last();
        await choice.getByRole('button', { name: '새 일정 추가' }).click();
        assert.equal(await p.locator('.personal-editor textarea').inputValue(), '회의');
        await p.keyboard.press('Escape');
        await choice.getByRole('button', { name: '기존 일정 찾기' }).click();
        await ready();
        assert.match(await p.locator('.personal-answer').last().innerText(), /15:00/);
        assert.equal(records(), before);
        assert.match(await send('메모: 내일 회의 없어요'), /내일 회의 없어요/);
        const memo = JSON.parse(records()).at(-1).record;
        assert.equal(memo.kind, 'memo');
        assert.equal(memo.text, '내일 회의 없어요');

        const input = p.locator('#personalPrompt');
        const draft = '  아직 작성 중인 일기\n\n미전송초안 첫째 줄\n  마지막 줄  \n';
        const unsent = '미전송초안 새 대화\n아직 한 번도 보내지 않음';
        async function fresh() {
          await p.locator('#personalNew').click();
          await ready();
          assert.equal(await input.inputValue(), '');
        }
        async function resume(label, value) {
          await p.locator('#personalHistory').click();
          await p.locator('.personal-thread').filter({ hasText: label }).locator('button').first().click();
          await ready();
          assert.equal(await input.inputValue(), value);
        }
        await fresh();
        await send('오늘 일정 확인');
        await input.fill(draft);
        await fresh();
        await input.fill(unsent);
        await fresh();
        await resume('오늘 일정 확인', draft);
        await resume('미전송초안 새 대화', unsent);
        await resume('오늘 일정 확인', draft);
        await p.locator('#personalRecent').click();
        await ready();
        assert.equal(await input.inputValue(), draft);
        await p.locator('#backToDesk').click();
        assert.equal(await p.locator('#prompt').inputValue(), '');
        await p.locator('#prompt').fill('업무 질문');
        await p.locator('.personal-link').click();
        await ready();
        assert.equal(await input.inputValue(), draft);
        assert.equal(await p.locator('#prompt').inputValue(), '업무 질문');
        await p.locator('#personalHistory').click();
        const row = p.locator('.personal-thread').filter({ hasText: '미전송초안 새 대화' });
        await row.getByRole('button', { name: '삭제' }).click();
        await p.getByRole('button', { name: '초안 삭제', exact: true }).click();
        await p.locator('#personalHistory').click();
        assert.equal(await row.count(), 0);
        assert.equal(await input.inputValue(), draft);
      });

      const historyFile = path.join(dir, 'personal-conversations-v1.json');
      await run(browser, profile, async (p, send, ready) => {
        const history = () => JSON.parse(fs.readFileSync(historyFile, 'utf8')).chats;
        const threads = history().length;
        const before = JSON.parse(records()).length;
        await p.locator('#personalNew').click();
        await ready();
        await p.route('**/api/personal/conversations', r => r.fulfill({ status: 500, json: { error: '저장 실패' } }), { times: 1 });
        const memo = '메모: 서랍 속 보관함';
        assert.match(await send(memo), /메모는 기록함에 저장됐어요.*대화는 이 탭에만/);
        await p.screenshot({path:'output/playwright/personal/retry-' + profile + '.png'});
        assert.equal(history().length, threads);
        assert.equal(JSON.parse(records()).length, before + 1);
        await p.getByText('기록함에서 확인', { exact: true }).click();
        await p.locator('#content').getByText('서랍 속 보관함', {exact:true}).waitFor();
        await p.keyboard.press('Escape');
        await p.locator('#personalNew').click();
        await ready();
        await p.locator('#personalHistory').click();
        await p.getByText('미저장 · ' + memo).click();
        await ready();
        await p.getByText('대화만 다시 저장').click();
        await ready();
        assert.equal(await p.locator('.personal-save-warning').count(), 0);
        assert.equal(history().length, threads + 1);
        assert.equal(history()[0].chat.entries.length, 1);
        assert.equal(JSON.parse(records()).length, before + 1);
        // A second writer updates this thread while the first tab is still open.
        await p.evaluate(async () => {
          const path = 'personal/conversations';
          const {chat, version} = (await request(path)).chats[0];
          chat.entries.push({...chat.entries[0], prompt:'다른 창의 변경'});
          await request(path, JSON.stringify({op:'save', chat, version, activate:true}));
        });
        await send('최근 기록 보여줘');
        await p.getByText('최신 대화 확인').click();
        await p.locator('.ext-confirm').getByText('다른 창의 변경').waitFor();
        await p.locator('.ext-confirm').getByText('새 대화로 복사').click();
        await ready();
        assert.equal(history().length, threads + 2);
        assert.equal(history()[1].chat.entries.at(-1).prompt, '다른 창의 변경');
        assert.equal(JSON.parse(records()).length, before + 1);
        await p.clock.setFixedTime(new Date('2026-03-03T12:00:00+09:00'));
        assert.match(await send('다음 달 오후 2시에 회의'), /4월 며칠/);
        assert.match(await send('31일'), /없는 날짜/);
        assert.match(await send('10일'), /4월 10일.*14:00/);
        assert.match(await send('내일 점심 1시 팀 회식'), /13:00/);
        assert.match(await send('내일 밤 1시 점검 회의'), /01:00/);
      });
      // A damaged conversation must not turn a failed history write into a silent record insertion.
      const archive = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
      const goodThreads = archive.chats.length;
      archive.chats.push({ version: 0, chat: { id: 'damaged', title: '손상', entries: [] } });
      const preserved = JSON.stringify(archive);
      fs.writeFileSync(historyFile, preserved);
      const beforeRecovery = records();
      await run(browser, profile, async (p, send, ready) => {
        assert.match(await p.locator('#personalNote').innerText(), /읽기 전용/);
        assert.equal(await p.locator('#personalPrompt').inputValue(), '');
        await p.locator('#personalHistory').click();
        const rows = p.locator('.personal-thread');
        assert.equal(await rows.count(), goodThreads);
        assert.equal(await rows.getByRole('button', { name: '삭제' }).count(), 0);
        await rows.last().locator('button').first().click();
        await ready();
        assert.ok(await p.locator('.personal-answer').count());
        assert.match(await send('내일 일정 있습니까'), /15:00/);
        assert.equal(await p.locator('.personal-card button').count(), 0);
        const draft = '메모: 읽기 전용 저장 금지';
        assert.match(await send(draft), /읽기 전용/);
        assert.equal(await p.locator('#personalPrompt').inputValue(), draft);
      });
      assert.equal(fs.readFileSync(historyFile, 'utf8'), preserved);
      assert.equal(records(), beforeRecovery);
      console.log(profile, 'PASS');
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(badRequests, []);
  } finally {
    await browser.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
