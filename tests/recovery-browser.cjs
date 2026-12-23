'use strict';

// What a person sees when something stops: their own stop, a refused key, a
// held document and an app that has quit. Uses a loopback model and a temporary profile.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { launch } = require('./launch.cjs');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibdle-recovery-'));
const notice = '행사는 7월 21일 오후 3시에 시작합니다. 참석자는 10분 전에 도착해 주세요.';
const mock = { hang: '', code: 200, review: '통과\n1|L1', calls: [] };
const server = http.createServer(async (req, res) => {
  const json = (data, code = 200) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)); };
  const reply = content => json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  if (req.method === 'GET') return json({ data: [{ id: 'demo', max_model_len: 32768, max_completion_tokens: 2048 }] });
  let raw = '';
  for await (const part of req) raw += part;
  const data = JSON.parse(raw), system = String(data.messages[0].content), prompt = String(data.messages.at(-1).content);
  mock.calls.push(data.messages);
  if (mock.code !== 200) return json({ error: { message: 'refused' } }, mock.code);
  if (prompt.startsWith('Vibdle 완료 조건')) return reply(JSON.stringify({ criteria: [{ source: '오후 3시', check: '행사 시각' }] }));
  if (prompt.startsWith('Vibdle 작업 계획')) return mock.hang === 'plan' ? undefined : reply('{"kind":"document","rules":[],"actions":[]}');
  if (prompt.startsWith('Vibdle 최종 검토')) return reply(mock.review);
  if (system.includes('Vibdle 후속 선택지')) return mock.hang === 'choices' ? undefined : reply('{"options":["행사 준비물 정리","참석자 안내 문자"]}');
  if (prompt.startsWith('Vibdle 선택지 검증')) return reply('{"keep":[1,2]}');
  if (prompt.includes('느린 작업')) return;
  if (mock.hang === 'stream') {
    res.setHeader('Content-Type', 'text/event-stream');
    return res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '행사는 7월 21일' }, finish_reason: null }] }) + '\n\n');
  }
  return reply(notice);
});

