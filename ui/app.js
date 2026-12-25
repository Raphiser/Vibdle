'use strict';

const $ = (id) => document.getElementById(id);
const mascot = '<img class="mascot-avatar" src="fold.png" alt="" width="28" height="28">';
const icon = (name) =>
  '<svg aria-hidden="true" viewBox="0 0 24 24" class="ic" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">' +
  icons[name] +
  '</svg>';
document.querySelectorAll('[data-i]').forEach((el) => {
  el.innerHTML = icon(el.dataset.i);
});

const live = location.protocol === 'http:' || location.protocol === 'https:';
const token = document.querySelector('meta[name="vibdle-token"]').content;
const narrowLeft = matchMedia('(max-width: 1020px)');
const narrowRight = matchMedia('(max-width: 760px)');
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
const themeKey = 'vibdle_theme';
const themeCookie = live && location.hostname === '127.0.0.1';
const maxTasks = 32;
const AUTO_SERVER = '@vibdle-auto';
const storageNotice = '대화와 개인 기록은 이 기기에 암호화 없이 저장돼요. 앱을 제거해도 남아요. 대화는 대화 옵션에서, 개인 기록은 개인 비서에서 하나씩 지울 수 있어요. 한꺼번에 지우는 폴더 위치와 순서는 설치 폴더의 PRIVACY.md에 있어요.';
const transportNotice = 'HTTP로 보내는 내용은 암호화되지 않아요. 다른 기기로 인증 키를 보낼 때는 HTTPS가 필요해요.';
const migrateModelId = (id) => (id === '@rizz-auto' ? AUTO_SERVER : id);
const maxPromptBytes = 65_536;
const maxBodyBytes = 1_048_576;
const preferredModels = ['qwen/qwen3.8-27b', 'qwen/qwen4-35b-a3b', 'qwen/qwen3.8-flash'];
const encoder = new TextEncoder();
const profileNames = { local: 'Vibdle Local', openrouter: 'Vibdle API' };
const brandName = document.querySelector('.brand-name');
const stateLabels = {
  truncated: '출력 한도',
  queued: '대기 중',
  running: '실행 중',
  done: '완료',
  error: '실패',
  skipped: '건너뜀',
  unknown: '상태 미확인',
  needsReview: '확인 필요',
};
const modal = $('modal');
const content = $('content');

function getStorage(storage, key) {
  try {
    const area = window[storage];
    const value = area.getItem(key);
    if (value !== null || !key.startsWith('vibdle')) return value;
    const previous = area.getItem('rizz' + key.slice('vibdle'.length));
    if (previous !== null) setStorage(storage, key, previous);
    return previous;
  } catch {
    return null;
  }
}

function readCookie(key) {
  if (!themeCookie) return null;
  const pairs = document.cookie.split('; ');
  const previousKey = 'rizz' + key.slice('vibdle'.length);
  for (const name of [key, previousKey]) {
    const pair = pairs.find((entry) => entry.startsWith(name + '='));
    if (pair) return pair.slice(name.length + 1);
  }
  return null;
}

function setStorage(storage, key, value) {
  try {
    window[storage].setItem(key, value);
  } catch {
    /* Optional browser preferences can be unavailable in private windows. */
  }
}

function validTheme(value) {
  return value === 'dark' || value === 'light' || value === 'system';
}

function readTheme() {
  const preference = readCookie(themeKey) ?? getStorage('localStorage', themeKey);
  return validTheme(preference) ? preference : 'system';
}

let theme = readTheme();

function applyTheme() {
  const dark = theme === 'dark' || (theme === 'system' && systemTheme.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelectorAll('.theme').forEach((button) => {
    const label = dark ? '라이트 모드로 전환' : '다크 모드로 전환';
    button.innerHTML = icon(dark ? 'Sun' : 'Moon');
    button.title = label;
    button.setAttribute('aria-label', label);
  });
}

function setTheme(value) {
  theme = value;
  setStorage('localStorage', themeKey, value);
  if (themeCookie) document.cookie = themeKey + '=' + value + '; Path=/; Max-Age=31536000; SameSite=Strict';
  applyTheme();
}

systemTheme.addEventListener('change', applyTheme);
applyTheme();

function element(tag, text, className) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (className) el.className = className;
  return el;
}

function action(label, command, glyph, { id, className = '', type = 'button' } = {}) {
  const button = element('button', undefined, className);
  button.type = type;
  if (command) button.dataset.do = command;
  if (id !== undefined) button.dataset.id = id;
  if (glyph) button.innerHTML = icon(glyph);
  button.append(element('span', label));
  return button;
}

function openDialog(title, children, wide = false) {
  $('modalTitle').textContent = title;
  content.replaceChildren(...children);
  modal.classList.toggle('wide', wide);
  if (!modal.open) modal.showModal();
  // Callers with a first field move the focus on from here.
  $('modalTitle').focus({ preventScroll: true });
}

function closeDialog() {
  if (modal.open) modal.close();
  content.replaceChildren();
}

modal.addEventListener('close', () => {
  if (modal.open) return;
  content.replaceChildren();
  restoreFocus();
});

// A control that was repainted or hidden drops the focus to the top of the page.
const focusLost = () => {
  const at = document.activeElement;
  return !at || at === document.body || !at.getClientRects().length;
};
function restoreFocus() {
  if (!focusLost() || document.querySelector('dialog[open]')) return;
  $($('personal').hidden ? 'prompt' : 'personalPrompt').focus({ preventScroll: true });
}

// Ask before a dialog throws away what was typed into its form.
let guarded = null;
function guardForm(form) {
  const values = () => JSON.stringify(Array.from(form.querySelectorAll('input,textarea,select'), (el) =>
    el.type === 'checkbox' ? el.checked : el.type === 'file' ? '' : el.value));
  guarded = { form, values, start: values() };
}
const unsavedForm = () => Boolean(guarded && modal.open && content.contains(guarded.form) && guarded.values() !== guarded.start);
let leaving = false;
async function leaveForm() {
  if (!unsavedForm()) return true;
  if (leaving) return false;
  leaving = true;
  const { form } = guarded, at = document.activeElement;
  const leave = await askBeforeSend('작성한 내용을 버릴까요?', ['저장하지 않은 내용은 되돌릴 수 없어요.'], '버리기', true);
  leaving = false;
  if (leave) guarded = null;
  else if (form.isConnected) at?.focus();
  return leave;
}
function keepForm(event) {
  if (!unsavedForm()) return;
  event.preventDefault();
  void leaveForm().then((leave) => leave && closeDialog());
}
modal.addEventListener('cancel', (event) => event.target === modal && keepForm(event));
// Browsers skip a second "cancel" in a row, so stop the key itself as well.
modal.addEventListener('keydown', (event) => event.key === 'Escape' && !event.isComposing && keepForm(event));

let overlayPanel = null;
function focusPanel(next) {
  if (overlayPanel === next) return;
  const previous = overlayPanel;
  overlayPanel = next;
  for (const panel of [$('sidebar'), $('monitor'), document.querySelector('main')])
    panel.inert = Boolean(next && panel !== next);
  $('scrim').tabIndex = -1;
  if (previous) {
    previous.removeAttribute('role');
    previous.removeAttribute('aria-modal');
  }
  if (next) {
    next.setAttribute('role', 'dialog');
    next.setAttribute('aria-modal', 'true');
    next.querySelector('header button').focus();
  } else if (previous && !modal.open) {
    document.querySelector('[aria-controls="' + previous.id + '"]').focus();
  }
}

function layout(left = !showTechnical || narrowLeft.matches, right = !showTechnical || narrowRight.matches) {
  $('shell').classList.toggle('hideleft', left);
  $('shell').classList.toggle('hideright', right);
  $('scrim').hidden = (left || !narrowLeft.matches) && (right || !narrowRight.matches);
  document.querySelector('.openleft').setAttribute('aria-expanded', String(!left));
  document.querySelector('.openright').setAttribute('aria-expanded', String(!right));
  focusPanel(!left && narrowLeft.matches ? $('sidebar') : !right && narrowRight.matches ? $('monitor') : null);
  if (live) queueMicrotask(syncLoadPanel);
}

function togglePanel(panel) {
  const overlay = overlayPanel;
  const left = $('shell').classList.contains('hideleft');
  const right = $('shell').classList.contains('hideright');
  if (panel === 'left') layout(!left, narrowRight.matches ? true : right);
  if (panel === 'right') layout(narrowLeft.matches ? true : left, !right);
  if (panel === 'scrim') layout();
  // Overlays move the focus themselves. A docked panel hides the button just used.
  if (overlay || overlayPanel || !focusLost()) return;
  const side = $(panel === 'right' ? 'monitor' : 'sidebar');
  (side.getClientRects().length ? side.querySelector('header button') : document.querySelector('[aria-controls="' + side.id + '"]')).focus();
}

layout();
narrowLeft.addEventListener('change', () => layout());
narrowRight.addEventListener('change', () => layout());
$('shortcut').textContent = /Mac|iPad|iPhone/.test(navigator.platform) ? '⌘ K' : 'Ctrl K';
document.querySelectorAll('[data-live]').forEach((el) => {
  el.hidden = !live;
});

function emptySession() {
  return { activeId: null, chats: [] };
}

let session = emptySession();
let sessionProfile = null;
let activeId = null;
const activeChat = () => session.chats.find((chat) => chat.id === activeId);
const drafts = new Map();
const modes = {
  chat: { label: '기본', icon: 'MessageSquare', description: '다른 도구를 실행하지 않고 AI가 바로 답합니다.' },
  work: {
    label: '자동',
    icon: 'Workflow',
    description: '요청에 맞는 도구와 스킬을 자동으로 선택하고 복잡한 업무를 나눠 처리합니다.',
  },
  deep: {
    label: '심층 검증',
    icon: 'ListChecks',
    description:
      '같은 AI가 초안과 원자료를 다시 대조합니다. 오류가 발견되면 한 번 수정하고 재검토합니다. 외부 사실은 별도로 확인하세요.',
  },
  agents: {
    label: '수동 분할',
    icon: 'Layers',
    description: '한 줄에 작업 하나씩 입력하세요. 독립 작업을 최대 3개씩 실행합니다.',
  },
};
const isWork = (kind) => kind === 'work' || kind === 'deep';
const verdictLabel = { PASS: 'AI 대조 완료', ISSUES: '문제 발견', BLOCKED: '검증 보류', UNVERIFIED: '미확인' };
let mode = 'work';
function selectMode(value) {
  if (!Object.hasOwn(modes, value)) return;
  if (value === 'agents' && activeChat()?.ask) editQuestion();
  mode = value;
  explicitMode = value;
  if (customized || optimizingModel()) return storeHarness();
  if (sessionProfile) setStorage('sessionStorage', 'vibdle.mode.' + sessionProfile, mode);
}

let status = null;
let localConnectionChanged = false;
let localRevision;

function acceptLocalRevision(revision) {
  localRevision = revision;
  localConnectionChanged = false;
  if (status?.profile === 'local') status.keyRevision = revision;
  setStorage('sessionStorage', 'vibdle.localRevision', String(revision));
}

function connectionConflict() {
  if (status?.profile !== 'local') return;
  localConnectionChanged = true;
  renderControls();
}
let statusError = '';
// The connection revision whose key the provider refused.
let rejectedKey;
let catalog = [];
let catalogLoading = false;
let catalogRevision = 0;
let catalogError = '';
let catalogLoaded = false;
let model = '';
let operation = null;
let keyUpdating = false;
let probeResult = null;

const fmt = (n) => Number(n).toLocaleString('ko-KR');
const MAX_BUDGET = 1_048_576;
const defaults = () => ({ maxTokens: 16384, auto: false, stream: true });
let preferences = defaults();
let modelLimits = new Map();
const preferenceName = (profile) => 'vibdle_tokens_v1_' + profile;

function readPreferences(profile) {
  const name = preferenceName(profile);
  const raw = readCookie(name) ?? getStorage('localStorage', name);
  if (!/^\d{1,7}-[01]$/.test(raw)) return defaults();
  const [maxTokens, stream] = raw.split('-').map(Number);
  const auto = getStorage('sessionStorage', name + '.auto') === '1';
  return maxTokens > 0 && maxTokens <= MAX_BUDGET ? { maxTokens, auto: !!auto, stream: !!stream } : defaults();
}

function savePreferences(values) {
  const name = preferenceName(sessionProfile);
  preferences = values;
  if (customized || optimizingModel()) {
    storeHarness();
    renderControls();
    return;
  }
  const raw = [values.maxTokens, Number(values.stream)].join('-');
  setStorage('sessionStorage', name + '.auto', values.auto ? '1' : '0');
  setStorage('localStorage', name, raw);
  if (themeCookie) document.cookie = name + '=' + raw + '; Path=/; Max-Age=31536000; SameSite=Strict';
  renderControls();
}

let language = { fixed: false, skipRepair: false };
const languageKey = (profile) => 'vibdle_language_v1_' + profile;
function readLanguage(profile) {
  const key = languageKey(profile);
  const raw = readCookie(key) ?? getStorage('localStorage', key);
  if (!/^[01]{2}$/.test(raw)) return { fixed: false, skipRepair: false };
  return { fixed: raw[0] === '1', skipRepair: raw[1] === '1' };
}
function languageSettings() {
  if (!sessionProfile) return;
  const form = element('form', undefined, 'language-form');
  form.append(element('p', 'Vibdle이 이 기기에서 질문의 언어를 감지합니다. 선택한 설정은 다음 요청부터 적용됩니다.'));
  function choice(value, title, hint) {
    const row = element('label', undefined, 'language-option');
    const radio = element('input');
    radio.type = 'radio';
    radio.name = 'language';
    radio.value = value;
    radio.checked = language.fixed === (value === 'fixed');
    const copy = element('span');
    copy.append(element('strong', title), element('span', hint));
    row.append(radio, copy);
    form.append(row);
    return radio;
  }
  choice(
    'auto',
    '입력 언어 자동 감지',
    '질문에 사용한 언어와 영어만 허용합니다. 한국어로 질문하면 한자와 중국어 표현을 걸러냅니다.'
  );
  const fixed = choice('fixed', '한국어와 영어로 고정', '다른 언어로 질문해도 한국어와 영어로만 답합니다.');
  const label = element('label', undefined, 'budget-toggle');
  const repair = element('input');
  repair.type = 'checkbox';
  repair.checked = !language.skipRepair;
  label.append(repair, element('span', '다른 언어가 섞이면 한 번 자동 교정'));
  form.append(
    label,
    element(
      'p',
      '같은 모델에 한 번 더 요청하므로 API 사용료가 추가될 수 있습니다. 교정을 끄거나 교정에 실패하면 허용되지 않은 표현을 [filtered]로 가립니다.',
      'budget-note'
    )
  );
  form.append(action('저장', null, 'Check', { className: 'primary', type: 'submit' }));
  form.onsubmit = (event) => {
    event.preventDefault();
    language = { fixed: fixed.checked, skipRepair: !repair.checked };
    if (customized || optimizingModel()) {
      storeHarness();
      showSettings();
      return;
    }
    const raw = String(Number(language.fixed)) + String(Number(language.skipRepair));
    const key = languageKey(sessionProfile);
    setStorage('localStorage', key, raw);
    if (themeCookie) document.cookie = key + '=' + raw + '; Path=/; Max-Age=31536000; SameSite=Strict';
    showSettings();
  };
  openDialog('답변 언어', [form]);
}

function cap(id, value) {
  const limits = modelLimits.get(id) || {};
  return Math.min(value, limits.output || MAX_BUDGET, limits.context || MAX_BUDGET);
}

