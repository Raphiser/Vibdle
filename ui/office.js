'use strict';

// Restrict automatic inferences to unambiguous, user-supplied values. No file
// data or derived column list is persisted or sent to the suggestion provider.
const Office = (() => {
  function indicators(files) {
    const headers = files.flatMap((f) =>
      /\.(csv|xlsx|tsv)$/i.test(f.name)
        ? (f.text || '')
            .split(/\r?\n/)
            .filter((s) => /[\t,]/.test(s))
            .slice(0, 1)
        : []
    );
    if (!headers.length || headers.length !== files.length) return;
    const fields = headers.join(' ');
    if (!/생산량|생산수량|생산\s*실적|생산\s*수량/.test(fields)) return;
    const downtime = /정지|비가동/.test(fields),
      quality = /불량|품질|수율|양품/.test(fields);
    const options = ['생산량 변동 분석'];
    if (downtime) options.push('정지 시간과 생산량 비교');
    if (quality) options.push('품질 변동 분석');
    if (/라인|공정|설비/.test(fields)) options.push('라인별 실적 비교');
    if (options.length < 3) options.push('전체 실적 요약');
    return { options, downtime, quality };
  }

  const lengthScopes =
    typeof module !== 'undefined' ? require('./task-engine.js').lengthScopes : TaskEngine.lengthScopes;
  function limitOf(requests) {
    let limit;
    for (const request of requests) {
      const { global: s } = lengthScopes(request);
      if (/(?:글자|자수|분량|길이)\s*(?:수\s*)?제한(?:은|을|이)?\s*(없|해제|풀|빼|취소)/.test(s)) limit = undefined;
      // "비밀번호는 20자 이하로 만들어야 한다는 안내문" states a rule for something
      // else. The limit belongs to the document only when nothing else owns it.
      const m = [...s.matchAll(/(?:공백\s*(포함|제외)\s*)?(\d+)\s*자\s*(?:이내|이하)/g)].find(m => {
        const before = s.slice(0, m.index).split(/[.!?\n]/).at(-1), after = s.slice(m.index + m[0].length);
        return !/(?:비밀번호|암호|닉네임|별명|아이디|계정|회원명|사용자\s*(?:명|이름)|파일\s*(?:명|이름)|코드|댓글|후기|입력(?:란|값)?)[은는이가을를]?\s*(?:최소\s*)?(?:\d+\s*자\s*이상\s*)?$/.test(before) &&
          !/^(?:으?로|여야|이어야)?\s*(?:[가-힣]{1,8}\s*){0,2}야\s*(?:한다|된다|합니다)(?:는|고|라는)/.test(after);
      });
      if (m && !/각각|각\s*\d+|한\s*줄당|항목당|제한\s*없/.test(s))
        limit = { max: Number(m[2]), spaces: m[1] !== '제외' && !/공백\s*제외/.test(s) };
    }
    return limit;
  }
  function count(text, limit) {
    return Array.from(limit.spaces ? text : text.replace(/\s/g, '')).length;
  }
  function shortWriting(text) {
    const limit = limitOf([text]);
    return !!(
      text.length <= 180 &&
      limit &&
      limit.max > 0 &&
      limit.max <= 200 &&
      /공지|안내|메신저|문자|문구/.test(text) &&
      /써|작성|만들|적어|다듬/.test(text) &&
      !/[@$\n]|전송|발송|보내|공유해|등록|게시해|검색|조회|찾아|파일|분석|도구|실행|스킬|비교|검증|예약|계산|각각/.test(
        text
      )
    );
  }
  function budget(text) {
    if (
      !/예산/.test(text) ||
      !/인원|몇\s*명|몇명/.test(text) ||
      /별도|추가|할인|세금|부가세|제외|기본료|고정비/.test(text)
    )
      return;
    const amounts = [...text.matchAll(/(\d[\d,]*)\s*(천|만)?\s*원/g)];
    if (amounts.length !== 2) return;
    let unit, total;
    for (const m of amounts) {
      const v = Number(m[1].replaceAll(',', '')) * ({ 천: 1000, 만: 10000 }[m[2]] || 1);
      const before = text.slice(0, m.index);
      if (/(?:1인당|한\s*명당|인당)\s*$/.test(before)) unit = v;
      else if (/예산[은는이가]?\s*$/.test(before)) total = v;
    }
    if (unit > 0 && total > 0 && Number.isSafeInteger(unit) && Number.isSafeInteger(total))
      return { unit, total, max: Math.floor(total / unit) };
  }
  function rates(text) {
    return (
      text.match(
        /(?<![\d.])[+−-]?\d+(?:,\d{3})*(?:\.\d+)?\s*(?:%\s*[pP](?![A-Za-z])|%|퍼센트포인트|배(?![가-힣])|개\/분)|\b0\d{1,2}[- ]\d{3,4}[- ]\d{4}\b/g
      ) || []
    );
  }
  const cells = (line) =>
    line
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((s) => s.replace(/[*_]/g, '').trim());
  function* tables(draft) {
    const lines = draft.split('\n');
    for (let i = 0; i < lines.length - 1; i++) {
      if (!lines[i].includes('|') || !/^\s*\|?\s*:?-{2,}:?\s*\|/.test(lines[i + 1])) continue;
      const hdr = cells(lines[i]),
        rows = [];
      for (let j = i + 2; j < lines.length && lines[j].includes('|'); j++) {
        const fields = cells(lines[j]);
        if (fields.length === hdr.length) rows.push({ fields, line: j + 1 });
      }
      yield { hdr, rows };
      i += rows.length + 1;
    }
  }
  // A direct name + deadline + assignment, in a requested task table.
  // Ignore unstructured prose and edited assignments instead of guessing.
  function assignments(context, draft) {
    if (
      !/담당/.test(context.goal) ||
      !/표/.test(context.goal) ||
      !/회의|메모|기한/.test(context.goal) ||
      context.edits?.length
    )
      return [];
    const facts = [];
    const original = [context.goal, context.source].join('\n');
    for (const m of original.matchAll(
      /(?:^|[\s,])([가-힣]{2,4})(?:은|는|이|가)\s+([월화수목금토일]요일|(?:\d{1,2}월\s*)?\d{1,2}일)까지\s+([^,\n.。]{2,70})/g
    )) {
      if (/장소|기한|시간|일정|시각|안건|내용|회의|업무|점검|담당|이번|준비물/.test(m[1])) continue;
      const key = m[3].match(/^[가-힣A-Za-z]{2,}/)?.[0];
      if (key) facts.push({ name: m[1], due: m[2], work: m[3].trim(), key });
    }
    const results = [];
    for (const { hdr, rows } of tables(draft)) {
      const who = hdr.findIndex((c) => /담당|책임자/.test(c)),
        when = hdr.findIndex((c) => /기한|마감|일정/.test(c));
      if (who < 0 || when < 0 || who === when) continue;
      for (const f of facts) {
        const shared = facts.some((a) => a !== f && a.key === f.key);
        if (shared && facts.some((a) => a !== f && compact(a.work) === compact(f.work))) continue;
        const match = shared ? compact(f.work) : f.key;
        const related = rows.filter(({ fields }) =>
          fields.some((v, k) => k !== who && k !== when && compact(v).includes(match))
        );
        if (related.length !== 1) continue;
        const { fields, line } = related[0];
        const names = fields[who].split(/[\s,·/]+/).map((n) => n.replace(/님$/, ''));
        const deadline = compact(fields[when]).match(/(?:\d{1,2}월)?\d{1,2}일|[월화수목금토일]요일/g) || [];
        results.push({ ...f, line, ok: names.includes(f.name) && deadline.includes(compact(f.due)) });
      }
    }
    return results;
  }
  // Keep calendar dates attached to their named actions. A correction is
  // usable only when it names one action and supplies one replacement date.
  const compact = (s) => s.replace(/[\s*_]/g, '');
  const dayOfMonth = /(?<!\d)(0?[1-9]|[12]\d|3[01])\s*일(?!간|째|본|반|정|수|부(?!터))/g;
  function datedWork(goal, edits) {
    const records = [];
    for (const clause of goal.split(/[,，.。\n]/)) {
      const days = [...clause.matchAll(dayOfMonth)];
      if (days.length !== 1) continue;
      const [day] = days;
      const before = clause.slice(0, day.index).trim();
      const after = clause.slice(day.index + day[0].length).trim();
      const work =
        before.match(/^([가-힣A-Za-z ]{2,36})[은는]$/)?.[1] ||
        after.match(/^에\s+([가-힣A-Za-z ]{2,36}?)\s*(?:[을를]?\s*했(?:어|다|습니다))?$/)?.[1];
      if (work) records.push({ work: compact(work), day: Number(day[1]) });
    }
    if (new Set(records.map((v) => v.work)).size !== records.length) return [];
    for (const edit of edits) {
      const days = [...edit.matchAll(dayOfMonth)];
      if (!days.length) continue;
      const affected = records.filter((r) => compact(edit).includes(r.work));
      if (days.length !== 1 || affected.length !== 1 || !/변경|정정|바꿔|수정|고쳐/.test(edit)) return [];
      affected[0].day = Number(days[0][1]);
    }
    return records;
  }
  function calendarIssue({ goal = '', edits = [], source = '' }, draft) {
    const original = [goal, ...edits, source].join('\n');
    if (
      !/\d+\s*일(?:\s*[,，]|에|까지|이야|입니다|[.。]|$)/m.test(original) ||
      /기간|소요|일간|며칠|일수|걸[리려렸]|영업일|이내|\d+\s*일\s*(?:부터|동안|후|뒤|~)/.test(original)
    )
      return '';
    if (/(?:기간|소요|일수)\s*(?:\(일\))?\s*\|/.test(draft) && !/\d+\s*일\s*(?:부터|~|[-–—])/.test(draft))
      return '원문의 날짜가 소요 기간으로 바뀌었습니다. 날짜와 작업을 연결하고 날짜 표기를 원문대로 유지하세요.';
    const records = datedWork(goal, edits);
    if (!records.length) return '';
    for (const line of draft.split('\n')) {
      const days = [...line.matchAll(dayOfMonth)];
      if (days.length !== 1) continue;
      const matches = records.filter((r) => compact(line).includes(r.work));
      if (matches.length === 1 && matches[0].day !== Number(days[0][1]))
        return matches[0].work + ' 날짜를 ' + matches[0].day + '일로 맞춰 주세요.';
    }
    return '';
  }
  function ownerMarker(label) {
    let marker;
    for (const token of label.matchAll(/미정|빈칸|비워|공란|미제공|미기재/g)) {
      const tail = label.slice(token.index + token[0].length);
      if (/^.{0,7}(?:말고|지마|아니|하지않|금지)/.test(tail)) continue;
      if (token[0] === '비워' || /^[.。!?]*$|^(?:으로|로)|표시|표기|명시|기입|적어|남겨/.test(tail))
        marker = /빈칸|비워|공란/.test(token[0]) ? '' : token[0];
    }
    return marker;
  }
  // Scope instructions by task name, never by the current order of the rows.
  // A partial or mixed instruction is for checking only, not bulk repair.
  function ownerRules(tasks, actions, requests) {
    const byWork = new Map();
    let marker, scoped = false;
    // A selected action may specify how to display missing information.
    // Only the user's goal or a direct edit can supply a person's name.
    const sentences = (items, authored) =>
      items.join('\n').split(/[.。!?\n]/).map(sentence => ({ sentence, authored }));
    for (const { sentence, authored } of [...sentences(actions, false), ...sentences(requests, true)]) {
      const text = compact(sentence);
      const targets = tasks.filter(({work}) => text.includes(work));
      const requested = ownerMarker(text);
      if (!authored && requested === undefined) continue;
      if (!/담당|책임자/.test(text) && (!targets.length || requested === undefined)) continue;
      if (!targets.length && !/일부|나머지|번째|첫행|첫줄|마지막|각각|제외/.test(text)) {
        if (requested !== undefined) {
          marker = requested;
          byWork.clear();
        }
        continue;
      }
      scoped = true;
      for (const clause of sentence.split(/[,，]|하고\s+|이고\s+/).map(compact)) {
        const works = targets.filter(({work}) => clause.includes(work));
        const status = ownerMarker(clause);
        if (!works.length && /나머지/.test(clause) && status !== undefined) marker = status;
        if (works.length !== 1) continue;
        const work = works[0].work;
        const supplied = authored ? clause.slice(clause.indexOf(work) + work.length)
          .match(/^(?:(?:의)?(?:담당자?|책임자)[은는을를:：]?|[은는:：])([가-힣]{2,4}?)(?:(?:으)?로(?:$|정정|지정|변경|표기|표시|배정)|$)/) : null;
        const expected = status ?? supplied?.[1];
        if (expected !== undefined) byWork.set(work, expected);
      }
    }
    return { byWork, marker, scoped };
  }
  // A missing source field and an as-yet undecided assignment are different.
  // Limit automatic changes to complete, unambiguous task/date tables.
  function ownerSlots({ goal = '', source = '', edits = [], decisions = [], choices = [] }, draft) {
    const prompt = compact(goal);
    if (source || !/(?:담당자|책임자)[은는이가]?자료에없/.test(prompt) ||
        !/(?:담당자|책임자)(?:칸|열|항목)/.test(prompt) || !/표/.test(prompt) ||
        /추정|추천|제외|임의|가상/.test(prompt) ||
        edits.some(e => /추가|제거/.test(e) || (/담당|책임자|배정/.test(e) && !/미정|빈칸|비워|공란|미제공|미기재/.test(compact(e))))) return;
    const tasks = datedWork(goal, edits);
    if (!tasks.length || tasks.length !== [...goal.matchAll(dayOfMonth)].length) return;
    const tablesFound = [...tables(draft)];
    const issue = '원래 작업마다 날짜와 담당자 칸을 하나씩 포함해 주세요.';
    if (tablesFound.length !== 1) return { issue };
    const { hdr, rows } = tablesFound[0];
    const owners = hdr.filter(s => /^(?:담당자?|책임자)$/.test(s));
    const who = hdr.indexOf(owners[0]);
    const job = hdr.findIndex(s => /^(?:작업|업무|과업|할\s*일)(?:명|\s*내용)?$/.test(s));
    const date = hdr.findIndex(s => /^(?:날짜|일자|작업일|기한|일정)$/.test(s));
    if (owners.length !== 1 || job < 0 || date < 0 || rows.length !== tasks.length ||
        draft.split('\n').filter(s => s.includes('|')).length !== rows.length + 2) return { issue };
    for (const {work, day} of tasks) {
      if (!rows.some(({fields}) => compact(fields[job]) === work &&
        /^0?\d{1,2}일$/.test(compact(fields[date])) && parseInt(fields[date], 10) === day))
        return { issue: work + ' 작업과 ' + day + '일을 같은 행에 표시하세요.' };
    }
    const actions = [...choices, ...decisions.map(d => d.label)];
    const { byWork, marker, scoped } = ownerRules(tasks, actions, [goal, ...edits]);
    const values = rows.map(({fields}) => compact(fields[who]));
    for (const [i, value] of values.entries()) {
      const work = compact(rows[i].fields[job]);
      const expected = byWork.get(work);
      if (expected !== undefined) {
        if (expected !== value) return { issue: work + ' 담당자 칸을 ' + (expected || '공란') + '으로 표시하세요.' };
      } else if (!/^(?:|[-–—]|자료에없음|정보없음|자료없음|미제공|미기재|미상|미정|미지정|미배정|확인필요)$/.test(value)) {
        return { issue: '자료에 없는 담당자를 지정하지 말고 담당자 칸을 비우거나 미제공으로 표기하세요.' };
      } else if (scoped && marker !== undefined && value !== marker) {
        return { issue: work + ' 담당자 칸을 ' + (marker || '공란') + '으로 표시하세요.' };
      }
    }
    if (scoped) return { values, marker, issue: '' };
    // A request for a particular day's missing assignee needs a visible
    // indication on that day. Never guess a name or change unrelated rows.
    const requested = new Set();
    if (marker === undefined && !edits.length) {
      for (const action of actions) {
        const day = /^(\d{1,2})일(?:의)?(?:작업|업무|과업)?(?:의)?(?:담당자|책임자)(?:정보)?(?:추가|표시|명시|기재)(?:하기)?$/.exec(compact(action || ''));
        if (!day) continue;
        const matches = rows.filter(r => parseInt(r.fields[date], 10) === +day[1]);
        if (matches.length === 1) requested.add(matches[0].line);
      }
    }
    if (requested.size) {
      const missing = rows.some((r, i) => requested.has(r.line) && !/^(?:자료에없음|자료없음|정보없음|미기재|미제공)$/.test(values[i]));
      return { rows, who, values, requested, issue: missing ? '선택한 작업의 담당자 정보가 자료에 없음을 해당 행에 명시하세요.' : '' };
    }
    return { rows, who, values, marker, issue: marker !== undefined && values.some(v => v !== marker)
      ? '각 작업의 담당자 칸을 요청한 대로 ' + (marker || '공란') + '으로 표시하세요.' : '' };
  }
  function fitOwnerSlots(context, draft) {
    const slots = ownerSlots(context, draft);
    if (!slots?.rows) return draft;
    const lines = draft.split('\n');
    for (const [index, {line}] of slots.rows.entries()) {
      const value = slots.values[index];
      if (slots.requested && !slots.requested.has(line)) continue;
      const target = slots.marker ?? (/^미(?:정|배정|지정)$/.test(value) ||
        (slots.requested && /^(?:|[-–—]|미상|확인필요)$/.test(value)) ? '미제공' : value);
      if (target === value) continue;
      const row = lines[line - 1].split('|');
      const column = slots.who + (row[0].trim() ? 0 : 1);
      row[column] = target ? ' ' + target + ' ' : ' ';
      lines[line - 1] = row.join('|');
    }
    return lines.join('\n').replace(/^\+\s+(작업표|업무표)(?=\s*\n)/, '$1');
  }
  function rosterIssue({ goal = '', edits = [], source = '' }, draft) {
    if (!draft.includes('|') || edits.some((s) => /담당|책임자|요일|배정/.test(s))) return '';
    const missing =
      !source &&
      /(?:^|[.。,，])(?:담당자|책임자)[은는이가]?(?:아직|자료에|정보가|모두|전부)*(?:미정|미상|미배정|미지정|없|알수없|몰라)/.test(
        compact(goal)
      );
    const pairs = edits.length
      ? []
      : [...goal.matchAll(/(?:^|[,，\n])\s*([월화수목금토일]요일)\s+([가-힣]{2,5})(?=\s|[,，.]|$)/g)];
    const unique = pairs.length > 1 && new Set(pairs.map((m) => m[1])).size === pairs.length;
    if (!missing && !unique) return '';
    for (const { hdr, rows } of tables(draft)) {
      const who = hdr.findIndex((c) => /^(담당자?|책임자|이름)$/.test(c));
      const when = hdr.findIndex((c) => /^(요일|일정|날짜)$/.test(c));
      if (who < 0) continue;
      const isName = (pair, name) => [name, name + '이', name + '가'].includes(pair[2]);
      const roster =
        unique && rows.some(({ fields }) => pairs.some((p) => isName(p, compact(fields[who]).replace(/님$/, ''))));
      for (const { fields } of rows) {
        const name = compact(fields[who]).replace(/님$/, '');
        if (
          missing &&
          /담당|책임자/.test(hdr[who]) &&
          /^[가-힣A-Za-z]{2,12}$/.test(name) &&
          !/미정|미확|미상|미배정|미지정|미기재|미제공|모름|없|확인|빈칸|불명|미결정|미할당|공란|않음|안됨|추후|결정|보류|예정|TBD|^NA$/i.test(name)
        )
          return '원문에 없는 담당자를 지정하지 말고 해당 칸을 비우거나 미정으로 남겨 주세요.';
        const pair = roster && pairs.find((m) => m[1] === fields[when]);
        if (pair && !isName(pair, name)) return pair[1] + ' 담당자와 요일의 연결을 원문과 맞춰 주세요.';
      }
    }
    return '';
  }
  function assignmentIssue(context, draft) {
    const failed = assignments(context, draft).find((r) => !r.ok);
    return failed
      ? failed.work + ' 행의 담당자와 기한을 확인해 주세요. 원문은 ' + failed.name + ' · ' + failed.due + '입니다.'
      : calendarIssue(context, draft) || (ownerSlots(context, draft)?.issue ?? rosterIssue(context, draft));
  }
  // Only rank a closed list of distinct names and integer counts in one unit.
  function rankIssue(context, draft) {
    // Equal counts are required for a tie regardless of sorting direction.
    if (context.edits?.some(s => /\d|제외|취소|재집계|제거/.test(s)) || !/공동\s*순위|동률/.test(context.goal)) return '';
    const facts = [...context.goal.matchAll(/(?:^|[,\s])([가-힣A-Za-z]+)\s+(\d+)\s*(개|건|점)(?=[,.\s]|$)/g)];
    if (
      facts.length < 3 ||
      facts.length > 60 ||
      facts.some((m) => m[3] !== facts[0][3]) ||
      new Set(facts.map((m) => m[1])).size !== facts.length
    )
      return '';
    // List ordinals alone can be mere numbering. Treat them as ranks
    // only in a rank section, or when the line itself labels a rank.
    const ranks = new Map();
    let heading = false;
    for (const row of draft.replace(/[*_]/g, '').split('\n')) {
      if (/^\s*#*\s*(?:공동\s*)?순위\s*[:：]?\s*$/.test(row)) {
        heading = true;
        continue;
      }
      const rank = row.match(/(?:^|\s|\|)(\d+)\s*위/) || (heading && row.match(/^\s*(\d+)[.)]\s/));
      if (!rank) continue;
      const named = facts.filter((m) => row.includes(m[1]));
      if (named.length !== 1) continue;
      const [, name, n] = named[0];
      const claims = [...row.matchAll(/(\d+)\s*위/g)].map((m) => Number(m[1]));
      if (new Set(claims).size > 1 && !/이전|변경|올랐|하락|아니|예상|대신/.test(row))
        return name + '의 순위가 같은 항목에서 서로 다르게 표시됐어요.';
      if (claims.length && /공동\s*\d+\s*위/.test(row) && /많은\s*순|내림차순|높은\s*순/.test(context.goal) &&
          !/밀집|건너뛰지|상위|하위/.test(context.goal) && claims[0] !== 1 + facts.filter((f) => +f[2] > +n).length)
        return name + '의 순위를 더 높은 수량의 항목 수와 대조해 주세요.';
      const other = ranks.get(+n);
      if (other && other.rank !== +rank[1] && other.name !== name)
        return other.name + '와 ' + name + '의 수치가 같아요. 동일한 순위로 표시하세요.';
      ranks.set(+n, { name, rank: +rank[1] });
    }
    for (const line of draft.split('\n')) {
      const names = facts.filter((m) => line.includes(m[1]));
      if (names.length !== 1 || !/\d+\s*위/.test(line) || !/공동|동률/.test(line) || /아님|아니|제외|없/.test(line))
        continue;
      const [, name, count, unit] = names[0];
      if (facts.filter((m) => +m[2] === +count).length === 1)
        return name + ' ' + count + unit + '와 같은 수량인 항목이 없습니다. 공동 순위 표시를 확인하세요.';
    }
    // A narrative summary can contradict the table in the very same
    // document. Compare the members of an explicit tie, sentence by sentence.
    for (const sentence of draft.split(/[\n.!?。]/)) {
      if (!/(?:공동|동률)\s*\d+\s*위/.test(sentence) || /아니|아님|제외|없/.test(sentence)) continue;
      const pair = /(?:^|[\s,])([가-힣A-Za-z]+)(?:과|와|,)\s*([가-힣A-Za-z]+?)(?:이|가|은|는)?\s+(?:각각\s*)?(?:\d+\s*(?:개|건|점)[로으이므로]*\s*)?(?:공동|동률)\s*\d+\s*위/.exec(sentence);
      if (!pair) continue;
      const members = pair.slice(1).map((name) => facts.find((m) => m[1] === name));
      if (members.every(Boolean) && +members[0][2] !== +members[1][2])
        return '수량이 다른 항목을 공동 순위로 묶었어요. ' + pair[1] + ', ' + pair[2];
    }
    // A sorted list of counts does not by itself identify the shared rank.
    const hasTies = new Set(facts.map((m) => +m[2])).size < facts.length;
    if (
      hasTies && /공동\s*순위/.test(context.goal) &&
      facts.every((m) => draft.includes(m[1])) &&
      !ranks.size && !/\d+\s*위|\|\s*순위\s*\|/.test(draft)
    )
      return '같은 수량인 항목에 공동 순위를 표시하세요.';
    return '';
  }

  const numeric = (v) =>
    /^[+\-−]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(v) ? Number(v.replaceAll(',', '').replace('−', '-')) : NaN;
  function delimitedFields(s, sep) {
    const row = [];
    let field = '',
      quoted = false;
    for (let i = 0; i < s.length; i++) {
      if (!quoted && s[i] === sep) {
        row.push(field.trim());
        field = '';
      } else if (s[i] !== '"') field += s[i];
      else if (quoted && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (quoted && (i + 1 === s.length || s[i + 1] === sep)) quoted = false;
      else if (!quoted && !field) quoted = true;
      else return [];
    }
    return quoted ? [] : [...row, field.trim()];
  }
  // Only a complete, unfiltered series with one numeric column is safe to
  // total locally. Blank cells, totals, extra columns and malformed CSV
  // stay with the regular source review. Never take input from the answer.
  function aggregateSource(file) {
    if (!/\.(?:csv|tsv)$/i.test(file?.name) || !file.text) return;
    const lines = file.text
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .filter((s) => s.trim());
    if (lines.length < 2) return;
    const sep = lines[0].includes('\t') ? '\t' : ',';
    const fields = (s) => delimitedFields(s, sep);
    const [first, ...rows] = lines.map(fields);
    if (!first.length || first.length > 2 || !first.every(Boolean)) return;
    if (rows.some((r) => r.length !== first.length || !r.every(Boolean))) return;
    const cols = first.flatMap((_, i) => (rows.every((r) => Number.isFinite(numeric(r[i]))) ? [i] : []));
    if (cols.length !== 1) return;
    const col = cols[0];
    // Infer the numeric column from the remaining rows before deciding
    // whether the first one is data. A numeric zero is also a measurement.
    const header = !Number.isFinite(numeric(first[col]));
    if (!header) rows.unshift(first);
    else if (new Set(first).size !== first.length || first.some((v) => Number.isFinite(numeric(v))) ||
        !/[\p{L}]/u.test(first[col]) || /^(?:n\/?a|null|nan|없음|미정|미상)$/i.test(first[col])) return;
    const labels = first.length === 2 ? rows.map((r) => r[1 - col]) : [];
    if (labels.some((l) => /합계|평균|총계|소계|누계|^total$/i.test(l))) return;
    const weekdays = labels.length && labels.every((l) => /^[월화수목금토일]요일$/.test(l));
    const unit = first[col].match(/[([](개|건|명|원|대|회|장|시간|분|kg|g)[)\]]$/)?.[1] || '';
    const values = rows.map((r) => numeric(r[col]));
    let sum = 0,
      min = Infinity,
      max = -Infinity;
    for (const v of values) {
      sum += v;
      if (!Number.isSafeInteger(Math.trunc(sum)) || !Number.isSafeInteger(Math.trunc(v))) return;
      min = Math.min(min, v);
      max = Math.max(max, v);
    }
    const days = (v) => (weekdays ? [...new Set(labels.filter((_, i) => values[i] === v))] : []);
    return {
      count: values.length,
      header,
      zeros: values.filter((v) => v === 0).length,
      unit,
      values: [
        Number.isSafeInteger(sum) ? sum : Number(sum.toPrecision(15)),
        Number((sum / values.length).toPrecision(15)),
        min,
        max,
      ],
      minDays: days(min),
      maxDays: days(max),
    };
  }

  function aggregateCheck({ goal = '', edits = [], tally }, draft) {
    const stats = [/^합계|^총합/, /^평균/, /^최[소솟]/, /^최[대댓]/];
    const names = ['합계', '평균', '최솟값', '최댓값'];
    if (
      !tally ||
      edits.length ||
      !/합계|총합/.test(goal) ||
      !/평균/.test(goal) ||
      !/최[소솟]/.test(goal) ||
      !/최[대댓]/.test(goal) ||
      /제외|빼고|이상|이하|미만|초과|한정|부터|기간|필터|만\s*포함|주말|평일|[월화수목금토일]요일|가중|그룹|별로|환산|반올림|버림|올림|중복/.test(
        goal
      )
    )
      return;
    const { count, zeros, values, unit, minDays, maxDays } = tally;
    const summary =
      count +
      '행' + (tally.header ? ' · 머리글 다음부터 끝까지' : ' · 첫 행부터 끝까지') +
      (zeros ? ' (0인 행 ' + zeros + '개 포함)' : '') +
      ' · ' +
      names
        .map((n, k) => {
          const days = k === 2 ? minDays : k === 3 ? maxDays : [];
          return n + ' ' + values[k] + unit + (days.length ? ' ' + days.join('·') : '');
        })
        .join(' · ');
    const matched = new Map();
    const lines = draft.split(/\r?\n/);
    for (const [i, line] of lines.entries()) {
      if (!line.includes('|')) continue;
      const row = cells(line);
      const k = stats.findIndex((re) => re.test(row[0]));
      if (k < 0 || /^\s*\|?\s*:?-{2}/.test(lines[i + 1] || '')) continue;
      const fields = row.slice(1).filter((s) => !/^[월화수목금토일]요일$/.test(s));
      const value =
        /^(?:[월화수목금토일]요일\s*[:·,]?\s*)?([+\-−]?\d[\d,]*(?:\.(\d+))?)\s*(개|건|명|원|대|회|장|시간|분|kg|g)?(?:\s*[(（]?[월화수목금토일]요일[)）]?)?$/.exec(
          fields[0]
        );
      if (!value || !Number.isFinite(numeric(value[1])) || matched.has(k)) return { summary };
      const tolerance = k === 1 && !Number.isInteger(values[k]) && value[2] ? 0.5 * 10 ** -value[2].length : 0;
      const expected = names[k] + ' ' + values[k] + unit;
      const error = Math.abs(numeric(value[1]) - values[k]);
      if (error > tolerance + Number.EPSILON * Math.abs(values[k]) || (unit && value[3] && unit !== value[3]))
        return {
          summary,
          issue:
            names[k] + ' 항목을 확인해 주세요. 원본 ' + count + '행을 검산한 결과는 ' + values[k] + unit + '입니다.',
        };
      const days = k === 2 ? minDays : k === 3 ? maxDays : [];
      if (days.length) {
        const shown = line.match(/[월화수목금토일]요일/g) || [];
        if (shown.some((d) => !days.includes(d)) || (/요일/.test(goal) && days.some((d) => !shown.includes(d))))
          return {
            summary,
            issue: expected + '에 해당하는 요일은 ' + days.join('·') + '입니다. 해당 행의 요일을 확인해 주세요.',
          };
      }
      matched.set(k, 'L' + (i + 1));
    }
    if (matched.size === 4)
      return { summary, verified: true, lines: names.map((n, k) => n + ' ' + matched.get(k)).join(', ') };
    return { summary };
  }

  // A single explicit denominator and processed count support a local
  // check. Do not infer a ratio from unrelated counts in a report.
  function processingCheck({ goal = '', edits = [] }, draft) {
    if (edits.length || !goal.includes('처리율')) return;
    const pairs = [
      ...goal.matchAll(/(?<![\d.,])(\d+)\s*건\s*중\s*(\d+)\s*건(?:을)?\s*처리(?!\s*(?:예정|목표|계획|중|하지|못))/g),
    ];
    if (pairs.length !== 1) return;
    const total = Number(pairs[0][1]),
      done = Number(pairs[0][2]);
    if (!total || done > total || !Number.isSafeInteger(total)) return;
    const plain = draft.replace(/\*\*|__/g, '');
    const rates = [...plain.matchAll(/(?<!미)처리율(?:은|이|을)?[\s:：|]*(\d+(?:\.(\d+))?\s*%)/g)];
    const rests = [...plain.matchAll(/미처리(?:\s*건수)?(?:는|은|가|이)?[\s:：|]*(\d+)\s*건/g)];
    if (rests.some((m) => Number(m[1]) !== total - done))
      return { issue: '미처리 건수는 ' + total + '건에서 ' + done + '건을 뺀 ' + (total - done) + '건입니다.' };
    if (rates.length !== 1) return;
    const value = rates[0][1],
      result = (done / total) * 100;
    if (Math.abs(parseFloat(value) - result) > 0.5 * 10 ** -(rates[0][2]?.length || 0) + 1e-9)
      return {
        issue: '처리율을 확인해 주세요. ' + done + ' ÷ ' + total + ' × 100 = ' + Number(result.toFixed(3)) + '%입니다.',
      };
    return { value, formula: done + ' ÷ ' + total + ' × 100' };
  }

  // An extra line containing only already checked metrics can be folded into
  // a one-sentence item. Never remove prose, formulas or unknown counts.
  function fitReport(t, draft) {
    draft = fitOwnerSlots(t, draft);
    if (
      !/보고/.test(t.goal) ||
      !/각\s*항목.{0,6}(?:한|1)\s*문장/.test(t.goal) ||
      /별도|따로|독립|수식|근거/.test(t.goal) ||
      t.edits?.length ||
      t.decisions?.length
    )
      return draft;
    const rate = processingCheck(t, draft);
    if (!rate?.value) return draft;
    const lines = draft.trimEnd().split('\n'),
      last = lines.at(-1).trim();
    if (!/^처리율\s*[:：]?\s*\d+(?:\.\d+)?\s*%(?:\s*[,·]\s*미처리(?:\s*건수)?\s*[:：]?\s*\d+\s*건)?[.]?$/.test(last))
      return draft;
    const rest = last.match(/(\d+)\s*건/);
    const body = lines.slice(0, -1).join('\n').trimEnd();
    if (rest && !new RegExp('미처리(?:\\s*건수)?\\s*[:：]?\\s*' + rest[1] + '\\s*건').test(body)) return draft;
    const targets = [...body.matchAll(/(?<![\d.,])(\d+)\s*건\s*중\s*(\d+)\s*건(?:을)?\s*처리/g)];
    if (targets.length !== 1 || rate.formula !== targets[0][2] + ' ÷ ' + targets[0][1] + ' × 100') return draft;
    const lineEnd = body.indexOf('\n', targets[0].index + targets[0][0].length);
    const at = lineEnd < 0 ? body.length : lineEnd;
    const cut = body[at - 1] === '.' ? at - 1 : at;
    return body.slice(0, cut) + '(처리율 ' + rate.value + ')' + body.slice(cut);
  }
  function reportIssue({ goal, edits = [] }, draft) {
    if (
      edits.length ||
      !/보고/.test(goal) ||
      !/각\s*항목.{0,6}(?:한|1)\s*문장/.test(goal) ||
      /별도|따로|독립/.test(goal)
    )
      return '';
    const rows = draft
      .replace(/[*_]/g, '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    const named = rows.filter((s) => /^[^:：]{2,25}[:：]/.test(s));
    if (
      named.length >= 2 &&
      rows.some((s) => /^(처리율|미처리\s*건수)\s*[:：]?\s*\d/.test(s)) &&
      !/처리율.{0,10}항목으로/.test(goal)
    )
      return '계산값을 별도 줄에 반복하지 말고 각 항목을 한 문장으로 작성해 주세요. 처리율은 성과에, 미처리 건수는 문제에 포함하세요.';
    return '';
  }

  const beforePeriod = /전월|지난\s*달|이전/;
  const afterPeriod = /이번\s*달|당월|금월|현재/;
  const measure = (name) => name.replace(beforePeriod, '').replace(afterPeriod, '').replace(/\s/g, '');
  function pairOf(names) {
    const before = names.findIndex((v) => beforePeriod.test(v)),
      after = names.findIndex((v) => afterPeriod.test(v));
    if (before < 0 || after < 0 || before === after || measure(names[before]) !== measure(names[after])) return;
    return { before, after };
  }
  const headerUnit = /[([](개|건|명|원|대|회|장|시간|분|kg|g)[)\]]$/;
  const columnName = (name) => compact(name).replace(headerUnit, '');
  // Only compare when both period headers, the row key, and the dimensions
  // match. Units can move between a header and the individual cells.
  function sourceRows(source, names, before, after) {
    const lines = (source || '').split(/\r?\n/);
    let header;
    for (const [i, line] of lines.entries()) {
      if (!beforePeriod.test(line) || !afterPeriod.test(line)) continue;
      const sep = line.includes('\t') ? '\t' : ',';
      const fields = delimitedFields(line, sep),
        keys = fields.map(columnName);
      if (keys[0] !== columnName(names[0])) continue;
      const a = keys.indexOf(columnName(names[before])),
        b = keys.indexOf(columnName(names[after]));
      if (a <= 0 || b <= 0) continue;
      if (header || new Set(keys).size !== keys.length) return;
      header = { i, sep, fields, a, b };
    }
    if (!header) return;
    const { i, sep, fields, a, b } = header;
    const units = [fields[a], fields[b]].map((s) => compact(s).match(headerUnit)?.[1]).filter(Boolean);
    if (new Set(units).size > 1) return;
    const rows = new Map();
    for (const s of lines.slice(i + 1)) {
      if (!s.trim()) break;
      const row = delimitedFields(s, sep);
      if (row.length !== fields.length) return;
      const label = compact(row[0]),
        values = [numeric(row[a]), numeric(row[b])];
      if (!label || rows.has(label) || !values.every(Number.isFinite)) return;
      rows.set(label, values);
    }
    return { rows, unit: units[0] };
  }
  // A calculated total is comparable only for a complete one-to-one copy
  // of the source labels. Subsets, duplicate rows, and precomputed totals
  // must not be silently included or counted a second time.
  const totalLabel = /^(?:합계|총계|총합)$/;
  function sourceTotal(original, rows) {
    if (!original || rows.length !== original.rows.size + 1 || !original.unit) return;
    const seen = new Set(),
      sum = [0, 0];
    for (const { fields } of rows) {
      const label = compact(fields[0]);
      if (totalLabel.test(label)) continue;
      const values = original.rows.get(label);
      if (seen.has(label) || !values || /소계|누계|평균|전체|total/i.test(label)) return;
      seen.add(label);
      sum[0] += values[0];
      sum[1] += values[1];
    }
    if (seen.size === original.rows.size && sum.every(Number.isSafeInteger)) return sum;
  }
  // An unlabeled change belongs to the adjacent before/after pair only.
  // For interleaved columns require an explicit metric name instead.
  function* metricPairs(names) {
    const columns = names.map(columnName);
    const periods = columns.flatMap((s, i) => (i && (beforePeriod.test(s) || afterPeriod.test(s)) ? [i] : []));
    for (const before of periods) {
      if (!beforePeriod.test(columns[before])) continue;
      const key = measure(columns[before]);
      const related = periods.filter((i) => measure(columns[i]) === key);
      if (related.length !== 2) continue;
      const after = related.find((i) => i !== before && afterPeriod.test(columns[i]));
      if (!after) continue;
      const last = Math.max(before, after),
        next = periods.find((i) => i > last) || columns.length;
      const find = (pattern) =>
        columns.findIndex((s, i) => {
          const name = s.match(pattern)?.[1];
          if (name === undefined) return false;
          if (name) return name === key;
          return periods.length === 2 || (Math.abs(before - after) === 1 && i > last && i < next);
        });
      yield {
        before,
        after,
        delta: find(/^(.*?)(?:증감|증감량|차이|변화량)$/),
        rate: find(/^(.*?)(?:증감률|변화율|증감율)(?:\(%\))?$/),
      };
    }
  }
  function comparisons(text, source) {
    const results = [];
    const amount = /^([+\-−]?[\d,]+(?:\.\d+)?)\s*(개|건|명|원|대|회|장|시간|분|kg|g)?$/;
    for (const { hdr: names, rows } of tables(text)) {
      for (const { before, after, delta, rate } of metricPairs(names)) {
        const original = sourceRows(source, names, before, after);
        const total = sourceTotal(original, rows);
        const units = [before, after, delta].map((i) => names[i]?.match(headerUnit)?.[1]);
        for (const { fields: row } of rows) {
          const prev = row[before].match(amount),
            cur = row[after].match(amount);
          if (!prev || !cur) continue;
          const a = numeric(prev[1]),
            b = numeric(cur[1]);
          if (!Number.isFinite(a + b)) continue;
          const ref = (totalLabel.test(compact(row[0])) && total) || original?.rows.get(compact(row[0]));
          const label = row[0] + ' · ' + names[after];
          const change = row[delta] || '',
            inlineRate = change.match(/\s*\(([+\-−]?\d+(?:\.\d+)?%)\)$/);
          const diff = change.slice(0, inlineRate?.index).match(amount);
          const value = row[rate] || inlineRate?.[1] || '';
          const m = /^([+\-−]?\d+(?:\.(\d+))?)%$/.exec(value);
          const dimensions = [...units, prev[2], cur[2], diff?.[2], ref && original.unit].filter(Boolean);
          let issue = '';
          if (new Set(dimensions).size > 1) issue = '원자료와 표의 단위를 확인하세요.';
          else if (ref && (ref[0] !== a || ref[1] !== b))
            issue = (ref === total ? '원자료 합계는 ' : '원자료는 ') + ref.join(' → ') + '입니다.';
          else if (diff && Math.abs(b - a - numeric(diff[1])) > 1e-8) issue = '증감량과 부호를 확인하세요.';
          else if (
            m &&
            a > 0 &&
            Math.abs(((b - a) / a) * 100 - numeric(m[1])) > 0.5 * 10 ** -(m[2]?.length || 0) + 1e-9
          )
            issue = '증감률과 부호를 확인하세요.';
          if (issue) results.push({ label, issue: label + ' · ' + issue });
          else if (m && a > 0)
            results.push({
              label,
              value,
              verified: !!ref,
              calculatedTotal: !!ref && ref === total,
              formula: '(' + row[after] + ' − ' + row[before] + ') ÷ ' + row[before] + ' × 100',
            });
        }
      }
    }
    return results;
  }
  // In prose, "from A to B" gives chronological order. A subtraction
  // such as B - A, an unlabeled range or a rank does not have that meaning.
  const reading = '([+−-]?(?:\\d{1,3}(?:,\\d{3}){1,3}|\\d{1,12})(?:\\.\\d{1,6})?)\\s*' +
    '(mm|cm|km|m|kg|mg|g|ml|mL|L|ℓ|㎡|㎝|℃|°C|%p|%|개|건|명|원|천원|만원|억원|대|회|장|시간|분|초|점|톤|권|마리)';
  const movement = new RegExp(
    '(?<![\\p{L}\\d.,+−/~-])' + reading + '\\s*에서\\s*' + reading + '\\s*(?:으?로|까지)\\s*' +
    '(?:' + reading + '\\s*)?(증가|감소|상승|하락|늘었|줄었|늘어났|줄어들었)' +
    '(?=(?:했|하였|되었|됐)?(?:다|습니다|어요|음|함)?(?:[\\s.,!。;:)]|$))','gu'
  );
  function directionIssue({ goal = '', edits = [], source = '' }, draft) {
    if (!draft.includes('에서')) return '';
    const request = [goal, ...edits].join('\n');
    if (/인용|옮겨\s*적|그대로\s*(?:복사|출력|써)|번역|맞춤법|순위|등수|순번/.test(request)) return '';
    const literal = s => s.replace(/[\s*_]/g,'');
    const supplied = literal(request + '\n' + source);
    const magnitude = s => Number(s.replace(/,/g,'').replace('−','-'));
    for (const sentence of draft.replace(/[*_]/g,'').split(/\r?\n|(?<=[.!?。])\s+/)) {
      if (/["'‘’“”「」?？]|^\s*>|순위|등수|순번|아니|아님|않|잘못|오류|틀린|오답|반례|가정|가령|예시|거짓|정정/.test(sentence)) continue;
      for (const match of sentence.matchAll(movement)) {
        const [claim, a, unit, b, nextUnit, , deltaUnit, verb] = match;
        if (/(?:[~∼–—]|미만|초과|최소|최대|이상|이하|약|평균의)\s*$/.test(sentence.slice(0, match.index))) continue;
        if (unit !== nextUnit || (deltaUnit && unit !== deltaUnit) || supplied.includes(literal(claim))) continue;
        const below = /(?:영하|마이너스)\s*$/.test(sentence.slice(0, match.index));
        const from = below ? -Math.abs(magnitude(a)) : magnitude(a), to = magnitude(b);
        if (from === to) continue;
        const up = /^(?:증가|상승|늘)/.test(verb);
        if ((to > from) !== up)
          return '“' + claim + '”의 증감 방향이 수치와 반대예요. 원문의 처음 값과 나중 값을 순서대로 적고 증감량을 확인하세요.';
      }
    }
    return '';
  }
  function intervalIssue(context, draft) {
    const direction = directionIssue(context, draft);
    if (direction) return direction;
    if (!context.goal || context.edits?.length || !shortWriting(context.goal)) return '';
    const range = /(\d{1,2})(?::00|시)?\s*(?:부터|~|∼|[-–—])\s*(\d{1,2})(?::00|시)(?!\s*\d)/;
    const goal = context.goal.match(range),
      result = draft.match(range);
    if (
      goal &&
      result &&
      !/오전|오후|분/.test(context.goal + draft) &&
      (+goal[1] !== +result[1] || +goal[2] !== +result[2])
    )
      return '공지의 시간 범위를 원문 ' + goal[0] + '와 맞춰 주세요.';
    return '';
  }
  function redundant(label, entry) {
    const text = currentDocument(entry) || '',
      goal = entry.task?.goal || entry.prompt || '';
    if (entry.finalCheck?.ok && /검증|확인|대조|검토/.test(label)) return true;
    if (entry.simpleWriting && !entry.next && /핵심만 요약|할 일 정리|표로 정리|예시 보기/.test(label)) return true;
    if (/새로|추가|다르게|검토|점검|대조|재확인|번역/.test(label)) return false;
    if (
      /\|.*담당.*\|/.test(text) &&
      /담당/.test(label) &&
      /표/.test(label) &&
      /정리|작성/.test(label) &&
      !/(다시|기한 포함|재구성)/.test(label)
    )
      return true;
    if (/미정/.test(text) && /미정.*미정.*표시/.test(label)) return true;
    const shift = TaskEngine.timeChange(entry.task);
    if (
      shift &&
      !TaskEngine.timeIssue(entry.task, text) &&
      TaskEngine.times(label).some((v) => v.value === shift.active.value) &&
      /수정|변경|바꾸|바꿔|고쳐|고치|정정/.test(label)
    )
      return true;
    const b = budget(goal);
    if (b && /인원별.*남는.*표/.test(label) && /인원별/.test(text) && text.includes('|')) return true;
    if (b && text.includes(b.max + '명') && /잔액|남[은는]|잔여/.test(text) && /최대.*계산|잔액.*계산/.test(label))
      return true;
    return false;
  }
  return {
    aggregateSource,
    aggregateCheck,
    fitReport,
    reportIssue,
    processingCheck,
    comparisons,
    pairOf,
    rankIssue,
    intervalIssue,
    indicators,
    limitOf,
    count,
    shortWriting,
    budget,
    rates,
    assignments,
    ownerSlots,
    assignmentIssue,
    redundant,
  };
})();
if (typeof module !== 'undefined') module.exports = Office;

// The preview never changes the document that is copied, checked or downloaded.
const budgetCounts = new WeakMap();
function renderOfficeDetails(response, entry) {
  if (!entry.task || !entry.artifact || entry.error) return;
  const body = response.querySelector('.answer'),
    t = entry.task,
    text = currentDocument(entry);
  const latest = entry === activeChat()?.entries.at(-1);
  if (!body || !latest) return;
  const change = TaskEngine.timeChange(t);
  const limit = Office.limitOf([t.goal, ...t.edits]);
  const info = element('div', undefined, 'document-facts');
  const shift = TaskEngine.scheduleChange(t);
  if (shift) {
    const issue = TaskEngine.timeIssue(t, text);
    info.append(element('span', issue || '최종 일정 · ' + shift.after.label, issue ? 'language-warning' : ''));
  }
  const tally = taskTally(currentTask(activeChat()));
  const checked = Office.aggregateCheck({ ...t, tally }, text);
  if (checked?.issue) info.append(element('span', checked.issue, 'language-warning'));
  if (checked?.verified) {
    const details = element('details', undefined, 'metadata');
    details.append(element('summary', '원본 ' + tally.count + '행과 집계값 4개 일치'), element('div', checked.summary));
    info.append(details);
  }
  if (change) {
    const issue = TaskEngine.timeIssue(t, text);
    const previous = versionsFor(activeChat().entries, t.id).at(-2)?.text;
    const onlyChanged = previous && change.prior.some((v) => previous.replace(v.text, change.active.text) === text);
    info.append(
      element(
        'span',
        issue ||
          (onlyChanged
            ? '시간만 ' + change.active.text + '로 변경했어요. 다른 내용은 그대로예요.'
            : '현재 시간 · ' + change.active.text),
        issue ? 'language-warning' : ''
      )
    );
  }
  if (limit) {
    const count = Office.count(text, limit);
    info.append(
      element(
        'span',
        (limit.spaces ? '공백 포함' : '공백 제외') +
          ' · ' +
          count +
          ' / ' +
          limit.max +
          '자' +
          (count > limit.max ? ' · ' + (count - limit.max) + '자 초과' : ''),
        count > limit.max ? 'language-warning' : ''
      )
    );
  }
  const rows = Office.assignments(t, text);
  if (rows.length && rows.every((r) => r.ok))
    info.append(element('span', '메모와 담당자·기한 ' + rows.length + '건 일치'));
  if (info.childElementCount) body.before(info);
  const report = writingIntent(entry.prompt).format === 'report' || /보고서/.test(text.slice(0, 120));
  if (report && text.length > 650) {
    const heading = [...body.querySelectorAll('h1,h2,h3,h4')].find((el) =>
      /결론|핵심 요약|요약 및 제언/.test(el.innerText)
    );
    const paragraphs = [];
    for (
      let e = heading?.nextElementSibling;
      e && !/^H\d$/.test(e.tagName) && paragraphs.length < 3;
      e = e.nextElementSibling
    ) {
      if (e.matches('p,ul,ol')) paragraphs.push(...(e.matches('p') ? [e] : e.querySelectorAll('li')));
    }
    if (paragraphs.length && heading.previousElementSibling?.previousElementSibling) {
      const lead = element('div', undefined, 'report-lead');
      lead.append(element('strong', '결론 먼저 보기'));
      for (const paragraph of paragraphs.slice(0, 3)) lead.append(element('p', paragraph.textContent));
      const full = element('details', undefined, 'report-full');
      full.append(element('summary', '전체 보고서와 근거 보기'));
      body.before(lead, full);
      full.append(body);
      full.ontoggle = () => {
        lead.hidden = full.open;
      };
    }
  }
  const b = !t.edits.length && Office.budget(t.goal);
  if (b) {
    const box = element('div', undefined, 'budget-inline'),
      input = element('input'),
      label = element('label', '참석 인원');
    Object.assign(input, { type: 'number', inputMode: 'numeric', min: '0', step: '1', placeholder: '명' });
    const result = element('output');
    const update = () => {
      const n = input.valueAsNumber,
        left = b.total - b.unit * n;
      result.textContent = input.validity.badInput
        ? '정수를 입력하세요'
        : !input.value
          ? '최대 ' + fmt(b.max) + '명 · 인원을 입력하면 잔액을 계산해요'
          : !Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(left)
            ? '0 이상의 정수를 입력하세요'
            : (left < 0 ? '예산 초과 ' : '남는 금액 ') + fmt(Math.abs(left)) + '원';
    };
    input.value = budgetCounts.get(entry) || '';
    input.oninput = () => {
      budgetCounts.set(entry, input.value);
      update();
    };
    label.append(input);
    box.append(
      label,
      result,
      element(
        'small',
        '기기에서만 계산 · 예산 ' + fmt(b.total) + '원 − 1인당 ' + fmt(b.unit) + '원 × 인원 · 문서에는 포함되지 않아요.'
      )
    );
    update();
    response.append(box);
  }
}

function showNewValues(response, entry) {
  const fields = entry.addedDetails || [];
  const source =
    entry === activeChat()?.entries.at(-1)
      ? currentTask(activeChat())
          .map((e) => qualitySources.get(e))
          .filter(Boolean)
          .join('\n')
      : '';
  const rows = Office.comparisons(currentDocument(entry), source),
    formulas = rows.filter((r) => !r.issue);
  const issue = rows.find((r) => r.issue);
  if (issue) response.append(element('p', issue.issue, 'language-warning'));
  const rate = entry.task && Office.processingCheck(entry.task, currentDocument(entry));
  if (rate?.issue) response.append(element('p', rate.issue, 'language-warning'));
  if (rate?.value) response.append(element('p', '처리율 ' + rate.value + ' · ' + rate.formula, 'token-usage'));
  const unknown = fields.filter((f) => !formulas.some((r) => r.value === f) && f !== rate?.value);
  if (unknown.length) uncertainValues.add(entry);
  else uncertainValues.delete(entry);
  if (unknown.length) response.append(element('p', '근거를 확인할 새 값 · ' + unknown.join(' · '), 'language-warning'));
  if (formulas.length) {
    const box = element('details', undefined, 'metadata rate-details');
    box.append(element('summary', '표의 증감률 계산 근거 · ' + formulas.length + '건'));
    for (const item of formulas)
      box.append(
        element(
          'div',
          item.label +
            ' ' +
            item.value +
            ' = ' +
            item.formula +
            (item.calculatedTotal ? ' · 원자료 합계 일치' : item.verified ? ' · 원자료 두 값 일치' : '')
        )
      );
    box.append(element('small', '표의 두 값으로 계산했어요. 원자료 일치 표시가 없는 값은 별도로 확인하세요.'));
    response.append(box);
  }
}
