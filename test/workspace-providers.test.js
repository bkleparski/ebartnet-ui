'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { AgyChat } = require('../src/main/agy-chat');
const { WorkspaceProviders } = require('../src/main/workspace-providers');

function fakeCli(onCall) {
  const child = new EventEmitter();
  const calls = [];
  child.stdout = new PassThrough();
  child.stdin = new PassThrough();
  const send = value => child.stdout.write(JSON.stringify(value) + '\n');
  child.stdin.on('data', chunk => {
    const message = JSON.parse(chunk);
    calls.push(message);
    onCall(message, send);
  });
  return { child, calls, send };
}

function codexFixture() {
  return fakeCli((message, send) => {
    if (message.method === 'initialized') return;
    if (message.method === 'initialize') send({ id: message.id, result: { userAgent: 'fixture' } });
    else if (message.method === 'account/read') send({ id: message.id, result: { account: { type: 'chatgpt' } } });
    else if (message.method === 'model/list') {
      assert.equal(message.params.includeHidden, false);
      const result = message.params.cursor
        ? { data: [{ id: 'alternate', displayName: 'Alternate' }] }
        : { data: [{ id: 'default', model: 'codex-default', displayName: 'Default', isDefault: true,
          supportedReasoningEfforts: [
            { reasoningEffort: 'medium', description: 'Balanced' }, { reasoningEffort: 'high', description: 'Deep' }
          ],
          defaultReasoningEffort: 'medium' }], nextCursor: 'another' };
      send({ id: message.id, result });
    } else assert.fail('Discovery must not send a model turn.');
  });
}

test('discovery returns CLI-reported model names and auth status with no model turn', async () => {
  let agyInstalled = true;
  let invocations = 0;
  let agyLoggedIn = true;
  const registry = new WorkspaceProviders({
    version: 'test',
    resolve: id => id === 'agy' && !agyInstalled ? null : '/fixture/' + id,
    launchCodex: () => codexFixture().child,
    launchClaude: (id, args) => {
      assert.equal(id, 'claude');
      assert.ok(args.includes('--no-session-persistence'));
      assert.ok(!args.includes('--session-id'));
      return fakeCli((message, send) => {
        assert.equal(message.request.subtype, 'initialize');
        send({ type: 'control_response', response: {
          subtype: 'success', request_id: message.request_id,
          response: { models: [{ value: 'default', displayName: 'Domyślny' }, { value: 'opus', displayName: 'Opus' }] }
        } });
      }).child;
    },
    run: async (id, args) => {
      invocations++;
      if (args[0] === '--version') return { code: 0, output: 'fixture 1.2.3' };
      assert.deepEqual(args, ['models']);
      if (id === 'agy') {
        return agyLoggedIn
          ? { code: 0, output: 'neon-low\tNeon (Low)\nneon-high\tNeon (High)\n' }
          : { code: 1, output: '', errorOutput: 'Please sign in to view available models.' };
      }
      assert.equal(id, 'opencode');
      return { code: 0, output: 'google/gemini-4-neon\nanthropic/claude-sonnet-5-5\n' };
    }
  });
  assert.deepEqual(registry.localStatus('codex'), {
    id: 'codex', name: 'Codex', installed: true, version: null, status: undefined
  });
  assert.equal(invocations, 0);
  const result = await registry.list();
  assert.deepEqual(result.map(({ id, version, status, defaultModel }) => ({ id, version, status, defaultModel })), [
    { id: 'codex', version: '1.2.3', status: 'ready', defaultModel: 'codex-default' },
    { id: 'agy', version: '1.2.3', status: 'ready', defaultModel: null },
    { id: 'claude', version: '1.2.3', status: 'ready', defaultModel: 'default' },
    { id: 'opencode', version: '1.2.3', status: 'ready', defaultModel: null },
    { id: 'nvidia', version: null, status: 'api-key-required', defaultModel: null }
  ]);
  assert.deepEqual(result.map(provider => provider.models.map(model => model.name)), [
    ['Default', 'Alternate'], ['Neon (Low)', 'Neon (High)'], ['Domyślny', 'Opus'], ['google/gemini-4-neon', 'anthropic/claude-sonnet-5-5'], []
  ]);
  assert.deepEqual(result.map(provider => provider.id), ['codex', 'agy', 'claude', 'opencode', 'nvidia']);
  assert.deepEqual(result[0].models[0].efforts, [
    { id: 'medium', description: 'Balanced' }, { id: 'high', description: 'Deep' }
  ]);
  assert.equal(result[0].models[0].defaultEffort, 'medium');
  await registry.list();
  assert.equal(registry.localStatus('codex').version, '1.2.3');
  assert.equal(registry.localStatus('codex').status, 'ready');
  assert.equal(invocations, 6);
  agyLoggedIn = false;
  assert.deepEqual((await registry.list(true)).map(provider => provider.status), ['ready', 'login-required', 'ready', 'ready', 'api-key-required']);
  assert.equal(invocations, 12);
  agyInstalled = false;
  assert.equal(registry.localStatus('agy').status, 'missing');
  assert.equal((await registry.inspect('agy', true)).status, 'missing');
});