function tokenSettings(id = model, retry = null) {
  if (!sessionProfile) return;
  const form = element('form', undefined, 'budget');
  const limits = modelLimits.get(id) || {};
  form.append(element('strong', id ? modelLabel(id) : '실행 모델', 'budget-model'));
  if (retry)
    form.append(element('p', '이 답변을 이어 쓰거나 다시 생성할 때만 적용합니다. 모델에 저장한 설정은 유지됩니다.'));
  else if (id === AUTO_SERVER)
    form.append(element('p', '여기서 정한 공통값은 배정된 모델에 저장한 설정이 없을 때 사용합니다.'));
  const limitsRow = element('div', undefined, 'budget-limits');
  for (const [name, value] of [
    ['전체 문맥', limits.context],
    ['모델 최대 출력', limits.output],
  ]) {
    const part = element('div', name);
    part.append(element('strong', value ? fmt(value) : '미제공'));
    limitsRow.append(part);
  }
  if (id !== AUTO_SERVER) form.append(limitsRow);
  const label = element('label', '한 번에 생성할 최대 토큰 수');
  label.htmlFor = 'maxTokens';
  const input = element('input');
  Object.assign(input, {
    id: 'maxTokens',
    type: 'number',
    required: true,
    min: '1',
    max: String(MAX_BUDGET),
    step: '1',
    value: String(retry?.retryLimit ?? retry?.route.harness.settings.preferences.maxTokens ?? preferences.maxTokens),
  });
  const presets = element('div', undefined, 'presets');
  const note = element('p', '', 'budget-note');
  function update() {
    const n = input.valueAsNumber;
    for (const child of presets.children) child.setAttribute('aria-pressed', String(Number(child.value) === n));
    const allowed = id === AUTO_SERVER ? n : cap(id, n);
    note.textContent = !input.validity.valid
      ? '1~1,048,576 사이 정수를 입력하세요.'
      : (n > allowed ? '이 모델에서는 최대 ' + fmt(allowed) + '개로 조정됩니다. ' : '') +
        '입력과 대화 기록을 고려해 실제 출력 한도가 더 낮아질 수 있습니다. 추론 토큰도 포함될 수 있습니다.';
  }
  for (const [name, n] of [
    ['기본', 16384],
    ['분석·코딩', 32768],
  ]) {
    const pick = element('button', name + ' · ' + fmt(n));
    pick.type = 'button';
    pick.value = String(n);
    pick.onclick = () => {
      input.value = n;
      update();
    };
    presets.append(pick);
  }
  input.oninput = update;
  form.append(label, input, presets, note);
  if (retry) {
    form.append(action('적용', null, 'Check', { className: 'primary', type: 'submit' }));
    form.onsubmit = (event) => {
      event.preventDefault();
      if (!input.reportValidity()) return;
      retry.retryLimit = input.valueAsNumber;
      saveSessions();
      closeDialog();
    };
    update();
    openDialog('이 답변의 답변 길이', [form]);
    return;
  }
  function toggle(text, checked) {
    const row = element('label', undefined, 'budget-toggle');
    const check = element('input');
    check.type = 'checkbox';
    check.checked = checked;
    row.append(check, element('span', text));
    form.append(row);
    return check;
  }
  const stream = toggle('기본 및 자동 모드에서 실시간 표시 (심층 검증 제외)', preferences.stream);
  const auto = toggle(
    (customized ? '이 모델에서' : '이 탭에서') + ' 기본 모드 답변이 잘리면 한 번 자동으로 이어 쓰기',
    preferences.auto
  );
  form.append(
    element('p', '이어 쓰기는 추가 요청 1회를 사용합니다. 외부 API에서는 비용이 발생할 수 있습니다.', 'budget-note')
  );
  const save = action('저장', null, 'Check', { className: 'primary', type: 'submit' });
  form.append(save);
  form.onsubmit = (event) => {
    event.preventDefault();
    if (!input.reportValidity()) return;
    savePreferences({ maxTokens: input.valueAsNumber, auto: auto.checked, stream: stream.checked });
    closeDialog();
  };
  update();
  openDialog('답변 길이', [form]);
}

function usageText(item) {
  const calls = item.calls || [];
  const sum = (key) =>
    calls.length && calls.every((call) => Number.isFinite(call.usage?.[key]))
      ? calls.reduce((total, call) => total + call.usage[key], 0)
      : null;
  const parts = [];
  if (calls.length > 1) parts.push(fmt(calls.length) + '회 합계');
  const input = sum('prompt_tokens'),
    output = sum('completion_tokens'),
    total = sum('total_tokens');
  if (input !== null) parts.push('입력 ' + fmt(input));
  if (output !== null) parts.push('출력 ' + fmt(output));
  if (total !== null) parts.push('총 ' + fmt(total) + ' 토큰');
  const reasoning = sum('reasoning_tokens');
  if (reasoning) parts.push('출력 중 추론 ' + fmt(reasoning));
  if (input === null && output === null && total === null) parts.push('사용량 미제공');
  const checks = calls.filter((call) => ['quality', 'recheck'].includes(call.purpose)).length;
  if (checks) parts.push('최종 검토 ' + fmt(checks) + '회');
  if (calls.some((call) => call.purpose === 'meaning')) parts.push('선택 의미 확인');
  if (calls.some((call) => call.purpose === 'criteria')) parts.push('완료 조건 확인');
  const proposals = calls.filter((call) => call.purpose === 'suggestions').length;
  if (proposals) parts.push('선택지 생성 ' + fmt(proposals) + '회');
  if (calls.some((call) => call.purpose === 'revision')) parts.push('반복 답변 보완 1회');
  const screens = calls.filter(call=>call.purpose === 'screen').length;
  if (screens) parts.push('선택지 검증 '+fmt(screens)+'회');
  if(calls.some(call=>call.purpose==='plan')) parts.push('작업 계획 확인');
  const last = calls.findLast((call) => !['criteria','screen','suggestions','plan'].includes(call.purpose));
  if (last?.maxTokens) parts.push('최근 한도 ' + fmt(last.maxTokens));
  return parts.join(' · ');
}

function accounting(data) {
  return { maxTokens: data.maxTokens, usage: data.usage };
}
function resultDetails(container, entry, item, index) {
  if (index !== undefined && item.calls?.length) container.append(element('div', usageText(item), 'token-usage'));
  if (item.languageAction === 'filtered')
    container.append(element('p', '답변 언어 설정에 따라 일부 표현을 [filtered]로 가렸습니다.', 'language-warning'));
  if (item.languageAction === 'corrected') container.append(element('div', '답변 언어 자동 교정 1회', 'token-usage'));
  if (item.partialError) {
    const stopped = item.responseStatus === 'cancelled';
    container.append(element('p', item.partialError, stopped ? 'stopped-note' : 'inline-error'));
    if (stopped && index === undefined && item.reply && !operation) {
      const note = element('div', undefined, 'stopped-note');
      note.append(
        element('span', '중단한 답변은 다음 질문에 포함하지 않아요.'),
        localButton('이 내용으로 이어가기', () => keepStopped(entry), 'ArrowRight')
      );
      container.append(note);
    }
  }
  if (!item.truncated || item.continuing) return;
  const info = element('div', undefined, 'cutoff');
  info.append(
    element(
      'span',
      item.reply
        ? '출력 한도에 도달했습니다. 받은 답변은 유지됩니다.'
        : '답변 본문이 나오기 전에 한도에 도달했습니다. 한도를 높여 다시 시도하세요.'
    )
  );
  const buttons = element('div');
  const adjust = action('답변 길이', null, 'SlidersHorizontal');
  adjust.onclick = () =>
    item.route?.harness?.source === 'model' ? tokenSettings(item.route.model, item) : tokenSettings(entry.model);
  const more = action(item.reply ? '이어서 생성' : '다시 생성', null, 'ArrowRight');
  more.disabled = Boolean(operation);
  more.onclick = () => void resume(entry, item, index);
  buttons.append(adjust, more);
  info.append(buttons);
  container.append(info);
}

// The person decided that the part they received is enough to build on.
function keepStopped(entry) {
  if (operation || !activeChat()?.entries.includes(entry)) return;
  delete entry.partialError;
  entry.kept = true;
  entry.responseStatus = 'complete';
  void saveSessions(activeChat());
  renderScreen('keep');
  $('prompt').focus();
}

async function readChat(body, stream, onFrame, kind = 'chat') {
  if (cloudConnectionPending()) throw apiError('먼저 API 연결을 확인해 주세요.');
  if (!stream && kind === 'chat') return request('chat', body);
  const endpoint = kind === 'deep' ? 'deep' : kind === 'work' ? 'work' : 'chat';
  const response = await fetch('/api/' + endpoint + (stream ? '/stream' : ''), {
    method: 'POST',
    cache: 'no-store',
    signal: operation?.controller?.signal,
    headers: { 'X-Vibdle-Token': token, 'Content-Type': 'application/json' },
    body,
  });
  if (response.status === 409) connectionConflict();
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw Object.assign(apiError(data?.error || '응답 연결 실패'), { kind: data?.errorKind });
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const frames = buffer.split('\n');
      buffer = frames.pop();
      for (const line of frames) {
        if (!line.trim()) continue;
        const frame = JSON.parse(line);
        if (frame.error) throw Object.assign(apiError(frame.error), { kind: frame.errorKind });
        if (frame.result) return frame.result;
        if (frame.approval) {
          await approveTools(frame);
          continue;
        }
        onFrame(frame);
      }
    }
  } finally {
    reader.releaseLock();
  }
  throw apiError('응답이 도중에 끊겼습니다. 수신된 내용까지 표시합니다.');
}

function progressText(entry) {
  const raw = entry.progress || '답변을 기다리는 중';
  if (showTechnical) return raw;
  if (raw.endsWith(' 토큰')) return '답변을 작성하고 있어요';
  if (raw.startsWith('서브 에이전트 ')) return raw.replace('서브 에이전트 ', '세부 작업 ');
  return (
    {
      '요청 분석 및 작업 계획 중': '요청을 살펴보고 있어요',
      '메인 에이전트가 결과를 정리하는 중': '결과를 정리하고 있어요',
      '독립 리뷰': '원문과 대조하고 있어요',
      '검토 의견 반영 중': '잘못된 부분을 수정하고 있어요',
      '수정본 재검증': '수정한 내용을 다시 확인하고 있어요',
    }[raw] || raw
  );
}

function displayStream(entry) {
  if (activeChat()?.entries.at(-1) !== entry) return;
  const scroll = $('scroll');
  const follow = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 100;
  const output = $('streamText'),
    count = $('streamCount');
  if (output && entry.previewReady && !output.dataset.ready) {
    renderChoicePreview(output, entry.reply, entry);
  } else if (output && !entry.previewReady) output.textContent = entry.reply || '';
  if (count) count.textContent = progressText(entry);
  if (follow) scroll.scrollTop = scroll.scrollHeight;
}

function continuationBody(chat, entry, item, index, limit) {
  let prompt = index === undefined ? entry.prompt : entry.tasks[index];
  if (isWork(entry.kind) && entry.results?.length) {
    const notes = entry.results.map((r, i) => ({
      task: entry.tasks[i],
      result: r?.reply?.slice(0, Math.floor(4500 / entry.tasks.length)),
      error: r?.error,
    }));
    const context = prompt + '\nPrior results for context only. Do not repeat tool calls.\n' + JSON.stringify(notes);
    if (encoder.encode(context).length <= maxPromptBytes) prompt = context;
  }
  const prior = index === undefined ? chat.entries.slice(0, chat.entries.indexOf(entry)) : [];
  const resumeModel = item.route?.model || entry.route?.model || entry.model;
  const harness = (item.route || entry.route)?.harness;
  const saved = harness?.source === 'model' ? harness.settings : null;
  limit = item.retryLimit ?? saved?.preferences.maxTokens ?? limit;
  const policy = saved?.language ?? language;
  if (!item.reply) return chatBody(prompt, resumeModel, limit, prior, policy);
  // Always retain the original prompt and the most recent answer suffix.
  const capacity = modelLimits.get(resumeModel)?.context || 262144;
  const suffix = Array.from(item.reply)
    .slice(-Math.min(48000, Math.max(64, Math.floor(capacity / 4))))
    .join('');
  const instruction =
    '앞 답변이 출력 한도에서 끊겼습니다. 직전 글자 다음부터 원래 요청의 답변만 이어서 작성하세요. 앞부분이나 서두를 반복하지 말고 코드와 문단 형식을 유지하세요.';
  return chatBody(instruction, resumeModel, limit, [...prior, { kind: 'chat', prompt, reply: suffix }], policy);
}

async function appendContinuation(chat, entry, item, index, settings, prepared) {
  const original = JSON.parse(prepared || continuationBody(chat, entry, item, index, settings.maxTokens));
  const body = JSON.stringify({ ...original, requestId: operation.id });
  item.continuing = true;
  delete item.partialError;
  if (chat === activeChat()) renderScreen('keep');
  try {
    const data = await readChat(body, false, () => {});
    if (typeof data.reply !== 'string') throw apiError('답변을 읽을 수 없습니다.');
    if (item.reviews && data.reply) item.extended = true;
    item.reply = (item.reply || '') + data.reply;
    item.truncated = Boolean(data.truncated);
    (item.calls ||= []).push(...(data.calls || [accounting(data)]));
    if (data.languageAction && item.languageAction !== 'filtered') item.languageAction = data.languageAction;
    if (index !== undefined) entry.states[index] = item.truncated ? 'truncated' : 'done';
    if (!data.reply && item.reply) item.partialError = '추가 본문을 받지 못했습니다. 토큰 한도를 확인하세요.';
  } catch (error) {
    item.partialError = operation.stopMessage || '추가 요청 실패 · ' + error.message;
  } finally {
    delete item.continuing;
    item.responseStatus = Turns.status(item, operation?.stopping);
  }
}

async function resume(entry, item, index) {
  const chat = activeChat();
  if (chat?.ask) return notifyUser('먼저 진행 중인 질문을 완료하거나 수정하세요.');
  if (operation || keyUpdating || !chat?.entries.includes(entry) || !ensureReady()) return;
  if (entry.fileNames?.length && !item.reply) {
    notifyUser('원본 자료를 다시 첨부해 질문을 보내세요.');
    return;
  }
  if (entry.model !== model) {
    openDialog('모델 확인', [
      element('p', '이 답변을 생성한 ' + modelLabel(entry.model) + ' 모델을 먼저 선택하세요.'),
      action('모델 선택', 'models', 'Cpu'),
    ]);
    return;
  }
  const body = continuationBody(chat, entry, item, index, preferences.maxTokens);
  const consent = await confirmExternal(body);
  if (!consent) return;
  if (!(await conversations.verify(chat))) return;
  if (operation || activeChat() !== chat || model !== entry.model || status?.keyRevision !== JSON.parse(body).keyRevision) return;
  if (consent.scope) externalKey = { ...consent, chat: chat.id };
  startOperation('continue', chat, entry);
  try {
    await appendContinuation(chat, entry, item, index, preferences, body);
  } finally {
    operation = null;
    saveSessions(chat);
    renderScreen('keep');
  }
}

function modelLabel(id) {
  if (id === AUTO_SERVER) return showTechnical ? '여유 서버 자동 선택' : '자동 선택';
  const labels = {
    'qwen/qwen3.8-27b': 'Qwen3.8 27B',
    'qwen/qwen4-35b-a3b': 'Qwen4 35B A3B',
    'qwen/qwen3.8-flash': 'Qwen3.8 Flash',
  };
  return Object.hasOwn(labels, id) ? labels[id] : id;
}

function validModel(value) {
  return Boolean(value) && !/[\s\p{Cc}]/u.test(value) && encoder.encode(value).length <= 512;
}

function setModel(id) {
  if (needsCloudProvider()) return;
  if (manualModel !== id) manualModel = '';
  rememberCloudModel(id);
  if (model !== id) {
    externalKey = null;
    model = id;
    restoreHarness();
    renderMonitor();
  }
  if (status) setStorage('sessionStorage', modelStorageKey(status), id);
  renderControls();
}

function apiError(message) {
  return new Error(message);
}

