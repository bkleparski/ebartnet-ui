'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { certificateWarning, warningForFailedLoad } = require('../src/main/browser-tls-warning');

const certificate = {
  data: `-----BEGIN CERTIFICATE-----
MIIBnDCCAUKgAwIBAgIUW6mPf7iJvCZf8C3pPPp+H8yP9MUwCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMbW9jay5pbnZhbGlkMB4XDTI2MTIxODA2NTAyMloXDTI2MTIx
OTA2NTAyMlowFzEVMBMGA1UEAwwMbW9jay5pbnZhbGlkMFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAEAW2Ly9kehk/h48NG7ac5/0PcETe9DfXGkP93pP3IfBo4k5qT
HOsmrDm0FKndGDo4MYWpwxlKlx8T6bYs/vLdvqNsMGowHQYDVR0OBBYEFFL6ULr9
98egCL97NdSpyDvNhFtQMB8GA1UdIwQYMBaAFFL6ULr998egCL97NdSpyDvNhFtQ
MA8GA1UdEwEB/wQFMAMBAf8wFwYDVR0RBBAwDoIMbW9jay5pbnZhbGlkMAoGCCqG
SM49BAMCA0gAMEUCIQCvvg5gkNcBIE1R/GE4NOxQNYIfKYwrs6dLe+DsC0o4rQIg
BSvgk28YjI6JhDuXyXWbmz8H8XsU70xoKsK7Xm1jZY0=
-----END CERTIFICATE-----`,
  fingerprint: 'not-the-leaf-sha256'
};
const wrongName = 'net::ERR_CERT_COMMON_NAME_INVALID';

test('private main-frame TLS failure reports endpoint and SHA-256 from the leaf', () => {
  for (const host of ['10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.1']) {
    assert.match(certificateWarning('https://' + host, wrongName, certificate, true).message, /:443 /);
  }
  const url = 'https://192.168.1.1:8443/path';
  const warning = certificateWarning(url, wrongName, certificate, true);
  assert.match(warning.message, /192\.168\.1\.1:8443/);
  assert.match(warning.message, /CN=mock\.invalid/);
  assert.match(warning.message, /2026-12-18T06:50:22\.000Z/);
  assert.match(warning.message, /59:33:F4:61:C8:A2:8C:CE:6B:E4:F3:42:57:92:75:BC:86:03:C3:B0:DA:82:0D:EF:7C:8F:FF:89:16:D1:8C:87/);
  assert.equal(warningForFailedLoad(warning, url + '#section', 'ERR_CERT_COMMON_NAME_INVALID'), warning.message);
  assert.equal(warningForFailedLoad(warning, 'https://192.168.1.1/path', wrongName), '');
  assert.equal(warningForFailedLoad(warning, url + '/other', wrongName), '');
  assert.equal(warningForFailedLoad(warning, url, 'ERR_CERT_AUTHORITY_INVALID'), '');
});

test('other frame, address families, ambiguous literals and malformed certificates get no details', () => {
  for (const target of [
    'https://172.15.0.1/', 'https://172.32.0.1/', 'https://192.169.1.1/', 'https://100.64.0.1/',
    'https://127.0.0.1/', 'https://[::ffff:192.168.1.1]/', 'https://openbot.invalid/',
    'https://0xc0a80101/', 'https://3232235777/', 'https://192.168.1/', 'https://0300.0250.1.1/',
    'https://192%2e168.1.1/', 'https://user@192.168.1.1/', 'http://192.168.1.1/'
  ]) assert.equal(certificateWarning(target, wrongName, certificate, true), null, target);
  const target = 'https://192.168.1.1/';
  assert.equal(certificateWarning(target, wrongName, certificate, false), null);
  assert.equal(certificateWarning(target, wrongName, { data: 'invalid' }, true), null);
});
