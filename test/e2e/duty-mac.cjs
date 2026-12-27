'use strict';

// node test/e2e/duty-mac.cjs <mode> (one clean profile per process).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const packaged = process.argv[2].startsWith('package');
const locked = process.argv[2] === 'package-locked';
const mode = locked ? 'normal' : process.argv[2].replace(/^package/, 'normal');
assert.ok(['keys', 'normal-keys', 'isolation', 'combined', 'ui', 'cutoff', 'shutdown', 'cleanup', 'normal', 'normal-shutdown', 'normal-cleanup',
  'normal-hang-cutoff','normal-hang-cleanup','normal-mixed'].includes(mode));
const normal = mode.startsWith('normal');
const entry = mode === 'isolation' ? 'test/e2e/duty-isolation.cjs'
  : normal ? '.' : require('../../scripts/test-build').createTestBuild(true);
if (mode.endsWith('keys')) {
  execFileSync('/usr/bin/clang++', ['-std=c++17','-bundle','-undefined','dynamic_lookup','-framework','AppKit',
    '-I/opt/homebrew/include/node','test/add-keys.mm','-o','test/add-keys.node'], { cwd: root });
}
if (mode === 'ui') {
  execFileSync('/usr/bin/clang++', ['-std=c++17', '-bundle', '-undefined', 'dynamic_lookup', '-framework', 'AppKit',
    '-I/opt/homebrew/include/node', 'test/native-check.mm', '-o', 'test/native-check.node'], { cwd: root });
}
const home = fs.mkdtempSync('/tmp/eb-duty-0514-');
try {
  for (const dir of ['profile', 'appData']) fs.mkdirSync(path.join(home, dir));
  const stage = path.join(home, 'app');
  let executable = require('electron');
  if (normal) {
    // Keep package.json and src (including main.js) byte-identical. Install the
    // offline test doubles when main first imports the temporary PTY module.
    for (const file of ['src', 'package.json', 'test/e2e/duty-normal.cjs', 'test/e2e/duty-isolation.cjs',
      'evidence/combined.cjs', 'test/e2e/workspace-add-keys.cjs', 'node_modules/@xterm', 'node_modules/systeminformation', 'node_modules/ws',
      'node_modules/eb-macos-quit-hold/package.json', 'node_modules/eb-macos-quit-hold/build/Release/quit_hold.node']) {
      fs.cpSync(path.join(root, file), path.join(stage, file), { recursive: true });
    }
    if (mode.endsWith('keys')) fs.copyFileSync(path.join(root,'test/add-keys.node'),path.join(stage,'test/add-keys.node'));
    const pty = path.join(stage, 'node_modules/node-pty');
    fs.writeFileSync(path.join(stage, 'test/e2e/case.json'), JSON.stringify({ mode, packaged, locked }));
    fs.mkdirSync(pty);
    fs.writeFileSync(path.join(pty, 'index.js'), "module.exports = require('../../test/e2e/duty-normal.cjs');\n");
    if (packaged) {
      for (const file of ['src/main/e2e', 'src/main/stage2/offline.cjs']) {
        fs.rmSync(path.join(stage, file), { recursive: true, force: true });
      }
      const bundle = path.join(home, 'DutyTest.app');
      execFileSync('/bin/cp', ['-cR', path.resolve(executable, '../../..'), bundle]);
      const archive = path.join(bundle, 'Contents/Resources/app.asar');
      execFileSync(path.join(root, 'node_modules/.bin/asar'), ['pack', stage, archive, '--unpack', '*.node']);
      const plist = path.join(bundle, 'Contents/Info.plist');
      for (const [key, value] of Object.entries({
        CFBundleExecutable: 'DutyTest', CFBundleName: 'DutyTest', CFBundleIdentifier: 'local.ebartnet.duty-test',
        CFBundleVersion: require('../../package.json').build.mac.bundleVersion
      })) execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, plist]);
      executable = path.join(bundle, 'Contents/MacOS/DutyTest');
      fs.renameSync(path.join(bundle, 'Contents/MacOS/Electron'), executable);
    }
  }
  const child = spawnSync(executable, [
    '--use-mock-keychain',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--disable-breakpad', '--disable-logging', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--user-data-dir=' + path.join(home, 'profile'), ...(packaged ? [] : [entry])
  ], {
    cwd: normal ? stage : root, timeout: 100000, encoding: 'utf8', env: {
      PATH: '/usr/bin:/bin', HOME: home, CFFIXED_USER_HOME: home, TMPDIR: home + '/',
      ...(!normal && { DUTY_TEST_MODE: mode, EB_DUTY_ISOLATED: '1' }),
      ...(locked && {
        EB_DUTY_ISOLATED: '1', DUTY_TEST_MODE: 'ui', EDEX_SMOKE_TEST: '1', EDEX_VISUAL_TEST: '1',
        EDEX_FORCE_OFFLINE_TEST: '1', EDEX_PANES_TEST: '1', EDEX_FILES_TEST: '1', EDEX_SHORTCUTS_TEST: '1',
        EDEX_STORAGE_TEST: 'verify', EDEX_STORAGE_TEST_DIR: path.join(home, 'forbidden'),
        EDEX_WORKSPACE_TOOLS_TEST: '1', EDEX_WORKSPACES_TEST: '1', EDEX_VISUAL_WIDTH: '1011', EDEX_VISUAL_HEIGHT: '677'
      })
    }
  });
  process.stdout.write(child.stdout || '');
  process.stderr.write(child.stderr || '');
  if (child.error) throw child.error;
  const expected = ['cutoff', 'shutdown', 'normal-shutdown', 'normal-hang-cutoff', 'normal-mixed'].includes(mode) ? 1 : 0;
  console.log('Electron exit', child.status, 'expected', expected);
  assert.equal(child.status, expected);
  if (expected || mode.endsWith('cleanup')) {
    assert.ok(child.stdout.includes('PASS pinned TLS certificate accepted'));
    assert.ok(!child.stderr.includes('FIXTURE_FAILED'));
    assert.ok(child.stdout.includes('INJECTED ' + mode));
    assert.ok(child.stderr.includes(expected ? 'DUTY_CUTOFF' : 'DUTY_CLEANUP'));
  }
  if (normal) assert.ok(child.stdout.includes('NORMAL QUIT'));
  if (normal) assert.ok(child.stdout.includes('PASS features before ready'));
  if (packaged) assert.ok(child.stdout.includes('PASS app.asar'));
  if (locked) {
    assert.equal(fs.existsSync(path.join(home, 'forbidden')), false);
    assert.ok(child.stdout.includes('PASS release ignores test environment'));
  }
  if (mode === 'normal') assert.ok(child.stdout.includes('PASS normal terminal'));
  if (mode === 'normal') assert.ok(child.stdout.includes('PASS workspace browser'));
  if (mode === 'ui') assert.ok(child.stdout.includes('PASS real renderer'));
  if (mode === 'isolation') assert.ok(child.stdout.includes('PASS: Dyżur isolated Electron session'));
  if (['combined', 'normal'].includes(mode)) assert.ok(child.stdout.includes('PASS 8/8'));
  if(mode.endsWith('keys')) assert.ok(child.stdout.includes('PASS 12/12 add shortcuts'));
  console.log('PASS mode', process.argv[2]);
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
