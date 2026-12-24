'use strict';

// Load the browser scripts the way index.html does, without a page.
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const UI = vm.createContext({});
for (const name of ['turns', 'task-engine', 'office', 'grounding', 'artifacts', 'guidance', 'quality'])
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'ui', name + '.js'), 'utf8'), UI, { filename: name + '.js' });
const get = name => vm.runInContext(name, UI);
const Engine = get('TaskEngine'), Grounding = get('Grounding'), Office = get('Office');

const live = (goal, edits = [], extra = {}) => {
  const task = Engine.reduce(null, { goal });
  task.edits.push(...edits);
  Engine.apply(task, null, [], '');
  return { goal, edits, rules: task.rules, choices: [], requests: edits, ...extra };
};
const issue = (goal, draft, edits, extra) => UI.reviewIssue(live(goal, edits, extra), draft) || '';

// The same path as a Local document whose review model always answers PASS.
function review(goal, draft, { edits = [], extra, line = 'L1', reply, ...options } = {}) {
  const pass = '{"status":"PASS","evidence":["' + line + '"]}';
  return UI.evaluateReview({ ...live(goal, edits, extra), criteria: ['요청 충족'] }, draft, {
    local: true, simpleWriting: true, request: prompt => reply ? reply(prompt, pass) : pass, ...options,
  });
}

// The steps between a received answer and the text shown to the user.
function received(goal, reply, edits = []) {
  const task = Engine.reduce(null, { goal, checks: [] });
  task.edits = edits;
  const material = { ...task, choices: [], requests: edits };
  let draft = Grounding.prepare(material, Office.fitReport(task, Engine.scheduleCheck(task, reply)?.fixed || reply));
  Engine.apply(task, undefined, [], draft);
  draft = Engine.prepare(task, draft);
  const repaired = UI.recoverDocument({ ...task, ...material, reference: [] }, draft);
  return Engine.problems(task.rules, repaired).length || Grounding.error(material, repaired) ? draft : repaired;
}

module.exports = { UI, Engine, Grounding, Office, live, issue, review, received };
