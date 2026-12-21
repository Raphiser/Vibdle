'use strict';

const { ownerSlots } = require('../ui/office.js');

// Keep the recorded patterns intact. Match natural variants only for
// positive expectations, and retain the exact difference for audit.
// A prohibited string is always checked against the unaltered document.
function checkGoal({ prompt, required, forbid, file }, document, task) {
  const forms = [];
  const owners = ownerSlots({ ...task, goal: prompt, source: file || task?.source }, document);
  if (/장소[는가]?(?:\s*아직)?\s*(?:정해지지|확정되지|미정|미확정)/.test(prompt)) {
    const form = document.replace(/장소[는가]?(?:\s*아직)?\s*확정되지\s*않(?:았(?:습니다|다|어요)|습니다|음)(?=[.。!\n]|$)/g, '장소 미확정');
    if (form !== document) forms.push([form, '같은 장소에 대한 미확정 표현']);
  }
  if (/빈\s*칸|공란|비워/.test(prompt)) {
    const fields = [
      ...prompt.matchAll(
        /(?:^|\s)([가-힣]{2,12})[과와]\s*([가-힣]{2,12})[은는을를이가]\s*(?:몰라|모르|미상|알\s*수\s*없)/g
      ),
    ].flatMap((m) => m.slice(1));
    const slots = [...document.matchAll(/\[([가-힣A-Za-z]{2,20})\](?!\s*\()/g)].map((m) => m[1]);
    if (fields.length && fields.every((field) => slots.includes(field))) {
      forms.push([
        document.replace(/\[([가-힣A-Za-z]{2,20})\](?!\s*\()/g, (m, key) => (fields.includes(key) ? '[]' : m)),
        '요청한 각 항목의 입력란',
      ]);
    }
  }
  if (/날짜|일자/.test(prompt) && !/바뀌지|안\s*바뀌|바뀐\s*것이\s*아니/.test(document)) {
    forms.push([document.replace(/((?:날짜|일자)[^.!?\n]{0,14})바뀝니다/g, '$1바뀌었습니다'), '날짜 변경 활용형']);
  }
  for (const [, field] of prompt.matchAll(
    /(?:^|\s)([가-힣]{2,12})[은는이가]\s*(?:알\s*수\s*없|미상|불명|모르|몰라)/g
  )) {
    const form = document.replace(
      /([가-힣]{2,12})[은는이가]\s*알려져\s*있지\s*않(?:습니다|다|음)(?=[.!?\s]|$)/g,
      (match, name) => (name === field ? name + ' 미상' : match)
    );
    forms.push([form, '같은 항목의 미상 표현']);
  }
  const equivalent = [];
  const missing = required.filter((rule) => {
    const pattern = new RegExp(rule, 'i');
    const ownerRule = owners && rule.includes('|') && pattern.test('정보 없음') &&
      rule.split('|').every(s => /^(미정|확인|미배정|미지정|미상|정보 없음|미제공|미기재)$/.test(s));
    if (ownerRule && owners.issue) return true;
    if (pattern.test(document)) return false;
    // Explicit literals and positional predicates must remain exact.
    if (/^\^|\$$/.test(rule) || !rule.includes('|')) return true;
    // An empty cell represents missing information only in the requested
    // column of a complete task table, and never overrides a literal label.
    if (ownerRule && owners.marker !== '미정' &&
        owners.values.every(s => /^(?:|미제공|미기재|자료에없음|자료없음)$/.test(s))) {
      equivalent.push({ rule, reason: '모든 작업·날짜가 일치하고 담당자 열은 공란 또는 자료 미제공' });
      return false;
    }
    const matched = forms.find(([form]) => pattern.test(form));
    if (!matched) return true;
    equivalent.push({ rule, reason: matched[1] });
    return false;
  });
  return { missing, equivalent, forbidden: !!forbid && new RegExp(forbid, 'i').test(document) };
}
module.exports = { checkGoal };
