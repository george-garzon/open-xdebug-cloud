#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { parseArgs } = require('node:util');
const { RelayServer } = require('../src/server');
const { Bridge } = require('../src/bridge');
const { loadOrCreateCert } = require('../src/certs');
const { cloudHost, generateKey, generateCloudId, looksLikeCloudId } = require('../src/dbgp');
const pkg = require('../package.json');

const HELP = `open-xdebug-cloud ${pkg.version}: self-hosted, Xdebug Cloud compatible DBGp relay

Usage:
  oxc server                 Run the relay (configured with environment variables, see README)
  oxc bridge [options]       Connect your local IDE to a relay
  oxc key [--uuid]           Generate a debug key (--uuid for native cloud-id mode)
  oxc host <key>             Print the *.cloud.xdebug.com host Xdebug dials for a cloud id
  oxc healthcheck            Exit 0 if the relay on this machine is up (for Docker HEALTHCHECK)

Bridge options (or env vars):
  --server <host[:port]>     Relay address, IDE port defaults to 9021       (OXC_SERVER)
  --key <key>                Your debug key                                  (OXC_KEY)
  --ide <[host:]port>        Where your IDE listens, default 127.0.0.1:9003 (OXC_IDE)
  --fingerprint <sha256>     Pin the relay's TLS certificate                 (OXC_FINGERPRINT)
  --insecure                 Accept any relay certificate                    (OXC_INSECURE=1)
  --no-tls                   Plain TCP to the relay (only if IDE_TLS=false)  (OXC_TLS=0)
  --pool <n>                 Idle connections kept open, i.e. max concurrent
                             sessions without waiting, default 2             (OXC_POOL)
`;

const ts = () => new Date().toISOString();
const log = (msg) => console.log(`${ts()} ${msg}`);

function hostPort(value, defHost, defPort) {
  if (!value) return [defHost, defPort];
  if (/^\d+$/.test(value)) return [defHost, Number(value)];
  const m = /^\[?([^\]]+?)\]?(?::(\d+))?$/.exec(value);
  return [m[1], m[2] ? Number(m[2]) : defPort];
}

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? ''));

