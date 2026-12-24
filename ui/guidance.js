'use strict';

// The model can suggest short text, never a button handler, hidden prompt or tool.
// Only the latest turn is actionable. Earlier decisions remain part of its chat.
let guideSize = 4;
const autoChoice = '알아서 진행';
const guideKey = () => 'vibdle_guide_' + sessionProfile;
const localQuestions = {
  focus: ['어떤 내용을 중심으로 분석할까요?', '전체 실적 요약', '실적 저하 원인 분석', '이상 데이터 탐색'],
  analysis: ['어떤 방향으로 살펴볼까요?', '전체 흐름 요약', '항목별 차이 비교', '특이점과 원인 분석'],
  audience: ['누구에게 전달할 보고서인가요?', '팀장 보고용', '임원 보고용', '실무자 공유용'],
  tone: ['어떤 느낌의 이메일을 쓸까요?', '정중하고 간결하게', '부드럽고 친근하게', '공식적인 문체로'],
  channel: ['어디에 올릴 안내문인가요?', '단체 채팅방', '게시판 공지', '짧은 문자'],
  goal: ['무엇을 도와드릴까요?', '내용 요약', '데이터 분석', '보고서 작성'],
  source: ['어떤 자료로 시작할까요?', '파일 첨부', '내용 붙여넣기', '예시 자료로 연습'],
  material: ['어떤 내용으로 작성할까요?', '파일 첨부', '빈 양식 만들기', '예시 자료로 연습'],
};
const nextSteps = {
  meeting: ['담당자별 할 일 정리', '일정과 기한 확인', '공유 메일 초안 작성', '미결 사항 정리'],
  notice: ['짧은 공지로 요약', '공유 메일 초안 작성', '안내 문구 다듬기', '체크리스트 만들기'],
  analysis: ['원인 상세 분석', '항목별 비교표 작성', '이상 데이터 탐색', '보고서 작성'],
  issue: ['해결 방법 제안', '점검 순서 정리', '추가 로그 첨부', '재발 방지책 정리'],
  report: ['한 페이지로 요약', '근거와 수치 확인', '발표 자료 구성', '표현 다듬기'],
  compare: ['변경 사항만 보기', '영향 분석', '누락 항목 확인', '보고서 작성'],
  mail: ['제목 3개 제안', '더 간결하게', '정중하게 다듬기', '답장 초안 작성'],
  plan: ['우선순위 정하기', '단계별 일정 작성', '위험 요소 점검', '체크리스트 만들기'],
  generic: ['핵심만 요약', '구체적인 예시 보기', '다음 할 일 정리', '표로 정리'],
};
const topics = [
  ['notice', /안내문|공지문|초대장/],
  ['issue', /오류|장애|에러|재발|디버깅|로그 분석|error|exception/i],
  ['compare', /문서 비교|변경점|변경 사항|신구 대조|차이점|개정|영향 분석/],
  ['mail', /메일|답장|전자우편|편지|회신|e[ -]?mail/i],
  ['report', /보고서|보고용|주간 보고|보고 자료|리포트|레포트|브리핑|report/i],
  ['meeting', /회의|안건|의사록|미팅|결정 사항|담당자별/],
  ['analysis', /분석|실적|데이터|추이|이상치|생산량|매출|통계|평균|합계|[0-9]%/],
  ['plan', /계획|일정|프로젝트|단계별|체크리스트/],
];
function taskStart(entries) {
  return (
    entries.findLast((turn) => turn.startsTask || (!turn.decision && !turn.guided && !turn.continuesTask)) || entries[0]
  );
}

function isClarification(entry) {
  return Boolean(entry && !entry.truncated && !entry.partialError && (entry.clarification || entry.next?.ask));
}

function topicOf(text) {
  return topics.find(([, pattern]) => pattern.test(text))?.[0];
}

function loadGuidance() {
  const stored = readCookie(guideKey()) ?? getStorage('localStorage', guideKey());
  guideSize = ['0', '3', '4'].includes(stored) ? Number(stored) : 4;
}
function guidanceSetting() {
  const row = element('label', undefined, 'guide-settings ext');
  const input = element('select');
  input.id = 'guideSize';
  input.setAttribute('aria-label', '대화 선택지');
  for (const [value, name] of [
    [4, '최대 4개'],
    [3, '최대 3개'],
    [0, '끄기'],
  ])
    input.add(new Option(name, value));
  input.value = String(guideSize);
  input.onchange = () => {
    guideSize = Number(input.value);
    setStorage('localStorage', guideKey(), String(guideSize));
    if (themeCookie) document.cookie = guideKey() + '=' + guideSize + '; Path=/; Max-Age=31536000; SameSite=Strict';
    if (!guideSize) restoreOpenQuestions();
    renderScreen();
  };
  const caption = element('span', '대화 선택지');
  caption.append(
    element(
      'small',
      '같은 AI가 완료 조건을 정하고 선택지를 제안해요. 조건 정리 1회, 후보 생성과 검증에 각각 최대 2회가 추가될 수 있어요. 유료 모델은 추가 비용이 들 수 있어요.'
    )
  );
  row.append(caption, input);
  return row;
}

// Interpret the output being requested, even when another format is the
// input. Normalization is for classification only. The visible label stays intact.
const reportWord =
  /보고서|보고(?:용|자료|문서|안|자료집)|보고드릴|리포트|레포트|브리핑(?:자료|문서|안)?|의사결정문서|결재(?:안|문서)|상신(?:서|안)|품의서|기안서|reports?|briefing|executivesummary/gi;
const mailWord = /이?메일|전자우편|회신(?:문|안|용)?|답장|서신|편지|e?mail|replyletter/gi;
const namedAudience =
  /팀장|팀책임자|임원|대표|고객|실무|관리자|경영진|리더|부서장|본부장|협력사|이사회|수신자용|사장님|상사|외부용|내부용|executive|manager|director|leadership|client|supervisor/i;
const namedTone =
  /격식|공식|친근|간결|정중|공손|존댓말|부드럽|캐주얼|딱딱|비즈니스체|예의|다정|편안|차분|polite|formal|friendly|concise|casual/i;
function intentKey(text) {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_.·‐‑–—-]/g, '');
}
function writingIntent(text) {
  const key = intentKey(text);
  const last = (pattern) => [...key.matchAll(pattern)].at(-1);
  const report = last(reportWord),
    mail = last(mailWord);
  const format = (report?.index ?? -1) > (mail?.index ?? -1) ? 'report' : mail ? 'mail' : '';
  const noun = format === 'report' ? report : mail;
  const tail = noun ? key.slice(noun.index + noun[0].length) : '';
  // Reviewing an existing report is different from turning a review into one.
  const edit =
    (/^(?:기존|작성된|이전|직전)/.test(key) && !/으로변환|로변환/.test(key)) ||
    /오탈자|점검|검증|검수|검토|다듬|교정|누락|확인|제목|수정|번역|문체|내용요약|표로|체크리스트|추출|수치대조|오류|proofread|translate/.test(
      tail
    ) ||
    /^(?:summarize|check|review|edit|verify|revise|translate|proofread)/.test(key) ||
    /^(?:을|를|에서|의)?(?:한줄|한문장|짧게)?(?:요약|정리|줄이|줄여|축약|비교|보완|통합|바꾸|분석)/.test(tail);
  const stage = format === 'report' ? 'audience' : format === 'mail' ? 'tone' : '';
  const specified = (stage === 'audience' ? namedAudience : namedTone).test(key);
  return { format, stage, edit, specified };
}

function openDecisionKind(text, chat, choice) {
  const { stage, edit, specified } = writingIntent(text);
  if (!stage || specified || edit || chat?.preferences?.[stage]) return;
  const entries = chat?.entries || [];
  const root = taskStart(entries);
  if (root && choice?.origin === 'ai') {
    const prior = entries.slice(entries.indexOf(root));
    if (
      prior.some(
        (e) =>
          e.decision?.kind === stage || (writingIntent(e.prompt).stage === stage && writingIntent(e.prompt).specified)
      )
    )
      return;
  }
  return stage;
}

