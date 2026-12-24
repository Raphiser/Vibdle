'use strict';

// Loaded before app.js. These helpers only access the workspace after boot.
const starterTasks = [
  [
    '회의 메모 정리',
    'CalendarDays',
    '아래 회의 메모에서 결정 사항, 담당자, 기한을 표로 정리해 줘. 정해지지 않은 항목은 미정으로 표시해 줘.\n\n',
  ],
  [
    '주간 보고 작성',
    'FileText',
    '이번 주 업무를 주요 성과, 해결할 문제, 다음 주 계획으로 나눠 팀장님께 보낼 주간 보고를 써 줘.\n\n',
  ],
  ['숫자 요약', 'ChartLine', '아래 자료의 합계, 평균, 최솟값과 최댓값을 단위와 계산 근거가 보이도록 정리해 줘.\n\n'],
  ['이메일 다듬기', 'MessageSquare', '아래 내용을 정중하고 간결한 업무 이메일로 다듬어 줘. 제목도 제안해 줘.\n\n'],
  [
    '두 문서 비교',
    'Files',
    '두 문서에서 달라진 내용을 이전, 변경 후, 영향으로 나눠 표로 정리해 줘. 각 문서의 근거 문장을 함께 보여 줘.\n\n',
  ],
  [
    '오류 원인 분석',
    'Search',
    '오류 기록을 바탕으로 가능한 원인을 정리하고, 확인된 사실과 추정, 다음 확인 절차를 구분해 줘.\n\n',
  ],
];
const labels = {
  template: '빈 양식 · AI 호출 없음',
  work: '알아서 처리',
  chat: '도구 없이 답변',
  deep: '원문과 다시 대조',
  agents: '수동 분할',
};
let explicitMode = null;
let followSavedMode = false;
const usingModelMode = () =>
  model === AUTO_SERVER && followSavedMode && !explicitMode && mode === 'work' && !selectedTools().length;
const toolsByChat = new Map();
const selectedTools = () => toolsByChat.get(activeId) || [];
function selectTool(tag, name) {
  if (showTechnical) return pickExtension(tag);
  if (!isWork(mode)) selectMode('work');
  const tools = selectedTools().filter((t) => t.tag !== tag);
  toolsByChat.set(activeId, [...tools, { tag, name }]);
  closeDialog();
  renderFiles();
  renderControls();
  if (narrowLeft.matches) layout();
  $('prompt').focus();
}

function restoreQuestion(entry) {
  if (entry.tools?.length) {
    toolsByChat.set(activeId, entry.tools);
    renderFiles();
  }
  useTemplate(entry.prompt);
  if (entry.fileNames?.length) notifyUser('파일을 다시 첨부하고 내용을 확인하세요.', true);
}
let manualModel = '';
let showTechnical = false;
let noticeTimer;
let externalKey = null;
let confirming = false;

function notifyUser(text, sticky = false, next) {
  clearTimeout(noticeTimer);
  $('notice').textContent = text;
  $('notice').hidden = !text;
  if (text && next) $('notice').append(localButton(...next));
  if (text && text.includes(engineGone)) {
    // Nothing has been sent while the question is still being saved.
    if (!operation || operation.saving) {
      status = null;
      statusError = text;
      renderControls();
    }
    sticky = true;
    $('notice').append(copyDraftButton());
  }
  if (!sticky) noticeTimer = setTimeout(() => ($('notice').hidden = true), 6000);
}

const copyDraftButton = () => localButton('작성한 글 복사', () => copyAnswer($('prompt').value), 'Copy');

function localButton(name, fn, glyph, className = '') {
  const b = action(name, null, glyph, { className });
  b.onclick = fn;
  return b;
}

// Say which row a repeated button belongs to.
function named(label, subject, fn, glyph, className) {
  const b = localButton(label, fn, glyph, className);
  b.setAttribute('aria-label', label + ' · ' + subject);
  return b;
}

