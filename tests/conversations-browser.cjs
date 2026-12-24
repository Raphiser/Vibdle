// Restart both the real server and the browser context. Only model calls are mocked.
const assert = require('node:assert/strict');
const { launch } = require('./launch.cjs');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { chromium } = require('playwright');
const connectOpenRouter = require('./connect-openrouter.cjs');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibdle-history-'));
const shots = 'output/playwright/history';
fs.mkdirSync(shots, { recursive: true });
const errors = [],
  sends = [];
const first = '첫째 기획안 <img src=x>',
  second = '별개 대화',
  follow = '앞 내용에 한 줄 더 써줘';
const saved = (p) =>
  p.waitForFunction(() => !operation && $('conversationState').textContent === '이 기기에 저장');
async function start(browser, profile, check) {
  const child = spawn('dist/vibdle-' + profile, [profile, 'ui'], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      VIBDLE_CONFIG_DIR: root,
      VIBDLE_KEY_STORAGE: 'memory',
      VIBDLE_AUTO_DIAGNOSE: '0',
      OPENROUTER_API_KEY: 'dummy-api-history',
      VIBDLE_LOCAL_BASE_URL: 'http://127.0.0.1:0/v1',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let p;
  try {
    const { url, cookie } = await launch((await once(child.stdout, 'data'))[0]);
    p = await browser.newPage({ viewport: { width: 1200, height: 820 }, locale: 'ko-KR' });
    await p.context().addCookies([cookie]);
    p.setDefaultTimeout(5000);
    p.on('pageerror', (e) => errors.push(e.message));
    const before = sends.length;
    await p.route('**/*', async (route) => {
      const req = route.request(),
        target = req.url().slice(url.length);
      if (!req.url().startsWith(url)) {
        errors.push(req.url());
        return route.abort();
      }
      if (target === 'api/models')
        return route.fulfill({
          json: { models: ['demo-chat'], keyRevision: await p.evaluate(() => status?.keyRevision) },
        });
      if (/^api\/(work|deep|chat|agents|probe|diagnose)/.test(target)) {
        const data = req.postDataJSON();
        sends.push(data);
        if (data.prompt === '미완료') return;
        const result = { reply: '모의 답변 ' + sends.length, truncated: false };
        return route.fulfill({
          body: target.endsWith('/stream') ? JSON.stringify({ result }) + '\n' : JSON.stringify(result),
        });
      }
      return route.continue();
    });
    await p.goto(url);
    if (profile === 'api') await connectOpenRouter(p);
    await p.waitForFunction(
      () => !!status && !harnessBusy && !catalogLoading && !operation && connectionState() === 'ready'
    );
    assert.equal(sends.length, before);
    async function send(text, attach = false) {
      await p.evaluate(() => {
        selectMode('chat');
        guideSize = 0;
        renderControls();
      });
      if (attach) {
        await p
          .locator('#upload')
          .setInputFiles({
            name: 'sample.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from('원본에만 있는 본문'),
          });
        await p.waitForFunction(() => !fileBusy && attachedFiles().length === 1);
      }
      await p.locator('#prompt').fill(text);
      const count = sends.length;
      await p.locator('#send').click();
      if (attach)
        await p
          .getByRole('button', { name: profile === 'api' ? '외부 전송 안내 보기' : '첨부하고 보내기' })
          .click();
      if (profile === 'api')
        await p.locator('.ext-confirm').getByRole('button', { name: '확인하고 보내기' }).click();
      if (text === '미완료') {
        await p.waitForFunction(() => !!operation && $('conversationState').textContent === '이 기기에 저장');
        return;
      }
      await p
        .locator('#messages')
        .getByText('모의 답변 ' + (count + 1), { exact: true })
        .first()
        .waitFor();
      await saved(p);
      assert.equal(sends.length, count + 1);
      return sends.at(-1);
    }
    await check(p, send);
  } catch (e) {
    if (p && !p.isClosed())
      console.error(
        await p
          .locator('body')
          .innerText()
          .then((t) => t.slice(-650)),
        errors
      );
    throw e;
  } finally {
    if (p) await p.close();
    if (child.exitCode === null) {
      const done = once(child, 'exit');
      child.kill();
      await done;
    }
  }
}
(async () => {
  const browser = await chromium.launch({ channel: process.env.VIBDLE_TEST_BROWSER || 'chrome' });
  try {
    for (const profile of ['local', 'api']) {
      const file = path.join(root, profile === 'local' ? 'local' : 'openrouter', 'conversations-v1.json');
      const get = () => JSON.parse(fs.readFileSync(file, 'utf8'));
      const firstReply = '모의 답변 ' + (sends.length + 1);
      await start(browser, profile, async (p, send) => {
        assert.equal(await p.locator('#recent button').count(), 0);
        const msg = await send(first, true);
        assert.deepEqual(msg.history, []);
        assert.match(msg.documents, /원본에만 있는 본문/);
        await p.keyboard.press('Control+k');
        assert.deepEqual((await send(second)).history, []);
        await p.locator('#prompt').fill('미전송 초안');
        await saved(p);
      });
      assert.equal(get().chats.length, 2);
      assert.equal(get().activeId, get().chats[0].chat.id);
      assert.doesNotMatch(JSON.stringify(get()), /미전송 초안|dummy-api-history|원본에만 있는 본문/);
      if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      await start(browser, profile, async (p, send) => {
        assert.match(await p.locator('#messages').innerText(), /별개 대화/);
        assert.equal(await p.locator('#prompt').inputValue(), '');
        await p.locator('[data-do=more]').click();
        await p.locator('#content [data-do=find]').click();
        await p.getByRole('searchbox').fill(firstReply);
        await p.locator('#content [data-do=recent]').first().waitFor();
        assert.equal(await p.locator('#content [data-do=recent]').count(), 1);
        await p.screenshot({ path: shots + '/search.png' });
        await p.locator('#content [data-do=recent]').click();
        await p.waitForFunction(title => activeChat()?.title === title, first);
        await saved(p);
        assert.equal(await p.locator('#messages img[src=x]').count(), 0);
        assert.match(await p.locator('#messages').innerText(), /첫째 기획안/);
        const body = await send(follow);
        assert.deepEqual(body.history, [
          { role: 'user', content: first },
          { role: 'assistant', content: firstReply },
        ]);
        assert.ok(!JSON.stringify(body).includes(second));
        assert.ok(!JSON.stringify(body).includes('원본에만 있는 본문'));
      });
      await start(browser, profile, async (p) => {
        assert.match(await p.locator('#messages').innerText(), /앞 내용에 한 줄/);
        await p.screenshot({ path: shots + '/restored.png' });
        for (const choice of ['취소', '삭제']) {
          await p.locator('[data-do=more]').click();
          await p.getByRole('button', { name: '이 대화 삭제' }).click();
          await p.locator('#content').getByRole('button', { name: choice, exact: true }).click();
          await p.locator('#modal').waitFor({ state: 'hidden' });
          assert.equal(get().chats.length, choice === '취소' ? 2 : 1);
        }
        assert.equal(get().activeId, null);
        assert.ok(!JSON.stringify(get()).includes(first));
      });
      await start(browser, profile, async (p, send) => {
        assert.equal(await p.locator('#recent button').count(), 1);
        assert.equal(await p.locator('#messages').isVisible(), false);
        await send('미완료');
      });
      await start(browser, profile, async (p) => {
        assert.match(await p.locator('#messages').innerText(), /다시 요청하세요/);
        await p.keyboard.press('Control+k');
        await saved(p);
        assert.equal(await p.evaluate(async () => (await request('conversations')).activeId), null);
        await p.reload();
        await p.waitForFunction(() => !!status && !catalogLoading);
        assert.equal(await p.evaluate(() => activeId), null);
      });
      console.log('PASS', profile, 'restart, search, follow-up context, delete, interrupted request');
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