function applyPreference(input, chat) {
  const { stage, edit, specified } = writingIntent(input);
  const saved = chat?.preferences?.[stage];
  return saved && !specified && !edit ? input + '\n' + saved : input;
}

// Ask one question only for short, broad requests. Never intercept explicit
// instructions, tool names, retries, or the answer to a clarification.
function clarifyKind(text, files, chat, choice) {
  if (choice?.origin === 'ai') {
    if (chat?.ask || choice.answer || choice.revision || !guideSize || !chat?.entries.at(-1)?.reply) return;
    return openDecisionKind(text, chat, choice);
  }
  const last = chat?.entries.at(-1);
  if (chat?.ask) {
    if (chat.ask.kind === 'source' && choice?.label === '첨부 자료로 분석' && files.length)
      return /실적|생산량|매출/.test(chat.ask.base) ? 'focus' : 'analysis';
    if (
      guideSize &&
      choice &&
      ['audience', 'tone'].includes(chat.ask.kind) &&
      !last?.reply &&
      !files.length &&
      needsMaterial(chat.ask.base)
    )
      return 'material';
    return;
  }
  if (
    guideSize &&
    !choice &&
    mode !== 'agents' &&
    !selectedTools().length &&
    !files.length &&
    /(?:안내문|공지문|초대장)(?:을|를)?\s*(?:만들어|작성해|써)\s*(?:줘|주세요)[.!?\s]*$/.test(text) &&
    !/[\n@$]|채팅|단톡|게시판|문자|메일|격식|공식|정중|친근|간단|짧게|알아서|질문 없이|묻지 말|바로|\d+\s*(?:줄|자)/.test(
      text
    )
  )
    return 'channel';
  if (
    !guideSize ||
    mode === 'agents' ||
    choice?.revision ||
    selectedTools().length ||
    /[\n@$]|알아서|바로 진행|질문 없이|묻지 말|예시|연습|샘플|원인|비교|항목별|기한|요약|수치|추이|평균|표로|그래프|이상치|정리해|[0-9]+\s*(줄|자|개|장|분량)/.test(
      text
    ) ||
    text.length > 55 ||
    files.some((f) => f.image)
  )
    return;
  if ((isClarification(last) || choice?.answer) && choice?.kind !== 'sourceReply' && choice?.kind !== 'formats') return;
  const source = files.length || last?.reply || /\d+[,.\s]\d+/.test(text);
  const clean = text.replace(/[.?!~。 ]/g, '');
  if (/^(뭐부터하지|도와줘|도와주세요|뭘할수있어|시작할래)$/.test(clean)) return 'goal';
  if (/(분석|살펴봐|분석해줘|분석해주세요|분석부탁해|분석해봐|분석해줄래)$/.test(clean)) {
    if (!source && /파일|자료|엑셀|데이터|생산|실적|매출/.test(clean)) return 'source';
    if (/실적|생산량|매출/.test(clean)) return 'focus';
    if (files.length || /데이터|자료|엑셀|파일/.test(clean)) return 'analysis';
  }
  if (/(?:작성|만들|써|초안|변환|부탁|바꿔|작성해줘|보고서$|리포트$|레포트$|draft|write|prepare)/i.test(clean)) {
    const stage = openDecisionKind(text, chat, choice);
    if (stage) return stage;
  }
  if (!source && needsMaterial(text)) return 'material';
}

// No facts are available for a bare report/email request. Ask for a source
// before sending it to a model, even when a recipient was just selected.
function needsMaterial(text) {
  return /^(?:팀장|임원|실무자|대표|고객|님|에게|보고용|공유용|용|주간|월간|일일|업무|실적|성과|공유|정중한)*(?:보고서|리포트|레포트|전자우편|이?메일)(?:를|을|로)?(?:초안)?(?:작성|작성해|작성해줘|작성해주세요|써|써줘|만들|만들어|만들어줘|부탁해)?$/.test(
    text.replace(/[.?!~。 ]/g, '')
  );
}

async function startQuestion(kind, base, files, choice) {
  const isNew = !activeChat();
  const owner = activeId;
  const input = $('prompt').value;
  const chat = ensureChat(base);
  confirming = true;
  renderControls();
  try {
    const ok = await saveQuestion(chat, Turns.submission(chat), staged => {
      delete staged.editing;
      staged.ask = { kind, base, files: files.map((f) => f.name), parent: choice };
    }, isNew);
    if (!ok) {
      if (activeId === owner && !conversations.readOnly)
        $('notice').append(localButton('질문 저장 다시 시도', () => {
          if (activeId !== owner || $('prompt').value !== input || selectedTools().length ||
              (files.length || attachedFiles().length) && attachedFiles() !== files)
            return notifyUser('작성 중인 내용이 바뀌었어요. 확인한 뒤 다시 보내 주세요.');
          void submitPrompt(null, choice);
        }));
      return;
    }
    if (activeChat() !== chat) return;
    notifyUser('');
  } finally {
    confirming = false;
    renderScreen('keep');
  }
  if (['focus', 'analysis'].includes(kind) && Office.indicators(files)) return renderScreen();
  if (
    ['focus', 'analysis', 'channel', 'audience', 'tone'].includes(kind) &&
    (files.length || chat.entries.at(-1)?.reply || !needsMaterial(base))
  )
    return planChoices(chat, chat.ask, kind);
  renderScreen();
}

// This sends no file, draft, selected tool, or extension. Only a later
// explicit choice may start an answer, subject to the usual confirmations.
async function planChoices(chat, target, kind) {
  if (operation || confirming || keyUpdating || harnessBusy || fileBusy || !guideSize) return;
  if (cloudConnectionPending()) return showKey();
  const more = kind === 'more';
  const selected = model;
  const revision = status?.keyRevision;
  const current = () =>
    chat === activeChat() &&
    !localConnectionChanged &&
    selected === model &&
    revision === status?.keyRevision &&
    guideSize &&
    (more ? !chat.ask && chat.entries.at(-1) === target : chat.ask === target);
  if (!current()) return;
  const shown = [...new Set([...(target.shown || []), ...(target.next?.options || [])])].filter(safeLabel).slice(-12);
  const stage = more ? { kind, shown } : { kind };
  const base = more ? target.prompt : target.base;
  const prior = more || target.parent ? chat.entries : [];
  const requestId = crypto.randomUUID();
  const body = chatBody(base, selected, preferences.maxTokens, prior, language, {
    requestId,
    guidance: true,
    guided: true,
    choiceStage: stage,
  });
  confirming = true;
  renderScreen(more ? 'keep' : 'end');
  try {
    if (
      status?.profile === 'openrouter' &&
      !(await askBeforeSend(
        cloudTarget() + ' 선택지 요청',
        [
          element('strong', cloudName() + ' · ' + selected),
          '이번 질문 · 이전 대화 ' + JSON.parse(body).history.length / 2 + '쌍',
          '첨부 원본과 작성 중인 글은 보내지 않아요.',
          '유료 모델은 후보 생성과 목표 일치 검증에 각각 최대 2회 비용이 발생할 수 있어요. 취소하면 기존 선택지를 그대로 쓸 수 있어요.',
        ],
        '확인하고 보내기'
      ))
    )
      return;
    if (!current() || operation) return;
    if (!(await conversations.verify(chat))) return;
    if (!current() || operation) return;
    startOperation('choices', chat, target, requestId);
  } finally {
    confirming = false;
    renderControls();
  }
  const op = operation;
  renderScreen(more ? 'keep' : 'end');
  try {
    const data = await request('chat', body);
    if (op.controller.signal.aborted || !current()) return;
    if (data.calls?.length) (target.calls ||= []).push(...data.calls);
    if (data.suggestionInfo) target.suggestionInfo = data.suggestionInfo;
    const options = data.next?.screened ? (data.next.options || []).filter(safeLabel) : [];
    if (options.length) {
      if (more) {
        target.shown = shown;
        target.previousChoices = target.next;
      }
      target.next = { ...data.next, options };
      if (more && target.task) {
        const commands = options.map((label) => ({
          label,
          revision: target.task.revision,
          op: TaskEngine.operation(label),
        }));
        target.task.actions = [...target.task.actions, ...commands].slice(-16);
      }
      target.choiceModel = data.route?.model || selected;
    } else if (more) notifyUser('새로운 제안이 없어 기존 선택지를 유지했어요.');
  } catch {
    if (current()) notifyUser(op.stopMessage || '맞춤 제안을 받지 못했어요. 기존 선택지로 계속할 수 있어요.');
  } finally {
    if (operation === op) operation = null;
    saveSessions(chat);
    renderScreen(more ? 'keep' : 'end');
  }
}