function promptText(value) {
  $('prompt').value = value;
  $('prompt').dispatchEvent(new Event('input'));
  $('prompt').focus();
}

function useTemplate(text) {
  closeDialog();
  if (narrowLeft.matches) layout();
  const current = $('prompt').value;
  if (!current.startsWith(text)) promptText(text + (current ? '\n' + current : ''));
  else $('prompt').focus();
}

function setupWorkspace() {
  const help = localButton(
    '담당자에게 전달할 오류 복사',
    () => {
      const state = connectionState();
      if (status?.profile === 'openrouter' || !['offline', 'engine'].includes(state)) return;
      const issue =
        state === 'engine'
          ? '앱 연결이 끊겼습니다. 비들 실행 상태를 확인해 주세요.'
          : '사내 AI에 연결할 수 없습니다. 네트워크와 사내 AI 서버 설정을 확인해 주세요.';
      copyAnswer('비들 연결 문의\n' + issue);
    },
    'Copy',
    'soft-button'
  );
  help.id = 'copyConnectionIssue';
  help.title = '연결 증상만 복사해요. 주소, 키, 문서 내용은 포함하지 않아요.';
  $('connectHelp').append(help);
  setupDesk();
  initFiles();
  window.addEventListener('pagehide', () => {
    if (operation?.id) void request('cancel', JSON.stringify({ id: operation.id })).catch(() => {});
  });
  // Connection status must also recover when the diagnostics pane is closed.
  const refresh = () => {
    if (document.hidden || operation || catalogLoading || harnessBusy) return;
    if (!status) void loadStatus();
    else if (status.profile === 'local') void loadModels();
  };
  setInterval(refresh, 30000);
  // The page outlives the app, so ask the app itself, not the model server.
  setInterval(() => {
    if (document.hidden || !status || operation || catalogLoading || harnessBusy || keyUpdating) return;
    request('status').catch((error) => {
      if (!error.engineOffline || operation) return;
      status = null;
      statusError = error.message;
      renderControls();
    });
  }, 10000);
  document.addEventListener('visibilitychange', refresh);
}

const missingAttachments = new Set();
function persistDrafts() {
  if (!sessionProfile) return;
  try {
    // Keep only a reminder. Never put filenames, file content or tool settings in browser storage.
    const values = [...drafts].filter(([, value]) => value).map(([id, value]) => [
      id, value, Boolean(attachmentsByChat.get(id)?.length || missingAttachments.has(id)),
      Boolean(id && !conversations.persisted(id)),
    ]);
    sessionStorage.setItem('vibdle.drafts.' + sessionProfile, JSON.stringify(values));
  } catch {
    notifyUser('초안을 저장할 수 없어요. 새로고침 전에 내용을 복사하세요.', true);
  }
}

function restoreDrafts() {
  const saved = getStorage('sessionStorage', 'vibdle.drafts.' + sessionProfile);
  missingAttachments.clear();
  try {
    for (const [id, value, files, creating] of JSON.parse(saved || '[]')) {
      if (typeof value !== 'string') continue;
      const orphan = id !== null && !session.chats.some(c => c.id === id);
      if (orphan && !creating) continue;
      const key = orphan ? null : id;
      const existing = drafts.get(key);
      drafts.set(key, existing && existing !== value ? existing + '\n' + value : value);
      if (files) missingAttachments.add(key);
    }
  } catch {
    /* A broken draft cannot invalidate completed conversations. */
  }
  if (!$('prompt').value) $('prompt').value = drafts.get(activeId) || '';
  resizePrompt();
}

function connectionState() {
  if (!status) return statusError ? 'engine' : 'checking';
  if (status.profile === 'local' && localConnectionChanged) return 'changed';
  if (status.profile === 'openrouter' && (needsCloudProvider() || !status.keyConfigured)) return 'key';
  if (cloudConnectionPending()) return 'connect';
  if (manualModel && model === manualModel) return 'manual';
  if (!catalogLoaded && !catalogError) return 'checking';
  if (catalogError || !catalog.length) return 'offline';
  if (!model || !catalog.includes(model)) return 'choose';
  return 'ready';
}

