'use strict';

const cloudReselectMessage = '이전에 사용한 API 제공사는 더 이상 지원하지 않아요. 연결할 제공사를 다시 선택해 주세요.';
const cloudPolicies = {
  openrouter: ['https://openrouter.ai/terms', 'https://openrouter.ai/privacy'],
  openai: ['https://openai.com/policies/services-agreement/', 'https://openai.com/policies/privacy-policy/'],
  anthropic: ['https://www.anthropic.com/legal/commercial-terms', 'https://www.anthropic.com/legal/privacy'],
};

const cloudKeyPages = {
  openrouter: 'https://openrouter.ai/settings/keys',
  openai: 'https://platform.openai.com/api-keys',
  anthropic: 'https://platform.claude.com/settings/keys',
};

// A saved key, a remembered model or a change in another tab is never permission
// to contact a provider. This approval lives only in the current page.
let cloudAccess = null;
function cloudConnectionPending() {
  if (!status) return sessionProfile === 'openrouter';
  return status.profile === 'openrouter' &&
    (!cloudAccess || cloudAccess.provider !== status.provider || cloudAccess.keyRevision !== status.keyRevision);
}

function needsCloudProvider(info = status) {
  return info?.profile === 'openrouter' && info.provider === null;
}

// The server stores API selections across restarts. Keep tab storage as
// a fallback for existing sessions and for the Local profile.
function cloudName() {
  if (needsCloudProvider()) return '제공사 선택';
  return status?.providers?.find((entry) => entry.id === status.provider)?.name || 'OpenRouter';
}

function cloudTarget() {
  if (needsCloudProvider()) return '선택한 제공사로';
  return cloudName() + (status?.provider === 'anthropic' ? '으로' : '로');
}

function modelStorageKey(info) {
  const suffix = info.provider && info.provider !== 'openrouter' ? '.' + info.provider : '';
  return 'vibdle.model.' + info.profile + suffix;
}

function restoreSelectedModel(info) {
  // A retired selection must not inherit the default provider's tab storage.
  if (needsCloudProvider(info)) {
    model = manualModel = '';
    return;
  }
  const saved = info.lastModel;
  const stored = saved?.id ?? migrateModelId(getStorage('sessionStorage', modelStorageKey(info)));
  model = validModel(stored) ? stored : '';
  manualModel = saved?.manual ? model : '';
}

function rememberCloudModel(id) {
  if (!status?.provider || !id) return;
  const { provider, keyRevision } = status;
  const choice = { id, manual: manualModel === id };
  const body = JSON.stringify({ provider, keyRevision, model: choice });
  // Keep rapid selections ordered with the corresponding model settings.
  harnessIO = harnessIO.then(async () => {
    try {
      await request('selection', body);
      if (keyRevision === status?.keyRevision) status.lastModel = choice;
    } catch (error) {
      if (keyRevision === status?.keyRevision) notifyUser(error.message, true);
    }
  });
}

function resetCloudModel(info) {
  ++catalogRevision;
  catalog = [];
  modelLimits = new Map();
  catalogLoaded = catalogLoading = false;
  catalogError = manualModel = '';
  externalKey = null;
  restoreSelectedModel(info);
  restoreHarness();
  updateModelDialog();
}

