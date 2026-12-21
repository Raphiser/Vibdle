'use strict';

// Read both archived and new runs from the same raw events. An optional
// suggestion or checklist can be absent on a valid, directly usable answer.
// Unknown issues (including uncaught browser errors) fail closed.
function diagnostics(meta) {
  const errors = new Set();
  const warnings = new Set();
  if (!meta || typeof meta !== 'object') errors.add('실행 기록 없음');
  if (meta?.error) errors.add(String(meta.error));
  if (meta?.issues != null && !Array.isArray(meta.issues)) errors.add('실행 오류 목록 형식 오류');
  for (const issue of Array.isArray(meta?.issues) ? meta.issues : []) {
    const message = String(issue);
    const advisory = /^(AI 선택지 없음|조건 없음)( \d+)?$/.test(message);
    (advisory ? warnings : errors).add(message);
  }
  return { errors: [...errors], warnings: [...warnings] };
}

module.exports = { diagnostics };
