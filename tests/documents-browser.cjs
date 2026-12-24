'use strict';

// Run the renderer and the attachment readers in a real page, without a
// server. Office files are built here, so every byte of the input is known.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const zlib = require('node:zlib');
const ui = name => path.join(__dirname, '..', 'ui', name);

function archive(files) {
  const parts = [], index = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text), packed = zlib.deflateRawSync(data), title = Buffer.from(name);
    const local = Buffer.alloc(30), entry = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(title.length, 26);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(title.length, 28); entry.writeUInt32LE(at, 42);
    parts.push(local, title, packed); index.push(entry, title);
    at += 30 + title.length + packed.length;
  }
  const size = index.reduce((n, b) => n + b.length, 0), end = Buffer.alloc(22), count = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(size, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, ...index, end]);
}
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
const word = body => archive({ 'word/document.xml': '<w:document ' + W + '><w:body>' + body + '</w:body></w:document>' });
const p = body => '<w:p>' + body + '</w:p>', r = body => '<w:r>' + body + '</w:r>', t = text => r('<w:t>' + text + '</w:t>');
const cell = body => '<w:tc>' + body + '</w:tc>';
const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const sheet = (rows, { styles = '', book = '', shared } = {}) => archive({
  'xl/workbook.xml': '<workbook ' + S + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' + book + '<sheets><sheet name="표" r:id="r1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r1" Target="worksheets/s.xml"/></Relationships>',
  'xl/worksheets/s.xml': '<worksheet ' + S + '><sheetData>' + rows + '</sheetData></worksheet>',
  'xl/styles.xml': '<styleSheet ' + S + '>' + styles + '</styleSheet>',
  ...(shared ? { 'xl/sharedStrings.xml': '<sst ' + S + '>' + shared + '</sst>' } : {}),
});

let done = 0;
const errors = [];
async function group(name, run) {
  try { await run(); done++; console.log('PASS ' + name); }
  catch (e) { errors.push(name); console.error('FAIL ' + name + '\n' + e.message); }
}