(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, VIBDLE_CONFIG_DIR: home, VIBDLE_KEY_STORAGE: 'memory', VIBDLE_AUTO_DIAGNOSE: '0', VIBDLE_TEST_VAULT: '0',
    VIBDLE_LOCAL_BASE_URL: 'http://127.0.0.1:' + server.address().port + '/v1' };
  const child = spawn('dist/vibdle-local', ['local', 'ui'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let browser;
  try {
    const { url, cookie } = await launch((await once(child.stdout, 'data'))[0]);
    browser = await chromium.launch({ channel: process.env.VIBDLE_TEST_BROWSER || 'chrome' });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'ko-KR', permissions: ['clipboard-read', 'clipboard-write'] });
    await context.addCookies([cookie]);
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(8000);
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(url);
    await page.waitForFunction(() => connectionState() === 'ready');
    const idle = () => page.waitForFunction(() => !operation && !harnessBusy && $('conversationState').textContent === '이 기기에 저장');
    const button = name => page.getByRole('button', { name, exact: true });
    const last = () => page.evaluate(() => { const e = activeChat().entries.at(-1); return { status: e.responseStatus, reply: e.reply, error: e.error || e.partialError, version: e.artifact?.number }; });
    const fresh = guide => page.evaluate(g => { document.querySelector('nav .new').click(); selectMode('chat'); guideSize = g; $('prompt').value = ''; renderControls(); }, guide);
    const start = async text => { await page.fill('#prompt', text); await page.click('#send'); };
    const goal = '7월 21일 오후 3시 행사 안내문을 써 줘. 참석자는 10분 전 도착.';
    const answer = page.locator('.response').last();

    for (const step of ['choices', 'plan']) {
      mock.hang = step;
      await fresh(3);
      await start(goal);
      await page.locator('#runBar', { hasText: '답변을 다 썼어요. 다음 선택지를 준비하고 있어요.' }).waitFor();
      await button('선택지 건너뛰기').click();
      await idle();
      const state = await last();
      assert.equal(state.status, 'complete', step + JSON.stringify(state));
      assert.equal(state.reply, notice);
      assert.equal(state.error, undefined);
      assert.equal(await answer.locator('.inline-error').count(), 0);
      mock.hang = '';
      await start('준비물도 알려 줘.');
      await idle();
      assert(mock.calls.some(m => m.at(-1).content.includes('준비물도 알려 줘.') && m.some(x => x.role === 'assistant' && String(x.content).includes('10분 전에 도착해'))), step);
    }
    console.log('PASS stopping after the answer keeps it complete and in the next question');

    mock.hang = 'stream';
    await fresh(0);
    await page.evaluate(() => { preferences.stream = true; });
    await start('행사 소개를 길게 써 줘.');
    await page.waitForFunction(() => operation?.entry.reply?.includes('7월 21일'));
    await button('중단').click();
    await idle();
    assert.equal((await last()).status, 'cancelled');
    assert.match(await answer.innerText(), /중단한 답변은 다음 질문에 포함하지 않아요/);
    assert.equal(await answer.locator('.inline-error').count(), 0, '사용자가 멈춘 일은 오류가 아니다');
    mock.hang = '';
    await button('이 내용으로 이어가기').click();
    await idle();
    assert.equal((await last()).status, 'complete');
    await start('끝맺어 줘.');
    await idle();
    assert(mock.calls.at(-1).some(m => m.role === 'assistant' && m.content.includes('행사는 7월 21일')));
    await page.reload();
    await page.waitForFunction(() => connectionState() === 'ready' && activeChat()?.entries.length === 2);
    assert.equal(await page.evaluate(() => Turns.history(activeChat().entries).length), 2);
    console.log('PASS a stopped partial answer is explained and can be kept on request');

    await fresh(0);
    await page.evaluate(() => selectMode('agents'));
    await start('빠른 작업\n느린 작업');
    await page.waitForFunction(() => operation?.entry.results?.[0]?.reply);
    await button('중단').click();
    await idle();
    assert.match(await answer.innerText(), /먼저 끝난 작업 1개의 결과/);
    assert(await answer.getByText(notice).isVisible());
    const exported = page.waitForEvent('download');
    page.once('dialog', d => d.accept());
    await page.evaluate(() => exportConversation());
    assert.match(fs.readFileSync(await (await exported).path(), 'utf8'), /\*\*빠른 작업\*\*[\s\S]*10분 전에 도착/);
    await page.reload();
    await page.waitForFunction(() => connectionState() === 'ready' && activeChat()?.entries.length === 1);
    assert(await answer.getByText(notice).isVisible());
    console.log('PASS a stopped batch keeps the tasks that had finished');

    await fresh(3);
    mock.code = 401;
    await start(goal);
    await idle();
    assert.equal((await last()).status, 'failed');
    assert.deepEqual(await page.locator('.response').last().locator('.guide-pick').evaluateAll(list => list.map(n => n.innerText.split('\n')[0])), ['연결 설정', '다시 시도', '질문 수정']);
    mock.code = 200;
    console.log('PASS a refused key offers the connection settings first');

    await fresh(3);
    await start(goal);
    await idle();
    mock.review = '음, 잘 쓴 글이네요.';
    await button('검토 후 저장').click();
    await idle();
    const held = page.locator('#notice');
    assert.match(await held.innerText(), /저장하지 않았어요/);
    const hold = answer.locator('.review-hold');
    assert.match(await hold.innerText(), /검토 답변을 읽지 못했어요.*문서에 문제가 있다는 뜻은 아니에요/s);
    assert.doesNotMatch(await hold.innerText(), /규칙 \d|통과·보완·확인/);
    assert(await answer.evaluate(node => node.querySelector('.review-hold').compareDocumentPosition(node.querySelector('.answer')) & Node.DOCUMENT_POSITION_FOLLOWING), '이유가 본문보다 먼저 보인다');
    await held.getByRole('button', { name: '이유 보기' }).click();
    assert(await hold.evaluate(node => { const r = node.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && document.activeElement === node; }));
    assert.equal(await answer.getByRole('button', { name: '다시 검토 후 저장' }).count(), 1);
    assert.match(await answer.locator('details.metadata').last().evaluate(n => n.textContent), /검사 규칙 \d+/);
    console.log('PASS a held document explains itself at the top');

    await page.fill('#prompt', '아직 보내지 않은 글');
    child.kill();
    await once(child, 'exit');
    await page.click('#send');
    await held.filter({ hasText: 'Vibdle이 종료되어 보내지 못했어요' }).waitFor();
    await held.getByRole('button', { name: '작성한 글 복사' }).click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '아직 보내지 않은 글');
    assert.equal(await page.inputValue('#prompt'), '아직 보내지 않은 글');
    assert.equal(await page.locator('#connectionDot').getAttribute('data-state'), 'error');
    console.log('PASS a closed app is reported and the draft can be copied');
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    child.kill();
    server.closeAllConnections();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exit(1); });
