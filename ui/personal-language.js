'use strict';

// Work in the browser's civil calendar. Never round a Korean midnight to a UTC date.
const PersonalLanguage = (() => {
  const names = { schedule: '일정', diary: '일기', memo: '메모' };
  const weekdays = '월화수목금토일';
  const pad = (n) => String(n).padStart(2, '0');
  const day = (d) => [String(d.getFullYear()).padStart(4, '0'), pad(d.getMonth() + 1), pad(d.getDate())].join('-');
  const shift = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12);
  const weekDay = (d) => (d.getDay() + 6) % 7;
  const label = (iso) => {
    const d = new Date(iso + 'T12:00:00');
    return (
      d.getFullYear() + '년 ' + (d.getMonth() + 1) + '월 ' + d.getDate() + '일 (' + weekdays[weekDay(d)] + ')'
    );
  };
  const relative = {
    그저께: -2,
    그제: -2,
    어제: -1,
    오늘: 0,
    금일: 0,
    내일: 1,
    명일: 1,
    모레: 2,
    내일모레: 2,
    글피: 3,
  };
  const weeks = { 지난: -1, 저번: -1, 이번: 0, 다음: 1, 다다음: 2 };
  const years = { 재작년: -2, 작년: -1, 지난해: -1, 올해: 0, 내년: 1 };

  function period(text, now, future) {
    const year = now.getFullYear();
    const month = now.getMonth();
    const range = (match, from, to = from) => ({ raw: match[0], start: day(from), end: day(to) });
    // Resolve a relative year before validating the date (including leap days).
    function calendarYear(match, mm, dd = 0) {
      const qualifier = text.slice(0, match.index).match(/(재작년|작년|지난\s*해|올해|내년|지난|저번)\s*$/);
      if (qualifier) {
        match[0] = qualifier[0] + match[0];
        const offset = years[qualifier[1].replace(/\s/g, '')];
        if (offset !== undefined) return year + offset;
      }
      const delta = mm - (month + 1) || (dd && dd - now.getDate());
      if (qualifier) return delta < 0 ? year : year - 1;
      if (/예전|과거|있었|있던|했었|했던/.test(text)) return delta > 0 ? year - 1 : year;
      return dd && future && delta < 0 ? year + 1 : year;
    }
    let m =
      text.match(/(?:(\d{4})\s*년\s*)?(\d{1,2})\s*월\s*(\d{1,2})\s*일/) ||
      text.match(/(?<!\d)(?:(\d{4})[-./]\s*)?(\d{1,2})[-./]\s*(\d{1,2})(?!\d|\s?(?:%|℃|[a-z]|(?:톤|리터|미터|킬로|킬로미터|그램|배|점|평|층|만|억|천|시간|개월|인분|인치|도|퍼센트)(?:짜리)?(?![가-힣])))/i);
    if (m) {
      const mm = Number(m[2]),
        dd = Number(m[3]),
        y = m[1] ? +m[1] : calendarYear(m, mm, dd);
      const d = new Date(y, mm - 1, dd, 12);
      if (d.getFullYear() !== y || d.getMonth() !== mm - 1 || d.getDate() !== dd)
        return { error: '달력에 없는 날짜예요. 연도와 날짜를 확인해 주세요.' };
      return range(m, d);
    }
    m = text.match(
      /(지난|저번|이번|다음|다다음)\s*(?:달|개월|월(?!요))(?:\s*(\d{1,2})\s*일)?|(?:(\d{4})\s*년\s*)?(\d{1,2})\s*월(?!요)/
    );
    if (m) {
      if (m[4] && (+m[4] < 1 || +m[4] > 12)) return { error: '월은 1월부터 12월까지 입력해 주세요.' };
      const mm = m[1] ? month + weeks[m[1]] : +m[4] - 1;
      const first = new Date(m[1] ? year : m[3] ? +m[3] : calendarYear(m, mm + 1), mm, 1, 12);
      const last = new Date(first.getFullYear(), first.getMonth() + 1, 0, 12);
      if (!m[2]) return range(m, first, last);
      if (+m[2] < 1 || +m[2] > last.getDate()) return { error: '해당 월의 날짜를 다시 확인해 주세요.' };
      return range(m, shift(first, +m[2] - 1));
    }
    m = text.match(/그저께|그제|어제|오늘|금일|내일모레|내일|명일|모레|글피/);
    if (m) return range(m, shift(now, relative[m[0]]));
    m = text.match(/(\d{1,3})\s*일\s*(후|뒤|전)/);
    if (m) return range(m, shift(now, +m[1] * (m[2] === '전' ? -1 : 1)));
    m = text.match(
      /(?:(지난|저번|이번|다음|다다음)\s*주(?:에)?\s*)?([월화수목금토일])요일|(지난|저번|이번|다음|다다음)\s*주(말)?|주말/
    );
    if (m) {
      const monday = shift(now, -weekDay(now) + 7 * (weeks[m[1] || m[3]] || 0));
      if (!m[2]) return range(m, shift(monday, m[0].endsWith('말') ? 5 : 0), shift(monday, 6));
      const d = shift(monday, weekdays.indexOf(m[2]));
      return range(m, !m[1] && future && day(d) < day(now) ? shift(d, 7) : d);
    }
    m = text.match(/(?<!\d)(\d{1,2})\s*일(?=에|은|은요|\s|$|[?.])/);
    if (m) {
      const d = new Date(year, month + (future && +m[1] < now.getDate() ? 1 : 0), +m[1], 12);
      if (d.getDate() !== +m[1]) return { error: '날짜를 다시 확인해 주세요.' };
      return range(m, d);
    }
    return null;
  }

  function clock(text) {
    const m = text.match(
      /(오전|오후|아침|저녁|밤|새벽|낮|점심)?\s{0,4}((?<!\d)\d{1,2}|(?<=^|[^가-힣]|오전|오후|아침|저녁|밤|새벽|낮|점심)(?:한|두|세|네|다섯|여섯|일곱|여덟|아홉|열한|열두|열)(?=\s*시(?:$|[^가-힣]|반|에|부터|까지|쯤|경|정각|로|이[고니라에야]|입|예|전|이후|은|는)))\s*(?:시(?!간)(?:\s*(반|\d{1,2}\s*분))?|:(\d{2}))/
    );
    if (!m) {
      const noon = text.match(/정오|자정/);
      return noon ? { raw: noon[0], time: noon[0] === '정오' ? '12:00' : '00:00' } : { time: '' };
    }
    const words = '한 두 세 네 다섯 여섯 일곱 여덟 아홉 열 열한 열두'.split(' ');
    let h = /^\d/.test(m[2]) ? +m[2] : words.indexOf(m[2]) + 1;
    const min = m[3] === '반' ? 30 : parseInt(m[3] || m[4] || '0', 10);
    if (h > 23 || min > 59 || (m[1] && (h > 12 || h === 0)))
      return { error: '시간을 확인해 주세요. 예를 들어 오후 3시 또는 15:00으로 적어 주세요.' };
    const part = m[1];
    if (part) {
      if (/(오전|오후|아침|저녁|밤|새벽|낮|점심)\s*$/.test(text.slice(0, m.index)) ||
          (part === '점심' && h % 12 > 2) || (part === '낮' && h % 12 > 6) ||
          (part === '밤' && h > 3 && h < 7) || (part === '저녁' && (h < 5 || h === 12)) ||
          (part === '아침' && (h < 4 || h === 12)) || (part === '새벽' && h % 12 > 7))
        return { error: '시각이 모호해요. 오전·오후를 명시하거나 24시간 형식으로 다시 알려 주세요.' };
      h = (h % 12) + (/오후|저녁|낮|점심/.test(part) || (part === '밤' && h >= 7 && h < 12) ? 12 : 0);
    }
    // "3시" is far more often the afternoon than 03:00. Ask instead of guessing.
    const unclear = !part && !/^0/.test(m[2]) && h >= 1 && h <= 7;
    return { raw: m[0].trim(), time: pad(h) + ':' + pad(min), ...(unclear ? { unclear } : {}) };
  }

  // A pending event keeps what is known until the time and the date are both clear.
  function complete(event) {
    if (event.unclear) {
      const [h, min] = event.time.split(':').map(Number);
      const at = h + '시' + (min ? ' ' + min + '분' : '');
      return { message: '오전 ' + at + '인가요, 오후 ' + at + '인가요? “오전”이나 “오후”로 답하거나 “취소”라고 입력하세요. 아직 저장하지 않았어요.', pending: event };
    }
    const { range, text, time } = event;
    if (!range || range.start !== range.end) return { pending: { text, time, range } };
    return { record: { kind: 'schedule', date: range.start, time, text } };
  }

  const typeOf = (s) =>
    /일기|다이어리/.test(s)
      ? 'diary'
      : /메모|노트/.test(s)
        ? 'memo'
        : /일정|스케줄|스케쥴|약속|캘린더/.test(s)
          ? 'schedule'
          : '';
  const prefix =
    /^(?:(?:오늘|어제|그저께|그제|(?:\d{4}년\s*)?\d{1,2}월\s*\d{1,2}일|\d{4}-\d\d-\d\d)(?:의)?\s*)?(일정|일기|메모|노트|스케줄|다이어리)(?:\s*(?:추가|등록|작성|저장|기록|써|해)(?:해)?(?:\s*줘)?)?\s*[:：]\s*/;
  const opening =
    /^(일기|메모|기억|일정|기록)(?:으?로|에)?\s*(?:추가|등록|저장|기록|남겨|써|적어)?(?:해)?\s*(?:줘|주세요|둬|놔)(?:[\s,.：:]+|$)/;
  const save =
    /(?:(?:일기|메모|일정|스케줄)(?:에|으?로|장에)?)?\s*(?:(?:기억|메모|기록|저장|등록|추가|작성)(?:해|할래|할게|하기)?|남겨|적어|잡아|넣어|써)\s*(?:둬|두|놔|놓아|놓|두세요|주세요|줄래|줘요?|부탁해|부탁드립니다)?\s*(?:줘|주세요)?[.?!~]*$/;
  const question =
    /[?？]\s*$|알려|보여|검색|찾아|조회|꺼내|불러|말해|확인(?:해|을?\s*부탁|[.!~]*$)|있을지|있더라|였더라|뭐|뭘|무슨|무엇|어떤|어떻|어땠|어디|언제|몇\s*(?:시|개|건|일)|있니|있나|있지|있을까|였지|했지|었지|기억나|기억하니|목록|요약|정리해|읽어/;
  const questionEnding =
    /(?:습니까|입니까|인가요?|건가|나요|까요?|있냐|있죠|있었어(?:요)?|맞(?:아|죠|지)(?:요)?|[했졌혔였]나|[하있맞]는지)[.!~]*$/;
  const event =
    /회의|미팅|예약|진료|면접|만나|방문|마감|약속|출발|수업|운동|모임|출근|출장|검진|회식|병원|치과|생일|상담/;
  const bareEvent = new RegExp('^(?:' + event.source + ')[.!]?$');
  const modify =
    /(?:삭제|지워|지우|수정|바꿔|변경|취소|잊어|옮겨)(?:해|하|할|하고|시켜)?\s*(?:줘|주세요|줄래|할래)?[.!?]*$/;
  const changed = /취소|변경|삭제|수정|연기|미뤄|미루|미룸|밀렸|옮겨|바꿔|바뀌|바뀜|바뀐/;
  const negative =
    /없|아니|아닌|아닐|아님|아닙|(?:안|못)\s*(?:잡|해|하|함|할|합|한다|가|갑|간|오|와|열|만나|돼|되)|지\s*(?:않|말(?!일|씀)|마(?=$|[\s.!~,]|세|라|요|시))|말고|불참|불가능|무산/;
  const uncertain = /아마|혹시|같아|같습|일\s*듯|일지도|일\s*수도|모르겠|하는\s*거야|한다며|진짜야|\.{2}|…/;

  // Remove prompt language before matching the original text. Keep short
  // nouns like 회의 and 치과 intact as well as single-letter equipment IDs.
  const filler = new Set(
    '하루 엔 에 지난 번 주 일 전 뭘 무슨 야 것 거 건 그 그럼 그건 그거 그때 그중 저 제 나 내 우리 좀 또 다 더 전체 모두 전부 최근 요즘 나중 지금 먼저 다음 예전 지난번 부터 다가오 예정 주요 다시 왜 가장 많이 이전 한 쓴 적은 남긴 했던 적어둔 저번 해 돼 건가 줘 주세요 말해줘 찾기 조회 검색 요약 확인 정리 대해 대해서 방금 마지막 아까 하기 할 하 적 새 쓴글 작성한 적어 둔 놓은 작성 그날 오늘 그동안 알려줘 알려 부탁해'.split(
      ' '
    )
  );
  function terms(text) {
    const clean = text
      .replace(/몇\s*(?:시|개|건)|무슨\s*일(?!정)|할\s*일|지금까지|그중에서|다가오는|앞으로|남은/g, ' ')
      .replace(
        /(?:보여|알려|찾아|불러|말해|검색해|확인해?|정리해|꺼내|읽어|요약해|삭제해?|지워|수정해?|바꿔|변경해?|취소해?|잊어|옮겨)\s*(?:줄래|주세요|줘요?|봐|부탁(?:드려요|드립니다|해요?))?/g,
        ' '
      )
      .replace(
        /(?:일정|스케줄|스케쥴|다이어리|일기|메모|기록|노트|목록|약속|내용|관련|기억|저장|등록|예약된)(?:에서|이야|이었어|인가|있어|으?로|해둔|해놨던|해놨어|했던|했어|했지|[장에을를은는이가들한해된]){0,3}/g,
        ' '
      );
    const words = new Set();
    for (let word of clean.toLowerCase().match(/[가-힣a-z0-9]+/g) || []) {
      if (filler.has(word) || /^(?:뭐|뭔|무엇|어디|언제|어떤|어떻|어땠|했|있|되|됐|잡혔|없|썼|적었|그중|하던)/.test(word))
        continue;
      if (!/^(?:회의|치과|사과|휴가|강아지|일지|여행지|편지|편의|일과|우유|아이|열쇠|강의)$/.test(word))
        word = word.replace(
          /(?:받았어|받은|관련해서|한테|에서|에게|으로|이랑|하고|관련된|였나|였지|이었지|였어|이었어|했지|했어|인가|인지|있어|과의|와의|은|는|이|가|을|를|에|와|과|도|만|랑|의|로|지)$/,
          ''
        );
      if (word && !filler.has(word)) words.add(word);
      if (words.size === 16) break;
    }
    return [...words];
  }

  function parse(input, now = new Date(), previous = null) {
    const text = input.trim();
    const tagged = text.match(prefix);
    const head = tagged || text.match(opening);
    const ending = text.slice(-60);
    const tail = ending.match(save);
    const imperative = tail && !/^(?:메모|기록|기억)[.!]?$/.test(tail[0].trim());
    const explicit = head || (imperative && !/[?？]$|알려|보여|기억하니|무슨|뭘|무엇|뭐/.test(text));
    const kind = (head && (typeOf(head[1]) || 'memo')) || typeOf(tail?.[0] || '') || typeOf(text);
    // Explicit notes may quote questions, cancellations and even invalid dates verbatim.
    const note = explicit && (kind === 'diary' || kind === 'memo');
    const command = !note && (modify.test(ending) || changed.test(text));
    const reading = !note && (question.test(text) || questionEnding.test(ending));
    if (!note && !reading && negative.test(text)) return { message: '기록을 추가하거나 변경하지 않았어요.' };
    if (!head && /(?:알림|리마인드|알람|미리\s*알려|알려\s*줘야)/.test(text) && !/메모|일기/.test(text)) {
      return { message: '시간에 맞춰 알림을 보낼 수는 없어요. 일정을 저장하려면 날짜와 내용을 알려 주세요.' };
    }
    if (!head && !kind && /(?:보고서|메일|안내문|공지문?|제안서|기획서|계획서|편지|초안|소개서|소개문|발표문|요약문|답장|문서|기사|대본|동화|글)(?:을|를)?\s*(?:하나|한\s*편|좀)?\s*(?:작성|써)(?:해)?\s*(?:줘요?|주세요|줄래|[.!]*$)/.test(ending))
      return { message: '문서 작성은 대화에서 할 수 있어요. 대화로 돌아가 요청해 주세요. 메모로 남기려면 앞에 “메모:”를 붙이세요.' };
    const when = clock(text);
    const noun =
      /(?:일정|일기|메모|스케줄|약속|기록)(?:은|는|이|가|들|까지|은요|는요)?(?:\s*(?:있어(?:요)?|좀|전부|전체))?[.!]*$/.test(
        text
      );
    const declaration =
      /(?:점심|저녁|친구|가족|식사|미팅|진료|병원|회의|치과)\s*(?:약속|일정)(?:이?\s*있어(?:요)?)?[.!]*$/.test(
        text
      );
    const namedEvent = declaration || (when.time && /(?:과|와|랑|하고|식사|저녁|점심|만남)\s*약속/.test(text));
    const ask =
      reading ||
      command ||
      (!explicit && noun && !namedEvent && (!when.time || !event.test(text.replace('약속', ''))));
    // A date mentioned inside a diary/memo body is not its filing date.
    const dateText = head && (kind === 'diary' || kind === 'memo') ? head[0] : text;
    const range = period(dateText, now, (!ask || kind === 'schedule') && kind !== 'diary' && kind !== 'memo');
    // A future date with a short title also works without a word like "meeting".
    const futureTitle =
      range?.start > day(now) &&
      range.start === range.end &&
      text.startsWith(range.raw) &&
      /^\s+[가-힣A-Za-z0-9]+(?:\s+[가-힣A-Za-z0-9]+){0,5}$/.test(text.slice(range.raw.length)) &&
      !/(?:예정|계획|했어|거야|같아|일까|뭘까|할까)$/.test(text);
    const isEvent =
      !kind && (when.time || when.error || (range && event.test(text)) || (!explicit && futureTitle));
    const saveKind = kind || (isEvent ? 'schedule' : 'memo');
    if (ask || (!explicit && !kind && !isEvent && range && text.replace(range.raw, '').length < 4)) {
      if (range?.error || when.error) return { message: range?.error || when.error };
      const rest = text.replace(range?.raw || '', ' ').replace(when.raw || '', ' ');
      const limit = rest.match(/(\d{1,3})\s*(?:개|건|편)/);
      const words = terms(rest.replace(limit?.[0] || '', ' '));
      const follow =
        previous &&
        /^(?:그럼|그중|그건|그거|그\s|이건|그리고)|^(?:몇\s*시|언제|어디)|(?:은|는|도)[?？]?$/.test(text);
      const upcoming = /다가오는|앞으로|다음\s*(?:일정|약속|회의|미팅)|남은\s*일정/.test(text);
      const searchKind =
        kind ||
        ((upcoming || event.test(text)) && 'schedule') ||
        (follow && previous.kind) ||
        (!/어제|그제|그저께|지난|저번|전에/.test(text) &&
        /뭐(?:가)?\s*(?:해|하|있|할)|다가오는|몇\s*시|예정|무슨\s*일/.test(text)
          ? 'schedule'
          : '');
      return {
        query: {
          kind: searchKind,
          range: range || (follow && previous.range) || null,
          recent: /방금|최근|마지막|아까/.test(text),
          limit: Number(limit?.[1]) || (/방금|마지막/.test(text) ? 1 : 0),
          words: !words.length && follow && !kind ? previous.words : words,
          time: when.time,
          future: upcoming,
          command: command ? (/삭제|지워|지우|취소|잊어/.test(text) ? 'delete' : 'edit') : '',
        },
      };
    }
    const body = tail
      ? text
          .slice(0, -tail[0].length)
          .trim()
          .replace(/[,.。]$/, '')
      : text;
    const content = (
      head
        ? text.slice(head[0].length)
        : body.replace(/^(?:일기|메모|일정|스케줄|노트)(?:해\s*줘|해\s*주세요|해|하자|추가|등록)?(?:\s+|$)/, '')
    ).trim();
    if (!content || (!head && kind === 'diary' && /^(?:오늘|어제|그제|그저께)(?:\s*하루)?$/.test(content))) {
      const name = names[saveKind];
      return {
        message: name + ' 내용을 이어서 적어 주세요.',
        prefix: (range?.raw ? range.raw + ' ' : '') + name + ': ',
      };
    }
    if (!explicit && !kind && !isEvent) {
      return {
        suggest: {
          kind: 'memo',
          date: range && range.start && range.start === range.end ? range.start : day(now),
          time: '',
          text,
        },
      };
    }
    if (saveKind === 'schedule') {
      if (range?.error || when.error) return { message: range?.error || when.error };
      if (/매주|매일|매월|반복|알림|알려\s*줘|리마인드/.test(text))
        return {
          message: '반복 일정이나 알림은 지원하지 않아요. 한 번의 일정으로 저장하려면 날짜와 내용을 적어 주세요.',
        };
      const remainder = content.replace(range?.raw || '', '').replace(when.raw || '', '');
      if ((when.raw && clock(remainder).raw) || (range && period(remainder, now, true))) {
        return { message: '한 번에 한 일정만 저장할 수 있어요. 날짜와 시작 시각을 하나씩 적어 주세요.' };
      }
      const title = remainder
        .replace(/^\s*(?:에\s*)+/, '')
        .replace(/^(?:일정|스케줄)에\s*|\s*일정$/, '')
        .replace(/(?:이|가)?\s+(?:있어(?:요)?|있으니|있다는 걸)[.!]?$/, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!title || /^(?:일정|약속을|를|을|에|이|가)$/.test(title))
        return {
          message: '일정 내용을 함께 알려 주세요. 예를 들어 “내일 오후 3시 치과 예약”처럼 적어 주세요.',
          prefix: '일정: ' + [range?.raw, when.raw].filter(Boolean).join(' ') + ' ',
        };
      if (when.unclear) return complete({ text: title, time: when.time, range, unclear: true });
      if (!range || range.start !== range.end) return complete({ text: title, time: when.time, range });
      const record = { kind: saveKind, date: range.start, time: when.time, text: title };
      if (!explicit && (uncertain.test(text) || (!when.time && bareEvent.test(title)))) {
        const topic = title.replace(/(?:인\s*것\s*같아|일\s*듯|일지도).*$/, '');
        return { suggest: { ...record, query: { kind: 'schedule', range, words: terms(topic), time: when.time } } };
      }
      return { record };
    }
    const dated = saveKind === 'diary' || (tagged && range) || /^(?:오늘|어제|그제|그저께|\d{4}[-.년])/.test(text);
    if (dated && range?.error) return { message: range.error };
    return {
      record: {
        kind: saveKind,
        date: dated && range && range.start === range.end ? range.start : day(now),
        time: '',
        text: content,
      },
    };
  }

  function respond(text, now, previous, pending) {
    if (!pending || prefix.test(text) || opening.test(text)) return parse(text, now, previous);
    if (/^(?:취소|그만|됐어|아니|저장하지 마)[.!]?$/.test(text)) return { message: '입력을 취소했어요.' };
    const when = clock(text);
    if (pending.unclear) {
      const { unclear, ...known } = pending;
      const part = text.match(/^(오전|새벽|아침|오후|낮|점심|저녁|밤)(?:이야|이에요|예요|입니다|이요|요)?[\s.!]*$/)?.[1];
      if (part) {
        const said = clock(part + ' ' + Number(pending.time.slice(0, 2)) + '시 ' + Number(pending.time.slice(3)) + '분');
        return said.error ? { message: said.error, pending } : complete({ ...known, time: said.time });
      }
      const only = when.raw && /^(?:에|로|이야|입니다|이에요|예요|[\s.!])*$/.test(text.replace(when.raw, ''));
      if (when.error) return { message: when.error, pending };
      if (only) return complete({ ...known, time: when.time, ...(when.unclear ? { unclear } : {}) });
      return parse(text, now, previous);
    }
    // A day number by itself belongs to the same month or week we just asked about.
    const answer = text.replace(when.raw || '', '').trim();
    const dayOnly = pending.range && answer.match(/^(\d{1,2})\s*일(?:에|로|이야|입니다|이에요|해줘|[\s.!])*$/);
    if (dayOnly && !when.error) {
      const start = new Date(pending.range.start + 'T12:00:00');
      const date = new Date(start.getFullYear(), start.getMonth() + (+dayOnly[1] < start.getDate() ? 1 : 0), +dayOnly[1], 12);
      if (date.getDate() !== +dayOnly[1] || day(date) < pending.range.start || day(date) > pending.range.end)
        return { message: '선택한 기간에 없는 날짜예요. ' + label(pending.range.start) + '부터 ' +
          label(pending.range.end) + ' 사이의 날짜를 알려 주세요.', pending };
      return complete({ text: pending.text, time: when.time || pending.time, range: { start: day(date), end: day(date) }, unclear: when.unclear });
    }
    const range = period(text, now, true);
    if (range?.error || when.error) return { message: range?.error || when.error, pending };
    // Only a date/time answer can complete a pending event. Never consume
    // a different event or a new question as a reply to the old one.
    const rest = text
      .replace(range?.raw || '', '')
      .replace(when.raw || '', '')
      .trim();
    if (
      range &&
      range.start === range.end &&
      /^(?:에|로|이야|야|입니다|오전|오후|해줘|예요|이에요|[\s.!])*$/.test(rest)
    ) {
      let date = range.start;
      if (pending.range && /^[월화수목금토일]요일$/.test(range.raw)) {
        const start = new Date(pending.range.start + 'T12:00:00');
        const d = shift(start, (weekdays.indexOf(range.raw[0]) - weekDay(start) + 7) % 7);
        if (day(d) <= pending.range.end && day(shift(d, 7)) > pending.range.end) date = day(d);
        else return { message: '월과 일을 함께 적어 주세요.', pending };
      }
      return complete({ text: pending.text, time: when.time || pending.time, range: { start: date, end: date }, unclear: when.unclear });
    }
    return parse(text, now, previous);
  }

  function search(items, query, now = new Date()) {
    const { kind, range, words, time, future } = query;
    const today = day(now),
      current = pad(now.getHours()) + ':' + pad(now.getMinutes());
    const hits = [];
    for (const item of [...items].reverse()) {
      const r = item.record;
      if (kind && r.kind !== kind) continue;
      if (range && (r.date < range.start || r.date > range.end)) continue;
      if (time && r.time !== time) continue;
      if (future && (r.date < today || (r.date === today && r.time && r.time < current))) continue;
      const body = r.text.toLowerCase().replace(/\s+/g, '');
      const score = words.reduce((v, w) => v + (body.includes(w) ? 1 : 0), 0);
      if (!words.length || score) hits.push({ item, score });
    }
    hits.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      // Stable sort keeps insertion order (newest first) for '최근 기록'.
      if (query.recent) return 0;
      const x = a.item.record,
        y = b.item.record;
      return (kind === 'schedule' || future ? 1 : -1) * (x.date + x.time).localeCompare(y.date + y.time);
    });
    // Prefer records containing the most query terms over incidental partial matches.
    return hits
      .filter((h) => h.score === hits[0].score)
      .slice(0, query.limit || hits.length)
      .map((h) => h.item);
  }

  return { names, day, label, parse, respond, search };
})();
if (typeof module !== 'undefined') module.exports = PersonalLanguage;
