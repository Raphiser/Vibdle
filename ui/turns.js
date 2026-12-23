'use strict';

// Keep the transmission decision independent of DOM selection and rendering.
// A legacy record has no responseStatus, so always check the older flags too.
const Turns = (() => {
  function status(entry, cancelled = false) {
    if (cancelled || entry.cancelled) return 'cancelled';
    if (entry.error) return 'failed';
    if (entry.partialError) return 'partial';
    if (entry.truncated) return 'truncated';
    return 'complete';
  }

  function complete(entry) {
    return (
      !!entry?.reply?.trim() &&
      entry.kind !== 'agents' &&
      !entry.pending &&
      !entry.continuing &&
      status(entry) === 'complete' &&
      (!entry.responseStatus || entry.responseStatus === 'complete')
    );
  }

  function hasGeneratedReply(entry) {
    if (entry.kind === 'template' || entry.kind === 'personal') return false;
    const hasText = (value) => typeof value === 'string' && !!value.trim();
    return hasText(entry.reply) || hasText(entry.artifact?.text) ||
      (Array.isArray(entry.results) && entry.results.some((result) => hasText(result?.reply)));
  }

  function exportText(entry) {
    const state = entry.kept ? 'cancelled' : entry.responseStatus && entry.responseStatus !== 'complete' ? entry.responseStatus : status(entry);
    const label = { cancelled: '사용자 중단', failed: '요청 실패', partial: '응답 중단', truncated: '출력 한도 도달' }[
      state
    ];
    const text = entry.artifact?.text ?? entry.reply ?? entry.error ?? '';
    return label ? '> 미완료 · ' + label + '\n\n' + text : text;
  }

  function submission(chat, entry) {
    let phase = 'draft';
    const requirePhase = (expected) => {
      if (phase !== expected) throw new Error('잘못된 요청 상태입니다.');
    };
    async function persist(save) {
      phase = 'saving';
      const ok = await save(chat);
      phase = ok ? 'saved' : 'unsaved';
      return ok;
    }
    return {
      get phase() {
        return phase;
      },
      async start(save, prepare = () => {}) {
        requirePhase('draft');
        phase = 'starting';
        // Hold changes to the open question and preferences until the version check succeeds.
        const staged = { ...chat, entries: [...chat.entries] };
        if (chat.preferences) staged.preferences = { ...chat.preferences };
        prepare(staged);
        if (entry) staged.entries.push(entry);
        if (!(await save(staged))) {
          phase = 'blocked';
          return false;
        }
        for (const field of ['ask', 'editing', 'preferences', 'guidedDraft']) {
          if (Object.hasOwn(staged, field)) chat[field] = staged[field];
          else delete chat[field];
        }
        if (entry) chat.entries.push(entry);
        phase = entry ? 'sending' : 'saved';
        return true;
      },
      async finish(save, stopped) {
        requirePhase('sending');
        entry.pending = false;
        entry.responseStatus = status(entry, stopped);
        return persist(save);
      },
      async retry(save) {
        requirePhase('unsaved');
        return persist(save);
      },
    };
  }

  function search(chat, query) {
    const q = query.trim().toLocaleLowerCase();
    if (!q) return {};
    for (let i = chat.entries.length - 1; i >= 0; i--) {
      const e = chat.entries[i];
      const doc = e.artifact?.text;
      // A restored version replaces the previous document as a search target.
      for (const text of [doc, e.prompt, e.reply, ...(e.results || []).map((r) => r?.reply)]) {
        if (!text) continue;
        const at = text.toLocaleLowerCase().indexOf(q);
        if (at < 0) continue;
        const label = text === doc ? '버전 ' + e.artifact.number + ' · ' : '';
        const start = Math.max(0, at - 16),
          end = at + q.length + 32;
        return {
          excerpt:
            label + (start ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ') + (text.length > end ? '…' : ''),
        };
      }
    }
    return [chat.title, chat.ask?.base, chat.editing?.base].some((text) => text?.toLocaleLowerCase().includes(q))
      ? {}
      : null;
  }

  return {
    search, complete, history: (entries) => entries.filter(complete), status, hasGeneratedReply, exportText, submission,
  };
})();
if (typeof module !== 'undefined') module.exports = Turns;
