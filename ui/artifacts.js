'use strict';

// Version records are immutable. A conversation message may reference a
// document but is never itself the pointer used for rollback or comparison.
function versionsFor(entries, taskId) {
  return entries.filter((e) => e.task?.id === taskId).flatMap((e) => e.versions || []);
}
function currentDocument(entry) {
  return entry?.artifact?.text ?? entry?.reply;
}
function commitVersion(chat, entry, text, reason) {
  if (!entry.task || !text?.trim()) return;
  const history = versionsFor(chat.entries, entry.task.id);
  const last = history.at(-1);
  if (last?.text === text) {
    entry.artifact = last;
    return;
  }
  const v = { number: (last?.number || 0) + 1, text, reason, revision: entry.task.revision };
  (entry.versions ||= []).push(v);
  entry.artifact = v;
}
function restoreVersion(chat, entry, v) {
  if (
    operation ||
    confirming ||
    chat !== activeChat() ||
    chat.ask ||
    entry !== chat.entries.at(-1) ||
    !versionsFor(chat.entries, entry.task.id).includes(v) ||
    v.text === currentDocument(entry)
  )
    return;
  commitVersion(chat, entry, v.text, '버전 ' + v.number + ' 복원');
  delete entry.next;
  delete entry.previousChoices;
  archiveReview(entry);
  entry.task.actions = [];
  entry.task.gaps = TaskEngine.problems(entry.task.rules, v.text);
  const mismatch = TaskEngine.timeIssue(entry.task, v.text) || Office.assignmentIssue(entry.task, v.text);
  if (mismatch) entry.task.gaps.push(mismatch);
  entry.task.phase = entry.task.gaps.length ? 'repair' : 'review';
  entry.addedDetails = checkAddedDetails(v.text, entry.task.goal, []);
  closeDialog();
  saveSessions(chat);
  renderScreen('keep');
}
// Count repeated lines, so that removing one of two equal rows still shows.
function markLines(text, other) {
  const left = new Map();
  for (const line of other.split('\n')) left.set(line, (left.get(line) || 0) + 1);
  return text.split('\n').map((line) => {
    const count = left.get(line) || 0;
    if (count) left.set(line, count - 1);
    return [line, !count];
  });
}
function compareVersions(entry) {
  const chat = activeChat(),
    all = versionsFor(chat.entries, entry.task.id);
  const picker = element('select');
  picker.setAttribute('aria-label', '비교할 버전');
  const old = element('div'),
    current = element('div'),
    grid = element('div', undefined, 'version-grid');
  const restore = localButton(
    '이 버전 복원',
    () => restoreVersion(chat, entry, all[Number(picker.value)]),
    'RefreshCw'
  );
  for (let i = all.length - 2; i >= 0; i--) picker.add(new Option('버전 ' + all[i].number + ' · ' + all[i].reason, i));
  function show() {
    const a = all[Number(picker.value)],
      b = all.at(-1);
    function side(parent, v, other, kind) {
      parent.replaceChildren(
        element('strong', (kind === 'removed' ? '이전 · ' : '현재 · ') + '버전 ' + v.number + ' · ' + v.reason)
      );
      for (const [line, changed] of markLines(v.text, other.text)) {
        const row = element('div', line || ' ', changed ? kind : '');
        if (changed && line.trim()) row.prepend(element('b', kind === 'removed' ? '삭제 ' : '추가 '));
        parent.append(row);
      }
    }
    side(old, a, b, 'removed');
    side(current, b, a, 'inserted');
    restore.disabled = a.text === b.text;
  }
  picker.onchange = show;
  show();
  grid.append(old, current);
  openDialog(
    '결과물 비교',
    [picker, grid, element('p', '달라진 줄에 ‘삭제’와 ‘추가’를 표시해요. 복원해도 최신 요청과 전체 이력은 남아요.'), restore],
    true
  );
}
function renderArtifact(container, entry) {
  if (!entry.artifact) return;
  const t = entry.task,
    v = entry.artifact;
  const latest = activeChat()?.entries.at(-1) === entry;
  const head = element('div', undefined, 'artifact-head');
  head.append(element('strong', '결과물 · 버전 ' + v.number));
  if (latest && v.number > 1) head.append(localButton('비교·복원', () => compareVersions(entry), 'RefreshCw'));
  if (latest) {
    const details = element('details', undefined, 'metadata task-details');
    details.append(
      element(
        'summary',
        staleReview(entry)
          ? '이전 버전에서 검토'
          : t.phase === 'done'
            ? '검토 완료'
            : t.phase === 'hold'
              ? '검토 보류'
              : t.gaps.length
                ? '보완할 부분 ' + t.gaps.length + '개'
                : t.unknown.length
                  ? '확인할 내용이 있어요'
                  : '목표와 변경 내역'
      )
    );
    details.append(element('div', '처음 요청 · ' + t.goal));
    for (const edit of t.edits) details.append(element('div', '직접 변경 · ' + edit));
    for (const s of t.decisions) details.append(element('div', '선택 · ' + s.label));
    for (const s of t.unknown) details.append(element('div', '미정 · ' + s));
    for (const s of t.gaps) details.append(element('div', s, 'language-warning'));
    head.append(details);
  }
  if (entry.reply !== v.text) {
    const note = element('details', undefined, 'metadata');
    if (entry.discussion) note.open = true;
    note.append(element('summary', '대화 답변 보기'), element('div', entry.reply, 'message-text'));
    container.append(note);
  }
  container.append(head);
}
function boundAction(entry, label) {
  const t = entry?.task;
  if (!t || !entry.artifact || !entry.next?.screened || !entry.next.options.includes(label)) return;
  return t.actions.find((a) => a.label === label && a.revision === t.revision);
}
function actionRequest(prompt, choice, last) {
  const a = choice?.action,
    t = last?.task;
  if (
    !a ||
    !t ||
    (!t.planned && !t.edits.length && !Grounding.quantities(t) && !Grounding.quantityIssue(t, '')) ||
    !last.artifact ||
    a.label !== choice.label ||
    a.revision !== t.revision
  )
    return prompt;
  // A verification request may also take the conversational route when
  // automatic review is disabled. It must not become a rewrite request.
  if (a.op === 'check') return prompt;
  const patch = a.op === 'patch';
  const context = {
    goal: t.goal,
    edits: t.edits,
    required: t.checks,
    calculation: Grounding.quantities(t)?.hint,
    operation: a.op,
    selection: prompt,
    ...(patch
      ? {
          section: last.artifact.text
            .split('\n')
            .slice(a.from - 1, a.to)
            .join('\n'),
        }
      : {}),
    ...(a.op === 'repair' ? { gaps: t.gaps } : {}),
  };
  const instruction = patch
    ? '선택한 section의 수정된 본문만 써 줘. 다른 행은 앱이 보존해.'
    : '선택은 직전 문서의 한 부분을 편집하는 지시야. 원래 요청과 직접 정정이 우선이야. 기존 대상, 행, 순서, 형식, 사실과 단위를 모두 유지하고 선택한 수정을 반영한 전체 문서만 출력해. 검토 과정, 제목 외 설명, 작업 목록은 쓰지 마.';
  const itemWord = t.rules?.find(([op]) => op === 'perItem');
  if (!patch && itemWord && /표어|슬로건/.test(t.goal)) {
    context.format = '현재 수량은 ' + itemWord[2] + '개. 각 항목에 “' + itemWord[1] +
      '”를 넣고 캠페인 주제를 살려. 선택한 표어는 해당 수량 안에서 반영하고, 다시 쓰기를 선택한 경우에는 기존 문구와 다르게 써.';
  }
  if (!patch && typeof bannerBoundaries === 'function' && bannerBoundaries(t).length)
    context.format = '시작말과 끝말은 각 줄의 일부야. 각 줄에 서로 뜻이 이어지는 문구를 써.';
  // Metadata is user-role data only. Keep tool selectors out of the request.
  const value =
    instruction + (!patch && storyExpansion(t,prompt)
      ? ' 기존 장면은 유지하되, 같은 동작이나 풍경 묘사를 반복해 분량을 늘리지 마. 인물이 새로 발견한 것과 그에 따른 선택이나 결과를 이어 써 줘.' : '') +
    '\n' + JSON.stringify(context).replace(/[@$]/g, (c) => (c === '@' ? '\\u0040' : '\\u0024'));
  return encoder.encode(value).length <= maxPromptBytes ? value : patch ? null : prompt;
}
// Re-evaluate both versions against the very same authored task. A
// pending problem may be repaired in stages, a new regression may not
// replace the last good version.
function losesRequirement(t, previous, draft) {
  const tests = [Grounding.quantityIssue, Grounding.error, detailIssue, TaskEngine.timeIssue, Office.assignmentIssue];
  return (
    tests.some((check) => !!check(t, draft) && !check(t, previous)) ||
    (TaskEngine.arithmetic(draft).length > 0 && !TaskEngine.arithmetic(previous).length)
  );
}
async function materialize(chat, entry, base, choice, revision) {
  if (
    entry.truncated ||
    entry.partialError ||
    !entry.reply ||
    entry.plan ||
    entry.tools?.length ||
    !Array.isArray(entry.criteria)
  )
    return;
  const prior = !entry.startsTask && (entry.continuesTask || entry.guided || entry.decision) ? base : undefined;
  const previous = prior?.task;
  const source = prior?.artifact?.text || (previous && versionsFor(chat.entries, previous.id).at(-1)?.text);
  const root = prior && !previous ? currentTask(chat)[0] : undefined;
  // Tool and plan answers can precede the first materialized task. Keep
  // the user's correction even if that answer did not produce a task ID.
  const continuing = previous || (root && root !== entry);
  const edit = continuing && entry.continuesTask && !entry.decision ? entry.prompt : '';
  const decision = entry.decision
    ? { label: entry.decision.label, op: choice?.action?.op || 'choose', replaces: choice?.previous }
    : null;
  const t = TaskEngine.reduce(previous, {
    id: crypto.randomUUID(),
    goal: root?.initialRequest || root?.prompt || entry.initialRequest || entry.prompt,
    edit,
    checks: entry.criteria,
    decision,
  });
  if (root && root !== entry) {
    const history = currentTask(chat).filter(e => e !== entry);
    if (history.length) {
      const recovered = authoredMaterial(history, { ...t, edits: [] });
      if (recovered?.edits.length) t.edits = [...recovered.edits, ...(edit ? [edit] : [])];
    }
  }
  if (isClarification(entry)) {
    t.phase = 'decide';
    t.unknown = [entry.reply];
    entry.task = t;
    return;
  }
  const buttons = entry.next?.screened ? entry.next.options : [];
  let draft = TaskEngine.splice(source || '', entry.reply, choice?.action);
  const invalidPatch = !draft;
  if (invalidPatch) draft = source || entry.reply;
  else {
    draft = Office.fitReport(t, TaskEngine.scheduleCheck(t, draft)?.fixed || draft);
    const material = draftMaterial(entry, t);
    if (material && !previous) draft = Grounding.prepare(material, draft);
  }
  let plan;
  const op = operation;
  if (
    !entry.simpleWriting &&
    op?.entry === entry &&
    model === entry.model &&
    !op.stopping &&
    status?.keyRevision === revision &&
    activeChat() === chat
  ) {
    entry.progress = '요청과 결과를 대조하고 있어요';
    displayStream(entry);
    Object.assign(op, { selected: model, revision, target: entry.route?.model || entry.model });
    try {
      const prompt = TaskEngine.planningPrompt(t, draft, buttons, edit, !!source);
      if (encoder.encode(prompt).length <= maxPromptBytes)
        plan = TaskEngine.decode(await reviewText(op, prompt, 'plan'));
    } catch {
      /* The valid draft and screened labels remain usable offline. */
    }
  }
  if (
    (!op?.stopping && op?.controller.signal.aborted) ||
    op !== operation ||
    entry !== chat.entries.at(-1) ||
    status?.keyRevision !== revision
  ) {
    delete entry.next;
    return;
  }
  const askingOnly = edit && /(?:바꾸지|수정하지|건드리지|그대로 두고.{0,12}알려|do not (?:change|edit))/i.test(edit);
  const explicitEdit = edit && /(?:바꿔|고쳐|대신|정정|변경|수정해|고치|replace|change|revise)/i.test(edit);
  const checkOnly = choice?.action?.op === 'check' && !choice.revision && !edit;
  if (
    source &&
    (checkOnly || (!choice?.action && edit && ((plan?.kind === 'comment' && !explicitEdit) || askingOnly)))
  ) {
    Object.assign(t, { edits: [...previous.edits], checks: [...previous.checks], rules: [...previous.rules] });
    entry.discussion = true;
    draft = source;
    plan = undefined;
  }
  TaskEngine.apply(t, plan, buttons, draft, entry.discussion ? '' : edit, source);
  if (!entry.discussion && !invalidPatch) {
    draft = TaskEngine.prepare(t, draft);
    const material = draftMaterial(entry, t);
    if (material && !material.source && !choice?.revision && choice?.action?.op !== 'patch') {
      if (source && edit && titleCountOnly(edit)) {
        const kept = retainTitles(t,source,draft);
        if (kept && kept !== draft) {
          draft = kept;
          t.gaps = TaskEngine.problems(t.rules,draft);
          t.phase = t.gaps.length ? 'repair' : 'review';
        }
      }
      const repaired = recoverDocument({ ...t, ...material, reference: source ? [source] : [] }, draft);
      if (repaired !== draft && !TaskEngine.problems(t.rules, repaired).length && !Grounding.error(material, repaired)) {
        draft = repaired;
        t.gaps = t.gaps.filter((message) => !TaskEngine.problems(t.rules, entry.reply).includes(message));
      }
    }
  }
  if (source && edit && t.replacement && !entry.discussion) {
    const replaced = TaskEngine.replacementText(source, t.replacement);
    const partialTitles = replaced && t.edits.length === 2 && titleCountOnly(t.edits[0]) &&
      titleWordOnly(edit) && retainTitles(t,replaced,draft);
    if (partialTitles) {
      draft = partialTitles;
      t.gaps = TaskEngine.problems(t.rules, draft);
      t.phase = t.gaps.length ? 'repair' : 'review';
    } else if (replaced && !TaskEngine.problems(t.rules, replaced).length && replaced !== source && /만|only/i.test(edit)) {
      draft = replaced;
      t.gaps = TaskEngine.problems(t.rules, draft);
      t.phase = 'review';
    }
  }
  if (source && decision && !choice?.revision && (TaskEngine.onlyNameParticlesChanged(t, source, draft) ||
      repeatedRename(t, source, decision.label))) {
    draft = source;
    t.gaps = TaskEngine.problems(t.rules, draft);
    t.phase = t.gaps.length ? 'repair' : 'review';
  }
  if (
    source &&
    (invalidPatch ||
      (decision && !edit && !choice?.revision && losesRequirement(previous, source, draft)) ||
      (plan?.kind === 'comment' && !edit) ||
      (!edit &&
        !choice?.revision &&
        TaskEngine.problems(previous.rules, draft).some(
          (problem) => !TaskEngine.problems(previous.rules, source).includes(problem)
        )))
  ) {
    draft = source;
    t.gaps = ['이번 답변에서 기존 조건을 확인할 수 없어 이전 결과물을 유지했어요.'];
    t.phase = 'repair';
  }
  if (draft !== entry.reply) {
    t.actions = t.actions.filter((a) => a.op !== 'patch');
  }
  if (entry.discussion) {
    t.actions = [];
    t.gaps = TaskEngine.problems(t.rules, source);
    t.phase = t.gaps.length ? 'repair' : 'review';
  }
  if (entry.next?.screened) {
    entry.next.options = t.actions.map((a) => a.label);
    if (!entry.next.options.length) delete entry.next;
  }
  // Do not label a failed operation as a successful edit.
  if (invalidPatch) t.gaps = ['부분 편집 범위를 확인할 수 없어 변경 전 결과물을 유지했어요.'];
  entry.task = t;
  entry.criteria = t.checks;
  if (draft !== entry.reply) entry.addedDetails = checkAddedDetails(draft, t.goal, []);
  const rowIssue = Office.assignmentIssue(t, draft);
  if (rowIssue) {
    t.gaps.push(rowIssue);
    t.phase = 'repair';
  }
  commitVersion(chat, entry, draft, edit ? '요청 변경' : decision?.label || '첫 초안');
}

