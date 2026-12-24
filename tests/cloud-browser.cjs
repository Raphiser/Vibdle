// Exercise real local key management and mock all provider traffic.
const assert = require('node:assert/strict');
const { launch } = require('./launch.cjs');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibdle-cloud-'));
// Only the opt-in run uses the OS vault, scoped to this unique temporary root.
const useVault = process.env.VIBDLE_TEST_VAULT === '1';
const shots = 'output/playwright/' + (useVault ? 'vault' : 'cloud');
fs.mkdirSync(shots, { recursive: true });
const errors = [],
  sends = [];
const names = { openrouter: 'OpenRouter', openai: 'OpenAI', anthropic: 'Anthropic' };
const ids = Object.keys(names);
async function check(browser, restored = false) {
  const retired = restored === 'retired';
  const catalogues = [];
  const changes = [];
  const initialSends = sends.length;
  if (retired) {
    // Simulate upgrading a profile that also has valid alternative keys and models.
    const file = path.join(root, 'openrouter', 'cloud-selection-v1.json');
    const previous = JSON.parse(fs.readFileSync(file, 'utf8'));
    previous.provider = 'gemini';
    previous.models.gemini = { id: 'retired-model' };
    fs.writeFileSync(file, JSON.stringify(previous));
  }
  const child = spawn(path.resolve(process.argv[2] || 'dist/vibdle-api'), ['api', 'ui'], {
    env: {
      HOME: useVault ? os.homedir() : root,
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      TEMP: root, TMP: root, TMPDIR: root,
      VIBDLE_KEY_STORAGE: useVault ? 'system' : 'memory',
      VIBDLE_CONFIG_DIR: root,
      VIBDLE_AUTO_DIAGNOSE: '0',
      ...(restored && !useVault
        ? {
            OPENROUTER_API_KEY: 'dummy-cloud-openrouter',
            OPENAI_API_KEY: 'dummy-cloud-openai',
            ANTHROPIC_API_KEY: 'dummy-cloud-anthropic',
          }
        : {}),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  let page;
  try {
    const [address] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(15000) }),
      exit.then(([code]) => { throw Error('Vibdle API exited before startup, code ' + code); }),
    ]);
    const { url, cookie } = await launch(address);
    page = await browser.newPage({ viewport: { width: 1200, height: 820 }, locale: 'ko-KR', serviceWorkers: 'block' });
    await page.context().addCookies([cookie]);
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(15000);
    const q = (s) => page.locator(s);
    const getStatus = () =>
      page.evaluate(() => ({
        provider: status?.provider,
        model,
        revision: status?.keyRevision,
        ready: connectionState(),
        configured: status?.keyConfigured,
      }));
    let checks = 0, refuse = false;
    await page.route('**/*', async (route) => {
      const req = route.request();
      if (!req.url().startsWith(url)) {
        errors.push(req.url());
        return route.abort();
      }
      const target = req.url().slice(url.length);
      if (target === 'api/key' || target === 'api/selection') changes.push(target);
      if (target !== 'api/key' && (req.postData() || '').includes('dummy-cloud-')) errors.push(target);
      if (target === 'api/key/check') {
        // The real endpoint contacts the provider, so it never leaves this page.
        checks++;
        return refuse
          ? route.fulfill({ status: 502, json: { error: 'HTTP 401 · API 키와 접근 권한을 확인하세요.', errorKind: 'auth' } })
          : route.fulfill({ json: { valid: true, limitReached: false, keyRevision: req.postDataJSON().keyRevision } });
      }
      if (target === 'api/models') {
        const { provider, revision } = await getStatus();
        catalogues.push(provider);
        const destination = req.postDataJSON();
        if (destination?.provider !== provider || destination.keyRevision !== revision)
          errors.push('Model request was not pinned to the approved provider and key revision');
        const models =
          restored === 'missing' ? ['unrelated-replacement'] : [provider + '-test', provider + '-example'];
        return route.fulfill({ json: { models, keyRevision: revision } });
      }
      if (/^api\/(work|deep|chat|agents|probe|diagnose)/.test(target)) {
        const body = req.postDataJSON();
        sends.push({ model: body.model, revision: body.keyRevision, pairs: body.history?.length / 2, documents: body.documents });
        const result = { reply: '모의 응답입니다.', truncated: false };
        return route.fulfill({
          body: target.endsWith('/stream') ? JSON.stringify({ result }) + '\n' : JSON.stringify(result),
        });
      }
      return route.continue();
    });
    const waitReady = () =>
      page.waitForFunction(() => !harnessBusy && !keyUpdating && !catalogLoading && !operation && !!status);
    const openManager = async () => {
      await waitReady();
      if (await q('#setupKey').isVisible()) await q('#setupKey').click();
      else {
        await q('#connection').click();
        // A restored chat hides the welcome panel. When no key is configured,
        // the connection button opens the manager directly.
        if (!['key', 'connect'].includes((await getStatus()).ready) && !(await page.evaluate(() => keyRefused()))) await q('#modelResults [data-do=key]').click();
      }
      await q('#apiKey').waitFor();
      assert.equal(await q('#modalTitle').textContent(), 'Vibdle API · 연결 관리');
      assert.deepEqual(
        await q('.cloud-choices button').evaluateAll((buttons) => buttons.map((b) => b.value).sort()),
        [...ids].sort()
      );
    };
    const choice = (id) => q('.cloud-choices button[value="' + id + '"]');
    const pickModel = async (id) => {
      await waitReady();
      if ((await getStatus()).ready === 'choose') {
        if (!(await q('#modelResults').isVisible())) await q('#connection').click();
        assert.equal(await q('#modelResults [data-do=model-choose]').count(), 2);
        await q('#modelResults [data-id="' + id + '-test"]').click();
      }
      await waitReady();
      const s = await getStatus();
      assert.equal(s.model, id + '-test');
      assert.equal(s.provider, id);
      assert.equal(s.ready, 'ready');
      assert.ok((await q('#sideProfile').textContent()).includes(names[id]));
    };
    if (retired) await page.addInitScript(() => sessionStorage.setItem('vibdle.model.openrouter', 'stale-tab-model'));
    await page.goto(url);
    await page.waitForFunction(() => sessionProfile === 'openrouter');
    await page.evaluate(() => loadStatus());
    await waitReady();
    assert.deepEqual(catalogues, [], 'Opening the app or refreshing status must not contact a provider');
    assert.equal(sends.length, initialSends);
    let current = await getStatus();
    assert.equal(await page.title(), 'Vibdle by Raphiser · API · ' + (names[current.provider] || '제공사 선택'));
    assert.deepEqual(
      await page.evaluate(() => Object.fromEntries(status.providers.map(({ id, name }) => [id, name]))),
      names
    );
    if (retired) {
      assert.equal(current.provider, null);
      assert.equal(current.model, '');
      assert.equal(current.ready, 'key');
      assert.match(await q('#connection').getAttribute('title'), /다시 선택/);
      await q('#prompt').fill('제공사 선택 전의 초안');
      assert(await q('#send').isDisabled());
      await openManager();
      assert.match(await q('.cloud-form').innerText(), /다시 선택/);
      assert.equal(await q('.cloud-choices [aria-pressed=true]').count(), 0);
      assert(await q('#apiKey').isDisabled());
      assert(await q('[data-do=key-save]').isDisabled());
      await page.evaluate(() => document.querySelector('.cloud-form').requestSubmit());
      await page.evaluate(() => loadStatus());
      assert.deepEqual(changes, []);
      assert.deepEqual(catalogues, []);
      await choice('openai').click();
      assert(await q('[data-do=key-save]').isEnabled());
      assert.equal((await getStatus()).provider, null);
      assert.deepEqual(changes, []);
      assert.deepEqual(catalogues, []);
      await q('[data-do=key-save]').click();
      await q('.cloud-form').waitFor({ state: 'hidden' });
      await waitReady();
      const chosen = await getStatus();
      assert.equal(chosen.provider, 'openai');
      assert.equal(chosen.model, 'openai-example');
      assert.equal(chosen.ready, 'ready');
      assert(catalogues.length > 0 && catalogues.every((id) => id === 'openai'));
      assert.equal(await q('#prompt').inputValue(), '제공사 선택 전의 초안');
      assert.equal(sends.length, initialSends);
      assert.deepEqual(errors, []);
      console.log('PASS retired provider waits for explicit selection before loading a catalogue');
      return;
    }
    if (restored) {
      assert.equal(current.ready, 'connect');
      await q('#prompt').fill('연결 전 초안');
      await q('#send').click();
      await q('#apiKey').waitFor();
      await page.keyboard.press('Escape');
      await q('.cloud-form').waitFor({ state: 'hidden' });
      assert.equal(await q('#prompt').inputValue(), '연결 전 초안');
      await openManager();
      assert.deepEqual(catalogues, []);
      assert.equal(sends.length, initialSends);
      await q('[data-do=key-save]').click();
      await q('.cloud-form').waitFor({ state: 'hidden' });
      await waitReady();
      assert.deepEqual(catalogues, ['anthropic']);
      assert.equal(sends.length, initialSends);
      current = await getStatus();
    } else {
      await openManager();
      await choice('anthropic').click();
      await choice('openrouter').click();
      assert.deepEqual(catalogues, []);
      await page.getByRole('button', { name: '키 없이 공개 모델 목록 조회' }).click();
      await q('#modelResults [data-do=model-choose]').first().waitFor();
      assert.deepEqual(catalogues, ['openrouter']);
      assert.equal((await getStatus()).configured, false);
      await page.keyboard.press('Escape');
      console.log('PASS offline startup and explicit public model discovery');
    }
    if (restored === 'missing') {
      assert.equal(current.ready, 'choose');
      assert.equal(current.provider, 'anthropic');
      assert.match(await q('#modeHelp').innerText(), /anthropic-example/);
      assert.notEqual(current.model, 'unrelated-replacement');
      // Another tab changes the active provider. Refocusing cannot grant permission for that destination.
      await page.evaluate(async () => {
        await request('key', JSON.stringify({ provider: 'openai', keyRevision: status.keyRevision }));
        window.dispatchEvent(new Event('focus'));
      });
      await page.waitForFunction(() => status.provider === 'openai');
      await waitReady();
      assert.equal((await getStatus()).ready, 'connect');
      assert.deepEqual(catalogues, ['anthropic']);
      // A manual model survives reload but cannot bypass connection confirmation.
      await page.evaluate(async () => {
        const { provider, keyRevision, lastModel } =
          await request('key', JSON.stringify({ provider: 'anthropic', keyRevision: status.keyRevision }));
        await request('selection', JSON.stringify({ provider, keyRevision, model: { ...lastModel, manual: true } }));
      });
      await page.reload();
      await page.waitForFunction(() => sessionProfile === 'openrouter' && manualModel === 'anthropic-example');
      await waitReady();
      assert.equal((await getStatus()).ready, 'connect');
      const otherSuggestions = page.getByRole('button', { name: '다른 AI 제안', exact: true });
      if (!(await otherSuggestions.isVisible())) await q('.next-more summary').click();
      await otherSuggestions.click();
      await q('#modal').waitFor();
      assert.equal(await q('#modalTitle').innerText(), 'Vibdle API · 연결 관리');
      await page.keyboard.press('Escape');
      await q('#modal').waitFor({ state: 'hidden' });
      await q('#prompt').fill('직접 입력 모델로 요청');
      await q('#send').click();
      await q('.cloud-form').waitFor();
      assert.deepEqual(catalogues, ['anthropic']);
      assert.equal(sends.length, initialSends);
      await page.evaluate(() => request('selection', JSON.stringify({
        provider: status.provider, keyRevision: status.keyRevision, model: { id: model, manual: false },
      })));
      assert.deepEqual(errors, []);
      console.log('PASS refocusing after a provider switch and reloading a manual model both require confirmation');
      console.log('PASS missing model prompts for selection without choosing a replacement');
      return;
    }
    if (restored) {
      assert.equal(current.provider, 'anthropic');
      assert.equal(current.model, 'anthropic-example');
      assert.equal(current.ready, 'ready');
      assert.match(await q('#sideProfile').textContent(), /Anthropic.*anthropic-example/);
      assert.equal(await q('#modal').isVisible(), false);
      await page.screenshot({ path: shots + '/selection.png' });
    } else {
      assert.equal(current.provider, 'openrouter');
    }
    await openManager();
    assert.equal(await choice(current.provider).getAttribute('aria-pressed'), 'true');
    if (restored) {
      assert.equal(await q('.cloud-choices .registered').count(), ids.length);
      assert.equal(await q('#apiKey').inputValue(), '');
      assert.equal(await q('#rememberKey').isVisible(), false);
      if (useVault) assert.match(await q('.cloud-note').innerText(), /저장되어/);
      await page.screenshot({ path: shots + '/restored.png' });
      await choice('openai').click();
      await q('[data-do=key-save]').click();
      await q('.cloud-form').waitFor({ state: 'hidden' });
      await waitReady();
      assert.equal((await getStatus()).provider, 'openai');
      assert.equal((await getStatus()).model, 'openai-example');
      assert.equal((await getStatus()).ready, 'ready');
      await openManager();
      for (const id of ids) {
        await choice(id).click();
        assert.equal(await q('#apiKey').inputValue(), '');
        await q('.cloud-clear').click();
        if (useVault) await q('.ext-confirm').getByText('지우기', { exact: true }).click();
        await q('.cloud-form').waitFor({ state: 'hidden' });
        await openManager();
      }
      assert.equal(await q('.cloud-choices .registered').count(), 0);
      assert.deepEqual(errors, []);
      console.log(
        'PASS automatic provider and model restore across restart, per-provider choices and key deletion'
      );
      return;
    }
    assert.equal(await q('#rememberKey').isVisible(), useVault);
    if (useVault) {
      assert.equal(await q('#rememberKey').isChecked(), true);
      await q('#rememberKey').uncheck();
      assert.match(await q('.cloud-note').innerText(), /이번 실행/);
      await q('#rememberKey').check();
    }
    await page.screenshot({ path: shots + '/setup.png' });
    await q('#apiKey').fill('dummy-cloud-do-not-reuse');
    await choice('anthropic').click();
    assert.equal(await q('#apiKey').inputValue(), '');
    for (const id of ids) {
      if (id !== 'openrouter') await openManager();
      await choice(id).click();
      assert.equal(await q('#apiKey').getAttribute('type'), 'password');
      assert.ok((await q('label[for="apiKey"]').innerText()).includes(names[id]));
      await q('#apiKey').fill('dummy-cloud-' + id);
      await q('[data-do=key-save]').click();
      await q('.cloud-form').waitFor({ state: 'hidden' });
      await pickModel(id);
      await q('#prompt').fill('공개 문장 다듬기');
      await q('#send').click();
      await q('.ext-confirm').waitFor();
      assert.ok((await q('.ext-confirm').innerText()).includes(names[id]));
      assert.match(await q('.ext-confirm').innerText(), /이전 대화 0쌍/);
      assert.ok((await q('.ext-confirm').innerText()).includes(id + '-test'));
      assert.match(await q('.ext-confirm').innerText(), /비용/);
      await q('.ext-confirm').getByText('보낼 질문 확인').click();
      assert.match(await q('.ext-confirm').innerText(), /공개 문장 다듬기/);
      await q('.ext-confirm').getByText('추가 요청과 전송 범위').click();
      assert.match(await q('.ext-confirm').innerText(), /작업 분할/);
      await q('.ext-confirm').getByRole('button', { name: '취소' }).click();
      assert.equal(sends.length, 0);
    }
    await openManager();
    assert.equal(await q('.cloud-choices .registered').count(), ids.length);
    const beforeSwitch = (await getStatus()).revision;
    await page.setViewportSize({ width: 390, height: 844 });
    await choice('openai').click();
    await page.screenshot({ path: shots + '/switch.png' });
    assert.equal(
      await page.evaluate(
        () => document.querySelector('#modal').scrollWidth > document.querySelector('#modal').clientWidth
      ),
      false
    );
    await q('[data-do=key-save]').click();
    await q('.cloud-form').waitFor({ state: 'hidden' });
    await pickModel('openai');
    const activeRevision = (await getStatus()).revision;
    assert.equal(activeRevision, beforeSwitch + 1);
    await page.evaluate(() => { guideSize = 0; selectMode('chat'); });
    await page.route('**/api/conversations', r => r.fulfill({ status: 500, json: {error:'저장 실패'} }), {times:1});
    await q('#send').click();
    await q('.ext-confirm').getByText('확인하고 보내기').click();
    await page.getByText(/새 대화의 초안을 유지했어요/).waitFor();
    assert.equal(sends.length, 0);
    await q('#send').click();
    await q('.ext-confirm').waitFor();
    await page.screenshot({ path: shots + '/scope.png' });
    await q('.ext-confirm').getByRole('button', { name: '확인하고 보내기' }).click();
    await q('.answer').first().waitFor();
    await waitReady();
    assert.ok(sends.length > 0 && sends.every((s) => s.model === 'openai-test' && s.revision === activeRevision));
    assert.equal(sends[0].pairs, 0);
    await q('#prompt').fill('후속 문장도 다듬어 줘');
    await q('#send').click();
    await page.waitForFunction(() => !operation && activeChat().entries.length === 2);
    assert.equal(sends.at(-1).pairs, 1);
    const before = sends.length;
    await q('#upload').setInputFiles({name:'공개.txt', mimeType:'text/plain', buffer:Buffer.from('첨부 확인')});
    await page.waitForFunction(() => !fileBusy && attachedFiles().length === 1);
    await q('#prompt').fill('첨부 자료 요약');
    await q('#send').click();
    await page.getByText('외부 전송 안내 보기').click();
    await q('.ext-confirm').getByText('확인하고 보내기').waitFor();
    assert.match(await q('.ext-confirm').innerText(), /이전 대화 2쌍/);
    assert.match(await q('.ext-confirm').innerText(), /첨부 1개 · 공개.txt/);
    await q('.ext-confirm').getByText('확인하고 보내기').click();
    await page.waitForFunction(() => !operation && activeChat().entries.length === 3);
    assert.equal(sends.at(-1).pairs, 2);
    assert.match(sends.at(-1).documents, /첨부 확인/);
    await q('#connection').click();
    await q('#modelResults [data-id="openai-example"]').click();
    await waitReady();
    await q('#prompt').fill('모델 변경 후 질문');
    await q('#send').click();
    await q('.ext-confirm').getByText(/openai-example/).waitFor();
    assert.match(await q('.ext-confirm').innerText(), /질문 한 번에 보통|보통 1회|여러 번 요청해요/);
    await page.keyboard.press('Escape');
    await q('.ext-confirm').waitFor({ state: 'detached' });
    assert.equal(sends.length, before + 1, 'Esc는 전송을 거절한다');
    assert.equal(await q('#prompt').inputValue(), '모델 변경 후 질문');
    // Consent covers only the model that was shown.
    await q('#send').click();
    await q('.ext-confirm').waitFor();
    await page.evaluate(() => { model = 'openai-test'; });
    await q('.ext-confirm').getByText('확인하고 보내기').click();
    await q('.ext-confirm').waitFor({ state: 'detached' });
    await page.waitForFunction(() => !confirming && !operation);
    assert.equal(sends.length, before + 1, '확인창이 열린 동안 모델이 바뀌면 보내지 않는다');
    await page.evaluate(() => { model = 'openai-example'; renderControls(); });
    console.log('PASS Vibdle API scope matches payload on first turn, follow-up, attachment and model switch');
    await openManager();
    if (useVault) {
      await q('.cloud-clear').click();
      await q('.ext-confirm').getByText('취소').click();
      assert.equal((await getStatus()).configured, true);
    }
    await q('.cloud-clear').click();
    if (useVault) await q('.ext-confirm').getByText('지우기', { exact: true }).click();
    await q('.cloud-form').waitFor({ state: 'hidden' });
    await waitReady();
    assert.equal((await getStatus()).configured, false);
    await openManager();
    assert.equal(await q('.cloud-choices .registered').count(), ids.length - 1);
    assert.equal(await choice('openai').locator('.registered').count(), 0);
    // Removing a credential must not remove the provider's model preference.
    await choice('openai').click();
    refuse = true;
    const checked = checks;
    await q('#apiKey').fill('dummy-cloud-openai');
    await q('[data-do=key-save]').click();
    await q('.cloud-form [role=alert]').getByText(/OpenAI에서 이 키를 받아들이지 않았어요/).waitFor();
    await waitReady();
    assert.equal(checks, checked + 1);
    assert.equal(await q('#connectionDot').getAttribute('data-state'), 'error');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'apiKey');
    assert.equal(await q('#apiKey').getAttribute('aria-invalid'), 'true');
    assert.match(await choice('openai').innerText(), /키 확인 필요/);
    refuse = false;
    // Correct the key in the same window.
    await q('#apiKey').fill('dummy-cloud-openai');
    await q('[data-do=key-save]').click();
    await q('.cloud-form').waitFor({ state: 'hidden' });
    await waitReady();
    assert.equal((await getStatus()).model, 'openai-example');
    assert.equal((await getStatus()).ready, 'ready');
    await openManager();
    await choice('openrouter').click();
    await q('[data-do=key-save]').click();
    await q('.cloud-form').waitFor({ state: 'hidden' });
    await pickModel('openrouter');
    await openManager();
    await choice('anthropic').click();
    await q('[data-do=key-save]').click();
    await q('.cloud-form').waitFor({ state: 'hidden' });
    await waitReady();
    assert.equal((await getStatus()).model, 'anthropic-test');
    await q('#connection').click();
    await q('#modelResults [data-id="anthropic-example"]').click();
    await waitReady();
    await page.evaluate(() => harnessIO);
    const file = path.join(root, 'openrouter', 'cloud-selection-v1.json');
    const preferences = fs.readFileSync(file, 'utf8');
    assert.equal(preferences.includes('dummy-cloud-'), false);
    const saved = JSON.parse(preferences);
    assert.equal(saved.provider, 'anthropic');
    assert.deepEqual(Object.fromEntries(Object.entries(saved.models).map(([id, m]) => [id, m.id])), {
      openrouter: 'openrouter-test',
      openai: 'openai-example',
      anthropic: 'anthropic-example',
    });
    assert.equal(
      await page.evaluate(() =>
        JSON.stringify([localStorage, sessionStorage, document.cookie, status]).includes('dummy-cloud-')
      ),
      false
    );
    assert.deepEqual(errors, []);
    console.log(
      'PASS three providers, guarded switching, per-service models, confirmations, clear, no browser key storage'
    );
  } catch (e) {
    if (page) {
      await page.screenshot({ path: shots + '/failure.png' });
      console.log(errors);
    }
    throw e;
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
    await page?.close();
  }
}
(async () => {
  const browser = await chromium.launch({ channel: process.env.VIBDLE_TEST_BROWSER || 'chrome' });
  try {
    await check(browser);
    if (!useVault) await check(browser, 'missing');
    await check(browser, true);
    if (!useVault) await check(browser, 'retired');
  } finally {
    await browser.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
