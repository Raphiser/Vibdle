'use strict';

// Keyboard focus, names, live announcements and the small guards around the
// composer. Uses a loopback model and a temporary profile.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { launch } = require('./launch.cjs');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibdle-access-'));
const calls = [];
let slow = 0, status = 200, broken = true;
const server = http.createServer(async (req, res) => {
  const json = data => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)); };
  if (req.method === 'GET') return json({ data: ['demo', 'demo-b', 'other'].map(id => ({ id, max_model_len: 32768, max_completion_tokens: 2048 })) });
  let raw = '';
  for await (const part of req) raw += part;
  const prompt = String(JSON.parse(raw).messages.at(-1).content);
  calls.push(prompt);
  if (broken && prompt === '고장 작업') { res.statusCode = 400; return res.end('{"error":{"message":"refused"}}'); }
  if (slow) await new Promise(done => setTimeout(done, slow));
  json({ choices: [{ message: { content: prompt.includes('긴 글') ? '줄입니다.\n\n'.repeat(80) : '**회의 안내**\n\n금요일 오후 3시에 모입니다.' }, finish_reason: 'stop' }] });
});

(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, VIBDLE_CONFIG_DIR: home, VIBDLE_KEY_STORAGE: 'memory', VIBDLE_AUTO_DIAGNOSE: '0', VIBDLE_TEST_VAULT: '0',
    VIBDLE_LOCAL_BASE_URL: 'http://127.0.0.1:' + server.address().port + '/v1' };
  const child = spawn('dist/vibdle-local', ['local', 'ui'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let browser;
  const failed = [], errors = [];
  try {
    const { url, cookie } = await launch((await once(child.stdout, 'data'))[0]);
    browser = await chromium.launch({ channel: process.env.VIBDLE_TEST_BROWSER || 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'ko-KR' });
    await page.context().addCookies([cookie]);
    page.setDefaultTimeout(5000);
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(url);
    await page.waitForFunction(() => connectionState() !== 'checking');
    await page.evaluate(() => { setModel('demo'); });
    await page.waitForFunction(() => connectionState() === 'ready' && !harnessBusy);
    const idle = () => page.waitForFunction(() => !operation && !harnessBusy && $('conversationState').textContent === '이 기기에 저장');
    const fresh = () => page.evaluate(() => { closeDialog(); document.querySelector('nav .new').click(); selectMode('chat'); guideSize = 0; $('prompt').value = ''; renderControls(); });
    const send = async text => { await page.fill('#prompt', text); await page.click('#send'); await idle(); };
    const active = () => page.evaluate(() => { const a = document.activeElement; return { tag: a.tagName, id: a.id, text: (a.getAttribute('aria-label') || a.textContent).trim().slice(0, 60), dialog: !!a.closest('dialog'), answer: !!a.closest('.response') }; });
    async function group(name, run) {
      try { await run(); console.log('PASS ' + name); } catch (e) { failed.push(name); console.error('FAIL ' + name + '\n' + e.message.slice(0, 700)); }
    }

    await group('대화상자는 제목이나 첫 입력칸에서 시작한다', async () => {
      await fresh();
      await page.click('[data-do=more]');
      assert.equal((await active()).id, 'modalTitle');
      assert.equal(await page.locator('#modal [data-do=theme]').count(), 0);
      await page.keyboard.press('Escape');
      await page.evaluate(() => showSearch());
      assert.equal((await active()).tag, 'INPUT');
      await page.keyboard.press('Escape');
    });
    await group('보낸 뒤와 답변이 끝난 뒤에도 초점이 남는다', async () => {
      await fresh();
      await send('회의 안내를 써 줘.');
      assert.equal((await active()).answer, true, JSON.stringify(await active()));
      assert.equal(await page.locator('#announce').textContent(), '답변이 완성됐어요.');
      assert.equal(await page.locator('#messages').getAttribute('aria-live'), null);
      assert.match(await page.locator('.bubble').last().textContent(), /^내 질문/);
      const file = { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('내용') };
      await page.locator('#upload').setInputFiles(file);
      await page.getByRole('button', { name: 'a.txt 제거' }).click();
      assert.equal((await active()).id, 'prompt');
    });
    await group('위쪽을 읽는 동안 답변이 끝나도 화면을 옮기지 않는다', async () => {
      await fresh();
      await send('긴 글을 써 줘.');
      slow = 700;
      await page.fill('#prompt', '긴 글을 하나 더 써 줘.');
      await page.click('#send');
      await page.waitForFunction(() => operation && !operation.saving);
      await page.evaluate(() => { $('scroll').scrollTop = 40; });
      await idle();
      slow = 0;
      assert.equal(await page.evaluate(() => $('scroll').scrollTop), 40);
    });
    await group('확인창과 모델 목록에 이름과 선택 상태가 있다', async () => {
      await page.evaluate(() => { void askBeforeSend('시험 확인', ['내용'], '계속'); });
      await page.getByRole('dialog', { name: '시험 확인' }).waitFor();
      await page.keyboard.press('Escape');
      await page.evaluate(() => showModels());
      const search = page.locator('#modelSearch');
      assert.equal(await search.getAttribute('role'), 'combobox');
      await search.press('ArrowDown');
      const id = await search.getAttribute('aria-activedescendant');
      assert.ok(id);
      assert.equal(await page.locator('#' + id).getAttribute('role'), 'option');
      await page.locator('#modelResults [data-id=demo-b]').focus();
      await page.evaluate(() => updateModelDialog());
      assert.equal(await page.evaluate(() => document.activeElement.dataset.id), 'demo-b');
      await page.keyboard.press('Escape');
    });
    await group('보낼 수 있는 양을 넘은 첨부는 붙인 즉시 알린다', async () => {
      await fresh();
      await page.locator('#upload').setInputFiles({ name: 'big.txt', mimeType: 'text/plain', buffer: Buffer.alloc(96000, 97) });
      await page.locator('#attachments', { hasText: '한 번에 보낼 수 있는 양을 넘었어요 (94KB / 64KB)' }).waitFor();
      await page.getByRole('button', { name: 'big.txt 제거' }).click();
      await page.locator('#upload').setInputFiles(Array.from({ length: 7 }, (_, i) => ({ name: i + '.txt', mimeType: 'text/plain', buffer: Buffer.from('내용 ' + i) })));
      await page.locator('#modal', { hasText: '한 번에 6개까지 첨부할 수 있어요.' }).waitFor();
      assert.equal(await page.evaluate(() => attachedFiles().length), 6);
      await page.evaluate(() => { closeDialog(); attachmentsByChat.clear(); renderFiles(); });
    });
    await group('긴 답변 뒤에도 화면 전체가 밀리지 않는다', async () => {
      await fresh();
      await page.evaluate(() => { guideSize = 3; });
      await send('긴 글을 써 줘.');
      await page.locator('.guide').last().waitFor();
      await page.locator('.guide button').last().focus();
      const top = () => page.evaluate(() => [document.scrollingElement.scrollTop, document.querySelector('.top').getBoundingClientRect().top]);
      assert.deepEqual(await top(), [0, 0]);
      assert.equal(await page.evaluate(() => document.scrollingElement.scrollHeight), 800);
    });
    await group('400% 확대처럼 낮은 창에서는 페이지 전체를 스크롤한다', async () => {
      await page.setViewportSize({ width: 320, height: 256 });
      const size = await page.evaluate(() => ({ chat: $('scroll').clientHeight, page: document.scrollingElement.scrollHeight, wide: document.documentElement.scrollWidth }));
      assert.ok(size.chat > 256 && size.page > size.chat, JSON.stringify(size));
      assert.equal(size.wide, 320);
      await page.setViewportSize({ width: 390, height: 844 });
      const cut = await page.evaluate(() => Array.from(document.querySelectorAll('.top button')).filter(b => b.checkVisibility() && b.getBoundingClientRect().right > innerWidth).length);
      assert.equal(cut, 0);
      await page.setViewportSize({ width: 1280, height: 800 });
    });
    await group('패널과 최근 대화를 누른 뒤에도 초점이 남는다', async () => {
      await page.getByRole('button', { name: '작업 진행 상황 열기' }).click();
      assert.notEqual((await active()).tag, 'BODY');
      await page.getByRole('button', { name: '패널 닫기' }).click();
      assert.notEqual((await active()).tag, 'BODY');
      if (await page.locator('#recent button').first().isVisible()) {
        await page.locator('#recent button').first().click();
        assert.notEqual((await active()).tag, 'BODY');
      }
    });
    await group('작성 중인 양식은 확인한 뒤에만 버린다', async () => {
      await fresh();
      await page.evaluate(() => showTemplates());
      await page.getByRole('button', { name: '새 양식 만들기' }).click();
      // Nothing typed yet: leave without a question.
      await page.getByRole('button', { name: '돌아가기' }).click();
      await page.getByRole('button', { name: '새 양식 만들기' }).click();
      await page.locator('#content input').fill('작성 중');
      const ask = page.getByRole('dialog', { name: '작성한 내용을 버릴까요?' });
      for (const leave of [() => page.keyboard.press('Escape'), () => page.locator('#modal [data-do=close]').click(), () => page.getByRole('button', { name: '돌아가기' }).click()]) {
        await leave();
        await ask.getByRole('button', { name: '취소' }).click();
        await page.waitForFunction(() => !leaving);
        assert.equal(await page.locator('#content input').inputValue(), '작성 중');
      }
      for (let i = 0; i < 3; i++) {
        await page.keyboard.press('Escape');
        await ask.waitFor();
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !leaving);
        assert.equal(await page.locator('#content input').inputValue(), '작성 중', 'Esc만 눌러도 내용은 남는다');
      }
      await page.keyboard.press('Escape');
      await ask.getByRole('button', { name: '버리기' }).click();
      await page.locator('#modal').waitFor({ state: 'hidden' });
    });
    await group('표를 복사해 붙이면 글자로, 그림만 있으면 첨부로 넣는다', async () => {
      await fresh();
      const paste = (text, names) => page.evaluate(([text, names]) => {
        const data = new DataTransfer();
        if (text) data.setData('text/plain', text);
        for (const name of names) data.items.add(new File([new Uint8Array(4)], name, { type: 'image/png' }));
        const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
        $('prompt').dispatchEvent(event);
        return event.defaultPrevented;
      }, [text, names]);
      assert.equal(await paste('품목\t수량\n볼펜\t120', ['image.png']), false);
      assert.equal(await paste('', ['image.png']), true);
      assert.equal(await paste('사진.png', ['사진.png']), true, '파일 이름만 있는 복사는 첨부로 다룬다');
      await page.waitForFunction(() => !fileBusy);
      await page.evaluate(() => { closeDialog(); attachmentsByChat.clear(); renderFiles(); });
    });
    await group('파일을 읽는 동안 더 올린 파일도 버리지 않는다', async () => {
      await page.evaluate(() => Promise.all(['가', '나', '다'].map(n => attachFiles([new File(['내용 ' + n], n + '.txt')]))));
      await page.waitForFunction(() => !fileBusy);
      assert.deepEqual(await page.evaluate(() => attachedFiles().map(f => f.name)), ['가.txt', '나.txt', '다.txt']);
      await page.evaluate(() => { attachmentsByChat.clear(); renderFiles(); });
    });
    await group('나눠 실행한 작업의 실패를 알리고 실패한 작업만 다시 보낸다', async () => {
      await fresh();
      await page.evaluate(() => { selectMode('agents'); guideSize = 3; });
      await send('첫 작업\n고장 작업');
      assert.match(await page.locator('#announce').textContent(), /2개 중 1개를 마쳤어요/);
      assert.match(await page.locator('.response').last().innerText(), /2개 중 1개 완료 · 1개 확인 필요/);
      const before = calls.length;
      broken = false;
      await page.getByRole('button', { name: '실패한 작업만 다시 실행' }).click();
      await page.waitForFunction(() => activeChat().entries.length === 2);
      await idle();
      assert.deepEqual(calls.slice(before).filter(c => /작업$/.test(c)), ['고장 작업']);
      broken = true;
    });
    await group('PDF는 150쪽까지만 읽는다', async () => {
      const pdf = pages => {
        const objects = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Count ' + pages + '/Kids[' + Array(pages).fill('3 0 R').join(' ') + ']>>',
          '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Font<</F 4 0 R>>>>/Contents 5 0 R>>',
          '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>', '<</Length 32>>stream\nBT /F 12 Tf 9 9 Td (Page) Tj ET  \nendstream'];
        let body = '%PDF-1.4\n';
        const at = objects.map((o, i) => { const start = body.length; body += (i + 1) + ' 0 obj' + o + 'endobj\n'; return start; });
        const xref = body.length;
        return body + 'xref\n0 6\n0000000000 65535 f \n' + at.map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('') +
          'trailer<</Size 6/Root 1 0 R>>\nstartxref\n' + xref + '\n%%EOF';
      };
      const read = pages => page.evaluate(async source => {
        try { return (await pdfText(new TextEncoder().encode(source).buffer)).text; } catch (e) { return e.message; }
      }, pdf(pages));
      assert.match(await read(150), /\[150쪽\]\nPage$/);
      assert.match(await read(151), /150쪽 이내로/);
    });
    await group('자료 없이 보낸 시작 업무는 한 번 멈추고, 대화에는 자료의 첫 줄로 이름을 붙인다', async () => {
      await fresh();
      const before = calls.length;
      await page.getByRole('button', { name: '회의 메모 정리', exact: true }).click();
      await page.click('#send');
      await page.locator('#notice', { hasText: '붙여 넣거나 파일을 첨부' }).waitFor();
      assert.equal(calls.length, before);
      await page.evaluate(() => { $('prompt').value += '6월 4일 봄나들이 준비 회의\n민지: 안내문'; renderControls(); });
      await page.click('#send');
      await idle();
      assert.equal(await page.evaluate(() => activeChat().title), '회의 메모 정리 · 6월 4일 봄나들이 준비 회의');
      await page.click('[data-do=more]');
      await page.getByRole('button', { name: '대화 이름 바꾸기' }).click();
      await page.getByRole('textbox', { name: '대화 이름' }).fill('봄나들이');
      await page.keyboard.press('Enter');
      await idle();
      await page.reload();
      await page.waitForFunction(() => connectionState() !== 'checking' && session.chats.length);
      assert.equal(await page.evaluate(() => activeChat().title), '봄나들이');
      assert.match(await page.locator('#recent [aria-current]').textContent(), /봄나들이.*오늘/);
    });
    await group('비어 있는 오류 상자를 숨기고 버전 비교에 글자를 붙인다', async () => {
      await page.evaluate(() => { openDialog('시험', [element('p', '', 'inline-error')]); });
      assert.equal(await page.locator('#content .inline-error').isVisible(), false);
      const rows = await page.evaluate(() => markLines('가\n가\n나', '가\n다').map(([line, changed]) => line + (changed ? '*' : '')));
      assert.deepEqual(rows, ['가', '가*', '나*']);
      await page.evaluate(() => closeDialog());
    });
    await group('글자와 초점 표시의 대비가 기준을 넘고, 글자 크게가 창에도 적용된다', async () => {
      const measured = await page.evaluate(() => {
        const luminance = c => { const [r, g, b] = c.map(v => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
        const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        const rgb = (color, base) => { canvas.fillStyle = base || '#fff'; canvas.fillRect(0, 0, 1, 1); canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3); };
        const ratio = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
        const out = {};
        for (const theme of ['light', 'dark']) {
          document.documentElement.dataset.theme = theme;
          const probe = element('div'); $('messages').hidden = false; $('messages').append(probe);
          const css = name => { probe.style.color = 'var(' + name + ')'; return getComputedStyle(probe).color; };
          const bg = rgb(css('--bg'));
          const warn = element('div', '문구', 'source-notice language-warning'); const head = element('div', undefined, 'artifact-head'); const strong = element('strong', '결과물'); head.append(strong); $('messages').append(warn, head);
          out[theme] = { ring: ratio(rgb(css('--focus')), bg), border: ratio(rgb(getComputedStyle($('composer')).borderTopColor), bg),
            warn: ratio(rgb(getComputedStyle(warn).color), rgb(getComputedStyle(warn).backgroundColor, 'rgb(' + bg + ')')), version: ratio(rgb(getComputedStyle(strong).color), bg) };
          probe.remove(); warn.remove(); head.remove();
        }
        applyTheme();
        return out;
      });
      for (const [theme, m] of Object.entries(measured)) {
        assert.ok(m.ring >= 3 && m.border >= 3, theme + JSON.stringify(m));
        assert.ok(m.warn >= 4.5 && m.version >= 4.5, theme + JSON.stringify(m));
      }
      await page.evaluate(() => { document.querySelector('.type-size').click(); openDialog('시험', [element('p', '본문')]); });
      assert.ok(await page.locator('#content p').evaluate(n => parseFloat(getComputedStyle(n).fontSize)) >= 18);
      await page.evaluate(() => { closeDialog(); document.querySelector('.type-size').click(); });
    });
    await group('파일이나 조회 하나를 못 받아도 화면이 스스로 복구된다', async () => {
      const lossy = async (target, times) => {
        const context = await browser.newContext({ locale: 'ko-KR' });
        await context.addCookies([cookie]);
        const p = await context.newPage(), seen = [];
        let left = times, loads = 0;
        p.on('pageerror', e => seen.push(e.message));
        await p.route(url => url.pathname === target, r => (left-- > 0 ? r.abort('connectionrefused') : r.continue()));
        await p.route(url => url.pathname === '/', r => { loads++; return r.continue(); });
        await p.goto(url, { waitUntil: 'commit' });
        return { p, seen, loads: () => loads };
      };
      const ready = p => p.waitForFunction(() => document.readyState === 'complete' && typeof request === 'function' && ['ready', 'choose'].includes(connectionState()) && [...document.querySelectorAll('link[rel=stylesheet]')].every(l => l.sheet));
      for (const target of ['/personal-language.js', '/icons.js', '/extensions.js', '/desk.css']) {
        const { p, seen, loads } = await lossy(target, 1);
        await ready(p);
        assert.equal(loads(), 2, target);
        assert.deepEqual(seen, [], target);
        assert.equal(await p.evaluate(() => sessionStorage.getItem('vibdle.reloads')), null, target);
        await p.context().close();
      }
      for (const target of ['/api/status', '/api/conversations', '/api/models']) {
        const { p, loads } = await lossy(target, 1);
        await ready(p);
        assert.equal(loads(), 1, target);
        await p.context().close();
      }
      // A file that never arrives must not reload the page forever.
      const { p, loads } = await lossy('/personal-language.js', Infinity);
      await p.waitForTimeout(2500);
      assert.equal(loads(), 4);
      await p.context().close();
    });
    await group('앱이 꺼지면 어느 화면에서든 꺼졌다고 알린다', async () => {
      await fresh();
      const exited = once(child, 'exit');
      child.kill();
      await exited;
      await page.evaluate(() => showTemplates());
      await page.locator('#modal', { hasText: 'Vibdle이 꺼져 있어 불러오지 못했어요' }).waitFor();
      await page.waitForFunction(() => connectionState() === 'engine');
      assert.match(await page.locator('#connection').textContent(), /앱 연결 필요/);
      await page.evaluate(() => { closeDialog(); document.querySelector('.personal-link').click(); });
      await page.locator('#personalNote', { hasText: '기록은 그대로 있어요' }).waitFor();
      assert.doesNotMatch(await page.locator('#personalNote').textContent(), /백업을 복원/);
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    child.kill();
    server.closeAllConnections();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
  if (failed.length) process.exitCode = 1;
})().catch(e => { console.error(e); process.exit(1); });
