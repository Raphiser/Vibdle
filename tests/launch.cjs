// Vibdle prints a one-time launch address. Exchange it for the session cookie so
// that several browser contexts in one test can share the same engine.
const assert = require('node:assert/strict');

const pattern = /^(http:\/\/127\.0\.0\.1:\d+\/)\?key=[0-9a-f]{64}$/;

async function launch(line) {
  const address = line.toString().trim().split('\n')[0];
  assert.match(address, pattern, 'Unexpected launch address');
  const url = address.match(pattern)[1];
  const response = await fetch(address, { redirect: 'manual' });
  assert.equal(response.status, 303, 'The launch address was already used');
  const [pair, ...flags] = response.headers.get('set-cookie').split('; ');
  assert(flags.includes('HttpOnly') && flags.includes('SameSite=Strict'));
  const [name, value] = pair.split('=');
  return { url, cookie: { name, value, url, httpOnly: true, sameSite: 'Strict' } };
}
module.exports = { launch, pattern };