const engineGone =
  'Vibdle이 종료되어 보내지 못했어요. 다시 실행하면 새 탭이 열려요. 이 탭의 글은 옮겨지지 않으니 먼저 복사하세요.';
const engineClosed = 'Vibdle이 꺼져 있어 불러오지 못했어요. 앱을 다시 실행해 주세요.';
// Any failed call shows that the app is gone, not only the periodic check.
function markOffline(message) {
  if (!status || operation || catalogLoading || harnessBusy || keyUpdating) return;
  status = null;
  statusError = message;
  renderControls();
}
async function request(path, body) {
  if (!live || !token || token === '__VIBDLE_TOKEN__') throw apiError('Vibdle 엔진에서 워크스페이스를 열어주세요.');
  if (cloudConnectionPending() && ['models', 'chat', 'agents', 'probe', 'diagnose'].includes(path))
    throw apiError('먼저 API 연결을 확인해 주세요.');
  const headers = { 'X-Vibdle-Token': token };
  const options = { headers, cache: 'no-store', credentials: 'same-origin' };
  if (body && (path === 'agents' || path === 'chat')) options.signal = operation?.controller?.signal;
  if (body !== undefined) {
    options.method = 'POST';
    headers['Content-Type'] = 'application/json';
    options.body = body;
    if (path === 'selection' || path === 'harness' || path === 'cancel' ||
        (path.endsWith('conversations') && encoder.encode(body).length <= 48 * 1024)) options.keepalive = true;
  }
  let response;
  try {
    response = await fetch('/api/' + path, options).catch(async error => {
      // One refused connection does not mean that the engine has stopped. Only
      // a lookup is safe to repeat.
      if (body !== undefined && body !== '{"op":"list"}') throw error;
      await new Promise(done => setTimeout(done, 100));
      return fetch('/api/' + path, options);
    });
  } catch {
    const engineOffline = !options.signal?.aborted;
    if (engineOffline) setTimeout(() => markOffline(engineGone), 0);
    throw Object.assign(apiError(body === undefined && path !== 'status' ? engineClosed : engineGone), { engineOffline });
  }
  const data = await response.json().catch(() => null);
  if (response.status === 409 && ['chat', 'servers', 'agents', 'harness', 'probe', 'diagnose'].includes(path))
    connectionConflict();
  if (!response.ok)
    throw Object.assign(apiError(data?.error || '요청에 실패했습니다 (' + response.status + ').'), {
      httpStatus: response.status,
      kind: data?.errorKind,
    });
  if (!data || typeof data !== 'object') throw apiError('Vibdle 엔진의 응답 형식이 올바르지 않습니다.');
  return data;
}

async function loadStatus(updated) {
  statusError = '';
  renderControls();
  let connected = false;
  const previousRevision = localRevision;
  try {
    const info = updated || await request('status');
    if (!Object.hasOwn(profileNames, info.profile)) throw apiError('실행 프로필을 확인할 수 없습니다.');
    if (info.profile === 'local' && info.keyRevision !== undefined) {
      if (previousRevision !== localRevision && localRevision !== info.keyRevision) return;
      if (localRevision === undefined) {
        const pinned = getStorage('sessionStorage', 'vibdle.localRevision');
        acceptLocalRevision(/^\d+$/.test(pinned) ? Number(pinned) : info.keyRevision);
      }
      // A refreshed catalog or a focus event cannot authorize a different destination.
      if (localRevision !== info.keyRevision) {
        localConnectionChanged = true;
        info.keyRevision = localRevision;
      }
    }
    if (info.profile === 'openrouter' && status?.profile === info.profile && info.keyRevision < status.keyRevision)
      return;
    if (status?.profile !== info.profile || status?.keyRevision !== info.keyRevision) probeResult = null;
    const changedKey = status?.keyRevision !== info.keyRevision || status?.provider !== info.provider;
    status = info;
    connected = true;
    document.title = brandName.textContent + ' · ' + (info.profile === 'openrouter' ? 'API · ' + cloudName() : 'Local · 워크스페이스');
    if (sessionProfile !== info.profile) {
      const restored = await conversations.load();
      restoreSelectedModel(info);
      session = restored;
      activeId = session.chats.some((chat) => chat.id === session.activeId) ? session.activeId : null;
      const early = !sessionProfile && $('prompt').value;
      drafts.clear();
      $('prompt').value = '';
      if (early) activeId = null;
      sessionProfile = info.profile;
      showTechnical = getStorage('sessionStorage', 'vibdle.technical.' + sessionProfile) === 'yes';
      layout();
      restoreDrafts();
      if (early) {
        const saved = drafts.get(null);
        const draft = saved && saved !== early ? saved + '\n' + early : early;
        drafts.set(null, draft);
        $('prompt').value = draft;
        resizePrompt();
        persistDrafts();
        notifyUser('불러오는 동안 작성한 내용을 새 대화에 유지했어요.');
      }
      loadGuidance();
      if (!guideSize || drafts.get(activeId)?.startsWith(activeChat()?.ask?.base)) restoreOpenQuestions(true);
      restoreHarness();
      renderScreen();
      personalAssistant.restore(info.profile);
    } else if (changedKey && info.profile === 'openrouter') resetCloudModel(info);
    if (!localConnectionChanged && !catalogLoaded && !catalogLoading) void loadModels();
    void checkOptimization();
  } catch (error) {
    if (connected) {
      conversations.protectHistory();
      activeId = null;
      $('prompt').value = drafts.get(null) || '';
      if (!catalogLoaded && !catalogLoading && !localConnectionChanged) void loadModels();
      renderScreen();
    } else {
      status = null;
      probeResult = null;
      statusError = error.message;
    }
  }
  renderControls();
  renderMonitor();
  if ($('probePane')) showProbe();
}

window.addEventListener('focus', () => {
  if (status && !keyUpdating) void loadStatus();
});

async function loadModels(force = false) {
  if (!status || cloudConnectionPending()) return;
  if (catalogLoading && !force) return;
  if (status?.provider && status.provider !== 'openrouter' && !status.keyConfigured) return;
  const revision = ++catalogRevision;
  catalogLoading = true;
  if (force) {
    catalogError = '';
    renderControls();
  }
  updateModelDialog();
  try {
    const data = await request('models', status.profile === 'openrouter' ? JSON.stringify(cloudAccess) : undefined);
    if (revision !== catalogRevision) return;
    if (data.keyRevision !== undefined && data.keyRevision !== status?.keyRevision) {
      catalogLoading = false;
      if (status?.profile === 'local') connectionConflict();
      else void loadStatus();
      return;
    }
    if (!Array.isArray(data.models)) throw apiError('모델 목록을 읽을 수 없습니다.');
    modelLimits = new Map(Object.entries(data.limits || {}));
    catalog = [...new Set(data.models.filter((id) => typeof id === 'string' && validModel(id)))];
    catalog.sort((a, b) => modelRank(a) - modelRank(b) || a.localeCompare(b));
    catalogLoaded = true;
    catalogError = '';
    const suggested =
      status?.profile === 'openrouter'
        ? preferredModels.find((id) => catalog.includes(id))
        : data.defaultModel || (catalog.includes(AUTO_SERVER) ? AUTO_SERVER : catalog.length === 1 ? catalog[0] : '');
    if (!model && suggested) setModel(suggested);
    if (!model && status?.profile === 'openrouter' && catalog.length === 1) setModel(catalog[0]);
  } catch (error) {
    if (revision === catalogRevision) {
      catalogError = error.message;
      if (error.httpStatus === 409 && status?.profile === 'openrouter') {
        cloudAccess = null;
        void loadStatus();
      }
      if (error.engineOffline) {
        catalogLoaded = false;
        status = null;
        statusError = error.message;
      }
    }
  } finally {
    if (revision === catalogRevision) {
      catalogLoading = false;
      renderControls();
      updateModelDialog();
    }
  }
}

function modelRank(id) {
  if (id === AUTO_SERVER) return -1;
  const index = preferredModels.indexOf(id);
  return index === -1 ? preferredModels.length : index;
}

function renderControls() {
  $('serversButton').hidden = status?.profile !== 'local';
  $('cloudButton').hidden = status?.profile !== 'openrouter';
  $('budgetValue').textContent = fmt(model === AUTO_SERVER ? preferences.maxTokens : cap(model, preferences.maxTokens));
  $('budgetButton').title =
    (model === AUTO_SERVER ? '공통 기본 설정' : '답변 길이') + ' · 요청당 최대 ' + fmt(preferences.maxTokens) + '개';
  $('model').textContent = model ? modelLabel(model) : '모델 선택';
  $('model').parentElement.title = model || '모델 선택';
  const agents = mode === 'agents';
  const current = modes[mode];
  $('mode').textContent = current.label;
  $('modeIcon').innerHTML = icon(current.icon);
  $('composer').dataset.mode = mode;
  for (const tab of $('modeTabs').querySelectorAll('[data-id]')) {
    tab.setAttribute('aria-pressed', String(!usingModelMode() && tab.dataset.id === mode));
    tab.title = modes[tab.dataset.id].description;
  }
  $('composerHint').textContent = agents
    ? 'Ctrl 또는 Command와 Enter로 보내기'
    : current.description + ' · Enter로 보내기 · Shift와 Enter로 줄바꿈';
  $('budgetButton').disabled = harnessBusy;
  for (const button of document.querySelectorAll('#modeTabs button, .composer [data-do="mode"]'))
    button.disabled = harnessBusy;
  renderWorkspace();
  refreshGuidance();
}

function resizePrompt() {
  $('prompt').rows = Math.min(5, Math.max(1, $('prompt').value.split('\n').length));
}

$('prompt').addEventListener('input', () => {
  if (!$('prompt').value.trim() && activeChat()) delete activeChat().guidedDraft;
  if (!$('prompt').value.trim() && missingAttachments.delete(activeId)) renderFiles();
  drafts.set(activeId, $('prompt').value);
  persistDrafts();
  resizePrompt();
  renderControls();
});

$('prompt').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  if (mode !== 'agents' ? !event.shiftKey : event.ctrlKey || event.metaKey) {
    event.preventDefault();
    void submitPrompt();
  }
});

$('composer').addEventListener('submit', (event) => {
  event.preventDefault();
  void submitPrompt();
});

function dayLabel(time) {
  if (!Number.isFinite(time)) return '';
  const day = (value) => new Date(value).setHours(0, 0, 0, 0);
  const ago = Math.round((day(Date.now()) - day(time)) / 86400000);
  if (ago <= 1) return ago === 1 ? '어제' : '오늘';
  const date = new Date(time);
  const year = date.getFullYear();
  return (year === new Date().getFullYear() ? '' : year + '년 ') + (date.getMonth() + 1) + '월 ' + date.getDate() + '일';
}

function renderRecent() {
  const recent = $('recent');
  const held = recent.contains(document.activeElement) && document.activeElement.dataset.id;
  recent.replaceChildren();
  session.chats.forEach((chat) => {
    const selection = chat.id === activeId;
    const button = action(chat.title, 'recent', null, { id: chat.id, className: selection ? 'active' : '' });
    if (selection) button.setAttribute('aria-current', 'page');
    if (chat.updated) button.append(element('small', dayLabel(chat.updated), 'recent-day'));
    recent.append(button);
  });
  if (live && session.chats.length === 0) {
    recent.append(element('p', '메시지를 보내면 여기에 표시됩니다.', 'side-empty'));
  }
  if (held) Array.from(recent.children).find((b) => b.dataset.id === held)?.focus({ preventScroll: true });
}

let navigation = 0;
async function navigate(id, focus = false) {
  const requestNumber = ++navigation;
  const target = session.chats.find(chat => chat.id === id);
  if (id && !target) return;
  if (target?.deferred && (!(await conversations.open(target)) || requestNumber !== navigation)) return;
  if (activeId !== id) externalKey = null;
  activeId = id;
  if (id === null && !harnessBusy) {
    explicitMode = null;
    mode = confirmedSettings?.mode || 'work';
    if (!customized && sessionProfile) setStorage('sessionStorage', 'vibdle.mode.' + sessionProfile, mode);
  }
  if (target?.ask && (!guideSize || drafts.get(id)?.startsWith(target.ask.base))) restoreOpenQuestions(true);
  $('prompt').value = drafts.get(id) || '';
  notifyUser('');
  resizePrompt();
  conversations.select();
  if (conversations.readOnly) notifyUser(conversations.readOnly, true);
  else if (activeChat()) conversations.recoveryActions(activeChat());
  if (overlayPanel) layout();
  renderScreen();
  if (focus) $('prompt').focus();
}

function assistantHeader(modelId) {
  const header = element('div', undefined, 'assistant');
  header.innerHTML = mascot + 'Vibdle';
  if (modelId) header.append(element('span', modelLabel(modelId)));
  return header;
}

function harnessNote({ source, settings }) {
  const label = source === 'model' ? '모델 저장 설정' : '공통 기본 설정';
  const repair = settings.language.skipRepair ? '자동 교정 끔' : '자동 교정 켬';
  return element(
    'div',
    label + ' · 출력 설정 ' + fmt(settings.preferences.maxTokens) + ' 토큰 · ' + repair,
    'token-usage'
  );
}

function taskCounts(entry) {
  const total = entry.tasks?.length || 0;
  const done = (entry.results || []).filter((r) => r?.reply?.trim() && !r.truncated && !r.partialError).length;
  return { done, failed: total - done };
}

// A stopped run keeps the tasks that had already finished.
function appendFinishedTasks(response, entry) {
  const finished = (entry.results || []).map((r, i) => [i, r]).filter(([, r]) => r?.reply?.trim());
  if (!finished.length) return;
  const box = element('details', undefined, 'agent-results');
  box.open = true;
  box.append(element('summary', '먼저 끝난 작업 ' + finished.length + '개의 결과'));
  for (const [index, result] of finished) {
    const article = element('section', undefined, 'agent-result');
    article.append(element('h2', entry.tasks?.[index] || '작업 ' + (index + 1)), answerBody(result.reply));
    box.append(article);
  }
  response.append(box);
}