(async () => {
  const browser = await chromium.launch({ channel: process.env.VIBDLE_TEST_BROWSER || 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<main></main>');
    await page.addScriptTag({ content: "const element=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n};" });
    for (const file of ['vendor/marked.umd.js', 'vendor/purify.min.js', 'answers.js', 'files.js']) await page.addScriptTag({ path: ui(file) });
    const render = text => page.evaluate(value => {
      const body = answerBody(value);
      document.querySelector('main').replaceChildren(body);
      return { html: body.innerHTML, text: body.innerText, copy: bodyText(body), tables: [...body.querySelectorAll('table')].map(tableText) };
    }, text);
    const attach = (name, bytes) => page.evaluate(async ([name, data]) => {
      try { return await readAttachment(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], name)); }
      catch (e) { return { error: e.message }; }
    }, [name, Buffer.from(bytes).toString('base64')]);
    const read = (name, bytes) => page.evaluate(async ([name, data]) => {
      try { return (await readAttachment(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], name))).text; }
      catch (e) { return '오류: ' + e.message; }
    }, [name, Buffer.from(bytes).toString('base64')]);

    await group('기간의 물결표를 취소선으로 바꾸지 않는다', async () => {
      const out = await render('운영 시간은 9시~12시, 13시~18시입니다. ~~지난 안내~~');
      assert.ok(out.text.startsWith('운영 시간은 9시~12시, 13시~18시입니다.'), out.text);
      assert.match(out.html, /<del>지난 안내<\/del>/);
    });
    await group('목록 번호와 날짜를 그대로 보여 주고 복사한다', async () => {
      const out = await render('3. 셋째 항목\n4. 넷째 항목\n\n2026. 12. 24. 회의\n\n12. 24. (목) 마감');
      assert.match(out.html, /<ol start="3">/);
      for (const line of ['3. 셋째 항목', '4. 넷째 항목', '2026. 12. 24. 회의', '12. 24. (목) 마감']) assert.ok(out.copy.includes(line), out.copy);
      assert.ok((await render('1. 신청\n2. 접수\n12. 24. (목) 마감')).copy.includes('12. 24. (목) 마감'));
      assert.ok((await render('- 12. 24. 마감')).copy.includes('- 12. 24. 마감'));
      assert.ok((await render('```\n12. 24. x\n```')).text.includes('12. 24. x'), '코드는 바꾸지 않는다');
      const nested = await render('- 준비\n  1. 신청서\n  2. 신분증\n- [x] 확인');
      assert.equal(nested.copy.replace(/\n+/g, '\n').trim(), '- 준비\n  1. 신청서\n  2. 신분증\n- ☑ 확인');
      assert.equal(await page.evaluate(() => document.querySelector('main').innerText.includes('- 준비')), false, '화면은 그대로 둔다');
    });
    await group('건너뛴 번호는 지키고 1.만 반복한 목록은 이어서 센다', async () => {
      assert.match((await render('2. 둘째\n5. 다섯째\n9. 아홉째')).copy, /2\. 둘째\s+5\. 다섯째\s+9\. 아홉째/);
      assert.match((await render('1. 가\n1. 나\n1. 다')).copy, /1\. 가\s+2\. 나\s+3\. 다/);
      assert.ok((await render('```일부 코드``` 뒤\n\n12. 24. 마감')).copy.includes('12. 24. 마감'));
    });
    await group('표 칸의 줄바꿈 태그만 줄바꿈으로 바꾼다', async () => {
      const out = await render('| 담당 |\n|---|\n| 민지<br>준호 |\n| <b>굵게</b> |');
      assert.match(out.html, /민지<br>준호/);
      assert.match(out.html, /&lt;b&gt;굵게/);
      assert.match(out.tables[0], /민지 준호/);
    });
    await group('본문 복사도 표 칸의 수식을 막고 서식을 함께 담는다', async () => {
      const out = await render('## 제목\n\n| 값 |\n|---|\n| =1+1 |\n| -5% |');
      assert.ok(out.copy.includes("'=1+1") && !out.copy.includes("'-5%"), out.copy);
      const html = await page.evaluate(() => bodyHtml(document.querySelector('main > *')));
      assert.match(html, /<h2>제목<\/h2>/);
      assert.match(html, /<table[^>]*border="1"/);
      assert.ok(html.includes("'=1+1") && !/class="table-wrap"|<script/.test(html));
    });
    await group('설명 요청에는 문서 제목을 붙이지 않는다', async () => {
      const label = text => page.evaluate(prompt => documentLabel({ prompt }, null), text);
      for (const text of ['회의가 길어지는 이유를 설명해 줘', '예산이 뭐야?', '교육 효과를 높이는 방법 알려 줘']) assert.equal(await label(text), '답변', text);
      assert.equal(await label('회의 메모를 정리해 줘'), '회의메모');
      assert.equal(await label('예산 합계를 계산해 줘'), '예산계산');
      assert.equal(await label('교육 안내문 써 줘'), '교육안내');
    });
    await group('대괄호 항목과 이메일을 지우거나 두 번 적지 않는다', async () => {
      const out = await render('[장소]: 시청 도서관\n\n[담당]: 총무팀\n\n문의: help@example.com\n\n[안내](https://example.com/a)\n\nhttps://example.com');
      assert.ok(out.text.includes('[장소]: 시청 도서관'), out.text);
      assert.ok(out.text.includes('[담당]: 총무팀'), out.text);
      assert.equal(out.text.split('help@example.com').length, 2, out.text);
      assert.ok(out.text.includes('안내 (https://example.com/a)'));
      assert.equal(out.text.match(/https:\/\/example\.com(?!\/)/g).length, 1);
      const unsafe = await render('<img src=x onerror=alert(1)> <ol start="1" onclick="x"><li>a</li></ol> [x](javascript:alert(1))');
      assert.doesNotMatch(unsafe.html, /<(?:img|a|script)\b|<[^>]+\son\w+=/);
    });
    await group('표를 복사할 때 음수와 빈칸 표시를 바꾸지 않고 수식만 막는다', async () => {
      const out = await render('| 값 |\n|---|\n| -1,200원 |\n| - |\n| -3.5% |\n| =1+1 |\n| -1+cmd |\n| @합계 |');
      assert.equal(out.tables[0], "값\n-1,200원\n-\n-3.5%\n'=1+1\n'-1+cmd\n'@합계");
    });
    await group('DOCX의 탭, 줄바꿈, 빈 칸과 글상자를 한 번씩 읽는다', async () => {
      const box = '<w:txbxContent>' + p(t('글상자 내용')) + '</w:txbxContent>';
      const text = await read('a.docx', word(
        p(t('이름') + r('<w:tab/>') + t('김하늘') + r('<w:br/>') + t('둘째 줄')) +
        '<w:tbl><w:tr>' + cell(p(t('품목'))) + cell(p(t('수량'))) + cell(p(t('비고'))) + '</w:tr><w:tr>' + cell(p(t('사과'))) + cell(p('')) + cell(p(t('확인')) + p(t('필요'))) + '</w:tr></w:tbl>' +
        p(t('본문') + r('<mc:AlternateContent><mc:Choice>' + box + '</mc:Choice><mc:Fallback>' + box + '</mc:Fallback></mc:AlternateContent>')) + p(t('끝'))));
      assert.equal(text, '이름\t김하늘\n둘째 줄\n품목\t수량\t비고\n사과\t\t확인 필요\n본문\n글상자 내용\n끝');
    });
    await group('XLSX의 날짜, 시각, 비율을 셀 형식대로 읽는다', async () => {
      const styles = '<numFmts><numFmt numFmtId="164" formatCode="yyyy&quot;년&quot; m&quot;월&quot; d&quot;일&quot;"/><numFmt numFmtId="165" formatCode="#,##0&quot;m&quot;"/><numFmt numFmtId="166" formatCode="[h]:mm"/></numFmts>' +
        '<cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs>' + [0, 14, 20, 22, 9, 10, 164, 165, 166].map(id => '<xf numFmtId="' + id + '"/>').join('') + '</cellXfs>';
      const values = [[0, 46380], [1, 46380], [2, 0.604166666666667], [3, 46380.5], [4, 0.2], [5, 0.125], [6, 46380], [7, 12], [8, 1.25]];
      const rows = '<row>' + values.map(([s, v]) => '<c s="' + s + '"><v>' + v + '</v></c>').join('') + '<c t="b"><v>1</v></c></row>';
      assert.equal(await read('a.xlsx', sheet(rows, { styles })), '[표]\n46380\t2026-12-24\t14:30\t2026-12-24 12:00\t20%\t12.50%\t2026-12-24\t12\t30:00\tTRUE');
      assert.match(await read('b.xlsx', sheet('<row><c s="1"><v>0</v></c></row>', { styles, book: '<workbookPr date1904="1"/>' })), /1904-01-01/);
      assert.equal(await read('c.xlsx', sheet('<row><c t="s"><v>0</v></c></row>', { shared: '<si><t>서울</t><rPh><t>ソウル</t></rPh></si>' })), '[표]\n서울');
    });
    await group('숨긴 행·열·시트를 세어 알리고 원하면 포함한다', async () => {
      const rows = '<row><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c></row><row hidden="1"><c r="A2"><v>3</v></c></row><row hidden="1"/>';
      const file = await attach('a.xlsx', sheet(rows).length ? archive({
        'xl/workbook.xml': '<workbook ' + S + ' xmlns:x="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="표" x:id="r1"/><sheet name="원본" state="hidden" x:id="r2"/></sheets></workbook>',
        'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r1" Target="worksheets/s.xml"/><Relationship Id="r2" Target="worksheets/h.xml"/></Relationships>',
        'xl/worksheets/s.xml': '<worksheet ' + S + '><cols><col min="2" max="2" hidden="1"/></cols><sheetData>' + rows + '</sheetData></worksheet>',
        'xl/worksheets/h.xml': '<worksheet ' + S + '><sheetData><row><c><v>9</v></c></row></sheetData></worksheet>',
      }) : '');
      assert.equal(file.text, '[표]\n1');
      assert.equal(file.hidden, '행 1개, 열 1개, 시트 1개');
      assert.match(file.whole, /1\t2\n3[\s\S]*\[원본\]\n9/);
      assert.equal((await attach('b.xlsx', sheet('<row><c><v>1</v></c></row>'))).hidden, undefined);
    });
    await group('암호가 걸린 문서와 너무 크게 풀리는 문서를 구분해 거절한다', async () => {
      const locked = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(600)]);
      for (const name of ['a.docx', 'a.xlsx']) {
        assert.match(await read(name, locked), /암호나 보안\(DRM\)이 걸린 문서/);
        assert.match(await read(name, Buffer.from('SCDSA004 보안 문서입니다. 사내 뷰어로 여세요.')), /암호나 보안\(DRM\)이 걸렸거나/);
      }
      assert.match(await read('big.docx', word(p(t('가'.repeat(9 * 1024 * 1024))))), /^오류/);
    });
    await group('첨부 글자를 합쳐 읽고 다른 인코딩과 형식을 안내한다', async () => {
      assert.equal(await read('a.txt', '회의 오전 10시'.normalize('NFD')), '회의 오전 10시'.normalize('NFC'));
      assert.equal(await read('a.csv', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('이름,수량', 'utf16le')])), '이름,수량');
      assert.equal(await read('a.csv', Buffer.from([0xb0, 0xa1, 0x2c, 0x31])), '가,1');
      for (const name of ['a.hwp', 'a.hwpx']) assert.match(await read(name, 'x'), /한글.*(?:DOCX|PDF)/);
      for (const name of ['a.doc', 'a.xls']) assert.match(await read(name, 'x'), /DOCX|XLSX/);
      assert.match(await read('a.txt', ''), /빈 파일/);
      assert.match(await read('a.txt', Buffer.alloc(16 * 1024 * 1024 + 1, 97)), /16MB/);
      assert.match(await read('a.txt', Buffer.alloc(300001, 97)), /내용이 너무 길어요/);
    });
  } finally { await browser.close(); }
  if (errors.length) { console.error(errors.length + ' failed'); process.exitCode = 1; }
  else console.log(done + ' document groups passed');
})().catch(e => { console.error(e); process.exit(1); });
