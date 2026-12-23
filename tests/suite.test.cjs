'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (...parts) => fs.readFileSync(path.join(__dirname, ...parts), 'utf8');

test('npm test가 모든 Node 테스트 파일을 실행한다', () => {
  const listed = JSON.parse(read('..', 'package.json')).scripts.test.split(' ').filter(s => s.startsWith('tests/')).sort();
  const files = fs.readdirSync(__dirname).filter(f => f.endsWith('.cjs') && /require\('node:test'\)/.test(read(f)));
  assert.deepEqual(listed, files.map(f => 'tests/' + f).sort());
});

test('CI의 모든 작업이 같은 Rust 버전을 쓴다', () => {
  const flows = ['browser.yml', 'windows.yml'].map(f => read('..', '.github', 'workflows', f)).join('\n');
  const versions = [...flows.matchAll(/rustup (?:toolchain install|default) (\S+)/g)].map(m => m[1]);
  assert.ok(versions.length >= 6);
  assert.deepEqual([...new Set(versions)].length, 1, versions.join());
  assert.match(versions[0], /^\d+\.\d+\.\d+$/);
});
