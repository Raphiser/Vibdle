// Opt-in, billable end-to-end test. Use a dedicated, already-connected
// OpenRouter or Local UI server. No credential access, tool approvals or API mocks.
// --run-failures [--local] reads VIBDLE_QA_FAILURES from the strict replay report.
// Optional VIBDLE_QA_ONLY points to a JSON subset of IDs for fresh retries.
// VIBDLE_QA_WEB_PORT=... VIBDLE_QA_WEB_KEY=... VIBDLE_QA_MODEL=... node tests/live-goals.cjs --run-48
const fs = require('node:fs'),
  assert = require('node:assert/strict'),
  { chromium } = require('playwright');
const { checkGoal } = require('./goal-checks.cjs');
const { diagnostics } = require('./goal-outcomes.cjs');
const connectOpenRouter = require('./connect-openrouter.cjs');
const { launch } = require('./launch.cjs');
const rerun = process.argv[2] === '--run-failures';
const local = process.argv.includes('--local');
const suite = process.argv[2] === '--run-suite';
const baseline = require('./goals-48.json');
const fresh = require('./goals-new.json');
const cohort = [...baseline, ...fresh];
const repeats = ['sky', 'rename', 'seats'].flatMap((k) =>
  [2, 3].map((pass) => ({ ...cohort.find((t) => t.id === k), repeat: k, id: k + '-' + pass, group: '반복' }))
);
const issues = process.argv[2] === '--run-issues';
const scope = issues ? JSON.parse(fs.readFileSync(process.env.VIBDLE_QA_ISSUES, 'utf8')) : [];
if (issues)
  assert(Array.isArray(scope) && scope.length > 0 && scope.length <= 24 && new Set(scope).size === scope.length);
const report = rerun ? JSON.parse(fs.readFileSync(process.env.VIBDLE_QA_FAILURES, 'utf8')) : undefined;
const catalog = [...cohort, ...repeats];
const failed = report?.failures.map(({ id }) => {
  const item = catalog.find((t) => t.id === id);
  assert(item && report.results.some((v) => v.id === id && v.problems.length));
  return item;
});
if (rerun) assert(new Set(failed.map((t) => t.id)).size === failed.length);
if (rerun) assert(report.mode === 'strict' && failed.length && failed.length === report.cases - report.passed);
const subset =
  rerun && process.env.VIBDLE_QA_ONLY ? JSON.parse(fs.readFileSync(process.env.VIBDLE_QA_ONLY, 'utf8')) : undefined;
if (subset) assert(Array.isArray(subset) && subset.length && new Set(subset).size === subset.length);
const cases = rerun
  ? subset
    ? failed.filter((t) => subset.includes(t.id))
    : failed
  : issues
    ? cohort.filter((t) => scope.includes(t.id))
    : suite
      ? [...cohort, ...repeats]
      : baseline;
const port = Number(process.env.VIBDLE_QA_WEB_PORT),
  target = process.env.VIBDLE_QA_MODEL;
assert(
  target &&
    Number.isInteger(port) &&
    port > 0 &&
    port <= 65535 &&
    (rerun || issues || suite || process.argv[2] === '--run-48')
);
assert.equal(
  new Set(cases.map((t) => t.id)).size,
  rerun ? (subset?.length ?? failed.length) : issues ? scope.length : suite ? 66 : 48
);
const url = 'http://127.0.0.1:' + port + '/';
// VIBDLE_QA_WEB_KEY is the part after ?key= in the address the server printed.
let session;
const out = 'output/playwright/live/run-' + Date.now();
fs.mkdirSync(out, { recursive: true });
const write = (k, v) => fs.writeFileSync(out + '/' + k + '.json', JSON.stringify(v, null, 2));
console.log('Artifacts', out);
const meta = {},
  audit = [];
