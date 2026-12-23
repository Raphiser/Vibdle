'use strict';

// Run every browser suite even when one fails, and refuse to pass if a suite
// in this folder is missing from the list. VIBDLE_TEST_JOBS=1 runs them in turn.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const suites = ['workspace', 'conversations-browser', 'personal-browser', 'cloud-browser', 'reliability-browser', 'documents-browser', 'recovery-browser', 'access-browser', 'extensions-browser'];
// Needs a packaged app folder as an argument, so CI starts it on its own.
const separate = ['installed-browser'];
const missing = fs.readdirSync(__dirname).filter((f) => f.endsWith('-browser.cjs'))
  .map((f) => f.slice(0, -4)).filter((f) => !suites.includes(f) && !separate.includes(f) && f !== 'run-browser');
if (missing.length) throw Error('Browser suites not in tests/run-browser.cjs: ' + missing.join(', '));

const queue = [...suites], failed = [];
const jobs = Math.max(1, Number(process.env.VIBDLE_TEST_JOBS) || 3);
async function worker() {
  for (let name = queue.shift(); name; name = queue.shift()) {
    const started = Date.now();
    const child = spawn(process.execPath, [path.join(__dirname, name + '.cjs')], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const code = await new Promise((done) => child.on('close', done).on('error', (e) => { output += e; done(1); }));
    if (code !== 0) failed.push(name);
    console.log('\n== ' + name + ' · ' + (code === 0 ? 'passed' : 'FAILED') + ' · ' + ((Date.now() - started) / 1000).toFixed(1) + 's\n' + output.trimEnd());
  }
}
Promise.all(Array.from({ length: jobs }, worker)).then(() => {
  console.log(failed.length ? '\nFailed: ' + failed.join(', ') : '\nAll ' + suites.length + ' browser suites passed');
  process.exitCode = failed.length ? 1 : 0;
});
