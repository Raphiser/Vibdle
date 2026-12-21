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
  // Compare whole values and preserve the business/calendar day distinction.
  function durations(text) {
    const values = [];
    for (const m of text.matchAll(
      /(?:(기간|소요\s*시간)(?:은|는|이|가|:)?\s*)?(영업일\s*(?:기준\s*)?)?(\d{1,8})\s*(영업일|시간|일|분|주|개월)\s*(이내|내에|안에|후에|뒤에|소요|걸립|걸려|걸리|동안|간)?/g
    )) {
      if (!m[5] && (!m[1] || /^(?:부터|~|[-–—])/.test(text.slice(m.index + m[0].length)))) continue;
      const kind = m[2] && m[4] === '일' ? '영업일' : m[4];
      const limit = /이내|내에|안에/.test(m[5]) ? '이내' : /후에|뒤에/.test(m[5]) ? '후' : '';
      values.push({ key: Number(m[3]) + kind + limit, label: m[0].trim() });
    }
    return values;
  }
  function prepare(ctx, draft) {
    const { goal = '', edits = [], source = '' } = ctx;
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
  function stamps(text) {
    const values = [];
    for (const m of text.matchAll(
      /(?<!\d)(?:(\d{1,2})월\s*)?(\d{1,2})일(?!간|째|본|부|정|상|반)|(?<!\d)(오전|오후)?[ \t]{0,3}(\d{1,2})(?:시(?!간|설|작|장)(?:\s*(\d{1,2})분|\s*(반))?|:(\d\d)(?!\d))|[월화수목금토일]요일/g
    )) {
      let key;
      if (m[2]) {
        if (!m[1]) continue;
        key = Number(m[1]) + '/' + Number(m[2]);
      } else if (m[4]) {
        const h = Number(m[4]),
          minute = Number(m[5] || m[7] || (m[6] ? 30 : 0));
        if (h > 23 || minute > 59) continue;
        key = (m[3] ? (h % 12) + (m[3] === '오후' ? 12 : 0) : h) + ':' + minute;
      } else key = m[0];
      values.push({ key, label: m[0].trim(), period: m[3] });
    }
    return values;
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
      const relation = new RegExp(
        name + '(?:은|는|이|가)?[ \\t|:：,–—/-]*(?:재고|수량|총|남은 수량)?[ \\t|:：,–—/-]*(\\d+)(?![\\d.])',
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

  function issue(ctx, draft) {
    const { goal = '', edits = [], source = '' } = ctx;
    if (!draft || !goal) return '';
    const shared = sharedState(ctx,draft);
    if (shared) return shared.issue;
    if (invitationAudience(ctx,draft)) return '초대한 대상을 원문과 동일하게 유지하세요.';
    const task = [goal, ...edits].join('\n'),
      scope = compact(task);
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
        if (instruction && withdrawn.test(instruction)) return '요청에서 제외한 ' + word + ' 약속을 빼 주세요.';
      }
    }
    if (!source && !creative.test(scope)) {
      const issue = quantityIssue(ctx, draft) || totalIssue(goal, edits, draft);
      if (issue) return issue;
    }
    if (/메뉴판|음료|식품|제품|상품|홍보|광고/.test(scope) && !creative.test(scope)) {
      const facts = compact(task + '\n' + source);
      const claim = compact(draft).match(
        /(국내산|국산|유기농|친환경|신선한(?:원료|재료|식재료)|무농약|무첨가).{0,22}(?:사용|만들|만든|만듭|준비|제조|엄선)/
      );
      if (claim && !facts.includes(claim[1]) && !/미확인|확인필요|여부|사용하지/.test(claim[0]))
        return '제공된 자료에 없는 원산지나 재료 품질을 제품의 사실로 단정하지 마세요.';
    }
    const direct = !!source || writing.test(scope);
    if (
      !direct ||
      creative.test(scope) ||
      /번역|가사|대본|연습용|자유창작|예문|일정(?:안|을짜|을계획)|시간표를짜/.test(scope)
    )
      return '';
    const original = task + '\n' + source;
    const facts = compact(original),
      lines = split(original);
    const reject = (label) =>
      '원문에서 ' + label + ' 근거를 확인할 수 없어요. 해당 표현을 빼거나 원문에 맞게 고쳐 주세요.';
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
          return reject('“' + extra[0] + '” 후속 업무의');
        }
      }
    }
    const causeFact =
      /(?:서버|시스템|네트워크|통신|전산|장비|설비|배선|접속|결제|물류|배송|주문|트래픽|접속자|사용자|이용자|자재|인력|재고|원자재|부품|공급|생산|수요)(?:의)?(?:문제|점검|오류|장애|이상|고장|부하|과부하|폭주|증가|급증|집중|감소|불량|부족|지연|중단|차질)|시스템업데이트|기상악화|악천후|폭설|폭우|프로모션|마케팅효과|고객선호도변화/;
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
            return reject(label + ' 상태에 대한');
          }
        }
      }
      if (!explicitPledge)
        for (const m of s.matchAll(promise)) {
          const word = m[0].match(action)[0];
          if (!promises.has(word)) promises.set(word, promiseAllowed(word, lines, changes));
          if (!promises.get(word)) return reject('“' + m[0] + '” 약속의');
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
          return reject('“' + reason + '” 원인의');
        const cause = s.match(/([가-힣A-Za-z]{2,18})(?:으로인해|로인해|때문에|탓에|에기인|이원인|가원인|때문입니다)/);
        if (cause && !/경우|분석필요|확인필요|여부/.test(s) && !facts.includes(cause[1].slice(-4)))
          return reject('원인으로 제시한 내용의');
      }
    }
    // Exact anchors only for material-based writing, never a newly
    // requested schedule, scenario, prediction or computed deadline.
    if (
      !/일정표|계획표|진행표|일정제안|계산|며칠뒤|마감일을정|추천|추정|예시|계획을세|타임라인|날짜를정|요일을알려/.test(
        scope
      )
    ) {
      const deadlines = new Set(durations(original).map((d) => d.key));
      for (const term of durations(draft)) {
        if (!deadlines.has(term.key)) return reject('“' + term.label + '” 소요 시간의');
      }
      const known = new Set(stamps(original).map((v) => v.key));
      // A bare weekday gives no authority to pick a particular week.
      // Retain the pair so a qualifier for a second event cannot be reused.
      const qualifiedDay = /(?:다다음|다음|이번|금|차|지난|저번)\s*주\s*[월화수목금토일]요일/g;
      const knownDays = new Set((original.match(qualifiedDay) || []).map(compact));
      for (const day of draft.match(qualifiedDay) || []) {
        if (!knownDays.has(compact(day))) return reject('“' + day + '” 날짜의');
      }
      const ambiguous = !/오전|오후|아침|저녁|새벽|밤|낮|정오|자정|\d+:\d+/.test(original);
      for (const item of stamps(draft)) {
        if (!known.has(item.key) || (ambiguous && item.period && Number(item.key.split(':')[0]) < 13))
          return reject('“' + item.label + '” 날짜·시각의');
      }
      if (/확정하지|단정하지/.test(scope) && /\d+시/.test(scope)) {
        for (const line of draft.split(/[.。!\n]|(?<=[?？])/)) {
          if (
            /\d+\s*시(?:\s*\d+\s*분)?(?:으?로|에)?\s*(?:확정|결정)(?:되었|됐|했|입니다)/.test(line) &&
            !/[?？]/.test(line)
          )
            return '상충하는 시각 중 하나를 확정하지 말고 원문에 나온 시각을 구분해 주세요.';
        }
      }
    }
    if (
      !/계산|예산안|예시|통계|분석|집계|요약해.*합계|합산|할인율|차이|증감|비교|인상|인하|잔액|단가|총액|평균|비율|변동|보고서.*제안/.test(
        scope
      )
    ) {
      const normalized = original
        .replace(/[*_]/g, '')
        .replace(/(한|두|세|네)(?=\s*(?:명|개|대|건|장))/g, (v) => ({ 한: '1', 두: '2', 세: '3', 네: '4' })[v]);
      const amountPattern =
        /(?<![\d.])(\d+(?:,\d{3})*(?:\.\d+)?)\s*(만\s*원|천\s*원|원|달러|명|개|대|건|장|%)(?!월|인|별|선|발|요|회|업|표|사|축|략|안|책|소|시|학|분|국|치|비|기)/g;
      const magnitude = (value) =>
        compact(value)
          .replaceAll(',', '')
          .replace(/^(\d+(?:\.\d+)?)(만|천)원$/, (_, n, u) => String(Number(n) * (u === '만' ? 10000 : 1000)) + '원');
      const supported = new Set([...normalized.matchAll(amountPattern)].map((m) => magnitude(m[0])));
      // A verified before/after pair may supply both the unit and a computed difference.
      for (const row of ctx.changes || []) {
        for (const n of [row.before, row.after, row.delta]) supported.add(magnitude(Math.abs(n) + row.unit));
      }
      for (const m of draft.matchAll(amountPattern)) {
        if (!supported.has(magnitude(m[0]))) return reject('“' + m[0] + '” 수치의');
      }
    }
    return '';
  }
  // Resolve closed-form errors from the user's data alone. An answer that
  // needs interpretation stays with the editor. Never use a button as data.
  function needsChart({ goal, edits = [], choices = [] }) {
    if (!/구간별/.test(goal) || /그래프\s*없이|차트\s*제외|텍스트만|숫자만/.test([goal, ...edits].join('\n'))) return false;
    const action = [...choices].reverse().find((s) => /그래프|차트/.test(s));
    return !!action && !/제외|빼|삭제|제거|없이|대신|말고/.test(action);
  }
  function calculatedText(ctx) {
    const { goal, edits = [], source } = ctx;
    if (!goal || source || goal.length > 1600 || /번역|코드|표로|JSON|CSV|검증만|검산만|예시|해설|단계별|비교표|그래프/i.test(goal)) return;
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
  return { issue, prepare, quantities, quantityIssue, calculatedText, needsChart, sharedState, invitationAudience };
})();
if (typeof module !== 'undefined') module.exports = Grounding;
