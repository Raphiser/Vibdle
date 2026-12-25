'use strict';

// Run only against an isolated profile. Local uses a loopback inference mock.
// The API edition must never contact a provider, even for its public model catalogue.
const assert = require('node:assert/strict');
const { pattern } = require('./launch.cjs');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { chromium } = require('playwright');

// Older installer scripts pass the internal profile label. Exercise the public CLI in either case.
const profile = process.argv[3] === 'cloud' ? 'api' : process.argv[3] || 'local';
assert(['local', 'api'].includes(profile), 'Expected local or api');
const exe = path.resolve(process.argv[2] || 'dist/vibdle-' + profile);
const prompt = '내일 오전 열 시 회의 안내 문구를 80자 이내로 작성해 줘.';
const answer = '내일 오전 열 시에 회의가 열립니다.';
const calls = [];
const errors = [];
// Printed only when a check fails: which load was missing, and why.
const failedLoads = [];
let online = false;

const mock = http.createServer((req, res) => {
  function respond(status, data) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  }
  if (!online) return respond(503, {});
  if (req.url === '/v1/models') return respond(200, { data: [{ id: 'qa-local' }] });
  if (req.url !== '/v1/chat/completions' || req.method !== 'POST') return respond(404, {});
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (s) => { body += s; });
  req.on('end', () => {
    calls.push(JSON.parse(body));
    respond(200, { choices: [{ message: { content: answer }, finish_reason: 'stop' }] });
  });
});

async function checkBrand(page) {
  const desktop = page.viewportSize();
  const label = page.locator('.brand-name:visible');
  assert.deepEqual(await label.allTextContents(), ['Vibdle by Raphiser']);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.locator('.welcome > .brand-name').waitFor();
  assert.deepEqual(await label.allTextContents(), ['Vibdle by Raphiser']);
  await page.setViewportSize(desktop);
}

// The launch secret must leave the address bar, and a reload must keep working.
async function openLaunchAddress(page, address) {
  const home = new URL('/', address).href;
  await page.goto(address);
  assert.equal(page.url(), home);
  await page.reload();
  assert.equal(await page.locator('meta[name="vibdle-token"]').count(), 1);
  const other = await page.context().browser().newPage();
  for (const target of [address, home]) assert.equal((await other.goto(target)).status(), 403);
  await other.close();
}

async function checkCloud(page, url) {
  const providers = {
    openrouter: { name: 'OpenRouter', host: 'openrouter.ai' },
    openai: { name: 'OpenAI', host: 'api.openai.com' },
    anthropic: { name: 'Anthropic', host: 'api.anthropic.com' },
  };
  const expectedIds = Object.keys(providers).sort();
  const offlinePaths = new Set([
    '/api/status', '/api/optimization', '/api/conversations', '/api/personal',
    '/api/personal/conversations', '/api/templates', '/api/harness', '/api/extensions',
  ]);
  await page.route('**/*', (route) => {
    const target = new URL(route.request().url());
    if (target.origin === new URL(url).origin) {
      if (!target.pathname.startsWith('/api/') || offlinePaths.has(target.pathname)) return route.continue();
    }
    errors.push('Unexpected network request from the offline Vibdle API UI');
    return route.abort();
  });
  await openLaunchAddress(page, url);
  await page.waitForFunction(() => sessionProfile === 'openrouter' && !harnessBusy && !catalogLoading && connectionState() === 'key');
  assert.equal(await page.title(), 'Vibdle by Raphiser · API · OpenRouter');
  await checkBrand(page);
  assert.equal(await page.locator('#profileDetail').textContent(), 'Vibdle API');
  assert.deepEqual(await page.evaluate(() => status.providers.map((p) => p.id).sort()), expectedIds);
  await page.click((await page.isVisible('#setupKey')) ? '#setupKey' : '#connection');
  await page.locator('#apiKey').waitFor();
  assert.equal(await page.locator('#modalTitle').textContent(), 'Vibdle API · 연결 관리');
  assert.equal(await page.getAttribute('#apiKey', 'type'), 'password');
  assert.equal(await page.isVisible('#rememberKey'), false);
  assert.match(await page.locator('.cloud-form').innerText(), /암호화 없이.*앱을 제거해도.*PRIVACY.md/);
  assert.equal(await page.locator('.cloud-choices .registered').count(), 0);
  assert.deepEqual(
    await page.locator('.cloud-choices button').evaluateAll((buttons) => buttons.map((b) => b.value).sort()),
    expectedIds
  );
  for (const [id, { name, host }] of Object.entries(providers)) {
    const provider = page.locator('.cloud-choices button[value="' + id + '"]');
    await provider.click();
    assert.equal(await provider.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByText('OpenRouter는 만 18세', { exact: false }).isVisible(), id === 'openrouter');
    assert.equal(await page.locator('label[for="apiKey"]').innerText(), name + ' API 키');
    assert.equal(await page.locator('.cloud-host').innerText(), host);
    const notice = page.locator('.cloud-disclosure');
    assert.match(await notice.innerText(), /모델 목록/);
    assert.match(await notice.innerText(), /비용/);
    assert.match(await notice.innerText(), /첨부/);
    assert.equal(await notice.getByRole('link').count(), 2);
    for (const link of await notice.getByRole('link').all()) {
      const destination = new URL(await link.getAttribute('href'));
      assert.equal(destination.protocol, 'https:');
      assert.equal(destination.host.replace(/^www\./, ''), host.replace(/^api\./, ''));
      assert.match(await link.getAttribute('rel'), /noreferrer/);
    }
    assert.equal(await page.inputValue('#apiKey'), '');
    // The form uses native required-field validation on a fresh profile.
    assert(await page.locator('#apiKey').evaluate((input) => input.required && input.validity.valueMissing));
    await page.click('[data-do=key-save]');
    assert(await page.isVisible('#apiKey'));
  }
  assert.deepEqual(errors, []);
}