function entryElements(entry) {
  const bubble = element('div', undefined, 'bubble message-text');
  bubble.append(element('span', '내 질문 ', 'sr-only'), entry.prompt);
  const response = element('article', undefined, 'response');
  if (entry.tools?.length)
    bubble.append(
      element('div', entry.tools.map((t) => (showTechnical ? t.tag : t.name)).join(' · '), 'attached-names')
    );
  if (entry.fileNames?.length) bubble.append(element('div', entry.fileNames.join(' · '), 'attached-names'));
  const header = assistantHeader(showTechnical ? entry.route?.model || entry.model : '');
  if (entry.pending || Turns.hasGeneratedReply(entry)) header.append(element('span', 'AI 생성', 'mode-label'));
  if (showTechnical && entry.route) header.append(element('span', entry.route.server, 'mode-label'));
  header.append(
    element('span', entry.deep && entry.kind === 'work' ? '원문 대조 추가' : labels[entry.kind] || '', 'mode-label')
  );
  if (!entry.pending && entry.reply && isClarification(entry)) {
    response.dataset.stage = 'question';
    header.append(element('span', '확인 질문', 'question-label'));
  }
  response.append(header);

  if (entry.warnings?.length) response.append(element('p', entry.warnings.join(' · '), 'inline-error'));
  if (isWork(entry.kind) && entry.tasks?.length) {
    const details = element('details', undefined, 'work-details');
    const failed = entry.states.filter(
      (s, i) =>
        ['error', 'truncated', 'unknown'].includes(s) ||
        (entry.results?.[i]?.status && entry.results[i].status !== 'PASS')
    ).length;
    details.append(
      element('summary', '세부 작업 ' + entry.tasks.length + '개' + (failed ? ' · 확인 필요 ' + failed + '개' : ''))
    );
    if (entry.reason) details.append(element('p', entry.reason, 'decision'));
    entry.tasks.forEach((name, index) => {
      const button = action(name + ' · ' + stateLabels[displayState(entry, index)], null, 'Workflow');
      button.onclick = () => showAgentTask(index, entry);
      details.append(button);
    });
    response.append(details);
  }
  if (entry.kind === 'agents') {
    const { done, failed } = taskCounts(entry);
    const description = entry.tasks.length + '개 ' + (entry.pending || !failed ? '작업' : '중 ' + done + '개 완료 · ' + failed + '개 확인 필요');
    response.append(element('div', description, 'run-caption'));
  }
  if (entry.pending) {
    const pending = element('div', undefined, 'reply-pending');
    pending.innerHTML = pulse;
    const progress = element('span', entry.kind === 'agents' ? '작업 결과를 기다리는 중' : progressText(entry));
    progress.id = 'streamCount';
    pending.append(progress);
    const partial = element('div', entry.reply || '', 'message-text');
    partial.id = 'streamText';
    if (entry.previewReady) renderChoicePreview(partial, entry.reply, entry);
    response.append(partial);
    response.append(pending);
  } else if (entry.error) {
    response.append(element('p', entry.error, entry.responseStatus === 'cancelled' ? 'stopped-note' : 'inline-error'));
    appendFinishedTasks(response, entry);
  } else if (entry.kind === 'agents') {
    const results = element('div', undefined, 'agent-results');
    (Array.isArray(entry.results) ? entry.results : []).forEach((result, index) => {
      const article = element('section', undefined, 'agent-result');
      if (!result || typeof result !== 'object') {
        article.append(element('p', '작업 ' + (index + 1) + ' 결과를 복원하지 못했어요.', 'inline-error'));
        results.append(article);
        return;
      }
      const body = result.reply
        ? answerBody(result.reply)
        : element('p', result.error || '결과를 읽을 수 없습니다.', 'inline-error');
      article.append(element('h2', '작업 ' + (index + 1)), body);
      answerActions(article, entry, result, body);
      if (result.route) article.append(routeLabel(result.route));
      if (result.continuing) article.append(element('p', '이어서 생성 중…', 'token-usage'));
      if (result.route?.harness) article.append(harnessNote(result.route.harness));
      resultDetails(article, entry, result, index);
      results.append(article);
    });
    response.append(results);
  } else {
    renderArtifact(response, entry);
    const body = answerBody(currentDocument(entry) || '');
    response.append(body);
    renderOfficeDetails(response, entry);
    qualityStatus(response, entry);
    if (entry.addedDetails?.length || entry.artifact?.text.includes('|')) showNewValues(response, entry);
    if (entry.continuing) response.append(element('p', '이어서 생성 중…', 'token-usage'));
    resultDetails(response, entry, entry);
    answerActions(response, entry, entry, body);
  }
  if (entry.reviews?.length && !entry.pending)
    response.insertBefore(reviewDetails(entry), response.querySelector('.answer-actions'));
  if (!entry.pending && entry.kind !== 'agents' && entry.kind !== 'template') response.append(entryMetadata(entry));
  if (entry.error && !entry.plan)
    response.append(localButton('질문 다시 열기', () => restoreQuestion(entry), 'SquarePen', 'soft-button'));
  presentDocument(response, entry);
  appendFollowUp(response, entry);
  return [bubble, response];
}

// Previous turns are immutable during a normal send. Keep their DOM (and
// open details) in place. Always repaint the previous and current last turn,
// which own follow-up actions, and any older turn being resumed.
let painted = null;
function renderMessages(scroll) {
  const chat = activeChat();
  const preparing = operation?.saving && operation.chat === chat;
  const entries = preparing ? [...chat.entries, operation.entry] : chat?.entries || [];
  $('title').textContent = workspaceTitle(chat, entries.at(-1));
  $('title').title = chat?.title || '';
  $('project').textContent = '워크스페이스';
  $('welcome').hidden = Boolean(entries.length || chat?.ask);
  $('messages').hidden = !$('welcome').hidden;
  document.querySelector('main').classList.toggle('at-home', !$('welcome').hidden);
  const list = $('messages');
  const view = [guideSize, showTechnical, model, qualityEnabled()].join('/');
  let keep = 0;
  const held = list.contains(document.activeElement);
  if (chat && painted?.chat === chat && painted.view === view) {
    const limit = Math.min(entries.length, painted.count) - 1;
    while (keep < limit && entries[keep] === painted.entries[keep] &&
        entries[keep] !== operation?.entry && entries[keep] !== painted.operation) keep++;
  }
  while (list.childElementCount > keep * 2) list.lastElementChild.remove();
  for (let i = keep; i < entries.length; i++) list.append(...entryElements(entries[i]));
  painted = { chat, count: chat?.entries.length || 0, entries: entries.slice(), operation: operation?.entry, view };
  if (chat?.ask && !preparing) renderQuestion(chat);
  if (scroll === 'end' || scroll === 'answer') $('scroll').scrollTop = $('scroll').scrollHeight;
  if (scroll === 'answer' && guideSize) {
    // Keep the start of a long new answer readable instead of jumping past it.
    const article = $('messages').lastElementChild;
    // On a very short window the page scrolls instead of the conversation.
    const wholePage = getComputedStyle($('scroll')).overflowY === 'visible';
    if (article && (wholePage || article.offsetHeight > $('scroll').clientHeight)) article.scrollIntoView({ block: 'start' });
  }
  watchChoices();
  if (held && !list.contains(document.activeElement)) focusAnswer();
  if (scroll === 'top') $('scroll').scrollTop = 0;
}

// Repainting removes the control that was just used. Continue from the answer
// instead of the top of the page. A field in use keeps the focus.
function focusAnswer() {
  if (modal.open || ![document.body, null, $('send')].includes(document.activeElement)) return;
  const article = $('messages').querySelector(':scope > .response:last-of-type');
  if (!article) return;
  article.tabIndex = -1;
  article.focus({ preventScroll: true });
}

function announce(entry) {
  $('announce').textContent =
    entry.responseStatus === 'cancelled' ? '답변을 중단했어요.'
      : entry.error || entry.partialError ? '답변을 완성하지 못했어요.'
        : entry.kind === 'agents' && taskCounts(entry).failed
          ? '작업 ' + entry.tasks.length + '개 중 ' + taskCounts(entry).done + '개를 마쳤어요. ' + taskCounts(entry).failed + '개는 확인이 필요해요.'
        : entry.truncated ? '답변이 출력 한도에서 잘렸어요. 이어서 생성할 수 있어요.'
        : isClarification(entry) ? '확인할 질문이 있어요.'
          : '답변이 완성됐어요.';
}

function renderScreen(scroll = 'end') {
  renderFiles();
  renderRecent();
  renderMessages(scroll);
  renderControls();
  renderMonitor();
}

// Requests that begin with the same starter differ only in their material.
function chatTitle(prompt) {
  const starter = starterTasks.find((task) => prompt.startsWith(task[2].trim()));
  const material = starter && prompt.slice(starter[2].trim().length).trim().split('\n')[0].replace(/\s+/g, ' ').trim();
  const text = material ? starter[0] + ' · ' + material : prompt.replace(/\s+/g, ' ');
  return Array.from(text).slice(0, 46).join('');
}

function renameChat(chat) {
  const form = element('form');
  const label = element('label', '대화 이름');
  const input = element('input');
  Object.assign(input, { maxLength: 60, required: true, value: chat.title });
  label.append(input);
  form.append(label, action('저장', null, 'Check', { className: 'primary', type: 'submit' }));
  form.onsubmit = (event) => {
    event.preventDefault();
    const title = input.value.replace(/\s+/g, ' ').trim();
    if (!title || operation || chat !== activeChat()) return;
    chat.title = title;
    closeDialog();
    void saveSessions(chat);
    renderScreen('keep');
  };
  openDialog('대화 이름 바꾸기', [form]);
  input.focus();
  input.select();
}

let askedMaterial = '';
function ensureChat(prompt) {
  navigation++;
  let chat = activeChat();
  if (!chat) {
    const title = chatTitle(prompt);
    chat = { id: crypto.randomUUID(), title, entries: [] };
    if (finishWalkthrough()) chat.walkedThrough = true;
    session.chats.unshift(chat);
    for (const map of [drafts, toolsByChat, attachmentsByChat]) {
      if (map.has(activeId)) map.set(chat.id, map.get(activeId));
      map.delete(activeId);
    }
    activeId = chat.id;
  }
  return chat;
}

// Clear only what was committed. The user can keep typing during the disk write.
async function saveQuestion(chat, tx, prepare, isNew) {
  const sent = $('prompt').value;
  if (!(await tx.start(saveSessions, prepare))) {
    if (!isNew || !conversations.restoreNewDraft(chat)) conversations.recoveryActions(chat);
    return false;
  }
  if (drafts.get(chat.id) === sent) drafts.delete(chat.id);
  if (activeChat() === chat && $('prompt').value === sent) $('prompt').value = '';
  persistDrafts();
  resizePrompt();
  return true;
}

function chatBody(prompt, model, maxTokens, entries = activeChat()?.entries || [], policy = language, extra = {}) {
  const completed = Turns.history(entries);
  let pairs = completed.slice(-8);
  // Pin the start of a long chain of selections without increasing the amount
  // of conversation shared with the model. Never reattach the source file.
  if (extra.guidance && (extra.guided || extra.inferTask) && completed.length > 8) {
    const root = taskStart(completed);
    if (root && !pairs.includes(root)) {
      const task = completed.slice(completed.indexOf(root));
      const pinned = new Set([root, ...task.filter(t=>t.continuesTask && !t.decision).slice(-4)]);
      for (const t of [...task].reverse()) {
        if (pinned.size>=8) break;
        pinned.add(t);
      }
      pairs=task.filter(t=>pinned.has(t));
    }
  }
  const history = pairs.flatMap((turn) => [
    { role: 'user', content: turn.prompt },
    { role: 'assistant', content: currentDocument(turn) },
  ]);
  const payload = {
    model,
    prompt,
    history,
    pinMode: true,
    maxTokens,
    language: policy,
    keyRevision: status?.keyRevision,
    liveSettings: true,
    streamPreference: preferences.stream,
    autoContinue: preferences.auto,
    ...extra,
  };
  function encodeChat() {
    if(extra.guidance){
      payload.editIndices=pairs.flatMap((turn,index)=>turn.continuesTask && !turn.decision ? [index] : []);
      if (extra.directEdit) payload.editIndices.push(pairs.length);
    }
    delete payload.directEdit;
    if (extra.guidance && (extra.guided || extra.inferTask)) {
      const start = pairs.indexOf(taskStart(completed));
      if (start > 0) payload.goalIndex = start;
      else delete payload.goalIndex;
    }
    return JSON.stringify(payload);
  }
  let body = encodeChat();
  while (history.length && encoder.encode(body).length + 128 > maxBodyBytes) {
    const skip = extra.guidance && (extra.guided || extra.inferTask) && pairs.length > 2 && taskStart(completed) === pairs[0] ? 1 : 0;
    history.splice(2 * skip, 2);
    pairs.splice(skip, 1);
    body = encodeChat();
  }
  return body;
}

function ensureReady() {
  if (harnessBusy) return false;
  if (!status) {
    showSettings();
    return false;
  }
  if (status.profile === 'openrouter' && (cloudConnectionPending() || !status.keyConfigured)) {
    showKey();
    return false;
  }
  if (['offline', 'checking', 'engine', 'changed'].includes(connectionState())) {
    connectionAction();
    return false;
  }
  if (!model || connectionState() === 'choose') {
    showModels();
    return false;
  }
  return true;
}

