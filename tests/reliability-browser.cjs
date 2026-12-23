// Browser → local Rust API → loopback model. Assert both requests and on-disk outcomes.
const { chromium } = require('playwright'),
  fs = require('node:fs'),
  path = require('node:path'),
  http = require('node:http');
const { spawn } = require('node:child_process'),
  { once } = require('node:events');
const live = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'temp-user-')),
  db = path.join(live, 'local', 'conversations-v1.json');
const goal = '팀 회의는 오후 3시, 교육은 오후 4시입니다. 시간과 행사 이름을 담은 게시판 안내문을 써 줘.',
  criteria = ['팀 회의는 오후 3시', '교육은 오후 4시'],
  draft = '오늘의 행사 안내\n팀 회의는 오후 4시입니다.\n교육은 오후 3시입니다.';
const calls = [],
  downloads = [],
  errors = [];
const longDraft = draft + '\n\n' + Array.from({length:12}, (_, i) => '안내 항목 ' + (i + 1) + ' · 세부 사항을 확인해 주세요.').join('\n\n');
const corrected = '오늘의 행사 안내\n팀 회의는 오후 3시입니다.\n교육은 오후 4시입니다.';
let multi = true, repair = false;
const assert = require('node:assert/strict');
const { launch } = require('./launch.cjs');
const shots = 'output/playwright/reliability';
fs.mkdirSync(shots, { recursive: true });
const saved = () => JSON.parse(fs.readFileSync(db)).chats[0].chat;