const keyRefused = () => rejectedKey !== undefined && status?.keyRevision === rejectedKey && status.profile === 'openrouter';

function connectionAction() {
  const state = connectionState();
  if (state === 'changed') return confirmLocalConnection();
  if (state === 'engine' || !status) return showSettings();
  if (state === 'key' || state === 'connect' || keyRefused()) return showKey();
  if (state === 'choose' || state === 'manual' || status.profile === 'openrouter') return showModels();
  void showQuickConnect();
}

async function confirmLocalConnection() {
  if (operation || confirming || harnessBusy) return;
  confirming = true;
  renderControls();
  try {
    const data = await request('servers');
    const accepted = await askBeforeSend('사내 AI 연결이 바뀌었어요', [
      '다른 창에서 서버 설정을 변경했어요. 새 주소를 확인한 뒤 질문을 다시 보내 주세요.',
      ...data.servers.map(({server}) => server.name + ' · ' + server.url),
    ], '새 연결 사용');
    if (accepted && status?.profile === 'local') await refreshServers(data.keyRevision);
  } catch (error) {
    notifyUser(error.message, true);
  } finally {
    confirming = false;
    renderControls();
  }
}

function renderWorkspace() {
  const state = connectionState();
  const home = status?.profile === 'openrouter';
  const reselect = needsCloudProvider();
  const profile = home ? cloudName() : '사내 AI';
  const issue = {
    changed: ['사내 AI 연결이 바뀌었어요', '전송하기 전에 변경된 서버 주소를 확인해 주세요.', '연결 확인 필요'],
    engine: ['앱과 연결이 끊겼어요', 'Vibdle이 종료됐을 수 있어요. 다시 실행하면 새 탭이 열려요. 작성 중인 글은 먼저 복사해 두세요.', '앱 연결 필요'],
    checking: ['연결을 확인하고 있어요', '먼저 질문을 작성해 두셔도 좋아요.', '연결 확인 중'],
    connect: ['API 연결을 확인하세요', profile + '에 연결하기 전에 전송 정보와 이용 조건을 확인하세요.', '연결 확인 필요'],
    refused: ['API 키를 확인하세요', profile + '에서 등록한 키를 받아들이지 않았어요. 키를 끝까지 복사했는지 확인하고 다시 등록하세요.', 'API 키 확인 필요'],
    key: reselect ? ['API 제공사를 다시 선택하세요', cloudReselectMessage, '제공사 다시 선택'] : [
      'Vibdle API에서 사용할 키를 등록하세요',
      profile + ' 또는 다른 제공사에서 직접 발급받은 API 키를 사용하세요. 요청은 해당 제공사로 전송되며 비용이 발생할 수 있어요.',
      'API 키 필요',
    ],
    choose: [
      '사용할 AI를 선택하세요',
      home
        ? model
          ? '이전에 사용한 ' + modelLabel(model) + ' 모델이 ' + profile + ' 목록에 없어요. 사용할 모델을 다시 선택하세요.'
          : profile + '의 모델을 선택하세요. 모델 이름으로 검색할 수 있어요.'
        : '목록에서 사용할 모델을 한 번 선택해 주세요. 사내에서 추천받은 모델이 있다면 그 이름으로 검색하세요.',
      '모델 선택 필요',
    ],
    offline: [
      profile + '에 연결할 수 없어요',
      home
        ? catalogError || '인터넷 연결과 모델 목록을 확인해 주세요.'
        : '사내망에 연결했는지 확인하세요. 서버 주소를 모르면 사내 AI 담당자에게 문의하세요.',
      '연결 필요',
    ],
  }[keyRefused() && ['choose', 'offline', 'checking'].includes(state) ? 'refused' : state];
  const welcome = $('welcome');
  welcome.querySelector('h1').textContent = issue?.[0] || '어떤 일을 도와드릴까요?';
  $('modeHelp').textContent =
    issue?.[1] ||
    (mode === 'agents'
      ? modes.agents.description
      : '생성형 AI가 답변을 작성해요. 자료를 붙여 넣거나 파일을 첨부하세요.');
  updateDesk(Boolean(issue) || mode === 'agents');
  $('copyConnectionIssue').hidden = home || !['offline', 'engine'].includes(state);
  $('connectHelp').hidden = keyRefused() || !['offline', 'engine', 'choose', 'changed'].includes(state);
  $('repair').lastChild.textContent = state === 'changed' ? '연결 확인' : state === 'choose' || home ? '모델 선택' : '연결 설정';
  $('setupKey').hidden = state !== 'key' && state !== 'connect' && !(keyRefused() && issue);
  $('setupKey').lastChild.textContent =
    reselect ? 'API 제공사 다시 선택' : keyRefused() ? 'API 키 바꾸기' : state === 'connect' ? 'API 연결 확인' : 'API 선택 및 키 등록';
  $('connectionDot').dataset.state =
    keyRefused() ? 'error' : state === 'ready' ? 'ready' : state === 'offline' || state === 'engine' ? 'error' : 'waiting';
  $('sideProfile').classList.toggle('cloud-model', home && !issue);
  $('sideProfile').textContent =
    reselect ? 'Vibdle API · 제공사 다시 선택' : home
      ? (issue?.[2] || (keyRefused() ? 'API 키 확인 필요' : modelLabel(model)))
      : issue?.[2] || (state === 'manual' ? '직접 입력 · 미확인' : '사내 AI 연결됨');
  // Small screens drop the provider name first.
  if (home && !reselect) $('sideProfile').prepend(element('span', profile + ' · ', 'provider-name'));
  $('connection').title = issue?.[1] || modelLabel(model);
  $('connection').disabled = state === 'checking';
  $('profileDetail').textContent = profileNames[status?.profile] || 'Vibdle';
  $('shell').classList.toggle('technical', showTechnical);
  $('mode').textContent = usingModelMode() ? '모델 설정 따름' : labels[mode];
  $('footProfile').textContent = home ? '외부 전송 · 과금 가능' : '대화 · ' + $('conversationState').textContent;
  $('footNote').textContent =
    harnessError ||
    (harnessBusy
      ? '모델 설정 확인 중…'
      : issue
        ? issue[2]
        : usingModelMode()
          ? '배정된 모델의 저장 모드로 실행해요'
          : mode === 'agents'
            ? '한 줄에 작업 하나 · Ctrl/⌘ + Enter로 보내기'
            : mode === 'deep'
              ? '같은 AI가 원문과 다시 대조해요'
              : mode === 'chat'
                ? '연결된 도구를 실행하지 않아요'
                : '필요하면 업무를 나누고 도구를 사용해요');
  $('prompt').placeholder =
    mode === 'agents'
      ? '한 줄에 작업 하나를 입력하세요'
      : welcome.hidden
        ? '더 필요한 내용이나 수정할 점을 적어 주세요.'
        : '자료를 붙여 넣거나 할 일을 적어 주세요.';
  $('send').disabled =
    !live ||
    confirming ||
    fileBusy ||
    harnessBusy ||
    !status ||
    reselect ||
    state === 'checking' ||
    !$('prompt').value.trim() ||
    Boolean(operation) ||
    keyUpdating ||
    ['engine', 'offline', 'changed'].includes(state);
  const sendText = reselect ? '제공사 다시 선택' : state === 'choose' ? '모델 선택' :
    state === 'key' ? 'API 키 설정' : state === 'connect' ? 'API 연결 확인' : '보내기';
  $('send').title = operation ? '요청 처리 중' : sendText;
  $('send').setAttribute('aria-label', sendText);
  const bar = $('runBar');
  const barHeld = bar.contains(document.activeElement);
  bar.replaceChildren();
  bar.hidden = true;
  if (operation?.chat) {
    bar.hidden = false;
    if (activeId !== operation.chat.id)
      bar.append(action('다른 대화에서 답변 작성 중 · 열기', 'recent', 'ArrowRight', { id: operation.chat.id }));
    else
      bar.append(
        element(
          'span',
          (operation.received && operation.type !== 'meaning' ? '답변을 다 썼어요. 다음 선택지를 준비하고 있어요.' : operation.stage) ||
            (operation.type === 'meaning'
              ? '선택한 내용을 확인하고 있어요'
              : operation.type === 'choices'
                ? 'AI가 맞춤 선택지를 준비하고 있어요'
                : operation.type === 'continue'
                  ? '답변을 이어 쓰고 있어요'
                  : '답변을 준비하고 있어요')
        )
      );
    const stop = localButton(operation.stopping ? '중단 요청 중' : operation.received ? '선택지 건너뛰기' : '중단', stopRequest, 'Square', 'push');
    stop.disabled = !!operation.stopping;
    bar.append(stop);
  } else if (issue && state !== 'checking' && welcome.hidden) {
    bar.hidden = false;
    bar.append(element('span', issue[0]), localButton('확인하기', connectionAction, 'ArrowRight'));
    if (state === 'offline' || state === 'engine') bar.append(action('다시 확인', 'reconnect', 'RefreshCw'));
    if (state === 'engine' && $('prompt').value.trim()) bar.append(copyDraftButton());
  }
  // Each progress step repaints the bar. Keep the keyboard on it.
  if (barHeld) (bar.querySelector('.push:not(:disabled)') || bar.querySelector('button:not(:disabled)'))?.focus();
}

