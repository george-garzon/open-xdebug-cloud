'use strict';

/**
 * End-to-end test with real PHP + Xdebug (in Docker) and the relay image.
 *
 *   npm run test:integration            # PHP 8.3, latest Xdebug
 *   PHP_VERSION=8.1 npm run test:integration
 *
 * A minimal DBGp client plays the IDE: it sets a breakpoint, runs to it,
 * reads a variable, and resumes. This checks the relay against what Xdebug
 * actually sends, in both bridge mode and native cloud mode.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const tls = require('node:tls');
const path = require('node:path');
const { once } = require('node:events');
const { spawn, execFileSync } = require('node:child_process');

const { Bridge } = require('../../src/bridge');
const dbgp = require('../../src/dbgp');

const DIR = __dirname;
const PORTS = {
  xdebug: Number(process.env.OXC_IT_XDEBUG_PORT || 19020),
  ide: Number(process.env.OXC_IT_IDE_PORT || 19021),
  http: Number(process.env.OXC_IT_HTTP_PORT || 18080),
};
// Every docker compose call (including `run`) must see the same port mapping.
process.env.OXC_IT_XDEBUG_PORT = String(PORTS.xdebug);
process.env.OXC_IT_IDE_PORT = String(PORTS.ide);
process.env.OXC_IT_HTTP_PORT = String(PORTS.http);
const CLOUD_ID = '7a1f0c52-3c4e-4d6b-9a8f-2b1e5d0c9f31'; // alias p.cloud.xdebug.com in docker-compose.yml
const SCRIPT = 'file:///app/test.php';
const BREAK_LINE = 5;

const compose = (...args) => ['compose', '-f', path.join(DIR, 'docker-compose.yml'), ...args];

function docker(args, opts = {}) {
  return execFileSync('docker', args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', ...opts });
}

/** Runs test.php in the PHP container; resolves with { code, stdout, stderr }. */
function runPhp(phpArgs, env = {}) {
  const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  const child = spawn('docker', compose('run', '--rm', '--no-deps', '-T', ...envArgs, 'php', 'php', ...phpArgs, '/app/test.php'), {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => (stdout += c));
  child.stderr.on('data', (c) => (stderr += c));
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
}

/** Minimal DBGp IDE over an established socket (engine -> IDE frames, IDE -> engine commands). */
function dbgpClient(sock) {
  const parser = new dbgp.FrameParser();
  const queue = [];
  const waiters = [];
  sock.on('data', (c) => {
    for (const f of parser.push(c)) (waiters.length ? waiters.shift()(f.xml) : queue.push(f.xml));
  });
  const next = (ms = 15_000) => (queue.length
    ? Promise.resolve(queue.shift())
    : new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timed out waiting for Xdebug')), ms);
      waiters.push((x) => { clearTimeout(t); resolve(x); });
    }));
  let tid = 0;
  const send = async (cmd) => {
    const id = ++tid;
    sock.write(`${cmd.replace('%i', `-i ${id}`)}\0`);
    for (;;) {
      const xml = await next();
      if (new RegExp(`transaction_id="${id}"`).test(xml)) return xml;
    }
  };
  return { next, send };
}

