'use strict';

const { X509Certificate, randomUUID } = require('node:crypto');
const { isIPv4 } = require('node:net');
const { webUrl } = require('./browser-address');

function privateHttpsUrl(value) {
  const validated = webUrl(value);
  if (!validated) return null;
  const url = new URL(validated);
  const authority = /^https:\/\/([^/:?#]+)(?::\d+)?(?:[/?#]|$)/i.exec(value);
  if (!authority || authority[1] !== url.hostname || !isIPv4(url.hostname)) return null;
  const [first, second] = url.hostname.split('.').map(Number);
  if (!(first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168))) return null;
  url.hash = '';
  return url;
}

function certificateWarning(target, error, certificate, isMainFrame) {
  if (isMainFrame !== true || !/^net::ERR_CERT_[A-Z_]+$/.test(error)) return null;
  const url = privateHttpsUrl(target);
  if (!url || typeof certificate?.data !== 'string') return null;
  try {
    const leaf = new X509Certificate(certificate.data);
    const safeText = value => value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, 160);
    return {
      url: url.href,
      consentId: randomUUID(),
      fingerprint: leaf.fingerprint256,
      error: error.slice(5),
      message: [
        `Połączenie TLS z ${url.hostname}:${url.port || '443'} zostało zablokowane (${error.slice(5)}).`,
        `Podmiot: ${safeText(leaf.subject)}. Wystawca: ${safeText(leaf.issuer)}.`,
        `Ważność: ${leaf.validFromDate.toISOString()} – ${leaf.validToDate.toISOString()}.`,
        `Odcisk SHA-256: ${leaf.fingerprint256}.`
      ].join(' ')
    };
  } catch {
    return null;
  }
}

function warningForFailedLoad(warning, target, description) {
  if (!warning || warning.error !== description.replace(/^net::/, '')) return '';
  return privateHttpsUrl(target)?.href === warning.url ? warning.message : '';
}

module.exports = { privateHttpsUrl, certificateWarning, warningForFailedLoad };
