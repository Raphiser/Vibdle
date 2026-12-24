'use strict';

// "2026. 12. 24." is a date, "[장소]: 시청" is a label and "9시~12시" is a
// range. Markdown would read them as a list, a link target and a deletion.
const answerTokens = {
  def: (src) => (/^ {0,3}\[[^\]]+\]:\s*<?(?:https?:|mailto:|www\.|[/#])/i.test(src) ? false : undefined),
};
function keepDates(value) {
  let fence = '';
  return value.split('\n').map((line) => {
    const mark = line.match(/^\s*(?:[-*+>]\s+)*(`{3,}(?=[^`]*$)|~{3,})/)?.[1];
    if (mark && (!fence || (mark[0] === fence[0] && mark.length >= fence.length))) fence = fence ? '' : mark;
    return fence || mark ? line : line.replace(/^( {0,3}(?:[-*+>]\s+)*\d{1,4})\.(?=\s*\d{1,2}\.(?:\s|$))/, '$1\\.');
  }).join('\n');
}

// Render text formatting only. A model cannot create navigation, executable
// markup, form controls, or external image requests in the workspace.
function answerBody(value) {
  const node = element('div', undefined, 'answer');
  try {
    const renderer = new marked.Renderer();
    renderer.checkbox = ({ checked }) => (checked ? '☑ ' : '☐ ');
    // Models write <br> for a line break inside a table cell. Other tags stay text.
    renderer.html = ({ text }) => /^<br\s*\/?>$/i.test(text.trim()) ? '<br>'
      : text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    // Keep numbers that skip ahead, such as "2." then "5.". A list written as
    // "1. 1. 1." still counts up.
    renderer.list = function (list) {
      const numbers = list.ordered ? list.items.map((item) => Number(/^\s*(\d{1,9})[.)]/.exec(item.raw)?.[1] ?? NaN)) : [];
      const skips = numbers.length > 1 && numbers.every((n, i) => !i || n > numbers[i - 1]) &&
        numbers.some((n, i) => i && n !== numbers[i - 1] + 1);
      const tag = list.ordered ? 'ol' : 'ul';
      const start = list.ordered && list.start !== 1 && list.start !== '' ? ' start="' + Number(list.start) + '"' : '';
      return '<' + tag + start + '>\n' + list.items.map((item, i) =>
        skips ? this.listitem(item).replace('<li>', '<li value="' + numbers[i] + '">') : this.listitem(item)).join('') + '</' + tag + '>\n';
    };
    renderer.image = ({ text }) => renderer.html({ text });
    renderer.link = ({ text, href }) =>
      renderer.html({ text: [text, 'mailto:' + text, 'http://' + text].includes(href) ? text : text + ' (' + href + ')' });
    renderer.del = function ({ raw, tokens }) {
      const text = this.parser.parseInline(tokens);
      return raw.startsWith('~~') ? '<del>' + text + '</del>' : '~' + text + '~';
    };
    const html = new marked.Marked({ gfm: true, breaks: true, tokenizer: answerTokens }).parse(keepDates(value), { renderer });
    node.append(
      DOMPurify.sanitize(html, {
        RETURN_DOM_FRAGMENT: true,
        ALLOWED_TAGS: [
          'p',
          'br',
          'strong',
          'em',
          'del',
          'h1',
          'h2',
          'h3',
          'h4',
          'h5',
          'h6',
          'ul',
          'ol',
          'li',
          'blockquote',
          'pre',
          'code',
          'hr',
          'table',
          'thead',
          'tbody',
          'th',
          'tr',
          'td',
        ],
        ALLOWED_ATTR: ['start', 'value'],
        ALLOW_DATA_ATTR: false,
        ALLOW_ARIA_ATTR: false,
      })
    );
    for (const table of node.querySelectorAll('table')) {
      const wrap = element('div', undefined, 'table-wrap');
      table.replaceWith(wrap);
      wrap.append(table);
    }
  } catch {
    node.append(element('p', value, 'message-text'));
  }
  return node;
}

