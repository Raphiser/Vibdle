'use strict';

const assert = require('node:assert/strict');

// Only for the mock history test and explicitly requested OpenRouter QA.
// Refuse a different provider or a session requiring credential input.
module.exports = async function connectOpenRouter(page) {
  await page.waitForFunction(() => !!sessionProfile && !!status && !harnessBusy);
  const ready = await page.evaluate(() =>
    status.provider === 'openrouter' && status.keyConfigured && connectionState() === 'connect'
  );
  assert(ready, 'An OpenRouter session with a configured key is required.');
  await page.locator('#connection').click();
  const form = page.locator('.cloud-form');
  assert.equal(await form.locator('.cloud-choices [aria-pressed=true]').getAttribute('value'), 'openrouter');
  assert.equal(await form.locator('.cloud-host').innerText(), 'openrouter.ai');
  await form.getByRole('button', { name: '연결하고 모델 조회', exact: true }).click();
};