test('Antigravity routes model and image through ACP, requires one-time permissions, and interrupts the turn', async t => {
  const pending = new EventEmitter();
  const fixture = fakeCli((message, send) => {
    const sendResult = result => send({ jsonrpc: '2.0', id: message.id, result });
    switch (message.method) {
      case 'initialize':
        sendResult({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } });
        break;
      case 'session/new':
        assert.deepEqual(message.params, { cwd: '/fixture', mcpServers: [] });
        sendResult({ sessionId: 'session', models: { currentModelId: 'neon-high' } });
        break;
      case 'session/set_mode':
        assert.equal(message.params.modeId, 'plan');
        sendResult({});
        break;
      case 'session/set_model':
        assert.equal(message.params.modelId, 'neon-low');
        sendResult({});
        break;
      case 'session/prompt':
        pending.once('cancel', () => sendResult({ stopReason: 'cancelled' }));
        break;
      case 'session/cancel':
        pending.emit('cancel');
        break;
    }
  });
  const snapshots = new EventEmitter();
  const chat = new AgyChat({
    cwd: '/fixture', chatId: 'agy-test', model: 'neon-low', publish: value => snapshots.emit('snapshot', value),
    launch(id, args) {
      assert.equal(id, 'agy');
      assert(args.includes('--sandbox'));
      return fixture.child;
    }
  });
  t.after(() => chat.dispose());
  await chat.connect();
  chat.attach({ png: Buffer.from('fixture'), url: 'http://localhost/' });
  chat.submit('Synthetic', chat.snapshot().attachment.id);
  const prompt = fixture.calls.at(-1).params.prompt;
  assert.deepEqual(prompt[1], { type: 'image', mimeType: 'image/png', data: Buffer.from('fixture').toString('base64') });
  fixture.send({ jsonrpc: '2.0', method: 'session/update', params: {
    sessionId: 'session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fixture delta' } }
  } });
  const permission = (id, sessionId, toolCall) => fixture.send({
    jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId, toolCall, options: [
      { kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'once' },
      { kind: 'reject_once', optionId: 'deny' }
    ] }
  });
  permission('wrong', 'other-session', {});
  assert.deepEqual(fixture.calls.at(-1).result.outcome, { outcome: 'cancelled' });
  permission('prompt', 'session', { title: 'Run fixture', rawInput: { command: 'printf fixture' } });
  const [approval] = chat.snapshot().approvals;
  chat.decide(approval.key, true);
  assert.deepEqual(fixture.calls.at(-1).result.outcome, { outcome: 'selected', optionId: 'once' });
  permission('opaque', 'session', { title: 'Opaque fixture' });
  assert.throws(() => chat.decide(chat.snapshot().approvals[0].key, true), /nie można zatwierdzić/);
  chat.cancel();
  const [state] = await once(snapshots, 'snapshot');
  assert.equal(state.busy, false);
  assert.match(state.message, /zatrzymana/);
  assert.equal(state.rows.at(-1).text, 'Fixture delta');
  assert.equal(state.chatId, 'agy-test');
  assert.equal(state.model, 'neon-low');
});

test('Claude catalog distinguishes missing, signed out and signed in without sending a prompt', async () => {
  let installed = false;
  let signedIn = false;
  const registry = new WorkspaceProviders({
    resolve: () => installed ? '/fixture/claude' : null,
    run: async () => ({ code: 0, output: '2.1.358 (Claude Code)' }),
    launchClaude: () => fakeCli((message, send) => {
      assert.equal(message.request.subtype, 'initialize');
      send({ type: 'control_response', response: {
        subtype: 'success', request_id: message.request_id,
        response: { account: { tokenSource: signedIn ? 'oauth' : 'none' },
          models: [{ value: 'default', displayName: 'Domyślny' }] }
      } });
    }).child
  });
  assert.equal((await registry.inspect('claude')).status, 'missing');
  installed = true;
  assert.equal((await registry.inspect('claude', true)).status, 'login-required');
  signedIn = true;
  assert.equal((await registry.inspect('claude', true)).status, 'ready');
});

test('Claude routes text and the selected image through a sandboxed CLI transport', async t => {
  const { ClaudeChat } = require('../src/main/claude-chat');
  const sent = [];
  const chat = new ClaudeChat({ cwd: '/fixture', publish() {}, launch: (id, args) => {
    assert.equal(id, 'claude');
    assert.equal(args[args.indexOf('--tools') + 1], '');
    assert.ok(args.includes('--strict-mcp-config'));
    return fakeCli((message, send) => {
      if (message.type === 'user') {
        sent.push(message.message.content);
        send({ type: 'result', subtype: 'success', result: 'OK' });
      } else {
        send({ type: 'control_response', response: {
          subtype: 'success', request_id: message.request_id, response: { models: [] }
        } });
      }
    }).child;
  } });
  t.after(() => chat.dispose());
  await chat.connect();
  chat.attach({ kind: 'image', data: Buffer.from('fixture'), mimeType: 'image/bmp' });
  assert.throws(() => chat.submit('test', chat.attachment.id), /PNG/);
  assert.equal(sent.length, 0);
  chat.attach({ kind: 'image', data: Buffer.from('fixture'), mimeType: 'image/jpeg' });
  chat.submit('test', chat.attachment.id);
  assert.equal(sent[0][0].text, 'test');
  assert.equal(sent[0][1].source.media_type, 'image/jpeg');
  assert.equal(sent[0][1].source.data, Buffer.from('fixture').toString('base64'));
  assert.equal(chat.snapshot().providerId, 'claude');
});