function startOperation(type, chat, entry, id = crypto.randomUUID()) {
  operation = { type, chat, entry, id, controller: new AbortController() };
}

async function stopRequest() {
  const op = operation;
  if (!op?.controller || op.stopping) return;
  op.stopping = true;
  renderControls();
  let stopped = false;
  try {
    for (let i = 0; i < 3 && operation === op && !stopped; i++) {
      stopped = (await request('cancel', JSON.stringify({ id: op.id }))).cancelled;
      if (!stopped) await new Promise((r) => setTimeout(r, 100));
    }
  } catch {
    /* The inference server may still be running. */
  }
  if (op !== operation) return;
  op.stopMessage = stopped
    ? '중단했어요. 이미 보낸 요청은 서버에서 마무리될 수 있으며 실행된 도구는 취소되지 않아요.'
    : '화면에서 대기를 멈췄어요. 서버 중단 여부를 확인할 수 없으니 재실행 전에 결과를 확인하세요.';
  op.controller.abort();
}

function confirmExternal(body, files = [], force = false) {
  if (status?.profile !== 'openrouter') return true;
  const payload = JSON.parse(body);
  const revision = status.keyRevision;
  const scope = JSON.stringify([revision, status.provider, payload.model]);
  if (!force && activeId && externalKey?.scope === scope && externalKey.chat === activeId && !files.length && !payload.tasks) return true;
  const chatId = activeId;
  const selected = model;
  const label = files.length ? '첨부 자료와 함께 외부로 보내기' : cloudTarget() + ' 보내기';
  const question = element('details');
  question.append(element('summary', payload.tasks ? '작업 내용 확인' : '보낼 질문 확인'),
    element('pre', payload.tasks ? payload.tasks.join('\n') : payload.prompt));
  const details = element('details');
  details.append(element('summary', '추가 요청과 전송 범위'),
    element('p', '선택한 업무 지침과 도구 결과가 포함될 수 있어요. 작업 분할, 검토, 교정, 이어 쓰기, 반복 답변 보완은 추가 요청을 사용해요.'));
  if (payload.guidance) details.append(element('p',
    '완료 조건과 편집 범위 확인은 각각 최대 1회, 선택지 생성과 검증은 각각 최대 2회예요. 요청, 선택 내용과 답변 일부를 사용하고 원본 파일은 다시 보내지 않아요.'));
  const pairs = (payload.history?.length || 0) / 2;
  return askBeforeSend(
    label,
    [
      element('strong', cloudName() + ' · ' + payload.model),
      (payload.tasks ? '분할 작업 ' + payload.tasks.length + '건' : '이번 질문') + ' · 이전 대화 ' + pairs + '쌍',
      files.length ? '첨부 ' + files.length + '개 · ' + files.map((f) => f.name).join(', ') : '첨부 없음',
      element('strong', payload.tasks ? '작업마다 한 번씩, 최소 ' + payload.tasks.length + '회 요청해요.'
        : payload.guidance ? '질문 한 번에 보통 5회쯤 요청해요. 답변 외에 조건 확인과 선택지 준비가 포함돼요.'
          : payload.mode === 'chat' ? '보통 1회 요청해요. 언어 교정이나 이어 쓰기가 필요하면 늘어나요.' : '작업을 나누거나 검토하면 여러 번 요청해요.'),
      '요청할 때마다 비용이 발생할 수 있어요. 공개 자료만 사용하세요.',
      question,
      details,
      '이 대화에서 같은 모델로 일반 질문을 이어가면 이전 대화 최대 8쌍과 함께 바로 보내요. 파일을 첨부하거나 이전 답변을 고칠 때, 선택지를 누를 때는 다시 확인해요.',
    ],
    '확인하고 보내기'
  ).then((ok) => {
    if (!ok || status?.keyRevision !== revision || model !== selected || activeId !== chatId) return false;
    return { scope };
  });
}

