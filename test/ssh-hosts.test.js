'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { listSshHosts, isConcreteAlias } = require('../src/main/ssh-hosts');

test('listSshHosts parses ~/.ssh/config aliases, multi-alias lines, includes and ignores wildcards/Match', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edex-ssh-test-'));
  const sshDir = path.join(root, '.ssh');
  const confD = path.join(sshDir, 'config.d');
  fs.mkdirSync(confD, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.writeFileSync(path.join(confD, '01-work.conf'), [
    'Host server-a server-a-alias',
    '  HostName 192.0.2.11',
    '  User demo',
    '  Port 2222',
    '  ProxyJump jump-host',
    '',
    '# Recursive include back to main config must not loop',
    `Include ${path.join(sshDir, 'config')}`
  ].join('\n'));

  fs.writeFileSync(path.join(sshDir, 'config'), [
    'Include config.d/*.conf',
    '',
    'Host devbox',
    '  HostName 198.51.100.10 # inline comment',
    '  User demo',
    '',
    'Host * !internal',
    '  User ignored-wildcard-user',
    '',
    'Match host *.prod',
    '  User ignored-match-user',
    '',
    'Host bad;rm -rf /',
    '  HostName 1.2.3.4',
    '',
    'Host server-a',
    '  User second-user-should-not-override',
    '  Port 9999'
  ].join('\n'));

  const hosts = listSshHosts({ homedir: root, sshDir });
  assert.deepEqual(hosts.map((h) => h.alias), ['server-a', 'server-a-alias', 'devbox']);

  assert.deepEqual(hosts[0], {
    alias: 'server-a',
    hostName: '192.0.2.11',
    user: 'demo',
    port: 2222,
    proxyJump: 'jump-host'
  });
  assert.deepEqual(hosts[1], {
    alias: 'server-a-alias',
    hostName: '192.0.2.11',
    user: 'demo',
    port: 2222,
    proxyJump: 'jump-host'
  });
  assert.deepEqual(hosts[2], {
    alias: 'devbox',
    hostName: '198.51.100.10',
    user: 'demo',
    port: null,
    proxyJump: null
  });
});

test('listSshHosts returns empty list when ~/.ssh/config is missing and isConcreteAlias rejects unsafe tokens', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edex-ssh-empty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(listSshHosts({ homedir: root }), []);

  assert.equal(isConcreteAlias('jump-host-local'), true);
  assert.equal(isConcreteAlias('203.0.113.23'), true);
  assert.equal(isConcreteAlias('*'), false);
  assert.equal(isConcreteAlias('web-*'), false);
  assert.equal(isConcreteAlias('!jump'), false);
  assert.equal(isConcreteAlias('host;id'), false);
  assert.equal(isConcreteAlias('host$(id)'), false);
});