write('cases', cases);
// Selection uses only visible AI provenance and the operation supplied at runtime.
function choose(turn) {
  const first = turn.origins.indexOf('ai');
  // Exercise an edit before the primary review-and-save control if available.
  if (!rerun || turn.question) return first;
  const editable = turn.origins.findIndex((origin, i) => origin === 'ai' && turn.operations[i] !== 'check');
  return editable < 0 ? first : editable;
}
// An existing API-only process keeps the in-memory connection. Optionally
// serve just the static UI files from this checkout on the loopback origin.
// No API calls, responses, model choices, credentials or headers are replaced.
const localAssets = process.argv.includes('--workspace-ui');
const assets = [
  'task-engine.js',
  'office.js',
  'grounding.js',
  'artifacts.js',
  'quality.js',
  'cloud.js',
  'app.js',
  'answers.js',
  'turns.js',
  'guidance.js',
  'workspace.js',
  'workspace.css',
  'desk.js',
  'desk.css',
];
write('manifest', {
  localAssets,
  local,
  rerun,
  target,
  subset,
  source: rerun ? require('node:path').basename(process.env.VIBDLE_QA_FAILURES) : undefined,
  files: Object.fromEntries(
    [
      ...assets.map((f) => 'ui/' + f),
      'ui/index.html',
      'tests/goals-48.json',
      'tests/goals-new.json',
      'tests/live-goals.cjs',
      'tests/connect-openrouter.cjs',
      'tests/goal-outcomes.cjs',
    ].map((f) => [f, require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex')])
  ),
});
async function test(browser, t, n) {
  const id = t.id,
    rows = [],
    info = (meta[id] = { steps: [], saved: false, issues: [] });
  const mobile = n % 7 === 3;
  const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1366, height: 840 } });
  session ??= launch(url + '?key=' + process.env.VIBDLE_QA_WEB_KEY);
  await page.context().addCookies([(await session).cookie]);
  page.setDefaultTimeout(18000);
  const q = (s) => page.locator(s);
  info.mobile = mobile;
  info.clicks = [];
  if (rerun) {
    info.downloadEvents = 0;
    page.on('download', () => {
      info.downloadEvents++;
      info.downloadedAt = new Date().toISOString();
    });
  }
  const record = () => {
    write(id, rows);
    write('meta', meta);
  };
  page.on('pageerror', (e) => info.issues.push(e.message.slice(0, 130)));
  if (!rerun) await page.addInitScript((id) => sessionStorage.setItem('vibdle.model.openrouter', id), target);
  await page.route('**/*', async (r) => {
    const req = r.request(),
      u = new URL(req.url());
    if (u.origin !== new URL(url).origin) return r.abort();
    if (localAssets && req.method() === 'GET' && u.pathname === '/') {
      const page = await r.fetch();
      const original = await page.text();
      // Only bridge newly introduced scripts when testing an older running server.
      const patch = original
        .replace(/^  <script src="turns.js" defer><\/script>\n/gm, '')
        .replace(
          '  <script src="answers.js" defer></script>',
          '  <script src="answers.js" defer></script>\n  <script src="turns.js" defer></script>'
        )
        .replace(/^  <(?:link rel="stylesheet" href="desk.css">|script src="desk.js" defer><\/script>)\n/gm, '')
        .replace(/(  .*?"workspace\.(?:css|js)".*)$/gm, (line) => line + '\n' + line.replace('workspace.', 'desk.'))
        .replace(/^  <script src="(?:task-engine|artifacts|office|grounding).js" defer><\/script>\n/gm, '')
        .replace(
          '  <script src="quality.js"',
          '  <script src="task-engine.js" defer></script>\n  <script src="office.js" defer></script>\n  <script src="grounding.js" defer></script>\n  <script src="artifacts.js" defer></script>\n  <script src="quality.js"'
        );
      assert.equal(
        patch.replace(/(<meta name="vibdle-token" content=")[^"]+/, '$1__VIBDLE_TOKEN__') ===
          fs.readFileSync('ui/index.html', 'utf8'),
        true
      );
      return r.fulfill({ response: page, body: patch });
    }
    if (localAssets && req.method() === 'GET' && assets.includes(u.pathname.slice(1)))
      return r.fulfill({ path: 'ui' + u.pathname });
    if (req.method() === 'POST' && /^\/api\/(chat|work)(\/stream)?$/.test(u.pathname)) {
      const b = req.postDataJSON();
      if (b.model !== target || b.maxTokens !== 16384 || b.image || (b.documents && !t.file)) return r.abort();
      audit.push({
        id,
        model: b.model,
        kind: b.prompt?.startsWith('Vibdle 작업 계획') ? 'plan' : b.reviewStage || b.choiceStage?.kind || 'answer',
        path: u.pathname,
        defineCriteria: b.defineCriteria,
      });
      write('audit', audit);
    }
    return r.continue();
  });
  page.on('response', async (res) => {
    if (new URL(res.url()).pathname !== '/api/chat' || res.request().method() !== 'POST') return;
    const typ = res.request().postDataJSON().reviewStage;
    if (typ)
      try {
        const v = await res.json();
        fs.appendFileSync(
          out + '/verdicts.jsonl',
          JSON.stringify({ id, typ, reply: v.reply, ms: v.elapsedMs, truncated: v.truncated }) + '\n'
        );
      } catch {}
  });
  const ready = async (selected) => {
    for (let confirm = 0; confirm < 6; confirm++) {
      await page.waitForFunction(
        (picked) =>
          document.querySelector('dialog[open]') ||
          (!operation &&
            !confirming &&
            (document.querySelector('.response:last-child .guide-pick:enabled') ||
              (picked &&
                !document.querySelector('.response:last-child .guide-pick') &&
                activeChat()?.entries.at(-1)?.decision?.label === picked &&
                document.querySelector('.response:last-child .finish-primary:enabled')) ||
              activeChat()?.entries.at(-1)?.error)),
        selected,
        { timeout: 240000 }
      );
      const modal = q('dialog[open]').last();
      if (!(await modal.isVisible())) return;
      const title = await modal.innerText();
      assert(await page.evaluate((id) => model === id, target));
      if (t.file && title.includes('첨부 자료 확인'))
        await modal.getByText('외부 전송 안내 보기', { exact: true }).click();
      else if (title.includes('OpenRouter') && title.includes('확인하고 보내기'))
        await modal.getByText('확인하고 보내기', { exact: true }).click();
      else throw Error('승인 범위 밖의 대화상자 ' + title.split('\n')[0]);
    }
    throw Error('확인 반복');
  };
  const send = async (text) => {
    await q('#prompt').fill(text);
    await q('#send').click();
  };
  try {
    await page.goto(url);
    if (!local) await connectOpenRouter(page);
    if (rerun) {
      await page.waitForFunction(() => status?.profile && (catalogLoaded || catalogError), null, { timeout: 45000 });
      const state = await page.evaluate(
        (id) => ({
          profile: status.profile,
          provider: status.provider,
          ready: status.profile === 'local' || status.keyConfigured,
          current: model,
          found: catalog.includes(id),
          error: catalogError,
        }),
        target
      );
      assert(
        state.ready && state.found && (local ? state.profile === 'local' : state.provider === 'openrouter'),
        JSON.stringify(state)
      );
      if (state.current !== target) {
        await q('#connection').click();
        await q('#modelSearch').fill(target);
        await q('#modelResults [data-do=model-choose]').filter({ hasText: target }).first().click();
      }
    }
    await page.waitForFunction(
      () =>
        catalogLoaded &&
        catalog.includes(model) &&
        document.querySelector('#connectionDot')?.dataset.state === 'ready' &&
        typeof parseEvidence === 'function' &&
        typeof TaskEngine === 'object',
      null,
      { timeout: 45000 }
    );
    info.defaults = await page.evaluate(() => ({
      model,
      mode,
      guideSize,
      preferences,
      language,
      quality: qualityEnabled(),
      technical: showTechnical,
      connected: status.profile === 'local' || (status.provider === 'openrouter' && status.keyConfigured),
    }));
    assert.deepEqual(info.defaults, {
      model: target,
      mode: 'work',
      guideSize: 4,
      preferences: { maxTokens: 16384, auto: false, stream: true },
      language: { fixed: false, skipRepair: false },
      quality: true,
      technical: false,
      connected: true,
    });
    if (process.argv.includes('--preflight')) {
      console.log('PREFLIGHT', id, info.defaults.model);
      return;
    }
    if (!(await q('nav .new').isVisible())) await q('.openleft').click();
    await q('nav .new').click();
    if (process.argv.includes('--basic')) {
      await q('.actions .mode').click();
      await q('#content [data-id="chat"]').click();
      await page.waitForFunction(() => mode === 'chat');
      info.executionMode = 'chat';
    }
    if (t.file) {
      await q('#upload').setInputFiles({ name: '생산실적.csv', mimeType: 'text/csv', buffer: Buffer.from(t.file) });
      await q('.attachment').first().waitFor();
    }
    let start = Date.now(),
      changes = [...(t.changes || (t.change ? [t.change] : []))],
      picks = 0;
    await send(t.prompt);
    for (let i = 0; i < 7; i++) {
      await ready(rerun && rows.at(-1)?.picked);
      const cur = q('.response:last-child');
      if (
        rerun &&
        !picks &&
        !changes.length &&
        (await page.evaluate(() => !activeChat().ask && !activeChat().entries.at(-1)?.finalCheck))
      ) {
        for (
          let refresh = 0;
          refresh < (subset && local ? 5 : 2) && !(await cur.locator('.guide-pick[data-origin=ai]:enabled').count());
          refresh++
        ) {
          const more = cur.getByRole('button', { name: '다른 AI 제안', exact: true });
          if (!(await more.isVisible()) || !(await more.isEnabled())) break;
          info.refreshes = (info.refreshes || 0) + 1;
          await more.click();
          await ready();
        }
      }
      const turn = await page.evaluate(() => {
        const chat = activeChat(),
          e = chat.ask || chat.entries.at(-1),
          buttons = [...document.querySelectorAll('.response:last-child .guide-pick')];
        return {
          ...e,
          chatId: chat.id,
          document: currentDocument(e),
          operations: buttons.map((b) => b.dataset.operation || ''),
          options: buttons.map((b) => b.dataset.choice),
          origins: buttons.map((b) => b.dataset.origin),
          overflow: document.documentElement.scrollWidth > innerWidth,
          question: !!(chat.ask || e.clarification || e.next?.ask),
        };
      });
      if (rerun) {
        if (info.chatId) assert.equal(turn.chatId, info.chatId);
        info.chatId = turn.chatId;
      }
      if (turn.origins.includes('ai')) {
        assert(turn.next?.screened && turn.suggestionInfo?.screen?.valid);
        assert(turn.calls.some((c) => c.purpose === 'screen'));
        assert(turn.options.every((s, i) => turn.origins[i] !== 'ai' || turn.next.options.includes(s)));
      }
      rows.push(turn);
      info.steps.push({
        ms: Date.now() - start,
        ai: turn.origins.filter((v) => v === 'ai').length,
        question: turn.question,
        kind: turn.kind,
      });
      record();
      console.log(id, i, turn.kind, turn.criteria?.length || 0, turn.options.join('/'));
      assert(!turn.error, turn.error);
      if (turn.reply) assert.equal(turn.model, target);
      if (turn.overflow) info.issues.push('가로 스크롤');
      if (!(await q('#prompt').isEditable())) info.issues.push('직접 입력 불가');
      if (/VIBDLE_NEXT/.test(await q('#messages').innerText())) info.issues.push('내부 표시 노출');
      if (!turn.origins.includes('ai') && !turn.finalCheck) info.issues.push('AI 선택지 없음 ' + i);
      if (turn.reply && !turn.criteria?.length) info.issues.push('조건 없음 ' + i);
      if (new Set(turn.options).size !== turn.options.length) info.issues.push('중복 선택지');
      if (
        i &&
        rows[i - 1].picked &&
        ![
          turn.task?.decisions?.at(-1)?.label,
          turn.decision?.label,
          turn.parent?.label,
          turn.priorDecision?.label,
        ].includes(rows[i - 1].picked)
      )
        info.issues.push('선택 이력 확인 ' + i);
      if (await q('.guide').count()) await q('.guide').last().scrollIntoViewIfNeeded();
      await page.screenshot({ path: out + '/' + id + i + '.png' });
      // If an earlier attempt stalled after a typed edit, use the first
      // available AI suggestion before editing in the fresh local retry.
      const tryBeforeEdit = subset && local && !picks && !turn.finalCheck && choose(turn) >= 0;
      if (!turn.question && changes.length && !tryBeforeEdit) {
        turn.typed = changes.shift();
        record();
        start = Date.now();
        await send(turn.typed);
        continue;
      }
      const index = choose(turn);
      if (!turn.finalCheck && (turn.question || (picks < 2 && index >= 0))) {
        if (picks >= 5 || !turn.options[index]) throw Error('선택으로 진행 불가');
        const button = cur.locator('.guide-pick').nth(index);
        assert.equal(await button.getAttribute('data-origin'), turn.origins[index]);
        assert.equal(await button.getAttribute('data-choice'), turn.options[index]);
        if (rerun) {
          assert.equal(turn.origins[index], 'ai');
          assert((await button.isVisible()) && (await button.isEnabled()));
        }
        turn.picked = turn.options[index];
        turn.pickedOrigin = turn.origins[index];
        if (turn.pickedOrigin === 'ai') assert(turn.next?.options.includes(turn.picked));
        turn.pickedOp = turn.operations[index];
        picks++;
        record();
        start = Date.now();
        await button.click();
        info.clicks.push({
          step: i,
          index,
          origin: turn.pickedOrigin,
          label: turn.picked,
          op: turn.pickedOp,
          at: new Date().toISOString(),
        });
        record();
        continue;
      }
      assert(turn.reply && !turn.partialError && !turn.truncated);
      if (rerun) assert.equal(info.downloadEvents, 0, '저장 요청 전 다운로드 발생');
      const download = page.waitForEvent('download', { timeout: 300000 }).catch(() => null);
      const inspected = !!turn.finalCheck;
      start = Date.now();
      const saveButton = cur.getByRole('button', { name: /^(?:(?:다시 )?검토 후 )?저장$/ });
      if (!inspected || turn.finalCheck.ok || rerun) {
        if (inspected && !turn.finalCheck.ok) info.priorHold = turn.finalCheck.reason;
        info.saveButton = await saveButton.innerText();
        info.saveRequestedAt = new Date().toISOString();
        await saveButton.click();
      }
      if ((!inspected || (rerun && !turn.finalCheck.ok)) && !local) {
        const modal = q('dialog.ext-confirm');
        await modal.waitFor();
        assert.match(await modal.innerText(), /OpenRouter로 최종본 검토/);
        if (t.file) assert.match(await modal.innerText(), /생산실적.csv/);
        assert(await page.evaluate((id) => model === id && qualityEnabled(), target));
        await modal.getByText('확인하고 보내기', { exact: true }).click();
        await page.waitForFunction(() => !operation && !!activeChat().entries.at(-1).finalCheck, null, {
          timeout: 300000,
        });
      }
      if (local)
        await page.waitForFunction(() => !operation && !!activeChat().entries.at(-1).finalCheck, null, {
          timeout: 300000,
        });
      info.reviewMs = inspected ? info.steps.at(-1).ms : Date.now() - start;
      const final = await page.evaluate(() => {
        const e = activeChat().entries.at(-1);
        return { ...e, document: currentDocument(e) };
      });
      turn.beforeSaveNext = turn.next;
      turn.beforeSaveInfo = turn.suggestionInfo;
      turn.draft = turn.finalCheck?.original || turn.document;
      Object.assign(turn, final);
      info.check = turn.finalCheck.ok;
      info.corrected = !!turn.finalCheck.original;
      record();
      await cur.locator('[data-quality]').scrollIntoViewIfNeeded();
      await page.screenshot({ path: out + '/' + id + '-final.png' });
      if ((await page.evaluate(() => reviewContext(activeChat()).goal)) !== t.prompt)
        info.issues.push('최초 요청 불일치');
      if (rerun) {
        info.applied = info.clicks.map(({ label, step }) =>
          rows
            .slice(step + 1)
            .some((r) =>
              [
                r.decision?.label,
                r.priorDecision?.label,
                r.parent?.label,
                ...(r.task?.decisions || []).map((d) => d.label),
              ].includes(label)
            )
        );
        info.documentIssue = await page.evaluate(() => localReviewIssue(activeChat(), activeChat().entries.at(-1)));
        await page
          .waitForFunction(() => document.getElementById('conversationState').textContent === '이 기기에 저장', null, {
            timeout: 15000,
          })
          .catch(() => info.issues.push('대화 저장 상태 확인 필요'));
        if (!info.clicks.length) info.issues.push('AI 후보 클릭 미완료');
        if (info.applied.some((v) => !v)) info.issues.push('선택 이력 누락');
      }
      if (!info.check) {
        if (rerun) assert(!info.downloadEvents, '보류 시 다운로드 발생');
        info.hold = turn.finalCheck.reason;
        console.log('HOLD', id, info.hold);
        return;
      }
      assert.equal(turn.finalCheck.model, target);
      const file = await download;
      assert(file);
      await file.saveAs(out + '/' + id + '.md');
      assert.equal(fs.readFileSync(out + '/' + id + '.md', 'utf8'), turn.document);
      if (rerun) {
        assert.equal(info.downloadEvents, 1, '파일은 저장 요청마다 한 번만 내려받아야 합니다.');
        info.autoSaved = /^(?:다시 )?검토 후 저장$/.test(info.saveButton) && !turn.finalCheck?.candidate;
      }
      info.saved = true;
      info.download = {
        suggested: file.suggestedFilename(),
        bytes: Buffer.byteLength(turn.document),
        sha256: require('node:crypto').createHash('sha256').update(turn.document).digest('hex'),
      };
      const evid = turn.finalCheck.evidence || [];
      if (
        evid.length !== Math.max(turn.criteria?.length || 0, 1) ||
        !evid.flat().every((v) => turn.document.includes(v))
      )
        info.issues.push('근거 불일치');
      Object.assign(info, checkGoal(t, turn.document, turn.task));
      console.log('SAVED', id, info.corrected, info.missing, info.issues);
      return;
    }
    throw Error('단계 상한');
  } catch (e) {
    info.error = e.message.split('\n')[0].slice(0, 180);
    console.log('ERROR', id, info.error);
    await page.screenshot({ path: out + '/' + id + '-error.png' }).catch(() => {});
  } finally {
    await page.close();
    info.diagnostics = diagnostics(info);
    if (info.diagnostics.errors.length) process.exitCode = 1;
    record();
  }
}
(async () => {
  const browser = await chromium.launch(process.env.VIBDLE_TEST_BROWSER === 'chromium' ? {} : { channel: 'chrome' });
  try {
    if (process.argv.includes('--preflight')) {
      await test(browser, cases[0], 0);
      assert(!meta[cases[0].id].error);
      return;
    }
    for (const [from, to] of [
      [0, Math.min(8, cases.length)],
      [8, Math.min(38, cases.length)],
      [38, cases.length],
    ]) {
      let next = from;
      await Promise.all(
        Array.from({ length: 3 }, async () => {
          while (next < to) {
            const index = next++;
            await test(browser, cases[index], index);
            if ((!rerun || !local) && Object.values(meta).filter((m) => m.error).length >= 3)
              throw Error('반복 오류로 중단');
          }
        })
      );
    }
    const outcomes = Object.values(meta);
    const errors = outcomes.filter((m) => m.diagnostics.errors.length);
    console.log('Finished', outcomes.filter((m) => m.saved).length, 'saved,', errors.length, 'runtime failures,',
      outcomes.filter((m) => m.diagnostics.warnings.length).length, 'with advisories');
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
