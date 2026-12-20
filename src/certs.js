'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

/**
 * Loads the IDE-port TLS certificate, generating a long-lived self-signed one
 * in dataDir on first start when none is configured.
 */
function loadOrCreateCert({ certFile, keyFile, dataDir, commonName = 'open-xdebug-cloud', log = () => {} }) {
  if (certFile || keyFile) {
    if (!certFile || !keyFile) throw new Error('TLS_CERT_FILE and TLS_KEY_FILE must be set together');
    return finish(fs.readFileSync(certFile), fs.readFileSync(keyFile));
  }

  const cert = path.join(dataDir, 'tls-cert.pem');
  const key = path.join(dataDir, 'tls-key.pem');
  if (!fs.existsSync(cert) || !fs.existsSync(key)) {
    fs.mkdirSync(dataDir, { recursive: true });
    log(`generating self-signed TLS certificate in ${dataDir}`);
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '3650',
        '-subj', `/CN=${commonName.replace(/[^A-Za-z0-9.*-]/g, '')}`, '-keyout', key, '-out', cert],
      { stdio: 'pipe' }
    );
    fs.chmodSync(key, 0o600);
  }
  return finish(fs.readFileSync(cert), fs.readFileSync(key));
}

function finish(cert, key) {
  const x509 = new crypto.X509Certificate(cert);
  return { cert, key, fingerprint: x509.fingerprint256, selfSigned: x509.checkIssued(x509) };
}

function normalizeFingerprint(fp) {
  return String(fp || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
}

module.exports = { loadOrCreateCert, normalizeFingerprint };
