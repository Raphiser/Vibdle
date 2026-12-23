'use strict';

// Local illustrations from the workspace concepts. Only fixed SVG paths and palette values.
function starterIllustration(n) {
  const colors = [
    ['#C7E4D4', '#77AB90', '#428267'],
    ['#CCDEF5', '#7DA5D7', '#40689A'],
    ['#F7D6B6', '#E8AD76', '#BE6E40'],
  ][n];
  const art =
    n === 0
      ? `<rect x="20" y="11" width="54" height="60" rx="8" fill="${colors[1]}" transform="rotate(-10 47 41)"/><rect x="26" y="16" width="44" height="50" rx="4" fill="#fffefa" transform="rotate(-10 47 41)"/><g transform="rotate(-10 47 41)"><rect x="37" y="9" width="21" height="11" rx="4" fill="${colors[2]}"/><path d="m33 31 2 2 4-5m-6 14 2 2 4-5m-6 14 2 2 4-5" stroke="${colors[2]}" fill="none" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/><path d="M44 31h17M44 42h12M44 53h19" stroke="${colors[0]}" stroke-width="3.5" stroke-linecap="round"/></g>
 <g transform="rotate(32 73 45)"><rect x="69" y="22" width="8" height="44" rx="2" fill="#F4B662"/><path d="M69 66h8l-4 8Z" fill="#A07749"/><path d="M69 27h8" stroke="#904F2D" stroke-width="3"/></g>`
      : n === 1
        ? `<g transform="rotate(9 52 40)"><path d="M24 16Q24 9 30 9H64L79 23V65Q79 70 73 70H30Q24 70 24 64Z" fill="${colors[1]}"/><path d="M64 9v14h15" fill="${colors[2]}"/></g><g transform="rotate(-8 41 45)"><rect x="16" y="17" width="56" height="57" rx="5" fill="#fefefe"/><path d="M27 29H48M27 36H60" stroke="${colors[1]}" stroke-width="3.6" stroke-linecap="round"/><path d="M31 63V52" stroke="${colors[0]}" stroke-width="8"/><path d="M44 63V47" stroke="${colors[1]}" stroke-width="8"/><path d="M57 63V42" stroke="${colors[2]}" stroke-width="8"/></g>`
        : `<g transform="rotate(-8 52 46)"><path d="M15 34L48 11Q52 8 56 11L87 34V66Q87 71 81 71H20Q15 71 15 66Z" fill="${colors[2]}"/><rect x="26" y="16" width="50" height="42" rx="4" fill="#FFFEF7"/><path d="M35 27H63M35 35H57" stroke="${colors[0]}" stroke-width="4" stroke-linecap="round"/><path d="M15 34L51 56 87 34V67Q87 72 81 72H20Q15 72 15 66Z" fill="${colors[1]}"/><path d="M15 68L49 46Q51 44 54 46L87 68Q86 72 81 72H20Q15 72 15 68" fill="#F7C48E"/></g>`;
  return `<svg aria-hidden="true" viewBox="0 0 102 86" class="paper"><ellipse cx="52" cy="74" rx="39" ry="4" fill="${colors[2]}" opacity=".09"/>${art}</svg>`;
}

// Only the new conversation uses these controls. Text and files stay in the
// original composer throughout, including when a connection needs repair.
let walkStep = 0;
let walkTask = 0;
let expandedTasks = false;
let insertedStarter = '';
const starterOrder = [0, 1, 3, 2, 4, 5];

function stepIndicator(current) {
  const steps = element('ol', undefined, 'walk-steps');
  steps.setAttribute('aria-label', '작업 순서');
  ['업무 선택', '자료 입력', '결과 확인'].forEach((name, i) => {
    const step = element('li');
    if (i + 1 === current) step.setAttribute('aria-current', 'step');
    step.append(element('b', String(i + 1)), element('span', name));
    steps.append(step);
  });
  return steps;
}

function finishWalkthrough() {
  const guidedStart = walkStep === 2 && mode !== 'agents' && !showTechnical;
  walkStep = 0;
  insertedStarter = '';
  expandedTasks = false;
  return guidedStart;
}

function chooseStarter(index) {
  const input = $('prompt');
  const current = input.value;
  const prefix = starterTasks[index][2];
  // Remove only an unmodified prefix that this control inserted.
  const draft =
    insertedStarter && current.startsWith(insertedStarter) ? current.slice(insertedStarter.length) : current;
  insertedStarter = draft.startsWith(prefix) ? '' : prefix;
  if (walkStep && !showTechnical) {
    walkStep = 2;
    walkTask = index;
  }
  expandedTasks = false;
  promptText(insertedStarter + draft);
}

function setWalkStep(step) {
  walkStep = step;
  expandedTasks = false;
  renderControls();
  if (step === 1) $('examples').querySelector('.starter').focus();
  else $('prompt').focus();
}