/** Drives one debug session: breakpoint, run, inspect $answer, resume. */
async function debugScript(sock, { expectKeyAttr }) {
  const ide = dbgpClient(sock);
  const init = await ide.next();
  assert.match(init, /<init /);
  assert.match(init, /fileuri="file:\/\/\/app\/test\.php"/);
  assert.match(init, expectKeyAttr);

  const bp = await ide.send(`breakpoint_set %i -t line -f ${SCRIPT} -n ${BREAK_LINE}`);
  assert.match(bp, /<response [^>]*command="breakpoint_set"/);
  assert.doesNotMatch(bp, /<error /);

  const brk = await ide.send('run %i');
  assert.match(brk, /status="break"/);
  assert.match(brk, new RegExp(`lineno="${BREAK_LINE}"`));

  const ctx = await ide.send('context_get %i -d 0 -c 0');
  const prop = /<property [^>]*name="\$answer"[^>]*>(?:<!\[CDATA\[)?([^<\]]*)/.exec(ctx);
  assert.ok(prop, `$answer not in context: ${ctx.slice(0, 500)}`);
  assert.equal(prop[1], '42');

  const end = await ide.send('run %i');
  assert.match(end, /status="stopping"|status="stopped"/);
  sock.end();
}

async function waitHealthy() {
  const end = Date.now() + 60_000;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORTS.http}/api/status`);
      if (res.ok) return res.json();
    } catch {}
    if (Date.now() > end) throw new Error(`relay did not become healthy:\n${docker(compose('logs', 'relay'))}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

let status;

test.before(async () => {
  docker(compose('--profile', 'run', 'build'), { stdio: ['ignore', 'inherit', 'inherit'] });
  docker(compose('up', '-d', 'relay'));
  status = await waitHealthy();
});

test.after(() => {
  if (process.exitCode) {
    try { console.error(docker(compose('logs', 'relay'))); } catch {}
  }
  docker(compose('--profile', 'run', 'down', '-v', '--remove-orphans'));
});

const XDEBUG_COMMON = ['-dxdebug.mode=debug', '-dxdebug.log_level=0'];

test('bridge mode: real Xdebug -> relay -> bridge -> IDE', async () => {
  const key = dbgp.generateKey();
  const ideServer = net.createServer();
  ideServer.listen(0, '127.0.0.1');
  await once(ideServer, 'listening');
  const bridge = new Bridge({
    host: '127.0.0.1', port: PORTS.ide, key, idePort: ideServer.address().port,
    fingerprint: status.tlsFingerprint, pool: 1,
  });
  try {
    const ready = once(bridge, 'ready');
    bridge.start();
    await ready;

    const sessionP = once(ideServer, 'connection');
    const phpP = runPhp(
      [...XDEBUG_COMMON, '-dxdebug.start_with_request=trigger', '-dxdebug.client_host=relay', '-dxdebug.client_port=9020'],
      { XDEBUG_SESSION: key }
    );
    const [sock] = await sessionP;
    await debugScript(sock, { expectKeyAttr: new RegExp(`idekey="${key}"`) });

    const php = await phpP;
    assert.equal(php.code, 0, php.stderr);
    assert.equal(php.stdout.trim(), 'answer=42');
  } finally {
    bridge.stop();
    ideServer.close();
  }
});

test('native cloud mode: real Xdebug with xdebug.cloud_id -> relay -> TLS IDE client', async () => {
  // Same handshake as vscode-php-debug's xdebugCloudToken connection.
  const sock = tls.connect({ host: '127.0.0.1', port: PORTS.ide, rejectUnauthorized: false });
  await once(sock, 'secureConnect');
  const parser = new dbgp.FrameParser();
  sock.write(`cloudinit -i 1 -u ${CLOUD_ID}\0`);
  const [chunk] = await once(sock, 'data');
  const [reply, ...rest] = parser.push(chunk);
  assert.match(reply.xml, /<cloudinit [^>]*success="1"/);
  assert.equal(rest.length, 0);

  const phpP = runPhp([...XDEBUG_COMMON, '-dxdebug.start_with_request=yes', `-dxdebug.cloud_id=${CLOUD_ID}`]);
  await debugScript(sock, { expectKeyAttr: new RegExp(`xdebug:userid="${CLOUD_ID}"`) });

  const php = await phpP;
  assert.equal(php.code, 0, php.stderr);
  assert.equal(php.stdout.trim(), 'answer=42');
});

test('no IDE listening: PHP runs normally and is not held up', async () => {
  const started = Date.now();
  const php = await runPhp(
    [...XDEBUG_COMMON, '-dxdebug.start_with_request=yes', '-dxdebug.client_host=relay', '-dxdebug.client_port=9020', '-dxdebug.idekey=oxc-nobody-listening'],
  );
  assert.equal(php.code, 0, php.stderr);
  assert.equal(php.stdout.trim(), 'answer=42');
  // Generous bound: `docker compose run` itself takes a moment.
  assert.ok(Date.now() - started < 15_000);
  const after = await (await fetch(`http://127.0.0.1:${PORTS.http}/api/status`)).json();
  assert.ok(after.unroutedTotal >= 1);
});
