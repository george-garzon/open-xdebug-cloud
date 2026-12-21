'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

const { RelayServer } = require('../src/server');
const { Bridge } = require('../src/bridge');
const { loadOrCreateCert } = require('../src/certs');
const dbgp = require('../src/dbgp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oxc-test-'));
const CERT = loadOrCreateCert({ dataDir: tmp });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const initXml = (attrs) =>
  `<init xmlns="urn:debugger_protocol_v1" fileuri="file:///app/index.php" language="PHP" protocol_version="1.0" appid="42" ${attrs}><engine version="3.4.0"><![CDATA[Xdebug]]></engine></init>`;

async function startRelay(extra = {}) {
  const relay = new RelayServer({ host: '127.0.0.1', xdebugPort: 0, idePort: 0, httpPort: 0, tls: CERT, initTimeoutMs: 2000, ...extra });
  await relay.start();
  return relay;
}

/** Reads DBGp frames from a socket. */
function frameReader(sock) {
  const parser = new dbgp.FrameParser();
  const queue = [];
  const waiters = [];
  sock.on('data', (c) => {
    for (const f of parser.push(c)) (waiters.length ? waiters.shift()(f.xml) : queue.push(f.xml));
  });
  return () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r)));
}

/** Reads NUL-terminated IDE commands from a socket. */
function commandReader(sock) {
  let buf = '';
  const queue = [];
  const waiters = [];
  sock.on('data', (c) => {
    buf += c.toString('utf8');
    let i;
    while ((i = buf.indexOf('\0')) >= 0) {
      const cmd = buf.slice(0, i);
      buf = buf.slice(i + 1);
      waiters.length ? waiters.shift()(cmd) : queue.push(cmd);
    }
  });
  return () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r)));
}

/** Fake Xdebug: connects, sends init, answers each command with a response. */
async function fakeXdebug(port, attrs) {
  const sock = net.connect(port, '127.0.0.1');
  await once(sock, 'connect');
  const nextCommand = commandReader(sock);
  sock.write(dbgp.buildFrame(initXml(attrs)));
  return {
    sock,
    async answerOne() {
      const cmd = await nextCommand();
      const { name, args } = dbgp.parseCommand(cmd);
      sock.write(dbgp.buildFrame(`<response xmlns="urn:debugger_protocol_v1" command="${name}" transaction_id="${args.i}" status="break" reason="ok"/>`));
      return cmd;
    },
  };
}

/** Fake IDE listening on a local port, like PhpStorm/VS Code on 9003. */
async function fakeIde() {
  const sessions = [];
  const waiters = [];
  const server = net.createServer((sock) => {
    const s = { sock, next: frameReader(sock) };
    waiters.length ? waiters.shift()(s) : sessions.push(s);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    nextSession: () => (sessions.length ? Promise.resolve(sessions.shift()) : new Promise((r) => waiters.push(r))),
    close: () => server.close(),
  };
}

/** Native client mimicking vscode-php-debug's XdebugCloudConnection. */
async function nativeIde(port, key) {
  const sock = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false });
  await once(sock, 'secureConnect');
  const next = frameReader(sock);
  sock.write(`cloudinit -i 1 -u ${key}\0`);
  const reply = await next();
  return { sock, next, reply };
}

const closed = (sock) => (sock.destroyed ? Promise.resolve() : once(sock, 'close'));
const waitFor = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('crc32 / cloud host match Xdebug', () => {
  assert.equal(dbgp.crc32('123456789'), 0xcbf43926);
  assert.match(dbgp.cloudHost('anything'), /^[a-p]\.cloud\.xdebug\.com$/);
  assert.equal(dbgp.looksLikeCloudId('d5b7a6fa-c0aa-4b57-9223-f00fc0ffee00'), true);
  assert.equal(dbgp.looksLikeCloudId(dbgp.generateKey()), false);
});

test('parses init routing keys', () => {
  assert.equal(dbgp.initRoutingKey('<?xml version="1.0"?>\n' + initXml('xdebug:userid="u1"')), 'u1');
  assert.equal(dbgp.initRoutingKey(initXml('idekey="k&amp;1"')), 'k&1');
  assert.equal(dbgp.initRoutingKey('<response idekey="x"/>'), null);
});