function setupDesk() {
  const mark = document.querySelector('.welcome-mark');
  const fold = element('div', undefined, 'fold-art');
  mark.before(fold);
  fold.append(mark, element('i'), element('i'), element('i'));
  const brand = element('button', undefined, 'top-brand');
  brand.type = 'button';
  brand.dataset.do = 'new';
  const logo = document.querySelector('.brand img').cloneNode();
  brand.append(logo, brandName.cloneNode(true));
  brand.setAttribute('aria-label', brandName.textContent + ' 시작 화면');
  fold.after(brandName.cloneNode(true));
  const fresh = action('새 대화', 'new', 'SquarePen');
  fresh.id = 'topNew';
  fresh.title = '새 대화 시작';
  fresh.setAttribute('aria-label', fresh.title);
  document.querySelector('.openleft').after(brand, fresh);
  const recent = action('최근 작업', 'find', 'History', { className: 'top-recent' });
  recent.title = '최근 작업 검색';
  recent.setAttribute('aria-label', '최근 작업');
  const size = element('button', undefined, 'icon type-size');
  size.title = '글자 크게 보기';
  size.setAttribute('aria-label', size.title);
  size.append(element('small', '가'), element('b', '가'));
  function setSize(large) {
    $('shell').classList.toggle('large-text', large);
    document.body.classList.toggle('large-text', large);
    size.setAttribute('aria-pressed', String(large));
  }
  const sizeKey = 'vibdle_large_text';
  setSize((readCookie(sizeKey) ?? getStorage('localStorage', sizeKey)) === '1');
  size.onclick = () => {
    const large = !$('shell').classList.contains('large-text');
    setSize(large);
    const value = large ? '1' : '0';
    setStorage('localStorage', sizeKey, value);
    if (themeCookie) document.cookie = sizeKey + '=' + value + '; Path=/; Max-Age=31536000; SameSite=Strict';
  };
  $('connection').after(recent, size);
  const jump = $('guideJump');
  jump.title = jump.textContent;
  jump.setAttribute('aria-label', jump.title);
  jump.lastChild.replaceWith(element('span', jump.title));
  document.querySelector('.actions [data-do=attach]').append(element('span', '파일 첨부'));
  const examples = $('examples');
  $('composer').after(examples);
  const steps = element('section', undefined, 'walk');
  steps.id = 'walk';
  steps.setAttribute('aria-label', '단계별 안내');
  steps.append(stepIndicator(1), stepIndicator(2));
  const hint = element('div', undefined, 'walk-hint');
  hint.setAttribute('role', 'status');
  hint.append(
    element('span', '원하는 업무를 골라 주세요. 입력한 내용은 그대로 둘게요.'),
    element('span', '아래 질문에 자료를 덧붙이거나 파일을 첨부한 뒤 보내 주세요.'),
    localButton('업무 바꾸기', () => setWalkStep(1)),
    localButton('안내 닫기', () => setWalkStep(0))
  );
  steps.append(hint);
  $('composer').before(steps);
  const list = element('div', undefined, 'starter-list');
  list.id = 'starterList';
  starterOrder.forEach((task, i) => {
    const [label, glyph] = starterTasks[task];
    const b = localButton(label, () => chooseStarter(task), i < 3 ? null : glyph, 'starter');
    if (i < 3) b.insertAdjacentHTML('afterbegin', starterIllustration(i));
    list.append(b);
  });
  const more = localButton(
    '더보기',
    () => {
      expandedTasks = !expandedTasks;
      renderControls();
      if (expandedTasks) list.querySelectorAll('.starter')[3].focus();
    },
    'MoreHorizontal',
    'starter-more'
  );
  more.setAttribute('aria-controls', list.id);
  list.append(more);
  examples.append(
    list,
    localButton('단계별로 시작', () => setWalkStep(1), 'ListChecks', 'start-walk')
  );
}

// The composer calls renderControls on each keystroke. Only update the
// starter list and step controls when the visible state actually changes.
let lastDeskView;
function updateDesk(unavailable) {
  const home = !$('welcome').hidden;
  const allow = home && !unavailable;
  const step = allow && !showTechnical ? walkStep : 0;
  if (step === 2) $('welcome').querySelector('h1').textContent = starterTasks[walkTask][0];
  const view = [allow, unavailable, showTechnical, step, expandedTasks].join('/');
  if (view === lastDeskView) return;
  lastDeskView = view;
  const jump = $('guideJump');
  if (showTechnical && jump.closest('.actions')) $('runBar').before(jump);
  if (!showTechnical && !jump.closest('.actions')) $('send').before(jump);
  $('modeHelp').hidden = !unavailable && !showTechnical;
  $('examples').hidden = !allow || step === 2;
  $('walk').hidden = !step;
  $('walk').dataset.step = String(step);
  $('walk')
    .querySelectorAll('ol')
    .forEach((bar, i) => (bar.hidden = step !== i + 1));
  $('examples').querySelector('.start-walk').hidden = !!step || showTechnical;
  const full = !!step || expandedTasks || showTechnical;
  $('starterList').classList.toggle('expanded', full);
  $('starterList')
    .querySelectorAll('.starter')
    .forEach((b, i) => (b.hidden = i >= 3 && !full));
  const toggle = $('starterList').lastElementChild;
  toggle.hidden = !!step || showTechnical;
  toggle.setAttribute('aria-expanded', String(full));
  toggle.lastElementChild.textContent = full ? '접기' : '더보기';
  const anchor = step === 1 ? $('walk') : $('composer');
  if (anchor.nextElementSibling !== $('examples')) anchor.after($('examples'));
}