function askBeforeSend(title, paragraphs, accept, danger = false) {
  const dialog = element('dialog', undefined, 'ext-confirm');
  const bar = element('div', undefined, 'ext-bar');
  const decline = localButton('취소', () => dialog.close('cancel'));
  bar.append(
    decline,
    localButton(accept, () => dialog.close('allow'), danger ? 'Trash2' : 'Check', (danger ? 'danger' : 'primary') + ' push')
  );
  dialog.setAttribute('aria-label', title);
  dialog.append(element('h3', title), ...paragraphs.filter(Boolean).map((t) => t instanceof Node ? t : element('p', t)), bar);
  document.body.append(dialog);
  // One Escape may otherwise close the dialog underneath too.
  dialog.onkeydown = (event) => {
    if (event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    dialog.close('cancel');
  };
  return new Promise((resolve) => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'allow');
    };
    dialog.showModal();
    decline.focus();
  });
}

async function showTemplates() {
  const pane = element('div', undefined, 'library');
  openDialog('업무 양식', [pane]);
  pane.append(
    element('p', '양식을 선택하면 작성 중인 내용 앞에 질문이 추가돼요. 보내기 전에 자유롭게 고칠 수 있어요.')
  );
  for (const [label, glyph, text] of starterTasks) pane.append(localButton(label, () => useTemplate(text), glyph));
  pane.append(element('h3', '내 양식'));
  try {
    const data = await request('templates');
    const save = async (items) => {
      await request('templates', JSON.stringify({ revision: data.revision, items }));
      if (pane.isConnected) await showTemplates();
    };
    const edit = (idx) => {
      const item = data.items[idx];
      const form = element('form', undefined, 'ext-form ext');
      const name = element('input'),
        body = element('textarea');
      Object.assign(name, {
        maxLength: 60,
        required: true,
        value: item?.name || '',
        placeholder: '예시 · 주간 실적 보고',
      });
      Object.assign(body, {
        rows: 7,
        required: true,
        value: item?.prompt || '',
        placeholder: '자주 쓰는 지시문을 입력하세요.',
      });
      const error = element('p', '', 'inline-error');
      error.setAttribute('role', 'alert');
      const l1 = element('label', '양식 이름'),
        l2 = element('label', '요청문');
      l1.append(name);
      l2.append(body);
      form.append(
        l1,
        l2,
        element('p', '이 기기의 현재 연결 프로필에 계속 저장돼요. 개인정보나 비밀 키를 넣지 마세요.'),
        error,
        action('양식 저장', null, 'Check', { type: 'submit', className: 'primary' }),
        localButton('돌아가기', async () => { if (await leaveForm()) void showTemplates(); })
      );
      form.onsubmit = async (ev) => {
        ev.preventDefault();
        const items = data.items.slice();
        items[idx] = { name: name.value.trim(), prompt: body.value.trim() };
        try {
          await save(items);
        } catch (e) {
          error.textContent = e.message;
        }
      };
      pane.replaceChildren(form);
      guardForm(form);
      name.focus();
    };
    data.items.forEach((item, idx) => {
      const row = element('div', undefined, 'ext-bar');
      row.append(
        localButton(item.name, () => useTemplate(item.prompt + '\n\n'), 'FileText'),
        named('편집', item.name, () => edit(idx)),
        named('삭제', item.name, async () => {
          if (!(await askBeforeSend('양식을 삭제할까요?', ['‘' + item.name + '’ 양식을 지워요. 되돌릴 수 없어요.'], '삭제', true))) return;
          try {
            await save(data.items.filter((_, i) => i !== idx));
          } catch (e) {
            pane.append(element('p', e.message, 'inline-error'));
          }
        })
      );
      pane.append(row);
    });
    pane.append(localButton('새 양식 만들기', () => edit(data.items.length), 'Plus'));
  } catch (e) {
    pane.append(element('p', e.message, 'inline-error'));
  }
}

