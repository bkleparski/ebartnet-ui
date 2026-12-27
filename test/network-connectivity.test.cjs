'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');

const source = path => readFileSync(require.resolve(path), 'utf8');
const monitor = require.resolve('../src/main/monitoring');
const load = createRequire(monitor);
const metric = compileFunction(source(monitor) + '\nreturn collectConnectivityMetric;',
  ['require', 'module', 'process', 'fetch', 'Date'], { filename: monitor });

function session() {
  let ping, ip, now, requests = 0;
  const si = {
    networkInterfaces: async () => [{ iface: 'en0', ip4: '192.0.2.4', operstate: 'up' }],
    networkInterfaceDefault: async () => '',
    inetLatency: async () => {
      if (ping instanceof Error) throw ping;
      return ping;
    }
  };
  const fetch = async () => {
    requests++;
    return { ok: Boolean(ip), text: async () => ip };
  };
  const collect = metric(id => id === 'systeminformation' ? si : load(id), {},
    { platform: 'darwin' }, fetch, { now: () => now });
  return {
    requests: () => requests,
    sample(ms, address = '', time = 0) {
      ping = ms;
      ip = address;
      now = time;
      return collect();
    }
  };
}

function sample(...args) {
  return session().sample(...args);
}

function render(connectivity) {
  const elements = new Map();
  const element = () => ({
    classList: { toggle() {} }, style: {}, lastChild: {}, append() {}, replaceChildren() {}, setAttribute() {}
  });
  const document = {
    body: { dataset: {} }, createElement: element, querySelectorAll: () => [],
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    }
  };
  const ui = compileFunction(source('../src/renderer/telemetry-ui') + '\nreturn renderMonitoring;', ['document']);
  ui(document)({ connectivity, energyAvailable: true, connectionsAvailable: true });
  return [document.body.dataset.networkState, elements.get('networkPing').textContent];
}

test('systeminformation on macOS returns null on timeout and a number for replies', async () => {
  // Exercise the installed parser without allowing a process or network request.
  const path = require.resolve('systeminformation/lib/internet.js');
  const util = require('systeminformation/lib/util.js');
  const api = {};
  let output = 'Request timeout for icmp_seq 0\n';
  const fake = { ...util, execSafe: async () => output };
  compileFunction(source(path), ['require', 'exports', 'process'])(id => {
    assert.equal(id, './util');
    return fake;
  }, api, { platform: 'darwin', nextTick: process.nextTick });
  const missing = await api.inetLatency('192.0.2.1');
  assert.equal(missing, null);
  output = 'round-trip min/avg/max/stddev = 0.010/1.125/2.240/1.115 ms\n';
  assert.equal(await api.inetLatency('192.0.2.1'), 1.125);
  assert.deepEqual(render(await sample(missing)), ['offline', '—']);
});

for (const [label, value] of Object.entries({
  null: null, undefined, empty: '', whitespace: '  ', text: 'error', numericString: '0',
  boolean: false, array: [], object: {}, negative: -0.01, NaN, infinity: Infinity, error: Error('timeout')
})) {
  test('no public IP and invalid ping: ' + label, async () => {
    const data = await sample(value);
    assert.deepEqual(data, { state: 'offline', interface: null, lanIpv4: null, publicIpv4: null, latencyMs: null });
    assert.deepEqual(render(data), ['offline', '—']);
  });
}

test('public IP alone is online with a dash for missing ping', async () => {
  const data = await sample(null, '198.51.100.1');
  assert.deepEqual(render(data), ['online', '—']);
  assert.equal(data.latencyMs, null);
  assert.equal(data.publicIpv4, '198.51.100.1');
});

test('renderer does not coerce missing latency to zero when online', () => {
  assert.deepEqual(render({ state: 'online', latencyMs: null }), ['online', '—']);
});

for (const [ms, expected] of [[0, 0], [0.2, 0], [18.7, 19], [23, 23]]) {
  test('valid latency ' + ms + ' without public IP', async () => {
    const data = await sample(ms);
    assert.equal(data.latencyMs, expected);
    assert.deepEqual(render(data), ['online', expected + 'ms']);
  });
}

test('cached IP is not proof of connectivity after a lost ping, even with en0 up', async () => {
  const net = session();
  const ip = '192.0.2.7';
  assert.deepEqual(render(await net.sample(18, ip)), ['online', '18ms']);
  for (const [time, ping] of [[7000, null], [14000, -1], [293000, Error('timeout')]]) {
    const data = await net.sample(ping, '', time);
    assert.deepEqual(render(data), ['offline', '—']);
    assert.equal(data.publicIpv4, null);
    assert.equal(data.lanIpv4, null);
    assert.equal(data.interface, null);
    assert.equal(net.requests(), 1);
  }
  const recovered = await net.sample(0, '', 299999);
  assert.deepEqual(render(recovered), ['online', '0ms']);
  assert.equal(recovered.publicIpv4, ip);
  assert.equal(net.requests(), 1);
  const refreshed = await net.sample(null, '198.51.100.2', 300000);
  assert.deepEqual(render(refreshed), ['online', '—']);
  assert.equal(refreshed.publicIpv4, '198.51.100.2');
  assert.equal(net.requests(), 2);
});

test('one live HTTPS response can confirm concurrent samples but no later cache hit', async () => {
  const net = session();
  const sampleOnce = () => net.sample(null, '192.0.2.7');
  const results = await Promise.all([sampleOnce(), sampleOnce()]);
  for (const data of results) assert.deepEqual(render(data), ['online', '—']);
  assert.deepEqual(render(await net.sample(null, '', 7000)), ['offline', '—']);
  assert.equal(net.requests(), 1);
  assert.deepEqual(render(await net.sample(null, '', 300000)), ['offline', '—']);
  assert.equal(net.requests(), 2);
});