test('native cloud mode: cloudinit + xdebug:userid session round trip', async () => {
  const relay = await startRelay();
  try {
    const key = 'd5b7a6fa-c0aa-4b57-9223-f00fc0ffee00';
    const ide = await nativeIde(relay.ports.ide, key);
    assert.match(ide.reply, /<cloudinit [^>]*success="1"/);

    const x = await fakeXdebug(relay.ports.xdebug, `xdebug:userid="${key}"`);
    const init = await ide.next();
    assert.match(init, /<init /);
    assert.match(init, /xdebug:userid="d5b7a6fa/);

    ide.sock.write('feature_set -i 1 -n max_depth -v 2\0');
    assert.equal(await x.answerOne(), 'feature_set -i 1 -n max_depth -v 2');
    assert.match(await ide.next(), /transaction_id="1"/);

    // Xdebug finishing the request closes the IDE side too.
    x.sock.end();
    await closed(ide.sock);
    assert.equal(relay.sessions.size, 0);
  } finally {
    await relay.stop();
  }
});

test('cloudstop clears listeners; unknown key is dropped', async () => {
  const relay = await startRelay();
  try {
    const a = await nativeIde(relay.ports.ide, 'key-a');
    await waitFor(() => relay.listeners.has('key-a'));

    const stopper = await nativeIde(relay.ports.ide, 'key-b'); // registered as key-b
    stopper.sock.write('cloudstop -i 2 -u key-a\0');
    assert.match(await stopper.next(), /<cloudstop [^>]*success="1"/);
    await closed(a.sock);
    assert.equal(relay.listeners.has('key-a'), false);

    const x = await fakeXdebug(relay.ports.xdebug, 'idekey="key-a"');
    await closed(x.sock);
    assert.equal(relay.stats.unroutedTotal, 1);
  } finally {
    await relay.stop();
  }
});

test('ALLOWED_KEYS rejects other keys', async () => {
  const relay = await startRelay({ allowedKeys: new Set(['good']) });
  try {
    const bad = await nativeIde(relay.ports.ide, 'bad');
    assert.match(bad.reply, /success="0"/);
    assert.match(bad.reply, /<error id="401">/);
    const good = await nativeIde(relay.ports.ide, 'good');
    assert.match(good.reply, /success="1"/);
    good.sock.destroy();
  } finally {
    await relay.stop();
  }
});

test('bridge mode: idekey routing to a local IDE, concurrent sessions', async () => {
  const relay = await startRelay();
  const ide = await fakeIde();
  const key = dbgp.generateKey();
  const bridge = new Bridge({
    host: '127.0.0.1', port: relay.ports.ide, key, idePort: ide.port, fingerprint: CERT.fingerprint, pool: 2,
  });
  try {
    bridge.start();
    await waitFor(() => (relay.listeners.get(key)?.size ?? 0) === 2);

    const x1 = await fakeXdebug(relay.ports.xdebug, `idekey="${key}"`);
    const x2 = await fakeXdebug(relay.ports.xdebug, `idekey="${key}"`);
    const s1 = await ide.nextSession();
    const s2 = await ide.nextSession();
    assert.match(await s1.next(), /idekey="oxc-/);
    assert.match(await s2.next(), /idekey="oxc-/);

    s1.sock.write('run -i 7\0');
    s2.sock.write('run -i 8\0');
    const [c1, c2] = await Promise.all([x1.answerOne(), x2.answerOne()]);
    assert.deepEqual([c1, c2].sort(), ['run -i 7', 'run -i 8']);
    assert.match(await s1.next(), /<response /);
    assert.match(await s2.next(), /<response /);

    // The pool is refilled after sessions were taken.
    await waitFor(() => (relay.listeners.get(key)?.size ?? 0) === 2);

    // IDE detaching ends the PHP side.
    s1.sock.end();
    s2.sock.end();
    await Promise.all([closed(x1.sock), closed(x2.sock)]);
  } finally {
    bridge.stop();
    ide.close();
    await relay.stop();
  }
});

test('bridge refuses a relay with the wrong fingerprint', async () => {
  const relay = await startRelay();
  try {
    const bridge = new Bridge({ host: '127.0.0.1', port: relay.ports.ide, key: 'k', fingerprint: 'AA:BB' });
    const err = once(bridge, 'error');
    bridge.start();
    const [e] = await err;
    assert.match(e.message, /fingerprint mismatch/);
  } finally {
    await relay.stop();
  }
});

test('bridge without pin rejects a self-signed relay certificate', async () => {
  const relay = await startRelay();
  try {
    const bridge = new Bridge({ host: '127.0.0.1', port: relay.ports.ide, key: 'k' });
    const err = once(bridge, 'error');
    bridge.start();
    const [e] = await err;
    assert.match(e.message, /not trusted/);
  } finally {
    await relay.stop();
  }
});

test('garbage on the Xdebug port is dropped; http status works', async () => {
  const relay = await startRelay();
  try {
    const s = net.connect(relay.ports.xdebug, '127.0.0.1');
    await once(s, 'connect');
    s.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
    await closed(s);

    const health = await fetch(`http://127.0.0.1:${relay.ports.http}/health`);
    assert.equal(health.status, 200);
    const st = await (await fetch(`http://127.0.0.1:${relay.ports.http}/api/status?key=nope`)).json();
    assert.equal(st.key.listening, false);
    assert.equal(st.tlsFingerprint, CERT.fingerprint);
    const page = await (await fetch(`http://127.0.0.1:${relay.ports.http}/`)).text();
    assert.match(page, /Open Xdebug Cloud relay/);
  } finally {
    await relay.stop();
  }
});

test('unidentified Xdebug connections are capped', async () => {
  const relay = await startRelay({ maxPendingXdebug: 2 });
  const socks = [];
  try {
    for (let i = 0; i < 2; i++) {
      const s = net.connect(relay.ports.xdebug, '127.0.0.1');
      await once(s, 'connect');
      socks.push(s);
    }
    await waitFor(() => relay.pendingXdebug === 2);
    const third = net.connect(relay.ports.xdebug, '127.0.0.1');
    socks.push(third);
    await closed(third);
    assert.equal(relay.stats.rejectedTotal, 1);

    // Sending init frees the slot, even when the session is not routed.
    socks[0].write(dbgp.buildFrame(initXml('idekey="nobody"')));
    await waitFor(() => relay.pendingXdebug === 1);
    socks[1].destroy();
    await waitFor(() => relay.pendingXdebug === 0);
  } finally {
    socks.forEach((s) => s.destroy());
    await relay.stop();
  }
});

test('idle sessions are closed after SESSION_IDLE_TIMEOUT_MS', async () => {
  const relay = await startRelay({ sessionIdleTimeoutMs: 150 });
  try {
    const ide = await nativeIde(relay.ports.ide, 'idle-key');
    const x = await fakeXdebug(relay.ports.xdebug, 'idekey="idle-key"');
    await ide.next(); // init
    // Activity keeps the session alive past the timeout.
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 80));
      ide.sock.write(`status -i ${i}\0`);
      await x.answerOne();
      await ide.next();
    }
    assert.equal(relay.sessions.size, 1);
    await Promise.all([closed(x.sock), closed(ide.sock)]);
    assert.equal(relay.stats.idleTimeoutsTotal, 1);
  } finally {
    await relay.stop();
  }
});