const mock = http.createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.method === 'GET')
    return res.end(JSON.stringify({ data: [{ id: 'demo', max_model_len: 32768, max_completion_tokens: 2048 }] }));
  let raw = '';
  for await (const a of req) raw += a;
  const data = JSON.parse(raw),
    system = data.messages[0].content,
    prompt = data.messages.at(-1).content;
  calls.push(data.messages);
  let content;
  if (prompt.startsWith('Vibdle 완료 조건'))
    content = JSON.stringify({ criteria: criteria.map((c) => ({ source: c, check: c })) });
  else if (prompt.startsWith('Vibdle 작업 계획'))
    content = JSON.stringify({ kind: 'document', rules: [], actions: [] });
  else if (prompt.startsWith('Vibdle 최종 검토')) {
    content = repair && prompt.includes('팀 회의는 오후 4시입니다.') ? '보완\n' + corrected :
      multi ? '통과\n1|L1-L2\n2|L1,L3' : '통과\n1|L2\n2|L3';
  }
  else if (system.includes('Vibdle 후속 선택지'))
    content = JSON.stringify({ options: ['회의 시각 확인', '교육 일정 다시 쓰기', '행사별 항목 비교'] });
  else if (prompt.startsWith('Vibdle 선택지 검증')) content = '{"keep":[1,2]}';
  else if (prompt.startsWith('중단 실험')) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write(
      'data: ' +
        JSON.stringify({ choices: [{ delta: { content: '잠정 합계 999만 원, 검증 중' }, finish_reason: null }] }) +
        '\n\n'
    );
    await new Promise((r) => setTimeout(r, 150));
    return res.end();
  } else if (prompt.startsWith('최종 합계')) content = '합계 확인이 필요합니다.';
  else if (prompt.includes('시간과 행사 이름')) content = multi ? draft : longDraft;
  else content = '업무 답변입니다.';
  res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }));
});
(async () => {
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const env = {
    PATH: process.env.PATH,
    TMPDIR: live,
    HOME: live,
    VIBDLE_CONFIG_DIR: live,
    VIBDLE_KEY_STORAGE: 'memory',
    VIBDLE_LOCAL_BASE_URL: 'http://127.0.0.1:' + mock.address().port + '/v1',
    VIBDLE_AUTO_DIAGNOSE: '0',
  };
  const child = spawn('dist/vibdle-local', ['local', 'ui'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let browser;
  try {
    const { url, cookie } = await launch((await once(child.stdout, 'data'))[0]);
    browser = await chromium.launch({ channel: process.env.VIBDLE_TEST_BROWSER || 'chrome' });
    const ready = (p) =>
      p.waitForFunction(() => !!status && connectionState() === 'ready' && !harnessBusy && !catalogLoading);
    const idle = (p) =>
      p.waitForFunction(() => !operation && !harnessBusy && $('conversationState').textContent === '이 기기에 저장');
    async function tab(early = '', previous = '') {
      const p = await browser.newPage({
        locale: 'ko-KR',
        timezoneId: 'Asia/Seoul',
        viewport: { width: 1280, height: 935 },
      });
      await p.context().addCookies([cookie]);
      p.setDefaultTimeout(8000);
      p.on('pageerror', (e) => errors.push(e.message));
      p.on('download', (d) => downloads.push(d));
      let release;
      const delayed = new Promise((resolve) => (release = resolve));
      if (previous)
        await p.addInitScript(
          (text) => sessionStorage.setItem('vibdle.drafts.local', JSON.stringify([[null, text]])),
          previous
        );
      await p.route('**/*', async (r) => {
        if (!r.request().url().startsWith(url)) {
          errors.push(r.request().url());
          return r.abort();
        }
        if (early && r.request().url() === url + 'api/conversations' && r.request().postDataJSON()?.op === 'list')
          await delayed;
        return r.continue();
      });
      await p.goto(url);
      if (early) {
        await p.fill('#prompt', early);
        release();
      }
      await ready(p);
      return p;
    }
    const setup = (p, guide = 0) =>
      p.evaluate((g) => {
        selectMode('chat');
        guideSize = g;
        renderControls();
      }, guide);
    async function send(p, text) {
      await p.fill('#prompt', text);
      await p.click('#send');
      await p.waitForFunction((s) => activeChat()?.entries.at(-1)?.prompt === s || activeChat()?.ask?.base === s, text);
      await idle(p);
    }
    const p = await tab();
    // A user may revise the preview while the server is still loading model settings.
    await setup(p);
    const textFile = (name, text) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
    await p.locator('#upload').setInputFiles(textFile('sample.txt', '공개 REMOVE_BEFORE_SEND'));
    await p.getByRole('button', { name: 'sample.txt', exact: true }).waitFor();
    await p.fill('#prompt', '첨부 글을 세 줄로 정리해 줘.');
    for (const action of ['edit', 'remove', 'replace', 'remove-tool']) {
      await p.evaluate(() => notifyUser(''));
      if (action === 'replace') {
        await p.locator('#upload').setInputFiles(textFile('sample.txt', '교체 전'));
        await p.waitForFunction(() => !fileBusy && attachedFiles()[0]?.text === '교체 전');
      }
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      if (action === 'remove-tool') await p.evaluate(() => selectTool('@demo', '모의 업무 도구'));
      await p.route('**/api/harness', async r => { await gate; await r.continue(); }, { times: 1 });
      const loading = p.waitForRequest('**/api/harness');
      await p.click('#send');
      await loading;
      try {
        if (action === 'edit') {
          await p.getByRole('button', { name: 'sample.txt', exact: true }).click();
          await p.fill('.preview-text', '공개');
          await p.getByRole('button', { name: '이 내용 사용' }).click();
        } else if (action === 'remove') {
          await p.getByRole('button', { name: 'sample.txt 제거' }).click();
        } else if (action === 'replace') {
          await p.getByRole('button', { name: 'sample.txt 제거' }).click();
          await p.locator('#upload').setInputFiles(textFile('sample.txt', '최종'));
          await p.waitForFunction(() => !fileBusy && attachedFiles()[0]?.text === '최종');
        } else await p.getByRole('button', { name: '모의 업무 도구 제거' }).click();
      } finally { release(); }
      await p.locator('#notice').filter({ hasText: '다시 보내' }).waitFor();
      assert.equal(await p.locator('.ext-confirm').count(), 0);
      assert.equal(calls.length, 0);
    }
    await setup(p);
    await p.click('#send');
    let unlock;
    const saving = new Promise(resolve => { unlock = resolve; });
    await p.route('**/api/conversations', async r => { await saving; await r.continue(); }, {times:1});
    await p.getByRole('button', { name: '첨부하고 보내기' }).click();
    try {
      await p.waitForFunction(() => operation?.saving && $('attachments').inert);
      assert.equal(calls.length, 0);
    } finally { unlock(); }
    await p.locator('.answer').first().waitFor();
    await idle(p);
    assert.match(JSON.stringify(calls), /최종/);
    assert.doesNotMatch(JSON.stringify(calls), /REMOVE_BEFORE_SEND|@demo|교체 전/);
    const checked = await p.evaluate(() => qualitySources.get(activeChat().entries.at(-1)));
    assert.match(checked, /최종/);
    assert.doesNotMatch(checked, /REMOVE_BEFORE_SEND|교체 전/);
    await p.keyboard.press('Control+k');
    await idle(p);
    console.log('PASS attachment and tool changes invalidate pending sends, only the confirmed version reaches inference');
    for (const size of [3, 4]) {
      await setup(p, size);
      const before = calls.length;
      if (size === 4) {
        await p.locator('#upload').setInputFiles(textFile('재첨부.txt', '본문은 저장하지 마세요'));
        await p.waitForFunction(() => !fileBusy && attachedFiles().length === 1);
      }
      await p.route('**/api/conversations', r => r.fulfill({ status: 500, json: { error: '모의 저장 오류' } }), { times: 1 });
      await p.fill('#prompt', '보고서 작성');
      await p.click('#send');
      await p.getByText(/새 대화의 초안을 유지했어요/).waitFor();
      await p.getByText('질문 저장 다시 시도', {exact:true}).waitFor();
      if (size === 4) assert.equal(await p.evaluate(() => attachedFiles().length), 1);
      assert.equal(await p.inputValue('#prompt'), '보고서 작성');
      await p.reload();
      await ready(p);
      assert.equal(await p.inputValue('#prompt'), '보고서 작성');
      if (size === 4) {
        await p.getByText(/복원한 초안에 원본 파일을 다시 첨부/).waitFor();
        assert.doesNotMatch(await p.evaluate(() => JSON.stringify(sessionStorage)), /재첨부.txt|본문은 저장하지 마세요/);
        await p.getByText('첨부 없이 작성').click();
      }
      assert.equal(calls.length, before);
    }
    await p.fill('#prompt', '');
    console.log('PASS first clarification save failure keeps draft for both suggestion counts');
    await setup(p, 4);
    const csv = '머리글이 없는 CSV 자료입니다. 10, 20, 30 세 값의 합계, 평균, 최솟값, 최댓값을 표로 정리해 줘.';
    for (const correct of [false, true]) {
      const reply = '|항목|수량|\n|---|---|\n' + (correct
        ? '|합계|60|\n|평균|20|\n|최솟값|10|\n|최댓값|30|'
        : '|합계|50|\n|평균|25|\n|최솟값|20|\n|최댓값|30|');
      await p.route('**/api/chat/stream', r => r.fulfill({
        body: JSON.stringify({result:{reply, criteria:['수량 집계'], calls:[]}}) + '\n'
      }), {times:1});
      await p.locator('#upload').setInputFiles(textFile('수량.csv', '10\n20\n30'));
      await p.waitForFunction(() => !fileBusy && attachedFiles().length === 1);
      await p.fill('#prompt', csv);
      await p.click('#send');
      await p.getByText('첨부하고 보내기', {exact:true}).click();
      await p.locator('.document-facts').waitFor();
      await idle(p);
      const facts = await p.innerText('.document-facts');
      if (correct) assert.match(facts, /원본 3행과 집계값 4개 일치/);
      else {
        assert.match(facts, /원본 3행.*60/);
        assert.doesNotMatch(facts, /집계값 4개 일치/);
        await p.screenshot({path:shots + '/csv-warning.png'});
      }
      await p.click('#topNew');
      await setup(p, 4);
    }
    console.log('PASS headerless CSV counts 3 rows, warns on total 50, verifies only total 60 and the correct aggregates');
    for (const m of [true, false]) {
      multi = m;
      if (!m) await p.click('#topNew');
      await setup(p, 4);
      await send(p, goal);
      await p.getByRole('button', { name: '검토 후 저장', exact: true }).click();
      await p.waitForFunction(() => !operation && activeChat()?.entries.at(-1)?.finalCheck !== undefined);
      await idle(p);
      const entry = saved().entries.at(-1);
      assert.equal(entry.artifact.text, m ? draft : longDraft);
      assert.equal(entry.finalCheck.ok, false);
      assert.match(entry.finalCheck.reason, /시각|시간/);
      assert.equal(downloads.length, 0);
      if (!m) {
        await p.setViewportSize({width:360,height:740});
        assert.match(await p.innerText('.schedule-conflict'), /원문 오후 3시 → 초안 오후 4시/);
        await p.locator('.review-hold').scrollIntoViewIfNeeded();
        await p.screenshot({path:shots + '/conflict-360.png'});
        await p.getByText('해당 문장으로 이동').click();
        assert.ok(await p.evaluate(() => document.activeElement.matches('.answer mark.check-sentence')));
        assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await p.screenshot({path:shots + '/hold-360.png'});
        repair = true;
        const fixed = p.waitForEvent('download');
        await p.getByText('다시 검토 후 저장', {exact:true}).click();
        await p.locator('[data-quality=pass]').waitFor();
        await idle(p);
        assert.equal(fs.readFileSync(await (await fixed).path(), 'utf8').trim(), corrected);
        assert.equal(downloads.length, 1);
        await p.screenshot({path:shots + '/corrected-360.png'});
        repair = false;
        await p.setViewportSize({width:1280,height:935});
      }
      await p.screenshot({ path: shots + '/review-' + (m ? 'range' : 'single') + '.png' });
    }
    console.log('PASS both citation formats held without download, mobile jump and corrected download after explicit recheck');
    await p.click('#topNew');
    await setup(p);
    await send(p, '중단 실험');
    assert.equal(saved().entries.at(-1).responseStatus, 'partial');
    await send(p, '최종 합계를 알려줘');
    assert(!JSON.stringify(calls.at(-1)).includes('999만'));
    await p.click('[data-do=more]');
    p.once('dialog', (d) => d.accept());
    const download = p.waitForEvent('download');
    await p.getByRole('button', { name: '대화 파일로 저장', exact: true }).click();
    const file = fs.readFileSync(await (await download).path(), 'utf8');
    assert.match(file, /미완료/);
    assert.match(file, /999만/);
    await p.keyboard.press('Escape');
    console.log('PASS interrupted stream omitted from model context and labelled on export');
    for (const active of [true, false]) {
      if (!active) {
        await p.keyboard.press('Control+k');
        await idle(p);
      }
      for (const previous of ['저장된 초안', '']) {
        const early = await tab('복원 중 입력한 질문', previous);
        assert.equal(await early.inputValue('#prompt'), [previous, '복원 중 입력한 질문'].filter(Boolean).join('\n'));
        assert.equal(await early.evaluate(() => activeId), null);
        await early.close();
      }
    }
    console.log('PASS delayed startup, four active-chat and existing-draft combinations');
    await setup(p);
    const initialCalls = calls.length;
    await p.route(
      '**/api/conversations',
      (route) => route.fulfill({ status: 500, json: { error: '모의 저장 오류' } }),
      { times: 1 }
    );
    await p.fill('#prompt', '저장 실패 후 남는 새 초안');
    await p.click('#send');
    await p.getByText(/새 대화의 초안을 유지했어요/).waitFor();
    await p.reload();
    await ready(p);
    assert.equal(await p.inputValue('#prompt'), '저장 실패 후 남는 새 초안');
    assert.equal(calls.length, initialCalls);
    console.log('PASS first save failure keeps a recoverable draft and sends nothing');
    await setup(p);
    await send(p, '같은 대화 시작');
    const b = await tab();
    const stale = await tab();
    await setup(b);
    await send(p, '최신 수정 내용');
    const before = calls.length;
    await setup(stale, 3);
    await stale.fill('#prompt', '도와줘');
    await stale.click('#send');
    await stale.getByText('최신 내용 보기', {exact:true}).waitFor();
    assert.equal(await stale.evaluate(() => !!activeChat().ask), false);
    await stale.reload();
    await ready(stale);
    assert.equal(await stale.inputValue('#prompt'), '도와줘');
    await stale.close();
    await b.evaluate(() => selectTool('@demo', '모의 업무 도구'));
    await b
      .locator('#upload')
      .setInputFiles({ name: '보관.txt', mimeType: 'text/plain', buffer: Buffer.from('전송하면 안 되는 첨부') });
    await b.waitForFunction(() => !fileBusy && attachedFiles().length === 1);
    await b.fill('#prompt', '보존할 초안');
    await b.click('#send');
    await b.getByRole('button', { name: '첨부하고 보내기' }).click();
    await b.getByText('새 대화로 복사', { exact: true }).waitFor();
    assert.equal(calls.length, before);
    assert.equal(await b.inputValue('#prompt'), '보존할 초안');
    assert.deepEqual(await b.evaluate(() => [attachedFiles()[0].name, selectedTools()[0].tag]), ['보관.txt', '@demo']);
    assert(!fs.readFileSync(db, 'utf8').includes('전송하면 안 되는 첨부'));
    assert.equal(saved().entries.at(-1).prompt, '최신 수정 내용');
    await b.getByText('최신 내용 보기', { exact: true }).click();
    await b.locator('#content').getByText('최신 수정 내용', { exact: true }).waitFor();
    assert.match(await b.innerText('#content'), /최신 수정 내용/);
    await b.keyboard.press('Escape');
    await b.getByText('새 대화로 복사', { exact: true }).click();
    await b.getByText(/새 대화에 복사했어요/).waitFor();
    assert.equal(await b.inputValue('#prompt'), '보존할 초안');
    assert.deepEqual(await b.evaluate(() => [attachedFiles()[0].name, selectedTools()[0].tag]), ['보관.txt', '@demo']);
    assert(!fs.readFileSync(db, 'utf8').includes('전송하면 안 되는 첨부'));
    assert.equal(calls.length, before);
    await b.close();
    console.log('PASS stale tab blocked before model call, latest preview and unsent copy preserved');
    let failed = false;
    await p.route('**/api/conversations', async (route) => {
      const data = route.request().postDataJSON();
      if (
        !failed &&
        data?.op === 'save' &&
        data.chat.entries.at(-1)?.reply &&
        data.chat.entries.at(-1)?.prompt === '응답 저장 실패'
      ) {
        failed = true;
        return route.fulfill({ status: 500, json: { error: '모의 디스크 오류' } });
      }
      return route.fallback();
    });
    await p.fill('#prompt', '응답 저장 실패');
    await p.click('#send');
    await p.getByText('저장만 다시 시도', { exact: true }).click();
    await idle(p);
    assert(failed);
    assert.equal(saved().entries.at(-1).prompt, '응답 저장 실패');
    assert.equal(calls.length, before + 1);
    console.log('PASS result retry without inference');
    await p.keyboard.press('Control+k');
    await setup(p, 4);
    await send(p, '보고서 작성');
    const first = saved().id;
    await p.keyboard.press('Control+k');
    await setup(p, 4);
    await send(p, '이메일 작성');
    const open = saved().ask.base;
    const count = calls.length;
    await p.evaluate(() => {
      const setting = guidanceSetting().querySelector('select');
      setting.value = '0';
      setting.dispatchEvent(new Event('change'));
    });
    assert.equal(await p.inputValue('#prompt'), open);
    await p.reload();
    await ready(p);
    assert.equal(await p.inputValue('#prompt'), open);
    await p.evaluate((id) => navigate(id), first);
    assert.equal(await p.inputValue('#prompt'), '보고서 작성');
    assert.equal(calls.length, count);
    assert.equal(JSON.parse(fs.readFileSync(db)).chats.filter((r) => r.chat.ask).length, 2);
    console.log('PASS both unsent clarification questions survive disabled suggestions and reload');
    await p.evaluate(() => navigate(session.chats.find((c) => c.id !== activeId && c.title === '같은 대화 시작').id));
    for (const width of [360, 390, 430]) {
      await p.setViewportSize({ width, height: 844 });
      for (const large of [false, true]) {
        await p.evaluate((large) => $('shell').classList.toggle('large-text', large), large);
        assert(await p.isVisible('.top .personal-link'));
        assert(await p.isVisible('.top #title'));
        assert(
          await p.evaluate(
            () =>
              document.documentElement.scrollWidth <= innerWidth &&
              Array.from(document.querySelectorAll('.top button')).every(
                (b) => b.getBoundingClientRect().right <= innerWidth + 1
              )
          )
        );
        await p.screenshot({ path: shots + '/mobile-' + width + '-' + large + '.png' });
      }
      await p.click('.top .personal-link');
      await p.click('#backToDesk');
      await p.click('.openleft');
      await p.locator('#sidebar [data-do=find]').click();
      await p.getByRole('searchbox').fill('같은 대화 시작');
      await p.locator('#content [data-do=recent]').first().click();
      await p.locator('#sidebar').waitFor({ state: 'hidden' });
      for (const [button, panel] of [
        ['.openleft', '#sidebar'],
        ['.openright', '#monitor'],
      ]) {
        await p.click(button);
        for (const key of ['Shift+Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab']) {
          await p.keyboard.press(key);
          assert(await p.evaluate((sel) => document.querySelector(sel).contains(document.activeElement), panel));
        }
        await p.keyboard.press('Escape');
        assert(await p.evaluate((sel) => document.activeElement.matches(sel), button));
      }
    }
    console.log('PASS mobile controls, recent tasks, panel containment and focus restoration at 360/390/430px');
    await idle(p);
    const peer = await tab();
    const alternate = http.createServer(mock.listeners('request')[0]);
    alternate.listen(0, '127.0.0.1');
    await once(alternate, 'listening');
    try {
      const count = calls.length;
      const address = 'http://127.0.0.1:' + alternate.address().port + '/v1';
      await peer.evaluate(async url => {
        const data = await request('servers');
        await request('servers', JSON.stringify({ servers: [{ name:'새 주소', url }], keyRevision: data.keyRevision }));
      }, address);
      await p.fill('#prompt', '확인 전에는 전송하지 마세요');
      await p.evaluate(() => loadStatus());
      await p.waitForFunction(() => connectionState() === 'changed');
      await p.reload();
      await p.waitForFunction(() => connectionState() === 'changed' && !harnessBusy);
      assert.ok(await p.isDisabled('#send'));
      await p.click('#connection');
      assert.ok((await p.innerText('.ext-confirm')).includes(address));
      await p.getByText('새 연결 사용').click();
      await ready(p);
      assert.equal(calls.length, count);
      assert.equal(await p.inputValue('#prompt'), '확인 전에는 전송하지 마세요');
      await setup(p);
      await send(p, '새 주소 확인 완료');
      assert.equal(calls.length, count + 1);
      await p.evaluate(async url => {
        const data = await request('servers');
        await request('servers', JSON.stringify({ servers: [{ name:'원래 주소', url }], keyRevision:data.keyRevision }));
      }, env.VIBDLE_LOCAL_BASE_URL);
    } finally {
      alternate.close();
      await peer.close();
    }
    console.log('PASS a second tab changing the server blocks the old tab across reload until explicitly accepted');
    await p.close();

    const original = JSON.parse(fs.readFileSync(db));
    const document = original.chats.find((r) =>
      r.chat.entries[0]?.prompt === goal && r.chat.entries[0]?.artifact?.text === draft
    );
    const entry = document.chat.entries[0];
    entry.finalCheck = { ok: true, version: entry.artifact.number, evidence: ['오늘의 행사 안내', '오늘의 행사 안내'] };
    entry.artifact.text += '\n최종문서전용문구';
    original.activeId = null;
    fs.writeFileSync(db, JSON.stringify(original));
    const previous = await tab();
    const modelCount = calls.length;
    await previous.click('.top-recent');
    await previous.getByRole('searchbox').fill('최종문서전용문구');
    await previous.locator('#content .search-excerpt').waitFor();
    assert.match(await previous.innerText('.search-excerpt'), /버전 1.*최종문서전용문구/);
    await previous.locator('#content [data-do=recent]').click();
    await previous.locator('[data-quality=hold]').waitFor();
    assert.match(await previous.innerText('[data-quality=hold]'), /이전 버전에서 검토/);
    await idle(previous);
    await previous.close();
    assert.equal(calls.length, modelCount);
    assert.equal(fs.readFileSync(db, 'utf8'), JSON.stringify(original));
    console.log('PASS search inside the final document and offline review of a legacy approval');
    original.chats.push({
      version: 1,
      chat: { id: 'broken-results', title: '손상된 결과', entries: [
        { kind:'agents', prompt:'오류', tasks:['하나'], states:['done'], results:[null] }
      ] },
    });
    for (const id of ['broken-results', document.chat.id]) {
      original.activeId = id;
      const input = JSON.stringify(original);
      fs.writeFileSync(db, input);
      const restored = await tab();
      assert.match(await restored.innerText('#notice'), /읽기 전용/);
      await restored.evaluate(id => navigate(id), document.chat.id);
      await restored.locator('[data-quality=hold]').waitFor();
      assert.equal(await restored.evaluate(() => connectionState()), 'ready');
      assert.equal(fs.readFileSync(db, 'utf8'), input);
      await restored.close();
    }
    console.log('PASS damaged agent results are isolated regardless of last selected chat');

    original.chats.push({
      version: 1,
      chat: { id: 'broken', title: '손상', entries: [{ kind: 'unknown', prompt: '오류' }] },
    });
    original.activeId = document.chat.id;
    const source = JSON.stringify(original);
    fs.writeFileSync(db, source);
    const recovered = await tab();
    assert.match(await recovered.innerText('#notice'), /읽기 전용/);
    await recovered.click('[data-do=more]');
    recovered.once('dialog', (d) => d.accept());
    const exported = recovered.waitForEvent('download');
    await recovered.getByText('대화 파일로 저장', { exact: true }).click();
    assert.match(fs.readFileSync(await (await exported).path(), 'utf8'), /최종문서전용문구/);
    assert.equal(fs.readFileSync(db, 'utf8'), source);
    assert.equal(calls.length, modelCount);
    assert.deepEqual(errors, []);
    console.log('PASS read-only recovery and export without changing the damaged archive');
  } finally {
    if (browser) await browser.close();
    if (child.exitCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
    mock.close();
    fs.rmSync(live, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
