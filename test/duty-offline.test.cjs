'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { compileFunction } = require('node:vm');

function body(file, from, until) {
  const source = readFileSync(join(__dirname, '../src', file), 'utf8');
  const start = source.indexOf(from);
  const end = source.indexOf(until, start);
  assert.ok(start !== -1 && end > start);
  return source.slice(start, end);
}

test('Dyżur sends only the visible failed workspace ID to the local HUD', () => {
  const sent = [];
  let report;
  let closed = false;
  const window = { isDestroyed: () => false, webContents: { isDestroyed: () => closed, send: (...args) => sent.push(args) } };
  const bindDuty = (win, trusted, notify) => { report = notify; };
  compileFunction(body('main.js', 'const binding = bindDuty(', 'duties.set(window, binding)'),
    ['window', 'offline', 'isTrustedSender', 'bindDuty'])(window, null, () => true, bindDuty);
  const status = { id: 'a', visible: true, error: true, url: 'omitted' };
  report({ ...status, visible: false });
  report({ ...status, error: false });
  report(status);
  closed = true;
  report(status);
  assert.deepEqual(sent, [['duty:load-failed', 'a']]);
});

test('Dyżur shows an actionable error only on the active tab and retries on request', () => {
  const state = { id: 'a', view: 'terminal' };
  let fail, retry, layouts = 0, hides = 0;
  const api = {
    hideDuty: async () => { hides++; },
    onDutyLoadFailed: callback => { fail = callback; }
  };
  const panel = { replaceChildren: (message, button) => {
    assert.match(message, /Nie udało/);
    assert.equal(button.textContent, 'Spróbuj ponownie');
  } };
  const document = { createElement: () => ({ addEventListener: (event, fn) => { if (event === 'click') retry = fn; } }) };
  const source = body('renderer/workspace-tools.js', "let dutyLayout = '';", 'function disposeDuty(');
  const setLayout = compileFunction(source + '\nreturn value => { dutyLayout = value; };',
    ['api', 'current', '$', 'document', 'scheduleLayout'])(api, () => state, () => panel, document, () => layouts++);
  assert.equal(typeof fail, 'function');
  setLayout('a');
  fail('a');
  state.view = 'duty';
  fail('b');
  assert.equal(hides, 0);
  fail('a');
  fail('a');
  assert.equal(hides, 1);
  assert.equal(layouts, 0);
  retry();
  assert.equal(layouts, 1);
  fail('a');
  assert.equal(hides, 1);
});