test('key lookups on /api/status are rate limited; /metrics has no keys', async () => {
  const relay = await startRelay({ keyLookupsPerMinute: 3 });
  const base = `http://127.0.0.1:${relay.ports.http}`;
  try {
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await fetch(`${base}/api/status?key=k${i}`)).status);
    assert.deepEqual(codes, [200, 200, 200, 429]);
    // Plain status (no key) is not limited.
    assert.equal((await fetch(`${base}/api/status`)).status, 200);

    const ide = await nativeIde(relay.ports.ide, 'secret-metrics-key');
    await waitFor(() => relay.listeners.size === 1);
    const res = await fetch(`${base}/metrics`);
    assert.match(res.headers.get('content-type'), /^text\/plain/);
    const body = await res.text();
    assert.match(body, /^oxc_idle_ide_connections 1$/m);
    assert.match(body, /^# TYPE oxc_sessions_total counter$/m);
    assert.doesNotMatch(body, /secret-metrics-key/);
    ide.sock.destroy();
  } finally {
    await relay.stop();
  }
});

test('trustProxy takes the client from the right of X-Forwarded-For, so it cannot be forged', async () => {
  const relay = await startRelay({ keyLookupsPerMinute: 1, trustProxy: 1 });
  const url = `http://127.0.0.1:${relay.ports.http}/api/status?key=x`;
  try {
    // The proxy appends the real client (203.0.113.1); anything left of it came from the client.
    const get = (xff) => fetch(url, { headers: { 'x-forwarded-for': xff } }).then((r) => r.status);
    assert.equal(await get('203.0.113.1'), 200);
    assert.equal(await get('198.51.100.7, 203.0.113.1'), 429); // forged entry doesn't reset the limit
    assert.equal(await get('198.51.100.8, 203.0.113.1'), 429);
    assert.equal(await get('203.0.113.2'), 200);
  } finally {
    await relay.stop();
  }
  const twoHops = await startRelay({ trustProxy: 2 });
  const req = (xff) => ({ headers: { 'x-forwarded-for': xff }, socket: { remoteAddress: '10.0.0.2' } });
  try {
    assert.equal(twoHops._clientIp(req('forged, 203.0.113.9, 172.70.1.1')), '203.0.113.9');
    assert.equal(twoHops._clientIp(req('203.0.113.9')), '203.0.113.9');
    assert.equal(twoHops._clientIp({ headers: {}, socket: { remoteAddress: '10.0.0.2' } }), '10.0.0.2');
  } finally {
    await twoHops.stop();
  }
});

