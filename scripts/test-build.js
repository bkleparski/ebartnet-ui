'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');

function addIsolatedPreload(dir) {
  fs.appendFileSync(path.join(dir, 'src/preload.js'), `
localStorage.setItem('ebartnet-ui.skipBoot', '1');
ipcRenderer.send('duty:preload-ready');
ipcRenderer.on('offline:openbot', () => {
  const panel = document.getElementById('workspaceOpenBotView');
  if (panel) panel.textContent = 'OpenBot · offline';
});
`);
}

function createTestBuild(isolated = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-test-build-'));
  process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of ['src', 'package.json']) {
    fs.cpSync(path.join(root, file), path.join(dir, file), { recursive: true });
  }
  for (const file of ['node_modules', 'resources', 'evidence', 'test', 'check.cjs']) {
    if (!fs.existsSync(path.join(root, file))) continue;
    fs.symlinkSync(path.join(root, file), path.join(dir, file));
  }
  fs.writeFileSync(path.join(dir, 'src/main/stage2/build-mode.cjs'),
    "if (require('electron').app.isPackaged) throw Error('Test tree cannot be packaged');\n" +
    'module.exports = { tests: process.env, preview: false };\n');
  if (isolated) addIsolatedPreload(dir);
  return dir;
}

if (require.main === module) {
  const result = spawnSync(require('electron'), [...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []), createTestBuild()], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
module.exports = { createTestBuild, addIsolatedPreload };