// Editing is a presentation state. The durable question stays in the
// archive until its replacement is successfully saved.
function restoreOpenQuestions(onlyCurrent = false) {
  for (const chat of session.chats) {
    if (!chat.ask || (onlyCurrent && chat.id !== activeId)) continue;
    const previous = drafts.get(chat.id) || '';
    const base = chat.ask.base;
    const draft = previous.startsWith(base) ? previous : [base, previous].filter(Boolean).join('\n');
    chat.editing = chat.ask;
    delete chat.ask;
    drafts.set(chat.id, draft);
    if (chat.id === activeId) $('prompt').value = draft;
  }
  resizePrompt();
  persistDrafts();
}
function editQuestion() {
  restoreOpenQuestions(true);
  renderScreen();
  $('prompt').focus();
}

const answerAuto = '알아서 진행해 줘. 가정은 밝히고, 자료에 없는 사실은 만들지 마.';
function guidedQuestion(input, chat, choice) {
  const ask = chat?.ask;
  const answer = choice && input === autoChoice ? answerAuto : input;
  if (ask) {
    if (choice && input === '첨부 자료로 분석') return ask.base;
    const hint = choice && input === '예시 자료로 연습' ? '가상의 예시 자료임을 표시하고 연습용으로 보여 줘.' : answer;
    return ask.base + '\n' + hint;
  }
  if (choice?.revision)
    return '앞서 선택한 “' + choice.previous + '” 대신 “' + answer + '” 기준으로 직전 결과를 다시 작성해 줘.';
  if (choice?.origin === 'ai') return applyPreference(input, chat);
  if (guideSize && !/대신|바꿔|다르게|변경|알아서/.test(answer)) return applyPreference(answer, chat);
  return answer;
}

// Blank means blank. A model can populate placeholders with invented names
// and figures even when explicitly told to leave them empty.
function blankDocument(chat, choice) {
  const base = chat.ask.base;
  const mail = writingIntent(base).format === 'mail';
  const audience = localQuestions.audience.slice(1).find((label) => base.includes(label));
  const reply = mail
    ? '제목 · [제목]\n\n[받는 분]님, 안녕하세요.\n\n[메일을 드리는 이유]\n\n[주요 내용]\n\n[요청 사항과 기한]\n\n감사합니다.\n\n[보내는 분] 드림'
    : '# ' +
      (audience ? audience + ' ' : '') +
      '[보고 제목]\n\n보고 기간 · [기간]\n\n## 핵심 요약\n\n[가장 중요한 결과]\n\n## 진행 상황과 근거\n\n| 항목 | 결과 | 근거 |\n| --- | --- | --- |\n| [항목] | [결과] | [자료] |\n\n## 확인이 필요한 사항\n\n[문제와 지원 요청]\n\n## 다음 계획\n\n[할 일] · [담당자] · [기한]';
  const entry = { kind: 'template', prompt: base + '\n' + choice.label, reply };
  recordSelection(chat, entry, choice);
  chat.entries.push(entry);
  saveSessions();
  renderScreen('answer');
}

function recordSelection(chat, entry, choice) {
  const ask = chat.ask;
  if (choice) {
    entry.decision = {
      label: choice.label,
      options: choice.options,
      kind: choice.kind,
      origin: choice.origin,
      operation: choice.action?.op,
    };
  }
  if (ask?.parent) entry.priorDecision = ask.parent;
  if (ask && !ask.parent) {
    entry.initialRequest = ask.base;
    if (['focus', 'analysis', 'channel'].includes(ask.kind) || !chat.entries.length) entry.startsTask = true;
  }
  if (ask?.calls?.length) entry.choiceCalls = ask.calls;
  if (guideSize && entry.kind !== 'agents') {
    const prefs = (chat.preferences ||= {});
    for (const kind of ['audience', 'tone']) {
      const values = localQuestions[kind].slice(1);
      let matched = values.find((value) => choice?.label === value || entry.prompt.endsWith(value));
      if (
        kind === 'audience' &&
        !choice?.revision &&
        (ask?.kind === 'audience' || writingIntent(entry.prompt).format === 'report')
      ) {
        if (/팀장님?(께|에게|용|\s*보고)/.test(entry.prompt)) matched = values[0];
        if (/임원(용|분|에게|께|\s*보고)/.test(entry.prompt)) matched = values[1];
        if (/실무자(용|에게|\s*공유)/.test(entry.prompt)) matched = values[2];
        if (!matched && /협력사|외부|고객|대표님/.test(entry.prompt)) delete prefs.audience;
      }
      if (!matched && choice?.origin === 'ai' && ask?.kind === kind) {
        const label = choice.label;
        if (kind === 'audience') {
          if (/팀장|팀 책임자/.test(label)) matched = values[0];
          else if (/임원|경영진/.test(label)) matched = values[1];
          else if (/실무/.test(label)) matched = values[2];
        } else if (/정중|공손/.test(label)) matched = values[0];
        else if (/친근|부드럽/.test(label)) matched = values[1];
        else if (/격식|공식/.test(label)) matched = values[2];
      }
      if (!matched && choice?.origin === 'ai' && ask?.kind === kind && safeLabel(choice.label)) matched = choice.label;
      if (matched) prefs[kind] = matched;
      else if (choice?.kind === kind || ask?.kind === kind) delete prefs[kind];
    }
  }
  delete chat.ask;
  delete chat.editing;
  delete chat.guidedDraft;
}

// Only short, visible text can become a follow-up. This is a presentation filter.
// The backend independently enforces approval of every tool for a guided turn.
function safeLabel(label) {
  return (
    typeof label === 'string' &&
    /^[\p{L}\p{N} ()·,%?!？\-]{2,36}$/u.test(label) &&
    !/(?:\d[ -]?){8,}|보내기|보내줘|발송|삭제|전송|결제|업로드|설치|비밀번호|인증키|API\s*키|계좌번호|예약 요청|작업 완료|자동 진행|알아서 진행|직접 입력|\b(send|remove|execute|delete|buy|upload|install|password|token|approve)\b/i.test(
      label
    ) &&
    !localActions.has(label)
  );
}

// A new rate may be a correct calculation. Flag it for comparison rather
// than silently replacing a model answer or labelling it verified.
function checkAddedDetails(reply, input, prior) {
  const values = Office.rates;
  const clean = (value) => value.replace(/\s+/g, '').replace('−', '-');
  const facts = new Set(values([input, ...prior.slice(-8).flatMap((e) => [e.prompt, e.reply])].join('\n')).map(clean));
  return [...new Set(values(reply).filter((value) => !facts.has(clean(value))))].slice(0, 4);
}