async function submitPrompt(retry = null, choice = null, plainRetry = false) {
  if (!live || operation || keyUpdating || harnessBusy || confirming || fileBusy) return;
  if (conversations.readOnly) return notifyUser(conversations.readOnly, true);
  const typed = $('prompt').value.trim();
  const input = choice?.label || typed;
  if (!input) return;
  const current = activeChat();
  if (!choice && !retry && !current?.ask && !attachedFiles().length && askedMaterial !== typed &&
      starterTasks.some((task) => task[2].trim() === typed)) {
    askedMaterial = typed;
    return notifyUser('정리할 내용을 이어서 붙여 넣거나 파일을 첨부해 주세요. 그대로 보내려면 한 번 더 누르세요.', true);
  }
  if (missingAttachments.has(activeId) && !attachedFiles().length)
    return notifyUser('원본 파일을 다시 첨부하거나 ‘첨부 없이 작성’을 선택해 주세요.', true);
  const continuesTask = Boolean(!choice && !current?.ask && !attachedFiles().length && Turns.complete(current?.entries.at(-1)) && input.length < 180 &&
    /^(?:위\s|방금\s|이전\s|직전\s|앞(?:서|에서)\s|그대로|다시\s|좀 더|조금 더|더 |짧게|간결하게|정중하게|이걸|이거)|(?:다듬어|고쳐|정정해|수정해|줄여|바꿔|보완해)\s*(?:줘|주세요)[.?!]*$/.test(input));
  const question = retry ? input : guidedQuestion(input, current, choice);
  const guided = Boolean(
    plainRetry || (guideSize && continuesTask) || choice || current?.guidedDraft || current?.ask || retry?.guided || (guideSize && isClarification(current?.entries.at(-1)))
  );
  if (current?.ask?.files.length && !attachedFiles().length) {
    notifyUser('자료를 다시 첨부하거나 원래 질문을 수정해 주세요.', true);
    return;
  }
  // Every edit, removal or replacement creates a new selection, even for the same filename.
  const fileSelection = attachmentsByChat.get(activeId);
  const toolSelection = toolsByChat.get(activeId);
  const stillSelected = () => {
    if (!fileBusy && !modal.open && fileSelection === attachmentsByChat.get(activeId) &&
        toolSelection === toolsByChat.get(activeId)) return true;
    notifyUser('첨부 자료나 업무 도구를 확인한 뒤 다시 보내 주세요.', true);
    return false;
  };
  const files = fileSelection || [];
  const image = files.find((f) => f.image)?.image;
  const documents = documentText(files);
  const tools = toolSelection || [];
  if (plainRetry && (tools.length || !retry || mode === 'agents')) return;
  if (tools.length && !isWork(mode)) {
    openDialog('도구 사용 확인', [
      element('p', '선택한 업무 도구를 사용하려면 답변 방식을 바꿔 주세요. 도구를 빼려면 질문 위의 ×를 누르세요.'),
      action('알아서 처리로 변경', 'choose-mode', 'Workflow', { id: 'work', className: 'primary' }),
    ]);
    return;
  }
  const prompt = [...tools.map((t) => t.tag), question].join(' ');
  // A background worker (or another tab) may just have finalized this model.
  if (model && model !== AUTO_SERVER && !customized && !probeResult) {
    const selected = model,
      chatId = activeId;
    await syncHarness('read');
    if (operation || keyUpdating || model !== selected || activeId !== chatId || $('prompt').value.trim() !== typed || !stillSelected())
      return;
  }
  if (mode === 'agents' && files.length) {
    openDialog('답변 방식 변경 필요', [
      element('p', '수동 분할에서는 파일을 나눠 보내지 않아요. 다른 답변 방식을 선택하세요.'),
      action('답변 방식 선택', 'mode', 'Workflow'),
    ]);
    return;
  }
  if (image && mode !== 'chat') {
    openDialog('이미지는 도구 없이 답변에서 보낼 수 있어요', [
      element('p', '답변 방식을 바꾸면 이 대화에서 계속 유지돼요. 바꾼 뒤 내용을 확인하고 보내세요.'),
      action('도구 없이 답변으로 변경', 'choose-mode', 'MessageSquare', { id: 'chat', className: 'primary' }),
    ]);
    return;
  }
  const tasks =
    mode === 'agents'
      ? prompt
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
      : null;
  if (tasks && tasks.length > maxTasks) {
    openDialog('작업이 너무 많습니다', [element('p', '메시지 한 번에 최대 32개 작업을 입력할 수 있습니다.')]);
    return;
  }
  if ((tasks || [prompt + (documents || '')]).some((value) => encoder.encode(value).length > maxPromptBytes)) {
    openDialog('메시지가 너무 깁니다', [
      element(
        'p',
        '질문과 첨부 내용을 합쳐 65,536바이트까지 보낼 수 있어요. 파일 이름을 눌러 필요한 부분만 남겨 주세요.'
      ),
    ]);
    return;
  }
  if (!ensureReady()) return;
  if (image && modelLimits.get(model)?.image === false) {
    openDialog('이미지를 읽을 수 없는 모델이에요', [action('다른 모델 선택', 'models', 'Cpu')]);
    return;
  }
  const kind = !retry && clarifyKind(input, files, current, choice);
  if (kind) return startQuestion(kind, current?.ask ? question : input, files, choice);
  const selected = model,
    chatId = activeId,
    chosen = mode;
  const settings = { ...preferences };
  const keyRevision = status.keyRevision;
  const batchId = tasks ? crypto.getRandomValues(new Uint32Array(1))[0] : undefined;
  const requestId = crypto.randomUUID();
  const entries = activeChat()?.entries || [];
  const prior = retry ? entries.slice(0, entries.indexOf(retry)) : entries;
  const base=prior.findLast(Turns.complete);
  const requestPrompt=actionRequest(prompt,choice,base);
  if(requestPrompt===null) return notifyUser('선택한 범위가 너무 길어 원문을 유지했어요. 범위를 줄여 주세요.',true);
  // A tightly bounded first writing request needs no tools or suggestions.
  // Keep multi-turn, pinned modes, attachments, extensions and deep verification on their normal paths.
  const simpleWriting = Boolean(
    guideSize && (mode === 'work' || mode === 'chat') && !usingModelMode() &&
    !tools.length && !files.length && !plainRetry && !guided && !prior.length && !retry &&
    !choice && Office.shortWriting(prompt)
  );
  const reuseChecks=!!(choice?.action && base?.task?.checks.length && !choice.revision);
  const body = tasks
    ? JSON.stringify({
        requestId,
        model,
        tasks,
        batchId,
        maxTokens: settings.maxTokens,
        language,
        keyRevision,
        liveSettings: true,
        streamPreference: settings.stream,
        autoContinue: settings.auto,
      })
    : chatBody(requestPrompt, model, settings.maxTokens, prior, language, {
        requestId,
        image,
        documents,
        guidance: Boolean(guideSize) && !plainRetry && !simpleWriting,
        defineCriteria: Boolean(guideSize && !simpleWriting && !image && !plainRetry && !tools.length && !reuseChecks),
        inferTask: Boolean(guideSize && !guided && !tools.length && !files.length && !retry && prior.length),
        directEdit: Boolean(!choice && !current?.ask && !retry),
        guided: guided && !(current?.ask && !current.ask.parent && ['focus','analysis','channel'].includes(current.ask.kind)),
        pinMode: plainRetry || !usingModelMode() || !!tools.length,
      });
  if (encoder.encode(body).length > maxBodyBytes) {
    openDialog('요청 크기가 너무 큽니다', [element('p', '작업을 나누어 보내거나 입력한 내용을 줄여주세요.')]);
    return;
  }
  const unchanged = () => model === selected && activeId === chatId && mode === chosen && !operation &&
    status?.keyRevision === keyRevision && !localConnectionChanged && $('prompt').value.trim() === typed && stillSelected();
  let consent;
  confirming = true;
  renderControls();
  try {
    if (files.length && !(await confirmFiles(files, image))) return;
    if (!unchanged()) return;
    consent = await confirmExternal(body, files, guided);
    if (!consent || !unchanged()) return;
  } finally {
    confirming = false;
    renderControls();
  }
  rememberCloudModel(model);
  const draft = current?.ask || choice ? question : $('prompt').value;
  notifyUser('');
  const chat = ensureChat(question);
  const entry = {
    kind: plainRetry || simpleWriting ? 'chat' : mode,
    ...(simpleWriting ? { simpleWriting: true } : {}),
    prompt: question,
    model,
    pending: true,
    tools,
    guided,
    fileNames: files.map((f) => f.name),
  };
  if (documents && !image) rememberDocuments(entry, files, documents);
  if (continuesTask) entry.continuesTask = true;
  if (tasks) {
    entry.tasks = tasks;
    entry.states = tasks.map(() => null);
  }
  const tx = Turns.submission(chat, entry);
  startOperation(entry.kind, chat, entry, requestId);
  operation.saving = true;
  operation.stage = '질문을 저장하고 있어요';
  renderScreen();
  if (!(await saveQuestion(chat, tx, staged => recordSelection(staged, entry, choice), !current))) {
    operation = null;
    renderScreen('keep');
    return;
  }
  delete operation.saving;
  delete operation.stage;
  if (attachmentsByChat.get(chat.id) === files) attachmentsByChat.delete(chat.id);
  if (toolsByChat.get(chat.id) === tools) toolsByChat.delete(chat.id);
  if (drafts.has(chat.id)) persistDrafts();
  if (session.chats[0] !== chat) {
    session.chats.splice(session.chats.indexOf(chat), 1);
    session.chats.unshift(chat);
  }
  const started = performance.now();
  renderScreen();
  try {
    if (operation.stopping || localConnectionChanged || status?.keyRevision !== keyRevision || model !== selected)
      throw apiError('연결이나 모델이 바뀌어 전송하지 않았어요.');
    if (consent.scope && chat === activeChat()) externalKey = { ...consent, chat: chat.id };
    if (tasks) await runAgents(entry, body, batchId);
    else {
      const data = await readChat(
        body,
        settings.stream || entry.model === AUTO_SERVER,
        (frame) => {
          if (Number.isFinite(frame.waitingMs)) {
            if (!entry.reply) entry.progress = '답변을 기다리고 있어요 · ' + Math.round(frame.waitingMs / 1000) + '초';
            if (activeChat() === chat) displayStream(entry);
            return;
          }
          if (frame.route?.harness) {
            entry.route = frame.route;
            entry.kind = frame.route.harness.settings.mode;
            operation.type = entry.kind;
            if (activeChat() === chat) renderScreen('keep');
            return;
          }
          if (
            frame.stage ||
            frame.plan ||
            frame.warnings ||
            frame.review ||
            Number.isInteger(frame.index) ||
            Object.hasOwn(frame, 'reviewing')
          ) {
            if (frame.deep) entry.deep = true;
            if (frame.reason) entry.reason = frame.reason;
            if (frame.review) (entry.reviews ||= []).push({ stage: frame.stage, review: frame.review });
            if (Object.hasOwn(frame, 'reviewing')) {
              entry.reviewing = frame.reviewing;
              if (frame.assignment) entry.reviewer = frame.assignment;
            }
            if (frame.warnings) entry.warnings = frame.warnings;
            if (frame.stage) entry.progress = frame.stage;
            if (typeof frame.preview === 'string' && frame.preview.trim()) {
              entry.previewMs = Math.round(performance.now() - started);
              entry.reply = frame.preview;
              entry.previewReady = true;
              if (!operation.received && !entry.deep && !entry.plan) {
                operation.received = true;
                renderControls();
              }
            }
            if (frame.plan) {
              entry.plan = frame.plan;
              entry.tasks = frame.plan.map((j) => j.task);
              entry.states = frame.plan.map(() => 'queued');
              entry.routes = [];
              entry.results = [];
            }
            if (Number.isInteger(frame.index)) {
              entry.states[frame.index] = frame.state;
              if (frame.assignment) entry.routes[frame.index] = frame.assignment;
              assignmentChanged();
              if (frame.output) entry.results[frame.index] = frame.output;
              entry.progress =
                '서브 에이전트 ' +
                entry.states.filter((s) => !['running', 'queued'].includes(s)).length +
                ' / ' +
                entry.tasks.length +
                ' 처리';
            }
            if (activeChat() === chat) {
              renderMonitor();
              displayStream(entry);
            }
            return;
          }
          entry.reply = (entry.reply || '') + (frame.delta || '');
          const output = frame.usage?.completion_tokens;
          entry.progress =
            (output === undefined ? '출력 약 ' + fmt(frame.estimated) : '출력 ' + fmt(output)) +
            ' / ' +
            fmt(frame.maxTokens) +
            ' 토큰';
          displayStream(entry);
        },
        entry.kind
      );
      if (typeof data.reply !== 'string') throw apiError('답변을 읽을 수 없습니다.');
      entry.route = data.route;
      const applied = entry.route?.harness;
      if (applied) entry.kind = applied.settings.mode;
      const autoContinue =
        applied?.source === 'model' ? applied.settings.preferences.auto : settings.auto && preferences.auto;
      entry.reply = data.reply;
      if (Array.isArray(data.criteria)) entry.criteria = data.criteria;
      if (simpleWriting) entry.criteria = [prompt];
      if(reuseChecks) entry.criteria=[...base.task.checks];
      if(data.continuedTask===true) entry.continuesTask=true;
      if (guideSize && !image && !entry.plan) {
        const details = checkAddedDetails(entry.reply, prompt + (documents || ''), Turns.history(prior).filter(e => e !== entry));
        if (details.length) entry.addedDetails = details;
      }
      if (guideSize && data.suggestionInfo) entry.suggestionInfo = data.suggestionInfo;
      if (guideSize && data.next?.screened && Array.isArray(data.next?.options)) entry.next = data.next;
      if (data.clarification) entry.clarification = true;
      entry.truncated = Boolean(data.truncated);
      entry.calls = [...(entry.choiceCalls || []), ...(data.calls || [accounting(data)])];
      delete entry.choiceCalls;
      entry.languageAction = data.languageAction;
      if (data.reviews) entry.reviews = data.reviews;
      operation.received = !!entry.reply.trim() && !entry.truncated;
      renderControls();
      delete entry.progress;
      if (
        entry.kind === 'chat' &&
        entry.truncated &&
        entry.reply.trim() &&
        autoContinue &&
        !files.length &&
        status &&
        status.keyRevision === keyRevision &&
        !keyUpdating &&
        model === entry.model &&
        chat === activeChat()
      ) {
        entry.pending = false;
        if (!(await saveSessions(chat)) || operation.stopping) return;
        await appendContinuation(chat, entry, entry, undefined, settings);
      }
      if(guideSize && !plainRetry && !image && !tools.length) await materialize(chat, entry, base, choice, keyRevision);
      delete entry.progress;
    }
  } catch (failure) {
    if (operation.stopping && operation.received && entry.reply) {
      // Only the optional suggestions were skipped. The answer is whole.
      delete entry.progress;
      entry.criteria ||= [];
      if (guideSize && !plainRetry && !image && !tools.length)
        await materialize(chat, entry, base, choice, keyRevision).catch(() => {});
      return;
    }
    if (!operation.stopping) {
      if (failure.kind === 'auth' || (!failure.kind && /HTTP (?:401|403)/.test(failure.message))) rejectedKey = keyRevision;
      if (status?.profile === 'local') void loadModels(true);
      else void loadStatus();
    }
    const error = apiError(
      operation.stopMessage ||
        (operation.stopping ? '중단을 요청했어요. 이미 보낸 작업은 서버에서 마무리될 수 있어요.' : '') ||
        (/network error|failed to fetch|load failed|aborted/i.test(failure.message)
          ? '답변 연결이 끊겼어요. 이미 실행한 작업이 있을 수 있으니 확인 후 다시 시도하세요.'
          : failure.message)
    );
    if (failure.kind && !operation.stopping && !operation.stopMessage) entry.errorKind = failure.kind;
    if (entry.reply) {
      entry.partialError = error.message;
      return;
    }
    if (entry.kind === 'agents' || (isWork(entry.kind) && entry.plan)) {
      entry.states = entry.states.map((s) => (!s || ['running', 'queued'].includes(s) ? 'unknown' : s));
      // A saved batch needs an answer or a reason in every slot.
      if (entry.kind === 'agents' && entry.results)
        entry.results = entry.tasks.map((_, i) => entry.results[i] || { error: '결과를 받기 전에 멈췄어요.', skipped: true });
      entry.error = error.message + ' · 작업별 결과를 먼저 확인하세요. 재전송하면 도구가 다시 실행될 수 있습니다.';
    } else entry.error = error.message;
    if (!entry.plan && !drafts.get(chat.id)) {
      if (guided) chat.guidedDraft = true;
      drafts.set(chat.id, draft);
      if (tools.length && !toolsByChat.get(chat.id)?.length) toolsByChat.set(chat.id, tools);
      if (files.length && !attachmentsByChat.get(chat.id)?.length) attachmentsByChat.set(chat.id, files);
      persistDrafts();
      if (chat.id === activeId) {
        $('prompt').value = draft;
        resizePrompt();
      }
    }
  } finally {
    entry.readyMs = Math.round(performance.now() - started);
    entry.pending = false;
    delete entry.previewReady;
    delete entry.reviewing;
    const stopped = operation.stopping && !operation.received;
    if (Turns.complete(entry)) rejectedKey = undefined;
    const saved = tx.finish(saveSessions, stopped);
    operation = null;
    void checkOptimization(true);
    if (activeId === chat.id) {
      // Someone reading further up stays where they are.
      const view = $('scroll');
      const reading = view.scrollHeight - view.clientHeight - view.scrollTop > 100;
      renderScreen(reading ? 'keep' : 'answer');
      announce(entry);
      focusAnswer();
    }
    else {
      renderControls();
      renderMonitor();
    }
    if (!(await saved)) conversations.recoveryActions(chat, tx);
  }
}

function agentResult(result) {
  return {
    route: result.route,
    reply: result.reply,
    truncated: Boolean(result.truncated),
    calls: result.calls || [accounting(result)],
    languageAction: result.languageAction,
  };
}

async function runAgents(entry, body, batchId) {
  let settled = false;
  let timer;
  const poll = async () => {
    try {
      const known = Object.keys(entry.results || {}).map(Number).filter((i) => entry.results[i]);
      const data = await request('agents/progress', JSON.stringify({ id: operation.id, known }));
      if (
        settled ||
        data.batchId !== batchId ||
        !Array.isArray(data.states) ||
        data.states.length !== entry.tasks.length
      )
        return;
      if (data.states.some((value) => !Object.hasOwn(stateLabels, value))) return;
      // Kept with the question if the batch is stopped before the end.
      for (const [index, result] of Object.entries(data.results || {}))
        if (typeof result?.reply === 'string') (entry.results ||= [])[index] = agentResult(result);
      if (data.states.some((value, index) => entry.states[index] !== value)) {
        entry.states = data.states;
        entry.routes = data.routes;
        assignmentChanged();
        renderMonitor();
      }
    } catch {
      /* The batch response still carries the final results. */
    } finally {
      if (!settled) timer = setTimeout(poll, 400);
    }
  };
  timer = setTimeout(poll, 350);
  try {
    const data = await request('agents', body);
    entry.routes = data.routes;
    if (!Array.isArray(data.results) || data.results.length !== entry.tasks.length)
      throw apiError('에이전트 결과를 읽을 수 없습니다.');
    entry.results = data.results.map((result) =>
      typeof result?.reply === 'string'
        ? agentResult(result)
        : {
            error: typeof result?.error === 'string' ? result.error : '에이전트 결과를 읽을 수 없습니다.',
            skipped: result?.skipped === true,
          }
    );
    entry.states = entry.results.map((result) =>
      result.skipped ? 'skipped' : result.error ? 'error' : result.truncated ? 'truncated' : 'done'
    );
  } finally {
    settled = true;
    clearTimeout(timer);
  }
}

const pulse = '<span class="pulse" aria-hidden="true"><b></b><b></b><b></b><b></b></span>';

