'use strict';
// Everyday requests, each with answers that state its facts rightly or wrongly.
// Most were written without knowledge of the rules. "missed" lists wrong
// answers that no rule notices yet, so that a later change can shorten it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Grounding, live, issue } = require('./helpers.cjs');
const { pairs, right, missed } = require('./review-examples.json');

const noticed = (goal, draft) => !!issue(goal, draft) || Grounding.doubts(live(goal), draft).length > 0;

test('원문과 맞는 답은 저장을 막지 않는다', () => {
  for (const [goal, draft] of [...pairs, ...right]) assert.equal(issue(goal, draft), '', goal + ' → ' + draft);
});
test('원문과 다른 수치, 틀린 계산, 뒤바뀐 값을 알린다', () => {
  let blocked = 0, total = 0;
  for (const [goal, , ...wrong] of pairs) for (const draft of wrong) {
    total++;
    if (issue(goal, draft)) blocked++;
    assert.ok(noticed(goal, draft), goal + ' → ' + draft);
  }
  // A warning is weaker than a refusal. Most of these must be refused.
  assert.ok(blocked / total > 0.9, blocked + '/' + total);
});
test('아직 놓치는 답의 목록은 실제와 같다', () => {
  for (const [goal, draft] of missed) assert.ok(!noticed(goal, draft), '이제 알리므로 pairs로 옮기세요: ' + draft);
});