function questionSpec(ask) {
  const [title, ...options] = localQuestions[ask.kind] || localQuestions.goal;
  const fields = ['focus', 'analysis'].includes(ask.kind) && Office.indicators(attachedFiles());
  if (fields) return { title, kind: ask.kind, ask: true, options: fields.options, fields };
  if (!ask.basic && ask.next?.screened && ask.next.options?.some(safeLabel))
    return { title, kind: ask.kind, options: ask.next.options.filter(safeLabel), ask: true, origin: 'ai' };
  if (['source', 'material'].includes(ask.kind) && attachedFiles().length) {
    return {
      title: '첨부한 자료를 사용할까요?',
      kind: ask.kind,
      ask: true,
      noAuto: true,
      options: [ask.kind === 'source' ? '첨부 자료로 분석' : '첨부 자료로 작성', '파일 첨부'],
    };
  }
  return { title, kind: ask.kind, options, ask: true, noAuto: ask.kind === 'material' };
}

const copyFailure = '담당자에게 전달할 오류 복사';
const retryFailed = '실패한 작업만 다시 실행';
// Offer the step that can fix this failure first.
function failureActions(entry) {
  const text = entry.error || entry.partialError || '';
  if (entry.responseStatus === 'cancelled') return ['다시 시도', '질문 수정'];
  const server = status?.profile === 'openrouter' ? 'API 키 바꾸기' : '연결 설정';
  const byKind = {
    empty: ['다른 모델 선택', '다시 시도', '질문 수정'],
    auth: [server, '다시 시도', '질문 수정'],
    context: ['질문 수정', '새 대화 시작', '다른 모델 선택'],
    settings: ['연결 설정', '질문 수정'],
    credit: ['다른 모델 선택', '다시 시도', '질문 수정'],
    request: ['다른 모델 선택', '질문 수정', '설정 열기'],
    tool: ['질문 수정', '다시 시도', '설정 열기'],
    approval: ['다시 시도', '질문 수정'],
    plan: ['다시 시도', '질문 수정', '다른 모델 선택'],
  };
  byKind.server = ['다시 시도', status?.profile === 'openrouter' ? '다른 모델 선택' : copyFailure, '질문 수정'];
  for (const kind of ['rate', 'busy', 'timeout']) byKind[kind] = ['다시 시도', '다른 모델 선택', '질문 수정'];
  for (const kind of ['refused', 'dns', 'tls', 'connection']) byKind[kind] = ['연결 확인', '다시 시도', '질문 수정'];
  if (/답변이 비어|빈 답변/.test(text)) return byKind.empty;
  if (/HTTP 5\d\d/.test(text)) return byKind.server;
  if (byKind[entry.errorKind]) return byKind[entry.errorKind];
  // Saved by an earlier version, or raised in this window.
  if (/HTTP (?:401|403)/.test(text))
    return [status?.profile === 'openrouter' ? 'API 키 바꾸기' : '연결 설정', '다시 시도', '질문 수정'];
  if (/HTTP (?:402|429)|시간 초과/.test(text)) return ['다시 시도', '다른 모델 선택', '질문 수정'];
  if (/HTTP (?:400|404|422)/.test(text)) return ['다른 모델 선택', '질문 수정', '설정 열기'];
  if (/연결 실패|연결이 끊|연결할 수 없|수신 실패|종료되어/.test(text)) return ['연결 확인', '다시 시도', '질문 수정'];
  if (/입력 한도|문맥|너무 (?:길|깁)/.test(text)) return ['질문 수정', '새 대화 시작', '다른 모델 선택'];
  return ['질문 수정', '다시 시도', '연결 확인', '설정 열기'];
}

// A cut-off answer continues from its own card. Only tasks without one start over.
const failedTasks = (entry) => (entry.tasks || []).filter((_, i) => !entry.results?.[i]?.reply?.trim());

function followUp(entry, chart) {
  if (entry.kind === 'template' && attachedFiles().length)
    return {
      title: '첨부 자료를 사용할까요?',
      kind: 'template',
      options: ['첨부 자료로 양식 채우기', '파일 첨부', '양식 저장'],
    };
  if (entry.kind === 'template')
    return {
      title: '빈 양식을 저장하거나 자료를 더해 보세요',
      kind: 'template',
      options: ['양식 저장', '파일 첨부', '내용 붙여넣기'],
    };
  if (entry.error || entry.partialError) {
    if (
      !entry.plan &&
      !entry.tools?.length &&
      !/[@$]/.test(entry.prompt) &&
      /등록되지 않은 스킬|작업 계획 JSON|허용되지 않은 도구|도구 인수|도구 이름이 누락|답변 본문 없이/.test(entry.error)
    ) {
      return {
        title: '도구를 사용하지 않고 같은 질문에 답할 수 있어요',
        kind: 'recovery',
        options: ['도구 없이 계속', '질문 수정', '설정 열기'],
      };
    }
    const retry = entry.kind !== 'agents' && !entry.plan && !entry.fileNames?.length && !entry.tools?.length;
    const options = failureActions(entry).filter((label) => label !== '다시 시도' || retry);
    const title = entry.responseStatus === 'cancelled' ? '중단했어요. 이어서 무엇을 할까요?' : '다음에 어떻게 할까요?';
    return { title, kind: 'failure', options };
  }
  if (entry.kind === 'agents') {
    if (failedTasks(entry).length)
      return {
        title: '일부 작업이 끝나지 않았어요',
        kind: 'manual',
        options: [retryFailed, '결과 모아 요약', '결과 비교하기'],
      };
    return {
      title: '작업 결과를 이어서 활용할까요?',
      kind: 'manual',
      options: ['결과 모아 요약', '결과 비교하기', '보고서 초안 만들기'],
    };
  }
  const lastReview = entry.reviews?.at(-1)?.review;
  const risk = lastReview && (lastReview.status !== 'PASS' || entry.extended);
  const fields = sourceFields.get(entry);
  const next = entry.extended || !entry.next?.screened ? null : entry.next;
  const suggestions = (next?.options || [])
    .filter(safeLabel)
    .filter((v) => !fields || fields.quality || !/품질|불량|수율/.test(v) || /필요|추가|요청|첨부/.test(v))
    .filter((v) => next?.ask || (TaskEngine.compatible(entry.task, v) && !Office.redundant(v, entry)));
  const needsSource =
    /자료|파일|내용|로그|기록|정보/.test(entry.reply) &&
    /(?:첨부|제공|알려|올려|보내)\s*(?:해)?\s*주(?:세요|시겠|실)|자료가 (?:부족|필요)/.test(entry.reply);
  const ask = Boolean(
    isClarification(entry) ||
    needsSource ||
    (!next &&
      /(?:까요|인가요|할래요|원하시나요|주실래요|알려주세요)\s*[?？]\s*$/.test(entry.reply.trim()) &&
      entry.reply.length < 240)
  );
  if (!risk && suggestions.length) {
    return {
      title: ask
        ? 'AI가 제안한 답변을 골라 보세요'
        : entry.task?.phase === 'done'
          ? '더 다듬고 싶다면'
          : entry.task?.planned && entry.task.phase === 'review'
            ? '저장하거나 더 다듬을 수 있어요'
            : 'AI가 제안하는 다음 단계',
      kind: 'suggestions',
      origin: 'ai',
      needsSource,
      ask,
      options: suggestions,
    };
  }
  if (ask && !risk) {
    if (needsSource) {
      return {
        title: '자료를 더하거나 지금까지의 내용으로 이어갈 수 있어요',
        kind: 'sourceReply',
        ask: true,
        options: activeChat()
          .entries.slice(0, -1)
          .some((e) => e.reply && !e.next?.ask)
          ? ['현재 자료로 보고서 작성', '파일 첨부', '확인할 항목만 정리']
          : ['파일 첨부', '현재 자료로 보고서 작성', '확인할 항목만 정리'],
      };
    }
    const match = /누구|대상|수신자/.test(entry.reply)
      ? 'audience'
      : /문체|말투|어조/.test(entry.reply)
        ? 'tone'
        : /분석|실적/.test(entry.reply)
          ? 'analysis'
          : null;
    const defaults = match ? localQuestions[match].slice(1) : ['현재 자료만 사용', '예시로 먼저 보기', '파일 첨부'];
    return {
      title: '원하는 방향을 골라 주세요',
      kind: match || 'clarify',
      ask: true,
      options: defaults,
    };
  }
  if (risk)
    return {
      title: '원문을 먼저 확인해 주세요',
      kind: 'review',
      options: [lastReview.quote ? '인용한 원문 확인' : '검토 내용 확인', '불확실한 내용 정리', '근거와 수치 확인'],
    };
  const options = standardActions(entry, chart).filter((v) => !Office.redundant(v, entry));
  if (!entry.finalCheck?.ok && entry.guided && activeChat()?.entries.length > 1) {
    options.unshift('처음 요청과 결과 대조하기', '현재 조건으로 전체 완성본 작성');
  }
  if (!entry.finalCheck?.ok && uncertainValues.has(entry)) options.unshift('새로 추가된 수치와 연락처 빼고 다시 작성');
  if (chart) options.splice(1, 0, '그래프로 보기');
  return { title: entry.simpleWriting ? '필요할 때만 더 다듬으세요' : '기본 선택지', kind: 'fallback', options };
}

