// node tests/replay-goals.cjs <run> [--explore] [--baseline reviewed.json]
// Default: fail on unapproved issues. A reviewed baseline has the shape
// { "alerts": [{ "id": "sorting", "issue": "exact message" }], "holds": ["tag"] }.
// Run offline with the directory produced by live-goals.cjs. Exercise the
// current browser logic on real model responses without contacting the model.
const fs = require('node:fs'),
  vm = require('node:vm'),
  assert = require('node:assert/strict');
const { checkGoal } = require('./goal-checks.cjs');
const { diagnostics } = require('./goal-outcomes.cjs');
const { values, positionals } = require('node:util').parseArgs({
  options: {
    explore: { type: 'boolean' },
    strict: { type: 'boolean' },
    baseline: { type: 'string' },
    drafts: { type: 'string' },
  },
  allowPositionals: true,
});
assert(positionals.length === 1 && !(values.explore && values.strict), 'Specify one run and one replay mode');
const [root] = positionals;
const approved = values.baseline ? JSON.parse(fs.readFileSync(values.baseline, 'utf8')) : {};
const { alerts: allowed = [], holds = [] } = approved;
assert(Array.isArray(allowed) && allowed.every((a) => typeof a.id === 'string' && typeof a.issue === 'string'));
assert(Array.isArray(holds) && holds.every((id) => typeof id === 'string'));
const read = (file) => JSON.parse(fs.readFileSync(root + '/' + file + '.json', 'utf8'));
const context = { activeChat: () => chat };
let chat;
vm.createContext(context);
for (const name of ['turns', 'task-engine', 'office', 'grounding', 'artifacts', 'guidance', 'quality'])
  vm.runInContext(fs.readFileSync('ui/' + name + '.js', 'utf8'), context);
const setSource = vm.runInContext('(entry,source)=>qualitySources.set(entry,source)', context);
const base = read('meta'),
  retry = fs.existsSync(root + '/retry/meta.json') ? read('retry/meta') : {};
const cases = read('cases');
// Candidate files are separate from the historical outcomes. They never
// supply a verdict, a citation, a replacement request, or a waiver.
const drafts = values.drafts ? JSON.parse(fs.readFileSync(values.drafts, 'utf8')) : {};
const candidateChecks = [];
if (values.drafts) {
  assert(drafts && typeof drafts === 'object' && !Array.isArray(drafts) && Object.keys(drafts).length);
  const valid = (s) => typeof s === 'string' && s.trim();
  for (const [id, value] of Object.entries(drafts)) {
    const pair = value && Object.keys(value).length === 2 && valid(value.initial) && valid(value.final);
    assert(cases.some((c) => c.id === id) && (valid(value) || pair), 'Unknown or empty draft');
  }
}
const known = [...require('./goals-48.json'), ...require('./goals-new.json')];
assert(cases.length && new Set(cases.map((t) => t.id)).size === cases.length);
for (const t of cases) {
  const source = known.find((c) => c.id === (t.repeat || t.id));
  assert(source);
  assert.deepEqual(t, t.repeat ? { ...source, id: t.id, repeat: t.repeat, group: '반복' } : source);
}
const engine = require('../ui/task-engine.js');
let rejectedRules = 0,
  materialChecks = 0;
const artifacts = [];
const localReplay = [];

let answers = 0,
  seen = 0,
  picks = 0,
  firstChanges = 0,
  directEdits = 0,
  localPicks = 0,
  screened = 0,
  noCriteria = 0;
