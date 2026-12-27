'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const DEFAULT_TIMEOUT_MS = 180000;
const MAX_TIMEOUT_MS = 2147483647;
const MAX_OUTPUT_CHARS = 4096;
const KILL_GRACE_MS = 250;
const FORCE_CLOSE_MS = 1000;
const MAX_PENDING_ESC = 256;
const DEFAULT_PATH = '/usr/bin:/bin';

const LOCALE_KEYS = [
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'LC_COLLATE',
  'LC_NUMERIC',
  'LC_TIME',
  'LC_MONETARY'
];

const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const INCOMPLETE_ESC_RE = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?)?$/;
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

function validateOptions(options) {
  if (!options || typeof options !== 'object') {
    throw new Error('Invalid options: expected an object');
  }
  const { cwd, argv, signal, timeoutMs = DEFAULT_TIMEOUT_MS } = options;

  if (typeof cwd !== 'string' || cwd.trim().length === 0 || cwd.includes('\0')) {
    throw new Error('Invalid cwd: expected a non-empty directory path');
  }
  let stat;
  try {
    stat = fs.statSync(cwd);
  } catch (err) {
    throw new Error(`Invalid cwd: ${err.code || err.message}`, {cause:err});
  }
  if (!stat.isDirectory()) {
    throw new Error('Invalid cwd: path is not a directory');
  }

  if (!Array.isArray(argv) || argv.length === 0) {
    throw new Error('Invalid argv: expected a non-empty array of strings');
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string' || arg.length === 0 || arg.includes('\0')) {
      throw new Error(`Invalid argv[${i}]: expected a non-empty string`);
    }
  }
  if (argv[0].trim().length === 0) {
    throw new Error('Invalid argv[0]: expected a program name');
  }

  if (
    typeof timeoutMs !== 'number' ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new Error('Invalid timeoutMs: expected a positive finite number');
  }

  if (signal !== undefined && signal !== null) {
    if (
      typeof signal !== 'object' ||
      typeof signal.aborted !== 'boolean' ||
      typeof signal.addEventListener !== 'function'
    ) {
      throw new Error('Invalid signal: expected an AbortSignal');
    }
  }

  return { cwd, argv: argv.slice(), signal: signal || null, timeoutMs };
}

function sanitizePath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    return DEFAULT_PATH;
  }
  const seen = new Set();
  const safe = [];
  for (const entry of rawPath.split(path.delimiter)) {
    if (!entry || entry.includes('\0') || !path.isAbsolute(entry)) continue;
    const segments = entry.split(path.sep);
    if (segments.includes('.') || segments.includes('..')) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    safe.push(entry);
  }
  return safe.length > 0 ? safe.join(path.delimiter) : DEFAULT_PATH;
}

function buildSafeEnv(sourceEnv, homeDir, tmpDir) {
  const env = {
    PATH: sanitizePath(sourceEnv.PATH),
    HOME: homeDir,
    TMPDIR: tmpDir,
    CI: '1',
    GIT_TERMINAL_PROMPT: '0'
  };
  for (const key of LOCALE_KEYS) {
    const value = sourceEnv[key];
    if (typeof value === 'string' && value.length > 0 && !value.includes('\0')) {
      env[key] = value;
    }
  }
  return env;
}

function stripControlChars(text) {
  return text.replace(ANSI_RE, '').replace(/\r\n/g, '\n').replace(CONTROL_RE, '');
}

function createOutputCollector(maxChars) {
  let output = '';

  function append(text) {
    if (!text) return;
    const clean = stripControlChars(text);
    if (!clean) return;
    output += clean;
    if (output.length > maxChars) {
      output = output.slice(-maxChars);
    }
  }

  function attach(stream) {
    if (!stream) return;
    const decoder = new StringDecoder('utf8');
    let pendingEsc = '';

    stream.on('data', (chunk) => {
      let text = pendingEsc + decoder.write(chunk);
      pendingEsc = '';
      const match = INCOMPLETE_ESC_RE.exec(text);
      if (match && match[0].length <= MAX_PENDING_ESC) {
        pendingEsc = match[0];
        text = text.slice(0, match.index);
      }
      append(text);
    });

    stream.on('end', () => {
      const tail = pendingEsc + decoder.end();
      pendingEsc = '';
      append(tail);
    });
  }

  return {
    attach,
    value: () => output
  };
}

