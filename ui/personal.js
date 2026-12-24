'use strict';

// This separate composer never enters session.chats, drafts, task planning,
// attachments, model history or the general chat submit handler.
const personalAssistant = (() => {
  const { names, day, label, respond, search } = PersonalLanguage;
  const iconsByKind = { schedule: 'CalendarDays', diary: 'BookOpen', memo: 'FileText' };
  const read = async () => (await request('personal')).items;
  const write = (change) => request('personal', JSON.stringify(change));
  let busy = false,
    pending = null,
    previous = null;
  let preference = '';
  const historyPath = 'personal/conversations';
  let archive = null,
    active = null,
    note = '',
    latestReply = '';
  const editHistory = (change) => request(historyPath, JSON.stringify(change));
  let unreachable = false;
  const readOnly = () => !archive || !!archive.recovery;
  const readOnlyNotice = () => unreachable
    ? 'Vibdle이 꺼져 있어 기록을 불러오지 못했어요. 기록은 그대로 있어요. 앱을 다시 실행해 주세요.'
    : '대화 파일을 온전히 읽지 못해 개인 비서는 읽기 전용이에요. 백업을 복원한 뒤 새로고침하세요.';
  const shortTitle = (value) => Array.from(value.replace(/\s+/g, ' ').trim()).slice(0, 46).join('');
  // Unsent drafts stay in this tab, outside the serializable conversation objects.
  // A fresh Symbol keeps separate drafts for chats with no saved messages yet.
  const drafts = new Map();
  const unsaved = new Map();
  let draftKey = Symbol();

  async function switchThread(thread, initial = false, blankKey = Symbol()) {
    if (busy) return;
    busy = true;
    controls();
    try {
      if (initial) {
        archive = await request(historyPath);
        unreachable = false;
        thread = archive.chats.find((t) => t.chat.id === archive.activeId) || null;
      }
      const records = new Map(thread ? (await read()).map((item) => [item.id, item]) : []);
      if (!initial && !readOnly() && !unsaved.has(thread)) await editHistory({ op: 'select', id: thread?.chat.id ?? null });
      closeDialog();
      const input = $('personalPrompt');
      if (input.value) drafts.set(draftKey, input.value);
      active = thread;
      draftKey = thread?.chat.id ?? blankKey;
      input.value = drafts.get(draftKey) ?? '';
      drafts.delete(draftKey);
      const state = thread?.chat.preferences;
      previous = state?.previous ?? null;
      pending = state?.pending ?? null;
      $('personalMessages').replaceChildren();
      $('personalIntro').hidden = !!thread;
      $('personalToday').textContent = label(day(new Date()));
      $('personalNote').textContent = readOnly() ? note + ' · ' + readOnlyNotice() : note;
      for (const entry of thread?.chat.entries || []) {
        const block = reply(entry.reply, entry.prompt, false);
        const items = entry.records.map((id) => records.get(id)).filter(Boolean);
        appendItems(block, items);
        if (items.length < entry.records.length)
          block.append(element('p', '삭제된 기록이 있어요.', 'record-removed'));
        if (entry.suggest) suggestions(block, entry.suggest);
      }
      showSaveWarning();
      $('personalMessages').lastElementChild?.scrollIntoView({ block: 'start' });
    } catch (error) {
      closeDialog();
      if (!archive && error.engineOffline) unreachable = true;
      $('personalNote').textContent = unreachable && !archive ? readOnlyNotice() : error.message + (readOnly() ? ' ' + readOnlyNotice() : '');
    } finally {
      busy = false;
      controls();
      if (!initial) $('personalPrompt').focus();
    }
  }

  function showSaveWarning() {
    const log = $('personalMessages');
    log.querySelector('.personal-save-warning')?.remove();
    const failure = unsaved.get(active);
    if (!failure) return;
    const warning = element('div', undefined, 'personal-save-warning');
    warning.setAttribute('role', 'alert');
    const entry = active.chat.entries.at(-1);
    const saved = entry.reply.match(/^(일정|일기|메모)[을를] 이 기기에 저장/);
    warning.append(
      element('strong', (saved ? saved[1] + (saved[1] === '일정' ? '은' : '는') + ' 기록함에 저장됐어요. ' : '') + '대화는 이 탭에만 남아 있어요.'),
      element('p', failure.message),
      localButton(failure.httpStatus === 409 ? '최신 대화 확인' : '대화만 다시 저장', retryHistory, 'RefreshCw'),
      localButton('기록함에서 확인', library, 'BookOpen')
    );
    log.lastElementChild?.append(warning);
    warning.scrollIntoView({ block: 'nearest' });
  }

  // This path never repeats a record edit. A conflict requires viewing the saved
  // thread first, and the only available write is to a new conversation ID.
  async function retryHistory() {
    if (busy || !unsaved.has(active) || readOnly()) return;
    busy = true;
    controls();
    try {
      if (unsaved.get(active).httpStatus === 409) {
        const latest = (await request(historyPath)).chats.find(t => t.chat.id === active.chat.id);
        const accepted = await askBeforeSend('저장된 최신 대화', [
          ...(latest ? latest.chat.entries.flatMap(e => [e.prompt, e.reply]) : ['원래 대화가 삭제됐어요.']),
          '이 탭의 대화를 사본으로 저장해요. 기록함과 기존 대화는 변경하지 않아요.',
        ], '새 대화로 복사');
        if (!accepted) return;
        const original = active;
        archive.chats = archive.chats.filter(t => t !== original);
        if (latest) archive.chats.unshift(latest);
        unsaved.delete(original);
        active = { version: 0, chat: { ...original.chat, id: crypto.randomUUID(), title: shortTitle('사본 · ' + original.chat.title) } };
      }
      await persistHistory();
    } catch (error) {
      $('personalNote').textContent = error.message;
    } finally {
      busy = false;
      controls();
    }
  }

  async function persistHistory() {
    const { chat, version } = active;
    draftKey = chat.id;
    archive.chats = [active, ...archive.chats.filter(t => t !== active)];
    try {
      const result = await editHistory({ op: 'save', chat, version, activate: true });
      active.version = result.version;
      unsaved.delete(active);
      $('personalNote').textContent = note;
    } catch (error) {
      unsaved.set(active, error);
    }
    showSaveWarning();
  }

  async function remember(text, items, suggest) {
    if (readOnly()) return;
    if (!active) {
      active = { version: 0, chat: { id: crypto.randomUUID(), title: shortTitle(text), entries: [] } };
    }
    const { chat } = active;
    // Restore linked cards from the current record library, never replay the input as commands.
    chat.entries.push({
      kind: 'personal',
      prompt: text,
      reply: latestReply,
      records: items.map((item) => item.id),
      suggest,
    });
    chat.preferences = { pending, previous };
    if (unsaved.get(active)?.httpStatus === 409) return showSaveWarning();
    await persistHistory();
  }

  function historyList() {
    if (busy) return;
    if (!archive) return switchThread(null, true);
    const list = element('div', undefined, 'personal-list');
    function addRow(thread, key) {
      const row = element('div', undefined, 'personal-thread');
      const draft = drafts.get(key);
      const title = thread?.chat.title || shortTitle(draft) || '빈 초안';
      const open = localButton(
        (unsaved.has(thread) ? '미저장 · ' : '') + (draft ? '작성 중 · ' : '') + title,
        () => switchThread(thread, false, key),
        draft ? 'SquarePen' : 'MessageSquare'
      );
      if (thread && active === thread) open.setAttribute('aria-current', 'page');
      row.append(open);
      if (!thread || !readOnly())
        row.append(localButton('삭제', () => removeThread(thread, key, title), 'Trash2', 'history-remove'));
      list.append(row);
    }
    for (const key of drafts.keys()) if (typeof key === 'symbol') addRow(null, key);
    for (const thread of archive.chats) addRow(thread, thread.chat.id);
    if (!list.children.length) list.textContent = '아직 저장한 대화가 없어요.';
    openDialog('개인 비서 이전 대화', [
      element('p', '이 기기에 대화를 암호화 없이 보관해요. 대화를 삭제해도 기록함의 일정, 일기, 메모는 그대로 남아요.'),
      element('p', '보내지 않은 초안은 이 탭에서만 유지돼요. 새로고침하거나 탭을 닫으면 사라져요.'),
      list,
    ]);
  }

  function removeThread(thread, key, title) {
    const cancel = localButton('취소', historyList);
    const error = element('p', '', 'inline-error');
    error.setAttribute('role', 'alert');
    const confirm = localButton(
      thread ? '대화 삭제' : '초안 삭제',
      async () => {
        if (busy) return;
        busy = confirm.disabled = cancel.disabled = true;
        controls();
        try {
          if (thread) {
            if (thread.version) await editHistory({ op: 'delete', id: thread.chat.id, version: thread.version });
            unsaved.delete(thread);
            archive.chats = archive.chats.filter((t) => t !== thread);
          }
          drafts.delete(key);
          if (thread && active === thread) {
            active = pending = previous = null;
            draftKey = Symbol();
            $('personalMessages').replaceChildren();
            $('personalIntro').hidden = false;
            $('personalPrompt').value = '';
          }
          closeDialog();
        } catch (e) {
          error.textContent = e.message;
        } finally {
          busy = confirm.disabled = cancel.disabled = false;
          controls();
        }
      },
      'Trash2',
      'history-remove'
    );
    openDialog(thread ? '이 대화를 삭제할까요?' : '이 초안을 삭제할까요?', [
      element('strong', title),
      element(
        'p',
        thread
          ? '대화와 작성 중인 초안은 삭제하면 복구할 수 없어요. 기록함의 내용은 유지돼요.'
          : '작성 중인 초안은 삭제하면 복구할 수 없어요.'
      ),
      error,
      confirm,
      cancel,
    ]);
    cancel.focus();
  }

  function mode(value) {
    $('shell').hidden = value;
    $('personal').hidden = !value;
    if (preference) {
      const bit = value ? '1' : '0';
      setStorage('localStorage', preference, bit);
      if (themeCookie) document.cookie = preference + '=' + bit + '; Path=/; Max-Age=31536000; SameSite=Strict';
    }
  }

  function restore(profile) {
    preference = 'vibdle_personal_' + profile;
    $('personalNote').textContent = note =
      profileNames[profile] + ' 기록함 · 이 기기에만 저장 · AI 전송 없음';
    if (!$('personal').hidden || (readCookie(preference) ?? getStorage('localStorage', preference)) === '1')
      open(false);
  }

  async function open(focus = true) {
    if (operation || confirming || fileBusy) {
      notifyUser('진행 중인 작업이 끝나면 개인 비서를 열 수 있어요.');
      return;
    }
    closeDialog();
    mode(true);
    if (!archive) await switchThread(null, true);
    $('personalToday').textContent = label(day(new Date()));
    controls();
    if (focus) $('personalPrompt').focus();
  }

  function newChat() {
    return switchThread(null);
  }

  function controls() {
    const input = $('personalPrompt');
    input.rows = Math.min(6, Math.max(2, input.value.split('\n').length));
    input.readOnly = busy;
    $('personalSend').disabled = busy || !input.value.trim();
    for (const id of [
      'personalNew',
      'personalHistory',
      'personalLibrary',
      'personalAsk',
      'personalRecent',
      'backToDesk',
    ])
      $(id).disabled = busy;
    input.placeholder = readOnly()
      ? '기록을 찾아보세요. 예) 내일 일정 알려줘'
      : pending?.unclear
      ? '오전인지 오후인지 알려 주세요.'
      : pending
      ? '날짜를 알려 주세요. 예) 다음 주 화요일'
      : '기록하거나 물어보세요. 예) 내일 오후 3시 치과 예약';
  }

  function reply(message, text, scroll = true) {
    $('personalIntro').hidden = true;
    const log = $('personalMessages');
    if (text) log.append(element('div', text, 'personal-user'));
    const block = element('article', undefined, 'personal-answer');
    block.append(assistantHeader(), element('p', message));
    log.append(block);
    if (scroll) latestReply = message;
    if (scroll) queueMicrotask(() => block.scrollIntoView({ block: 'start' }));
    return block;
  }

  function card(item, back) {
    const r = item.record;
    const el = element('div', undefined, 'personal-card');
    el.dataset.record = item.id;
    el.dataset.kind = r.kind;
    const top = element('div', undefined, 'record-line');
    const badge = element('strong', names[r.kind]);
    badge.insertAdjacentHTML('afterbegin', icon(iconsByKind[r.kind]));
    top.append(badge, element('time', label(r.date) + (r.time ? ' ' + r.time : '')));
    const body = element('div', r.text, 'record-text');
    const edit = localButton('수정', () => editor(item), 'SquarePen', 'push');
    const del = localButton('삭제', () => remove(item, back), 'Trash2');
    const subject = shortTitle(r.text);
    edit.setAttribute('aria-label', '수정 · ' + subject);
    del.setAttribute('aria-label', '삭제 · ' + subject);
    if (!readOnly()) top.append(edit, del);
    el.append(top, body);
    return el;
  }

  function appendItems(container, items, back) {
    let count = 0;
    const next = localButton('더 보기', show, 'ChevronDown', 'record-more');
    function show() {
      next.remove();
      const chunk = items.slice(count, count + 12);
      for (const item of chunk) container.append(card(item, back));
      count += chunk.length;
      if (count < items.length) container.append(next);
    }
    show();
  }

  function updateCards(id, item) {
    for (const old of $('personalMessages').querySelectorAll('[data-record]')) {
      if (old.dataset.record === id)
        old.replaceWith(item ? card(item) : element('p', '삭제된 기록이에요.', 'record-removed'));
    }
  }

  async function changeRecord(change, error) {
    if (busy || readOnly()) return;
    busy = true;
    controls();
    try {
      const { item, duplicate } = await write(change);
      closeDialog();
      if (change.op === 'add') {
        reply(duplicate ? '같은 기록이 이미 있어요.' : '이 기기에 저장했어요.').append(card(item));
      } else {
        updateCards(change.id, item);
        if (item) reply('수정한 내용을 저장했어요.').append(card(item));
        else reply('기록함에서 삭제했어요.');
      }
      pending = previous = null;
      if (active) await remember('', item ? [item] : []);
      $('personalPrompt').focus();
    } catch (e) {
      if (error.isConnected) error.textContent = e.message;
      else reply(e.message);
    } finally {
      busy = false;
      controls();
    }
  }

  function editor(item) {
    if (busy) return;
    const r = item.record;
    const form = element('form', undefined, 'personal-editor');
    const kind = element('select');
    for (const [key, name] of Object.entries(names)) kind.append(new Option(name, key));
    kind.value = r.kind;
    const date = element('input');
    date.type = 'date';
    date.value = r.date;
    date.required = true;
    const time = element('input');
    time.type = 'time';
    time.value = r.time;
    const body = element('textarea');
    body.rows = 5;
    body.value = r.text;
    body.required = true;
    function field(title, input) {
      const line = element('label', title);
      line.append(input);
      form.append(line);
      return line;
    }
    field('종류', kind);
    field('날짜', date);
    const timeField = field('시간 (선택)', time);
    kind.onchange = () => (timeField.hidden = kind.value !== 'schedule');
    kind.onchange();
    field('내용', body);
    const error = element('p', '', 'inline-error');
    error.setAttribute('role', 'alert');
    const save = element('button', '저장', 'primary');
    form.append(error, save);
    form.onsubmit = async (e) => {
      e.preventDefault();
      const record = {
        kind: kind.value,
        date: date.value,
        time: kind.value === 'schedule' ? time.value : '',
        text: body.value.trim(),
      };
      save.disabled = true;
      await changeRecord(
        item.id ? { op: 'edit', id: item.id, version: item.version, record } : { op: 'add', record },
        error
      );
      save.disabled = false;
    };
    openDialog(item.id ? '기록 수정' : '기록 추가', [form]);
    guardForm(form);
    body.focus();
  }

  function remove(item, back) {
    if (busy) return;
    const error = element('p', '', 'inline-error');
    error.setAttribute('role', 'alert');
    const cancel = localButton('취소', back || closeDialog);
    const confirm = localButton(
      '기록 삭제',
      () => changeRecord({ op: 'delete', id: item.id, version: item.version }, error),
      'Trash2',
      'personal-delete'
    );
    openDialog('이 기록을 삭제할까요?', [
      element('p', label(item.record.date) + ' · ' + names[item.record.kind]),
      element('div', item.record.text, 'record-text'),
      element(
        'p',
        '기록을 삭제하면 복구할 수 없어요. 입력한 문장과 답변은 이전 대화에 남아요. 대화도 지우려면 이전 대화에서 삭제하세요.'
      ),
      error,
      confirm,
      cancel,
    ]);
    cancel.focus();
  }

  async function library(state) {
    if (busy) return;
    const saved = state?.search === undefined ? { search: '', kind: '' } : state;
    const searchBox = element('input');
    searchBox.type = 'search';
    searchBox.placeholder = '내용이나 날짜 검색';
    searchBox.setAttribute('aria-label', searchBox.placeholder);
    searchBox.value = saved.search;
    const filters = element('div', undefined, 'record-filters');
    const list = element('div', '기록을 읽고 있어요.', 'personal-list');
    const add = localButton(
      '기록 추가',
      () => editor({ record: { kind: 'memo', date: day(new Date()), time: '', text: '' } }),
      'Plus'
    );
    add.disabled = readOnly();
    openDialog(
      '개인 기록함',
      [
        element('p', '기록은 이 기기의 현재 연결 프로필에 파일로 보관해요. 파일은 암호화되지 않아요.'),
        searchBox,
        filters,
        list,
        add,
      ],
      true
    );
    searchBox.focus();
    let { kind } = saved;
    try {
      const items = (await read()).reverse().sort((a, b) => b.record.date.localeCompare(a.record.date));
      if (!list.isConnected) return;
      const update = () => {
        const q = searchBox.value.trim().toLowerCase();
        const found = items.filter(
          ({ record: r }) => (!kind || kind === r.kind) && (r.text.toLowerCase().includes(q) || r.date.includes(q))
        );
        list.replaceChildren();
        for (const b of filters.children) b.setAttribute('aria-pressed', String(kind === b.value));
        if (!found.length)
          list.textContent = items.length ? '일치하는 기록이 없어요.' : '아직 저장한 기록이 없어요.';
        appendItems(list, found, () => library({ search: searchBox.value, kind }));
        list.scrollTop = 0;
      };
      for (const [value, name] of Object.entries({ '': '전체', ...names })) {
        const button = localButton(name, () => {
          kind = value;
          update();
        });
        button.value = value;
        filters.append(button);
      }
      searchBox.oninput = update;
      update();
    } catch (e) {
      list.textContent = e.message;
    }
  }

  function result(query, items, text) {
    const { kind, range, command } = query;
    const filter = [range?.raw, query.time, kind && names[kind]].filter(Boolean).join(' ');
    const target = filter || '개인 기록';
    let message = target + '에서 ' + items.length + '건을 찾았어요.';
    if (!items.length) message = target + '에서 일치하는 기록을 찾지 못했어요. 다른 날짜나 단어로 물어보세요.';
    else if (command && !readOnly())
      message =
        (command === 'delete' ? '삭제' : '수정') + '할 기록의 버튼을 눌러 확인해 주세요. 아직 변경하지 않았어요.';
    else {
      const first = items[0].record;
      const excerpt = first.text.length > 90 ? first.text.slice(0, 90) + '…' : first.text;
      const date = label(first.date);
      if (items.length === 1) {
        message =
          first.kind === 'schedule'
            ? date + (first.time ? ' ' + first.time : '') + '에 “' + excerpt + '” 일정이 있어요.'
            : date + ' ' + names[first.kind] + '에 이렇게 적어 두셨어요.';
      } else if (kind === 'schedule') {
        message =
          target +
          '은 ' +
          items.length +
          '건이에요. 첫 일정은 ' +
          date +
          (first.time ? ' ' + first.time : '') +
          ' “' +
          excerpt +
          '”입니다.';
      }
    }
    const block = reply(message, text);
    appendItems(block, items);
  }

  function suggestions(block, suggest) {
    const actions = element('div', undefined, 'record-filters');
    if (suggest.query) {
      const { query, ...record } = suggest;
      actions.append(localButton('기존 일정 찾기', () => submit('기존 일정 찾기', query), 'Search'));
      if (!readOnly()) actions.append(localButton('새 일정 추가', () => editor({ record }), 'CalendarDays'));
    } else if (!readOnly()) {
      for (const [kind, name] of Object.entries(names))
        actions.append(localButton(name, () => editor({ record: { ...suggest, kind } }), iconsByKind[kind]));
    }
    block.append(actions);
  }

  async function submit(shortcut, query) {
    const input = $('personalPrompt');
    const text = shortcut || input.value.trim();
    if (busy || !text) return;
    if (encoder.encode(text).length > maxPromptBytes) {
      reply('한 번에 64KB까지 입력할 수 있어요. 내용을 나누어 주세요.');
      return;
    }
    busy = true;
    controls();
    try {
      const now = new Date();
      let items = [];
      if (!archive) return reply(readOnlyNotice() + ' 입력한 내용은 저장하지 않았어요.');
      const intent = query ? { query } : respond(text, now, previous, shortcut ? null : pending);
      if (readOnly() && !intent.query) {
        reply(readOnlyNotice() + ' 입력한 내용은 저장하지 않았어요.');
        return;
      }
      if (intent.record) {
        const { item, duplicate } = await write({ op: 'add', record: intent.record });
        items = [item];
        const name = names[item.record.kind];
        reply(
          duplicate
            ? '이미 같은 기록이 있어 한 번만 보관할게요.'
            : name + (name === '일정' ? '을' : '를') + ' 이 기기에 저장했어요.',
          text
        ).append(card(item));
        previous = { kind: item.record.kind, range: null, words: [] };
      } else if (intent.query) {
        items = search(await read(), intent.query, now);
        result(intent.query, items, text);
        previous = intent.query;
      } else if (intent.suggest) {
        const message = intent.suggest.query
          ? '기존 일정을 찾을까요, 새 일정을 추가할까요? 아직 저장하지 않았어요.'
          : '어떤 기록으로 남길까요? 종류를 골라 내용을 확인하거나, “' + text.slice(0, 20) + ' 찾아줘”처럼 물어보세요.';
        const block = reply(message, text);
        suggestions(block, intent.suggest);
      } else {
        const range = intent.pending?.range;
        const question = range?.start?.endsWith('-01') && +range.end.slice(-2) >= 28
          ? Number(range.start.slice(5, 7)) + '월 며칠에 등록할까요? “10일”처럼 답하거나 “취소”라고 입력하세요.'
          : '어느 날짜에 등록할까요? “내일”처럼 답하거나 “취소”라고 입력하세요.';
        reply(intent.message || question, text);
      }
      if (!shortcut) {
        pending = intent.pending || null;
        input.value = intent.prefix || '';
      }
      await remember(text, items, intent.suggest);
    } catch (e) {
      reply(e.message + ' 기록함을 확인한 뒤 다시 시도해 주세요.');
    } finally {
      busy = false;
      controls();
      input.focus();
    }
  }

  function setup() {
    const input = $('personalPrompt');
    $('backToDesk').onclick = () => {
      mode(false);
      if (narrowLeft.matches) layout();
      $('prompt').focus();
    };
    $('personalNew').onclick = newChat;
    $('personalHistory').onclick = historyList;
    $('personalLibrary').onclick = library;
    $('personalAsk').onclick = () => submit('오늘 일정 알려줘');
    $('personalRecent').onclick = () => submit('최근 기록 보여줘');
    $('personalForm').onsubmit = (e) => {
      e.preventDefault();
      void submit();
    };
    input.oninput = controls;
    input.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        void submit();
      }
    };
    for (const [kind, example] of Object.entries({
      schedule: '다음 주 수요일 오후 3시 팀 회의',
      diary: '오늘 일기: 퇴근길에 산책을 했다.',
      memo: '메모: 여분 열쇠는 현관 서랍에 있어',
    })) {
      const button = localButton(
        names[kind],
        () => {
          if (!input.value.trim()) input.value = example;
          else input.value = names[kind] + ': ' + input.value;
          controls();
          input.focus();
          input.select();
        },
        iconsByKind[kind]
      );
      button.dataset.kind = kind;
      button.append(element('small', example));
      $('personalExamples').append(button);
    }
  }

  return { setup, restore, open, newChat };
})();