function reviewDetails(entry) {
  const box = element('details', undefined, 'review-box');
  const last = entry.reviews.at(-1).review;
  const state = entry.extended ? 'BLOCKED' : last.status;
  box.dataset.verdict = state;
  const summary = element('summary');
  const glyph = element('i');
  glyph.innerHTML = icon(state === 'PASS' ? 'CircleCheck' : 'CircleHelp');
  summary.append(
    glyph,
    element('strong', entry.extended ? '이어 쓴 부분 미검증' : verdictLabel[state]),
    element('span', '같은 AI가 대조했어요 · 외부 사실 확인은 별도예요'),
    element('i', undefined, 'expand')
  );
  summary.lastChild.innerHTML = icon('ChevronDown');
  box.append(summary);
  box.open = state !== 'PASS' || Boolean(last.context);
  for (const { stage, review } of entry.reviews) {
    const row = element('div', undefined, 'review-row');
    row.append(
      element('strong', (stage === '독립 리뷰' ? '원문 대조' : stage) + ' · ' + verdictLabel[review.status]),
      element('p', review.finding)
    );
    if (review.quote) {
      const origin =
        review.source === 'request'
          ? '원 요청'
          : review.source === 'draft'
            ? '검토한 초안'
            : '도구 작업 ' + review.source.split(':')[1];
      const excerpt = element('div', origin + ' · ', 'source-quote');
      const text = review.context || review.quote;
      const quote = review.quote.trim();
      const at = text.indexOf(quote);
      if (at < 0) excerpt.append(text);
      else excerpt.append(text.slice(0, at), element('mark', quote), text.slice(at + quote.length));
      row.append(excerpt);
    }
    box.append(row);
  }
  box.append(
    element('div', '검토에는 같은 모델의 별도 문맥을 사용합니다. 인용은 원문과 일치할 때만 표시합니다.', 'review-note')
  );
  return box;
}
function displayState(batch, index) {
  const state = batch.states[index],
    report = batch.results?.[index]?.status;
  return state === 'done' && report && report !== 'PASS' ? 'needsReview' : state;
}
function latestBatch() {
  const item = activeChat()?.entries.at(-1);
  return item && (item.kind === 'agents' || isWork(item.kind)) ? item : null;
}

function taskRoute(batch, index) {
  return batch.routes?.[index] || batch.results?.[index]?.route;
}

function routeLabel(route) {
  const line = element('span', undefined, 'task-route');
  line.innerHTML = icon('Cpu');
  const text = element('span');
  if (route) text.append(element('strong', route.server), ' · ', route.model);
  else text.textContent = '서버 배정 대기';
  line.append(text);
  return line;
}

function renderMonitor() {
  syncLoadPanel();
  const list = $('tasks');
  list.replaceChildren();
  const batch = latestBatch();
  const maxAgents = status?.maxAgents || 3;
  const states = (batch?.states || []).map((state, index) => displayState(batch, index));
  const running =
    states.filter((value) => value === 'running').length + Number(Boolean(batch?.reviewing && batch.pending));
  const heading = element('div', batch?.pending ? '세부 작업 실행 중' : '이번 답변', 'group');
  heading.append(element('span', running + ' / ' + maxAgents, 'count'));
  if (batch?.pending && (batch.tasks?.length || running)) list.append(heading);
  if (batch?.error) list.append(element('p', batch.error, 'inline-error monitor-empty'));
  if (batch?.pending && isWork(batch.kind)) list.append(element('p', progressText(batch), 'monitor-empty'));
  if (batch?.reviewing && batch.reviewer) list.append(routeLabel(batch.reviewer));
  if (batch?.reviews?.length) {
    list.append(element('div', '검토 기록', 'group'));
    for (const { stage, review } of batch.reviews) {
      const row = element('div', undefined, 'review-line');
      row.dataset.verdict = review.status;
      row.append(
        element('strong', stage === '독립 리뷰' ? '이번 답변 대조' : stage),
        element('span', batch.extended ? '추가 내용 미검토' : verdictLabel[review.status])
      );
      list.append(row);
    }
  }
  if (batch?.reason) list.append(element('p', batch.reason, 'monitor-empty'));
  if (!batch || (!batch.tasks?.length && !batch.reviews?.length && !batch.pending)) {
    list.append(
      element(
        'p',
        operation?.chat && operation.chat.id === activeId
          ? '답변 작성 중'
          : activeChat()
            ? '이번 답변에는 별도 작업이나 검토 기록이 없어요.'
            : '작업을 시작하면 여기에 진행 상황이 표시돼요.',
        'monitor-empty'
      )
    );
  } else {
    const groups = [
      ['전송 중', null, 'Clock3'],
      ['실행 중', 'running', 'Activity'],
      ['대기 중', 'queued', 'Clock3'],
      ['출력 한도', 'truncated', 'CircleHelp'],
      ['확인 필요', 'needsReview', 'CircleHelp'],
      ['완료', 'done', 'CircleCheck'],
      ['실패', 'error', 'CircleHelp'],
      ['건너뜀', 'skipped', 'CircleHelp'],
      ['상태 미확인', 'unknown', 'CircleHelp'],
    ];
    groups.forEach(([label, state, glyph]) => {
      const indexes = states.flatMap((value, index) => (value === state ? [index] : []));
      if (indexes.length === 0) return;
      if (state !== 'running') {
        const group = element('div', label, 'group');
        group.append(element('span', indexes.length, 'muted'));
        list.append(group);
      }
      indexes.forEach((index) => {
        const task = action(
          (showTechnical && isWork(batch.kind) ? '에이전트 ' : '작업 ') + (index + 1),
          'agent-task',
          null,
          {
            id: index,
            className: 'task live-task',
          }
        );
        const row = element('span', undefined, 'taskhead');
        const tile = element('span', undefined, 'tile');
        tile.innerHTML = icon(glyph);
        row.append(tile, task.firstElementChild, element('span', label, 'push state-label'));
        task.append(row, element('span', batch.tasks[index], 'sub'));
        const assigned = taskRoute(batch, index);
        if (assigned || state === 'queued') task.append(routeLabel(assigned));
        const badges = jobBadges(batch.plan?.[index]);
        if (badges) task.append(element('span', badges, 'job-tags'));
        const report = batch.results?.[index]?.status;
        if (report && report !== 'PASS' && state === 'needsReview')
          task.append(element('span', verdictLabel[report], 'report-warning'));
        task.dataset.state = state || 'sending';
        list.append(task);
      });
    });
  }
  if (operation?.chat && operation.chat.id !== activeId) {
    list.append(
      action('실행 중인 대화 열기', 'recent', 'ArrowRight', { id: operation.chat.id, className: 'soft-button' })
    );
  }
}

function jobBadges(job) {
  return [
    job?.skill && '스킬 · ' + job.skill,
    job?.tool && (job.tool.startsWith('rest.') ? 'REST · ' : 'MCP · ') + job.tool,
  ]
    .filter(Boolean)
    .join('   ');
}
function showAgentTask(index, batch = latestBatch()) {
  if (!batch || index < 0 || index >= batch.tasks.length) return;
  const result = batch.results?.[index];
  const children = [element('p', batch.tasks[index], 'message-text')];
  const job = batch.plan?.[index];
  if (jobBadges(job)) children.push(element('div', jobBadges(job), 'job-tags'));
  if (job?.scope && job.scope !== job.task) children.push(element('p', '담당 범위 · ' + job.scope));
  if (job?.criteria) children.push(element('p', '완료 기준 · ' + job.criteria));
  if (result?.status)
    children.push(
      element('strong', '작업자 보고 · ' + (result.status === 'PASS' ? '기준 충족' : verdictLabel[result.status]))
    );
  const route = taskRoute(batch, index);
  if (route) children.push(routeLabel(route));
  if (result?.route?.harness) children.push(harnessNote(result.route.harness));
  if (result?.evidence) children.push(element('p', '근거 · ' + result.evidence, 'message-text'));
  if (result?.mcp) children.push(element('pre', JSON.stringify(result.mcp.result, null, 2), 'mcp-result'));
  if (result) children.push(element('p', result.reply ?? result.error, result.error ? 'inline-error' : 'message-text'));
  else children.push(element('p', stateLabels[batch.states[index]] || '전송 중'));
  if (result?.maxTokens) children.push(element('div', usageText({ calls: [accounting(result)] }), 'token-usage'));
  openDialog('세부 작업 ' + (index + 1), children, Boolean(result));
}

function showSettings() {
  const pane = element('div');
  pane.id = 'settingsPane';
  const label = profileNames[status?.profile];
  pane.append(element('div', label || 'Vibdle 엔진', 'settings-profile'));
  if (status?.profile === 'local') pane.append(action('사내 AI 연결', 'quick-connect', 'Network'));
  if (statusError) pane.append(element('p', statusError, 'inline-error'));
  if (!status) pane.append(action('연결 상태 새로고침', 'status-refresh', 'RefreshCw'));
  if (status?.profile === 'openrouter') {
    pane.append(
      element(
        'p',
        needsCloudProvider() ? cloudReselectMessage :
          '대화와 최근 응답 최대 8쌍이 ' + cloudTarget() + ' 전송됩니다. 공개 자료나 합성 자료를 사용하세요. 모델 요청에는 비용이 발생할 수 있습니다.'
      ),
      action('API 연결 관리 · ' + cloudName(), 'key', 'Plug')
    );
  }
  if (status) {
    pane.append(
      action('답변 언어 · ' + (language.fixed ? '한국어와 영어' : '자동 감지'), 'language', 'MessageSquare'),
      action('답변 길이', 'tokens', 'SlidersHorizontal'),
      action('업무 양식', 'templates', 'Library'),
      action('고급 설정', 'advanced', 'Settings'),
      element('p', '보낸 질문과 답변은 이 기기에 암호화 없이 자동 저장돼요. 대화 옵션에서 삭제할 수 있어요. 보내지 않은 초안은 이 탭에서만 유지돼요. 첨부 원본은 다시 열 때 추가해 주세요.')
    );
  }
  pane.append(action('시스템 테마 사용', 'theme-system', theme === 'system' ? 'Check' : 'Sun'));
  openDialog('실행 설정', [pane]);
}

let optimization = { pending: [] };
let optimizationTimer;
let optimizationRevision = 0;

function optimizingModel() {
  return model && model !== AUTO_SERVER && optimization.pending.includes(model);
}

async function checkOptimization(afterTurn = false, preference) {
  if (!status) return;
  const revision = ++optimizationRevision;
  clearTimeout(optimizationTimer);
  const selected = model;
  const before = optimizingModel();
  try {
    const data = await request(
      'optimization',
      preference === undefined ? undefined : JSON.stringify({ enabled: preference })
    );
    if (revision !== optimizationRevision) return;
    optimization = data;
    if (data.pending.length) optimizationTimer = setTimeout(() => checkOptimization(), 1200);
    if (
      (before || afterTurn) &&
      !optimizingModel() &&
      selected === model &&
      model &&
      model !== AUTO_SERVER &&
      !customized &&
      !probeResult &&
      !harnessBusy &&
      !operation
    ) {
      await syncHarness('read');
    }
    if ($('advancedPane')) renderAdvanced();
    if ($('probePane')) showProbe();
  } catch (error) {
    if (revision !== optimizationRevision) return;
    if ($('advancedPane')) renderAdvanced(error.message);
    if (optimization.pending.length) optimizationTimer = setTimeout(() => checkOptimization(), 5000);
  }
}

function renderAdvanced(error) {
  const pane = $('advancedPane');
  if (!pane) return;
  const toggle = element('input');
  toggle.type = 'checkbox';
  toggle.checked = Boolean(optimization.enabled);
  toggle.disabled = optimization.enabled === undefined;
  toggle.onchange = () => {
    toggle.disabled = true;
    void checkOptimization(false, toggle.checked);
  };
  const row = element('label', undefined, 'budget-toggle');
  row.append(toggle, element('span', '처음 쓰는 모델 자동 설정'));
  const view = element('label', undefined, 'budget-toggle');
  const check = element('input');
  check.type = 'checkbox';
  check.checked = showTechnical;
  check.onchange = () => {
    showTechnical = check.checked;
    setStorage('sessionStorage', 'vibdle.technical.' + sessionProfile, showTechnical ? 'yes' : 'no');
    layout();
    renderScreen('keep');
  };
  view.append(check, element('span', '상세 화면 · 모델, 토큰, 실행 정보와 서버 부하 표시'));
  const connection =
    status?.profile === 'local'
      ? action('사내 AI 서버 관리', 'servers', 'Network')
      : action('API 연결 관리 · ' + cloudName(), 'key', 'Plug');
  pane.replaceChildren(
    view,
    guidanceSetting(),
    qualitySetting(),
    connection,
    action('모델 선택 · ' + (modelLabel(model) || '선택 필요'), 'models', 'Cpu'),
    action('실행 모드 및 수동 분할', 'advanced-mode', 'Workflow'),
    action('답변 길이 · ' + fmt(preferences.maxTokens), 'tokens', 'SlidersHorizontal'),
    action('답변 언어와 자동 교정', 'language', 'MessageSquare'),
    action('도구 및 스킬 관리 · MCP, REST API', 'extensions', 'Plug'),
    action('서버 부하 및 작업 진행 상황', 'monitor', 'Activity'),
    row,
    element(
      'p',
      '첫 답변 후 예시 데이터로 모델을 확인합니다. 다음 요청부터 실행 모드, 출력 한도, 언어 교정 설정을 적용합니다. 직접 저장한 값은 유지됩니다.'
    )
  );
  if (model === AUTO_SERVER) {
    const follow = element('input');
    follow.type = 'checkbox';
    follow.id = 'followModel';
    follow.checked = followSavedMode;
    follow.disabled = Boolean(operation);
    follow.onchange = () => {
      followSavedMode = follow.checked;
      explicitMode = null;
      mode = 'work';
      setStorage('sessionStorage', 'vibdle.mode.' + sessionProfile, mode);
      renderControls();
    };
    const label = element('label', undefined, 'budget-toggle');
    label.append(follow, element('span', '서버 자동 선택 시 배정된 모델의 저장 모드 사용'));
    view.after(
      label,
      element('p', '이 탭에서 답변 방식을 직접 고르면 그 선택이 우선해요. 새 대화에서는 저장 모드로 돌아가요.')
    );
  }
  pane.append(
    element(
      'p',
      '모델당 최대 5회 추가 호출하며 등록된 MCP 서버를 시작해 도구 목록을 확인합니다.' +
        (status?.profile === 'openrouter' ? ' ' + cloudName() + ' 사용료가 추가될 수 있습니다.' : ''),
      'diagnostic-notice'
    )
  );
  if (error) pane.append(element('p', error, 'inline-error'));
  if (optimization.pending.length)
    pane.append(element('p', '설정 준비 중 · ' + optimization.pending.join(', '), 'diagnostic-progress'));
  pane.append(
    action('모델 점검', 'probe', 'ListChecks'),
    action('실행 설정으로 돌아가기', 'settings', 'Settings')
  );
}

function showAdvanced() {
  const pane = element('div');
  pane.id = 'advancedPane';
  openDialog('고급 설정', [pane]);
  renderAdvanced();
  void checkOptimization();
}

function displayLoad(rows) {
  const body = $('loadRows');
  const content = document.createDocumentFragment();
  for (const row of rows) {
    const issue = !row.online ? '연결 실패' : row.cooldown ? '배정 일시 중지' : '';
    const state = !row.online ? 'offline' : row.cooldown ? 'cooldown' : row.load?.waiting ? 'queued' : '';
    const line = element('tr', undefined, state);
    const name = element('th', row.server);
    name.scope = 'row';
    if (issue) name.append(element('small', issue));
    line.append(
      name,
      element('td', row.load ? fmt(row.load.running) : '—'),
      element('td', row.load ? fmt(row.load.waiting) : '—'),
      element('td', fmt(row.inFlight), row.inFlight ? 'assigned' : '')
    );
    content.append(line);
  }
  body.replaceChildren(content);
  $('loadTime').textContent = new Date().toTimeString().slice(0, 8) + ' 갱신';
  $('loadNote').textContent =
    'Vibdle 배정 수에는 메인도 포함됩니다.' + (rows.some((row) => !row.load) ? ' — 표시는 지표 없음' : '');
}