function killProcessGroup(pid, sig) {
  if (!pid) return;
  try {
    process.kill(-pid, sig);
  } catch (err) {
    if (err && err.code !== 'ESRCH') {
      try {
        process.kill(pid, sig);
      } catch {
        // Process already exited.
      }
    }
  }
}

async function runCheck(options) {
  const { cwd, argv, signal, timeoutMs } = validateOptions(options);
  if (signal && signal.aborted) {
    throw new Error('Check aborted');
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-team-check-'));
  const homeDir = path.join(tempRoot, 'home');
  const tmpDir = path.join(tempRoot, 'tmp');
  fs.mkdirSync(homeDir, { mode: 0o700 });
  fs.mkdirSync(tmpDir, { mode: 0o700 });

  const env = buildSafeEnv(process.env, homeDir, tmpDir);

  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let terminationError = null;
      let timeoutTimer = null;
      let killTimer = null;
      let forceCloseTimer = null;

      let command = argv;
      if (process.platform === 'darwin' && options.restrictWrites) {
        const profile = [
          '(version 1)', '(allow default)', '(deny network*)',
          '(deny file-write*)',
          '(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/osascript") (literal "/bin/launchctl"))',
          ...['.ssh','.aws','.config','.secrets','.gnupg','.codex','.claude','.gemini','Library/Keychains']
            .map(d=>'(deny file-read* (subpath (string-append (param "USERHOME") "/'+d+'")))'),
          '(allow file-write* (subpath (param "PROJECT")) (subpath (param "SCRATCH")) (literal "/dev/null"))'
        ].join('\n');
        command = ['/usr/bin/sandbox-exec', '-D', 'USERHOME='+fs.realpathSync(os.homedir()), '-D', 'PROJECT='+fs.realpathSync(cwd),
          '-D', 'SCRATCH='+fs.realpathSync(tempRoot), '-p', profile, ...argv];
      }
      const child = spawn(command[0], command.slice(1), {
        cwd,
        env,
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      const collector = createOutputCollector(MAX_OUTPUT_CHARS);
      collector.attach(child.stdout);
      collector.attach(child.stderr);

      function cleanupListeners() {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        if (forceCloseTimer) clearTimeout(forceCloseTimer);
        if (signal) signal.removeEventListener('abort', onAbort);
      }

      function settle(err, result) {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (err) {
          reject(err);
        } else {
          resolve(result);
        }
      }

      function terminate(err) {
        if (settled || terminationError) return;
        terminationError = err;
        killProcessGroup(child.pid, 'SIGTERM');
        killTimer = setTimeout(() => {
          killProcessGroup(child.pid, 'SIGKILL');
          forceCloseTimer = setTimeout(() => {
            if (child.stdout) child.stdout.destroy();
            if (child.stderr) child.stderr.destroy();
            settle(terminationError);
          }, FORCE_CLOSE_MS);
          forceCloseTimer.unref();
        }, KILL_GRACE_MS);
        killTimer.unref();
      }

      function onAbort() {
        terminate(new Error('Check aborted'));
      }

      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      timeoutTimer = setTimeout(() => {
        terminate(new Error(`Check timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timeoutTimer.unref();

      child.on('error', (err) => {
        settle(new Error(`Failed to spawn check: ${err.code || err.message}`));
      });

      child.on('close', (code) => {
        if (terminationError) {
          killProcessGroup(child.pid, 'SIGKILL');
          settle(terminationError);
          return;
        }
        settle(null, {
          ok: code === 0,
          code,
          output: collector.value()
        });
      });
    });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

module.exports = { runCheck };
