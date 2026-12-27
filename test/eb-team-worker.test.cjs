'use strict';
// Only fake CLIs: no real model is started, no user config or credentials are read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');

const { runWorker, availableProviders } = require('../resources/bin/eb-team-worker.cjs');

const FAKE_CLI = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE || 'ok';
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('error', () => {});
process.stdin.on('end', main);

function answer(text) {
  if (name === 'claude') {
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text }) + '\\n');
  } else if (name === 'codex') {
    process.stdout.write('codex progress log line\\n');
    fs.writeFileSync(args[args.indexOf('-o') + 1], text);
  } else {
    process.stdout.write('\\x1b[32m' + text + '\\x1b[0m\\n');
  }
}

function main() {
  fs.writeFileSync(process.env.FAKE_RECORD, JSON.stringify({
    name, args, stdin, cwd: process.cwd(), envKeys: Object.keys(process.env)
  }));
  process.stderr.write('SECRET-STDERR-LOG token=abc\\n');
  if (mode === 'ok') return answer(name.toUpperCase() + ' ANSWER');
  if (mode === 'long') return answer('y'.repeat(500));
  if (mode === 'empty') return answer('   ');
  if (mode === 'fail') process.exit(3);
  if (mode === 'claude-error') {
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }) + '\\n');
    process.exit(1);
  }
  if (mode === 'big') {
    process.stdout.write('x'.repeat(Number(process.env.FAKE_BIG)));
    return;
  }
  if (mode === 'hang' || mode === 'stubborn') {
    if (mode === 'stubborn') process.on('SIGTERM', () => {});
    const grandchild = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'], { stdio: 'ignore' });
    fs.writeFileSync(process.env.FAKE_PIDS, JSON.stringify([process.pid, grandchild.pid]));
    setInterval(() => {}, 1000);
  }
}
`;

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeBin(t, names) {
  const dir = tempDir(t, 'eb-team-worker-bin-');
  for (const name of names) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, FAKE_CLI);
    fs.chmodSync(file, 0o755);
  }
  return dir;
}

function setup(t, names = ['agy', 'claude', 'codex'], extraEnv = {}) {
  const bin = fakeBin(t, names);
  const work = tempDir(t, 'eb-team-worker-cwd-');
  const home = tempDir(t, 'eb-team-worker-home-');
  const record = path.join(work, '..', `${path.basename(work)}.record.json`);
  const pids = path.join(work, '..', `${path.basename(work)}.pids.json`);
  t.after(() => fs.rmSync(record, { force: true }));
  t.after(() => fs.rmSync(pids, { force: true }));
  const env = {
    PATH: bin,
    HOME: home,
    FAKE_RECORD: record,
    FAKE_PIDS: pids,
    EDEX_AI_TOKEN: 'bridge-token',
    EDEX_AI_SOCKET: '/tmp/fake.sock',
    EDEX_BROWSER_SESSION: 'session',
    EB_HERDR_HANDOFF_TOKEN: 'handoff',
    EBARTNET_UI_CWD: work,
    ELECTRON_RUN_AS_NODE: '1',
    KEEP_ME: 'yes',
    ...extraEnv
  };
  const run = (options) => runWorker({ cwd: work, env, standardDirs: [], ...options });
  const readRecord = () => JSON.parse(fs.readFileSync(record, 'utf8'));
  const readPids = () => JSON.parse(fs.readFileSync(pids, 'utf8'));
  return { bin, work, home, env, run, readRecord, readPids, pids };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function waitFor(check, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (check()) return true;
    await delay(50);
  }
  return check();
}

const DANGEROUS = [/dangerously/i, /approve-for-me/, /bypassPermissions/, /acceptEdits/, /accept-edits/,
  /^auto$/, /workspace-write/, /danger-full-access/, /auto[-_]review/, /^--yolo$/];

function assertSafeArgs(args) {
  for (const arg of args) {
    for (const pattern of DANGEROUS) assert.doesNotMatch(arg, pattern, `niebezpieczny argument: ${arg}`);
  }
}

test('availableProviders lists only executable CLIs from PATH', (t) => {
  const bin = fakeBin(t, ['agy', 'codex']);
  fs.mkdirSync(path.join(bin, 'claude'));
  const other = tempDir(t, 'eb-team-worker-other-');
  fs.writeFileSync(path.join(other, 'claude'), 'not executable');
  fs.chmodSync(path.join(other, 'claude'), 0o644);
  const result = availableProviders({ env: { PATH: `${bin}${path.delimiter}${other}` }, standardDirs: [] });
  assert.deepEqual(result, ['agy', 'codex']);
});

test('availableProviders also searches standard directories', (t) => {
  const bin = fakeBin(t, ['claude']);
  assert.deepEqual(availableProviders({ env: { PATH: '' }, standardDirs: [bin] }), ['claude']);
  assert.deepEqual(availableProviders({ env: { PATH: '' }, standardDirs: [] }), []);
});

test('claude runs read-only with Read/Glob/Grep, strict MCP and no persistence', async (t) => {
  const ctx = setup(t);
  const answer = await ctx.run({ provider: 'claude', task: 'Przeanalizuj moduł X' });
  assert.equal(answer, 'CLAUDE ANSWER');
  const record = ctx.readRecord();
  assert.equal(fs.realpathSync(record.cwd), fs.realpathSync(ctx.work));
  assert.equal(record.args[0], '-p');
  assert.equal(record.args[record.args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.equal(record.args[record.args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(record.args[record.args.indexOf('--effort') + 1], 'low');
  for (const flag of ['--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands']) {
    assert.ok(record.args.includes(flag), flag);
  }
  assert.ok(!record.args.includes('--model'), 'model domyślny użytkownika');
  assert.ok(!record.args.includes('--mcp-config'));
  assert.ok(!record.args.some((arg) => arg.includes('Przeanalizuj')), 'prompt tylko przez stdin');
  assertSafeArgs(record.args);
  assert.match(record.stdin, /Przeanalizuj moduł X/);
  assert.match(record.stdin, /tylko do odczytu/);
  assert.match(record.stdin, /Nie deleguj dalej/);
});

test('agy runs in plan mode with low effort and strips ANSI and stderr', async (t) => {
  const ctx = setup(t);
  const answer = await ctx.run({ provider: 'agy', task: 'Zaplanuj refaktor' });
  assert.equal(answer, 'AGY ANSWER');
  const { args } = ctx.readRecord();
  assert.equal(args[args.indexOf('--mode') + 1], 'plan');
  assert.equal(args[args.indexOf('--effort') + 1], 'low');
  const prompt = args[args.indexOf('--print') + 1];
  assert.match(prompt, /Zaplanuj refaktor/);
  assert.match(prompt, /Nie deleguj dalej/);
  assert.ok(!prompt.startsWith('-'));
  assert.ok(!args.includes('--model'));
  assert.ok(!args.includes('--ignore-rules'));
  assertSafeArgs(args);
});

test('codex exec is read-only, ephemeral and returns only the last message', async (t) => {
  const ctx = setup(t);
  const answer = await ctx.run({ provider: 'codex', task: 'Oceń architekturę' });
  assert.equal(answer, 'CODEX ANSWER');
  const { args, stdin } = ctx.readRecord();
  assert.equal(args[0], 'exec');
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(args[args.indexOf('--effort') + 1], 'low');
  assert.equal(fs.realpathSync(args[args.indexOf('-C') + 1]), fs.realpathSync(ctx.work));
  for (const flag of ['--ephemeral', '--no-subagents', '-o']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.length - 1], '-');
  assert.ok(!args.some((arg) => arg.includes('eb_team')), 'bez definicji eb_team nie ma nadpisania');
  assert.ok(!args.includes('--model'));
  assert.ok(!args.includes('--ignore-rules'));
  assertSafeArgs(args);
  assert.match(stdin, /Oceń architekturę/);
});

test('codex disables an eb_team MCP server defined in the user config', async (t) => {
  const codexHome = tempDir(t, 'eb-team-worker-codex-');
  fs.writeFileSync(path.join(codexHome, 'config.toml'), '[mcp_servers.eb_team]\ncommand = "eb-team"\n');
  const ctx = setup(t, ['codex'], { CODEX_HOME: codexHome });
  await ctx.run({ provider: 'codex', task: 'Analiza' });
  const { args } = ctx.readRecord();
  assert.equal(args[args.indexOf('mcp_servers.eb_team.enabled=false') - 1], '-c');
});

test('child environment drops app session and bridge variables', async (t) => {
  const ctx = setup(t);
  await ctx.run({ provider: 'agy', task: 'Analiza' });
  const { envKeys } = ctx.readRecord();
  for (const key of ['EDEX_AI_TOKEN', 'EDEX_AI_SOCKET', 'EDEX_BROWSER_SESSION', 'EB_HERDR_HANDOFF_TOKEN', 'EBARTNET_UI_CWD', 'ELECTRON_RUN_AS_NODE']) {
    assert.ok(!envKeys.includes(key), key);
  }
  assert.ok(envKeys.includes('KEEP_ME'));
  assert.ok(envKeys.includes('PATH'));
});

test('input validation errors are concise', async (t) => {
  const ctx = setup(t, ['agy']);
  await assert.rejects(ctx.run({ provider: 'gpt', task: 'x' }), /nieznany provider/);
  await assert.rejects(ctx.run({ provider: 'agy', task: '   ' }), /puste zadanie/);
  await assert.rejects(ctx.run({ provider: 'agy', task: 'x'.repeat(100001) }), /przekracza/);
  await assert.rejects(ctx.run({ provider: 'claude', task: 'x' }), { code: 'ENOENT', message: /brak CLI claude/ });
  await assert.rejects(ctx.run({ provider: 'agy', task: 'x', cwd: path.join(ctx.work, 'missing') }), /katalog roboczy/);
});

test('provider failures never leak stderr', async (t) => {
  for (const provider of ['agy', 'claude', 'codex']) {
    const ctx = setup(t, [provider], { FAKE_MODE: 'fail' });
    await assert.rejects(ctx.run({ provider, task: 'x' }), (error) => {
      assert.match(error.message, /zakończono kodem 3/);
      assert.doesNotMatch(error.message, /SECRET|token=/);
      return true;
    });
  }
});

test('claude error result is reported in one short line', async (t) => {
  const ctx = setup(t, ['claude'], { FAKE_MODE: 'claude-error' });
  await assert.rejects(ctx.run({ provider: 'claude', task: 'x' }), /zakończono błędem: Not logged in/);
});

test('empty answers are rejected', async (t) => {
  for (const provider of ['agy', 'claude', 'codex']) {
    const ctx = setup(t, [provider], { FAKE_MODE: 'empty' });
    await assert.rejects(ctx.run({ provider, task: 'x' }), { code: 'EEMPTY' });
  }
});

test('long answers are truncated to the response limit', async (t) => {
  const ctx = setup(t, ['agy'], { FAKE_MODE: 'long' });
  const answer = await ctx.run({ provider: 'agy', task: 'x', maxResponseChars: 100 });
  assert.ok(answer.startsWith('y'.repeat(100)));
  assert.match(answer, /obcięta do 100 znaków/);
});

test('oversized raw output stops the child', async (t) => {
  const ctx = setup(t, ['agy'], { FAKE_MODE: 'big', FAKE_BIG: '200000' });
  await assert.rejects(ctx.run({ provider: 'agy', task: 'x', maxOutputBytes: 1000 }), { code: 'E2BIG' });
});

test('timeout kills the child and its descendants', async (t) => {
  const ctx = setup(t, ['agy'], { FAKE_MODE: 'stubborn' });
  await assert.rejects(ctx.run({ provider: 'agy', task: 'x', timeoutMs: 1000 }), { code: 'ETIMEDOUT' });
  const pids = ctx.readPids();
  assert.ok(await waitFor(() => pids.every((pid) => !isAlive(pid))), 'procesy potomne nadal żyją');
});

test('AbortSignal cancels the run and kills descendants', async (t) => {
  const ctx = setup(t, ['codex'], { FAKE_MODE: 'hang' });
  const controller = new AbortController();
  const pending = ctx.run({ provider: 'codex', task: 'x', signal: controller.signal });
  assert.ok(await waitFor(() => fs.existsSync(ctx.pids)), 'atrapa nie wystartowała');
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError', code: 'ABORT_ERR' });
  const pids = ctx.readPids();
  assert.ok(await waitFor(() => pids.every((pid) => !isAlive(pid))), 'procesy potomne nadal żyją');
});

test('an already aborted signal never starts the CLI', async (t) => {
  const ctx = setup(t, ['agy']);
  await assert.rejects(ctx.run({ provider: 'agy', task: 'x', signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.ok(!fs.existsSync(path.join(ctx.work, '..', `${path.basename(ctx.work)}.record.json`)));
});