let loadTimer, loadMode, assignmentTimer;
let loadRevision = 0;
// Coalesce assignments that start together, including the first wave.
function assignmentChanged() {
  if (!loadMode) return;
  clearTimeout(assignmentTimer);
  assignmentTimer = setTimeout(() => syncLoadPanel(true), 120);
}

function syncLoadPanel(force = false) {
  const visible =
    showTechnical &&
    live &&
    status?.profile === 'local' &&
    !document.hidden &&
    !$('shell').classList.contains('hideright');
  const delay = visible ? (operation ? 2000 : 15000) : 0;
  if (!force && loadMode === delay) return;
  let justFinished = loadMode === 2000 && delay === 15000;
  loadMode = delay;
  const revision = ++loadRevision;
  clearTimeout(assignmentTimer);
  clearTimeout(loadTimer);
  $('loadPanel').hidden = !visible;
  if (!visible) return;
  async function refresh() {
    $('loadRefresh').disabled = true;
    try {
      const data = await request('load');
      if (revision === loadRevision) displayLoad(data.servers);
    } catch {
      if (revision !== loadRevision) return;
      $('loadTime').textContent = '갱신 실패';
      $('loadRows').replaceChildren();
      $('loadNote').textContent = '서버 상태를 다시 확인하고 있습니다.';
    } finally {
      if (revision === loadRevision) {
        $('loadRefresh').disabled = false;
        loadTimer = setTimeout(refresh, justFinished ? 2000 : delay);
        justFinished = false;
      }
    }
  }
  if (operation && !force) loadTimer = setTimeout(refresh, 300);
  else void refresh();
}
$('loadRefresh').onclick = () => syncLoadPanel(true);
document.addEventListener('visibilitychange', () => syncLoadPanel());

function loadDescription(row) {
  return row.load
    ? '대기 ' + row.load.waiting + ' · 실행 ' + row.load.running
    : 'Vibdle 실행 ' + row.inFlight + ' · 추정';
}

async function showServers() {
  if (status?.profile !== 'local') return;
  let serverRevision;
  const pane = element('div', undefined, 'server-manager');
  const rows = element('div', undefined, 'server-rows');
  const notice = element('p', '서버 상태를 확인하고 있습니다.');
  notice.setAttribute('role', 'status');
  const add = action('서버 추가', null, 'Network');
  const test = action('연결 및 부하 확인', null, 'RefreshCw');
  const save = action('저장', null, 'Check', { className: 'primary' });
  const controls = element('div', undefined, 'server-buttons');
  const done = localButton(
    '대화로 돌아가기',
    () => {
      closeDialog();
      if (narrowLeft.matches) layout();
      $('prompt').focus();
    },
    'ArrowRight',
    'primary'
  );
  done.hidden = true;
  controls.append(add, test, save, done);
  pane.append(
    element(
      'p',
      '여유 서버 자동 선택은 대기 요청이 적은 서버부터 비교합니다. 모델 ID를 직접 고르면 그 모델을 제공하는 서버끼리만 분산합니다.'
    ),
    rows,
    notice,
    controls,
    element(
      'p',
      '서버당 모델이 하나면 자동 선택용 모델 ID를 비워도 됩니다. 여러 개면 사용할 ID를 지정하세요. API 키는 실행 중인 엔진의 메모리에만 보관합니다.',
      'diagnostic-notice'
    )
  );
  pane.prepend(
    element(
      'p',
      '서버 주소는 /v1로 끝나야 해요. ' + transportNotice + ' ' + storageNotice
    )
  );
  openDialog('사내 AI 연결', [pane], true);
  const entries = [];
  let pending = false;
  function lock(value) {
    pending = value;
    for (const control of pane.querySelectorAll('input, button')) control.disabled = value;
    add.disabled = pending || entries.length >= 16;
    save.disabled = pending;
  }
  function appendRow(data) {
    const spec = data?.server || {};
    const row = element('section', undefined, 'server-row');
    const fields = element('div', undefined, 'server-fields');
    function field(label, value, placeholder, type = 'text') {
      const group = element('label', label);
      const input = element('input');
      Object.assign(input, { type, value: value || '', placeholder, autocomplete: 'off', spellcheck: false });
      group.append(input);
      fields.append(group);
      return input;
    }
    const name = field('서버 이름', spec.name, '예시 · 추론 서버 A');
    const url = field('서버 주소', spec.url, 'https://10.0.0.1:8000/v1', 'url');
    const target = field('자동 선택용 모델 ID', spec.model, '모델이 하나면 생략');
    const key = field(
      'API 키',
      '',
      data?.hasKey ? '입력한 키 유지' : spec.requiresKey ? '다시 입력 필요' : '선택 사항',
      'password'
    );
    const forget = element('input');
    if (spec.requiresKey) {
      const label = element('label', undefined, 'budget-toggle');
      forget.type = 'checkbox';
      label.append(forget, element('span', 'API 키 없이 연결'));
      fields.append(label);
    }
    const info = element('div', undefined, 'server-info');
    const badge = element('strong');
    const detail = element('span');
    const remove = action('제외', null, 'X');
    info.append(badge, detail, remove);
    const options = element('datalist');
    options.id = 'server-' + crypto.randomUUID();
    target.setAttribute('list', options.id);
    row.append(fields, options, info);
    const entry = {
      row,
      read() {
        const same = url.value.trim() === spec.url;
        const item = {
          name: name.value.trim(),
          url: url.value.trim(),
          model: target.value.trim(),
          requiresKey: same && !!spec.requiresKey,
        };
        if (forget.checked) {
          item.key = '';
          item.requiresKey = false;
        } else if (key.value.trim()) item.key = key.value.trim();
        return item;
      },
      update(result) {
        badge.textContent = result.cooldown ? '잠시 제외' : result.online ? '연결됨' : '확인 필요';
        row.dataset.online = String(result.online);
        detail.textContent = result.online
          ? loadDescription(result) +
            ' · ' +
            result.latency +
            ' ms · ' +
            (result.autoModel || '자동 선택용 모델 지정 필요')
          : result.error;
        options.replaceChildren(...(result.models || []).map((id) => new Option(id, id)));
      },
    };
    row.oninput = () => {
      done.hidden = true;
      delete row.dataset.online;
      badge.textContent = '변경됨';
      detail.textContent = '연결 및 부하 확인을 눌러 주세요.';
    };
    url.oninput = () => {
      key.value = '';
      key.placeholder = '선택 사항';
      options.replaceChildren();
    };
    remove.onclick = () => {
      entries.splice(entries.indexOf(entry), 1);
      row.remove();
      notice.textContent = entries.length
        ? '저장하면 목록에서 제외됩니다.'
        : '저장하면 환경 변수 또는 기본 서버로 돌아갑니다.';
      lock(false);
    };
    if (data) entry.update(data);
    entries.push(entry);
    rows.append(row);
    return name;
  }
  add.onclick = () => {
    const name = appendRow();
    lock(false);
    name.focus();
  };
  async function refresh(kind) {
    if (pending) return;
    const initial = kind === 'load';
    const saving = kind === 'save';
    if (saving && (operation || harnessBusy)) {
      notice.textContent = '현재 실행 중인 요청이 끝나면 저장하세요.';
      return;
    }
    const servers = entries.map((entry) => entry.read());
    if (!initial && servers.some((s) => !s.name || !s.url)) {
      notice.className = 'inline-error';
      notice.textContent = '각 서버 이름과 /v1로 끝나는 주소를 입력하세요.';
      return;
    }
    lock(true);
    notice.className = '';
    notice.textContent = saving ? '저장 중…' : '서버 상태를 확인하고 있습니다.';
    try {
      const data = await request('servers', initial ? undefined : JSON.stringify({ servers, test: !saving, keyRevision: serverRevision }));
      if (initial || saving) serverRevision = data.keyRevision;
      if (saving) {
        await refreshServers(serverRevision);
      }
      if (!content.contains(pane)) return;
      if (initial || saving) {
        entries.length = 0;
        rows.replaceChildren();
        data.servers.forEach(appendRow);
      } else entries.forEach((entry, index) => entry.update(data.servers[index]));
      const online = data.servers.filter((item) => item.online).length;
      const auto = data.servers.filter((item) => item.autoModel).length;
      notice.textContent =
        (saving ? '저장 완료 · ' : '') +
        '연결 ' +
        online +
        '/' +
        data.servers.length +
        '대 · 자동 선택 가능 ' +
        auto +
        '대' +
        (saving && model === AUTO_SERVER ? ' · 여유 서버 자동 선택 사용 중' : '');
      if (!online) {
        notice.className = 'inline-error';
        notice.textContent = '연결 실패 · 서버 주소와 네트워크를 확인하세요.' + (saving ? ' 설정만 저장했어요.' : '');
      } else if (saving) notice.textContent = '연결됨 · ' + notice.textContent;
      if (data.settingsError) {
        notice.className = 'inline-error';
        notice.textContent = data.settingsError;
      }
      done.hidden = !saving || !online;
    } catch (error) {
      notice.className = 'inline-error';
      notice.textContent = error.message;
    } finally {
      lock(false);
    }
  }
  test.onclick = () => void refresh('test');
  save.onclick = () => void refresh('save');
  await refresh('load');
}

function showModels() {
  if (cloudConnectionPending()) return showKey();
  const fromDiagnostics = Boolean($('probePane'));
  const help = element('p', '목록에서 사용할 모델을 선택하세요. 방향키로 이동한 뒤 Enter로 선택할 수 있어요.');
  const form = element('form');
  const input = element('input');
  Object.assign(input, {
    type: 'search',
    id: 'modelSearch',
    placeholder: '모델 이름 검색',
    autocomplete: 'off',
    spellcheck: false,
  });
  input.setAttribute('aria-label', '모델 이름 검색');
  for (const [name, value] of [['role', 'combobox'], ['aria-expanded', 'true'], ['aria-controls', 'modelList'], ['aria-autocomplete', 'list']])
    input.setAttribute(name, value);
  form.append(input);
  const custom = element('details', undefined, 'custom-model');
  const direct = element('input');
  direct.placeholder = '정확한 모델 ID';
  direct.setAttribute('aria-label', '정확한 모델 ID');
  const use = localButton(
    '입력한 ID로 선택',
    () => {
      const id = direct.value.trim();
      if (!validModel(id)) return direct.focus();
      manualModel = catalog.includes(id) ? '' : id;
      chooseModel(id);
    },
    'ArrowRight'
  );
  custom.append(element('summary', '고급 · 목록에 없는 모델 ID 직접 입력'), direct, use);
  const results = element('div');
  results.id = 'modelResults';
  if (fromDiagnostics) results.dataset.returnTo = 'probe';
  openDialog('모델 선택', [
    help,
    form,
    results,
    ...(status?.profile === 'openrouter' || showTechnical || $('advancedPane') || fromDiagnostics
      ? [custom]
      : [action('고급 설정', 'advanced', 'Settings')]),
  ]);
  input.addEventListener('input', updateModelDialog);
  input.onkeydown = (event) => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key) || event.isComposing) return;
    const rows = Array.from(results.querySelectorAll('[data-do="model-choose"]'));
    if (!rows.length) return;
    event.preventDefault();
    const index = rows.findIndex((b) => b.classList.contains('highlight'));
    const next =
      index < 0
        ? event.key === 'ArrowDown'
          ? 0
          : rows.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
    rows.forEach((row, i) => row.classList.toggle('highlight', i === next));
    input.setAttribute('aria-activedescendant', rows[next].id);
    rows[next].scrollIntoView({ block: 'nearest' });
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    const rows = results.querySelectorAll('[data-do="model-choose"]');
    const target = results.querySelector('.highlight') || (rows.length === 1 ? rows[0] : null);
    if (target) target.click();
    else if (rows.length) results.querySelector('.catalog-status').textContent = '방향키로 모델을 선택하세요.';
  };
  updateModelDialog();
  if (!catalogLoaded && !catalogLoading) void loadModels();
  input.focus();
}

function updateModelDialog() {
  const results = $('modelResults');
  if (!results) return;
  const q = $('modelSearch').value.trim();
  // The list also refreshes on its own. Keep the row someone has reached.
  const focused = results.contains(document.activeElement) ? document.activeElement.dataset : null;
  const marked = results.querySelector('.highlight')?.dataset.id;
  $('modelSearch').removeAttribute('aria-activedescendant');
  results.replaceChildren();
  const matching = catalog.filter((id) => (id + ' ' + modelLabel(id)).toLowerCase().includes(q.toLowerCase()));
  const info = catalogLoading
    ? '모델 목록을 불러오는 중'
    : catalogError || (matching.length ? '모델 ' + matching.length + '개' : '검색 결과가 없습니다.');
  results.append(element('p', info, 'catalog-status'));
  if (status?.profile === 'local') results.append(action('사내 AI 연결', 'quick-connect', 'Network'));
  if (status?.profile === 'openrouter') results.append(action('API 연결 관리 · ' + cloudName(), 'key', 'Plug'));
  if (catalogError) results.append(action('모델 목록 새로고침', 'models-refresh', 'RefreshCw'));
  const list = element('div', undefined, 'modal-list');
  list.id = 'modelList';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', '모델 목록');
  matching.forEach((id, index) => {
    if (id === AUTO_SERVER && results.dataset.returnTo === 'probe') return;
    const button = action(id === AUTO_SERVER ? modelLabel(id) : id, 'model-choose', id === model ? 'Check' : 'Cpu', {
      id,
    });
    button.id = 'modelRow' + index;
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', String(id === model));
    if (id === model) button.setAttribute('aria-current', 'true');
    if (id === marked) {
      button.classList.add('highlight');
      $('modelSearch').setAttribute('aria-activedescendant', button.id);
    }
    const vision = modelLimits.get(id)?.image;
    if (vision !== undefined) button.append(element('small', vision ? '이미지 지원' : '텍스트 전용', 'push'));
    list.append(button);
  });
  results.append(list);
  if (focused) {
    const same = [...results.querySelectorAll('button')].find((b) => b.dataset.do === focused.do && b.dataset.id === focused.id);
    (same || $('modelSearch')).focus();
  }
}

function chooseModel(id) {
  setModel(id);
  if ($('modelResults')?.dataset.returnTo === 'probe') return showProbe();
  closeDialog();
  $('prompt').focus();
}

function showMode(advanced = false) {
  const entries = [];
  for (const [id, item] of Object.entries(modes)) {
    if (id === 'agents' && !advanced && !showTechnical && mode !== 'agents') continue;
    const button = action(id === 'agents' ? item.label : labels[id] + ' · ' + item.label, 'choose-mode', item.icon, {
      id,
    });
    if (id === mode && !usingModelMode()) button.setAttribute('aria-current', 'true');
    entries.push(button, element('p', item.description, 'option-detail'));
  }
  if (live) entries.push(action('개인 비서', 'personal', 'BookOpen'), element('p', '일정·일기·메모를 이 기기에 저장하고 찾아봐요.', 'option-detail'));
  entries.push(
    element(
      'p',
      '자동과 심층 검증은 여러 번 모델을 호출할 수 있습니다. 검토와 수정도 동시 실행 3개 한도를 공유합니다.',
      'catalog-status'
    )
  );
  openDialog('실행 모드', entries);
}