function downloadText(name, text, type = 'text/plain', generated = false) {
  const url = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' }));
  const link = element('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  notifyUser(name + ' 다운로드를 요청했어요.' + (generated ? ' 생성형 AI가 작성한 내용은 사용 전에 확인하세요.' : ''));
}

async function copyAnswer(text, html) {
  try {
    if (html && window.ClipboardItem)
      await navigator.clipboard.write([new ClipboardItem({
        'text/plain': new Blob([text], { type: 'text/plain' }),
        'text/html': new Blob([html], { type: 'text/html' }),
      })]);
    else await navigator.clipboard.writeText(text);
    notifyUser('복사했어요.');
  } catch {
    const field = element('textarea', undefined, 'preview-text');
    field.value = text;
    field.readOnly = true;
    openDialog('복사할 내용을 선택했어요', [field, element('p', 'Ctrl 또는 ⌘ 키와 C를 눌러 복사하세요.')], true);
    field.select();
  }
}

// List numbers are drawn by the browser, so innerText leaves them out.
function bodyText(body) {
  const copy = body.cloneNode(true);
  copy.style.whiteSpace = getComputedStyle(body).whiteSpace;
  for (const item of copy.querySelectorAll('li')) {
    const list = item.parentElement;
    let depth = 0;
    for (let up = list.parentElement; up && up !== copy; up = up.parentElement) if (/^[OU]L$/.test(up.tagName)) depth++;
    const mark = element('span', '  '.repeat(depth) +
      (list.tagName === 'OL' ? (item.hasAttribute('value') ? item.value : list.start + Array.from(list.children).indexOf(item)) + '. ' : '- '));
    mark.style.whiteSpace = 'pre';
    const first = item.firstChild;
    (first?.tagName === 'P' ? first : item).prepend(mark);
  }
  for (const cell of copy.querySelectorAll('td,th')) guardCell(cell);
  document.body.append(copy);
  const text = copy.innerText;
  copy.remove();
  return text;
}

// A spreadsheet runs a pasted cell that starts like a formula.
const startsFormula = (value) => /^[=+@-]/.test(value) && !/^[+-](?:[₩$€¥]?\d[\d,.]*\s?[%\p{L}°℃]*)?$/u.test(value);
function guardCell(cell) {
  if (startsFormula(cell.textContent.trim())) cell.prepend("'");
}

// Word and Hangul keep headings, tables and bold text from this copy.
function bodyHtml(body) {
  const copy = body.cloneNode(true);
  for (const cell of copy.querySelectorAll('td,th')) guardCell(cell);
  for (const wrap of copy.querySelectorAll('.table-wrap')) wrap.replaceWith(...wrap.childNodes);
  for (const table of copy.querySelectorAll('table')) {
    table.setAttribute('border', '1');
    table.setAttribute('cellspacing', '0');
    table.setAttribute('cellpadding', '4');
  }
  return copy.innerHTML;
}

function tableText(table) {
  return Array.from(table.rows, (row) =>
    Array.from(row.cells, (cell) => {
      const value = cell.innerText.replace(/[\r\n\t]/g, ' ').trim();
      return startsFormula(value) ? "'" + value : value;
    }).join('\t')
  ).join('\n');
}

function copyActions(actions, body, question = false) {
  if (!question)
    actions.append(
      localButton(
        '본문 복사',
        () => copyAnswer(bodyText(body), bodyHtml(body)),
        'Copy'
      )
    );
  const tables = Array.from(body.querySelectorAll('table'));
  if (tables.length)
    actions.append(localButton('표 복사', () => copyAnswer(tables.map(tableText).join('\n\n')), 'Table2'));
}

// A preview is a complete, language-checked reply. Only expose copy
// controls and a full unreviewed draft for new tasks. Edits can be partial.
function renderChoicePreview(container, reply, entry) {
  const material = entry && !entry.continuesTask && !entry.guided && !entry.decision && draftMaterial(entry);
  const issue = material && Grounding.error(material, reply);
  const body = answerBody(reply);
  const actions = element('div', undefined, 'answer-actions');
  copyActions(actions, body);
  if (
    entry &&
    (entry.startsTask || (!entry.guided && !entry.continuesTask && !entry.decision)) &&
    !entry.plan &&
    !entry.deep &&
    !entry.truncated &&
    !entry.partialError &&
    !entry.tools?.length &&
    entry.kind !== 'deep'
  ) {
    actions.append(
      localButton(
        '검토 전 초안 받기',
        () => downloadText(documentName(entry, true), reply, 'text/markdown', true),
        'Download'
      )
    );
  }
  container.className = 'reply-preview';
  container.dataset.ready = 'true';
  container.replaceChildren(body, actions);
  if (issue) container.prepend(element('p', issue, 'language-warning'));
}

function documentLabel(entry) {
  const task = entry.task;
  const topic = task?.goal || entry.prompt || '';
  // One word such as "meeting" says what a text is about, not what it is.
  const explains = /(?:이유|원인|방법|장단점|차이|뜻|의미|개념|효과)[을를이가은는]?\s*(?:\S+\s*){0,3}(?:설명|알려|정리|요약|소개|비교|분석)|설명해|뭐야|무엇|어떻게|왜\s/.test(topic.split('\n')[0]);
  const title = explains
    ? '답변'
    : /생산.*실적/.test(topic)
    ? '생산실적'
    : /교육.*(?:안내|공지|참석|일정)/.test(topic)
      ? '교육안내'
      : /회의록|회의.*(?:메모|내용|결과|정리|요약|기록|안건)/.test(topic)
        ? '회의메모'
        : /(?:예산|비용).*(?:계산|합계|총액|산출|얼마|표)/.test(topic)
          ? '예산계산'
          : /공지|안내/.test(topic)
            ? '공지'
            : { report: '보고서', mail: '메일', analysis: '분석', compare: '비교', plan: '계획' }[topicOf(topic)] ||
              '답변';
  const audience = task?.decisions?.findLast((d) => d.label && /팀장|임원|실무자/.test(d.label))?.label;
  const suffix = audience?.includes('팀장') ? '_팀장보고' : audience?.includes('임원') ? '_임원보고' : '';
  return title + suffix;
}
function documentName(entry, original) {
  const version = entry.artifact?.number;
  // Preserve the exact Markdown, including code and data that users may process as-is.
  const prefix = Turns.hasGeneratedReply(entry) ? 'Vibdle_AI생성_' : 'Vibdle_';
  return prefix + documentLabel(entry) + (original ? '_검토전' : version ? '_v' + version : '') + '.md';
}

function workspaceTitle(chat, latest) {
  const title = chat?.title || '새 대화';
  if (!latest?.artifact || chat.ask) return title;
  const topic = documentLabel(latest).replaceAll('_', ' ');
  const parts = [topic === '답변' ? title.slice(0, 18) : topic, '버전 ' + latest.artifact.number];
  const shift = TaskEngine.timeChange(latest.task);
  if (shift && !TaskEngine.timeIssue(latest.task, currentDocument(latest))) parts.push(shift.active.text + '로 변경');
  parts.push(
    staleReview(latest) ? '이전 버전에서 검토' : latest.finalCheck?.ok
      ? '검토 완료'
      : latest.finalCheck
        ? '확인 필요'
        : latest.task?.phase === 'repair'
          ? '보완 필요'
          : '초안'
  );
  return parts.join(' · ');
}

// The rendered Markdown can split one clause across several inline nodes.
// Work on the view only. Never put highlighting into the saved document.
function markReviewSentence(container, clause) {
  const body = container.querySelector('.answer');
  if (!body) return;
  const text = clause.replace(/^(?:[-*+>]|#{1,6}|\d+[.)])\s+/, '');
  const start = body.textContent.indexOf(text);
  if (start < 0 || !text) return;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = offset + node.length;
    if (offset <= start && start < next) range.setStart(node, start - offset);
    if (next >= start + text.length) {
      range.setEnd(node, start + text.length - offset);
      const mark = element('mark', undefined, 'check-sentence');
      mark.tabIndex = -1;
      mark.append(range.extractContents());
      range.insertNode(mark);
      return mark;
    }
    offset = next;
  }
}

function answerActions(container, entry, item, body) {
  if (!item.reply) return;
  const actions = element('div', undefined, 'answer-actions');
  copyActions(actions, body, isClarification(item));
  if (isClarification(item)) {
    actions.append(localButton('질문 복사', () => copyAnswer(bodyText(body)), 'Copy'));
    if (entry === activeChat()?.entries.at(-1)) {
      actions.append(localButton('답변 입력', () => $('prompt').focus(), 'SquarePen'));
    }
    actions.append(localButton('다시 생성', () => regenerate(entry), 'RefreshCw'));
    container.append(actions);
    return;
  }
  const stale = staleReview(entry);
  const reviewing = canReview(entry, item) && (!entry.finalCheck?.ok || stale);
  const save = localButton(
    item.truncated || item.partialError ? '받은 부분 저장'
      : !reviewing ? '저장'
      : stale ? 'AI 재검토 후 저장'
      : entry.finalCheck ? '다시 검토 후 저장' : '검토 후 저장',
    () => saveFinal(entry, item, undefined, stale),
    'Download'
  );
  save.title = (reviewing ? '처음 요청과 대조하고 필요한 부분을 보완한 뒤 저장해요. ' : '') +
    '마크다운 파일(.md)로 저장해요. Word나 한글에는 본문 복사로 붙여 넣으세요. 표와 제목 서식도 함께 복사돼요.';
  actions.prepend(save);
  if (canReview(entry, item)) save.classList.add('finish-primary');
  const more = element('details', undefined, 'answer-more');
  more.append(element('summary', '더보기'));
  const extras = element('div', undefined, 'extra-actions');
  more.append(extras);
  if (reviewing) {
    const now = localButton('현재 버전 그대로 받기', () => saveDocument(item), 'Download');
    now.title = '검토나 수정 없이 화면의 전체 내용을 받아요.';
    (entry.finalCheck ? actions : extras).append(now);
  }
  const revise = localButton(
    '다듬기',
    () => {
      const parts = [element('p', '기존 답변을 바탕으로 새 질문을 작성해요. 내용을 확인하고 보내세요.')];
      for (const [name, cmd] of [
        ['짧게 정리', '핵심만 세 줄로 요약해 줘.'],
        ['보고서로 변환', '핵심 요약, 근거, 다음 단계로 구성한 보고서로 작성해 줘.'],
        ['다시 작성', '같은 요청에 대한 답변을 다른 표현으로 다시 작성해 줘.'],
      ]) {
        parts.push(
          localButton(
            name,
            () => {
              closeDialog();
              if (mode === 'agents') selectMode('chat');
              promptText(cmd + '\n\n' + currentDocument(item) + '\n\n' + $('prompt').value);
            },
            'SquarePen'
          )
        );
      }
      openDialog('답변 다듬기', parts);
    },
    'Sparkles'
  );
  extras.append(revise);
  if (entry.kind !== 'agents' && entry.kind !== 'template')
    extras.append(localButton('다시 생성', () => regenerate(entry), 'RefreshCw'));
  actions.append(more, element('span', '저장 형식 · 마크다운(.md)', 'save-format'));
  container.append(actions);
}

function entryMetadata(entry) {
  const box = element('details', undefined, 'metadata');
  box.append(element('summary', '실행 정보'));
  const modelId = entry.route?.model || entry.model;
  box.append(
    element('div', [entry.route?.server, modelLabel(modelId), modes[entry.kind]?.label].filter(Boolean).join(' · '))
  );
  if (entry.finalCheck?.checkedAt) box.append(element('div', reviewLabel(entry.finalCheck), 'token-usage'));
  if (entry.route?.harness) box.append(harnessNote(entry.route.harness));
  if (entry.calls?.length) box.append(element('div', usageText(entry), 'token-usage'));
  if (entry.readyMs) {
    const times = ['처리 ' + (entry.readyMs / 1000).toFixed(1) + '초'];
    if (entry.previewMs)
      times.push(
        '본문 미리보기 ' + (entry.previewMs / 1000).toFixed(1) + '초',
        '후속 제안·대조 ' + (Math.max(0, entry.readyMs - entry.previewMs) / 1000).toFixed(1) + '초'
      );
    if (entry.simpleWriting) times.push('짧은 글 · 선택지 요청 생략');
    box.append(element('div', times.join(' · '), 'elapsed-time'));
  }
  const info = entry.suggestionInfo;
  if (info) {
    if (info.screen)
      box.append(
        element(
          'div',
          info.screen.valid
            ? '목표 대조 · 후보 ' + info.screen.candidates + '개 중 ' + info.screen.accepted + '개 통과'
            : '선택지 검증 실패 · 미검증 후보는 표시하지 않았어요.',
          'choice-detail'
        )
      );
    const label = {
      inline: '답변과 함께 생성',
      available: 'AI 추가 생성',
      timeout: '응답 시간 초과',
      truncated: '출력 한도 도달',
      error: '모델 응답 오류',
      invalid: '사용할 수 있는 제안 없음',
      context: '입력 한도 도달',
    }[info.status];
    if (label)
      box.append(
        element(
          'div',
          '선택지 · ' + label + (info.attempts ? ' · ' + (info.elapsedMs / 1000).toFixed(1) + '초' : ''),
          'choice-detail'
        )
      );
  }
  if (isClarification(entry)) {
    box.append(
      localButton(
        '질문만 저장',
        () => downloadText('Vibdle_AI생성_확인질문.md', entry.reply, 'text/markdown', true),
        'Download'
      )
    );
  }
  if (entry.reply && !isClarification(entry)) {
    const original = !!entry.finalCheck?.original;
    box.append(
      localButton(
        original ? '검토 전 원문 저장' : '현재 문서 전체 저장',
        () => saveDocument(entry, original),
        'Download'
      )
    );
  }
  if (showTechnical) box.open = true;
  return box;
}

function exportConversation() {
  const chat = activeChat();
  if (!chat) return;
  const entries = chat.entries.filter((e) => !e.pending);
  const sections = entries.map((e) =>
    [
      '## 질문',
      e.prompt,
      Turns.hasGeneratedReply(e) ? '## 답변 · AI 생성' : '## 답변',
      ...(e.artifact && e.reply !== e.artifact.text ? [e.reply, '## 결과물'] : []),
      Turns.exportText(e),
      ...(e.results || []).flatMap((r, i) => (r ? ['**' + (e.tasks?.[i] || '작업 ' + (i + 1)) + '**', Turns.exportText(r)] : [])),
    ].join('\n\n')
  );
  const open = chat.ask || chat.editing;
  if (open) sections.push('## 확인 중인 질문\n\n' + open.base);
  const generated = entries.some(Turns.hasGeneratedReply);
  const notice = generated ? '생성형 AI가 작성한 답변이 포함돼요. ' : '';
  if (!confirm('질문과 답변을 이 기기에 파일로 저장할까요? ' + notice + '민감한 내용이 포함되지 않았는지 확인하세요.'))
    return;
  downloadText('Vibdle-대화.md', sections.join('\n\n---\n\n'), 'text/markdown', generated);
}

async function regenerate(entry) {
  if (activeChat()?.ask) return notifyUser('먼저 진행 중인 질문을 완료하거나 수정하세요.');
  if (operation || fileBusy || confirming || harnessBusy)
    return notifyUser('진행 중인 작업이 끝난 뒤 다시 시도하세요.');
  if ($('prompt').value.trim() || selectedTools().length || attachedFiles().length)
    return notifyUser('작성 중인 질문과 첨부 자료를 먼저 확인하세요. 입력창을 비운 뒤 다시 생성할 수 있어요.');
  if (!ensureReady()) return;
  if (mode === 'agents') return notifyUser('수동 분할을 다른 답변 방식으로 바꾼 뒤 다시 시도하세요.');
  if (entry.fileNames?.length || (entry.tools?.length && !isWork(mode))) return restoreQuestion(entry);
  const chat = activeChat();
  const confirmed = await askBeforeSend(
    '원래 질문으로 다시 생성할까요?',
    [
      entry.prompt,
      '현재 선택한 AI로 원래 질문 직전까지의 대화를 사용해요. 기존 답변도 남아요.',
      isWork(mode) ? '도구가 다시 실행될 수 있어요. 이미 처리한 업무가 있는지 확인하세요.' : '',
      status.profile === 'openrouter' ? '외부 전송과 요금이 다시 발생할 수 있어요.' : '',
    ],
    '다시 생성하기'
  );
  if (!confirmed || activeChat() !== chat) return;
  restoreQuestion(entry);
  await submitPrompt(entry);
}