const alerts = [];
const results = [];
const failures = [];
function checkCase(t, latest, runtime) {
  const rows = read(t.id);
  chat = { entries: [] };
  const prefix = retry[t.id] ? 'retry/' : '';
  if (!Array.isArray(rows)) throw Error('응답 기록 형식 오류');
  const final = prefix ? read(prefix + t.id) : rows.at(-1);
  const document = context.currentDocument(final);
  // A failed request may have no reply, no turns, or stop before the
  // requested edits. Do not run document predicates on missing content.
  if (typeof document !== 'string' || !document.trim()) throw Error('응답 본문 없음');
  if (!latest) throw Error('실행 기록 없음');
  const changes = t.changes || (t.change ? [t.change] : []);
  assert.deepEqual(
    rows.flatMap((r) => (r.typed ? [r.typed] : [])),
    changes
  );
  for (const turn of rows) {
    const shown = turn.beforeSaveNext || turn.next;
    seen++;
    const screen = turn.suggestionInfo?.screen;
    if (screen) {
      assert(screen.accepted <= screen.candidates && screen.accepted <= 4);
      if (turn.origins.includes('ai')) {
        assert(screen.valid && shown?.screened);
        assert(turn.origins.filter((v) => v === 'ai').length <= screen.accepted);
        screened++;
      }
      if (!screen.accepted) assert(!turn.origins.includes('ai'));
    }
    if (turn.picked) {
      assert(turn.options.includes(turn.picked));
      assert.equal(turn.origins[turn.options.indexOf(turn.picked)], turn.pickedOrigin);
      if (turn.pickedOrigin === 'ai') {
        assert(shown.options.includes(turn.picked));
        picks++;
      } else {
        assert.equal(turn.pickedOrigin, 'local');
        localPicks++;
      }
    }
    if (turn.typed) {
      assert(changes.includes(turn.typed));
      directEdits++;
    }
    if (!turn.reply) continue;
    chat.entries.push(turn);
    if (turn.fileNames?.length) setSource(turn, t.file);
    assert(Array.isArray(turn.criteria));
    if (!turn.criteria.length) noCriteria++;
    answers++;
    const review = context.reviewContext(chat);
    assert.equal(review.goal, t.prompt);
    if (turn.continuesTask && !turn.discussion) assert(review.edits.includes(turn.prompt));
    if (turn.task && turn.artifact) {
      assert.equal(turn.artifact.text, turn.document);
      assert.equal(turn.task.goal, t.prompt);
      if (turn.discussion) assert.equal(turn.document, rows[rows.indexOf(turn) - 1].document);
      const state = turn.task;
      const scoped = state.rules.filter((r) => engine.ruleOf(r, state));
      rejectedRules += state.rules.length - scoped.length;
      const document = context.currentDocument(turn);
      const issues = engine.arithmetic(document);
      if (issues.length) artifacts.push([t.id, issues]);
      materialChecks++;
    }
    const buttons = turn.options.filter((s, i) => turn.origins[i] === 'ai');
    const ordered = turn.task?.planned ? buttons : context.rankVisibleChoices(buttons, { origin: 'ai' }, turn);
    if (ordered[0] !== buttons[0]) firstChanges++;
    assert.deepEqual([...ordered].sort(), [...buttons].sort());
    const prompt = context.reviewPrompt(review, context.currentDocument(turn), '');
    const parsed = JSON.parse(prompt.split('\n').at(-1));
    assert.equal(Object.values(parsed.draft).join('\n'), context.currentDocument(turn));
    assert.deepEqual(parsed.criteria, turn.criteria);
  }
  if (prefix) {
    if (final.fileNames?.length) setSource(final, t.file);
    chat.entries[chat.entries.length - 1] = final;
  }
  const { id } = t;
  const path = root + '/' + prefix + id + '.md';
  const file = fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : null;
  const saved = latest.saved === true;
  const held = latest.saved === false && final.finalCheck?.ok === false && !!final.finalCheck.reason;
  const expectedHold = holds.includes(id);
  const decisionMatches = expectedHold ? held : saved && final.finalCheck?.ok === true;
  const fileMatches = saved ? file !== null && document === file : file === null;
  const issue = context.localReviewIssue(chat, final);
  localReplay.push({ id, issue, liveSaved: saved });
  const { missing, equivalent, forbidden } = checkGoal(t, document, final.task);
  const current = context.reviewContext(chat);
  const documentIssue = current ? context.reviewIssue(current, document) : issue;
  if (Object.hasOwn(drafts, id)) {
    const candidate = drafts[id];
    const text = typeof candidate === 'string' ? candidate : candidate.final;
    let scope = current;
    let initialIssue;
    if (candidate.initial) {
      // A corrected starting document and a single narrow edit must be
      // checked as a pair. Never change the archived text or edit request.
      assert(current && changes.length === 1 && current.edits.length === 1 && !t.file);
      const initial = { prompt: t.prompt, reply: candidate.initial };
      const edited = { prompt: changes[0], continuesTask: true, reply: text };
      initialIssue = context.reviewIssue(context.reviewContext({ entries: [initial] }), candidate.initial);
      const revised = context.reviewContext({ entries: [initial, edited] });
      scope = Object.create(current);
      Object.defineProperty(scope, 'preservedBody', { value: revised.preservedBody });
      if (!revised.preservedBody) initialIssue ||= '교정한 초안에 지정된 치환만 적용했는지 확인할 수 없어요.';
    }
    const checks = checkGoal(t, text, final.task);
    const issue = scope ? context.reviewIssue(scope, text) : '원본 대조 불가';
    candidateChecks.push({
      id,
      changed: text !== document,
      initialIssue,
      issue,
      ...checks,
      clean: !initialIssue && !issue && !checks.missing.length && !checks.forbidden,
    });
  }
  const evidenceIssue = saved && final.finalCheck ? context.recordedEvidenceIssue(final) : '';
  const problems = [...runtime.errors];
  if (!decisionMatches) problems.push(expectedHold ? '보류 예상' : '저장 예상');
  if (!fileMatches) problems.push('다운로드 파일 불일치');
  if (evidenceIssue) problems.push(evidenceIssue);
  if (saved) {
    const content = [
      issue,
      ...missing.map((rule) => '필수 조건 누락 · ' + rule),
      forbidden && '금지 조건 위반 · ' + t.forbid,
    ];
    for (const warning of content.filter(Boolean)) {
      alerts.push({ id, issue: warning });
      if (!allowed.some((a) => a.id === id && a.issue === warning) && !problems.includes(warning))
        problems.push(warning);
    }
  }
  return {
    id,
    requiredMet: !missing.length,
    equivalent,
    documentIssue,
    holdReason: held ? final.finalCheck.reason : undefined,
    contentSignal: documentIssue || forbidden || missing.length ? 'flagged' : 'no_local_issue',
    missing,
    forbidden,
    decision: saved ? 'saved' : held ? 'held' : 'incomplete',
    expectedHold,
    decisionMatches,
    fileMatches,
    evidenceMatches: saved ? !!final.finalCheck && !evidenceIssue : null,
    problems,
  };
}
for (const t of cases) {
  const { id } = t;
  const latest = retry[id] || base[id];
  const runtime = diagnostics(latest);
  let result;
  try {
    result = checkCase(t, latest, runtime);
  } catch (error) {
    const detail = error.code === 'ENOENT' ? '응답 기록 파일 없음' : error.message.slice(0, 250);
    const issue = '재검사 실패 · ' + detail;
    result = {
      id, decision: 'incomplete', decisionMatches: false, contentSignal: 'unavailable',
      requiredMet: null, fileMatches: null, evidenceMatches: null,
      problems: [...runtime.errors, issue],
    };
    if (Object.hasOwn(drafts, id) && !candidateChecks.some((item) => item.id === id))
      candidateChecks.push({ id, clean: false, issue });
  }
  result.runtime = runtime;
  results.push(result);
  if (result.problems.length) failures.push({ id, problems: result.problems });
}
if ((!values.explore && failures.length) || candidateChecks.some((draft) => !draft.clean)) process.exitCode = 1;
console.log(
  JSON.stringify(
    {
      cases: cases.length,
      candidateChecks,
      held: results.filter((r) => r.decision === 'held').length,
      incomplete: results.filter((r) => r.decision === 'incomplete').length,
      runtimeFailures: results.filter((r) => r.runtime.errors.length).length,
      advisories: results.filter((r) => r.runtime.warnings.length).length,
      savedWithWarnings: results.filter((r) => r.decision === 'saved' && r.problems.length).length,
      seen,
      answers,
      picks,
      directEdits,
      firstChanges,
      screened,
      localPicks,
      noCriteria,
      localReplay,
      alerts,
      mode: values.explore ? 'explore' : 'strict',
      passed: results.length - failures.length,
      expectedHolds: results.filter((r) => r.expectedHold && !r.problems.length).length,
      failures,
      results,
      materialChecks,
      rejectedRules,
      artifacts,
    },
    null,
    2
  )
);