function offerPlace() {
  if (mode === 'agents') {
    notifyUser('회의 장소를 수정하려면 답변 방식에서 수동 분할을 해제해 주세요.');
    return;
  }
  const input = element('input');
  input.placeholder = '예) 본관 2층 회의실';
  input.setAttribute('aria-label', '회의 장소');
  input.maxLength = 120;
  const form = element('form', undefined, 'place-form');
  const apply = element('button', '질문에 넣기', 'primary');
  apply.disabled = true;
  input.oninput = () => (apply.disabled = !input.value.trim());
  form.onsubmit = (e) => {
    e.preventDefault();
    if (!input.value.trim()) return;
    const draft = $('prompt').value;
    closeDialog();
    promptText('위 회의 메모의 장소를 ‘' + input.value.trim() + '’로 수정해 줘.' + (draft ? '\n' + draft : ''));
  };
  form.append(element('p', '수정 요청을 입력창에 넣어 드려요. 내용을 확인한 뒤 보내 주세요.'), input, apply);
  openDialog('회의 장소 입력', [form]);
  input.focus();
}

function presentDocument(response, entry) {
  if (
    showTechnical ||
    entry.pending ||
    entry.error ||
    entry.kind === 'agents' ||
    entry.truncated ||
    entry.partialError ||
    isClarification(entry) ||
    !entry.reply
  )
    return;
  const chat = activeChat();
  const latest = chat?.entries.at(-1) === entry;
  const body = response.querySelector('.answer');
  const actions = response.querySelector('.answer-actions');
  if (!body || !actions) return;
  response.classList.add('paper-result');
  const head = element('div', undefined, 'paper-heading');
  const assistant = response.querySelector('.assistant');
  assistant.before(head);
  head.append(assistant);
  // Keep original review warnings above the save controls for blocked answers.
  if (!response.querySelector('.review-hold,.review-box,.inline-error,.source-notice,.language-warning'))
    head.append(actions);
  const hold = entry.finalCheck?.ok === false && response.querySelector(':scope > .review-hold');
  // Say why it was not saved before the document, then offer the next step.
  if (hold) head.after(hold, actions);
  if (chat?.walkedThrough && chat.entries[0] === entry) head.before(stepIndicator(3));

  const visibleBody = response.querySelector('.report-lead') || body;
  const label = documentLabel(entry).split('_')[0];
  const titles = { 회의메모: '회의 메모', 예산계산: '예산 계산', 교육안내: '교육 안내', 생산실적: '생산 실적' };
  if (!visibleBody.firstElementChild?.matches('h1,h2,h3') && label !== '답변' && visibleBody === body) {
    body.before(element('h2', titles[label] || label, 'paper-title'));
  }
  const facts = response.querySelector('.document-facts');
  if (facts && !facts.querySelector('.language-warning')) (body.closest('.report-full') || body).after(facts);
  const notes = element('div', undefined, 'paper-notes');
  for (const detail of response.querySelectorAll(':scope > details.metadata:not([open]), :scope > .artifact-head')) {
    if (!detail.querySelector('.language-warning')) notes.append(detail);
  }
  if (notes.childElementCount) response.append(notes);
  if (!latest || chat.ask || label !== '회의메모' || entry.finalCheck?.ok === false) return;
  const missing =
    [...body.querySelectorAll('tbody tr')].some((row) => {
      const cells = Array.from(row.cells, (c) => c.textContent.trim());
      return /장소(?:\s*(?:결정|확정|선정))?$/.test(cells[0]) && cells.length > 1 && cells.slice(1).every((s) => s === '미정');
    }) || /(?:^|\n)\s*(?:회의\s*)?장소\s*[:：]\s*미정\s*(?:\n|$)/.test(currentDocument(entry));
  if (!missing) return;
  const hint = element('div', undefined, 'place-hint');
  hint.append(
    element('span', '장소가 아직 정해지지 않았다면 미정으로 두셔도 괜찮아요.'),
    localButton('장소 입력하기', offerPlace, 'SquarePen')
  );
  (facts || body.closest('.report-full') || body).after(hint);
}