function showSearch() {
  const input = element('input');
  input.type = 'search';
  input.placeholder = '제목이나 메시지 검색';
  input.setAttribute('aria-label', '제목이나 메시지 검색');
  const results = element('div', undefined, 'modal-list');
  // Only a full-text query needs unopened documents. Do not overwrite a
  // locally edited conversation with an archive snapshot from another tab.
  let all;
  const update = async () => {
    const q = input.value.trim().toLocaleLowerCase();
    let archive;
    if (q && session.chats.some(c => c.deferred)) {
      results.replaceChildren(element('p', '저장된 대화를 검색하고 있어요.'));
      try {
        all ||= request('conversations').then(data => new Map(data.chats.map(r => [r.chat.id, r.chat])));
        archive = await all;
      } catch (e) {
        all = null;
        results.replaceChildren(element('p', e.message));
        return;
      }
      if (!input.isConnected || q !== input.value.trim().toLocaleLowerCase()) return;
    }
    const matches = [];
    for (const chat of session.chats) {
      const source = chat.deferred && q ? archive.get(chat.id) : chat;
      const hit = source && Turns.search(source, q);
      if (!hit) continue;
      const button = action(chat.title, 'recent', 'MessageSquare', { id: chat.id });
      if (hit.excerpt) button.lastElementChild.append(element('small', hit.excerpt, 'search-excerpt'));
      matches.push(button);
    }
    results.replaceChildren(...(matches.length ? matches : [element('p', '검색 결과가 없습니다.')]));
  };
  input.addEventListener('input', update);
  openDialog('대화 검색', [input, results]);
  update();
  input.focus();
}

// Serialize disk updates from this tab. An older selection cannot replace a newer one.
let customized = false;
let harnessBusy = false;
let harnessError = '';
let harnessRevision = 0;
let harnessIO = Promise.resolve();
let confirmedSettings = null;

function useHarness(settings) {
  customized = Boolean(settings);
  confirmedSettings = settings;
  const base = getStorage('sessionStorage', 'vibdle.mode.' + sessionProfile);
  mode = explicitMode ?? settings?.mode ?? (Object.hasOwn(modes, base) ? base : 'work');
  preferences = settings ? { ...settings.preferences } : readPreferences(sessionProfile);
  language = settings ? { ...settings.language } : readLanguage(sessionProfile);
}

function refreshHarness() {
  renderControls();
  renderMonitor();
  if ($('probePane')) showProbe();
  if ($('settingsPane')) showSettings();
}

function syncHarness(action, settings) {
  const revision = ++harnessRevision;
  const body = JSON.stringify({ model, action, settings, keyRevision: status?.keyRevision });
  harnessBusy = true;
  harnessError = '';
  renderControls();
  harnessIO = harnessIO.then(async () => {
    try {
      const data = await request('harness', body);
      if (revision !== harnessRevision) return;
      if (action === 'read') {
        useHarness(data.settings);
        probeResult = null;
        const report = data.report;
        if (report) {
          const rec = report.recommendation;
          if (
            report.model !== model ||
            report.profile !== sessionProfile ||
            !Number.isFinite(report.diagnosedAt) ||
            !Array.isArray(report.checks) ||
            !report.checks.every((item) => typeof item?.title === 'string') ||
            !Array.isArray(report.notes) ||
            (rec &&
              (!Array.isArray(rec.reasons) ||
                !Object.hasOwn(modes, rec.mode) ||
                !Number.isInteger(rec.maxTokens) ||
                typeof rec.skipRepair !== 'boolean'))
          )
            throw apiError('저장된 진단 결과의 형식을 확인하세요.');
          probeResult = { model, report, message: report.verdict, restored: true };
        }
      } else if (action === 'clearReport') {
        probeResult = null;
      } else {
        useHarness(settings);
      }
    } catch (error) {
      if (revision !== harnessRevision) return;
      useHarness(confirmedSettings);
      harnessError = error.message;
    } finally {
      if (revision === harnessRevision) {
        harnessBusy = false;
        refreshHarness();
      }
    }
  });
  return harnessIO;
}

function storeHarness() {
  if (customized || optimizingModel())
    syncHarness('save', { mode, preferences: { ...preferences }, language: { ...language } });
}

function restoreHarness() {
  probeResult = null;
  useHarness(null);
  if (model && model !== AUTO_SERVER) syncHarness('read');
  else {
    ++harnessRevision;
    harnessBusy = false;
    harnessError = '';
  }
}

function changeHarness(command) {
  if (operation || keyUpdating || harnessBusy || !status || !model) return;
  if (command === 'probe-reset') {
    explicitMode = null;
    syncHarness('reset');
  } else if (command === 'probe-clear') syncHarness('clearReport');
  else {
    const report = probeResult?.report;
    if (!report?.recommendation || report.model !== model || report.profile !== status.profile) return;
    const rec = report.recommendation;
    explicitMode = null;
    syncHarness('save', {
      mode: rec.mode,
      preferences: { ...preferences, maxTokens: rec.maxTokens },
      language: { ...language, skipRepair: rec.skipRepair },
    });
  }
  showProbe();
}

function diagnosisDate(data) {
  return new Date(data.diagnosedAt * 1000).toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' });
}

function renderReport(pane, data) {
  const layout = element('div', undefined, 'diagnostic-grid');
  const rows = element('div', undefined, 'diagnostic-checks');
  const labels = { pass: '통과', fail: '실패', warn: '주의', unknown: '미확인', info: '정보' };
  for (const item of data.checks) {
    const row = element('div', undefined, 'diagnostic-row');
    const badge = element('span', labels[item.state], 'diagnostic-state');
    badge.dataset.state = item.state;
    row.append(element('strong', item.title), badge, element('div', item.detail));
    rows.append(row);
  }
  for (const text of data.notes) rows.append(element('p', text, 'inline-error'));
  const card = element('section', undefined, 'diagnostic-card');
  card.append(element('strong', data.verdict), element('small', '모델 요청 ' + data.calls + '회 · 합성 데이터'));
  const rec = data.recommendation;
  if (rec) {
    const settings = element('dl');
    for (const [name, value] of [
      ['실행 모드', modes[rec.mode].label],
      ['출력 한도', fmt(rec.maxTokens) + ' 토큰'],
      ['자동 교정', rec.skipRepair ? '끄기' : '켜기'],
    ])
      settings.append(element('dt', name), element('dd', value));
    const reasons = element('ul');
    for (const reason of rec.reasons) reasons.append(element('li', reason));
    const applied =
      customized &&
      mode === rec.mode &&
      preferences.maxTokens === rec.maxTokens &&
      language.skipRepair === rec.skipRepair;
    const apply = action(applied ? '추천 설정 적용됨' : '이 모델에 적용', 'probe-apply', 'Check', {
      className: 'primary',
    });
    apply.disabled = harnessBusy || applied || Boolean(operation) || keyUpdating;
    card.append(
      element('h3', '추천 실행 설정'),
      settings,
      reasons,
      apply,
      element(
        'small',
        '이 기기에 저장하고 다음에 같은 모델을 선택하면 자동으로 적용합니다. 동시 실행은 최대 3개입니다.'
      )
    );
  } else card.append(element('p', '연결을 확인한 후 다시 진단하면 추천 설정이 표시됩니다.'));
  layout.append(rows, card);
  pane.append(layout);
}

function showProbe() {
  if (!live) return;
  const pane = element('div', undefined, 'diagnostic');
  pane.id = 'probePane';
  const busy = operation?.type === 'probe' || optimizingModel();
  const report = probeResult?.report;
  const top = element('div', undefined, 'diagnostic-top');
  const choose = action(modelLabel(model) || '모델 선택', 'models', 'Cpu');
  choose.disabled = operation?.type === 'probe';
  top.append(choose);
  if (customized) {
    const reset = action('모델 설정 해제', 'probe-reset', 'RefreshCw');
    reset.disabled = harnessBusy || Boolean(operation) || keyUpdating;
    top.append(reset);
  }
  if (report) {
    const clear = action('진단 기록 삭제', 'probe-clear', 'X');
    clear.disabled = harnessBusy || Boolean(operation) || keyUpdating;
    top.append(clear);
  }
  pane.append(top);
  if (optimizingModel())
    pane.append(element('p', '이 모델의 설정을 자동으로 준비하고 있습니다.', 'diagnostic-progress'));
  if (harnessBusy) pane.append(element('p', '모델 기록 동기화 중…', 'diagnostic-progress'));
  if (harnessError || report?.storageError)
    pane.append(element('p', harnessError || report.storageError, 'inline-error'));
  if (customized) {
    const summary = [
      modes[mode].label,
      fmt(preferences.maxTokens) + ' 토큰',
      '자동 교정 ' + (language.skipRepair ? '끔' : '켬'),
    ];
    pane.append(element('p', '저장한 설정 · ' + summary.join(' · '), 'saved-harness'));
  }
  if (report) {
    if (report.route) pane.append(element('p', '진단한 서버 · ' + report.route.server));
    const caption = probeResult.restored ? '저장된 진단' : report.storageError ? '저장되지 않은 진단' : '마지막 진단';
    pane.append(element('p', caption + ' · ' + diagnosisDate(report), 'diagnostic-date'));
    renderReport(pane, report);
  } else if (probeResult) {
    const result = element('p', probeResult.message, busy ? 'diagnostic-progress' : 'inline-error');
    result.setAttribute('role', 'status');
    pane.append(result);
  } else {
    pane.append(
      element('p', '작업 계획, 서브 에이전트, 도구 호출, 한국어 답변과 교정을 시험하고 모델에 맞는 설정을 추천합니다.')
    );
  }
  pane.append(
    element(
      'p',
      '등록된 MCP 서버를 시작해 목록만 확인합니다. 대화와 사용자 스킬 내용은 모델에 보내지 않습니다. ' +
        '모델 호출은 최대 5회입니다.' +
        (status?.profile === 'openrouter' ? ' ' + cloudName() + ' 비용이 발생할 수 있습니다.' : ''),
      'diagnostic-notice'
    )
  );
  const check = action(
    busy ? '진단 중…' : report ? '다시 진단' : '모델 점검 실행',
    'probe-run',
    report ? 'RefreshCw' : 'Play',
    { className: report ? 'diagnostic-again' : 'primary' }
  );
  check.disabled = busy || harnessBusy || Boolean(operation) || keyUpdating;
  if (model === AUTO_SERVER) pane.append(action('진단할 모델 선택', 'models', 'Cpu', { className: 'primary' }));
  else pane.append(check);
  openDialog('모델 점검', [pane], Boolean(report));
}

async function runProbe() {
  if (!live || operation || keyUpdating || optimizingModel() || !ensureReady()) return;
  const keyRevision = status.keyRevision;
  const result = { model, message: '모델과 실행 환경을 확인하고 있습니다. 이 창을 닫아도 진단은 계속됩니다.' };
  probeResult = result;
  operation = { type: 'probe' };
  showProbe();
  renderControls();
  renderMonitor();
  try {
    const data = await request('diagnose', JSON.stringify({ model: result.model, keyRevision }));
    if (data.model !== result.model || data.profile !== status?.profile || !Array.isArray(data.checks))
      throw apiError('진단 결과를 확인할 수 없습니다.');
    if (status?.keyRevision === keyRevision) {
      result.report = data;
      result.message = data.verdict;
      if (model === result.model) {
        probeResult = result;
        harnessError = data.storageError || '';
      }
      if (data.limits?.output || data.limits?.context) modelLimits.set(result.model, data.limits);
    }
  } catch (error) {
    result.message = '진단 실패 · ' + error.message;
  } finally {
    if (keyRevision !== undefined && probeResult === result) await loadStatus();
    operation = null;
    renderControls();
    renderMonitor();
    if ($('probePane')) showProbe();
  }
}

function showMenu() {
  const options = [action('새 대화', 'new', 'SquarePen'), action('대화 검색', 'find', 'Search')];
  if (activeChat()) options.push(localButton('대화 파일로 저장', exportConversation, 'Download'));
  options.push(action('업무 양식', 'templates', 'Library'), action('실행 설정', 'settings', 'Settings'));
  const chat = activeChat();
  if (chat && !operation && !confirming)
    options.push(localButton('대화 이름 바꾸기', () => renameChat(chat), 'SquarePen'));
  if (chat && !operation && !confirming)
    options.push(localButton('이 대화 삭제', () => conversations.confirmDelete(chat), 'Trash2', 'history-remove'));
  openDialog('대화 옵션', options);
}

document.addEventListener('keydown', (event) => {
  if (overlayPanel && event.key === 'Tab' && !document.querySelector('dialog[open]')) {
    const items = Array.from(overlayPanel.querySelectorAll('button, a[href], input, summary, select, textarea, [tabindex]'))
      .filter(el => el.tabIndex >= 0 && !el.disabled && !!el.getClientRects().length);
    const first = items[0], last = items.at(-1);
    if (first && (!items.includes(document.activeElement) ||
        document.activeElement === (event.shiftKey ? first : last))) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
    return;
  }
  if (live && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (document.querySelector('dialog.ext-confirm[open]')) return;
    void leaveForm().then((leave) => {
      if (!leave) return;
      if (!$('personal').hidden) return personalAssistant.newChat();
      closeDialog();
      navigate(null, true);
    });
  } else if (event.key === 'Escape' && !document.querySelector('dialog[open]') && !$('scrim').hidden) {
    layout();
  }
});

document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-do]');
  if (!button || button.disabled) return;
  const id = button.dataset.id;
  if (harnessBusy && ['tokens', 'language', 'choose-mode', 'enable-agents'].includes(button.dataset.do)) return;
  switch (button.dataset.do) {
    case 'theme':
      setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
      break;
    case 'theme-system':
      setTheme('system');
      showSettings();
      break;
    case 'left':
    case 'right':
    case 'scrim':
      togglePanel(button.dataset.do);
      break;
    case 'close':
      void leaveForm().then((leave) => leave && closeDialog());
      break;
    case 'more':
      showMenu();
      break;
    case 'personal':
      personalAssistant.open();
      break;
    case 'new':
      closeDialog();
      navigate(null, true);
      break;
    case 'recent':
      closeDialog();
      navigate(id);
      break;
    case 'find':
      showSearch();
      break;
    case 'monitor':
      closeDialog();
      showTechnical = true;
      setStorage('sessionStorage', 'vibdle.technical.' + sessionProfile, 'yes');
      layout(narrowLeft.matches, false);
      renderScreen('keep');
      break;
    case 'connect':
      connectionAction();
      break;
    case 'reconnect':
      if (!status) void loadStatus();
      else {
        catalogLoaded = false;
        void loadModels(true);
      }
      break;
    case 'templates':
      void showTemplates();
      break;
    case 'tools':
      void showTools();
      break;
    case 'attach':
      $('upload').click();
      break;
    case 'quick-connect':
      void showQuickConnect();
      break;
    case 'servers':
      void showServers();
      break;
    case 'settings':
      showSettings();
      break;
    case 'language':
      languageSettings();
      break;
    case 'tokens':
      tokenSettings();
      break;
    case 'status-refresh':
      void loadStatus().then(() => {
        if ($('settingsPane')) showSettings();
      });
      break;
    case 'key':
      showKey();
      break;
    case 'models':
      showModels();
      break;
    case 'models-refresh':
      void loadModels();
      break;
    case 'model-choose':
      manualModel = '';
      chooseModel(id);
      break;
    case 'advanced-mode':
      showMode(true);
      break;
    case 'mode':
      showMode(false);
      break;
    case 'choose-mode':
    case 'enable-agents':
      selectMode(id || 'agents');
      closeDialog();
      renderControls();
      $('prompt').focus();
      break;
    case 'extensions':
      void extensions();
      break;
    case 'advanced':
      showAdvanced();
      break;
    case 'probe':
      showProbe();
      break;
    case 'probe-apply':
    case 'probe-reset':
    case 'probe-clear':
      changeHarness(button.dataset.do);
      break;
    case 'probe-run':
      void runProbe();
      break;
    case 'agent-task':
      showAgentTask(Number(id));
      break;
  }
});

setupWorkspace();
personalAssistant.setup();
renderScreen();
if (live) void loadStatus();