// Standard actions remain available by request and when AI suggestions fail.
// They never participate in ranking the model's proposals.
function standardActions(entry, chart) {
  const kind =
    topicOf(entry.prompt) ||
    topicOf(taskStart(activeChat()?.entries || [])?.prompt || '') ||
    topicOf(entry.reply.slice(0, 800)) ||
    'generic';
  const options = [...nextSteps[kind]];
  if (kind === 'analysis') {
    const target =
      chart?.labels.find((text) => /^[A-Za-z0-9가-힣]{1,12}(라인|공정|지점|부서|팀)$/.test(text)) ||
      entry.reply
        ?.slice(0, 2000)
        .match(/(?:^|\n)[#* -]*([A-Za-z0-9가-힣]{1,12}(?:라인|공정|지점|부서|팀))(?=[: *])/u)?.[1];
    if (target) options.unshift(target + ' 상세 분석');
  }
  return options;
}

// Draw only values the user can see in a Markdown table. Never infer units,
// interpolate missing values or call an external chart service.
function readChart(table) {
  if (!table || table.rows.length < 3 || table.rows.length > 31) return;
  const [header, ...rows] = Array.from(table.rows);
  if (header.cells.length < 2) return;
  const headers = Array.from(header.cells)
    .slice(1)
    .map((cell) => cell.textContent.trim());
  const labels = rows.map((row) => row.cells[0]?.textContent.trim() || '');
  const matrix = rows.map((row) => headers.map((_, i) => row.cells[i + 1]?.textContent.trim().replace('−', '-') || ''));
  const numeric = (name, values) => {
    if (
      !values.every(
        (v) => /^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?%?$/.test(v) && v.endsWith('%') === values[0].endsWith('%')
      )
    )
      return;
    const numbers = values.map((v) => Number(v.replace(/[,%]/g, '')));
    if (numbers.every(Number.isFinite)) return { name, values, numbers };
  };
  // A model may put groups across the top and measurements down the left.
  // Keep each measure together and skip mixed cells such as "50 (+5%)".
  const group = /^[A-Za-z0-9가-힣]{1,12}(라인|공정|지점|부서|팀)$/;
  if (headers.length >= 2 && headers.length <= 30 && headers.every((h) => group.test(h))) {
    const columns = matrix.map((row, i) => numeric(labels[i], row)).filter(Boolean);
    if (columns.length) return { labels: headers, columns };
  }
  const columns = headers
    .map((name, i) =>
      numeric(
        name || i + 1 + '열',
        matrix.map((row) => row[i])
      )
    )
    .filter(Boolean);
  if (columns.length) return { labels, columns };
}

function chartData(container) {
  const charts = [...container.querySelectorAll('.answer table')].map(readChart).filter(Boolean);
  if (!charts.length) return;
  return { ...charts[0], charts };
}

function showChart(data) {
  const panel = element('div', undefined, 'guide-chart ext');
  const chooser = element('select'),
    select = element('select'),
    plot = element('div');
  chooser.setAttribute('aria-label', '그래프 표');
  select.setAttribute('aria-label', '그래프 항목');
  const charts = data.charts || [data];
  charts.forEach((c, i) => chooser.add(new Option('표 ' + (i + 1) + ' · ' + c.columns[0].name, i)));
  const controls = element('div', undefined, 'chart-controls');
  if (charts.length > 1) controls.append(chooser);
  controls.append(select);
  function reset() {
    const { labels, columns } = charts[chooser.selectedIndex];
    select.replaceChildren();
    const pair = Office.pairOf(columns.map((c) => c.name));
    const previous = columns[pair?.before],
      current = columns[pair?.after] || columns.find((c) => /이번\s*달|금월|당월|현재/.test(c.name));
    const compare = pair && current.values[0].endsWith('%') === previous.values[0].endsWith('%');
    if (compare) select.add(new Option('전월 · 이번 달 비교', 'pair'));
    columns.forEach((col, i) => select.add(new Option(col.name, i)));
    if (!compare && current) select.value = String(columns.indexOf(current));
    select.onchange = () => {
      const chosen = select.value === 'pair' ? [previous, current] : [columns[Number(select.value)]];
      const parts = labels.map((label, i) => ({ label, i }));
      const total = ({ label }) => /^(합계|총계|전체|총합|총합계|total|grand total)$/i.test(label);
      const groups = parts.filter((p) => !total(p));
      const values = groups.flatMap(({ i }) => chosen.map((c) => c.numbers[i]));
      const min = Math.min(0, ...values),
        max = Math.max(0, ...values),
        unit = 100 / (max - min || 1);
      plot.replaceChildren();
      for (const { label, i } of parts.filter(total))
        plot.append(
          element('strong', label + '  ·  ' + chosen.map((c) => c.name + ' ' + c.values[i]).join(' → '), 'chart-total')
        );
      for (const { label, i } of groups) {
        const row = element('div', undefined, 'chart-row'),
          bars = element('div', undefined, 'chart-bars');
        row.append(element('strong', label), bars);
        chosen.forEach((col, index) => {
          const n = col.numbers[i],
            measure = element('div', undefined, 'chart-measure');
          const rail = element('div', undefined, 'chart-rail'),
            bar = element('span');
          bar.style.width = Math.abs(n) * unit + '%';
          bar.style.left = (Math.min(0, n) - min) * unit + '%';
          if (n < 0) bar.className = 'negative';
          else if (chosen.length > 1 && !index) bar.className = 'prior';
          rail.append(bar);
          const cell = element('div', undefined, 'chart-point');
          cell.append(element('span', col.name), element('b', col.values[i]));
          measure.append(cell, rail);
          bars.append(measure);
        });
        plot.append(row);
      }
    };
    select.onchange();
  }
  chooser.onchange = reset;
  reset();
  panel.append(controls, plot, element('p', '화면의 표로 계산했어요. 추가 AI 호출은 없어요.'));
  openDialog('그래프로 보기', [panel], true);
}

const localActions = new Set([
  copyFailure,
  retryFailed,
  '양식 저장',
  '도구 없이 계속',
  '파일 첨부',
  '추가 로그 첨부',
  '내용 붙여넣기',
  '인용한 원문 확인',
  '그래프로 보기',
  '질문 수정',
  '다시 시도',
  '검토 내용 확인',
  '연결 확인',
  '설정 열기',
  '연결 설정',
  'API 키 바꾸기',
  '다른 모델 선택',
  '새 대화 시작',
]);
function choiceLabels(spec, entry, chart) {
  const list = [...new Set(spec.options)].filter(
    (text) =>
      (text !== '그래프로 보기' || chart) &&
      text !== autoChoice &&
      (spec.ask || (text !== entry?.decision?.label && text !== entry?.prompt))
  );
  return spec.ask && !spec.noAuto ? [...list.slice(0, guideSize - 1), autoChoice] : list.slice(0, guideSize);
}

function openDecision(entry) {
  const items = [element('p', '이전 선택을 바꿔 새 답변을 요청해요. 기존 답변은 그대로 남아요.')];
  const seen = new Set();
  for (const turn of activeChat().entries.slice(-8).reverse()) {
    const previous = turn.decision;
    if (!previous || previous.options.length < 2 || seen.has(previous.kind)) continue;
    if (previous.origin !== 'ai') seen.add(previous.kind);
    items.push(element('h4', '선택한 내용 · ' + previous.label));
    for (const label of previous.options) {
      if (label === previous.label) continue;
      items.push(
        localButton(
          label,
          () => {
            closeDialog();
            void runChoice({ ...previous, label, revision: true, previous: previous.label }, entry);
          },
          'RefreshCw'
        )
      );
    }
  }
  items.push(
    localButton(
      '직접 입력',
      () => {
        closeDialog();
        $('prompt').focus();
      },
      'SquarePen'
    )
  );
  openDialog('선택 변경', items);
}

function outputFormats(entry, chart) {
  const options = [
    ...new Set([
      '보고서 작성',
      '공유 메일 초안 작성',
      '표로 정리',
      '체크리스트 만들기',
      '핵심만 요약',
      ...standardActions(entry, chart),
    ]),
  ];
  const actions = options.map((label) =>
    localButton(
      label,
      () => {
        closeDialog();
        void runChoice({ kind: 'formats', label, options, origin: 'local' }, entry, chart);
      },
      'ArrowRight'
    )
  );
  openDialog('어떤 형태로 만들까요?', [element('p', '지금까지의 대화를 바탕으로 새 답변을 요청해요.'), ...actions]);
}

async function runChoice(choice, entry, chart) {
  const { label } = choice;
  if (operation || confirming || fileBusy || harnessBusy || !guideSize) return;
  if (entry && activeChat()?.entries.at(-1) !== entry) return;
  if (label === '양식 저장' && entry?.kind === 'template')
    return downloadText('Vibdle-빈-양식.md', entry.reply, 'text/markdown');
  if (label === '파일 첨부' || label === '추가 로그 첨부') return $('upload').click();
  if (label === '내용 붙여넣기') {
    $('prompt').focus();
    notifyUser('입력창에 자료를 붙여 넣고 보내세요.');
    return;
  }
  if (label === copyFailure)
    return copyAnswer(['비들 오류 문의', '오류 · ' + (entry.error || entry.partialError), '모델 · ' + modelLabel(entry.route?.model || entry.model),
      '확인 시각 · ' + new Date().toLocaleString('ko-KR')].join('\n'));
  if (label === retryFailed) {
    if ($('prompt').value.trim() || attachedFiles().length || selectedTools().length)
      return notifyUser('입력창과 첨부를 비운 뒤 다시 눌러 주세요. 작성한 내용은 그대로 두었어요.', true);
    selectMode('agents');
    promptText(failedTasks(entry).join('\n'));
    return submitPrompt();
  }
  if (label === '도구 없이 계속' && choice.kind === 'recovery') {
    const files = attachedFiles();
    if (
      selectedTools().length ||
      ($('prompt').value.trim() && $('prompt').value.trim() !== entry.prompt) ||
      files.length !== entry.fileNames.length ||
      files.some((file, i) => file.name !== entry.fileNames[i])
    ) {
      notifyUser('원래 첨부와 질문을 확인하고 보내세요. 변경한 내용은 그대로 두었어요.');
      return;
    }
    if (
      (await askBeforeSend(
        '이번만 도구 없이 답변을 받을까요?',
        [entry.prompt, '현재 자료로만 다시 요청해요. 기본 답변 방식은 그대로 유지돼요.'],
        '도구 없이 요청하기'
      )) &&
      activeChat()?.entries.at(-1) === entry
    ) {
      promptText(entry.prompt);
      await submitPrompt(entry, null, true);
    }
    return;
  }
  if (label === '다시 시도') {
    if (
      mode === 'agents' ||
      attachedFiles().length ||
      selectedTools().length ||
      ($('prompt').value.trim() && $('prompt').value.trim() !== entry.prompt)
    ) {
      notifyUser('입력창과 첨부를 확인하고 보내기 버튼을 눌러 주세요.');
      return;
    }
    if (
      (await askBeforeSend(
        '이 질문을 다시 보낼까요?',
        [entry.prompt, '이미 처리된 작업이 있는지 확인해 주세요. 같은 요청이 반복될 수 있어요.'],
        '질문 다시 보내기'
      )) &&
      activeChat()?.entries.at(-1) === entry
    ) {
      promptText(entry.prompt);
      activeChat().guidedDraft = true;
      await submitPrompt(entry);
    }
    return;
  }
  if (label === '인용한 원문 확인' || label === '검토 내용 확인') {
    const review = $('messages').querySelector('.response:last-child .review-box');
    if (review) {
      review.open = true;
      review.scrollIntoView({ block: 'center' });
      return;
    }
  }
  if (label === '그래프로 보기' && chart) return showChart(chart);
  if (label === '설정 열기') return showSettings();
  if (label === '연결 확인') return connectionAction();
  if (label === '연결 설정') return void showQuickConnect();
  if (label === 'API 키 바꾸기') return showKey();
  if (label === '다른 모델 선택') return showModels();
  if (label === '새 대화 시작') return $('topNew').click();
  if (label === '질문 수정') {
    if (!$('prompt').value.trim()) restoreQuestion(entry);
    $('prompt').focus();
    return;
  }
  const draft = $('prompt').value;
  if (draft.trim()) {
    const chat = activeChat();
    if (
      (await askBeforeSend(
        '작성 중인 내용에 추가할까요?',
        [label, '작성한 글은 그대로 두고 선택한 내용을 덧붙여요. 확인한 뒤 보내세요.'],
        '입력창에 추가'
      )) &&
      chat === activeChat()
    ) {
      chat.guidedDraft = true;
      saveSessions();
      promptText(draft + '\n' + label);
    }
    return;
  }
  if (entry?.kind === 'agents') {
    const text = (entry.results || [])
      .map((item, i) => '작업 ' + (i + 1) + ' · ' + (item.reply || item.error || '미완료'))
      .join('\n\n');
    if (mode === 'agents') selectMode('chat');
    activeChat().guidedDraft = true;
    saveSessions();
    promptText(label + '\n\n' + text);
    notifyUser('작업 결과를 입력창에 모았어요. 보낼 내용을 확인해 주세요.');
    return;
  }
  if (mode === 'agents') {
    notifyUser('수동 분할을 마치고 일반 답변 방식으로 바꾸면 선택지로 이어갈 수 있어요.');
    return;
  }
  // A one-click suggestion must never silently send new attachments, tools, or
  // pre-existing drafts. Existing file and external-send confirmations still apply.
  if (selectedTools().length) {
    activeChat().guidedDraft = true;
    saveSessions();
    promptText(label);
    notifyUser('선택한 도구를 확인한 뒤 보내세요.');
    return;
  }
  if (label === '빈 양식 만들기' && activeChat()?.ask?.kind === 'material' && !attachedFiles().length)
    return blankDocument(activeChat(), choice);
  if (choice.origin === 'ai' && entry && !choice.answer && !choice.revision && !attachedFiles().length) {
    if (!TaskEngine.compatible(entry.task,label)) return notifyUser('이 선택은 현재 요청과 충돌합니다. 새로운 제안을 받아 주세요.',true);
    if (choice.action && boundAction(entry, label) !== choice.action) return;
    if (choice.action?.op === 'check' && canReview(entry, entry)) {
      if (entry.finalCheck?.ok && !staleReview(entry)) return notifyUser('현재 버전은 검토를 마쳤어요. 저장하거나 추가로 수정할 수 있어요.');
      return saveFinal(entry, entry, choice, staleReview(entry));
    }
    const stage = await inferWritingStage(entry, choice);
    if (stage === 'cancel' || entry !== activeChat()?.entries.at(-1)) return;
    if ($('prompt').value !== draft || attachedFiles().length || selectedTools().length || operation || !guideSize)
      return;
    if (stage) return startQuestion(stage, choice.label, [], choice);
  }
  await submitPrompt(null, choice);
}

// Reorder only. Keep model text and attribution, including alternate
// formats the user may intentionally want to switch to.
function rankVisibleChoices(labels, spec, entry) {
  if (spec.origin !== 'ai' || spec.ask || !entry?.reply) return labels;
  const table = /\|\s*:?-{2,}:?\s*\|/.test(entry.reply);
  const root = taskStart(activeChat()?.entries || []);
  const request = [root?.initialRequest || root?.prompt, entry.initialRequest, entry.prompt].filter(Boolean).join('\n');
  const duration = (text) => {
    const m = /(\d+)\s*분(?:\s*(\d+)\s*초)?|(\d+)\s*초/.exec(text);
    return m && Number(m[1] || 0) * 60 + Number(m[2] || m[3] || 0);
  };
  const length = duration(entry.prompt || '') || duration(request);
  // Prefer checks tied to a specific constraint. Keep deliberate changes
  // available, but rank proposals that change an explicit limit lower.
  const checks = (entry.criteria || []).map(intentKey);
  const rank = (label) => {
    if (
      checks.length &&
      /대신|교체|(?:\d+|한|두|세|네)\s*(?:개|줄|장|문장)\s*(?:더|추가)|확인한?\s*(?:후|뒤)|정해지면/.test(label)
    )
      return 2;
    if (length && duration(label) && duration(label) !== length && /버전|분량|길이|확장|단축/.test(label)) return 2;
    if (
      /(?:이름|주소|위치|전화번호|연락처|실명).{0,14}(?:넣어|추가|삽입|반영)/.test(label) &&
      !/이름|주소|위치|전화번호|연락처|실명|가상|예시|창작/.test(request)
    )
      return 2;
    if (
      table &&
      /표로\s*(?:다시\s*)?(?:정리|작성|변환)|표\s*형태로$|reformat as a table/i.test(label) &&
      !/추가|별도|바꿔|재배치|번역|다른|나눠|세분/.test(label)
    )
      return 1;
    if (checks.length && /검토|검증|점검|확인|누락|보완|유지|검수|대조|통합|완성/.test(label)) {
      const terms = label
        .split(/\s+/)
        .map(intentKey)
        .filter((t) => t.length >= 2);
      if (terms.some((term) => checks.some((c) => c.includes(term.slice(0, Math.min(term.length, 3)))))) return -1;
    }
    return 0;
  };
  return [...labels].sort((a, b) => rank(a) - rank(b));
}

function choiceGroup(spec, entry, chart) {
  const box = element('section', undefined, 'guide');
  const heading = element('div', undefined, 'guide-head');
  const title = element('strong', spec.title);
  const buttons = element('div', undefined, 'guide-options');
  const labels = entry?.task?.planned
    ? choiceLabels(spec, entry, chart)
    : rankVisibleChoices(choiceLabels(spec, entry, chart), spec, entry);
  const editable = labels.filter(
    (label) => !localActions.has(label) && !(spec.origin === 'ai' && label === autoChoice)
  );
  heading.append(title);
  if (
    entry &&
    entry.kind !== 'agents' &&
    activeChat()
      .entries.slice(-8)
      .some((t) => t.decision?.options?.length > 1)
  ) {
    heading.append(localButton('선택 변경', () => openDecision(entry), 'RefreshCw', 'guide-edit'));
  } else if (!entry) {
    heading.append(localButton('원래 질문 수정', editQuestion, 'SquarePen', 'guide-edit'));
  }
  box.setAttribute('aria-label', spec.title);
  box.dataset.kind = spec.kind;
  box.dataset.attached = String(Boolean(attachedFiles().length));
  for (const [i, label] of labels.entries()) {
    const origin = spec.origin === 'ai' && label !== autoChoice ? 'ai' : 'local';
    const action = origin === 'ai' && !spec.ask ? boundAction(entry, label) : undefined;
    const choice = { label, kind: spec.kind, options: editable, answer: spec.ask, origin, action };
    const button = localButton(
      label,
      () => runChoice(choice, entry, chart),
      label === autoChoice ? 'Sparkles' : label === '그래프로 보기' ? 'ChartLine' : undefined,
      'guide-pick'
    );
    button.dataset.choice = label;
    button.dataset.origin = origin;
    if (action) button.dataset.operation = action.op;
    if (
      i === 0 &&
      !['review', 'done', 'hold'].includes(entry?.task?.phase) &&
      (spec.fields || !(spec.ask && spec.origin === 'ai' && attachedFiles().length))
    ) {
      const badge = element('small', '추천', 'guide-badge');
      badge.setAttribute('aria-hidden', 'true');
      button.append(badge);
    }
    if (!localActions.has(label))
      button.title =
        {
          check: '현재 결과를 검토하고 필요한 부분만 보완해요',
          patch: '선택한 부분만 수정해요',
          repair: '빠진 조건을 반영해요',
          edit: '이 결과물을 바탕으로 편집해요',
        }[action?.op] || '이 내용으로 계속하기';
    buttons.append(button);
  }
  const line = element('div', undefined, 'guide-note');
  const info = spec.fields
    ? '파일의 열을 기기에서 확인했어요.' + (spec.fields.quality ? '' : ' 품질 분석에는 불량·품질 자료가 더 필요해요.')
    : entry?.simpleWriting
      ? '글자 수를 기기에서 확인했어요. 더 필요한 작업만 선택하세요.'
      : !entry
        ? spec.origin === 'ai'
          ? 'AI가 제안한 답이에요. 직접 입력해도 돼요.'
          : '기본 선택지예요. 직접 입력해도 돼요.'
        : spec.kind === 'fallback'
          ? '검증된 AI 제안이 없어 기본 동작을 보여 드려요.'
          : spec.kind === 'failure'
            ? '다시 요청하기 전에 이미 처리된 작업이 있는지 확인하세요.'
            : entry.fileNames?.length
              ? '다음 답변은 앞선 결과를 활용해요. 원본은 검토할 때 별도로 확인해요.'
              : entry.kind === 'agents'
                ? '결과를 입력창에서 확인한 뒤 보낼 수 있어요.'
                : 'AI가 목표와 대조한 제안이에요. 직접 입력해도 돼요.';
  line.append(element('span', info));
  if (spec.kind === 'audience' || spec.kind === 'tone') {
    const hints = element('details', undefined, 'style-sample');
    hints.append(element('summary', '선택하기 전에 문장 예시 비교'));
    const samples =
      spec.kind === 'tone'
        ? [
            '확인 후 회신 부탁드립니다.',
            '편하실 때 확인해 주시면 감사하겠습니다.',
            '아래 내용을 검토하여 주시기 바랍니다.',
          ]
        : [
            '핵심 결과와 다음 조치를 먼저 보고드립니다.',
            '주요 영향과 결정이 필요한 사항을 요약했습니다.',
            '담당자별 작업과 기한을 공유합니다.',
          ];
    const preview = (label) => {
      const idx =
        spec.kind === 'tone'
          ? /정중|간결/.test(label)
            ? 0
            : /친근|부드럽/.test(label)
              ? 1
              : /격식|공식/.test(label)
                ? 2
                : -1
          : /팀장/.test(label)
            ? 0
            : /임원|경영/.test(label)
              ? 1
              : /실무/.test(label)
                ? 2
                : -1;
      if (idx >= 0) hints.append(element('p', label + ' · ' + samples[idx]));
    };
    labels.forEach(preview);
    if (hints.childElementCount > 1) line.prepend(hints);
  }
  if (!entry && activeChat()?.ask?.next?.screened && activeChat()?.ask?.next?.options?.length) {
    const ask = activeChat().ask;
    line.append(
      localButton(
        ask.basic ? 'AI 선택지' : '기본 선택지',
        () => {
          ask.basic = !ask.basic;
          renderScreen();
        },
        'RefreshCw',
        'guide-type'
      )
    );
  }
  if (
    entry?.reply &&
    !entry.error &&
    !entry.partialError &&
    entry.kind !== 'template' &&
    !entry.truncated &&
    !entry.extended &&
    (!entry.reviews?.length || entry.reviews.at(-1).review.status === 'PASS')
  ) {
    if (
      !spec.ask &&
      entry.decision?.kind !== 'combine' &&
      activeChat().entries.length > 1 &&
      (entry.decision?.origin === 'ai' || (entry.guided && spec.kind === 'fallback'))
    ) {
      const label = '수정한 부분을 반영해 처음 요청한 형식과 범위에 맞는 전체 결과물을 빠짐없이 완성해 줘.';
      const combine = localButton(
        '전체에 반영',
        () => runChoice({ kind: 'combine', label, options: [], origin: 'local' }, entry),
        'Files',
        'guide-type'
      );
      combine.title = label;
      line.append(combine);
    }
    if (spec.origin === 'ai') {
      if (spec.needsSource) {
        const label = '현재 자료로 보고서 작성';
        line.append(localButton('파일 첨부', () => $('upload').click(), 'Paperclip', 'guide-type'));
        line.append(
          localButton(
            label,
            () => runChoice({ kind: 'sourceReply', label, options: [], origin: 'local' }, entry),
            'Files',
            'guide-type'
          )
        );
      }
      if (chart) line.append(localButton('그래프로 보기', () => showChart(chart), 'ChartLine', 'guide-type'));
      if (uncertainValues.has(entry)) {
        const label = '새로 추가된 수치와 연락처 빼고 다시 작성';
        line.append(
          localButton(
            label,
            () => runChoice({ kind: 'repair', label, options: [], origin: 'local' }, entry),
            'RefreshCw',
            'guide-type'
          )
        );
      }
    }
    if (!spec.ask && ['suggestions', 'fallback'].includes(spec.kind)) {
      line.append(
        localButton('다른 AI 제안', () => planChoices(activeChat(), entry, 'more'), 'Sparkles', 'guide-type guide-edit')
      );
      if (entry.previousChoices)
        line.append(
          localButton(
            '이전 제안',
            () => {
              [entry.next, entry.previousChoices] = [entry.previousChoices, entry.next];
              saveSessions();
              renderScreen('keep');
            },
            'RefreshCw',
            'guide-type guide-edit'
          )
        );
    }
    line.append(localButton('다른 형식', () => outputFormats(entry, chart), 'Files', 'guide-type guide-formats'));
  }
  line.append(localButton('직접 입력', () => $('prompt').focus(), 'SquarePen', 'guide-type'));
  box.append(heading);
  if (entry && spec.ask && isClarification(entry)) {
    box.append(element('p', '답을 고르거나 직접 입력하면 결과물을 이어서 만들어요.', 'guide-context'));
  } else if (entry && !spec.ask && ['suggestions', 'fallback'].includes(spec.kind) && entry.guided) {
    const first = taskStart(Turns.history(activeChat().entries));
    if (first && first !== entry) {
      const goal = element('details', undefined, 'guide-context');
      goal.append(
        element('summary', '처음 요청과 선택한 내용 보기'),
        element('p', first.initialRequest || first.prompt)
      );
      const labels = activeChat()
        .entries.slice(activeChat().entries.indexOf(first))
        .flatMap((t) => [t.priorDecision?.label, t.decision?.label])
        .filter(Boolean);
      if (labels.length) goal.append(element('p', labels.join(' → ')));
      box.append(goal);
    }
  }
  if (
    entry &&
    !entry.finalCheck &&
    !spec.ask &&
    ['suggestions', 'fallback'].includes(spec.kind) &&
    !writingIntent(entry.prompt).format &&
    sourceFields.has(entry)
  ) {
    const label =
      '팀장 보고용 보고서 작성. 결론과 다음 조치를 먼저, 수치 근거와 비교표를 뒤에 간결하게 정리해 줘. 확인되지 않은 원인은 단정하지 마.';
    const quick = localButton(
      '팀장님께 핵심만 보고',
      () => runChoice({ kind: 'formats', origin: 'local', label, options: [] }, entry, chart),
      'Files',
      'report-action'
    );
    quick.title = label;
    box.prepend(quick);
    buttons.querySelector('.guide-badge')?.remove();
  }
  if (
    (entry?.finalCheck?.ok || (entry?.simpleWriting && !entry.next)) &&
    !spec.ask &&
    ['suggestions', 'fallback'].includes(spec.kind)
  ) {
    const fold = element('details', undefined, 'next-more');
    fold.append(
      element('summary', entry.finalCheck?.ok ? '다른 작업 이어가기' : '더 다듬거나 AI 제안 받기'),
      ...box.childNodes,
      buttons,
      line
    );
    box.replaceChildren(fold);
  } else box.append(buttons, line);
  return box;
}

function renderQuestion(chat) {
  const ask = chat.ask;
  const bubble = element('div', ask.base, 'bubble message-text');
  const reply = element('article', undefined, 'response clarify');
  reply.append(assistantHeader(''), choiceGroup(questionSpec(ask)));
  if (ask.calls?.length) {
    const meta = element('details', undefined, 'entry-meta');
    meta.append(element('summary', '선택지 생성 정보'), element('div', usageText(ask), 'token-usage'));
    reply.append(meta);
  }
  if (ask.files?.length && !attachedFiles().length)
    reply.append(element('p', '원래 첨부한 자료를 다시 첨부하거나 원래 질문을 수정해 주세요.', 'inline-error'));
  $('messages').append(bubble, reply);
}
const uncertainValues = new WeakSet();
function appendFollowUp(response, entry) {
  if (!guideSize || entry.pending || entry.continuing || activeChat()?.ask || activeChat()?.entries.at(-1) !== entry)
    return;
  if (!entry.error && !entry.reply && !entry.results?.length) return;
  const data = entry.kind === 'agents' ? undefined : chartData(response);
  response.append(choiceGroup(followUp(entry, data), entry, data));
}
function refreshGuidance() {
  const ask = activeChat()?.ask;
  const group = $('messages').querySelector('.clarify .guide');
  if (group && ask && group.dataset.attached !== String(Boolean(attachedFiles().length))) {
    group.replaceWith(choiceGroup(questionSpec(ask)));
    watchChoices();
  }
  const template = $('messages').querySelector('.guide[data-kind=template]');
  if (template && template.dataset.attached !== String(Boolean(attachedFiles().length))) {
    const entry = activeChat().entries.at(-1);
    template.replaceWith(choiceGroup(followUp(entry), entry));
    watchChoices();
  }
  for (const button of $('messages').querySelectorAll('.guide-pick,.guide-edit,.report-action'))
    button.disabled = Boolean(operation || harnessBusy || confirming || fileBusy || keyUpdating);
  if (activeChat()?.ask || isClarification(activeChat()?.entries.at(-1)))
    $('prompt').placeholder = '원하는 방향을 직접 적어도 돼요';
  else if (guideSize && activeChat()?.entries.length && mode !== 'agents')
    $('prompt').placeholder = '추가로 궁금한 내용을 직접 입력하세요';
}

let choiceObserver;
function watchChoices() {
  choiceObserver?.disconnect();
  const jump = $('guideJump');
  jump.hidden = true;
  const group = $('messages').querySelector('.guide');
  jump.onclick = null;
  if (!group) return;
  const first =
    group.querySelector('.next-more > summary') || group.querySelector('.report-action,.guide-pick') || group;
  jump.onclick = () => {
    first.scrollIntoView({ block: 'center' });
    first.focus({ preventScroll: true });
  };
  choiceObserver = new IntersectionObserver(
    ([event]) => {
      if (group.isConnected)
        jump.hidden =
          event.intersectionRatio >= 0.99 || event.boundingClientRect.bottom <= (event.rootBounds?.top || 0);
    },
    { root: $('scroll'), threshold: [0, 0.99, 1] }
  );
  choiceObserver.observe(first);
}
