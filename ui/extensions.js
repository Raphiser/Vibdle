'use strict';

const extNames = { mcp: 'MCP 서버', skill: '스킬', rest: 'REST API' };
const extIcons = { mcp: 'Plug', skill: 'BookOpen', rest: 'Network' };
const extModes = { auto: '자동 선택', manual: '직접 지정 전용', off: '사용 중지' };
const manage = (data) => request('extensions/manage', data && JSON.stringify(data));

function extButton(text, click, glyph, style = '') {
  const button = action(text, null, glyph, { className: style });
  button.onclick = click;
  return button;
}
function extSelect(options, value, title) {
  const input = element('select');
  input.setAttribute('aria-label', title);
  for (const [key, label] of Object.entries(options)) input.add(new Option(label, key));
  input.value = value;
  return input;
}

function pickExtension(tag) {
  const input = $('prompt');
  if (!input.value.split(/\s+/).includes(tag)) input.value = tag + ' ' + input.value;
  if (!isWork(mode)) mode = 'work';
  input.dispatchEvent(new Event('input'));
  renderControls();
  closeDialog();
  if (narrowLeft.matches) layout(true, true);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

async function extensions(filter = 'all', notice = '') {
  const pane = element('div', undefined, 'ext');
  const toolbar = element('div', undefined, 'ext-bar');
  const feedback = element('p', notice, 'ext-feedback');
  feedback.setAttribute('role', 'status');
  const list = element('div', undefined, 'ext-list');
  const search = element('input');
  search.type = 'search';
  search.placeholder = '이름이나 용도로 검색';
  search.setAttribute('aria-label', '도구 및 스킬 검색');
  const tabs = element('div', undefined, 'ext-bar ext-tabs');
  const info = element('p', '자동·심층 검증 모드에서는 요청에 맞는 항목을 알아서 사용합니다. 이번 요청에 꼭 쓰려면 이름을 누르세요.');
  const controls = element('div', undefined, 'ext-bar');
  controls.append(search, extButton('새로고침', () => extensions(filter), 'RefreshCw'));
  toolbar.append(element('span', profileNames[status?.profile] || 'Vibdle', 'ext-badge'), element('span', '이 프로필에만 저장', 'ext-note'));
  pane.append(toolbar, info);
  if (status?.profile === 'openrouter') pane.append(element('p', cloudTarget() + ' 설명, 입력 형식, 선택한 스킬 본문과 도구 결과가 전송될 수 있습니다. 폐쇄망 내부 자료는 등록하지 마세요.', 'inline-error'));
  pane.append(tabs, controls, feedback, list);
  openDialog('도구 및 스킬 관리', [pane], true);
  modal.scrollTop = 0;
  try {
    const store = await manage();
    if (!pane.isConnected) return;
    const entries = Object.values(store.entries);
    let catalog = { tools: [], skills: [] };
    const edit = (kind, item) => extensionForm(kind, item, store.revision, filter);
    toolbar.append(extButton('추가', () => {
      const chooser = element('div', undefined, 'ext');
      for (const [key, label] of Object.entries(extNames)) {
        chooser.append(extButton(label, () => edit(key), extIcons[key]),
          element('p', { mcp: '실행 파일 또는 원격 MCP 주소로 연결하고 도구를 선택합니다.',
            skill: '직접 작성하거나 SKILL.md 파일 또는 API에서 가져옵니다.',
            rest: 'HTTP 주소, 인증 방식, 입력 항목을 설정합니다.' }[key]));
      }
      chooser.append(extButton('목록으로', () => extensions(filter)));
      openDialog('도구 및 스킬 추가', [chooser]);
    }, 'Plus', 'primary push'));
    async function update(data) {
      try {
        await manage({ ...data, revision: store.revision });
        if (pane.isConnected) await extensions(filter, '변경사항을 저장했습니다.');
      } catch (error) {
        feedback.textContent = error.message;
        feedback.className = 'inline-error';
        draw();
      }
    }
    function draw() {
      const held = tabs.contains(document.activeElement);
      tabs.replaceChildren();
      list.replaceChildren();
      for (const [key, text] of Object.entries({ all: '전체', ...extNames })) {
        const tab = extButton(text, () => { filter = key; draw(); });
        if (key === filter) tab.setAttribute('aria-current', 'true');
        tabs.append(tab);
        if (held && key === filter) tab.focus();
      }
      const rows = entries.map((e) => {
        const tool = e.kind === 'skill' ? catalog.skills.find(t => t.id === e.id) : null;
        const items = e.kind === 'skill' ? (tool ? [tool] : []) : catalog.tools.filter(t =>
          e.kind === 'mcp' ? t.id.startsWith(e.id + '.') : t.id === 'rest.' + e.id);
        const detail = e.kind === 'rest' ? e.method + ' · ' + e.description :
          e.kind === 'skill' ? tool?.description || e.skill?.description || 'SKILL.md' :
            (e.server.transport === 'http' ? 'Streamable HTTP' : 'stdio') + ' · 허용 도구 ' + e.allowedTools.length + '개';
        return { ...e, items, detail, managed: true };
      });
      const used = new Set(rows.flatMap(r => r.items));
      for (const item of [...catalog.skills, ...catalog.tools]) {
        if (used.has(item)) continue;
        rows.push({ kind: catalog.skills.includes(item) ? 'skill' : 'mcp', id: item.id, items: [item],
          detail: item.description, mode: item.manual ? 'manual' : 'auto' });
      }
      if (catalog.defaultSkill) rows.push({ ...catalog.defaultSkill, kind: 'skill', items: [], detail: catalog.defaultSkill.description, core: true });
      for (const row of rows) {
        if (filter !== 'all' && filter !== row.kind) continue;
        if (![row.id, row.detail, ...row.items.flatMap(t => [t.id, t.description])].join(' ').toLowerCase().includes(search.value.trim().toLowerCase())) continue;
        const card = element('section', undefined, 'ext-card');
        const top = element('div', undefined, 'ext-bar');
        const badge = element('span', extNames[row.kind], 'ext-badge');
        const origin = row.managed ? '' : ['brief', 'stats.summary', 'vibdle-core'].includes(row.id) ? '내장' : '파일 등록';
        top.append(badge, element('strong', row.id), element('span', origin, 'ext-note'));
        if (row.managed) {
          const select = extSelect(extModes, row.mode, row.id + ' 선택 방식');
          select.className = 'push';
          select.onchange = () => { select.disabled = true; update({ action: 'mode', id: row.id, mode: select.value }); };
          top.append(select, named('편집', row.id, () => edit(row.kind, row), 'SquarePen'),
            named('삭제', row.id, async () => {
              if (await askBeforeSend('등록을 삭제할까요?', [row.id + ' 등록을 지워요. 다시 쓰려면 새로 등록해야 해요.'], '삭제', true)) update({ action: 'remove', id: row.id });
            }, 'Trash2', 'ext-delete'));
        } else top.append(element('span', row.core ? '항상 적용' : extModes[row.mode], 'push ext-note'));
        card.append(top, element('p', row.detail));
        const picks = element('div', undefined, 'ext-bar ext-picks');
        for (const item of row.items) {
          const tag = (row.kind === 'skill' ? '$' : '@') + item.id;
          const pick = extButton(tag, () => pickExtension(tag), extIcons[row.kind]);
          pick.title = item.description + ' · 채팅에 지정';
          picks.append(pick);
          if (item.confirm) picks.append(element('span', '실행 전 승인', 'ext-note'));
        }
        if (!row.items.length && !row.core) picks.append(element('span', row.mode === 'off' ? '사용 중지됨' : catalog.pending ? '연결 확인 중…' : '사용 가능한 항목 없음', 'ext-note'));
        card.append(picks);
        list.append(card);
      }
      if (!list.childElementCount) list.append(element('p', catalog.pending ? '목록을 확인하고 있습니다…' : '표시할 항목이 없습니다. 추가 버튼으로 등록하세요.'));
    }
    search.oninput = draw;
    catalog.pending = true;
    draw();
    try {
      catalog = await request('extensions');
      for (const warning of catalog.warnings) feedback.after(element('p', warning, 'inline-error'));
      pane.append(element('p', '기존 파일 등록 경로 · ' + catalog.directory, 'ext-note'));
    } catch (error) {
      catalog.pending = false;
      feedback.after(element('p', error.message, 'inline-error'));
    }
    draw();
  } catch (error) {
    feedback.textContent = error.message;
    feedback.className = 'inline-error';
  }
}

function extensionForm(kind, old, revision, filter) {
  const form = element('form', undefined, 'ext ext-form');
  const statusLine = element('p', '', 'ext-feedback');
  statusLine.setAttribute('role', 'status');
  function note(text, parent = form) { parent.append(element('p', text, 'ext-note')); }
  function field(title, value = '', placeholder = '', type = 'text', parent = form) {
    const input = element(type === 'area' ? 'textarea' : 'input');
    if (type !== 'area') input.type = type;
    input.placeholder = placeholder;
    input.value = value;
    input.autocomplete = 'off';
    input.spellcheck = false;
    return labeled(title, input, parent);
  }
  function labeled(title, input, parent = form) {
    const label = element('label', title);
    label.append(input);
    parent.append(label);
    return input;
  }
  function endpointFields(parent, ep) {
    const url = field('서버 URL', ep?.url, 'https://example.com/api', 'text', parent);
    const auth = labeled('인증', extSelect({ none: '인증 없음', bearer: 'Bearer Token', key: 'X-API-Key' },
      ep?.keyEnv ? ep.apiKey ? 'key' : 'bearer' : 'none', '인증'), parent);
    const key = field('키를 보관한 환경 변수 이름', ep?.keyEnv, 'VIBDLE_TOOL_API_KEY', 'text', parent);
    auth.onchange = () => { key.parentNode.hidden = auth.value === 'none'; };
    auth.onchange();
    note('주소에 쿼리나 비밀 값을 넣지 마세요. 인증은 VIBDLE_TOOL_로 시작하는 환경 변수에서 읽습니다.', parent);
    note(transportNotice, parent);
    const get = () => {
      if (auth.value !== 'none' && !key.value.trim()) throw new Error('인증 환경 변수 이름을 입력하세요.');
      return { url: url.value.trim(), keyEnv: auth.value === 'none' ? '' : key.value.trim(), apiKey: auth.value === 'key' };
    };
    get.url = url;
    get.reset = () => { key.value = ''; auth.value = 'none'; auth.onchange(); };
    return get;
  }
  function feedback(message, bad = false) {
    statusLine.className = bad ? 'inline-error' : 'ext-feedback';
    statusLine.textContent = message;
    statusLine.scrollIntoView({ block: 'nearest' });
  }
  async function attempt(fn) {
    if (form.dataset.busy) return;
    form.dataset.busy = 'yes';
    const buttons = form.querySelectorAll('button:enabled, input:enabled, select:enabled, textarea:enabled');
    buttons.forEach(b => b.disabled = true);
    try { await fn(); } catch (err) { feedback(err.message, true); }
    finally { delete form.dataset.busy; buttons.forEach(b => b.disabled = false); }
  }
  const id = field('이름', old?.id, { skill: 'weekly', mcp: 'factory', rest: 'daily_counts' }[kind]);
  id.required = true;
  id.readOnly = Boolean(old);
  note('문자로 시작하고 문자, 숫자, 밑줄, 하이픈을 사용하세요.');
  const modeInput = labeled('선택 방식', extSelect(extModes, old?.mode || 'auto', '선택 방식'));
  let read;
  if (kind === 'skill') {
    if (old?.skill?.error) form.append(element('p', '이 스킬을 읽지 못해 원문을 그대로 보여 드려요. ' + old.skill.error, 'inline-error'));
    const description = field('어떤 요청에 사용할까요?', old?.skill.description, '예시 · 주간 생산량 보고서 작성');
    const body = field('스킬 지침', old?.skill.body, '정리할 순서와 기준을 적어 주세요.', 'area');
    body.rows = 7;
    const load = async data => {
      const skill = await manage(data);
      if (!old) id.value = skill.id;
      description.value = skill.description;
      body.value = skill.body;
      if (skill.manual && modeInput.value !== 'off') modeInput.value = 'manual';
      feedback('지침을 불러왔습니다. 내용을 확인한 뒤 저장하세요.');
    };
    const file = field('SKILL.md 불러오기', '', '', 'file');
    file.accept = '.md,text/markdown';
    file.onchange = () => attempt(async () => {
      if (!file.files.length) return;
      if (file.files[0].size > 65536) throw new Error('64 KiB 이하 파일을 선택하세요.');
      await load({ action: 'parse', source: await file.files[0].text() });
    });
    const remote = element('details');
    remote.append(element('summary', '스킬 API에서 가져오기'));
    const endpoint = endpointFields(remote);
    remote.append(extButton('가져오기', () => attempt(() => load({ action: 'import', endpoint: endpoint() })), 'Download'));
    form.append(remote);
    read = () => {
      if (!description.value.trim() || !body.value.trim()) throw new Error('설명과 지침을 입력하세요.');
      const source = ['---', 'name: ' + JSON.stringify(id.value.trim()), 'description: ' + JSON.stringify(description.value.trim()),
        '---', body.value.trim()].join('\n');
      return { source };
    };
  } else if (kind === 'mcp') {
    const transport = labeled('연결 방식', extSelect({ http: 'Streamable HTTP', stdio: '로컬 실행 파일 · stdio' }, old?.server.transport || 'http', '연결 방식'));
    const local = element('div'), remote = element('div');
    form.append(local, remote);
    const endpoint = endpointFields(remote, old?.server.endpoint);
    const command = field('실행 파일 절대 경로', old?.server.command, 'C:\\Tools\\mcp.exe', 'text', local);
    const args = field('실행 인수 · 한 줄에 하나씩', old?.server.args?.join('\n'), '--stdio', 'area', local);
    note('현재 사용자 권한으로 실행합니다. 신뢰하는 실행 파일만 등록하고 인수에 키를 넣지 마세요.', local);
    const server = () => transport.value === 'http' ? { transport: 'http', endpoint: endpoint() } :
      { transport: 'stdio', command: command.value.trim(), args: args.value.split(/\r?\n/).filter(Boolean) };
    transport.onchange = () => { local.hidden = transport.value !== 'stdio'; remote.hidden = !local.hidden; };
    transport.onchange();
    const allowed = field('허용할 도구 이름 · 쉼표로 구분', old?.allowedTools.join(', '), 'get_daily_counts');
    const tools = element('div', undefined, 'ext-choice');
    const names = () => [...new Set(allowed.value.split(',').map(s => s.trim()).filter(Boolean))];
    form.append(extButton('연결 테스트 및 도구 조회', () => attempt(async () => {
      const result = await manage({ action: 'discover', server: server() });
      tools.replaceChildren();
      for (const tool of result.tools) {
        const check = element('input');
        check.type = 'checkbox';
        check.checked = names().includes(tool.name);
        check.onchange = () => {
          const set = new Set(names());
          if (check.checked) set.add(tool.name); else set.delete(tool.name);
          allowed.value = [...set].join(', ');
        };
        labeled(tool.name + ' · ' + (tool.description || '설명 없음'), check, tools);
      }
      feedback('도구 ' + result.tools.length + '개를 찾았습니다. 허용할 도구만 선택하세요.');
    }), 'RefreshCw'), tools);
    const confirmCall = labeled('실행 권한', extSelect({ ask: '매번 승인', read: '조회 전용으로 신뢰 · 승인 생략' },
      old?.confirm === false ? 'read' : 'ask', '실행 권한'));
    read = () => ({ server: server(), allowedTools: names(), confirm: confirmCall.value === 'ask' });
  } else {
    const description = field('어떤 요청에 사용할까요?', old?.description, '예시 · 날짜별 생산량 조회');
    const method = labeled('HTTP 메서드', extSelect({ GET: 'GET', POST: 'POST', PUT: 'PUT', PATCH: 'PATCH', DELETE: 'DELETE' }, old?.method || 'GET', 'HTTP 메서드'));
    const endpoint = endpointFields(form, old?.endpoint);
    const confirmCall = labeled('실행 권한', extSelect({ ask: '매번 승인', read: '조회 전용 · 승인 생략' }, old?.confirm ? 'ask' : 'read', '실행 권한'));
    method.onchange = () => { confirmCall.disabled = method.value !== 'GET'; if (confirmCall.disabled) confirmCall.value = 'ask'; };
    method.onchange();
    const schema = field('입력 형식 · JSON Schema', JSON.stringify(old?.schema || { type: 'object', properties: {}, additionalProperties: false }, null, 2), '', 'area');
    schema.rows = 7;
    if (!old) {
      const importer = element('details');
      importer.append(element('summary', 'OpenAPI 명세에서 가져오기'));
      note('OpenAPI 3 JSON의 고정 경로 중 한 작업을 선택하세요. GET 쿼리와 JSON 요청 본문을 지원합니다.', importer);
      const file = field('OpenAPI JSON 파일', '', '', 'file', importer);
      file.accept = '.json,application/json';
      const options = element('div');
      importer.append(options);
      form.prepend(importer);
      file.onchange = () => attempt(async () => {
        options.replaceChildren();
        const spec = file.files[0];
        if (!spec) return;
        if (spec.size > 4194304) throw new Error('4 MiB 이하 명세를 선택하세요.');
        const doc = JSON.parse(await spec.text());
        const ops = openApiOperations(doc);
        if (!ops.length) throw new Error('가져올 수 있는 고정 경로가 없습니다. URL과 입력 형식을 직접 등록하세요.');
        const pick = extSelect(ops.map(op => op.method + ' ' + op.path), '0', '가져올 작업');
        labeled('가져올 작업', pick, options);
        options.append(extButton('선택한 작업 불러오기', () => {
          const op = ops[Number(pick.value)];
          id.value = op.id;
          description.value = op.description;
          method.value = op.method;
          method.onchange();
          schema.value = JSON.stringify(op.schema, null, 2);
          endpoint.url.value = op.url;
          endpoint.reset();
          importer.open = false;
          feedback('주소와 입력 형식을 확인하고 필요한 인증을 설정하세요.');
        }, 'Download'));
      });
    }
    note('입력이 없으면 그대로 두세요. GET은 쿼리, 그 외는 JSON 본문으로 전송합니다.');
    form.append(extButton('입력 예시 넣기', () => {
      schema.value = JSON.stringify({ type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD' } }, required: ['date'], additionalProperties: false }, null, 2);
    }), extButton('연결 테스트', () => attempt(async () => {
      const result = await manage({ action: 'test', endpoint: endpoint() });
      feedback('HEAD 응답 ' + result.status + ' · 실제 도구는 실행하지 않았습니다.', result.status >= 400);
    }), 'RefreshCw'));
    read = () => {
      let spec;
      try { spec = JSON.parse(schema.value); } catch { throw new Error('입력 형식이 올바른 JSON인지 확인하세요.'); }
      return { endpoint: endpoint(), method: method.value, schema: spec, description: description.value.trim(), confirm: confirmCall.value === 'ask' };
    };
  }
  const buttons = element('div', undefined, 'ext-bar');
  buttons.append(extButton('취소', async () => { if (await leaveForm()) extensions(filter); }), action('저장', null, 'Check', { type: 'submit', className: 'primary push' }));
  form.append(statusLine, buttons);
  form.onsubmit = event => {
    event.preventDefault();
    attempt(async () => {
      const entry = { kind, id: id.value.trim(), ...read(), mode: modeInput.value };
      await manage({ action: old ? 'edit' : 'add', revision, entry });
      if (form.isConnected) extensions(kind, entry.id + ' 저장 완료');
    });
  };
  openDialog(extNames[kind] + (old ? ' 편집' : ' 추가'), [form], true);
  guardForm(form);
  modal.scrollTop = 0;
}

async function approveTools(frame) {
  const dialog = element('dialog', undefined, 'ext-confirm');
  dialog.setAttribute('aria-label', '도구 실행 승인');
  const actions = element('div', undefined, 'ext-bar');
  const decline = extButton('취소', () => dialog.close('cancel'));
  actions.append(
    decline,
    extButton('이번 요청 승인', () => dialog.close('allow'), 'Check', 'primary push')
  );
  dialog.append(
    element('h3', '도구 실행 승인'),
    element('p', '아래 호출을 한 번씩 실행해요. 취소하거나 2분 안에 응답하지 않으면 전체 작업을 중단해요.')
  );
  dialog.append(element('strong', '승인할 작업 ' + frame.approval.length + '건'));
  for (const call of frame.approval) {
    const method = call.target?.split(' ')[0];
    const name = { GET: '조회', POST: '정보 전송', PUT: '교체', PATCH: '수정', DELETE: '삭제' }[method] || '도구 실행';
    const raw = element('details');
    raw.append(
      element('summary', '전체 입력값 확인'),
      element('pre', JSON.stringify(call.arguments, null, 2), 'mcp-result')
    );
    const values = Object.entries(call.arguments || {})
      .map(([k, v]) => k + ' · ' + (typeof v === 'object' ? JSON.stringify(v) : String(v)))
      .join('\n');
    dialog.append(
      element('h4', name + ' · ' + (call.description || call.tool)),
      element('p', '대상 · ' + (call.target || call.tool)),
      element('p', values.slice(0, 280) + (values.length > 280 ? '… 전체 입력값을 확인하세요.' : ''), 'message-text'),
      raw
    );
    if (!method || !call.description)
      dialog.append(element('p', '이 작업으로 무엇이 변경될지는 도구 제공자에게 확인하세요.'));
  }
  const left = element('p', '', 'ext-note');
  left.setAttribute('role', 'status');
  // Screen readers get the 30-second warning, not every tick.
  const clock = element('p', '', 'ext-note');
  const title = document.title;
  const maxExtensions = 10;
  let timers = [], ticking = 0, ends = 0;
  let extensions = 0;
  function arm() {
    timers.forEach(clearTimeout);
    left.textContent = '';
    ends = Date.now() + 118000;
    tick();
    timers = [
      setTimeout(() => (left.textContent = '30초 뒤에 창이 닫혀요. ' + (extensions < maxExtensions
        ? '더 살펴보려면 시간 연장을 누르세요.' : '더 연장할 수 없으니 지금 승인하거나 취소하세요.')), 88000),
      setTimeout(() => dialog.close('timeout'), 118000),
    ];
  }
  function tick() {
    const seconds = Math.max(0, Math.ceil((ends - Date.now()) / 1000));
    clock.textContent = '남은 시간 ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  }
  const more = extButton('시간 연장', async () => {
    more.disabled = true;
    try {
      await request('extensions/approval', JSON.stringify({ id: frame.approvalId, allow: false, extend: true }));
      extensions++;
      arm();
      left.textContent = '2분 더 기다릴게요.';
    } catch (e) {
      left.textContent = e.message;
    }
    more.disabled = extensions >= maxExtensions;
    if (more.disabled) decline.focus();
    else more.focus();
  });
  decline.after(more);
  dialog.append(clock, left, actions);
  document.body.append(dialog);
  const allow = await new Promise((resolve) => {
    arm();
    ticking = setInterval(tick, 1000);
    document.title = '승인 필요 · Vibdle';
    dialog.onclose = () => {
      timers.forEach(clearTimeout);
      clearInterval(ticking);
      document.title = title;
      if (dialog.returnValue === 'timeout' && operation)
        operation.stopMessage = '2분 동안 응답이 없어 도구를 실행하지 않았어요. 다시 요청하면 승인창이 다시 열려요.';
      resolve(dialog.returnValue === 'allow');
    };
    dialog.showModal();
    decline.focus();
  });
  dialog.remove();
  await request('extensions/approval', JSON.stringify({ id: frame.approvalId, allow }));
}

// Import one operation at a time. Only the reviewed fields are persisted.
// Never resolve external references or contact servers while parsing a file.
function openApiOperations(doc) {
  if (!/^3\./.test(doc?.openapi)) throw new Error('OpenAPI 3 JSON 명세를 선택하세요.');
  const ops = [];
  for (const [path, item] of Object.entries(doc.paths || {})) {
    if (!/^\/(?!\/)/.test(path) || /[{}?#\\]/.test(path) || !item) continue;
    for (const key of ['get', 'post', 'put', 'patch', 'delete']) {
      const op = item[key];
      if (!op || op.$ref) continue;
      const params = [...(item.parameters || []), ...(op.parameters || [])];
      let schema = { type: 'object', properties: {}, additionalProperties: false };
      if (key === 'get') {
        if (op.requestBody || params.some(p => p.in !== 'query' || !p.name || !['integer','number','boolean','string'].includes(p.schema?.type))) continue;
        schema.properties = Object.fromEntries(params.map(p => [p.name, { ...p.schema, description: p.description || p.schema.description }]));
        schema.required = [...new Set(params.filter(p => p.required).map(p => p.name))];
      } else {
        if (params.length) continue;
        if (op.requestBody) {
          let input = op.requestBody.content?.['application/json']?.schema;
          if (/^#\/components\/schemas\/[\w.-]+$/.test(input?.$ref)) input = doc.components?.schemas?.[input.$ref.split('/').pop()];
          if (!input?.properties || JSON.stringify(input).includes('"$ref"')) continue;
          schema = { ...input, type: 'object', additionalProperties: false };
        }
      }
      const base = (op.servers || item.servers || doc.servers)?.[0]?.url || '';
      ops.push({ path, method: key.toUpperCase(), schema,
        url: /^https?:\/\//i.test(base) && !/[{}?#]/.test(base) ? base.replace(/\/$/, '') + path : path,
        description: op.summary || op.description || '',
        id: (op.operationId || key + path).replace(/[^\p{L}\p{N}_-]/gu, '_') });
    }
  }
  return ops;
}
