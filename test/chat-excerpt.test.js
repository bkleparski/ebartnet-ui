'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { WorkspaceChat } = require('../src/main/workspace-chat');

function attach(t, text, name = 'build.log') {
  const chat = new WorkspaceChat({ publish() {} });
  t.after(() => chat.dispose());
  chat.state = 'ready';
  chat.attach({ name, text });
  return chat;
}

test('complete text through 200000 UTF-16 units is unchanged', t => {
  for (const size of [199999, 200000]) {
    const text = 'a'.repeat(size - 5) + 'ERROR';
    const chat = attach(t, text);
    assert.equal(chat.snapshot().attachment.range, undefined);
    assert.equal(chat.attachment.text, text);
    assert.ok(chat.promptContent('', chat.attachment).text.includes(text));
  }
});

test('preview agrees with prompt for every range, including the first over-limit unit', t => {
  for (const size of [200001, 240000, 524288]) {
    const text = 'START' + 'x'.repeat(size - 10) + 'ERROR';
    const chat = attach(t, text);
    assert.equal(chat.snapshot().attachment.range.mode, 'both');
    for (const mode of ['both', 'head', 'tail']) {
      const prev = chat.attachment.id;
      const { attachment } = chat.changeRange(prev, mode);
      const { head, tail, total } = attachment.range;
      assert.equal(total, size);
      assert.equal(attachment.original, undefined);
      assert.equal(attachment.text, undefined);
      assert.throws(() => chat.validateSubmit('', prev));
      assert.throws(() => chat.changeRange(prev, mode));
      chat.validateSubmit('', attachment.id);
      const body = chat.attachment.text;
      assert.ok(body.length <= 200000);
      assert.equal(body, text.slice(0, head) + '\n[… pominięto fragment pliku …]\n' + text.slice(size - tail));
      assert.equal(body.startsWith('START'), mode !== 'tail');
      assert.equal(body.endsWith('ERROR'), mode !== 'head');
      assert.ok(chat.promptContent('why', chat.attachment).text.includes(body));
    }
    assert.throws(() => chat.changeRange(chat.attachment.id, 'invalid'));
    chat.removeAttachment(chat.attachment.id);
    assert.equal(chat.snapshot().attachment, null);
  }
});

test('Unicode stays valid and ordinary text defaults to the beginning', t => {
  const chat = attach(t, 'a' + '🚨'.repeat(120000), 'notes.txt');
  assert.equal(chat.attachment.range.mode, 'head');
  for (const mode of ['both', 'head', 'tail']) {
    chat.changeRange(chat.attachment.id, mode);
    assert.ok(chat.attachment.text.isWellFormed());
  }
});