// Construct a repair only when the source gives a unique answer. The
// resulting version still goes through the same evidence and review checks.
function orderedChain(goal) {
  if (!/순서/.test(goal) || !/화살표/.test(goal) || /역순|반대|빼고|제외|아니|먼저|마지막/.test(goal)) return;
  const edges = [...goal.matchAll(/(?:^|[\s,])([가-힣A-Za-z]{1,20})[은는이가]\s+([가-힣A-Za-z]{1,20})\s+다음(?=이|입|으로|에|[. ,]|$)/g)];
  if (edges.length < 2 || edges.length !== (goal.match(/다음/g) || []).length) return;
  const next = new Map(edges.map(([, after, before]) => [before, after]));
  const targets = new Set(next.values());
  const first = [...next.keys()].filter((v) => !targets.has(v));
  if (first.length !== 1 || next.size !== edges.length || targets.size !== next.size) return;
  const order = [...first];
  while (next.has(order.at(-1)) && order.length <= next.size) order.push(next.get(order.at(-1)));
  if (order.length === next.size + 1 && !next.has(order.at(-1))) return order.join(' → ');
}

function rankFacts({goal = '', source, edits = []}) {
  const ascending = /적은\s*순|낮은\s*순|오름차순/.test(goal);
  const descending = /많은\s*순|높은\s*순|내림차순/.test(goal);
  if (
    source || edits.length || goal.length > 1600 || !/공동\s*순위/.test(goal) || ascending === descending ||
    /상위|하위|제외|이상|미만|끼리만|계산|합계|밀집|건너뛰지|인용|가정|예시|부호|역순|말고|아니|미정|미확인|미상|순위\s*(?:없이|빼)/.test(goal)
  )
    return;
  const rows = [...goal.matchAll(/(?:^|[,\s])([가-힣A-Za-z]+)\s+(\d+)\s*(개|건|점)(?=[,.\s]|$)/g)];
  if (rows.length < 3 || rows.length > 60 || (goal.match(/\d+/g) || []).length !== rows.length ||
      new Set(rows.map((r) => r[1])).size !== rows.length ||
      rows.some((r) => !Number.isSafeInteger(+r[2]) || r[3] !== rows[0][3])) return;
  const direction = ascending ? 1 : -1;
  rows.sort((a, b) => direction * (+a[2] - +b[2]));
  return rows.map(([, name, number, unit], i) => {
    const index = rows.findIndex((r) => +r[2] === +number);
    const tied = i !== index || +rows[i + 1]?.[2] === +number;
    return {name, number, unit, tied, position:index+1};
  });
}

function rankingInstruction(goal, text) {
  const simplify = s => s.replace(/(?:을|를)?\s*(?:많은|적은|낮은|높은)\s*순/g,'순').replace(/\s/g,'');
  const intro = /^([^\n.]+순위[^\n.]+줘\.)/.exec(text);
  if (intro && simplify(goal).startsWith(simplify(intro[1]))) return intro[1];
}