async function runServer() {
  const env = process.env;
  const ideTls = env.IDE_TLS === undefined ? true : truthy(env.IDE_TLS);
  const tlsOpts = ideTls
    ? loadOrCreateCert({
      certFile: env.TLS_CERT_FILE,
      keyFile: env.TLS_KEY_FILE,
      dataDir: env.DATA_DIR || path.join(process.cwd(), 'data'),
      commonName: env.PUBLIC_HOST || 'open-xdebug-cloud',
      log,
    })
    : null;
  const allowed = (env.ALLOWED_KEYS || '').split(/[\s,]+/).filter(Boolean);

  const server = new RelayServer({
    host: env.HOST || '0.0.0.0',
    xdebugPort: Number(env.XDEBUG_PORT || 9020),
    idePort: Number(env.IDE_PORT || 9021),
    httpPort: env.HTTP_PORT === 'off' ? false : Number(env.HTTP_PORT || 8080),
    tls: tlsOpts,
    allowedKeys: allowed.length ? new Set(allowed) : null,
    initTimeoutMs: Number(env.INIT_TIMEOUT_MS || 10_000),
    maxListenersPerKey: Number(env.MAX_LISTENERS_PER_KEY || 16),
    maxPendingXdebug: Number(env.MAX_PENDING_XDEBUG || 1024),
    sessionIdleTimeoutMs: env.SESSION_IDLE_TIMEOUT_MS === undefined ? 3_600_000 : Number(env.SESSION_IDLE_TIMEOUT_MS),
    keyLookupsPerMinute: Number(env.KEY_LOOKUPS_PER_MINUTE || 30),
    trustProxy: /^\d+$/.test(env.TRUST_PROXY || '') ? Number(env.TRUST_PROXY) : truthy(env.TRUST_PROXY) ? 1 : 0,
    statusUser: env.STATUS_USER || 'admin',
    statusPassword: env.STATUS_PASSWORD || '',
    publicHost: env.PUBLIC_HOST || '',
    publicXdebugPort: Number(env.XDEBUG_PUBLIC_PORT || 0),
    publicIdePort: Number(env.IDE_PUBLIC_PORT || 0),
    log: truthy(env.QUIET) ? () => {} : log,
  });
  const ports = await server.start();
  log(`open-xdebug-cloud ${pkg.version}`);
  if (ports.http && !env.STATUS_PASSWORD) {
    log('status page, /api/status and /metrics are public (set STATUS_PASSWORD to require a login)');
  }
  log(`xdebug port ${ports.xdebug}, ide port ${ports.ide} (${tlsOpts ? 'TLS' : 'plain TCP'}), http port ${ports.http ?? 'off'}`);
  if (tlsOpts) log(`TLS fingerprint (SHA-256): ${tlsOpts.fingerprint}`);
  if (allowed.length) {
    log(`${allowed.length} allowed key(s) configured`);
  } else {
    log('WARNING: ALLOWED_KEYS is not set, so this relay accepts ANY key.');
    log('WARNING: anyone who can reach ports 9020/9021 can use it to relay debug sessions.');
    log('WARNING: set ALLOWED_KEYS=key1,key2 unless the ports are firewalled to hosts you trust.');
  }

  const shutdown = async (sig) => {
    log(`${sig} received, shutting down`);
    await server.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function runBridge(argv) {
  const env = process.env;
  const { values } = parseArgs({
    args: argv,
    options: {
      server: { type: 'string' },
      key: { type: 'string' },
      ide: { type: 'string' },
      fingerprint: { type: 'string' },
      insecure: { type: 'boolean' },
      'no-tls': { type: 'boolean' },
      pool: { type: 'string' },
    },
  });
  const serverArg = values.server || env.OXC_SERVER;
  const key = values.key || env.OXC_KEY;
  if (!serverArg || !key) {
    console.error('bridge: --server and --key are required\n');
    console.error(HELP);
    process.exit(2);
  }
  const [host, port] = hostPort(serverArg, 'localhost', 9021);
  const [ideHost, idePort] = hostPort(values.ide || env.OXC_IDE, '127.0.0.1', 9003);
  const useTls = values['no-tls'] ? false : env.OXC_TLS === undefined ? true : truthy(env.OXC_TLS);

  const bridge = new Bridge({
    host,
    port,
    key,
    ideHost,
    idePort,
    tls: useTls,
    fingerprint: values.fingerprint || env.OXC_FINGERPRINT || '',
    insecure: values.insecure || truthy(env.OXC_INSECURE),
    pool: Math.max(1, Number(values.pool || env.OXC_POOL || 2)),
    log,
  });
  let announced = false;
  bridge.on('ready', () => {
    if (announced) return;
    announced = true;
    log(`bridge ready: relay ${host}:${port} -> IDE ${ideHost}:${idePort}. Start "Listen for Xdebug" in your IDE.`);
  });
  bridge.on('error', (err) => {
    console.error(`${ts()} error: ${err.message}`);
    process.exit(1);
  });
  bridge.start();
  process.on('SIGINT', () => { bridge.stop(); process.exit(0); });
  process.on('SIGTERM', () => { bridge.stop(); process.exit(0); });
}

/** Probes the local relay: GET /health, or a TCP connect when HTTP is off. */
function runHealthcheck() {
  const env = process.env;
  const fail = (why) => { console.error(`unhealthy: ${why}`); process.exit(1); };
  const timer = setTimeout(() => fail('timed out'), 4000);
  if (env.HTTP_PORT === 'off') {
    const sock = require('node:net').connect(Number(env.XDEBUG_PORT || 9020), '127.0.0.1');
    sock.once('connect', () => { sock.destroy(); clearTimeout(timer); process.exit(0); });
    sock.once('error', (err) => fail(err.message));
    return;
  }
  require('node:http')
    .get({ host: '127.0.0.1', port: Number(env.HTTP_PORT || 8080), path: '/health' }, (res) => {
      res.resume();
      clearTimeout(timer);
      if (res.statusCode === 200) process.exit(0);
      fail(`HTTP ${res.statusCode}`);
    })
    .once('error', (err) => fail(err.message));
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'server':
      return runServer();
    case 'bridge':
      return runBridge(rest);
    case 'key':
      console.log(rest.includes('--uuid') ? generateCloudId() : generateKey());
      return;
    case 'host': {
      if (!rest[0]) { console.error('usage: oxc host <key>'); process.exit(2); }
      console.log(cloudHost(rest[0]));
      if (!looksLikeCloudId(rest[0])) console.error('note: not UUID-shaped, so this only works via xdebug.cloud_id (not as a trigger value)');
      return;
    }
    case 'healthcheck':
      return runHealthcheck();
    case '-v':
    case '--version':
      console.log(pkg.version);
      return;
    default:
      console.log(HELP);
      if (cmd && cmd !== 'help' && cmd !== '-h' && cmd !== '--help') process.exit(2);
  }
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