async function showTools() {
  const pane = element('div');
  openDialog('업무 도구', [pane]);
  pane.append(
    element('p', '알아서 처리할 때 필요한 도구를 골라 써요. 원하는 도구를 선택하면 이번 질문에 지정할 수 있어요.')
  );
  const list = element('div');
  pane.append(list, action('도구 및 스킬 관리', 'extensions', 'Settings'));
  try {
    const data = await request('extensions');
    for (const [prefix, items] of [
      ['$', data.skills],
      ['@', data.tools],
    ])
      for (const item of items) {
        const name = { brief: '보고서 작성', 'stats.summary': '숫자 계산' }[item.id] || item.description || item.id;
        const button = localButton(
          name,
          () => selectTool(prefix + item.id, name),
          prefix === '@' ? 'Workflow' : 'BookOpen'
        );
        list.append(
          button,
          element(
            'p',
            (item.confirm ? '실행 전 승인 · ' : '') + (name === item.description ? item.id : item.description),
            'option-detail'
          )
        );
      }
    for (const warning of data.warnings) list.append(element('p', warning, 'inline-error'));
  } catch (e) {
    list.append(element('p', e.message, 'inline-error'));
  }
}

async function refreshServers(revision) {
  acceptLocalRevision(revision);
  syncLoadPanel(true);
  catalog = [];
  catalogLoaded = false;
  catalogError = '';
  modelLimits.clear();
  setModel('');
  await loadModels(true);
  if (!model) restoreHarness();
  await harnessIO;
}

