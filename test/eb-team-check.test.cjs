'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { runCheck } = require('../resources/bin/eb-team-check.cjs');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-team-check-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

async function waitForFile(filePath, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8').trim();
      if (content) return content;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

test('rejects invalid input options', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'not-a-dir.txt');
    fs.writeFileSync(filePath, 'x');

    await assert.rejects(() => runCheck(), /Invalid options/);
    await assert.rejects(() => runCheck(null), /Invalid options/);
    await assert.rejects(() => runCheck({ cwd: '', argv: [process.execPath] }), /Invalid cwd/);
    await assert.rejects(
      () => runCheck({ cwd: path.join(dir, 'missing'), argv: [process.execPath] }),
      /Invalid cwd/
    );
    await assert.rejects(() => runCheck({ cwd: filePath, argv: [process.execPath] }), /Invalid cwd/);
    await assert.rejects(() => runCheck({ cwd: dir, argv: [] }), /Invalid argv/);
    await assert.rejects(() => runCheck({ cwd: dir, argv: 'node' }), /Invalid argv/);
    await assert.rejects(() => runCheck({ cwd: dir, argv: [process.execPath, ''] }), /Invalid argv\[1\]/);
    await assert.rejects(() => runCheck({ cwd: dir, argv: ['   '] }), /Invalid argv\[0\]/);
    await assert.rejects(
      () => runCheck({ cwd: dir, argv: [process.execPath, '-e', '1'], timeoutMs: 0 }),
      /Invalid timeoutMs/
    );
    await assert.rejects(
      () => runCheck({ cwd: dir, argv: [process.execPath, '-e', '1'], timeoutMs: -5 }),
      /Invalid timeoutMs/
    );
    await assert.rejects(
      () => runCheck({ cwd: dir, argv: [process.execPath, '-e', '1'], signal: {} }),
      /Invalid signal/
    );

    const ac = new AbortController();
    ac.abort();
    const marker = path.join(dir, 'should-not-exist');
    await assert.rejects(
      () =>
        runCheck({
          cwd: dir,
          argv: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, '1')`],
          signal: ac.signal
        }),
      /aborted/i
    );
    assert.equal(fs.existsSync(marker), false);
  });
});

test('rejects on spawn error for missing executable', async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(
      () => runCheck({ cwd: dir, argv: [path.join(dir, 'no-such-binary')] }),
      /Failed to spawn check/
    );
  });
});

test('runs program without shell and returns ok/code/output on success and failure', async () => {
  await withTempDir(async (dir) => {
    const literalArg = '$(echo injected); `whoami` | cat';
    const okRes = await runCheck({
      cwd: dir,
      argv: [
        process.execPath,
        '-e',
        'console.log(process.cwd()); console.log(process.argv[1]);',
        literalArg
      ]
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.code, 0);
    assert.equal(okRes.output, `${fs.realpathSync(dir)}\n${literalArg}\n`);

    const failRes = await runCheck({
      cwd: dir,
      argv: [
        process.execPath,
        '-e',
        'process.stdout.write("out-line\\n"); process.stderr.write("err-line\\n"); process.exit(7);'
      ]
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.code, 7);
    assert.match(failRes.output, /out-line/);
    assert.match(failRes.output, /err-line/);
  });
});

test('strips control codes and keeps only the last 4k characters of combined output', async () => {
  await withTempDir(async (dir) => {
    const ansiRes = await runCheck({
      cwd: dir,
      argv: [
        process.execPath,
        '-e',
        'process.stdout.write("\\x1b[31mRED\\x1b[0m\\x1b]0;title\\x07\\r\\n\\tok\\x00\\x07\\x08\\x7f\\u009bend");'
      ]
    });
    assert.equal(ansiRes.ok, true);
    assert.equal(ansiRes.output, 'RED\n\tokend');

    const longRes = await runCheck({
      cwd: dir,
      argv: [
        process.execPath,
        '-e',
        'process.stdout.write("A".repeat(6000)); process.stderr.write("B".repeat(2000) + "TAIL_MARKER");'
      ]
    });
    assert.equal(longRes.ok, true);
    assert.equal(longRes.output.length, 4096);
    assert.equal(longRes.output.endsWith('B'.repeat(2000) + 'TAIL_MARKER'), true);
    assert.equal(longRes.output.startsWith('A'), true);
  });
});

test('isolates environment, filters relative PATH entries, and cleans temporary HOME/TMPDIR', async () => {
  await withTempDir(async (dir) => {
    const prevSecret = process.env.EB_TEST_SECRET_KEY;
    const prevLang = process.env.LANG;
    const prevPath = process.env.PATH;

    process.env.EB_TEST_SECRET_KEY = 'super-secret-value';
    process.env.LANG = 'en_US.UTF-8';
    process.env.PATH = `.:./rel:../up:/usr/../bin::${prevPath || '/usr/bin:/bin'}`;

    try {
      const script = [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const homeEntries = fs.readdirSync(process.env.HOME);',
        'const tmpEntries = fs.readdirSync(process.env.TMPDIR);',
        'fs.writeFileSync(path.join(process.env.HOME, "junk"), "1");',
        'fs.writeFileSync(path.join(process.env.TMPDIR, "junk"), "1");',
        'console.log(JSON.stringify({ env: process.env, homeEntries, tmpEntries }));'
      ].join(' ');

      const res = await runCheck({ cwd: dir, argv: [process.execPath, '-e', script] });
      assert.equal(res.ok, true);

      const data = JSON.parse(res.output);
      assert.equal(data.env.EB_TEST_SECRET_KEY, undefined);
      assert.equal(data.env.CI, '1');
      assert.equal(data.env.GIT_TERMINAL_PROMPT, '0');
      assert.equal(data.env.LANG, 'en_US.UTF-8');

      const pathParts = data.env.PATH.split(path.delimiter);
      assert.ok(pathParts.length > 0);
      for (const part of pathParts) {
        assert.equal(path.isAbsolute(part), true);
        assert.equal(part.split(path.sep).includes('.'), false);
        assert.equal(part.split(path.sep).includes('..'), false);
      }

      assert.deepEqual(data.homeEntries, []);
      assert.deepEqual(data.tmpEntries, []);
      assert.notEqual(data.env.HOME, os.homedir());
      assert.notEqual(data.env.TMPDIR, os.tmpdir());

      assert.equal(fs.existsSync(data.env.HOME), false);
      assert.equal(fs.existsSync(data.env.TMPDIR), false);
      assert.equal(fs.existsSync(path.dirname(data.env.HOME)), false);
    } finally {
      if (prevSecret === undefined) delete process.env.EB_TEST_SECRET_KEY;
      else process.env.EB_TEST_SECRET_KEY = prevSecret;
      if (prevLang === undefined) delete process.env.LANG;
      else process.env.LANG = prevLang;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });
});

test('aborts process group including descendants and cleans temp dirs', async () => {
  await withTempDir(async (dir) => {
    const pidFile = path.join(dir, 'pids.json');
    const script = [
      'const fs = require("node:fs");',
      'const { spawn } = require("node:child_process");',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parent: process.pid, child: child.pid, home: process.env.HOME }));`,
      'setInterval(() => {}, 1000);'
    ].join(' ');

    const ac = new AbortController();
    const runPromise = runCheck({
      cwd: dir,
      argv: [process.execPath, '-e', script],
      signal: ac.signal,
      timeoutMs: 10000
    });

    const info = JSON.parse(await waitForFile(pidFile));
    assert.equal(isAlive(info.child), true);

    ac.abort();
    await assert.rejects(() => runPromise, /aborted/i);

    assert.equal(isAlive(info.parent), false);
    assert.equal(isAlive(info.child), false);
    assert.equal(fs.existsSync(info.home), false);
  });
});

test('times out and kills entire process group including SIGTERM-ignoring descendants', async () => {
  await withTempDir(async (dir) => {
    const pidFile = path.join(dir, 'pids.json');
    const childCode = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);';
    const script = [
      'const fs = require("node:fs");',
      'const { spawn } = require("node:child_process");',
      'process.on("SIGTERM", () => {});',
      `const child = spawn(process.execPath, ["-e", ${JSON.stringify(childCode)}], { stdio: "ignore" });`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parent: process.pid, child: child.pid, home: process.env.HOME }));`,
      'setInterval(() => {}, 1000);'
    ].join(' ');

    const runPromise = runCheck({
      cwd: dir,
      argv: [process.execPath, '-e', script],
      timeoutMs: 300
    });

    const info = JSON.parse(await waitForFile(pidFile));
    await assert.rejects(() => runPromise, /timed out/i);

    assert.equal(isAlive(info.parent), false);
    assert.equal(isAlive(info.child), false);
    assert.equal(fs.existsSync(info.home), false);
  });
});