function showKey() {
  if (status?.profile !== 'openrouter' || keyUpdating) return;
  if (operation || confirming || harnessBusy) {
    notifyUser('진행 중인 요청을 마친 뒤 API 연결을 변경해 주세요.');
    return;
  }
  let { providers, provider, keyRevision, keyStore } = status;
  let selected = providers.find((p) => p.id === provider);
  const form = element('form', undefined, 'cloud-form');
  const choices = element('div', undefined, 'cloud-choices');
  choices.setAttribute('role', 'group');
  choices.setAttribute('aria-label', 'API 제공사');
  const host = element('div', undefined, 'cloud-host');
  const disclosure = element('div', undefined, 'cloud-disclosure');
  const destination = element('div');
  const age = element('div', 'OpenRouter는 만 18세 이상만 이용할 수 있어요. 선택한 모델의 이용 조건도 확인하세요.');
  const links = ['이용약관', '개인정보처리방침'].map((text) => {
    const link = element('a', text);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  });
  disclosure.append(destination, age, links[0], ' · ', links[1]);
  const issue = element('p', '키가 없나요? 제공사에 로그인한 뒤 발급받으세요. ', 'cloud-note');
  const issuePage = element('a');
  issuePage.target = '_blank';
  issuePage.rel = 'noopener noreferrer';
  issue.append(issuePage);
  const label = element('label');
  label.htmlFor = 'apiKey';
  const input = element('input');
  Object.assign(input, {
    id: 'apiKey',
    type: 'password',
    autocomplete: 'off',
    spellcheck: false,
    maxLength: 1024,
  });
  const remember = element('input');
  Object.assign(remember, { id: 'rememberKey', type: 'checkbox', checked: Boolean(keyStore) });
  const option = element('label', undefined, 'cloud-remember');
  option.append(remember, element('span', keyStore ? keyStore + '에 저장' : ''));
  const note = element('p', undefined, 'cloud-note');
  const warning = element('p', undefined, 'inline-error');
  warning.textContent =
    '저장된 키를 확인하지 못했어요. 보안 저장소의 잠금과 접근 권한을 확인한 다음 비들을 다시 실행하세요.';
  const error = element('p', '', 'inline-error');
  error.setAttribute('role', 'alert');
  error.id = 'apiKeyError';
  input.setAttribute('aria-describedby', error.id);
  const save = action('API 키 적용 및 연결', null, 'Check', { className: 'primary', type: 'submit' });
  save.dataset.do = 'key-save';
  const browse = localButton('키 없이 공개 모델 목록 조회', () => {
    if (keyUpdating || selected?.id !== 'openrouter' || selected.configured || provider !== selected.id) return;
    if (status?.provider !== provider || status.keyRevision !== keyRevision) return showKey();
    cloudAccess = { provider, keyRevision };
    closeDialog();
    showModels();
  });
  const clear = localButton(
    '등록한 키 지우기',
    async () => {
      if (!selected) return;
      const target = selected;
      if (target.source === 'saved' &&
          !(await askBeforeSend('API 키를 지울까요?', [keyStore + '에서 ' + target.name + ' API 키를 지워요.'], '지우기', true)))
        return;
      if (selected !== target || !content.contains(form)) return;
      void apply('');
    },
    'Trash2',
    'cloud-clear'
  );

  const refused = () => rejectedKey === keyRevision && selected?.id === provider;
  function refresh() {
    for (const b of choices.children) {
      b.setAttribute('aria-pressed', String(b.value === selected?.id));
      b.disabled = keyUpdating;
      const entry = providers.find((p) => p.id === b.value);
      b.lastChild.className = entry.configured ? 'registered' : '';
      b.lastChild.textContent = entry.configured
        ? entry.id === provider && rejectedKey === keyRevision
          ? '키 확인 필요'
          : entry.id === provider && !cloudConnectionPending()
            ? '사용 중'
            : entry.source === 'saved'
              ? '저장됨'
              : '등록됨'
        : entry.id === 'openrouter' && provider === 'openrouter'
          ? '첫 실행 기본값'
          : '미등록';
    }
    age.hidden = selected?.id !== 'openrouter';
    issue.hidden = !selected || (selected.configured && !refused());
    host.hidden = note.hidden = disclosure.hidden = !selected;
    browse.hidden = provider !== 'openrouter' || selected?.id !== provider || selected.configured || !!input.value;
    browse.disabled = keyUpdating;
    if (!selected) {
      input.disabled = remember.disabled = clear.disabled = save.disabled = true;
      clear.hidden = option.hidden = warning.hidden = true;
      label.textContent = 'API 키';
      input.placeholder = '먼저 제공사를 선택하세요';
      return;
    }
    input.required = !selected.configured || refused();
    input.disabled = clear.disabled = keyUpdating;
    clear.hidden = !selected.configured;
    const useExisting = selected.configured && !input.value.trim();
    const connected = selected.id === provider && !cloudConnectionPending();
    save.disabled = keyUpdating || (useExisting && connected);
    save.lastChild.textContent = keyUpdating
      ? '적용 중…'
      : useExisting && !refused()
        ? connected
          ? '사용 중'
          : '연결하고 모델 조회'
        : 'API 키 적용 및 연결';
    input.placeholder = refused() ? '발급받은 키를 다시 입력하세요' : selected.configured ? '키를 변경할 때만 입력하세요' : selected.name + '에서 발급받은 키';
    label.textContent = selected.name + ' API 키';
    host.textContent = new URL(selected.base).hostname;
    const router = selected.id === 'openrouter';
    destination.textContent =
      '연결하면 ' + selected.name + '에 모델 목록을 요청해요. ' +
      (router ? '조회 시 IP 주소가 전달돼요. 키를 적용하면 맞는 키인지 OpenRouter에 한 번 확인해요. 요금은 없어요. 그 뒤에는 질문이나 진단을 요청할 때만 키를 보내요. ' : '조회 시 IP 주소와 API 키가 전달돼요. ') +
      '질문을 보내면 ' + (router ? 'OpenRouter와 모델 제공사가 ' : selected.name + '에서 ') +
      '질문·이전 대화·첨부 내용·도구 결과를 처리할 수 있고 비용이 발생할 수 있어요.';
    issuePage.href = cloudKeyPages[selected.id];
    issuePage.textContent = cloudKeyPages[selected.id].replace('https://', '');
    links.forEach((link, i) => { link.href = cloudPolicies[selected.id][i]; });
    warning.hidden = !selected.readFailed;
    option.hidden = !keyStore || selected.source === 'saved' || useExisting;
    remember.disabled = keyUpdating;
    if (selected.source === 'saved') {
      note.textContent = keyStore + '에 저장되어 있어요. 새 키를 적용하면 기존 키가 교체돼요. 앱 삭제 전 ‘등록한 키 지우기’로 삭제하세요.';
    } else if (useExisting) {
      note.textContent =
        selected.source === 'environment'
          ? selected.env + ' 환경 변수에서 불러왔어요. 여기서 지워도 환경 변수는 유지돼요.'
          : '이번 실행에서만 사용 중이에요. ‘등록한 키 지우기’로 삭제할 수 있어요.';
    } else if (keyStore && remember.checked) {
      note.textContent = '다음 실행부터 키를 불러와요. 앱 삭제 전 ‘등록한 키 지우기’로 삭제하세요.';
    } else {
      note.textContent = '이번 실행에서만 사용해요. ‘등록한 키 지우기’를 누르거나 앱을 종료하면 입력한 키가 지워져요.';
    }
  }

  for (const entry of providers) {
    const b = localButton(entry.name, () => {
      if (selected?.id !== entry.id) {
        input.value = '';
        remember.checked = Boolean(keyStore);
      }
      selected = providers.find((p) => p.id === entry.id);
      error.hidden = true;
      refresh();
      if (!selected.configured) input.focus();
    });
    b.value = entry.id;
    b.append(element('small'));
    choices.append(b);
  }

  async function apply(key) {
    if (!selected || keyUpdating || operation || confirming) return;
    const target = selected.name;
    keyUpdating = true;
    input.value = '';
    error.hidden = true;
    refresh();
    renderControls();
    try {
      const persist = key ? selected.source === 'saved' || remember.checked : undefined;
      const reuse = key === undefined && selected.id === provider;
      const data = reuse
        ? await request('status')
        : await request('key', JSON.stringify({ provider: selected.id, keyRevision, key, remember: persist }));
      if (key !== '' && (data.provider !== selected.id || (reuse && data.keyRevision !== keyRevision)))
        throw apiError('다른 창에서 API 연결이 바뀌었어요. 연결 관리를 다시 열어 주세요.');
      cloudAccess = key === '' ? null : { provider: selected.id, keyRevision: data.keyRevision };
      // A wrong key looks connected until the first question. Ask once, now.
      let limit = '';
      if (key) {
        try {
          const checked = await request('key/check', JSON.stringify({ keyRevision: data.keyRevision }));
          if (checked.limitReached) limit = '이 키의 사용 한도를 다 썼어요. 제공사에서 한도를 확인하세요.';
        } catch (failure) {
          if (failure.kind === 'auth') {
            rejectedKey = data.keyRevision;
            await loadStatus(data);
            // The refused key was stored by this window. Continue from its revision.
            if (status?.keyRevision === data.keyRevision) {
              ({ providers, provider, keyRevision, keyStore } = status);
              selected = providers.find((p) => p.id === selected.id);
            }
            throw apiError(target + '에서 이 키를 받아들이지 않았어요. 키를 끝까지 복사했는지, 폐기한 키가 아닌지 확인하세요.');
          }
          // A busy or unreachable check says nothing about the key itself.
        }
      }
      const current = content.contains(form);
      if (current) closeDialog();
      await loadStatus(data);
      if (current && data.keyConfigured && key !== '' && data.provider !== 'openrouter' && !model && !modal.open)
        showModels();
      if (data.selectionError) {
        notifyUser(data.selectionError, true);
      } else if (limit) {
        notifyUser(limit, true);
      } else if (key === '') {
        notifyUser(
          selected.name +
            (selected.source === 'saved'
              ? ' 키를 ' + keyStore + '에서 지웠어요.'
              : ' 키를 실행 중인 앱에서 지웠어요.')
        );
      } else if (persist && !modal.open) {
        notifyUser(selected.name + ' 키를 ' + keyStore + '에 저장했어요.');
      }
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
      await loadStatus();
    } finally {
      keyUpdating = false;
      refresh();
      input.toggleAttribute('aria-invalid', !error.hidden);
      if (!error.hidden) input.setAttribute('aria-invalid', 'true');
      if (content.contains(form) && focusLost()) input.focus();
      renderControls();
      renderMonitor();
    }
  }

  form.onsubmit = (event) => {
    event.preventDefault();
    if (!selected) return;
    const value = input.value.trim();
    if (value || selected.configured) void apply(value || undefined);
  };
  input.oninput = () => { input.removeAttribute('aria-invalid'); refresh(); };
  remember.onchange = refresh;
  error.hidden = true;
  refresh();
  form.append(
    element('p', selected ? '제공사를 선택하고 해당 서비스에서 발급받은 본인의 API 키를 사용하세요.' : cloudReselectMessage),
    choices,
    disclosure,
    label,
    host,
    input,
    issue,
    option,
    note,
    element('p', storageNotice, 'diagnostic-notice'),
    warning,
    error,
    save,
    browse,
    clear
  );
  openDialog('Vibdle API · 연결 관리', [form]);
  if (selected && !selected.configured) input.focus();
}