// An accurate list can be followed by a contradictory sentence naming
// several items. Check the entire subject, not just its final two names.
function rankConflict(ctx, draft, rows = rankFacts(ctx)) {
  if (!rows || draft.length > 12000) return;
  if (!/요청문|질문|인용|포함|원문|그대로/.test([ctx.goal,...(ctx.choices || [])].join('\n')) &&
      rankingInstruction(ctx.goal,draft.trimStart()))
    return '순위 앞의 작성 요청을 제거하고 각 항목의 수량과 공동 순위를 표시하세요.';
  const names = new Map(rows.map(row => [row.name,row]));
  const mismatch = name => name + '의 순위가 원래 수량과 맞지 않아요. 동률인 항목과 정렬 방향을 확인하세요.';
  let rankColumn;
  for (const raw of draft.replace(/[*_]/g,'').split(/\r?\n/)) {
    // "1등 배", "1위는 배" and "배(10개)" state the same pairs.
    const line = raw.replace(/(\d+)\s*등(?=[\s은는:：.,]|$)/g,'$1위').replace(/(\d+\s*위)[은는](?=\s)/g,'$1')
      .replace(/[(（]\s*(\d+\s*(?:개|건|점))\s*[)）]/g,' $1');
    if (/[>＞]/.test(line) && !/[|]/.test(line)) {
      const chain = line.split(/[>＞]/).map(part => rows.filter(row => part.includes(row.name)));
      if (chain.length > 1 && chain.every(found => found.length === 1)) {
        const at = chain.findIndex(([row],i) => i && row.position < chain[i-1][0].position);
        if (at > 0) return mismatch(chain[at][0].name);
      }
    }
    if (/^\s*\|/.test(line)) {
      const cells = line.split('|').map(s=>s.trim());
      if (rankColumn === undefined) {
        rankColumn = cells.indexOf('순위');
        continue;
      }
      const named = cells.filter(s=>names.has(s));
      const rank = /^(공동|동률)?\s*(\d+)\s*위?$/.exec(cells[rankColumn]);
      if (named.length !== 1 || !rank) continue;
      const row = names.get(named[0]);
      if (+rank[2] !== row.position || (rank[1] && !row.tied)) return mismatch(row.name);
      continue;
    }
    rankColumn = undefined;
    if (!/\d+\s*위/.test(line)) continue;
    if (/아니|아님|아닙|제외|없|가정|이전|예상|잘못|오류|대신|[?？“”"‘’]/.test(line)) continue;
    let start = 0;
    const ranks = [...line.matchAll(/(공동|동률)?\s*(\d+)\s*위/g)];
    // A line that opens with a rank names each item after its own rank.
    const leading = ranks.length > 1 && !line.slice(0,ranks[0].index).replace(/[\s,·•-]/g,'');
    for (const [i,rank] of ranks.entries()) {
      const before = leading ? line.slice(rank.index + rank[0].length,ranks[i+1]?.index).trim().replace(/^[:：]\s*|[\s,·/|;-]+$/g,'') :
        line.slice(start,rank.index).trim().replace(/^[,·•-]\s*/,'');
      start = rank.index + rank[0].length;
      const subject = before || line.slice(start).trim().replace(/^[:：]\s*/,'');
      const group = subject.split(/[,·]|(?:와|과|\s+및)\s+(?=[가-힣A-Za-z])/).map(s=>{
        const word = s.trim().replace(/[\s:：-]*(?:각각\s*)?\d+\s*(개|건|점)(?:으로|로|입니다|이다|이에요|예요)?[.。]?$/,'').trim();
        return names.get(word) || names.get(word.replace(/[은는이가]$/,''));
      });
      if (group.some(r=>!r)) continue;
      const wrong = group.find(row=>row.position !== +rank[2] || (rank[1] && !row.tied));
      if (wrong) return mismatch(wrong.name);
    }
  }
}

function rankedCounts(rows, asTable) {
  const ranked = rows.map(({name, number, unit, tied, position}) => {
    const rank = (tied ? '공동 ' : '') + position + '위';
    return asTable ? '| ' + rank + ' | ' + name + ' | ' + number + unit + ' |' : rank + ' ' + name + ' ' + number + unit;
  });
  if (asTable) ranked.unshift('| 순위 | 항목 | 수치 |', '|---|---|---|');
  return ranked.join('\n');
}

// Rebuild only a bare ranking. Preserve any independent notes, existing
// table, or additional instructions for review instead of deleting them.
function plainRanking(goal, text, rows) {
  if (/표로|표\s*형식|설명|제목|이유|요약|포함|비고|메모|요청문|질문|원문|그대로/.test(goal) || text.includes('|')) return false;
  const intro = rankingInstruction(goal, text);
  if (intro) text = text.slice(intro.length);
  // Source names contain only letters. Match the longest literal first.
  const labels = rows.map(r=>r.name).sort((a,b)=>b.length-a.length);
  const name = new RegExp('(?:^|[\\s,·:：*•-])(?:'+labels.join('|')+')(?=[은는이가와과]?(?:[\\s,:：·*—–()•.-]|$))','g');
  const joined = new RegExp('(^|[\\s,·:：*•-])('+labels.join('|')+')\\s+및\\s+(?=(?:'+labels.join('|')+')(?=[\\s,:：·*—–()•.-]|$))','g');
  return !text.replace(joined,'$1$2, ').replace(name,'')
    .replace(/(?:공동|동률|최하위|최상위|각각|입니다|으로|로|[와과은는이가])|\d+\s*(?:개|건|점|위)?|[\s:：.,·*—–()•-]/g,'');
}

function datedRows(ctx, draft) {
  const request = [ctx.goal, ...ctx.edits].join('\n');
  if (!/날짜순/.test(request) || /역순|내림차순|최신|최근|년|월|주차|영업일|이내|일간/.test(request)) return;
  const rows = draft.trim().split(/\r?\n/);
  const days = rows.map((row) => /^\s*(\d{1,2})일/.exec(row)?.[1]);
  if (days.length < 2 || days.some((d) => !d || +d < 1 || +d > 31 || !request.includes(d + '일'))) return;
  return rows.sort((a, b) => parseInt(a, 10) - parseInt(b, 10)).join('\n');
}

function matchesRoster(expected, text) {
  const rows = text.trim().split(/\r?\n/);
  const facts = expected.split('\n');
  if (text.includes('|') || facts.length !== rows.length) return false;
  return facts.every((fact) => {
    const match = /^(.+)[은는] (\d+)명입니다\.$/.exec(fact);
    return match && rows.some((s) => s.includes(match[1]) &&
      new RegExp('(?:^|[^0-9])' + match[2] + '\\s*명').test(s) && (s.match(/\d+\s*명/g) || []).length === 1);
  });
}

function rosterSentences(ctx) {
  const latest = ctx.edits.at(-1);
  if (!/명단|인원/.test(ctx.goal) || !latest || !/표(?:를)?\s*(?:대신|말고|없이)/.test(latest) ||
      !/문장/.test(latest) || ctx.edits.length !== 1 || /\d+\s*명|추가|제외|정정|이름/.test(latest)) return;
  const rows = [...ctx.goal.matchAll(/(?:^|[\s,])([가-힣A-Za-z]{1,20})\s+(\d+)\s*명/g)];
  const count = ctx.rules.find(([op]) => op === 'lines')?.[1];
  if (rows.length < 2 || count !== rows.length || new Set(rows.map((m) => m[1])).size !== rows.length ||
      rows.length !== (ctx.goal.match(/\d+/g) || []).length) return;
  return rows.map(([, name, n]) => {
    const particle = /[가-힣]$/.test(name) && (name.charCodeAt(name.length - 1) - 0xac00) % 28 ? '은' : '는';
    return name + particle + ' ' + n + '명입니다.';
  }).join('\n');
}

// Only remove a label if the prompt identifies the language of that row.
// A colon in translated content can be meaningful.
function translationRequest(goal, requireUnlabeled = true) {
  if (!/번역/.test(goal) || (requireUnlabeled && !TaskEngine.omitLanguageLabels(goal))) return;
  const pair = /^[‘“'"]([^’”'"\n]{1,300})[’”'"][을를]\s*((?:[가-힣]{1,14}어(?:와|과|,)\s*)+[가-힣]{1,14}어)(?:로| 순)/.exec(goal);
  if (pair) return { source: pair[1], languages: pair[2].split(/(?:와|과|,)\s*/) };
}

function unlabelTranslations(goal, text, requireAlignment = false) {
  const job = translationRequest(goal);
  if (!job || typeof Intl.DisplayNames !== 'function') return text;
  // A language label can be a Markdown heading on the preceding line.
  // Still require a unique mapping for *every* row before removing labels.
  const rows = text.trim().replace(/^[ \t]*((?:\*\*)?[\p{L}\p{M}]+(?:\*\*)?[：:](?:\*\*)?)[ \t]*\r?\n(?=\S)/gmu, '$1 ')
    .split(/\r?\n/).filter((s) => s.trim());
  if (rows.length !== job.languages.length) return text;
  const ko = new Intl.DisplayNames('ko', { type: 'language' });
  const label = s => s.normalize('NFC').toLowerCase();
  const names = new Map();
  const codes = 'en es fr de it pt ru zh ja ko ar nl sv pl tr vi id hi th'.split(' ')
    .filter(code => job.languages.includes(ko.of(code)));
  const locales = [...new Set(['en', ...codes])].map(code => new Intl.DisplayNames(code, {type:'language'}));
  for (const code of codes) {
    const language = ko.of(code);
    names.set(language, [language, ...locales.map(locale => locale.of(code))].map(label));
  }
  const content = new Map();
  for (const [i, row] of rows.entries()) {
    const part = /^\s*(?:\*\*)?([\p{L}\p{M}]+)(?:\*\*)?\s*[:：](?:\*\*)?\s*(\S.*)$/u.exec(row);
    if (!part) return text;
    const matches = job.languages.filter(language => part[1] === language || names.get(language)?.includes(label(part[1])));
    if (matches.length !== 1) return text;
    const [name] = matches;
    if (!name || content.has(name) || (job.languages[i] !== name && (requireAlignment || !/순서대로/.test(goal)))) return text;
    content.set(name, part[2].trim());
  }
  const body = job.languages.map((name) => content.get(name)).join('\n');
  // A labelled first draft has not had an independent review. Leave
  // ambiguous headings and mismatched content for the reviewer.
  if (requireAlignment && (!translationContrast(job, body)?.aligned || duplicateTranslation(job, body))) return text;
  return body;
}

// Review and recovery must agree on the most recent requested shape.
function wantsTable({goal, choices = [], edits = []}) {
  const table = /(?:^|\s)표(?:로| 형식으로| 형태로)\s*(?:다시\s*)?(?:정리|작성|변환|바꿔|만들|생성)|(?:비교표|순위\s*테이블)(?:를|로)?\s*(?:생성|정리|작성|변환|수정|만들)|(?:^|\s)표\s*(?:생성|작성|만들)/;
  const release = /(?:^|\s)표(?:를|는)?\s*(?:말고|대신|없이|빼|제외|쓰지|만들지)|(?:^|\s)표를?\s*(?:문장|글|서술|목록|텍스트)으로/;
  const direct = [goal,...edits].join('\n');
  const format = [...choices].reverse().find(s => table.test(s) || release.test(s));
  return !!format && table.test(format) && !release.test(format) && !release.test(direct) &&
    !/한\s*문장|CSV|한\s*줄로|표가\s*아닌/i.test(direct);
}

function exhibitFacts(goal, text) {
  // Extract an object, a missing field and one independently stated feature.
  // A lack of attribution is not a consequence of the feature.
  if (!/전시\s*캡션/.test(goal) || /문장|한\s*줄|제외|빼고|빼줘|언급하지|말투|추가|추측해/.test(goal)) return;
  const facts = /^([가-힣0-9 ]{2,40})의\s*전시\s*캡션을?\s*(?:써|작성해|만들어)\s*줘[.!]\s*([가-힣]{2,12})[은는이가]\s*알\s*수\s*없고\s*([가-힣0-9 ]{2,50}[이가])\s*있어[.!]?(?:\s*[가-힣 ]{1,15}추정하지\s*마[.!]?)?$/.exec(goal);
  if (!facts) return;
  const [, object, field, feature] = facts;
  const featureTerms = feature.replace(/(?:이|가)$/, '').split(/\s+/)
    .map((word) => word.replace(/(?:에는|에)$/, ''));
  if (featureTerms.every((term) => text.includes(term)) && text.includes(field) && !/(?:이|가)\s*있어(?:서)?\s+.{1,20}(?:알\s*수\s*없|미상|불명)/.test(text)) return;
  return [object.trim(), field + ' 미상', feature.trim() + ' 있습니다.'].join('\n');
}

function unassignedSchedule(goal) {
  if (!/작업표/.test(goal) || !/담당자[는가]?\s*자료에\s*없/.test(goal) ||
      /추정|추천|배정|빈칸|공란|비워|담당자\s*제외|추가|바꾸|제거|변경|\d+월|매일/.test(goal)) return;
  const items = goal.split(/[.!?]/)[0].trim().split(/\s*,\s*/);
  const rows = items.map((s) => /^([가-힣 ]{1,36})[은는]\s*(\d{1,2})일(?:이야|이요|입니다)?$/.exec(s));
  if (rows.length < 2 || rows.some((m) => !m || +m[2] < 1 || +m[2] > 31) ||
      (goal.match(/\d+/g) || []).length !== rows.length || new Set(rows.map((m) => m[1])).size !== rows.length) return;
  return ['| 작업 | 날짜 | 담당자 |', '|---|---|---|',
    ...rows.map(([, name, day]) => '| ' + name + ' | ' + day + '일 | 미제공 |')].join('\n');
}

// The model reviewing its own work addresses the request ("사용자 요청을 모두
// 반영했습니다"). A finding in a report or a notice has the same headings but
// talks about its subject, so every paragraph must refer to the request.
function selfReview(note) {
  const blocks = note.split(/\n\s*\n/).filter(s => s.trim());
  // Figures are findings about the subject, not a comment on the answer.
  return blocks.length > 0 && blocks.every(block => !/\d\s*(?:%|개|명|원|건|대)/.test(block) &&
    /원문|초안|작성\s*(?:지시|기준|조건)|요구\s*사항|(?:제시|지정)(?:된|한)\s*조건|사용자(?:의|가)?\s*(?:요청|지시|요구)(?!\s*(?:처리|건수|량|응답))|요청(?:하신|한|된|에|의|을|과|대로|\s*(?:사항|조건|내용))|제공(?:된|한)\s*(?:자료|정보|내용)|제시됨|(?:문의|메일|본문|안내문?)\s*작성(?:함|됨)?[.。]?\s*$/.test(block) &&
    /반영|충족|일치|부합|유지|준수|포함|지켰|지킴|확인|작성|제시|근거|없|않/.test(block));
}
// A ready-made table or calculation may replace an answer only when that answer
// said nothing else. Advice or a note beside the figures belongs to the user.
function losesText(goal, before, after) {
  if (/(?:하고|주고|만들고|쓰고|함께)\s[^.\n]{0,24}(?:점|말|의견|이유|주의|설명|안내|소감|요약)[^.\n]{0,12}(?:써|적어|알려|작성|정리|넣어|덧붙)/.test(goal) ||
      /(?:의견|이유|주의|설명|문구|지킬\s*점|할\s*말|안내할\s*말)[^.\n]{0,12}도\s/.test(goal)) return true;
  if (/(?:와|과|및|,)\s*[^.\n]{0,10}(?:점|의견|이유|주의|설명|안내)[^.\n]{0,12}(?:써|적어|알려|작성|정리|넣어|덧붙)/.test(goal)) return true;
  const known = (goal + '\n' + after).replace(/\s/g, '');
  return before.split(/\r?\n|(?<=[.!?。])\s+/).some(line => {
    if (/^\s*\|/.test(line)) return false;
    const words = line.match(/[가-힣]{2,}/g) || [];
    return words.length >= 4 && words.filter(w => known.includes(w.slice(0, 2)) || known.includes(w.slice(0, -1))).length * 2 < words.length;
  });
}

// Identify a standalone editorial section, independent of the Markdown
// decoration used for its heading. Do not cut a requested rubric or example.
function editorialFooter(request, text) {
  if (/검토|검증|평가|판정|근거|수정\s*내역|작업\s*기록|인용|원문\s*그대로|대본|대화|번역|소설|코드|JSON/.test(request)) return;
  // Treat a trailing pair of reviewer fields as a block. A single
  // rationale in a letter, or a requested decision, is ordinary prose.
  const lines = text.trimEnd().split(/\r?\n/);
  const tail = lines.slice(-2).map(s => s.replace(/[*_#]/g,'').trim());
  const labels = tail.map(s => /^(?:검토\s*)?(근거|판정)\s*[:：]\s*\S/.exec(s)?.[1]);
  const pair = labels.includes('근거') && labels.includes('판정') &&
    selfReview(tail.join('\n'));
  if (/메일|초대|문의|안내문|공지|회신/.test(request)) {
    if (!/작성\s*기준|기준\s*요약/.test(request)) {
      const heading = lines.findIndex(s => /^\s*\[작성\s*기준\s*요약\]\s*$/.test(s));
      const notes = lines.slice(heading + 1).filter(s => s.trim());
      if (heading > 0 && notes.length && notes.every(s => /^\s*[-*•]\s+\S/.test(s)) &&
          notes.some(s => /상태\s*유지|원문|충족|조건\s*반영/.test(s)))
        return lines.slice(0, heading).join('\n').trimEnd() || undefined;
    }
    const marker = lines.findIndex((s,i) => i &&
      (/^[\s*_#]*근거[\s*_:：]*$/.test(s) ||
        (/^[\s*_#]*근거\s*및\s*확인\s*사항[\s*_:：]*$/.test(s) &&
         lines.slice(i+1).some(note => /사용자(?:의)?\s*(?:요청|지시)|원문과\s*일치/.test(note)))) &&
      /^\s*---\s*$/m.test(lines.slice(0,i).join('\n').trimEnd().split('\n').at(-1)));
    if (marker > 0 && lines.slice(marker+1).every(s=>!s.trim() || /^\s*[-*•]/.test(s)))
      return lines.slice(0,marker).join('\n').trimEnd().slice(0,-3).trimEnd() || undefined;
  }
  const disclaimer = /^(?:모든|위|본)\s*(?:내용|결과물|문서).{0,20}제공된\s*자료.{0,16}작성.{0,50}(?:지시|추가\s*정보).{0,22}(?:않습니다|없습니다)[.。]?$/.test(tail.at(-1)) ||
    (/인계|인수|공지|문의|안내문/.test(request) &&
     /^\[이\s*내용은\s*제공된\s*(?:정보|자료).{0,12}작성됨[.。]\s*추가\s*설명.{0,12}포함되지\s*않음[.。]?\]$/.test(tail.at(-1)));
  if (pair || disclaimer) {
    const body = lines.slice(0,pair ? -2 : -1).join('\n').trimEnd().replace(/\n\s*[-*_]{3,}$/, '').trimEnd();
    if (body) return body;
  }
  const heading = /^[ \t]*(?:#{1,6}[ \t]*)?[*_\[【]{0,4}(?:검토\s*(?:기준|결과|근거|메모|내역)|검증\s*(?:근거|결과)|자(?:체|가)\s*평가|수정\s*내역|기준\s*요약|확인\s*기준|Verification)[ \t*_:\]】：]*$/gm;
  for (const m of text.matchAll(heading)) {
    const body = text.slice(0,m.index).trimEnd().replace(/(?:^|\n)\s*(?:[-*_]{3,}|(?:안내문|초안|본문)\s*끝[.]?)\s*$/, '').trimEnd();
    const note = text.slice(m.index + m[0].length).slice(0,650);
    if (/확인\s*기준|Verification/.test(m[0]) &&
        (!/그림책|동화|시나리오/.test(request) || !/장면|scene/i.test(body) || !/원문|사용자/.test(note))) continue;
    if (/기준\s*요약/.test(m[0]) && !/검토\s*근거/.test(note)) continue;
    // Only the model's own review of the request may be cut. A section with
    // the same name in a report or a notice has findings or further content.
    const rest = text.slice(m.index + m[0].length).trim();
    if (!body || !selfReview(rest)) continue;
    const divided = /\n\s*(?:[-*_]{3,}|(?:안내문|초안|본문)\s*끝[.]?)\s*$/.test(text.slice(0,m.index));
    if (/^[ \t]*\|/m.test(rest)) continue;
    const titled = /^[ \t]*(?:#{1,6}[ \t]|\*\*[^*\n]+\*\*[ \t]*$)/m.test(rest);
    if (titled && !divided) continue;
    return body;
  }
}

// A rewritten instruction can have a different verb. Require a long shared
// prefix, an explicit imperative, and an independently structured answer.
function draftingRemnants(ctx, draft) {
  const request = [ctx.goal, ...(ctx.edits || [])].join('\n');
  if (ctx.source || /인용|대본|대화|번역|그대로\s*(?:옮|적|써)|코드|JSON|문제\s*포함|원문\s*포함|검토|점검|평가/.test(request)) return draft;
  let text = editorialFooter(request, draft) || draft;
  if (/그림책|동화|시나리오/.test(ctx.goal) && /장면/.test(ctx.goal) &&
      !ctx.edits?.length && !/주요\s*조건|서문|해설|확인\s*기준/.test(request)) {
    const sections = text.split(/^[ \t]*---[ \t]*\r?$/m);
    const scenes = sections.filter(s => (s.match(/^[ \t*#\d.]*?(?:장면|scene)\s*\d+/gim)||[]).length >= 2);
    const meta = s => /^(?:주요 조건\s*[:：]|해당 요청은|아래는 요청된|이 내용은 가상)/.test(s.trim()) &&
      !/["“”]|(?:장면|scene)\s*\d+/i.test(s) && /주인공 이름|창작|가상/.test(s);
    if (scenes.length === 1 && sections.every(s => s === scenes[0] || !s.trim() || meta(s))) text = scenes[0].trim();
  }
  // A local editor may echo the menu instructions and the choices envelope.
  // Only discard the entire prefix when its boundary and contents are known.
  if (/메뉴판/.test(ctx.goal) && !ctx.edits?.length && !/JSON|지시문|그대로/.test(request)) {
    const lines = text.split(/\r?\n/);
    const mark = JSON.stringify({ choices:ctx.choices || [] });
    const at = lines.findIndex(s => s.trim() === mark);
    if (at > 0 && at <= 2 && lines.slice(0,at).every(s =>
        /^(?:메뉴마다 이름을 원문 그대로|메뉴 이름이나 추천 문구로 재료)/.test(s.trim()))) {
      const menu = lines.slice(at+1).join('\n').trim();
      if (menu && !missingSubject(ctx.goal,ctx.choices || [],menu)) text = menu;
    }
  }
  if (/순위/.test(ctx.goal) && !ctx.edits?.length && !/요청문|질문도|포함해|요약/.test(ctx.goal)) {
    const echoed = /^([^\n]{1,180}순위[^\n]{0,28}표시해\s*줘[.。]\s*[^\n]+)\r?\n\s*([\s\S]+)$/.exec(text);
    if (echoed) {
      const pairs = s => Array.from(s.matchAll(/([가-힣]{1,20})\s*(\d+)개/g), m => m[1] + m[2]).sort();
      const source = pairs(ctx.goal);
      if (source.length > 1 && echoed[2].trim().split(/\r?\n/).every(line => /^(?:공동\s*)?\d+위\s/.test(line)) &&
          echoed.slice(1).every(s => pairs(s).join(',') === source.join(','))) text = echoed[2].trim();
    }
  }
  if (!/직전\s*결과|이전\s*결과|변경\s*전|수정\s*전/.test(request)) {
    const rest = text.replace(/^\s*[*#_ ]*(?:직전|이전)\s*결과[*_:： \t]*\r?\n\s*/, '');
    if (rest !== text && tableEvidence(rest)) text = rest;
  }
  if (/계산|식과\s*함께/.test(request) && /[0-9)]\s*[-+×÷*−]\s*\d+[^=\n]*=\s*\d+/.test(text)) {
    // A verbatim preamble may run into the answer on the same line. Keep
    // the whole answer, including its independently verified equation.
    const split = ctx.goal.trim().slice(0,-1).lastIndexOf('.') + 1;
    if (split && text.startsWith(ctx.goal.slice(0,split)) && !/\d/.test(ctx.goal.slice(split)) &&
        !/원문|문제|조건|가정|포함|설명|과정|그대로|풀이/.test([request,...(ctx.choices || [])].join('\n'))) {
      const proof = Grounding.quantities(ctx);
      const tail = text.slice(split).trim();
      const compact = s => s.replace(/\s/g,'').replace(/-/g,'−').replace(/\*/g,'×');
      if (proof?.remaining != null && proof.valid(tail) && compact(tail).includes(compact(proof.hint)) &&
          !TaskEngine.arithmetic(tail).length) text = tail;
    }
    const lines = text.split(/\r?\n/);
    if (lines.length === 2 && /계산해\s*줘[.!?]/.test(lines[0]) &&
        /^[\s(]*\d+[\d ×÷+*−()=\-.,]+[가-힣]{0,6}[.]?\s*$/.test(lines[1])) text = lines[1];
  }
  const match = /^([^\n]{14,600}(?:계산해|알려|작성해|구성해|만들어|정리해|써|짜)\s*(?:줘|주세요)[.!]?)[ \t]*\r?\n\s*([\s\S]+)$/.exec(text);
  // Remove a restated calculation after a headcount correction only if
  // the restatement is identical except for that single specified change.
  const correction = ctx.edits?.length === 1 && /계산해/.test(ctx.goal) &&
    /([가-힣]{2,10})[은는]\s*(\d+)명(?:으로|이야)/.exec(ctx.edits[0]);
  const revised = correction && ctx.goal.replace(new RegExp('(' + correction[1] + '\\s*)\\d+명'), (_,term) => term + correction[2] + '명');
  const echoed = match && (correction ? match[1] === revised : ctx.goal.startsWith(match[1].slice(0,14)));
  if (echoed &&
      /^(?:[*# ]*\d+[.)]\s|[|]|(?:계산\s*식|산식|결과|정답)\s*[:：])|[\d)]\s*=\s*[\d(]/m.test(match[2]))
    text = match[2].trim();
  if (/문의|공지|초대|안내문|메일|편지|답장/.test(ctx.goal) && !/후기|다음\s*작업/.test(request)) {
    if (!/요구사항|제안된\s*형식|작성\s*(?:과정|이유)|반복|여러\s*(?:개|통)/.test(request)) {
      const clean = text.split(/\r?\n/).filter(line =>
        !/^(?:(?:으?로|에서)\s*시작하는.{0,110}(?:요구사항|조건)과\s*일치합니다|제안된\s*형식에\s*맞춰.{0,50}작성합니다)[.。]?\s*$/.test(line.trim()));
      if (clean.length !== text.split(/\r?\n/).length && clean.join('').trim()) text = clean.join('\n').trimEnd();
      const blocks = text.split(/\n[ \t]*-{3,}[ \t]*\r?\n/).map(s=>s.trim());
      if (blocks.length >= 2 && blocks[0].length >= 30 && blocks[0] === blocks[1])
        text = blocks.slice(1).filter(Boolean).join('\n\n');
    }
    const audience = Grounding.invitationAudience(ctx,text);
    if (audience) text = text.replace(new RegExp(audience.target + '(?=(?:들)?\\s*(?:여러분|모임|행사|분들))','g'),audience.audience);
    if (!ctx.edits?.length && /미정|정해지지|확정되지/.test(ctx.goal) && !/추후|예정|알려드|다시\s*안내/.test(request)) {
      if (!/약속|결정하겠|확정하겠|결정할|확정할|하기로/.test(request)) {
        text = text.replace(/((?:장소|일시|일정|날짜|시간)[은는이가]?\s*(?:아직\s*)?(?:정해지지|확정되지|결정되지))\s*않았지만[,，]?\s*[^.!?\n]{0,28}(?:결정|확정)하겠습니다[.。]?/g,
          '$1 않았습니다.');
      }
      const rest = text.replace(/(^|[.!。]|\n)[ \t]*(?:[-*•]\s*)?(?:(?:자세한|정확한)\s*)?(?:일정|장소|일시|시간|날짜)(?:\s*(?:과|와|및)\s*(?:일정|장소|일시|시간|날짜))?(?:은|는)?\s*추후\s*(?:안내|공지|공유)(?:될)?\s*(?:예정입니다|것입니다)[.。]?[ \t]*(?=\n|$)/g, '$1');
      if (rest !== text && /미정|정해지지|확정되지/.test(rest)) text = rest.trimEnd();
    }
  }
  return text;
}

function vesselLesson({ goal, edits, source }) {
  return !source && !edits?.length && /수업|공방|워크숍|만들기\s*과정/.test(goal) &&
    !/기록|후기|일지|실제로|뾰족|날카/.test(goal) && /흙|도예|점토/.test(goal) &&
    /(?:꽂이|꽃병|화병|화분|필통|연필통|컵|그릇)(?:을|를)?\s*(?:만들|만드|제작|빚)/.test(goal);
}

function pointedBase(text) {
  return /(?:바닥|아래쪽|밑면|밑부분)[^\n.]{0,18}(?:뾰족하게|날카롭게)\s*(?:다듬|만들|깎|빚|하)(?!지\s*(?:않|말|마))/u.test(text);
}

function titleDescription({goal, rules = [], source, edits}, text) {
  if (source || edits?.length || !/제목\s*(?:후보\s*)?(?:\d+|두|세|네|다섯)\s*개/.test(goal) ||
      /설명|해설|소개|부제|줄거리|의미/.test(goal) || !rules.some(([op]) => op === 'items' || op === 'lines')) return false;
  return /^(?:\s*[-*•#\d.)]*\s*)(?:설명\s*[:：]|(?:이|해당|위)\s*(?:표지|제목|디자인|그림)(?:은|는|에는)\s+.+(?:입니다|이다|합니다|준다|습니다)[.。]?)\s*$/m.test(text);
}

// The editor sometimes returns just the modified section. Only splice it
// into a complete earlier document when its heading uniquely identifies it.
function restoreSection(ctx, text) {
  if (!ctx.reference?.length || ctx.source || ctx.edits?.length || /발췌|일부만|장면만|단계만|부분만/.test(ctx.goal)) return;
  const picture = /그림책|동화|이야기|시나리오/.test(ctx.goal) && /장면/.test(ctx.goal);
  if (!picture && !/수업|강의|워크숍|교육안/.test(ctx.goal)) return;
  // A numbered one-line scene can only replace the same numbered row in
  // an intact sequence. Never join a fragment to a different or partial list.
  const single = picture && /^(\d+)([.)])\s+([^\r\n]+)$/.exec(text.trim());
  if (single) {
    const match = /(\d+|두|세|네|다섯|여섯|일곱|여덟|아홉|열)\s*장면/.exec(ctx.goal);
    const count = match && (Number(match[1]) || '한 두 세 네 다섯 여섯 일곱 여덟 아홉 열'.split(' ').indexOf(match[1]) + 1);
    const before = ctx.reference.at(-1);
    const rows = before?.trim().split(/\r?\n/);
    if (!count || count < 2 || !rows || rows.length !== count || +single[1] > count ||
        !rows.every((s,i) => s.startsWith((i+1)+single[2]+' ') && s.trim().length>3) ||
        !rows.some(s => s.startsWith(single[1]+single[2]+' '))) return;
    rows[+single[1]-1] = text.trim();
    return rows.join(before.includes('\r\n') ? '\r\n' : '\n');
  }
  const sections = doc => [...doc.matchAll(picture ?
    /^[ \t#*_]*(?:scene|장면)\s*(\d+)[^\n]*/gim :
    /^[ \t#*_]*(?:\d+[.)]\s*[*_]*)?([^\n()]{1,60}\(\d+\s*분\))[*_ \t]*$/gm)];
  const part = sections(text);
  if (part.length !== 1 || part[0].index !== 0) return;
  const replacement = text.slice(part[0][0].length).trim();
  if (!replacement || /\n\s*[-*_]{3,}|^총\s*(?:소요\s*)?시간/m.test(replacement)) return;
  // A second edit may refer to the fragment instead of the complete draft.
  const previous = [...ctx.reference].reverse().find(s => sections(s).length >= 2);
  if (!previous) return;
  const all = sections(previous);
  const matches = all.filter(m => m[1].trim() === part[0][1].trim());
  if (matches.length !== 1) return;
  const at = matches[0];
  const start = at.index + at[0].length;
  const end = all[all.indexOf(at)+1]?.index;
  const tail = previous.slice(start,end);
  if (!end && /\n\s*(?:[-*_]{3,}|[*# ]*총\s*(?:소요\s*)?시간)/.test(tail)) return;
  const boundary = tail.match(/\s*$/)[0];
  return previous.slice(0,start) + '\n' + replacement + boundary + (end ? previous.slice(end) : '');
}

// A source can specify the weekday without choosing which week. Remove only
// the ungrounded qualifier or an isolated promise, never a mixed sentence.
function recoverNotice(ctx, text) {
  const {goal, edits = [], source} = ctx;
  if (source || edits.length || !/안내문|공지문|초대장/.test(goal) ||
      /일정표|계획표|상상|예시|가상|추천|직접\s*인용|그대로|번역|검토|약속/.test(goal)) return text;
  const days = new Set(goal.match(/[월화수목금토일]요일/g) || []);
  if (days.size !== 1 || /(?:다다음|다음|이번|금|차|지난|저번)\s*주/.test(goal)) return text;
  const clean = text.replace(/(^|[\s,:：])(?:다다음|다음|이번|지난|저번)\s*주\s*([월화수목금토일]요일)/g,
    (full, prefix, day) => days.has(day) && /날짜/.test(Grounding.issue(ctx,full)) ? prefix+day : full);
  const weather = /비가\s*(?:오면|올\s*경우)|우천\s*시/.test(goal) &&
    !/예보|변동|조정|변경|연기|기상/.test([goal,...(ctx.choices || [])].join('\n')) &&
    /(?:비가\s*오면|우천\s*시)[^.\n]{0,18}취소/.test(clean);
  const rest = clean.split('\n').filter(row => !weather ||
    !/^\s*[※*•-]\s*(?:비\s*예보\s*시\s*(?:활동|행사|진행)\s*(?:중단|취소)|날씨\s*변화에\s*따라\s*(?:계획|일정)\s*조정\s*가능)[.。]?\s*$/.test(row)
  ).filter(row =>
    !/^\s*(?:[-*•]\s*)?(?:참석\s*여부|세부\s*일정|자세한\s*사항|상세\s*일정|모임\s*장소|장소)[은는]?\s*(?:추후|따로|별도로|확인\s*후)\s*(?:공지|안내|공유)(?:합니다|드립니다|드리겠습니다|하겠습니다|됩니다|될\s*예정입니다)[.。]?\s*$/.test(row) ||
    !/약속/.test(Grounding.issue(ctx,row))
  ).join('\n').trimEnd();
  return rest.includes([...days][0]) && !Grounding.issue(ctx,rest) ? rest : text;
}

// Only remove complete copies in free-form menu prose. A shared subheading
// or serving instruction may legitimately belong to two different items.
function uniqueMenuText({goal, edits = [], choices = [], source}, text) {
  if (source || edits.length || !/메뉴판|메뉴\s*소개/.test(goal) ||
      /반복|인용|그대로|각각\s*두\s*번|재사용|번역/.test([goal,...choices].join('\n')) ||
      /[|\t]/.test(text)) return text;
  const key = s => s.trim().normalize('NFC');
  const named = row => {
    const title = /^(?:[-*•]\s+)?(.{1,40}?)(?:[은는]\s+|\s*[:：]\s*)\S/.exec(row.trim().replace(/\*\*/g,''))?.[1];
    return title && goal.includes(title);
  };
  const paragraphs = text.split(/(\r?\n(?:[ \t]*\r?\n)+)/);
  const blocks = new Set(), lines = new Set();
  let result = '', changed = false;
  for (let i = 0; i < paragraphs.length; i += 2) {
    const block = paragraphs[i];
    const rows = block.split(/\r?\n/);
    if (rows.some(named)) {
      if (blocks.has(key(block))) { changed = true; continue; }
      blocks.add(key(block));
    }
    const keep = rows.filter(row => {
      if (!named(row)) return true;
      if (lines.has(key(row))) { changed = true; return false; }
      lines.add(key(row));
      return true;
    });
    if (keep.length) result += (i ? paragraphs[i-1] : '') + keep.join(block.includes('\r\n') ? '\r\n' : '\n');
  }
  return changed && result.trim() ? result : text;
}

function repeatedRename(t, source, label) {
  const [old,name] = t.replacement || [];
  if (!name || !/이름만/.test(t.edits.at(-1) || '') || !source.includes(name) || source.includes(old)) return false;
  const target = /^(?:(?:이전|기존|앞선)\s*)?(?:(?:동화|이야기|소설)(?:의)?\s*)?(?:주인공(?:의)?\s*)?이름(?:을|만)?\s*([가-힣]{2,24}?)으?로\s*(?:변경|수정|바꾸기|교체)(?:하기)?$/.exec(label);
  return target?.[1] === name;
}

function storyExpansion(ctx, label) {
  if (ctx.source || !/동화|이야기|소설/.test(ctx.goal) ||
      /반복|되풀이|후렴|운율|글자|문장|장면\s*\d|대사|대본|인용|그대로|분량\s*유지/.test([ctx.goal,...(ctx.edits||[]),label].join('\n'))) return false;
  return /더\s*긴|길게|분량.{0,6}늘|이야기.{0,6}확장|내용.{0,6}늘/.test(label || '');
}

// Trim only a loop in newly appended prose. An existing sentence, a
// dialogue line, a destination or a distinct event is never shortened.
function storyWithoutLoop(ctx, draft) {
  const before = ctx.reference?.at(-1);
  const label = ctx.choices?.at(-1) || ctx.decisions?.at(-1)?.label || ctx.edits?.at(-1);
  if (!before || !draft.startsWith(before) || !storyExpansion(ctx,label) ||
      (ctx.edits?.length && !storyExpansion(ctx,ctx.edits.at(-1)))) return draft;
  const tail = draft.slice(before.length);
  if (!/^[ \t]+\S/.test(tail) || /[\n\r"'“”‘’「」]/.test(tail)) return draft;
  const sentences = tail.split(/(?<=\.)[ \t]+/);
  const keys = sentences.map(s=>{
    const action=/^ *([가-힣]{2,12}[이가은는]) (?:[가-힣]{1,6}(?:히|하게|스레)|천천히|다시|계속) ([가-힣]{1,8}(?:었다|았다|했다|갔다|왔다))\.$/.exec(s);
    return action && action[1]+' '+action[2];
  });
  const seen = new Map();
  keys.forEach((k,i)=>{
    if (!k) return;
    if (!seen.has(k)) seen.set(k,[]);
    seen.get(k).push(i);
  });
  const remove = new Set();
  for (const ids of seen.values()) {
    if (ids.length<3 || new Set(ids.map(i=>sentences[i].trim())).size===ids.length) continue;
    for (const i of ids.slice(1)) remove.add(i);
  }
  if (!remove.size || sentences.length-remove.size<3) return draft;
  return before + sentences.filter((_,i)=>!remove.has(i)).join(' ');
}

// Recode an explicit binary key, never infer a correct answer from the
// statement. Keep the model's question and explanation for fresh review.
function fitOxLabels({goal, choices = []}, text) {
  if (!/O\s*[/·]?\s*X\s*(?:문제|퀴즈|문항)/i.test(goal) ||
      !/정답.{0,12}해설.{0,12}(?:아래|하단|마지막)/.test(goal) ||
      /[AB]\s*[/·.)]|객관식|보기|기호|번호|숨기|없이|제외|말고|그대로|쓰지/i.test([goal,...choices].join('\n'))) return text;
  const rows = text.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (rows.length < 5) return text;
  const plain = s => s.replace(/\*\*|__/g,'').trim();
  const title = /^O\s*[/·]?\s*X\s*(?:퀴즈|문제|문항)$/i.test(plain(rows[0])) ? rows.shift() + '\n\n' : '';
  const question = rows.shift();
  if (!question || !/^(?:1[.)]\s*)?[^.!?。\n]+[.!?。？]$/.test(plain(question)) ||
      /^(?:[02-9]|\d{2,})[.)]|[OoXx○◯×⭕❌]\s*[/·]\s*[OoXx○◯×⭕❌]|정답|해설/.test(plain(question))) return text;
  const pair = rows.splice(0,2).map(s => /^([AB])[.):：]\s*(참|거짓)$/.exec(plain(s)));
  if (pair.length!==2 || !pair.every(Boolean) || pair[0][1]===pair[1][1] || pair[0][2]===pair[1][2]) return text;
  if (/^-{3,}$/.test(rows[0])) rows.shift();
  const key = /^정답(?:\s*[:：]\s*|\s+)([AB])\s+해설(?:\s*[:：]\s*|\s+)([^\n]+)$/.exec(rows.map(plain).join('\n'));
  if (!key || !key[2].trim() || /정답|해설/.test(key[2])) return text;
  const truth = pair.find(m => m[1]===key[1])[2];
  return title + question + ' (O/X)\n\n정답: ' + (truth==='참' ? 'O' : 'X') + '\n해설: ' + key[2];
}

function recoverDocument(ctx, draft, edited = false) {
  const { goal, edits = [], rules = [], source } = ctx;
  if (!draft || !goal || source || goal.length > 1600 || draft.length > 12000 ||
      /인용|그대로\s*(?:옮|적|써)|코드|JSON|직렬화|프로그램|정규식|원문\s*그대로/i.test([goal, ...edits].join('\n'))) return draft;
  const request = [goal, ...edits].join('\n');
  let text = draftingRemnants(ctx, draft);
  const instead = next => next && !losesText(request, text, next) ? next : undefined;
  if (!edits.length) text = fitOxLabels(ctx,text);
  text = recoverNotice(ctx, text);
  const restored = restoreSection(ctx,text);
  if (restored) text = draftingRemnants(ctx,restored);
  const keepTitle = !ctx.source && !edits.length && /제목/.test(goal) &&
    /^(.{2,120})\s+제목\s*유지$/.exec(ctx.choices?.at(-1) || '');
  if (keepTitle && !text.includes(keepTitle[1])) {
    const previous = ctx.reference?.at(-1);
    if (previous && previous.split(/\r?\n/).some(s => s.trim() === keepTitle[1]) &&
        rules.some(([op]) => op === 'lines' || op === 'items') && !TaskEngine.problems(rules,previous).length) text = previous;
  }
  // A follow-up can expand one selected title into a design description.
  // Recover an actual previous set only if it already contains that selection.
  if (titleDescription(ctx,text)) {
    const previous = ctx.reference?.at(-1);
    const chosen = ctx.choices?.at(-1);
    if (previous && chosen && !titleDescription(ctx,previous) && !TaskEngine.problems(rules,previous).length &&
        previous.split(/\r?\n/).map(s => s.trim()).some(s => s.length >= 3 && chosen.includes(s) && text.includes(s)))
      return previous;
  }
  if (!edits.length && /메뉴판|메뉴\s*소개/.test(goal) && !/신선한\s*(?:재료|원료|식재료)|반복/.test(goal)) {
    // Recover a partial, explicitly labelled update only when it identifies
    // exactly one row of a complete prior menu. Prior prose is not a source.
    const entry = /^\s*(?:[-*•]\s*)?\*{0,2}([가-힣A-Za-z0-9 ]{2,32})\*{0,2}\s*[:：]\s*\S/;
    const name = !text.trim().includes('\n') && entry.exec(text)?.[1]?.trim();
    if (name && goal.includes(name) && missingSubject(goal,ctx.choices || [],text)) {
      const before = ctx.reference?.at(-1)?.split(/\r?\n/);
      const matches = before?.filter(row => entry.exec(row)?.[1].trim() === name);
      if (matches?.length === 1 && before.length === 2 && before.every(row => {
        const title = entry.exec(row)?.[1].trim();
        return title && goal.includes(title);
      })) {
        const combined = before.map(row => row === matches[0] ? text.trim() : row).join('\n');
        if (!detailIssue(ctx,combined) && !Grounding.error(ctx,combined)) text = combined;
      }
    }
    const rows = text.split(/\r?\n/).map(row => row.trimEnd());
    // Keep a final standalone recommendation, but don't treat it as a menu item.
    const note = /^\s*\|\s*((?:두|각|모든)\s*(?:음료|메뉴|제품)[^|\n]{1,90}(?:보세요|보십시오|주세요)[.!]?)\s*\|$/.exec(rows.at(-1));
    if (note && rows.length >= 5 && tableEvidence(text) &&
        rows.slice(-3,-1).every(row => /^\s*\|[^|]+\|[^|]+\|$/.test(row)))
      text = [...rows.slice(0,-1), '', note[1]].join('\n');
    const keep = rows.filter(row => !/^\s*(?:두|모든)\s*(?:음료|메뉴|제품)(?:\s*모두)?\s+신선한\s*(?:재료|원료|식재료)(?:로|를)\s*(?:만든|사용한|만들었)[^.!?,\d]{0,22}[.。]?$/.test(row));
    const distinct = [...new Set(keep.filter(Boolean))];
    if (keep.length < rows.length && distinct.length >= 2 && !tableEvidence(text)) text = distinct.join('\n');
  }
  text = uniqueMenuText(ctx,text);
  // An editor may append a corrected step without deleting the old one.
  // Only drop a freestanding contradictory bullet, never a timed step.
  if (vesselLesson(ctx) && text.split(/[.!?。\n]/).some(step =>
      !/않|말고|마세요|아닌|없|금지|대신|아니|못/.test(step) &&
      /(?:바닥|밑면)을?\s*평평하(?:게|고)|평평한\s*(?:바닥|밑면)을?\s*(?:만들|빚|다듬|유지|확보)/.test(step))) {
    text = text.split('\n').filter(line => !(pointedBase(line) &&
      /^\s*[-*•]\s+(?:[^.,:：\d]{1,18}[:：]\s*)?(?:바닥|아래쪽|밑면|밑부분)(?:\s*끝)?을?\s*(?:뾰족하게|날카롭게)\s*(?:다듬|만들|깎|빚|하)기\.?\s*$/.test(line))).join('\n');
  }
  if (/(?:장면|동화|이야기|그림책)/.test(goal)) {
    text = storyWithoutLoop(ctx,text);
    const chunks = text.trim().split(/\r?\n/).filter((row) => row.trim());
    if (chunks.length > 1 && chunks.every((row,i) => row.trimStart().startsWith('["' + (i + 1) + '. ')))
      text = chunks.map((row) => row.trim().slice(2).replace(/"\]$/, '')).join('\n');
  }
  if (!/처음 요청/.test(request) && /^\s*(?:\*\*)?처음 요청(?:\*\*)?[ \t]*\n/.test(text)) {
    const content = text.trimStart().replace(/^(?:\*\*)?처음 요청(?:\*\*)?\s*/, '');
    const marker = /\n[ \t]*(?:\*\*)?(?:수정된 결과|최종 결과|결과물)(?:\*\*)?[ \t]*\n/.exec(content);
    if (content.startsWith(goal) && /^\s*\n/.test(content.slice(goal.length))) text = content;
    if (marker && !/처음 요청|직전 결과/.test(content.slice(marker.index + marker[0].length))) {
      const body = content.slice(marker.index + marker[0].length).trim();
      if (body && tableEvidence(body) && /표/.test(request)) text = body;
    }
  }
  // A copied prompt is not content. Trim only a complete leading instruction
  // followed by a separate answer, never a sentence in the middle of a work.
  for (const q of [goal, ...edits]) {
    const tail = text.trimStart().slice(q.length);
    if (q.length >= 8 && /(?:줘|마|주세요)[.!]?$/.test(q) && text.trimStart().startsWith(q) && /^[ \t]*\r?\n/.test(tail)) {
      const rest = tail.trim();
      if (rest) text = rest;
    }
  }
  if (/문의|공지|초대|안내문|메일|편지|답장/.test(goal) && !/검토|점검|평가|포함해|후기/.test(request)) {
    const boundary = /\n\s*(?:\[[^\]\n]{1,16}\]\s*\n\s*)?[*# ]*(?:결과 검토|자가 평가|검토 결과|수정 내역)[* ]*[:：]/.exec(text);
    if (boundary && boundary.index >= 12 && selfReview(text.slice(boundary.index + boundary[0].length))) text = text.slice(0, boundary.index).trimEnd();
  }
  if (/인계|메모|공지/.test(goal) && !/작성자|작성\s*(?:일|날짜)|서명|양식/.test(request)) {
    // Keep a name the user supplied, even without calling it the author.
    const signed = /(?:\n[ \t]*(?:---[ \t]*\n[ \t]*)?\[작성(?:자|일| 날짜)\s*[:：][^\]\n]{1,80}\][ \t]*)+\s*$/.exec(text);
    const words = signed?.[0].replace(/작성(?:자|일| 날짜)/g, '').match(/[가-힣A-Za-z\d]{2,}/g) || [];
    if (signed?.index > 0 && !words.some(w => request.includes(w))) text = text.slice(0, signed.index).trimEnd();
  }
  if (!edits.length && /번역/.test(goal)) return unlabelTranslations(goal, text, !edited);
  if (/번역|외국어|CSV|한\s*문단|문체|존댓말|없이\s*요약|형식만\s*유지/i.test(request)) return text;
  if (Grounding.error(ctx, text) || TaskEngine.arithmetic(text).length ||
      (Grounding.needsChart(ctx) && !/[█▇■]|mermaid|[|+]\s*[-=]{3}/.test(text))) {
    const result = instead(Grounding.calculatedText(ctx));
    if (result) return result;
  }
  if (!edits.length) {
    // Restore exact location wording only for the same explicitly named
    // subject. An unknown location does not imply a pending decision.
    const pair = Grounding.sharedState(ctx,text);
    if (pair?.conflict && !/미정/.test(goal) && (text.match(/위치\s*미정/g) || []).length === 1) {
      const names = pair.names.filter(name => goal.replace(/\s/g,'').includes(name + '은위치미상') ||
        goal.replace(/\s/g,'').includes(name + '는위치미상'));
      if (names.length === 1) {
        text = text.replace(/([가-힣]+\s+[가-힣]+?)([은는]|[* ]*[:：])\s*위치\s*미정(?=[.\s。]|입니다|이며|이고|이다|$)/g,
          (all, name) => name.replace(/\s/g,'') === names[0] ? all.replace(/미정$/, '미상') : all);
      }
    }
    const shared = pair?.conflict ? Grounding.sharedState(ctx,text) : pair;
    if (shared && !shared.conflict && shared.names.every(name => text.replace(/\s/g,'').includes(name)) &&
        !/아니|아닙|해제|취소|여부|추정|풀렸|미봉인|한\s*문장|한\s*줄|줄로|표로/.test(text + request) &&
        !tableEvidence(text) && text.includes(shared.state)) {
      text = text.trimEnd() + '\n두 ' + shared.noun + ' 모두 ' + shared.state + ' 상태입니다.';
    }
    const alt = /^([^.!?\n]{6,180}있는)\s*(그림|사진|이미지)의\s*대체\s*텍스트를\s*한\s*문장으로/.exec(goal);
    // A repeated instruction may have omitted the image noun. Only a
    // verbatim scene from the request can become a candidate description.
    if (alt && !ctx.source && text.startsWith(alt[1]) &&
        !/추가|삽입|편집|합성|변경|인용|프롬프트|지시문|번역|포함|생략|제외|글자|그대로|유지/.test([goal,...(ctx.choices || [])].join('\n'))) {
      const tail = text.slice(alt[1].length);
      const copy = /^\s*(?:(?:그림|사진|이미지)의\s*)?대체\s*텍스트는\s*/.exec(tail);
      const rest = copy && tail.slice(copy[0].length);
      if (/^\s*(?:(?:그림|사진|이미지)의\s*)?대체\s*텍스트를\s*한\s*문장으로\s*(?:작성해|써)\s*(?:줘|주세요)[.。]?\s*$/.test(tail) ||
          (rest && rest.startsWith(alt[1]) && /^\s*(?:그림|사진|이미지)입니다[.。]?\s*$/.test(rest.slice(alt[1].length))))
        return alt[1] + ' ' + alt[2] + '입니다.';
    }
    if (alt && !/추가|삽입|편집|합성|변경/.test(goal) &&
        /(?:추가한|추가된|덧그린|삽입한|추가했|추가하여|추가해)/.test(text)) return alt[1] + ' ' + alt[2] + '입니다.';
    const whole = Grounding.wholeDocument(goal);
    if (!whole && /계량표/.test(goal)) {
      const table = Grounding.quantities(ctx)?.measuredTable;
      if (table && (!tableEvidence(text) || Grounding.quantityIssue(ctx, text)) && instead(table)) return table;
    }
    if (/대화|대본/.test(goal)) {
      const proof = /(?:직원|상담원|담당자)[이가은는].{0,35}?\s([가-힣]{2,10})[을를]\s*요청/.exec(goal)?.[1];
      const lines = text.split(/\r?\n/);
      if (proof && lines.some((line) => /^\s*\**(?:직원|담당자|상담원)[* ]*[:：]/.test(line) &&
          line.includes(proof) && /(?:보내|제출해|첨부해)\s*주(?:세요|실|시겠)/.test(line))) {
        text = lines.map((line) => {
          if (!/^\s*\**고객(?:님)?[* ]*[:：]/.test(line)) return line;
          const question = /[ \t]+([^.!?？]+(?:보내|제출해|첨부해)\s*주(?:세요|실|시겠)[^.!?？]*[?？])\s*$/.exec(line);
          if (!question || !question[1].includes(proof) || !/[.!?？]$/.test(line.slice(0, question.index))) return line;
          return line.slice(0, question.index);
        }).join('\n');
      }
    }
    const times = conflictingTimes(goal);
    if (times && !/\d+\s*시/.test(text) && /확인|문의/.test(text) && !/한\s*문장|줄|제목만/.test(goal)) {
      const detail = times.map(({ name, hour }) => name + '에는 ' + hour + '시').join(', ') + '로 안내되어 있습니다.';
      // Keep the subject and the greeting above the added fact.
      const rows = text.split('\n');
      let at = 0;
      while (at < rows.length - 1 && (!rows[at].trim() || /^\s*[*#]*\s*(?:제목|받는\s*(?:사람|분)|수신)\s*[*]*\s*[:：]|안녕하(?:세요|십니까)[.!]?\s*$|(?:님|귀하|담당자)(?:께|에게)?[,.]?\s*$/.test(rows[at]))) at++;
      rows.splice(at,0,detail);
      text = rows.join('\n');
    }
    if (!whole && !tableEvidence(text)) text = instead(unassignedSchedule(goal) || weekdayTable(goal)) || text;
    if (!whole && /진행표|시간표|일정표/.test(goal)) {
      const existing = tableEvidence(text) || /^\s*\|/m.test(text);
      const selections = [...(ctx.choices || []), ...(ctx.decisions || []).map(d => d.label)];
      const formattingOnly = label => {
        if (/^(?:시간|시각)\s*(?:배분|배정|계산)?\s*(?:점검|확인|검산)$/.test(label)) return true;
        if (/^(?:시간|시각)\s*구간과\s*활동\s*(?:분량|시간)의?\s*일치\s*(?:여부\s*)?(?:검사|확인|점검)(?:\s*후\s*조정)?$/.test(label)) return true;
        const format = /^(?:표\s*형식으로|표로)\s*(?:([가-힣 ]{2,40}?)\s+)?(?:기록\s*)?(?:만들기|작성|정리)$/.exec(label);
        return format && (!format[1] || goal.includes(format[1]));
      };
      if ((!existing && !selections.length) ||
          (existing && selections.every(formattingOnly) && (TaskEngine.timeIssue(ctx, text) || TaskEngine.arithmetic(text).length))) {
        const schedule = allocatedSchedule(goal, existing ? text : '');
        if (schedule && !TaskEngine.timeIssue(ctx, schedule) && !TaskEngine.arithmetic(schedule).length && instead(schedule)) return schedule;
      }
    }
    const signs = routeSigns(ctx);
    if (!whole && signs && (TaskEngine.problems(rules, text).length || routeMismatch(signs, text)) && instead(signs)) return signs;
    text = balancedLesson(ctx, text) || text;
    const role = /(?:^|\s)([가-힣]{2,16})[이가]\s+(?:나오는|등장하는)\s+(?:그림책|동화|이야기)/.exec(goal);
    const hero = /주인공\s*이름(?:은|이)\s*([가-힣]{1,16}?)(?:이야|야|입니다)[.! ]*$/.exec(goal);
    // "친구들" names a group, so it cannot precede one character's name.
    if (role && !/들$/.test(role[1]) && hero && !text.includes(role[1]) && !/여러|대신|제외|숨겨|추측|두\s*명/.test(goal)) {
      const mention = new RegExp('(^|\\s)(' + hero[1] + ')(?=[이가은는을를의와과\\s.,])', 'm');
      text = text.replace(mention, '$1' + role[1] + ' $2');
    }
    const at = TaskEngine.arrival(ctx);
    const asTable = wantsTable(ctx);
    if (!whole && at && asTable && (!tableEvidence(text) || TaskEngine.timeIssue(ctx, text)))
      return ['| 출발 시각 | 이동 시간 | 도착 시각 |','|---|---|---|',
        '| ' + at.departure + ' | ' + at.duration + '분 | ' + (at.tomorrow ? '다음 날 ' : '당일 ') + at.display + ' |'].join('\n');
    if (!whole && at && TaskEngine.timeIssue(ctx, text) && !/표로|풀이|계산식|초|며칠/.test(goal)) {
      const timing = /(?:시각|시간|결과|답)만|한\s*(?:줄|문장)|\d+\s*글자/.test(goal) ? '' :
        '출발 ' + at.departure + ' · 이동 ' + at.duration + '분\n';
      return timing + '도착 시각은 ' + (at.tomorrow ? '다음 날 ' : '당일 ') + at.display + '입니다.';
    }
    if (!whole && /순서/.test(goal) && /한\s*줄/.test(goal) && !/설명|이유|예시/.test(goal)) {
      const chain = orderedChain(goal);
      if (chain) return chain;
    }
    const rank = rankFacts(ctx);
    const copied = goal.match(/^([^\n.!?]{8,180}줘[.!])/)?.[1];
    if (!whole && rank && plainRanking(goal,text,rank) &&
        (asTable || /^\s*\d+[.)]\s+/m.test(text) || Office.rankIssue(ctx, text) || rankConflict(ctx,text,rank) ||
         Grounding.quantityIssue(ctx, text) || (copied && text.trimStart().startsWith(copied))))
    { const ranking = instead(rankedCounts(rank,asTable)); if (ranking) return ranking; }
  }
  if (!edits.length) text = exhibitFacts(goal, text) || text;
  const pair = TaskEngine.quotedEdit(edits.at(-1) || '');
  if (pair && rules.some(([op, word]) => op === 'each' && word === pair[1]) &&
      rules.some(([op, word]) => op === 'omit' && word === pair[0])) {
    const updated = TaskEngine.replacementText(text, pair);
    if (updated && !TaskEngine.problems(rules, updated).length) text = updated;
  }
  const roster = rosterSentences(ctx);
  if (roster && !matchesRoster(roster, text) && instead(roster)) return roster;
  const sorted = datedRows(ctx, text);
  if (sorted) text = sorted;
  const count = TaskEngine.itemFormat(ctx).count;
  if (count && /개만\s*남/.test(edits.at(-1) || '') && !/제외|마지막|끝에서|가운데/.test(edits.at(-1))) {
    const rows = text.trim().split(/\r?\n/);
    if (rows.length > count && rows.every((s, i) => parseInt(s, 10) === i + 1 && /^\s*\d+[.)]\s+\S/.test(s))) {
      const kept = rows.slice(0, count).join('\n');
      if (!TaskEngine.problems(rules, kept).length) return kept;
    }
  }
  // Merge a localized line edit only by its explicit positional constraint.
  const rows = text.trim().split(/\r?\n/);
  const positions = rules.filter(([op]) => op === 'lineStart');
  if (rows.length === 1 && positions.length > 1 && !edits.length) {
    const slot = positions.find(([, prefix]) => rows[0].startsWith(prefix));
    const old = ctx.reference?.at(-1)?.split(/\r?\n/);
    if (slot && old?.length === positions.length && !TaskEngine.problems(rules, old.join('\n')).length) {
      old[slot[2] - 1] = rows[0];
      if (!TaskEngine.problems(rules, old.join('\n')).length) return old.join('\n');
    }
  }
  return text;
}

// Ambiguous event time is a source comparison, never a scheduling decision.
function conflictingTimes(goal) {
  if (!/문의/.test(goal) || !/확정하지|어느\s*쪽|서로\s*다|상이/.test(goal) || /오전|오후|분|시차|달라진|변경/.test(goal)) return;
  const facts = [...goal.matchAll(/(?:^|[,\s])([가-힣]{1,16})에는\s*(\d{1,2})시(?!간)/g)];
  if (facts.length !== 2 || facts[0][1] === facts[1][1] || +facts[0][2] === +facts[1][2] ||
      facts.some((m) => +m[2] > 23) || (goal.match(/\d+\s*시/g) || []).length !== 2) return;
  return facts.map(([, name, hour]) => ({ name, hour }));
}

function weekdayTable(goal) {
  if (!/순서표|당번표|분담표/.test(goal) || /미정|교대|제외|격주|매월|바뀌|변경|\d/.test(goal)) return;
  const groups = goal.match(/((?:[월화수목금토일]요일\s+[가-힣]{2,15}\s*,\s*)+[월화수목금토일]요일\s+[가-힣]{2,15})[이가]\s+([가-힣 ]{2,40})\s+(?:순서표|당번표|분담표)/);
  if (!groups) return;
  const pairs = groups[1].split(/\s*,\s*/).map((s) => s.split(/\s+/));
  if (pairs.length !== (goal.match(/요일/g) || []).length || new Set(pairs.map(([day]) => day)).size !== pairs.length) return;
  return [groups[2].trim() + ' 순서표', '', '| 요일 | 담당자 |', '|---|---|',
    ...pairs.map(([day, name]) => '| ' + day + ' | ' + name + ' |')].join('\n');
}

function routeMismatch(signs, text) {
  const rows = text.replace(/[*_#]/g, '').split(/\r?\n/).filter(s => s.trim());
  const expected = signs.split('\n');
  if (rows.length !== expected.length) return true;
  return expected.some((line, i) => {
    const [arrow, direction, target] = line.split(' ');
    const landmark = arrow === '↑' ? direction.replace(/까지$/, '') : target;
    return !rows[i].includes(landmark) || !rows[i].includes(arrow);
  });
}

function routeSigns(ctx) {
  if (!ctx.rules?.some(([op, word, count]) => op === 'itemSymbol' && word === '화살표' && count === 3) ||
      !/표지/.test(ctx.goal) || /우회|금지|말고|아니|돌아서|층|[0-9]+\s*m|영어|번역|다국어|제목|추가/.test(ctx.goal)) return;
  const path = ctx.goal.match(
    /에서\s*(왼쪽|오른쪽)\s*([가-힣]{2,20})[을를]\s*따라\s*([가-힣]{2,20})까지\s*(?:간\s*뒤|가서|이동한\s*뒤)\s*(왼쪽|오른쪽)\s*([가-힣]{2,20})(?:으로|로)\s*들어/
  );
  if (!path) return;
  const [, start, corridor, waypoint, end, destination] = path;
  const arrow = (s) => s === '왼쪽' ? '← ' : '→ ';
  return [arrow(start) + start + ' ' + corridor, '↑ ' + waypoint + '까지 직진', arrow(end) + end + ' ' + destination + ' 입장'].join('\n');
}

// Only an explicit leftover may absorb the difference in a fixed timeline.
function allocatedSchedule(goal, draft) {
  if (!/진행표|시간표|일정표/.test(goal) || /오전|오후|병행|동시|겹치|휴식|최소|최대|제외/.test(goal)) return;
  // A positional instruction can override the order of duration mentions.
  // In that case, never derive the running order by scanning the list.
  if (/먼저|우선|사이|중간|마지막|맨\s*(?:앞|뒤)|순서|첫\s*번째|앞서|다음에|이전에|이후에/.test(goal)) return;
  const bounds = goal.match(/(\d{1,2})시부터\s*(\d{1,2})시까지/);
  const rest = goal.match(/나머지(?:는|를)\s*([가-힣]{1,20}?)(?:이야|야|로\s*해|입니다|로\s*배정)[.!?]?\s*$/);
  if (!bounds || !rest || +bounds[2] <= +bounds[1] || +bounds[2] > 24) return;
  const parts = [...goal.matchAll(/(?:^|[.,\s])([가-힣]{1,20})\s+(?:(\d+)\s*(?:개|회)(?:는|를)?\s*각각\s*)?(\d+)\s*분/g)];
  if (parts.length < 2 || parts.length !== (goal.match(/분/g) || []).length ||
      (goal.match(/\d+/g) || []).length !== 2 + parts.length + parts.filter((m) => m[2]).length) return;
  const time = (m) => [Math.floor(m / 60), m % 60].map((v) => String(v).padStart(2, '0')).join(':');
  const rows = [];
  let now = +bounds[1] * 60;
  const add = (name, minutes) => {
    rows.push({start:time(now), end:time(now + minutes), name, minutes});
    now += minutes;
  };
  for (const [, name, n, duration] of parts) {
    const count = Number(n || 1);
    if (!count || count > 24 || !+duration) return;
    for (let i = 1; i <= count; i++) add(name + (count > 1 ? ' ' + i : ''), +duration);
  }
  const available = +bounds[2] * 60 - now;
  if (available <= 0) return;
  add(rest[1], available);
  if (!draft) return ['| 시간 | 활동 | 소요 시간 |', '|---|---|---|',
    ...rows.map(r => '| ' + r.start + '~' + r.end + ' | ' + r.name + ' | ' + r.minutes + '분 |')].join('\n');
  // Only adjust clock and minute cells in a matching proposed schedule.
  // An extra column, changed activity or note may carry another constraint.
  if (!/만들|작성|구성|짜/.test(goal) || /이미|기록|실제|추정|대신|정정|약\s*\d|이내|이상|검토|인용/.test(goal)) return;
  const lines = draft.split(/\r?\n/);
  const head = lines.findIndex(s => /^\s*\|\s*(?:시작\s*)?(?:시간|시각)\s*\|\s*활동\s*\|\s*소요(?:\s*시간)?\s*\|\s*$/.test(s));
  const end = head + 2 + rows.length;
  if (head < 0 || head > 2 || lines.length < end ||
      lines.slice(0, head).some(s => /[\d|]/.test(s)) ||
      !/^\s*\|(?:\s*:?-{3,}:?\s*\|){3}\s*$/.test(lines[head+1])) return;
  const startOnly = /시작/.test(lines[head]) || /시작\s*(?:시각|시간)만/.test(goal);
  let ranges;
  for (const [i, r] of rows.entries()) {
    const index = head + 2 + i;
    const match = /^(\s*\|\s*)\d{1,2}:\d\d(?:(\s*[~∼～–—-]\s*)\d{1,2}:\d\d)?(\s*\|\s*([^|]+?)\s*\|\s*)\d+(\s*분\s*\|\s*)$/.exec(lines[index]);
    if (!match || match[4] !== r.name || (i && ranges !== !!match[2])) return;
    ranges = !!match[2];
    const interval = !ranges && startOnly ? '' : (match[2] || '~') + r.end;
    lines[index] = match[1] + r.start + interval + match[3] + r.minutes + match[5];
  }
  // Correct only a linked calculation block. Unknown notes, extra rows
  // or an allocation to a different activity require review.
  if (lines.length > end) {
    const total = (+bounds[2] - +bounds[1]) * 60;
    let heading = false;
    for (let i = end; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (!heading && /^#*\s*\**계산\s*(?:근거|과정)\**$/.test(line)) {
        heading = true;
        continue;
      }
      if (!heading) return;
      const sum = /^([-*•]\s*총\s*(?:활동\s*)?시간\s*[:：]\s*)\d+(?:\s*\+\s*\d+)+\s*=\s*\d+분$/.exec(line);
      const clock = /^([-*•]\s*(시작|종료)\s*시각\s*[:：]\s*)\d{1,2}:\d\d$/.exec(line);
      const left = /^([-*•]\s*남은\s*시간\s*[:：]\s*)\d+분?\s*[-−]\s*\d+분?\s*=\s*\d+분(\s*→\s*([가-힣]+)\s+(?:활동으로|활동에)\s*사용)?$/.exec(line);
      let corrected;
      if (sum) corrected = sum[1] + rows.map(r=>r.minutes).join(' + ') + ' = ' + total + '분';
      else if (clock) corrected = clock[1] + (clock[2] === '시작' ? rows[0].start : rows.at(-1).end);
      else if (left && (!left[3] || left[3] === rest[1]))
        corrected = left[1] + total + '분 - ' + (total - available) + '분 = ' + available + '분' + (left[2] || '');
      else if (/^[-*•]\s*(?:각\s*)?(?:활동|일정|단계)[은는이가]\s*(?:순차적으로|차례대로|순서대로)\s+[가-힣 ]+[.]?$/.test(line) &&
          !/제외|변경|추가|예외|먼저/.test(line)) continue;
      else return;
      lines[i] = lines[i].replace(line,corrected);
    }
  }
  return lines.join(draft.includes('\r\n') ? '\r\n' : '\n');
}

// A proposed lesson plan is editable. Do not rebalance a historical record
// or a lesson with user-assigned durations per activity.
function balancedLesson(ctx, draft) {
  if (ctx.edits?.length || !/수업|강의|워크숍|워크샵/.test(ctx.goal) ||
      !/짜|구성|계획|만들|작성/.test(ctx.goal) || /이미|기록|실제|최소|최대|약\s*\d|시간|이내|이상/.test(ctx.goal)) return;
  const requested = [...ctx.goal.matchAll(/(\d+)\s*분/g)];
  const sections = [...draft.matchAll(/^[ \t*#]*(\d+)(?:\s*단계[:： ]|[.)]\s)[^\n]*?(?:[（(]\s*|\s+[-–—]\s*|[:：]\s*)(\d+)\s*분[ \t]*[)）]?(?=[* \t]*(?:[:：][^\r\n]*)?\r?$)/gm)];
  const first = draft.replace(/[*_#]/g, '').split(/\r?\n/).find(s => /^\s*\d+[.)]/.test(s));
  const start = TaskEngine.suppliesHeading(first) ? 2 : 1;
  if (requested.length !== 1 || sections.length < 2 || sections.length > 50 ||
      ctx.choices?.some(s=>/\d+\s*분|시간\s*유지|그대로/.test(s)) ||
      sections.some(([line, n, m], i) => +n !== i + start || +m < 1 || /선택|병행|동시|추가\s*시간/.test(line)) ||
      !TaskEngine.timeIssue(ctx, draft) || /\d+:\d+|(?:~|∼)\s*\d+\s*분/.test(draft)) return;
  let section = sections.at(-1);
  const delta = +requested[0][1] - sections.reduce((a, m) => a + +m[2], 0);
  if (!delta || delta > +section[2]) return;
  // Never delete cleanup to balance a proposed workshop. If the final
  // interval would disappear, only trim a single unambiguous practice slot.
  if (+section[2] + delta <= 0) {
    if (!vesselLesson(ctx) || ctx.choices?.some(s=>/분|시간|유지|그대로/.test(s)) ||
        !/마무리|정리/.test(section[0]) || ctx.source) return;
    const ordered = [...sections].sort((a,b)=>+b[2]-a[2]);
    section = ordered[0];
    if (+section[2] === +ordered[1][2] || +section[2] + 2*delta < 0 ||
        !/제작|실습|몸통|만들기|빚기/.test(section[0])) return;
  }
  const remaining = +section[2] + delta;
  const adjusted = draft.slice(0, section.index) + section[0].replace(/\d+(?=\s*분[ \t]*[)）]?$)/, String(remaining)) +
    draft.slice(section.index + section[0].length);
  if (!TaskEngine.timeIssue(ctx, adjusted)) return adjusted;
}
