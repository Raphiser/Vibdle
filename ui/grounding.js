'use strict';

// Compare candidate claims only with user-provided material. Neither another
// model's checklist nor a prior draft is a primary source.
const Grounding = (() => {
  const compact = (s) => s.replace(/[\s*_]/g, '').normalize('NFC');
  const writing =
    /메일|이메일|편지|문안|메시지|초대장|초청장|답장|답변문|안내|공지|보고|정리|요약|비교|원문|다듬|메모|회의록|회신|상담|첨부|문의|공유|기록|접수|문자|작성해|사과/;
  const creative =
    /소설|소재를|시나리오|창작|역할극|가상(?:의|으로)?(?:대화|사례|예시|상황|인물|회사)|가정해|예시로|아이디어|브레인스토밍|임의로(?:정|만들)|자유롭게|예시를?써|예시를?만들|코드|정규식/;
  const without = /하지(?:마|말|않)|쓰지|언급금지|넣지|제외해|추측금지|금지|덧붙이지/;
  const states = [
    ['구매 결정', /(?:구매|구입)(?:여부|결정|확정|를결정)/],
    ['계약 체결', /계약(?:을|이|은|도)?(?:체결|확정)/],
    ['내부 승인', /(?:내부|사내|최종|예산|결재권자)(?:결재|승인)/],
    ['예약', /(?:예약|대관)(?:이|은|을|도|이최종)?(?:확정|완료|취소)/],
    ['발주', /(?:발주|주문)(?:가|이|는|은|를|을)?(?:확정|완료|취소)|확정된?발주/],
    ['지원금 지급', /(?:지원금|보상금)(?:이|을|은)?지급/],
    ['결제', /결제(?:가|는|를)?(?:완료|승인|취소)/],
    [
      '도입 결정',
      /(?:도입|시행|출시)(?:을|이|은|여부[는가를]?|하기로)?(?:아직|이미|최종)?(?:결정|확정|승인|취소|결론|미정|미결정|검토중|논의중)/,
    ],
    ['환불', /환불(?:이|은|을|처리가|처리는|처리)?(?:완료|승인|확정|처리되|처리했|해드렸)/],
    ['교환', /교환(?:이|은|을|처리가|처리는|처리)?(?:완료|승인|확정|처리되|처리했|해드렸)/],
    ['재발송', /(?:재발송|재배송|재출고)(?:이|은|을)?(?:완료|승인|확정|했|되었|됐)/],
    ['복구 완료', /(?:복구|정상화)(?:가|를|는|작업이)?(?:완료|되었|됐|했)/],
  ];
  function status(line) {
    // Whitespace removal joins "이미 결정" and can make it look like "미결정".
    line = line.replace(/이미(?=(?:결정|승인|확정|완료)(?:되|됐|했|하|된|한|됨|함))/g, '');
    if (
      /미정|대기|기다리|진행중|확인중|결정전|검토단계|예정없|미확정|미승인|미결정|아직|보류|검토중|논의중|미완료|되지않|하지않|되지못|하지못|아닙|아님|아니|결론(?:을내리지|이나지)|결정이안|정해지지|확정전/.test(
        line
      )
    )
      return 'open';
    if (/예정|계획|예상|예고|검토할/.test(line)) return 'planned';
    if (/취소|철회|반려|거절|불가/.test(line)) return 'denied';
    return 'asserted';
  }
  const intent =
    /해주|해주세요|해줘|알려주|부탁|바랍니다|가능여부|가능할|가능한지|여쭙|문의드|확인요청|되면|할경우|한다면|될경우|한다는가정|[?？]/;
  const split = (s) =>
    s
      .split(
        /(?:\r?\n|[。.!！](?=\s|$)|[,，](?!\d)|(?<=[?？]|이며|하고|였고|했으며|했지만|없지만|않지만|아니며|아니고)\s+)/
      )
      .map(compact)
      .filter(Boolean);
  const action =
    /안내|공지|알려|연락|공유|전달|회신|발송|배송|재출고|보상|환불|교환|처리|지급|보고|복구|조치|지원|확인|재발방지|점검|결정|확정/;
  const followUp = /(?:추후|별도로?|나중에|향후|따로)(?:안내|공지|공유|전달|발송)/;
  const promise = new RegExp('(?:' + action.source + ')' +
    '(?:을|를|해|해드리|드리|드릴|하|할|될|되|드리도록하|해드리도록하|해드릴|해드릴수있도록하){0,3}(?:겠습니다|예정입니다|게요|것입니다)' +
    '|' + followUp.source + '(?:됩니다|합니다|한다|된다|예정)', 'g');
  const communication = /안내|공지|알려|연락|공유|전달|회신/;
  const withdrawn = /약속.{0,5}(?:빼|취소|삭제|제외|금지|없)|하지(?:마|말|않)|예정없|할수없/;
  function promiseAllowed(word, lines, changes) {
    for (const group of changes) {
      const latest = group.find((s) => s.includes(word) && (withdrawn.test(s) || s.match(promise)));
      if (latest) return !withdrawn.test(latest);
    }
    return lines.some((s) => {
      if (without.test(s) || withdrawn.test(s) || /미정|미확정/.test(s)) return false;
      if (!s.includes(word) && !(communication.test(word) && communication.test(s))) return false;
      return followUp.test(s) || /약속|예정|계획|할게|하겠|드리겠|드릴게|하기로|할거|할것|한다[.。]?$|하기$|할예정|전달할|알릴게|알려드릴|해드릴/.test(
        s
      );
    });
  }
  // "열두 명" and "12명" are one value. Only read a numeral that is directly
  // followed by a counter, so that ordinary words keep their meaning.
  const tens = { 열: 10, 스물: 20, 스무: 20, 서른: 30, 마흔: 40, 쉰: 50, 예순: 60, 일흔: 70, 여든: 80, 아흔: 90 };
  const ones = { 한: 1, 하나: 1, 두: 2, 둘: 2, 세: 3, 네: 4, 다섯: 5, 여섯: 6, 일곱: 7, 여덟: 8, 아홉: 9 };
  const numeral = new RegExp('(?<![가-힣])(?:(' + Object.keys(tens).join('|') + ')(' + Object.keys(ones).join('|') + ')?|(' +
    Object.keys(ones).join('|') + '))(?=\\s*(?:명|개|대|건|장|권|점|시(?![가-힣]*[장작설])|시간|주(?![가-힣]*[문])|달|배(?![가-힣]*[송달])))', 'g');
  const dayWords = { 하루: 1, 이틀: 2, 사흘: 3, 나흘: 4, 닷새: 5, 엿새: 6, 이레: 7, 여드레: 8, 아흐레: 9, 열흘: 10, 보름: 15 };
  function digits(text) {
    return text.replace(numeral, (_, ten, one, only) => String((tens[ten] || 0) + (ones[one || only] || 0)));
  }
  // Compare whole values and preserve the business/calendar day distinction.
  const period = text => digits(text)
    .replace(new RegExp('(?<![가-힣])(?:' + Object.keys(dayWords).join('|') + ')(?![가-힣]*마다)', 'g'), w => dayWords[w] + '일')
    .replace(/일주일/g, '7일').replace(/(\d+)\s*달(?!러)/g, '$1개월').replace(/(\d+)\s*시간\s*반/g, '$1시간 30분');
  function* spans(text) {
    for (const m of text.matchAll(
      /(?:(기간|소요\s*시간)(?:은|는|이|가|:)?\s*)?(영업일\s*(?:기준\s*)?)?(?<![\d.])(\d{1,8})\s*(?:(영업일|일|주|개월)|(시간)(?:\s*(\d{1,2})\s*분)?|(분))(?!기|율)\s*(이내|내에|안에|후에|뒤에|(?:이\s*)?(?:지나|지난|경과)|소요|걸립|걸려|걸리|걸린|동안|간)?/g
    )) {
      const n = Number(m[3]), end = text.slice(m.index + m[0].length);
      const kind = m[5] || m[7] ? '분' : m[4] === '주' ? '일' : m[2] && m[4] === '일' ? '영업일' : m[4];
      const size = m[5] ? n * 60 + Number(m[6] || 0) : m[4] === '주' ? n * 7 : n;
      const limit = /이내|내에|안에/.test(m[8]) ? '이내' : /후에|뒤에/.test(m[8]) ? '후' : '';
      // A day of the month is not a duration.
      const date = m[4] === '일' && !m[8] && /월\s*$/.test(text.slice(0, m.index));
      yield { key: size + kind, limit, date, claimed: !!m[8] || (!!m[1] && !/^(?:부터|~|[-–—])/.test(end)), label: m[0].trim() };
    }
  }
  function durations(text) {
    return [...spans(period(text))].filter(d => d.claimed);
  }
  // Conflicting published times do not establish that the organiser has
  // not chosen a time. Keep questions, conditions and uncertainty about
  // which source is right distinct from positive claims about the event.
  function unresolvedTime({ goal, edits = [], source = '', choices = [] }) {
    const task = [goal, ...edits].join('\n');
    if (!/문의|질의/.test(task) || !/확정하지|어느\s*쪽|서로\s*다|상이|불일치|상충/.test(task) ||
        /인용|번역|그대로|가상|예시로/.test(task)) return false;
    const facts = task + '\n' + source;
    if (/미정|미확정|(?:확정|결정)(?:전|대기|보류|되지않|하지못|하지않)|정해지지않|정하지(?:못|않)|정해진(?:게|것이|시간이|시각이|일정이)없|아직안(?:정|결정|확정)/.test(compact([facts,...choices].join('\n'))))
      return false;
    return new Set(stamps(facts).filter(s => String(s.key).includes(':')).map(s => s.key)).size >= 2;
  }
  const timeClaim = /(?:두(?:가지)?(?:시간|시각|일정)|둘다|양쪽|두쪽|어느쪽도|(?:시작|행사|공연)?(?:시간|시각|일정))[은는이가도]?(?:모두|둘다|다)?(?:현재|아직|아직까지)?(?:미정|미확정|(?:(?:확정|결정)되지|정해지지)않(?:았|은|습|다|음))(?:은?상태)?(?:습니다|어요|다|음|입니다|이다|이에요|임|이며|이므로|상태입니다)?(?=[.。!]|$)/;
  const standaloneTimeClaim = new RegExp('^(?:현재|아직)?' + timeClaim.source + '[.。!]?$');
  // A causal clause asserts the premise too. Keep conditionals such as
  // "확정되지 않았다면" and indirect questions such as "미정인지" intact.
  const timePremise = /(?:어느쪽도|양쪽|둘다|두시간|두시각|시간|시각|일정|아직|현재)(?:은|는|이|가|도)?(?:모두|둘다)?(?:아직|현재)?(?:(?:(?:확정|결정)되지|정해지지)않(?:았으므로|았기에|았기때문에|아(?!도|야)서?|은관계로|은상태(?:로|라(?!면)서?|이므로)|았지만|았고)|미(?:확)?정(?:이라(?!면)서?|이므로|인관계로|이기에))/;
  const needsTimeCheck = /^(?:정확한|실제)?(?:시작|행사|공연)?(?:시각|시간|일정)(?:에대한|의)?확인이필요(?:하다|합니다|해요)[.。]?$/;
  function timeSummary(line) {
    const rest = line.replace(timePremise, (claim,offset)=>offset === 0 ? '' : claim);
    return needsTimeCheck.test(rest.replace(/^[,，]/,''));
  }
  const basisNote = /^(?:작성)?근거[:：].*(?:시각|시간|비교|확정|미정|출처)/;
  const dateNote = /^(?:작성|인계)?(?:날짜|일자)[:：](?:미정|미확정|미상)$/;
  const dateRequested = /날짜|일자|작성일|인계일|인수일|인계시점|인계시기|양식|서식/;
  const blankField = /\[(?:(?:작성|인계)?(?:날짜|일자|일시)|작성일|인계일|(?:사용자|작성자|담당자|인계자|인수자)(?:이름|성명)?|이름|성명)\]/;
  const blankLine = /^[-·•]?(?:(?:작성일|작성일자|일자|날짜|인계일|작성자|담당자|인계자|인수자|이름|성명)[:：])?\[[^\]]+\](?:확인및기록필요)?[.。]?$/;
  const fieldsRequested = form => blankField.test(form) ||
    /양식|서식|템플릿|빈칸|공란|비워|비운채|기입란|입력란|채워넣|채울수|직접기입|직접입력|자리표시|플레이스홀더|대괄호/.test(form);
  const selfReview = /^검토결과[,，]?(?:제공된|주어진|원문|작성한).{0,42}(?:일치여부|일치함|일치한다|일치합니다)/;
  function draftIssue(ctx, draft) {
    const {goal, edits = [], source = '', choices = []} = ctx;
    const request = [goal,...edits].join('\n');
    if (creative.test(compact(request)) || /인용|번역|그대로|프롬프트|지시문|요청문/.test(request)) return '';
    const form = compact([request,...choices].join('\n'));
    if (/대체\s*(?:텍스트|문구)|이미지\s*설명/.test(request) &&
        /(?:대체(?:텍스트|문구)|이미지설명)[^.!?。]{0,55}(?:작성|생성|묘사|설명|만들어|표현|써)(?:하|해)?(?:줘|주세요|세요|라|바랍니다|주십시오)(?=[.!。]|$)/.test(compact(draft)))
      return '대체 텍스트를 작성해 달라는 지시를 반복하지 말고 그림에서 보이는 내용을 직접 묘사하세요.';
    if (unresolvedTime(ctx)) {
      const lines = draft.split(/\r?\n/).map(compact);
      if (lines.some(s => timeClaim.test(s) || timePremise.test(s)))
        return '시각 표기가 서로 다른 것만으로 실제 일정이 미확정이라고 단정하지 마세요. 두 출처의 차이를 설명하고 정확한 시각을 물어보세요.';
      if (lines.some(timeSummary) && !/문의드|문의합|여쭙|[?？]|(?:확인|회신|답변)(?:을|를)?(?:부탁|요청|해주)|알려주/.test(compact(draft)))
        return '확인이 필요하다는 요약으로 끝내지 말고 수신자에게 정확한 시각을 직접 요청하세요.';
      if (!/근거|출처|각주/.test(form) && basisNote.test(compact(draft.trim().split(/\r?\n/).at(-1))))
        return '문의문에 덧붙인 작성 근거 메모를 빼고 수신자에게 전달할 내용만 남기세요.';
    }
    if (/인계|인수인계/.test(goal) && !source) {
      const lines = draft.split(/\r?\n/).map(compact);
      if (!fieldsRequested(form) && lines.some(s=>blankField.test(s)))
        return '인계문에 이름이나 날짜를 적는 빈칸이 남았어요. 자료에 없는 정보는 추측하지 말고 해당 항목을 생략하세요.';
      if (!dateRequested.test(form) && lines.some(s => dateNote.test(s)))
        return '자료에 없는 날짜를 미정으로 단정하지 말고 날짜 필드를 생략하세요.';
      if (!/검토|검증|대조|평가/.test(form) && lines.some(s => selfReview.test(s)))
        return '인계 내용에서 모델이 덧붙인 검토 결과를 빼세요.';
    }
    return '';
  }

  function prepare(ctx, draft) {
    const { goal = '', edits = [], source = '', choices = [] } = ctx;
    if (!source && !edits.length && !creative.test(compact(goal)) && !/번역|인용|그대로|프롬프트|지시문|요청문/.test(goal)) {
      const form = compact([goal,...choices].join('\n'));
      // Only trim an unsupported, self-contained promotional ending.
      // The named item and the complete sensory description must remain.
      if (/메뉴판|메뉴\s*소개/.test(goal) && !/페어링|곁들|추천|비유|조합|표로/.test(form)) {
        draft = draft.replace(/^([^:：\n\r]{1,32})([:：][ \t]*[^\n\r.?!|]{2,64}(?:풍미|맛|향))[과와][ \t]+(?:[가-힣]{1,8}[ \t]+)?([가-힣]{1,12})[이가][ \t]+만난[ \t]+(?:특별한|새로운)[ \t]+(?:경험|맛)([.。]?[ \t]*)$/gm,
          (line, title, sensory, ingredient, end) =>
            title.trim() && goal.includes(title.trim()) && !/듯|같은|페어링|곁들|비유|추천/.test(line) &&
            menuBlend(goal,source,line)===ingredient ? title+sensory+end : line);
      }
      if (unresolvedTime(ctx)) {
        // Remove only standalone boilerplate. Never discard a source name,
        // time, question, extra user information, or a requested footnote.
        const lines = draft.trimEnd().split(/\r?\n/);
        const count = lines.length;
        if (timeSummary(compact(lines.at(-1))) && !/그대로|표로|제목|요약|한문장|한줄/.test(form) &&
            new Set(stamps(lines.slice(0,-1).join('\n')).filter(s=>String(s.key).includes(':')).map(s=>s.key)).size >= 2) {
          lines[lines.length-1] = '정확한 시각을 확인해 주세요.';
          if (/^(?:요청된)?(?:시간|시각)비교정리결과$/.test(compact(lines[0]))) {
            lines.shift();
            if (!lines[0]?.trim()) lines.shift();
          }
          draft = lines.join(draft.includes('\r\n') ? '\r\n' : '\n');
        }
        if (!/근거|출처|각주/.test(form) && basisNote.test(compact(lines.at(-1))) &&
            !/\d|[?？]|[.。!].*[가-힣A-Za-z]/.test(lines.at(-1))) {
          lines.pop();
          if (/^\s*(?:—|---)\s*$/.test(lines.at(-1))) lines.pop();
        }
        const kept = lines.filter(s => !standaloneTimeClaim.test(compact(s)));
        const rest = kept.join(draft.includes('\r\n') ? '\r\n' : '\n').trimEnd();
        if (kept.length < count && /\d+\s*시/.test(rest) && /문의|확인|알려|[?？]/.test(rest)) draft = rest;
      }
      if (/인계/.test(goal)) {
        const lines = draft.trimEnd().split(/\r?\n/);
        const count = lines.length;
        const last = compact(lines.at(-1));
        if (!/검토|검증|대조|평가/.test(form) && selfReview.test(last) && !/\d|[?？]/.test(last) &&
            last.split(/[.。!]/).filter(Boolean).every(s => /검토|일치여부|명시|기록되|불확실|첨부되지않/.test(s)))
          lines.pop();
        const keepFields = fieldsRequested(form);
        const kept = lines.filter((s,i) => {
          const row = compact(s);
          if (!keepFields && blankField.test(row) && blankLine.test(row) &&
              !/날짜|작성일|일자|서명|기록필요|이름|성명/.test(form)) return false;
          return i > 5 || dateRequested.test(form) || keepFields || !dateNote.test(row);
        });
        if (kept.length < count && kept.some(s => s.trim())) draft = kept.join(draft.includes('\r\n') ? '\r\n' : '\n').trimEnd();
      }
    }
    if (!/메일|문의|회신|답장/.test(goal) || edits.length || creative.test(compact(goal))) return draft;
    const facts = compact(goal + '\n' + source);
    // A non-binding enquiry conveys nothing about internal procurement.
    // Remove only a standalone redundant clause, never the entire sentence.
    if (!/발주|견적|주문/.test(facts) || /구매|구입|직접인용|그대로인용/.test(facts)) return draft;
    return draft.replace(
      /((?:발주|주문)(?:가|이|는|은)?\s*)아니(?:며|고),?\s*(?:아직\s*)?(?:구매|구입)\s*결정(?:은|이|도)?\s*(?:아직\s*)?(?:이루어지지|이뤄지지|내려지지|되지)\s*않(?:았)?습니다(?=[.。!]|$)/gm,
      '$1아닙니다'
    );
  }
  const weekdays = '월화수목금토일';
  const validDay = (m, d) => +m >= 1 && +m <= 12 && +d >= 1 && +d <= 31;
  // Write numeric dates and short weekday lists the way a full Korean
  // sentence does before comparing. "source" also accepts "6/10" and "6.10"
  // without a cue: reading a fraction as a date there only adds a known value.
  function sameDates(text, source) {
    const day = (all, m, d) => validDay(m, d) ? +m + '월 ' + +d + '일 ' : all;
    const cue = source ? '' : '(?=\\s*(?:\\([월화수목금토일]\\)|[월화수목금토일]요일|까지|부터|에(?![가-힣])|(?:오전|오후|낮|저녁|밤|새벽|아침)?\\s*\\d{1,2}\\s*(?::|시(?!간))))';
    const week = [...weekdays].join('');
    return digits(text)
      .replace(/(?<!\d)(?:19|20)?\d\d\s*([-./])\s*(\d{1,2})\s*\1\s*(\d{1,2})(?!\d)\.?/g, (all, _, m, d) => day(all, m, d))
      .replace(new RegExp('(?<![\\d/.])(\\d{1,2})\\s?/\\s?(\\d{1,2})(?![\\d/])' + cue, 'g'), day)
      .replace(new RegExp('(?<![\\d/.])(\\d{1,2})\\.(\\d{1,2})\\.?(?!\\d|\\s*(?:%|배|점|[a-zA-Z가-힣]*원|[만억]))' + cue, 'g'), day)
      .replace(/([월화수목금토일])\s*요일/g, '$1요일')
      .replace(new RegExp('((?:다다음|다음|이번|금|차|지난|저번)\\s*주)\\s*([' + week + '])(?![가-힣])', 'g'), '$1 $2요일')
      .replace(new RegExp('(?<![가-힣])([' + week + '])\\s*[~∼〜–-]\\s*([' + week + '])(?:요일)?(?![가-힣]*[가-힣]월|\\d)', 'g'), (all, a, b) => {
        const from = week.indexOf(a), to = week.indexOf(b);
        return from < to ? week.slice(from, to + 1).split('').map(d => d + '요일').join(' ') + ' ' : all;
      })
      .replace(new RegExp('(?<![가-힣])[' + week + '](?:요일)?(?:\\s*[,，·/]\\s*[' + week + '](?:요일)?)+(?=에|은|는|이|가|의|마다|을|를|로|만|까지|[^가-힣]|$)', 'g'), list => {
        const named = list.match(/[월화수목금토일](?=요일|\s*[,，·/]|$)/g) || [];
        return new Set(named).size === named.length && named.join('') !== '월일' ? named.map(d => d + '요일').join(', ') : list;
      });
  }
  // A time written without a half of the day can mean either one. Keep both
  // readings, and let a range or a list carry the last stated half forward.
  const connected = /^[\s*_|]*(?:부터|에서|까지|[~∼〜–—-]|와|과|및|또는|이나|,|·|\/)+[\s*_|]*$/;
  function stamps(text) {
    const values = [];
    let month, end = -1, half, last, stop = -1;
    const clock24 = /(?<!\d)(?:1[3-9]|2[0-3])(?:\s*시(?!간)|:\d\d)|(?<!\d)0\d:\d\d/.test(text);
    for (const m of text.matchAll(
      /(?<!\d)(?:(\d{1,2})월\s*)?(\d{1,2})일(?!간|째|본|부(?!터)|정|상|반)|(?<!\d)(오전|오후|새벽|아침|낮|점심|저녁|밤)?[ \t]{0,3}(?<!\d)(\d{1,2})(?:시(?!간|설|작|장)(?:\s*(\d{1,2})분|\s*(반))?|:(\d\d)(?!\d))|(정오|자정)|[월화수목금토일]요일/g
    )) {
      let key, extra = {};
      if (m[2]) {
        // "11월 3일부터 5일까지" names the month once for the whole range.
        const range = month && /^(?:\s*\([월화수목금토일]\)|\s*[월화수목금토일]요일)?\s*(?:부터|에서|[~∼〜–—-]|와|과|,|·)\s*$/.test(text.slice(end, m.index));
        if (!m[1] && !range) { month = undefined; continue; }
        month = m[1] ? Number(m[1]) : month;
        end = m.index + m[0].length;
        key = month + '/' + Number(m[2]);
      } else if (m[4] || m[8]) {
        const h = m[8] ? (m[8] === '정오' ? 12 : 0) : Number(m[4]), minute = Number(m[5] || m[7] || (m[6] ? 30 : 0));
        if (h > 24 || minute > 59) continue;
        const follows = last !== undefined && connected.test(text.slice(stop, m.index));
        const pm = h % 12 + 12, am = h % 12;
        let hour = h % 24, either;
        if (m[8] || h > 12) half = undefined;
        else if (m[3]) {
          hour = m[3] === '오전' || m[3] === '새벽' || m[3] === '아침' ? am : m[3] === '밤' && (h < 6 || h === 12) ? am :
            /낮|점심/.test(m[3]) && h > 9 ? h : pm;
          half = hour < 12 ? 'am' : 'pm';
        } else if (follows && half) {
          hour = half === 'am' ? am : pm;
          if (hour * 60 + minute <= last) hour = (hour + 12) % 24;
          half = hour < 12 ? 'am' : 'pm';
          either = [am, pm];
        } else {
          half = undefined;
          if (!clock24) either = [am, pm];
          extra.bare = !clock24;
        }
        last = hour * 60 + minute;
        stop = m.index + m[0].length;
        key = hour + ':' + minute;
        if (either) extra.either = either.map(n => n + ':' + minute);
      } else key = m[0];
      values.push({ key, label: m[0].trim(), period: m[3], index: m.index, ...extra });
    }
    return values;
  }
  // "하루 미뤄 줘" and "한 시간 늦춰 줘" move every stated date or time.
  function moved(edits, dated) {
    const found = new Set();
    for (const edit of edits) {
      const m = /(\d+)\s*(일|시간|분|주)(?:\s*(\d+)\s*분)?(?:만|씩|정도)?\s*(늦|미루|미뤄|미룬|뒤로|연기|앞당|당겨|당기|빨리|일찍)/.exec(period(edit));
      if (!m) continue;
      const sign = /앞당|당|빨리|일찍/.test(m[4]) ? -1 : 1, n = Number(m[1]);
      for (const { key } of dated) {
        if (/\//.test(key) && /일|주/.test(m[2])) {
          const [month, day] = key.split('/').map(Number);
          const date = new Date(Date.UTC(2001, month - 1, day + sign * n * (m[2] === '주' ? 7 : 1)));
          found.add(date.getUTCMonth() + 1 + '/' + date.getUTCDate());
        } else if (/:/.test(key) && /시간|분/.test(m[2])) {
          const [h, min] = key.split(':').map(Number);
          const at = (h * 60 + min + sign * (n * (m[2] === '시간' ? 60 : 1) + Number(m[3] || 0)) + 1440) % 1440;
          found.add(Math.floor(at / 60) + ':' + at % 60);
        }
      }
    }
    return found;
  }
  // "1만 5천원", "1.5만 원" and "15,000원" are one amount. A source may also
  // leave out the currency, as in "매출 3억".
  function sameAmounts(text, source) {
    return digits(text).replace(/(?<![\d.,])\d[\d,]*(?:\.\d+)?\s*(?:억|천만|백만|십만|만|천)(?![가-힣]*[천만억]?[가-힣]*일)(?:\s*\d[\d,]*\s*(?:천만|백만|십만|만|천)?(?=\s*(?:\d|원|명|개|건|장|대|권)))*(\s*(?:원|명|개|건|장|대|권))?/g, (amount, unit) => {
      if (!unit && !source) return amount;
      const units = { 억: 1e8, 천만: 1e7, 백만: 1e6, 십만: 1e5, 만: 1e4, 천: 1e3 };
      let total = 0;
      for (const [, n, scale] of amount.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(억|천만|백만|십만|만|천)?/g))
        total += Number(n.replaceAll(',', '')) * (units[scale] || 1);
      return String(Math.round(total)) + (unit?.trim() || '원');
    }).replace(/(?<![\d.,])\d{1,3}(?:,\d{3})+(?=\s*원)/g, n => n.replaceAll(',', ''));
  }
  // Values the user could verify with a step or two of arithmetic: a total, a
  // difference, a share, a multiple, or a count multiplied by a unit price.
  function derivedAmounts(text) {
    const facts = [...text.matchAll(/(?<![\d.,])(\d[\d,]*(?:\.\d+)?)\s*(원|달러|명|개|대|건|장|권|점)/g)]
      .slice(0, 16).map(m => [Number(m[1].replaceAll(',', '')), m[2]]);
    const found = new Set(), add = (n, unit) => { if (Number.isFinite(n)) found.add(String(+n.toFixed(6)) + unit); };
    const compare = (list, unit, part) => {
      const sum = list.reduce((a, b) => a + b, 0);
      if (!part) add(sum, unit);
      if (/평균/.test(text)) add(sum / list.length, unit);
      for (const [i, a] of list.entries()) for (const b of list.slice(i + 1)) {
        if (!part) add(a + b, unit);
        add(Math.abs(a - b), unit);
        for (const [x, y] of [[a, b], [b, a]]) if (y) for (const part of [x / y * 100, Math.abs(x - y) / y * 100, x / (x + y) * 100])
          for (const digits of [0, 1, 2]) add(+part.toFixed(digits), '%');
      }
      for (const n of list) if (sum) for (const digits of [0, 1, 2]) add(+(n / sum * 100).toFixed(digits), '%');
    };
    for (const unit of new Set(facts.map(f => f[1]))) {
      const list = facts.filter(f => f[1] === unit).map(f => f[0]);
      // "3개 중 1개" is a part of the first number, so they are never added.
      compare(list, unit, new RegExp('\\d\\s*' + unit + '\\s*(?:중|가운데)').test(text));
      // "120개 중 45개를 출고하고 30개를 입고" is one running balance.
      if (list.length === 3) for (const [a, b, c] of [list]) for (const n of [a - b + c, a + b - c, a - b - c]) if (n >= 0) add(n, unit);
    }
    const prices = facts.filter(f => /원|달러/.test(f[1])), counts = facts.filter(f => !/원|달러/.test(f[1]));
    for (const [price, unit] of prices) {
      for (const [n] of counts) {
        add(price * n, unit);
        if (n && Number.isInteger(price / n)) {
          add(price / n, unit);
          for (const [other] of counts) add(price / n * other, unit);
        }
      }
      add(price * counts.reduce((a, [n]) => a + n, 0), unit);
    }
    if (prices.length > 1 && prices.length === counts.length) add(prices.reduce((sum, [price], i) => sum + price * counts[i][0], 0), prices[0][1]);
    const shares = [...text.matchAll(/(?<![\d.])(\d+(?:\.\d+)?)\s*(%|퍼센트|배(?![송달열치]))/g)];
    for (const [n, unit] of facts) {
      for (const [, share, kind] of shares) {
        add(n * (kind === '배' ? share : share / 100), unit);
        if (kind !== '배') { add(n * (1 - share / 100), unit); add(n * (1 + share / 100), unit); }
      }
      if (/절반|반으로/.test(text)) add(n / 2, unit);
    }
    // "찬성 18, 반대 7" has no counters. The answer has to supply them.
    // Comma-separated rows would otherwise read as "120,150".
    const rows = text.split(/\r?\n/), commas = rows.map(r => /^[^\d,]{1,30}(?:,\s*[^,]{1,30})+$/.test(r) ? r.split(',').length : 0);
    const cells = rows.map((r, i) => commas[i] > 1 && commas.filter(n => n === commas[i]).length > 1 ? r.replaceAll(',', ' | ') : r).join('\n');
    const plain = [...cells.matchAll(/(?<![\d.,:/])(\d{1,9})(?=\s*(?:[,，/|]|\r?\n|$|야|이야|입니다|이고|인데|에서|으?로|표|→))/g)].slice(0, 24).map(m => Number(m[1]));
    if (plain.length) for (const unit of ['명', '개', '건', '대', '장', '권', '점']) {
      for (const n of plain) add(n, unit);
      compare(plain, unit);
    }
    return found;
  }

  // "120개 중 45개를 출고" settles what is left, whatever kind of text reports it.
  function remainderIssue(original, draft) {
    const from = sameAmounts(original, true);
    for (const unit of ['원', '명', '개', '대', '건', '장', '권']) {
      const amount = new RegExp('(?<![\\d.,])(\\d[\\d,]*(?:\\.\\d+)?)\\s*' + unit + '(?!월|당|씩|마다)', 'g');
      const values = [...from.matchAll(amount)].map(m => Number(m[1].replaceAll(',', '')));
      if (values.length < 2 || values.length > 3 || !new RegExp('\\d\\s*' + unit + '\\s*(?:중|가운데|에서)').test(from)) continue;
      const allowed = derivedAmounts(from);
      for (const line of sameAmounts(draft).split(/[!?。\n]|\.(?!\d)/)) for (const m of line.matchAll(amount)) {
        const n = Number(m[1].replaceAll(',', ''));
        const near = line.slice(Math.max(0, m.index - 14), m.index).split(/[,，]/).at(-1), after = line.slice(m.index + m[0].length);
        if (!/(?:남은|잔여|나머지|잔액)[^\d]*$/.test(near) && !/^\s*(?:[이가은는을를])?\s*남[았습아은]/.test(after)) continue;
        if (!values.includes(n) && !allowed.has(n + unit)) return '남은 수량이 원문의 값과 맞지 않아요. ' + m[0].trim() + '를 원문의 수로 다시 계산하세요.';
      }
    }
    return '';
  }

  // Only a closed list of groups charged at one explicit price. Edits must
  // name exactly one existing group. Leave mixed prices and discounts alone.
  function singleRate(goal, edits) {
    const input = [goal, ...edits].join('\n');
    if (
      !/총액|총비용|합계/.test(goal) ||
      !/각각|1인당|인당|한\s*명당/.test(goal) ||
      /할인|면제|세금|포함|무료|별도|추가|제외|고정|이상|이하|환불|이전|변경\s*전/.test(input)
    )
      return '';
    const prices = [...input.matchAll(/(?<![\d.,])(\d+(?:,\d{3})*)\s*원/g)];
    const people = /(?:^|[\s,])([가-힣A-Za-z]{1,24})\s+(\d+)\s*명/g;
    const groups = [...goal.matchAll(people)];
    if (
      prices.length !== 1 ||
      groups.length < 2 ||
      groups.length > 20 ||
      groups.length !== (goal.match(/\d+\s*명/g) || []).length ||
      groups.some((g) => /^(합계|총|총원|모두|전체|합쳐|합해서)$/.test(g[1])) ||
      new Set(groups.map((g) => g[1])).size !== groups.length
    )
      return '';
    const counts = new Map(groups.map((g) => [g[1], Number(g[2])]));
    const nameOf = (name) => (counts.has(name) ? name : name.replace(/[은는이가을를]$/, ''));
    for (const edit of edits) {
      const change = [...edit.matchAll(people)];
      if (change.length !== 1 || !/변경|정정|바꿔|수정/.test(edit)) return '';
      const name = nameOf(change[0][1]);
      if (!counts.has(name)) return '';
      counts.set(name, Number(change[0][2]));
    }
    const total = [...counts.values()].reduce((a, b) => a + b, 0) * Number(prices[0][1].replaceAll(',', ''));
    if (!Number.isSafeInteger(total)) return '';
    return { people, nameOf, counts, total, price: prices[0][1] };
  }
  function totalIssue(goal, edits, draft) {
    const rate = singleRate(goal, edits);
    if (!rate) return '';
    const { people, nameOf, counts, total } = rate;
    const plain = draft.replace(/[*_]/g, '').replace(/[（(｜|]/g, ' ');
    const final = /[=＝]\s*(\d+(?:,\d{3})*)\s*원\s*[.)。 ]*$/.exec(plain.trim());
    if (final && !/총액|합계|총비용/.test(plain) && [...counts.keys()].every((name) => plain.includes(name)) &&
        Number(final[1].replaceAll(',', '')) !== total)
      return '최종 식의 총액은 ' + total + '원입니다.';
    for (const m of plain.matchAll(people)) {
      const name = nameOf(m[1]),
        value = counts.get(name);
      if (value != null && value !== Number(m[2])) return name + ' 인원을 ' + value + '명으로 맞춰 주세요.';
    }
    for (const m of plain.matchAll(/(?:총액|총비용|합계)(?:\s*(?:계산\s*)?결과)?(?:은|는|이|가)?[\s:：|]*(\d+(?:,\d{3})*)\s*원/g)) {
      if (Number(m[1].replaceAll(',', '')) !== total) return '인원과 단가로 계산한 총액은 ' + total + '원입니다.';
    }
    return '';
  }

  // Derive only closed calculations with explicit operands, units and scope.
  // Never use a generated draft or a suggested action as an operand.
  function quantities({ goal = '', edits = [], source = '' }) {
    if (
      source ||
      edits.length ||
      goal.length > 1600 ||
      /추가\s*비용|(?:^|\s)약\s*\d|반올림|예시|할인|범위|제외하고|바뀌|변경/.test(goal)
    )
      return;
    const scale = [...goal.matchAll(/(?<![\d.,])(\d+)\s*인분/g)];
    if (scale.length === 2 && /비율|비례/.test(goal)) {
      const [from, to] = scale.map((m) => Number(m[1]));
      const raw = [...goal.matchAll(/(?<![\d.,])(\d+(?:\.\d+)?)\s*(kg|mg|ml|g|l)(?![a-z])/gi)];
      if (
        !from ||
        !to ||
        !raw.length ||
        raw.length > 24 ||
        from === to ||
        /씩|마다|타입|각각의 비율|줄여서|기준이 아닌/.test(goal)
      )
        return;
      const values = raw.map((m) => [Number(m[1]), m[2].toLowerCase(), (Number(m[1]) * to) / from]);
      const names = raw.map((m) => /(?:^|[,\s])([가-힣]{1,24})\s*$/.exec(goal.slice(0, m.index))?.[1]);
      if (
        values.some(([, u, n]) => !Number.isSafeInteger(n * 1000)) ||
        new Set(values.map((v) => v[1])).size !== values.length
      )
        return;
      return {
        measuredTable: /계량표/.test(goal) && !/아니|추가|제외|반올림|원래|비교|함께|열로|[가-힣]\s*대신/.test(goal) &&
          names.every(Boolean) && new Set(names).size === names.length ?
          ['| 재료 | ' + to + '인분 |', '|---|---|',
            ...values.map(([, unit, value], i) => '| ' + names[i] + ' | ' + value + unit + ' |')].join('\n') : undefined,
        supports(label) {
          const amounts = label.toLowerCase().matchAll(/(?<![\d.])(\d+(?:\.\d+)?)\s*(kg|mg|ml|g|l)(?![a-z])/g);
          return [...amounts].every((m) =>
            values.some(([initial, unit, target]) => unit === m[2] && (+m[1] === initial || +m[1] === target))
          );
        },
        hint: values.map(([n, u, v]) => n + u + ' × ' + to + ' ÷ ' + from + ' = ' + v + u).join(', '),
        valid(text) {
          const shown = [...text.toLowerCase().matchAll(/(?<![\d.])(\d+(?:\.\d+)?)\s*(kg|mg|ml|g|l)(?![a-z])/g)];
          return values.every(
            ([n, u, v]) =>
              shown.some((m) => m[2] === u && +m[1] === v) &&
              !shown.some((m) => m[2] === u && +m[1] !== n && +m[1] !== v)
          );
        },
      };
    }
    const rows = goal.match(/한\s*줄에\s*(\d+)\s*석씩?\s*(?:총\s*)?(\d+)\s*줄/);
    if (rows && /고장[^.!\n]{0,15}예약하지\s*않/.test(goal) && /예약\s*가능|남은\s*좌석/.test(goal)) {
      const bad = goal.match(/고장[^\d.!?]{0,16}(\d+)\s*(?:개|석)/);
      const used = goal.match(/예약(?:된|한|은)?[^\d.!?]{0,12}(\d+)\s*(?:개|석)/);
      if (!bad || !used || (goal.match(/\d+/g) || []).length !== 4) return;
      const total = +rows[1] * +rows[2],
        remaining = total - +bad[1] - +used[1];
      if (!Number.isSafeInteger(total) || remaining < 0) return;
      return {
        hint: rows[1] + ' × ' + rows[2] + ' − ' + bad[1] + ' − ' + used[1] + ' = ' + remaining + '석',
        remaining,
        valid(text) {
          const seats = [...text.matchAll(/(?<![\d.])(\d+)\s*석/g)];
          const equation = [...text.matchAll(/(\d+)\s*[-−]\s*(\d+)\s*[-−]\s*(\d+)\s*=\s*(\d+)\s*개(?=$|[\s.,])/g)];
          const matches = equation.some(([, capacity, first, second, result]) =>
            +capacity === total && +result === remaining &&
            ((+first === +bad[1] && +second === +used[1]) || (+first === +used[1] && +second === +bad[1]))
          );
          const claims = [
            ...text.matchAll(
              /(?:예약\s*가능(?:한)?(?:\s*좌석)?(?:\s*수)?|남은\s*좌석(?:\s*수)?)(?:은|는|이|가)?\s*[:：]?\s*(\d+)\s*(?:석|개)/g
            ),
          ];
          return (
            (matches || seats.some((m) => +m[1] === remaining)) &&
            equation.every((m) => +m[4] === remaining) &&
            claims.every((m) => +m[1] === remaining) &&
            seats.every((m) =>
              [total, +rows[1], +used[1], +bad[1], total - +bad[1], total - +used[1], remaining].includes(+m[1])
            ) &&
            (!/식과|계산식|수식/.test(goal) || (/[×*+÷/\-−]/.test(text) && /=/.test(text)))
          );
        },
      };
    }
    if (/구간별/.test(goal) && /성장량|증가량|증감량|변화량/.test(goal)) {
      const readings = [...goal.matchAll(/(\d{1,2})월\s*(\d+(?:\.\d+)?)\s*(cm|mm|kg|ml|m|g|개|명|건)(?![a-z])/gi)];
      if (
        readings.length < 2 ||
        readings.length !== (goal.match(/\d+월/g) || []).length ||
        readings.some((r, i) => r[3] !== readings[0][3] || (i && +r[1] <= +readings[i - 1][1]))
      )
        return;
      const unit = readings[0][3];
      const deltas = readings.slice(1).map((m, i) => [+readings[i][2], +m[2], +m[2] - readings[i][2]]);
      if (deltas.some((r) => !r.every(Number.isSafeInteger))) return;
      return {
        deltas,
        hint: deltas
          .map(([a, b, d], i) => readings[i][1] + '월~' + readings[i + 1][1] + '월 ' + b + ' − ' + a + ' = ' + d + unit)
          .join(', '),
        valid(text) {
          const found = [...text.matchAll(new RegExp('(\\d+(?:\\.\\d+)?)\\s*' + unit, 'gi'))].map((m) => +m[1]);
          const allowed = new Set(deltas.flat().map(Math.abs));
          if (deltas.length === 2 && deltas.every(([, , d]) => d > 0)) {
            const [a, b] = deltas.map(([, , d]) => d);
            for (const factor of text.matchAll(/(\d+(?:\.\d+)?)\s*배(?![치열경송])/g)) {
              if (/(?:약|대략|거의)\s*$/.test(text.slice(0, factor.index)) ||
                  /^\s*(?:가량|정도|이상|이하|초과|미만|넘)/.test(text.slice(factor.index + factor[0].length))) continue;
              const x = Number(factor[1]);
              if (Math.min(Math.abs(a * x - b), Math.abs(b * x - a)) > 1e-8) return false;
            }
          }
          return deltas.every(([, , d]) => found.includes(Math.abs(d))) && found.every((n) => allowed.has(n));
        },
      };
    }
  }

  function quantityIssue(ctx, draft) {
    const data = quantities(ctx);
    const text = draft.replace(/[*_]/g, '').replace(/(?<=\d),(?=\d{3}(?:\D|$))/g, '');
    if (data && !data.valid(text)) return '원문의 단위와 계산을 확인하세요. ' + data.hint;
    const { goal = '', edits = [], source = '' } = ctx;
    if (
      source ||
      edits.length ||
      goal.length > 1600 ||
      !/재고|품목|수량|판매량|명단/.test(goal) ||
      /합계만|총합|상위|하위|제외|한정|이상만/.test(goal)
    )
      return '';
    const pairs = [
      ...goal.matchAll(/(?:^|[\s,])([가-힣A-Za-z]{1,24}?)\s*(?:은|는|이|가)?\s+(?:재고\s*)?(\d+)\s*(개|명|건)/g),
    ];
    if (
      pairs.length < 2 ||
      pairs.length > 24 ||
      // "120개 중 45개를 출고하고 30개를 입고" is one balance, not a list of items.
      pairs.some(m => /^(?:중|그중|이중|가운데|총|전체|약|각각|현재)$|(?:하고|했고|되고|해서)$/.test(m[1])) ||
      pairs.length !== (goal.match(/\d+\s*(개|명|건)/g) || []).length ||
      new Set(pairs.map((m) => m[1])).size !== pairs.length
    )
      return '';
    // Only distribute an explicitly per-item quantity, never a group total.
    const grouped = new Map();
    for (const [, labels, count, unit] of text.matchAll(
      /(?:^|[\s.])([가-힣A-Za-z]{1,24}(?:[ \t]*[,·][ \t]*[가-힣A-Za-z]{1,24}){1,23})[ \t:：]*각각[ \t]*(\d+)[ \t]*(개|명|건)/g
    )) {
      for (const label of labels.split(/[ \t]*[,·][ \t]*/)) {
        if (!grouped.has(label)) grouped.set(label, []);
        grouped.get(label).push({ count: Number(count), unit });
      }
    }
    for (const [raw, name, n, unit] of pairs) {
      // Rank markers belong to the ordering check. They neither supply
      // nor replace the item's quantity, even when the numbers coincide.
      const relation = new RegExp(
        name + '(?:은|는|이|가)?[ \\t|:：,(（–—/-]*(?:재고|수량|총|남은 수량)?[ \\t|:：,–—/-]*(\\d+)(?![\\d.]|[ \\t]*위)',
        'g'
      );
      const found = [...text.matchAll(relation)];
      // A noun may end with a syllable that is also a Korean particle.
      const literal = raw.trim().split(/\s+/, 1)[0];
      const shared = grouped.get(literal) || grouped.get(name) || [];
      if (
        found.some((m) => Number(m[1]) !== +n) ||
        shared.some((m) => m.count !== +n || m.unit !== unit) ||
        (!found.length && !shared.length && !(+n === 0 && new RegExp(name + '[^\\n,]{0,14}(품절|재고 없음)').test(text)))
      ) {
        return '항목별 수량이 누락되거나 달라졌어요. ' + name + ' ' + n + unit + ' 등 모든 항목을 원문과 대조하세요.';
      }
    }
    return '';
  }
  // Bind a shared state to the pair that precedes the quantifier. A single
  // occurrence of the predicate at the end of the last clause is ambiguous.
  function sharedState({ goal, edits = [], source }, draft) {
    if (source || edits.length || !/인계|인수|메모|보고/.test(goal)) return;
    const found = /(?:둘\s*다|두\s*개\s*모두|두\s*[가-힣]{1,8}\s*모두)\s+([가-힣]{2,10})\s*상태(?:야|입니다|다|였어)?(?=[.!。\s]|$)/.exec(goal);
    if (!found || /(?:아니|해제|취소|변경|이전|원래)/.test(goal)) return;
    const clause = goal.slice(0,found.index).trim().replace(/[.!。]$/, '').split(/[.!。\n]/).at(-1);
    const tokens = [...clause.matchAll(/(?=(?:^|\s)([가-힣]{1,10})\s+([가-힣]{1,10})[은는]\s)/g)];
    const subjects = tokens.filter(m => m[2] === tokens[0][2]);
    if (subjects.length !== 2 || subjects[0][1] === subjects[1][1]) return;
    const noun = subjects[0][2], state = found[1];
    const names = subjects.map(m => m[1] + noun);
    const body = compact(draft);
    const moved = names.some(name => ['작은','커다란','큰','오래된','새로운'].some(adj =>
      body.includes(adj + name) && !compact(goal).includes(adj + name)));
    if (moved || (/위치\s*미상/.test(goal) && /위치(?:가|는)?미정/.test(body)) ||
        (!/조치|처리|수행/.test(goal) && /(?:추가)?조치(?:는|를|가)?(?:수행|실시)?(?:하지않|하지못|없)/.test(body)))
      return { names, state, noun, conflict:true, issue:'물건의 속성과 위치 미상을 원문대로 유지하고 기록되지 않은 조치 여부를 단정하지 마세요.' };
    const stated = (s) => s.includes(state) &&
      !/(해제|풀렸|아닙|아니|추정|되지않|여부|불확실|해당없|확인필요)/.test(s);
    const clauses = draft.split(/[\n,，.!。]/).map(compact);
    const both = clauses.some(s => stated(s) && (/(?:모두|둘다|양쪽|두개다)/.test(s) ||
      names.every(name => s.includes(name)) && /[와과]/.test(s)));
    const separate = names.every((name,i) => clauses.some(s => s.includes(name) && !s.includes(names[1-i]) && stated(s)));
    if (names.every(name => body.includes(name)) && (both || separate) &&
        !body.includes(state + '상태가아') && !body.includes(state + '해제')) return;
    return { names, state, noun, issue: '두 ' + noun + ' 모두의 ' + state + ' 상태를 각각 또는 한 문장에 명시하세요.' };
  }

  function invitationAudience({goal, edits = [], source}, draft) {
    if (source || edits.length || !/초대장|초청장/.test(goal)) return;
    const audience = /(?:^|\s)([가-힣]{2,10})\s+(?:모임|행사|회합|만남)/.exec(goal)?.[1];
    if (!audience || /정기|연말|새해|특별|공식|다음|이번|오늘|내일|저녁|점심|아침|오전|오후/.test(audience)) return;
    const target = [...draft.matchAll(/(?:^|\s)(동창|동료|친구|회원|학부모|선생님|신입생|졸업생|가족)(?:들)?\s*(?:여러분|모임|행사|분들)/g)]
      .find(m => !goal.includes(m[1]))?.[1];
    if (target && !goal.includes(target) && /^(동창|동료|친구|회원|학부모|선생님|신입생|졸업생|가족)$/.test(audience))
      return { target, audience };
  }

  // A preceding "unknown" is not evidence if the draft also asserts a
  // resolution. Compare only explicit resolutions with user material.
  function resolutionReader(goal) {
    const venue = /장소[는가]?(?:\s*아직)?\s*(?:정해지지|(?:확정|결정)되지|미정|미확정)/.test(goal);
    const unknown = new Set([...goal.matchAll(/(?:^|\s)([가-힣]{2,12})[은는이가]\s*(?:알\s*수\s*없|미상|불명|모르|몰라)/g)].map(m => m[1]));
    if (!venue && !unknown.size) return;
    // "이제 진행자는 …" resolves another item, not the venue.
    const otherItem = /(?:^|\s)(?:참가비?|회비|비용|진행자|사회자|강사|발표자|담당자|주제|인원|정원|대상|도서|메뉴|준비물)(?:[은는이가을를]?\s|$)|(?:(?<![작넓좋같많높낮깊맑밝])은|를|을)\s|[가-힣]{2}는\s/;
    function* resolutions(text) {
      if (venue) {
        const clauses = text.replace(/장소[가를는]?(?:\s*아직)?\s*(?:(?:(?:확정|결정)되지|정해지지)\s*않았|미정이었)(?:지만|(?:습니다|다|어요)[.。!]\s*(?!\s*(?:이제|지금은|현재는|장소)))/g,'장소');
        const fixed = /(?:장소[가를는]?|이제는?|지금은|현재는)[,，:： \t]*(?:이미\s*)?(?:([가-힣A-Za-z0-9]{1,16}?(?:[ \t]+[가-힣A-Za-z0-9]{1,16}?){0,2}?)(?:으로|로)\s*)?(?:(?:확정|결정)\s*(?:됐|되었|했|하였|입니다)|정해졌)(?!다면|는지|다고|다는|을\s*때)/g;
        for (const match of clauses.matchAll(fixed)) {
          const place = (match[1] || '').replace(/^(?:(?:장소[는가를]?|이제는?|지금은|현재는)\s*)+(?=\S)/,'');
          if (!otherItem.test(place) && !/미정|미확정|(?:날짜|일시|시간|일정)[은는이가를]|(?:요일|\d+(?:시|일|분|월))$/.test(place))
            yield ['장소',compact(place)];
        }
      }
      if (unknown.size) {
        const named = /(?<![가-힣])([가-힣]{2,12}?)(?:의\s*(?:이름|성명))?[은는이가]\s*([가-힣]{2,10}?)(?:(?:으로|로)\s*(?:확인(?:됐|되었)|밝혀졌|알려졌)|입니다|이다(?=[.!。,\s]|$))/g;
        for (const [,field,name] of text.matchAll(named)) {
          if (unknown.has(field) && !/미상|불명|모름|미확인|없음|미정|미제공|익명|무명/.test(name))
            yield [field,name];
        }
      }
    }
    // The user can settle an item in plain words, without saying that it
    // has been "confirmed". Read the item and the value that follows it,
    // whatever the sentence ending is.
    function* statements(text) {
      yield* resolutions(text);
      const fields = [...unknown, ...(venue ? ['장소'] : [])];
      const value = '([가-힣A-Za-z0-9]{1,16}?(?:[ \\t]+[가-힣A-Za-z0-9]{1,16}?){0,2}?)';
      const ending = '(?:이었|였|이야|야|이에요|예요|입니다|이다|이래|래|이고|고|이니|이더|이라|라고|(?:으로|로)(?=\\s|$)|임(?=\\s|$)|\\s+(?:맞|작가|님|씨)|(?=[.!。,\\n]|$))';
      for (const field of fields) {
        const names = field === '저자' ? '(?:저자|지은이|글쓴이|작가)' : field;
        for (const [,item,rest] of text.matchAll(new RegExp('(?<![가-힣])' + names + '(?:의?\\s*(?:이름|성명))?(?:[은는이가을를만에]|\\s*[:：])\\s*' + value + ending + '([^.!?。\\n]*)', 'g')))
          if (!doubtful.test(compact(item + rest.slice(0,14)))) yield [field,compact(item)];
        const later = new RegExp('(?<![가-힣])' + names + '[은는이가를을]?\\s*(?:확인|알아|찾|정해|정했|결정)[^.!?。\\n]{0,10}[.!。]\\s*' + value + '(?:이야|야|이에요|예요|입니다|(?:으로|로)\\s)');
        const item = later.exec(text)?.[1];
        if (item && !doubtful.test(compact(item))) yield [field,compact(item)];
      }
      if (venue) for (const [,place,rest] of text.matchAll(new RegExp('(?:^|[.!。,\\s])' + value + '에서\\s*((?:하|열|만나|모이|진행)[^.!?。\\n]*)','g')))
        if (!doubtful.test(compact(place + rest))) yield ['장소',compact(place)];
    }
    return {resolutions, statements};
  }
  const doubtful = /아니|아닌|아냐|말고|빼|삭제|지워|지우|제외|미정|미확정|미상|불명|비밀|아직|확실하지|확실치|인지|일지|모르|몰라|모름|추정|(?:쓰|적|넣|하)지마|않|못|(?<!틀림)없/;

  // The last direct correction applies. An edit can also withdraw one by
  // saying that the item is unknown again.
  function correctedItems({goal, edits = []}) {
    const corrected = new Map(), reader = resolutionReader(goal);
    if (reader) for (const text of edits) {
      for (const [,field] of text.matchAll(/(?<![가-힣])([가-힣]{2,12})[은는이가을를]\s*(?:다시\s*|아직\s*)?(?:알\s*수\s*없|미상|불명|모르|몰라|미정|미확정|정해지지)/g)) corrected.delete(field);
      for (const [field,value] of reader.statements(text)) if (value) corrected.set(field,value);
    }
    return corrected;
  }
  // Does the latest edit that mentions this value provide it? This does not
  // depend on how the sentence is worded. undefined means "not mentioned".
  function suppliedByEdit(edits, value) {
    for (const edit of [...edits].reverse()) {
      const text = compact(edit), at = text.lastIndexOf(value);
      if (at >= 0) return !doubtful.test(text.slice(at + value.length).split(/[.!。,，]/)[0].slice(0,18));
    }
  }

  function resolutionConflicts({goal, edits = [], source = ''}, draft) {
    const reader = resolutionReader(goal);
    if (!reader) return [];
    const {resolutions, statements} = reader;
    const known = [goal,source].flatMap(text => [...statements(text)]);
    const corrected = correctedItems({goal,edits});
    const supported = (field, value) => {
      if (!value) return corrected.has(field) || known.some(([key]) => key === field);
      if (corrected.has(field)) return corrected.get(field).includes(value) ||
        (value.includes(corrected.get(field)) && suppliedByEdit(edits,value) === true);
      const withdrawn = edits.length && new RegExp(field + '[은는이가을를]?(?:다시|아직)?(?:알수없|미상|불명|모르|몰라|미정|미확정|정해지지)').test(compact(edits.at(-1)));
      if (!withdrawn && suppliedByEdit(edits,value)) return true;
      return known.some(([key,actual]) => key === field && actual === value);
    };
    return [...new Set([...resolutions(draft)].filter(([field,value]) => !supported(field,value)).map(([field]) => field))];
  }

  // A reviewer may reword a document, but may not undo a value that the user
  // corrected directly. Compare only values present before the review.
  function lostCorrection({goal, edits = []}, before, after) {
    const plain = text => compact(sameAmounts(sameDates(text)));
    const [old, next, first] = [before,after,goal].map(plain);
    for (const edit of edits) {
      const text = sameAmounts(sameDates(edit));
      const values = [...text.matchAll(/(?<![\d,.])\d[\d,.]*\d?\s*[가-힣%]{0,2}/g)].map(m => compact(m[0]).replace(/(?:으로?|[은는이가을를로에])$/, ''))
        .concat([...text.matchAll(/(?<![가-힣A-Za-z])([가-힣A-Za-z]{2,12}?)(?:이었|이야|야|이에요|예요|입니다|이래|이고|이니|이더|이라고|에서|으로|로|임)(?=[\s.!,。]|$|[가-힣])/g)].map(m => m[1]));
      for (const value of values)
        if (value.length > 1 && old.includes(value) && !first.includes(value) && !next.includes(value)) {
          if (/^\d/.test(value) && [...stamps(edit)].some(s => stamps(after).some(t => t.key === s.key))) continue;
          return value;
        }
    }
    return '';
  }

  function invitationIssue({ goal, choices = [], edits = [], source = '' }, draft) {
    if (!/초대장|초청장|초대문|초청문|초대글|초청글/.test(goal) || creative.test(compact(goal)) ||
        /인용|번역|그대로|빈칸|양식|템플릿/.test(goal)) return '';
    // A real contact in the source is not sufficient if the invitation
    // tells readers to use an address that is missing from the invitation.
    const contact = /[\w.+-]{1,64}@[\w.-]{1,253}\.[a-z]{2,}|\(?\d{2,4}\)[ \t]*\d{3,4}[-. ]?\d{4}|\d{2,4}[-. ]?\d{3,4}[-. ]?\d{4}|(?<!\d)1[568]\d{2}[-. ]?\d{4}(?!\d)|https?:\/\/\S+|(?:카카오톡|아이디)[ \t]*[:：][ \t]*@?[a-z0-9_][a-z0-9_.-]{1,63}/gi;
    const contactKey = value => value.replace(/[.。!，,)]*$/, '').replace(/^[\d()\s.-]+$/, phone => phone.replace(/\D/g, ''));
    const supplied = new Set([...([goal,...edits,source].join('\n')).matchAll(contact)].map(m=>contactKey(m[0])));
    let first, last;
    for (const entry of draft.matchAll(contact)) {
      if (!supplied.has(contactKey(entry[0]))) continue;
      first ??= entry.index;
      last = entry.index;
    }
    const references = draft.matchAll(/(아래|다음|위)(?:의|에\s*(?:적힌|있는|기재된))?\s*(?:연락처|전화번호|이메일\s*주소)(?:로|에|를)/g);
    const issues = [];
    for (const ref of references) {
      if (first === undefined || (ref[1] === '위' ? first >= ref.index : last < ref.index + ref[0].length)) {
        issues.push('본문에 없는 연락처를 가리키지 마세요. 연락처가 없으면 해당 안내를 빼세요.');
        break;
      }
    }
    if (!edits.length && choices.some(s => /^장소(?:를)?(?:제안|추천)(?:해달라는)?요청(?:하기)?$/.test(compact(s))) &&
        !split(draft).some(s => /장소|곳/.test(s) && /추천|제안|알려|의견|어디/.test(s) &&
          /주세요|주실|주시면|바랍니다|바랄게|부탁|어떨까요|어디.{0,12}[?？]/.test(s)))
      issues.push('초대받은 분에게 모임 장소를 제안해 달라고 본문에서 직접 요청하세요.');
    return issues.join(' ');
  }

  // An instruction not to date an exhibit is not evidence that the object
  // lacks a date. Model suggestions also cannot establish symbolic meaning.
  function exhibitIssue(task, source, draft) {
    const request = compact(task);
    if (!/전시(?:용)?(?:캡션|문구|설명|소개|해설)|박물관.{0,16}캡션/.test(request) ||
        creative.test(request) || /상상|가상|번역|그대로인용/.test(request)) return '';
    const facts = split(task + '\n' + source);
    const symbol = /상징(?:하|한|합|했|해|이|입)|(?:의미|가치|상징성)(?:를|을)?(?:나타내|나타냅|지니|담고|보여)/;
    const absent = /(?:시대|연대|제작시기|제작연도)(?:에대한|의)?(?:직접적인|구체적인)?(?:정보|기록|표기)?[은는이가]?(?:(?:포함|기록|표기|기재|명시)(?:되어있지않|되지않)|남아있지않|없(?:다|습니다|음))/;
    const dateBan = /(?:시대|연대|제작시기|제작연도)[는은를을]?(?:추정|짐작|추측)(?:하지(?:마|말)|금지)/.test(request);
    const meaning = s => s.replace(/상징(?:합니다|한다|해요|함|해|하다)$/, '상징');
    const known = new Set(facts.map(meaning));
    // Accept an era or meaning supplied by the user in different wording.
    const material = compact(task + '\n' + source);
    const eras = /(\d{1,4}(?:세기|년대)|통일신라|고구려|고려|조선|신라|백제|발해|[가-힣]{2}(?=시대))(?:시대)?(전기|중기|후기|초기|말기|초|말)?/g;
    const knownEra = clause => {
      const found = [...clause.matchAll(eras)];
      return !!found.length && found.every(([,name,period = '']) =>
        new RegExp(name + '(?:시대)?' + period + '(?!(?:시대)?(?:인지|가?아니|여부|(?:이?라고|으?로)(?:추정|단정|짐작|표기|쓰|적)?하?지(?:마|말)))').test(material));
    };
    const symbols = [];
    for (const text of [task,source]) {
      for (const [,subject,value] of text.matchAll(/([가-힣]{1,12})[은는이가]\s+((?:[가-힣]+\s+){0,2}?[가-힣]+)[을를]\s*상징(?!하지|하는지|한다고)/g))
        symbols.push([subject,compact(value)]);
      for (const [,value,subject] of text.matchAll(/([가-힣]+)[을를]\s*상징하는\s+([가-힣]+?)(?=(?:[은는이가을를의에과와]|이야|야|입니다|이에요|예요)?(?:[\s.,]|$))/g))
        symbols.push([subject,value]);
    }
    // Remove only the supplied claims. Any other symbolic claim remains.
    const extraSymbol = clause => symbols.reduce((rest,[subject,value]) => clause.includes(subject) ?
      rest.replace(new RegExp('(^|[^와과,·])' + value + '[을를]상징','g'),'$1') : rest, clause);
    const absenceReported = facts.some(f => absent.test(f));
    for (const clause of split(draft)) {
      if (known.has(meaning(clause))) continue;
      if (dateBan && /(?:\d{1,4}(?:세기|년대)|[가-힣]{2,8}시대(?:에|의|로|때|작품)|(?:고려|조선|신라|고구려|백제|통일신라|발해)(?:전기|중기|후기|초기?|말기?)(?=에|의|로|제작|작품|그림|문헌|$)|\d{1,4}여?년전|(?:근대|현대|중세|고대|개화기|일제강점기|선사)(?:의(?:책|작품|그림|도자기|유물|문서|물건|것)|에(?:제작|만든|만들|펴낸|쓴|그린)))/.test(clause) &&
          !knownEra(clause) && !/(?:어느|어떤|무슨)시대.{0,16}(?:알|확인할|판단할|추정할)수없/.test(clause))
        return '출처로 확인되지 않은 제작 시대나 연대 추정을 제거하세요.';
      if (symbol.test(extraSymbol(clause)) && !/상징.{0,12}(?:알|확인할|판단할)수없|상징하지않/.test(clause) &&
          !/(?:상징|의미).{0,12}(?:해석해|추측해|상상해)/.test(request))
        return '자료에 없는 상징이나 의미를 단정하지 마세요. 관찰한 특징과 알려지지 않은 항목을 따로 적어 주세요.';
      if (absent.test(clause) && !absenceReported)
        return '시대나 연대를 추정하지 말라는 요청만으로 기록이 없다고 단정할 수 없어요. 확인된 특징만 적어 주세요.';
    }
    return '';
  }

  // "A와 B가 조화를 이룹니다" can assert a blend even when the
  // first term is just a taste. Only look at ingredient nouns in the
  // blend itself, not comparisons, suggested pairings or menu names.
  function menuBlend(task, source, draft) {
    if (!/메뉴판|(?:메뉴|음료|음식).{0,36}(?:소개|맛|설명|문구)/.test(task) ||
        /레시피|조합을?\s*(?:제안|추천)|개발|가상|예시|상상|아이디어|번역|인용/.test(task)) return '';
    const ingredients = /^(?:우유|두유|연유|요구르트|요거트|생크림|휘핑크림|시럽|꿀|설탕|초콜릿|바닐라|아몬드|견과류|치즈|버터|잼|소스)$/;
    const blend = /(?:^|[\s·,|:：])(?:([가-힣]{1,16})[과와]\s*(?:[가-힣]{1,10}\s+){0,2}?)?([가-힣]{1,16})[이가]\s*(?:서로\s*)?(?:(?:잘|완벽한|자연스러운)\s*)?(?:조화를?\s*이(?:룹니다|룬|뤄|루는|루고|루며|루어)|(만난다?|만나(?:서|는|며|고|요)?|만납니다)(?=\s|[,，]|$))/g;
    const material = split(source + '\n' + task).reverse();
    function supported(item) {
      const mention = material.find(s=>s.includes(item));
      if (!mention) return false;
      const detail = mention.slice(mention.indexOf(item) + item.length);
      return !/^(?:처럼|같은|를?닮은|와?비슷)|^[은는이가을를도]?(?:없이|없음|없어|빼|제외|생략|넣지않|들어가지않|사용하지않)/.test(detail);
    }
    for (const sentence of draft.replace(/[*_]/g,'').split(/[.!。\n]/)) {
      if (/[?？]|(?:듯|처럼|같은|비슷|비유|떠올|닮은)|(?:여부|모르|아닙|않|없)/.test(sentence)) continue;
      if (!/페어링|곁들|함께\s*(?:먹|마시|드|즐)|조합.{0,8}추천|세트|비유/.test(task+'\n'+sentence)) {
        const pairing = /(?:풍미|향|맛)[이가]\s*(?:[가-힣]{1,10}\s+){0,2}?([가-힣]{1,16})[과와]\s*(?:함께\s*)?(?:조화를?\s*이(?:룹니다|룬|뤄|루는|루고|루며|루어)|어우러(?:져|집|진|지며))/g;
        for (const [,item] of sentence.matchAll(pairing))
          if (ingredients.test(item) && !supported(item)) return item;
      }
      for (const [,first,second,meet] of sentence.matchAll(blend)) {
        if (meet && (/페어링|곁들|함께\s*(?:먹|마시|드|즐)|조합.{0,8}추천|비유/.test(task+'\n'+sentence) ||
            /세트|아니|아닌|아닐|가정|만난\s*것\s*같/.test(sentence))) continue;
        for (const item of [first,second]) {
          if (item && ingredients.test(item) && !supported(item)) return item;
        }
      }
    }
    return '';
  }

  const reject = label =>
    '원문에서 ' + label + ' 근거를 확인할 수 없어요. 해당 표현을 빼거나 원문에 맞게 고쳐 주세요.';
  // Each finding says whether the text alone settles it. "sure" means that the
  // document states a value the source contradicts, or something the user ruled
  // out. Everything else is a guess about meaning, and only a warning.
  const sure = text => ({ text, sure: true });
  const unsure = text => ({ text, sure: false });
  // Compare every figure in the document with the figures the user gave and
  // with what a step or two of arithmetic makes of them. In a calculation the
  // answer can take more steps than that, so there a mismatch is only a doubt.
  function* amountFindings(ctx, original, draft, calculated) {
    // Rounding up, discounts and interest depend on terms no short check reads.
    if (calculated && /할인|세금|세율|수수료|이자|환율|필요|정원|올림|반올림/.test(ctx.goal)) return;
    const amountPattern =
      /(?<![\d.])(\d+(?:,\d{3})*(?:\.\d+)?)\s*(원|달러|명|개|대|건|장|%)(?!월|인|별|선|발|요|회|업|표|사|축|략|안|책|소|시|학|분|국|치|비|기|당|마다)/g;
    const normalized = sameAmounts(original, true).replace(/[*_]/g, '').replace(/퍼센트/g, '%');
    const magnitude = value => compact(value).replaceAll(',', '');
    const stated = new RegExp(amountPattern.source.replace(/\(\?!월[^)]*\)$/, ''), 'g');
    const supported = new Set([...normalized.matchAll(stated)].map((m) => magnitude(m[0])));
    const derived = derivedAmounts(normalized);
    const computed = /총|합계|합쳐|합하|합산|모두|전체|증가|감소|늘|줄|차이|더|덜|남은|남았|남습|잔액|나머지|잔여|부족|누락|빠진|못\s*받|비율|비중|중\s|%|퍼센트|저렴|비싸|비싼|올랐|올라|오른|올립|내렸|내려|내린|인상|인하|상승|하락|차액|낮[은습]|높[은습]|많[은습]|적[은습]|배[로가]?(?:\s|$)|예산|비용|%/;
    // A verified before/after pair may supply both the unit and a computed difference.
    for (const row of ctx.changes || []) {
      for (const n of [row.before, row.after, row.delta]) supported.add(magnitude(Math.abs(n) + row.unit));
    }
    const amounts = sameAmounts(draft).replace(/퍼센트/g, '%');
    // The user asked for a combined figure, or the document shows its working.
    const requested = /\d\s*배|총|합계|합쳐|합산|모두|전체|정산|얼마|몇|비율|연간|연\s*매출/.test(normalized.slice(0, 1600));
    const shown = new Set([...amounts.matchAll(/[\d)원명개대건장%]\s*[×÷*xX+−-]\s*[\d(][^=\n]*=\s*(\d[\d,]*(?:\.\d+)?)/g)].map(m => m[1].replaceAll(',', '')));
    const literal = new Set([...draft.matchAll(/\d[\d,]*/g)].map(m => magnitude(m[0])));
    for (const m of amounts.matchAll(amountPattern)) {
      const value = magnitude(m[0]);
      if (supported.has(value) || (calculated && shown.has(value.replace(/[^\d.]+$/, '')))) continue;
      // "한 명 한 명" is an idiom, not a head count.
      if (/^1\D/.test(value) && !literal.has('1')) continue;
      const near = amounts.slice(0, m.index).split(/[.!?。\n]/).at(-1) + amounts.slice(m.index).split(/[.!?。\n]/, 1)[0];
      // A count spelled out in prose ("장비 세 대") is contradicted only by
      // another count of the same thing.
      const spelled = !literal.has(value.replace(/\D.*$/, '')) && !/원/.test(value);
      const comparable = [...supported].some(s => s.replace(/^[\d.]+/, '') === value.replace(/^[\d.]+/, ''));
      if (!derived.has(value)) {
        if (!calculated || comparable)
          yield (calculated || (spelled && !comparable) ? unsure : sure)(reject('“' + m[0] + '” 수치의'));
      }
      // A table row carries its meaning in the header, not beside the value.
      else if (!calculated && !requested && !computed.test(near) && !/\|/.test(near)) yield unsure(reject('“' + m[0] + '” 수치의'));
    }
  }
  function* findings(ctx, draft) {
    const { goal = '', edits = [], source = '' } = ctx;
    if (!draft || !goal) return;
    // A stuck model can repeat one digit for pages. No real figure is this long.
    draft = draft.replace(/\d{31,}/g, n => n.slice(0, 30));
    const shared = sharedState(ctx,draft);
    if (shared?.issue) yield sure(shared.issue);
    const unsafe = draftIssue(ctx, draft);
    if (unsafe) yield sure(unsafe);
    if (invitationAudience(ctx,draft)) yield sure('초대한 대상을 원문과 동일하게 유지하세요.');
    const task = [goal, ...edits].join('\n'),
      scope = compact(task);
    if (/초대[장문글]|초청[장문글]|전시|박물관/.test(scope) && !creative.test(scope) && !/번역|그대로인용|가상|상상/.test(scope)) {
      const [field] = resolutionConflicts(ctx,draft);
      if (field) yield sure('자료에 없는 “' + field + '” 정보를 확정하지 말고 미정 또는 미상으로 남겨 주세요.');
    }
    const unsupported = invitationIssue(ctx, draft) || exhibitIssue(task, source, draft);
    if (unsupported) yield sure(unsupported);
    if (!creative.test(scope)) {
      const ingredient = menuBlend(task, source, draft);
      if (ingredient) yield sure('원문에서 “' + ingredient + '” 재료를 확인할 수 없어요. 제공된 맛과 향만 설명하세요.');
    }
    // A role-play may be fictional while an explicit ban on a particular
    // commitment still applies. Checking eligibility is not making the offer.
    if (/약속/.test(scope)) {
      const instructions = split(task).reverse();
      for (const m of compact(draft).matchAll(promise)) {
        const word = m[0].match(action)[0];
        const instruction = instructions.find(
          (s) =>
            s.includes(word) &&
            /^(?:은|는|을|를|에대한|을드린다는|하겠다는)?약속/.test(s.slice(s.indexOf(word) + word.length))
        );
        if (instruction && withdrawn.test(instruction)) yield sure('요청에서 제외한 ' + word + ' 약속을 빼 주세요.');
      }
    }
    if (!source && !creative.test(scope)) {
      const issue = quantityIssue(ctx, draft) || totalIssue(goal, edits, draft);
      if (issue) yield sure(issue);
    }
    if (!creative.test(scope)) {
      const wrong = remainderIssue(task + '\n' + source, draft);
      if (wrong) yield sure(wrong);
    }
    if (/메뉴판|음료|식품|제품|상품|홍보|광고/.test(scope) && !creative.test(scope)) {
      const facts = compact(task + '\n' + source);
      const claim = compact(draft).match(
        /(국내산|국산|유기농|친환경|신선한(?:원료|재료|식재료)|무농약|무첨가).{0,22}(?:사용|만들|만든|만듭|준비|제조|엄선)/
      );
      if (claim && !facts.includes(claim[1]) && !/미확인|확인필요|여부|사용하지/.test(claim[0]))
        yield sure('제공된 자료에 없는 원산지나 재료 품질을 제품의 사실로 단정하지 마세요.');
    }
    // "글을 써 줘" may ask for an essay. With figures in it, the request is material.
    const direct = !!source || writing.test(scope) || (/글을?(?:써|작성|만들)|알리는/.test(scope) && /\d/.test(digits(task)));
    if (!direct && !creative.test(scope) && !edits.length && /\d/.test(goal) && /얼마|몇|계산|합치|비율|증가율|[?？]|알려/.test(goal))
      yield* amountFindings(ctx, task, draft, true);
    if (
      !direct ||
      creative.test(scope) ||
      /번역|가사|대본|연습용|자유창작|예문|일정(?:안|을짜|을계획)|시간표를짜/.test(scope)
    )
      return;
    const original = task + '\n' + source;
    const facts = compact(original),
      lines = split(original);
    const clauses = split(draft);
    // Summarising assigned work doesn't authorise assigning new follow-ups.
    // Check explicit action items, not prose describing an unresolved status.
    if (/회의|의사록|업무기록/.test(scope) && !/제안|추천|계획을세|아이디어/.test(scope)) {
      const tasks = draft.split(/\r?\n/).filter((s) => /^\s*(?:[-*•]|\d+[.)]|\|)\s*/.test(s));
      for (const line of tasks) {
        const item = compact(line);
        if (/미정|여부|검토중|하지않|하지못|예정없/.test(item)) continue;
        const extra = item.match(
          /(?:결과|자료|의견)(?:를|을)?(?:확인|검토)?(?:및|후|하고|해|하여)?(반영|보고|공유|배포|제출|전달)/
        );
        if (extra && !lines.some((s) => s.includes(extra[1]) && !without.test(s))) {
          yield unsure(reject('“' + extra[0] + '” 후속 업무의'));
        }
      }
    }
    const causeFact =
      /(?:서버|시스템|네트워크|통신|전산|장비|설비|배선|접속|결제|물류|배송|주문|트래픽|접속자|사용자|이용자|자재|인력|재고|원자재|부품|공급|생산|수요)(?:의)?(?:문제|점검|오류|장애|이상|고장|부하|과부하|폭주|증가|급증|집중|감소|불량|부족|지연|중단|차질)|시스템업데이트|기상악화|악천후|폭설|폭우|프로모션|마케팅효과|고객선호도변화/;
    // A notice may use the formal word for the weather the user described.
    const weather = [[/우천|폭우|강우/, /비가|비\s*때문|비로|비\s*예보|비\s*소식|장마/], [/강설|폭설/, /눈이|눈\s*때문|눈으로|눈\s*예보/], [/강풍/, /바람/], [/기상악화|악천후/, /비가|눈이|태풍|바람|날씨/]];
    const inferred = /가능성|가설|추정|의심|보입니다|일수있|것같|일경우/;
    const requestHypotheses = /가설|가능한원인|원인(?:을)?추정|추측해|원인후보|가능성(?:을)?제시/.test(scope);

    // An explicit correction supersedes an older state; the model's
    // suggestions or a generated checklist cannot authorize new facts.
    const changes = edits.map(split).reverse();
    const indexed = states.map(([, pattern]) => {
      const support = changes.find((group) => group.some((s) => pattern.test(s))) || lines;
      return new Set(support.filter((l) => pattern.test(l) && !without.test(l)).map(status));
    });
    const promises = new Map();
    const explicitPledge = /서약|다짐|각오/.test(scope);
    const exact = new Set(lines);
    for (const s of clauses) {
      if (!s || (!edits.length && exact.has(s))) continue;
      if (!intent.test(s)) {
        for (const [i, [label, pattern]] of states.entries()) {
          if (!pattern.test(s)) continue;
          if (!indexed[i].has(status(s))) {
            // A direct question about availability is not a booking. A
            // comparison can explicitly say the request is non-binding.
            if (
              label === '예약' &&
              !indexed[i].size &&
              status(s) === 'open' &&
              /예약|대관/.test(facts) &&
              /확정.{0,12}아니|문의만/.test(facts)
            )
              continue;
            if (
              label === '발주' &&
              !indexed[i].size &&
              status(s) === 'open' &&
              /발주|주문/.test(facts) &&
              /확정.{0,12}아니|문의만/.test(facts)
            )
              continue;
            yield sure(reject(label + ' 상태에 대한'));
          }
        }
      }
      if (!explicitPledge)
        for (const m of s.matchAll(promise)) {
          const word = m[0].match(action)[0];
          if (!promises.has(word)) promises.set(word, promiseAllowed(word, lines, changes));
          if (!promises.get(word)) yield unsure(reject('“' + m[0] + '” 약속의'));
        }
      const inquiry =
        /원인(?:후보|가능성|분석|확인)?[(（]|여부(?:$|를?(?:검토|확인|점검))|가능성을?확인|원인인지.{0,8}(?:확인|조사|검토)/.test(
          s
        );
      const unconfirmed =
        /(?:원인|관련성|인과관계).{0,24}(?:볼|확인할|단정할|연결할|판단할|알)수없|(?:원인|인과관계)(?:은|는|이|가)?(?:미상|미확인|확인불가|확인되지않)/.test(
          s
        );
      if (!inquiry && !unconfirmed && !intent.test(s) && !(requestHypotheses && inferred.test(s))) {
        const reason = s.match(causeFact)?.[0];
        if (
          reason &&
          !facts.includes(reason) &&
          /원인|때문|탓|인해|영향|기인|(?:문제|점검|오류|장애|고장|증가|부족|감소|지연|집중|증|악화|부하)(?:으?로)|(?:문제|오류|장애|고장|부족|부하)입니다/.test(
            s
          )
        )
          yield sure(reject('“' + reason + '” 원인의'));
        const known = weather.some(([name, facts]) => name.test(s) && facts.test(task + source));
        const cause = !known && s.match(/([가-힣A-Za-z]{2,18})(?:으로인해|로인해|때문에|탓에|에기인|이원인|가원인|때문입니다)/);
        if (cause && !/경우|분석필요|확인필요|여부/.test(s) && !facts.includes(cause[1].slice(-4)))
          yield unsure(reject('원인으로 제시한 내용의'));
      }
    }
    // Exact anchors only for material-based writing, never a newly
    // requested schedule, scenario, prediction or computed deadline.
    if (
      !/일정표|계획표|진행표|일정제안|계산|며칠뒤|마감일을정|추천|추정|예시|계획을세|타임라인|날짜를정|요일을알려/.test(
        scope
      )
    ) {
      const dated = sameDates(original, true), written = sameDates(draft);
      const given = stamps(dated), known = new Set(given.filter(v => !v.bare).map(v => v.key)), possible = new Set();
      const timed = given.filter(v => v.key.includes(':')), days = given.filter(v => v.key.includes('/'));
      for (const [, day] of original.matchAll(/\(([월화수목금토일])\)/g)) known.add(day + '요일');
      const shifted = moved(edits, given), mentioned = new Set(stamps(written).map(v => v.key));
      for (const key of shifted) known.add(key);
      // Moved by request, yet the document still names only the old value.
      for (const mark of ['/', ':']) {
        const next = [...shifted].filter(key => key.includes(mark));
        const old = next.length && given.find(v => v.key.includes(mark) && mentioned.has(v.key) && !next.includes(v.key));
        if (old && !next.some(key => mentioned.has(key))) yield sure('수정 요청대로 “' + old.label + '”의 날짜·시각을 옮겨 주세요.');
      }
      // A time written without its half of the day supports either reading, but
      // choosing one is a guess the user should see.
      for (const v of given) if (v.bare) for (const key of v.either) possible.add(key);
      // A duration may also be the length between two stated times.
      const allowed = new Set([...spans(period(original))].filter(d => !d.date).map(d => d.key));
      const minute = v => { const [h, m] = v.key.split(':').map(Number); return h * 60 + m; };
      for (const [i, a] of timed.entries()) for (const b of timed.slice(i + 1, i + 4))
        for (const n of [minute(b) - minute(a), minute(b) - minute(a) + 720]) if (n > 0) allowed.add(n + '분');
      const day = v => { const [m, d] = v.key.split('/').map(Number); return Date.UTC(2001, m - 1, d) / 864e5; };
      for (const [i, a] of days.entries()) for (const b of days.slice(i + 1, i + 4)) {
        const n = Math.abs(day(b) - day(a));
        if (n) { allowed.add(n + '일'); allowed.add(n + 1 + '일'); }
      }
      for (const term of durations(draft)) {
        if (!allowed.has(term.key)) yield sure(reject('“' + term.label + '” 소요 시간의'));
      }
      // A departure time plus the stated duration gives the time of arrival,
      // and "3일 전까지" gives a deadline before the stated date.
      const lengths = [...spans(period(original).replace(/\d{1,2}\s*시(?!간)\s*\d{1,2}\s*분/g, ' '))].filter(d => !d.date);
      const minutes = lengths.filter(d => /분$/.test(d.key)).map(d => parseInt(d.key));
      const sums = new Set(), offsets = new Set();
      const clock = n => { const at = (n + 2880) % 1440; return Math.floor(at / 60) + ':' + at % 60; };
      for (const v of timed) {
        for (const n of minutes) { (minutes.length === 1 ? sums : offsets).add(clock(minute(v) + n)); offsets.add(clock(minute(v) - n)); }
        let total = 0;
        for (const n of minutes) offsets.add(clock(minute(v) + (total += n)));
      }
      for (const v of days) for (const d of lengths) if (/일$/.test(d.key)) for (const sign of [1, -1]) {
        const date = new Date((day(v) + sign * parseInt(d.key)) * 864e5);
        offsets.add(date.getUTCMonth() + 1 + '/' + date.getUTCDate());
      }
      // "30일까지 쉽니다. 31일부터 다시 엽니다" follows from the last day.
      const resumed = new Set(split(written).filter(s => /다시|재개|정상|다음날/.test(s)).flatMap(s => stamps(s).map(v => v.key)));
      for (const v of days) {
        const next = new Date((day(v) + 1) * 864e5), key = next.getUTCMonth() + 1 + '/' + next.getUTCDate();
        if (resumed.has(key)) known.add(key);
      }
      const reached = new Set(split(draft).filter(s => /도착|종료|마치|마칩|끝/.test(s)).flatMap(s => stamps(s).map(v => v.key)));
      // A bare weekday gives no authority to pick a particular week.
      // Retain the pair so a qualifier for a second event cannot be reused.
      const qualifiedDay = /(?:다다음|다음|이번|금|차|지난|저번)\s*주\s*[월화수목금토일]요일/g;
      const knownDays = new Set((dated.match(qualifiedDay) || []).map(compact));
      for (const day of written.match(qualifiedDay) || []) {
        if (!knownDays.has(compact(day))) yield sure(reject('“' + day + '” 날짜의'));
      }
      const relative = /오늘|내일|모레|글피|어제|그제|이번\s*주|다음\s*주|지난\s*주|이번\s*달|다음\s*달|지난\s*달|월말|월초/.test(original);
      const dayNumbers = new Set([...dated.matchAll(/(?<!\d)(\d{1,2})일(?!간|째)/g)].map(m => Number(m[1])));
      const namesWeekday = [...known].some(key => /요일$/.test(key));
      for (const item of stamps(written)) {
        if (known.has(item.key) || (sums.has(item.key) && reached.has(item.key))) continue;
        // An unmarked time matches either half of the day.
        if (!item.period && item.either?.some(key => known.has(key) || possible.has(key))) continue;
        const undecided = /확정하지|단정하지/.test(scope);
        const guess = (possible.has(item.key) && !undecided) || sums.has(item.key) || offsets.has(item.key) ||
          // The source names the day but not the month, or only says "내일".
          (item.key.includes('/') && !known.has(item.key) && (dayNumbers.has(Number(item.key.split('/')[1])) && !days.some(v => v.key.split('/')[1] === item.key.split('/')[1]) || (relative && !days.length))) ||
          // A weekday can be worked out from a date in a year nobody stated.
          (/요일$/.test(item.key) && !namesWeekday && (days.length || dayNumbers.size || relative));
        yield (guess ? unsure : sure)(reject('“' + item.label + '” 날짜·시각의'));
      }
      if (/확정하지|단정하지/.test(scope) && /\d+시/.test(scope)) {
        for (const line of draft.split(/[.。!\n]|(?<=[?？])/)) {
          if (
            /\d+\s*시(?:\s*\d+\s*분)?(?:으?로|에)?\s*(?:확정|결정)(?:되었|됐|했|입니다)/.test(line) &&
            !/[?？]/.test(line)
          )
            yield sure('상충하는 시각 중 하나를 확정하지 말고 원문에 나온 시각을 구분해 주세요.');
        }
      }
    }
    // One price and one count leave a single possible total.
    const priced = !source && /총액|합계/.test(scope) && !/할인|세금|부가세|배송비|수수료|계산|예시|비교/.test(scope) &&
      new Set(sameAmounts(original, true).match(/\d[\d,]*\s*원/g)).size === 1 &&
      new Set(sameAmounts(original, true).match(/\d[\d,]*\s*(?:명|개|대|건|장|권)(?!당)/g)).size === 1;
    if (
      priced || !/계산|예산안|예시|통계|분석|집계|요약해.*합계|합산|할인율|차이|증감|비교|인상|인하|잔액|단가|총액|평균|비율|변동|보고서.*제안/.test(
        scope
      )
    ) {
      yield* amountFindings(ctx, original, draft);
    } else yield* amountFindings(ctx, original, draft, true);
  }
  const check = text => text.replace(/ ?해당 표현을 빼거나 원문에 맞게 고쳐 주세요\.$/, ' 맞는 내용인지 확인해 주세요.');
  // What the document certainly gets wrong. Only this may stop a save.
  function error(ctx, draft) {
    for (const found of findings(ctx, draft)) if (found.sure) return found.text;
    return '';
  }
  // What nothing in the source settles, for the reviewer and the user to check.
  function doubts(ctx, draft) {
    return [...new Set([...findings(ctx, draft)].filter(found => !found.sure).map(found => check(found.text)))].slice(0, 6);
  }
  function issue(ctx, draft) {
    return error(ctx, draft) || doubts(ctx, draft)[0] || '';
  }
  // Resolve closed-form errors from the user's data alone. An answer that
  // needs interpretation stays with the editor. Never use a button as data.
  function needsChart({ goal, edits = [], choices = [] }) {
    if (!/구간별/.test(goal) || /그래프\s*없이|차트\s*제외|텍스트만|숫자만/.test([goal, ...edits].join('\n'))) return false;
    const action = [...choices].reverse().find((s) => /그래프|차트/.test(s));
    return !!action && !/제외|빼|삭제|제거|없이|대신|말고/.test(action);
  }
  // A calculation or a table can be one part of the requested document. It
  // must never replace the greeting, notice or report around it.
  function wholeDocument(goal) {
    return /메일|편지|안내문|안내\s*(?:문자|메시지|글)|공지|초대장|초청장|보고서|기획서|제안서|계획서|신청서|소개문|소개\s*글|기사|블로그|게시글|알림|답장|회신|문자(?:를|로)?\s*(?:써|작성|보내|만들)/.test(goal);
  }
  function calculatedText(ctx) {
    const { goal, edits = [], source } = ctx;
    if (!goal || source || goal.length > 1600 || wholeDocument(goal) || /번역|코드|표로|JSON|CSV|검증만|검산만|예시|해설|단계별|비교표|그래프/i.test(goal)) return;
    const data = quantities(ctx);
    if (data?.deltas?.length === 2 && !edits.length && !/비율|몇\s*배|속도|월평균|백분율/.test(goal)) {
      const [a, b] = data.deltas.map(([, , n]) => n);
      if (a >= 0 && b >= 0) {
        const chart = needsChart(ctx) && Math.max(a,b) > 0;
        const bars = data.hint.split(', ').map((s,i) => {
          const n = data.deltas[i][2];
          return chart ? s + ' ' + '█'.repeat(Math.round(20 * n / Math.max(a,b))) : s;
        });
        return bars.join('\n') + '\n' +
          (a === b ? '두 구간의 증가량이 같습니다.' : (a > b ? '앞' : '뒤') + ' 구간의 증가량이 더 큽니다.');
      }
    }
    if (data?.remaining != null && /계산식|식과|수식/.test(goal)) return data.hint;
    const rate = singleRate(goal, edits);
    if (rate && !/할인|내역|비교|구분|각\s*그룹|총액만|숫자만/.test(goal)) {
      const people = [...rate.counts].map(([group, n]) => group + ' ' + n + '명');
      return '(' + people.join(' + ') + ') × ' + rate.price + '원 = ' + rate.total + '원';
    }
  }
  return { issue, error, doubts, prepare, quantities, quantityIssue, calculatedText, wholeDocument, needsChart, sharedState, invitationAudience, resolutionConflicts, correctedItems, lostCorrection };
})();
if (typeof module !== 'undefined') module.exports = Grounding;
