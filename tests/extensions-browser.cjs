'use strict';

// Register a tool through the form, then approve and decline real calls to it.
// The model and the tool are loopback mocks with a temporary profile.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { launch } = require('./launch.cjs');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibdle-extensions-'));
const written = [];
let planned = false;
const server = http.createServer(async (req, res) => {
  const json = data => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)); };
  if (req.method === 'GET') return json({ data: [{ id: 'demo', max_model_len: 32768, max_completion_tokens: 2048 }] });
  let raw = '';
  for await (const part of req) raw += part;
  if (req.url === '/counts') { written.push(JSON.parse(raw)); return json({ ok: true }); }
  const content = planned ? '7일 기록을 등록했습니다.' : JSON.stringify({ tasks: [{ task: '기록 등록', tool: 'rest.counts', arguments: { day: 7 } }] });
  planned = true;
  json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
});

(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, VIBDLE_CONFIG_DIR: home, VIBDLE_KEY_STORAGE: 'memory', VIBDLE_AUTO_DIAGNOSE: '0', VIBDLE_TEST_VAULT: '0', VIBDLE_LOCAL_BASE_URL: base + '/v1' };
  const child = spawn('dist/vibdle-local', ['local', 'ui'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let browser;
  try {
    const { url, cookie } = await launch((await once(child.stdout, 'data'))[0]);
    browser = await chromium.launch({ channel: process.env.VIBDLE_TEST_BROWSER || 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'ko-KR' }), errors = [];
    await page.context().addCookies([cookie]);
    page.setDefaultTimeout(8000);
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(url);
    await page.waitForFunction(() => connectionState() === 'ready');
    const form = kind => page.evaluate(k => extensionForm(k, null, 0, 'all'), kind);
    const permission = page.getByRole('combobox', { name: '실행 권한' });

    await form('mcp');
    assert.equal(await permission.inputValue(), 'ask', '새 MCP 도구는 매번 승인이 기본값이다');
    await form('rest');
    await page.getByRole('combobox', { name: 'HTTP 메서드' }).selectOption('POST');
    assert.equal(await permission.inputValue(), 'ask');
    assert(await permission.isDisabled(), '값을 바꾸는 요청은 승인을 생략할 수 없다');
    await page.getByLabel('이름', { exact: true }).fill('counts');
    await page.getByLabel('어떤 요청에 사용할까요?').fill('생산 기록 등록');
    await page.getByLabel('서버 URL').fill(base + '/counts');
    await page.getByLabel('입력 형식 · JSON Schema').fill(JSON.stringify({ type: 'object', properties: { day: { type: 'integer' } }, required: ['day'], additionalProperties: false }));
    await page.locator('#content').getByRole('button', { name: '저장', exact: true }).click();
    await page.getByText('counts 저장 완료').waitFor();
    await page.evaluate(() => closeDialog());
    console.log('PASS 새 도구는 매번 승인이 기본값이고 쓰기 도구는 승인을 생략할 수 없다');

    const dialog = page.getByRole('dialog', { name: '도구 실행 승인' });
    const request = async () => {
      planned = false;
      await page.evaluate(() => { document.querySelector('nav .new').click(); selectMode('work'); guideSize = 0; });
      await page.fill('#prompt', '7일 생산 기록을 등록해 줘');
      await page.click('#send');
      await dialog.waitFor();
      assert.match(await dialog.innerText(), /정보 전송 · 생산 기록 등록/);
      assert.match(await dialog.innerText(), /day · 7/, '무엇을 보내는지 보고 승인한다');
      assert.match(await dialog.innerText(), /남은 시간 [12]:\d\d/);
      assert.equal(await page.title(), '승인 필요 · Vibdle');
    };
    const idle = () => page.waitForFunction(() => !operation && !harnessBusy);
    await request();
    await dialog.getByRole('button', { name: '취소' }).click();
    await idle();
    assert.equal(written.length, 0, '취소하면 도구를 실행하지 않는다');
    assert.notEqual(await page.title(), '승인 필요 · Vibdle');

    await request();
    const more = dialog.getByRole('button', { name: '시간 연장' });
    for (let i = 0; i < 10; i++) {
      await page.waitForFunction(() => !Array.from(document.querySelectorAll('.ext-confirm button')).find((b) => b.textContent.includes('시간 연장')).disabled);
      await more.click();
    }
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.ext-confirm button')).find((b) => b.textContent.includes('시간 연장')).disabled);
    await page.keyboard.press('Escape');
    await idle();
    assert.equal(written.length, 0, '열 번 연장한 뒤 Esc를 눌러도 실행하지 않는다');

    await request();
    await dialog.getByRole('button', { name: '시간 연장' }).click();
    await dialog.getByText('2분 더 기다릴게요.').waitFor();
    assert.equal(written.length, 0, '시간 연장은 승인이 아니다');
    await dialog.getByRole('button', { name: '이번 요청 승인' }).click();
    await idle();
    assert.deepEqual(written, [{ day: 7 }]);
    assert.match(await page.locator('.response').last().innerText(), /등록했습니다/);

    await request();
    await page.evaluate(() => document.querySelector('.ext-confirm').close('timeout'));
    await idle();
    assert.equal(written.length, 1);
    assert.match(await page.locator('.response').last().innerText(), /2분 동안 응답이 없어 도구를 실행하지 않았어요/);
    console.log('PASS 승인한 요청만 외부 도구를 한 번 호출한다');
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    child.kill();
    server.closeAllConnections();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exit(1); });
