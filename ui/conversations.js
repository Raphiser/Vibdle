'use strict';

// Serialize the same chat representation that drives the conversation screen.
// Never persist a live operation, attachment content, or a raw tool response.
const conversations = (() => {
  const versions = new Map();
  const snapshots = new Map();
  const failed = new Set();
  const omit = new Set([
    'continuing',
    'documents',
    'attachments',
    'image',
    'mcp',
    'apiKey',
    'authorization',
    '__proto__',
  ]);
  let queue = Promise.resolve();
  let count = 0;
  let selected = null;
  let loading;
  let deleting = false;
  let readOnly = '';
  const retries = new Map();
  // The last write failed because the app itself has quit.
  let gone = false;

  function snapshot(chat) {
    const entries = chat.entries.map((entry) => {
      if (!entry.pending) return entry;
      return {
        kind: entry.kind,
        prompt: entry.prompt,
        model: entry.model,
        fileNames: entry.fileNames,
        tools: entry.tools,
        ...(entry.kind === 'agents' ? { tasks: entry.tasks, states: entry.tasks.map(() => 'unknown') } : {}),
        responseStatus: 'partial',
        error: '답변을 받는 중 화면이 닫혔어요. 서버나 도구에서 이미 실행한 작업이 있는지 확인한 뒤 다시 요청하세요.',
      };
    });
    return JSON.stringify(
      {
        id: chat.id,
        title: chat.title,
        entries,
        ask: chat.ask || chat.editing,
        preferences: chat.preferences,
        guidedDraft: chat.guidedDraft,
        walkedThrough: chat.walkedThrough,
      },
      (key, value) => (omit.has(key) ? undefined : value)
    );
  }

  function indicator() {
    const label = $('conversationState');
    label.textContent = failed.size ? '저장 확인 필요' : count ? '저장 중…' : '이 기기에 저장';
    label.classList.toggle('history-error', failed.size > 0);
    if (sessionProfile === 'local') $('footProfile').textContent = '대화 · ' + label.textContent;
    $('footProfile').classList.toggle('history-error', failed.size > 0);
  }

  function restore({ chat, version, updated }) {
    versions.set(chat.id, version);
    if (updated) chat.updated = updated;
    if (chat.deferred) return chat;
    for (const entry of chat.entries) if (entry.model === '@rizz-auto') entry.model = AUTO_SERVER;
    snapshots.set(chat.id, snapshot(chat));
    return chat;
  }

  async function open(chat) {
    if (!chat?.deferred) return true;
    try {
      const record = await edit({ op: 'open', id: chat.id });
      if (!chat.deferred) return true;
      Object.assign(chat, restore(record));
      delete chat.deferred;
      return true;
    } catch (e) {
      notifyUser(e.message, true);
      return false;
    }
  }

  function load() {
    if (!loading)
      loading = request('conversations', JSON.stringify({ op: 'list' }))
        .then((data) => {
          const chats = data.chats.map(restore);
          if (data.recovery) {
            readOnly = data.recovery;
            failed.add('recovery');
            indicator();
            notifyUser(readOnly, true);
          }
          selected = data.activeId;
          return { activeId: selected, chats };
        })
        .catch((error) => {
          readOnly = error.message;
          failed.add('load');
          indicator();
          notifyUser(error.message + ' 새로고침하면 다시 불러옵니다.', true);
          return emptySession();
        });
    return loading;
  }

  function enqueue(id, work) {
    count++;
    indicator();
    queue = queue.then(async () => {
      try {
        await work();
        failed.delete(id);
        gone = false;
        return true;
      } catch (error) {
        failed.add(id);
        gone = !!error.engineOffline;
        notifyUser(error.message, true);
        return false;
      } finally {
        count--;
        indicator();
      }
    });
    return queue;
  }

  async function edit(change) {
    const data = JSON.stringify(change);
    if (encoder.encode(data).length > 8 * 1024 * 1024) {
      throw Error('대화 한 건의 저장 한도인 8MB를 넘었어요. 대화를 파일로 내보내고 새 대화를 시작하세요.');
    }
    return request('conversations', data);
  }

  // Navigation changes only the selected id. Snapshot the actual owner of
  // a mutation, even when a background response ends in a different tab.
  function select() {
    if (!sessionProfile || deleting || readOnly) return queue;
    const wanted = activeId;
    if (selected === wanted && !failed.has('active')) return queue;
    selected = wanted;
    return enqueue('active', () => edit({ op: 'select', id: wanted }));
  }

  function save(chat = activeChat()) {
    if (!sessionProfile || deleting || readOnly) {
      if (readOnly) notifyUser(readOnly, true);
      return Promise.resolve(false);
    }
    if (!chat) return select();
    if (chat.deferred) return Promise.resolve(false);
    const id = chat.id;
    const text = snapshot(chat);
    if (snapshots.get(id) === text) return queue.then(() => !failed.has(id));
    const activate = id === activeId;
    if (activate) selected = id;
    snapshots.set(id, text);
    return enqueue(id, async () => {
      try {
        const result = await edit({
          op: 'save',
          chat: JSON.parse(text),
          version: versions.get(id) || 0,
          activate,
        });
        versions.set(id, result.version);
        chat.updated = result.updated;
        retries.delete(id);
        if (activate) failed.delete('active');
      } catch (error) {
        if (snapshots.get(id) === text) snapshots.delete(id);
        throw error;
      }
    });
  }

  // Follow-up suggestions, a manual continuation and review do not add
  // a question. Check their version explicitly before making a model call.
  async function verify(chat) {
    if (!chat || deleting || readOnly) {
      if (readOnly) notifyUser(readOnly, true);
      return false;
    }
    await queue;
    if (failed.has(chat.id)) {
      recoveryActions(chat);
      return false;
    }
    const ok = await enqueue(chat.id, async () => {
      const latest = await edit({ op: 'open', id: chat.id });
      if (latest.version !== versions.get(chat.id)) throw Error('다른 창에서 이 대화를 변경했어요.');
    });
    if (!ok) recoveryActions(chat);
    return ok;
  }

  function restoreNewDraft(chat) {
    if (versions.has(chat.id) || activeChat() !== chat || chat.entries.length) return false;
    for (const map of [drafts, toolsByChat, attachmentsByChat]) {
      if (map.has(chat.id)) map.set(null, map.get(chat.id));
      map.delete(chat.id);
    }
    activeId = null;
    session.chats = session.chats.filter((c) => c !== chat);
    failed.delete(chat.id);
    snapshots.delete(chat.id);
    selected = null;
    persistDrafts();
    indicator();
    notifyUser(gone ? engineGone : '질문을 저장하지 못해 전송하지 않았어요. 새 대화의 초안을 유지했어요.', true);
    return true;
  }

  function recoveryActions(chat, tx) {
    if (tx) retries.set(chat.id, tx);
    if (chat !== activeChat() || !failed.has(chat.id) || readOnly) return;
    const retry = retries.get(chat.id);
    if (gone && !retry) return notifyUser(engineGone, true);
    notifyUser(
      retry
        ? '답변이 이 창에만 있어요. 저장한 뒤 창을 닫으세요.'
        : '저장에 실패해 전송하지 않았어요. 작성한 내용을 유지했어요.',
      true
    );
    const notice = $('notice');
    if (retry)
      notice.append(
        localButton('저장만 다시 시도', async () => {
          if (retry.phase !== 'unsaved' || operation || activeChat() !== chat) return;
          const saved = await retry.retry(save);
          if (activeChat() !== chat) return;
          if (saved) notifyUser('답변을 저장했어요.');
          else recoveryActions(chat);
        })
      );
    notice.append(
      localButton('새 대화로 복사', async () => {
        if (operation || activeChat() !== chat || deleting) return;
        const copy = structuredClone(chat);
        copy.id = crypto.randomUUID();
        copy.title = Array.from('사본 · ' + chat.title)
          .slice(0, 60)
          .join('');
        session.chats.unshift(copy);
        for (const map of [drafts, toolsByChat, attachmentsByChat])
          if (map.has(chat.id)) map.set(copy.id, map.get(chat.id));
        persistDrafts();
        activeId = copy.id;
        externalKey = null;
        renderScreen();
        if (await save(copy)) {
          if (activeChat() === chat) return;
          // The copy is durable. Reopen the original from disk next time,
          // without retaining the old tab's unsaved version or its draft.
          const index = session.chats.indexOf(chat);
          if (index !== -1) {
            if (versions.has(chat.id)) session.chats[index] = { id: chat.id, title: chat.title, updated: chat.updated, deferred: true };
            else session.chats.splice(index, 1);
          }
          for (const map of [drafts, toolsByChat, attachmentsByChat, retries, snapshots]) map.delete(chat.id);
          failed.delete(chat.id);
          persistDrafts();
          indicator();
          renderRecent();
          if (activeChat() === copy) notifyUser('새 대화에 복사했어요. 입력 내용을 확인하고 보내세요.');
        } else recoveryActions(copy);
      }),
      localButton('최신 내용 보기', async () => {
        try {
          const data = await request('conversations');
          if (activeChat() !== chat) return;
          const latest = data.chats.find((r) => r.chat.id === chat.id)?.chat;
          openDialog(
            '저장된 최신 대화',
            latest
              ? [
                  element('strong', latest.title),
                  ...latest.entries.flatMap((e) => [element('p', e.prompt), element('p', Turns.exportText(e))]),
                  ...(latest.ask ? [element('p', latest.ask.base)] : []),
                ]
              : [element('p', '저장된 대화가 없어요.')]
          );
        } catch (e) {
          notifyUser(e.message, true);
        }
      })
    );
  }

  function confirmDelete(chat) {
    if (readOnly) return notifyUser(readOnly, true);
    if (!chat || deleting || operation || confirming) return;
    const cancel = localButton('취소', closeDialog);
    const error = element('p', '', 'inline-error');
    error.hidden = true;
    const remove = localButton(
      '삭제',
      async () => {
        if (deleting || operation || chat !== activeChat()) return;
        deleting = remove.disabled = cancel.disabled = true;
        try {
          await queue;
          const version = versions.get(chat.id);
          if (version) await edit({ op: 'delete', id: chat.id, version });
          snapshots.delete(chat.id);
          versions.delete(chat.id);
          retries.delete(chat.id);
          failed.delete(chat.id);
          session.chats = session.chats.filter((item) => item !== chat);
          for (const map of [drafts, toolsByChat, attachmentsByChat]) map.delete(chat.id);
          persistDrafts();
          closeDialog();
          selected = null;
          navigate(null, true);
          indicator();
          notifyUser('이 기기에서 대화를 삭제했어요.');
        } catch (e) {
          error.textContent = e.message;
          error.hidden = false;
        } finally {
          deleting = remove.disabled = cancel.disabled = false;
        }
      },
      'Trash2',
      'history-remove'
    );
    openDialog('이 대화를 삭제할까요?', [
      element('strong', chat.title),
      element('p', '저장한 질문과 답변, 결과물 버전이 이 기기에서 삭제돼요. 삭제 후에는 복구할 수 없어요.'),
      error,
      remove,
      cancel,
    ]);
    cancel.focus();
  }

  return {
    load,
    open,
    save,
    verify,
    select,
    confirmDelete,
    recoveryActions,
    persisted: id => versions.has(id),
    protectHistory() {
      readOnly = '일부 대화를 표시하지 못했어요. 원본을 보호하기 위해 읽기 전용으로 열었어요.';
      failed.add('recovery');
      indicator();
      notifyUser(readOnly, true);
    },
    restoreNewDraft,
    get readOnly() {
      return readOnly;
    },
  };
})();

function saveSessions(chat) {
  return conversations.save(chat);
}