test('oxc healthcheck reflects the relay state', async () => {
  const { execFile } = require('node:child_process');
  const cli = path.join(__dirname, '..', 'bin', 'oxc.js');
  const run = (env) => new Promise((resolve) => {
    execFile(process.execPath, [cli, 'healthcheck'], { env: { ...process.env, ...env } }, (err) => resolve(err ? err.code : 0));
  });
  const relay = await startRelay();
  try {
    assert.equal(await run({ HTTP_PORT: String(relay.ports.http) }), 0);
    assert.equal(await run({ HTTP_PORT: 'off', XDEBUG_PORT: String(relay.ports.xdebug) }), 0);
  } finally {
    await relay.stop();
  }
  assert.equal(await run({ HTTP_PORT: String(relay.ports.http) }), 1);
});

test('status page shows public ports when they differ from listening ports', async () => {
  const relay = await startRelay({ publicXdebugPort: 9120, publicIdePort: 9121, publicHost: 'relay.test' });
  try {
    const page = await (await fetch(`http://127.0.0.1:${relay.ports.http}/`)).text();
    assert.match(page, /relay\.test:9120/);
    assert.match(page, /"idePort":9121/);
    // The JSON API still reports the real listening ports.
    const st = await (await fetch(`http://127.0.0.1:${relay.ports.http}/api/status`)).json();
    assert.equal(st.ports.xdebug, relay.ports.xdebug);
  } finally {
    await relay.stop();
  }
});

test('bridge logs a readable error when the relay is unreachable', async () => {
  // A port nobody listens on; "localhost" resolves to ::1 and 127.0.0.1, which
  // makes Node report an AggregateError with an empty message.
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  const logs = [];
  const bridge = new Bridge({ host: 'localhost', port, key: 'k', insecure: true, log: (m) => logs.push(m) });
  try {
    bridge.start();
    await waitFor(() => logs.some((m) => m.startsWith('relay connection error')));
    const line = logs.find((m) => m.startsWith('relay connection error'));
    assert.match(line, /ECONNREFUSED/);
    assert.match(line, /nothing is listening on localhost:\d+/);
    assert.doesNotMatch(line, /error: $/);
  } finally {
    bridge.stop();
  }
});

test('describeError expands AggregateError', () => {
  const { describeError } = require('../src/bridge');
  const err = new AggregateError([
    Object.assign(new Error('x'), { code: 'ETIMEDOUT', address: '2606:4700::1', port: 9021 }),
    Object.assign(new Error('y'), { code: 'ETIMEDOUT', address: '104.21.0.1', port: 9021 }),
  ], '');
  assert.equal(describeError(err), 'ETIMEDOUT [2606:4700::1]:9021, ETIMEDOUT 104.21.0.1:9021');
  assert.equal(describeError(Object.assign(new Error('boom'), { code: 'X' })), 'boom');
});

test('STATUS_PASSWORD protects the status page, API and metrics, not /health', async () => {
  const relay = await startRelay({ statusPassword: 's3cret', authFailuresPerMinute: 3 });
  const base = `http://127.0.0.1:${relay.ports.http}`;
  const basic = (user, pass) => ({ authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` });
  try {
    assert.equal((await fetch(`${base}/health`)).status, 200);

    for (const path of ['/', '/api/status', '/metrics', '/nope']) {
      const res = await fetch(base + path);
      assert.equal(res.status, 401, path);
      assert.match(res.headers.get('www-authenticate'), /^Basic realm="open-xdebug-cloud"/);
    }
    // Requests without credentials don't count as failed logins.
    assert.equal(relay._peek(relay.authFailures, '127.0.0.1'), 0);

    const ok = await fetch(`${base}/api/status`, { headers: basic('admin', 's3cret') });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).status, 'ok');
    assert.equal((await fetch(`${base}/`, { headers: basic('admin', 's3cret') })).status, 200);

    assert.equal((await fetch(`${base}/`, { headers: basic('admin', 'wrong') })).status, 401);
    assert.equal((await fetch(`${base}/`, { headers: basic('root', 's3cret') })).status, 401);
    assert.equal((await fetch(`${base}/`, { headers: { authorization: 'Basic bm9jb2xvbg==' } })).status, 401); // "nocolon"
    // Three failures: further attempts are refused, even with the right password, until the window resets.
    assert.equal((await fetch(`${base}/`, { headers: basic('admin', 's3cret') })).status, 429);
    assert.equal((await fetch(`${base}/health`)).status, 200);
  } finally {
    await relay.stop();
  }
});

test('without STATUS_PASSWORD the status page stays public', async () => {
  const relay = await startRelay();
  try {
    assert.equal((await fetch(`http://127.0.0.1:${relay.ports.http}/`)).status, 200);
  } finally {
    await relay.stop();
  }
});