async function session(browser, root, restored) {
  const engine = spawn(exe, [profile, 'ui'], {
    cwd: path.dirname(exe),
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      TEMP: root, TMP: root, TMPDIR: root, HOME: root, LOCALAPPDATA: root,
      VIBDLE_CONFIG_DIR: root,
      VIBDLE_AUTO_DIAGNOSE: '0',
      VIBDLE_KEY_STORAGE: 'memory',
      ...(profile === 'local' && { VIBDLE_LOCAL_BASE_URL: 'http://127.0.0.1:' + mock.address().port + '/v1' }),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const exit = once(engine, 'exit');
  const lines = createInterface({ input: engine.stdout });
  let page;
  try {
    const [address] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(15000) }),
      exit.then(([code]) => { throw Error(profile + ' exited before startup, code ' + code); }),
    ]);
    assert.match(address, pattern);
    page = await browser.newPage({ locale: 'ko-KR', serviceWorkers: 'block' });
    page.setDefaultTimeout(15000);
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('requestfailed', (r) => failedLoads.push(new URL(r.url()).pathname + ' ' + r.failure()?.errorText));
    page.on('response', (r) => {
      if (r.status() >= 400) failedLoads.push(new URL(r.url()).pathname + ' ' + r.status());
    });
    if (profile === 'api') return await checkCloud(page, address);
    await openLaunchAddress(page, address);
    if (!restored) {
      await page.locator('#connectionDot[data-state=error]').waitFor();
      assert.equal(await page.title(), 'Vibdle by Raphiser · Local · 워크스페이스');
      await checkBrand(page);
      assert.equal(await page.locator('#profileDetail').textContent(), 'Vibdle Local');
      await page.fill('#prompt', prompt);
      assert(await page.isDisabled('#send'));
      online = true;
      await page.click('#reconnect');
      await page.locator('#connectionDot[data-state=ready]').waitFor();
      await page.waitForFunction(() => !harnessBusy && !catalogLoading && !operation);
      assert.equal(await page.inputValue('#prompt'), prompt);
      await page.click('#send');
    }
    await page.locator('#connectionDot[data-state=ready]').waitFor();
    await page.locator('#messages .bubble').filter({ hasText: prompt }).first().waitFor();
    await page.locator('#messages .answer').filter({ hasText: answer }).first().waitFor();
    await page.locator('#runBar').waitFor({ state: 'hidden' });
    await page.locator('#conversationState').filter({ hasText: '이 기기에 저장' }).waitFor({ state: 'attached' });
    const archive = JSON.parse(fs.readFileSync(path.join(root, 'local', 'conversations-v1.json'), 'utf8'));
    assert.equal(archive.chats.length, 1);
    const { entries } = archive.chats[0].chat;
    assert.equal(entries.length, 1);
    assert.equal(entries[0].prompt, prompt);
    assert.equal(entries[0].reply, answer);
    assert.equal(entries[0].responseStatus, 'complete');
    assert.equal(calls.length, 1, 'Restarting the engine must not trigger inference');
    assert.equal(calls[0].model, 'qa-local');
    assert(calls[0].messages.some((m) => m.role === 'user' && m.content.includes(prompt)));
    assert.deepEqual(errors, []);
    return archive.activeId;
  } catch (error) {
    console.error({ restored, errors, failedLoads, requests: calls.length, screen: await page?.locator('body').innerText() });
    throw error;
  } finally {
    lines.close();
    if (engine.exitCode === null && engine.signalCode === null) engine.kill();
    await exit;
    await page?.close();
  }
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), '비들 설치 확인 '));
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.VIBDLE_TEST_BROWSER || 'chrome' });
    if (profile === 'api') {
      await session(browser, root, false);
      console.log('PASS keyless offline Vibdle API startup and exactly three provider choices without remote requests');
      return;
    }
    mock.listen(0, '127.0.0.1');
    await once(mock, 'listening');
    const id = await session(browser, root, false);
    assert(id);
    assert.equal(await session(browser, root, true), id);
    console.log('PASS offline recovery, Korean chat, durable save and restore from the deployed Local engine');
  } finally {
    await browser?.close();
    if (mock.listening) mock.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