async function showQuickConnect() {
  if (showTechnical) return showServers();
  if (status?.profile !== 'local') return;
  const form = element('form', undefined, 'ext-form ext');
  const notice = element('p', '현재 주소를 확인하고 있어요.');
  notice.setAttribute('role', 'status');
  notice.id = 'quickNotice';
  const manage = action('서버 관리', 'servers', 'Settings');
  form.append(notice, manage);
  openDialog('사내 AI 연결', [form]);
  try {
    const data = await request('servers');
    if (!form.isConnected) return;
    // Never replace a managed pool with a single connection.
    if (data.settingsError || data.servers.length !== 1) return showServers();
    const current = data.servers[0];
    const spec = current.server;
    const url = element('input');
    Object.assign(url, {
      type: 'url',
      id: 'quickUrl',
      required: true,
      spellcheck: false,
      autocomplete: 'off',
      value: spec.url,
      placeholder: 'https://10.0.0.10:8000/v1',
    });
    const key = element('input');
    Object.assign(key, {
      type: 'password',
      spellcheck: false,
      autocomplete: 'off',
      placeholder: current.hasKey ? '입력한 키 유지' : spec.requiresKey ? '다시 입력해 주세요' : '필요한 경우에만 입력',
    });
    url.setAttribute('aria-describedby', notice.id);
    url.oninput = () => {
      url.removeAttribute('aria-invalid');
      key.value = '';
      key.placeholder = '필요한 경우에만 입력';
      notice.textContent = '';
    };
    const name = element('label', '서버 주소'),
      secret = element('label', 'API 키');
    name.append(url);
    secret.append(key);
    notice.textContent = current.online ? '현재 주소에 연결됐어요.' : '아직 연결된 서버가 없어요. 주소를 입력하고 연결을 확인하세요.';
    const connect = action('연결 확인 후 저장', null, 'Check', { type: 'submit', className: 'primary' });
    form.replaceChildren(
      element('p', '담당자에게 받은 주소를 /v1까지 입력하세요. API 키는 앱을 종료할 때까지만 보관해요.'),
      element('p', transportNotice),
      element('p', storageNotice),
      name,
      secret,
      notice,
      connect,
      manage
    );
    url.focus();
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (connect.disabled) return;
      if (operation || harnessBusy) {
        notice.textContent = '진행 중인 요청이 끝난 뒤 다시 시도하세요.';
        return;
      }
      const address = url.value.trim().replace(/\/+$/, '');
      const server = address === spec.url ? { ...spec } : { name: spec.name, url: address };
      if (key.value.trim()) server.key = key.value.trim();
      const send = (test) => request('servers', JSON.stringify({ servers: [server], test, keyRevision: data.keyRevision }));
      let failed = false;
      url.removeAttribute('aria-invalid');
      notice.className = '';
      notice.textContent = '연결 확인 중…';
      connect.disabled = url.disabled = key.disabled = manage.disabled = true;
      try {
        const checked = (await send(true)).servers[0];
        if (!form.isConnected) return;
        if (!checked?.online)
          throw Error('저장하지 않았어요. ' + (checked?.error || '서버 주소와 사내망 접속을 확인하세요.'));
        if (!checked.models?.length)
          throw Error('서버는 찾았지만 사용할 모델이 없어 저장하지 않았어요. 서버에 모델이 실행 중인지 담당자에게 확인하세요.');
        if (operation || harnessBusy) throw Error('진행 중인 요청이 끝난 뒤 다시 시도하세요.');
        await refreshServers((await send(false)).keyRevision);
        if (!form.isConnected) return;
        if (connectionState() === 'choose') return showModels();
        if (connectionState() !== 'ready') throw Error('주소를 저장했지만 연결이 끊겼어요. 다시 확인해 주세요.');
        closeDialog();
        if (narrowLeft.matches) layout();
        notifyUser('사내 AI에 연결했어요.');
        $('prompt').focus();
      } catch (e) {
        notice.className = 'inline-error';
        notice.textContent = e.message;
        failed = true;
      } finally {
        connect.disabled = url.disabled = key.disabled = manage.disabled = false;
        if (failed && form.isConnected) {
          url.setAttribute('aria-invalid', 'true');
          url.focus();
        }
      }
    };
  } catch (e) {
    notice.className = 'inline-error';
    notice.textContent = e.message;
  }
}
