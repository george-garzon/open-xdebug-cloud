'use strict';

const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const {
  FrameParser,
  parseCommand,
  initRoutingKey,
  cloudResponse,
  isValidKey,
} = require('./dbgp');
const { renderStatusPage } = require('./page');

const MAX_COMMAND_BYTES = 64 * 1024;

/**
 * DBGp relay compatible with the Xdebug Cloud protocol.
 *
 *  - Xdebug port (default 9020): PHP/Xdebug connects here, either in cloud
 *    mode (init carries xdebug:userid) or normal mode (init carries idekey).
 *  - IDE port (default 9021, TLS): IDEs or the bridge connect *outbound* and
 *    register with `cloudinit -i N -u KEY`. Each registered connection carries
 *    exactly one debug session, then is closed.
 */
class RelayServer extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.opts = {
      host: '0.0.0.0',
      xdebugPort: 9020,
      idePort: 9021,
      httpPort: 8080,
      tls: null, // { cert, key, fingerprint }
      allowedKeys: null, // Set<string> | null
      initTimeoutMs: 10_000,
      maxListenersPerKey: 16,
      maxPendingIde: 2048,
      publicHost: '',
      log: () => {},
      ...opts,
    };
    this.log = this.opts.log;
    /** @type {Map<string, Set<object>>} idle IDE connections per key */
    this.listeners = new Map();
    this.sessions = new Set();
    this.pendingIde = 0;
    this.startedAt = Date.now();
    this.stats = { sessionsTotal: 0, unroutedTotal: 0 };
    this.servers = [];
  }

  async start() {
    const { host, tls: tlsOpts } = this.opts;

    this.xdebugServer = net.createServer((s) => this._onXdebug(s));
    this.ideServer = tlsOpts
      ? tls.createServer({ cert: tlsOpts.cert, key: tlsOpts.key, minVersion: 'TLSv1.2' }, (s) => this._onIde(s))
      : net.createServer((s) => this._onIde(s));
    if (tlsOpts) this.ideServer.on('tlsClientError', (err, s) => { this.log(`ide tls error: ${err.message}`); s.destroy(); });
    this.httpServer = this.opts.httpPort === false ? null : http.createServer((q, r) => this._onHttp(q, r));

    const listen = (srv, port) =>
      new Promise((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(port, host, () => { srv.off('error', reject); resolve(srv.address().port); });
      });

    this.ports = {
      xdebug: await listen(this.xdebugServer, this.opts.xdebugPort),
      ide: await listen(this.ideServer, this.opts.idePort),
      http: this.httpServer ? await listen(this.httpServer, this.opts.httpPort) : null,
    };
    this.servers = [this.xdebugServer, this.ideServer, this.httpServer].filter(Boolean);
    return this.ports;
  }

  async stop() {
    for (const set of this.listeners.values()) for (const c of set) c.sock.destroy();
    for (const s of this.sessions) { s.a.destroy(); s.b.destroy(); }
    this.listeners.clear();
    await Promise.all(this.servers.map((srv) => new Promise((r) => {
      if (srv.closeAllConnections) srv.closeAllConnections();
      srv.close(() => r());
    })));
  }

  _allowed(key) {
    return isValidKey(key) && (!this.opts.allowedKeys || this.opts.allowedKeys.has(key));
  }

  // ---------------------------------------------------------------- IDE side

  _onIde(sock) {
    const remote = `${sock.remoteAddress}:${sock.remotePort}`;
    if (this.pendingIde >= this.opts.maxPendingIde) {
      this.log(`ide ${remote}: too many connections, refusing`);
      sock.destroy();
      return;
    }
    this.pendingIde++;
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 30_000);

    const conn = { sock, remote, key: null, cmdBuf: Buffer.alloc(0), inSession: false };
    const regTimer = setTimeout(() => {
      if (!conn.key) { this.log(`ide ${remote}: no cloudinit received, closing`); sock.destroy(); }
    }, this.opts.initTimeoutMs);

    conn.onData = (chunk) => {
      conn.cmdBuf = Buffer.concat([conn.cmdBuf, chunk]);
      let nul;
      while ((nul = conn.cmdBuf.indexOf(0)) >= 0) {
        const cmd = conn.cmdBuf.subarray(0, nul).toString('utf8');
        conn.cmdBuf = conn.cmdBuf.subarray(nul + 1);
        this._onIdeCommand(conn, cmd);
        if (conn.inSession || sock.destroyed) return;
      }
      if (conn.cmdBuf.length > MAX_COMMAND_BYTES) sock.destroy();
    };
    sock.on('data', conn.onData);
    sock.on('error', (err) => this.log(`ide ${remote}: ${err.message}`));
    sock.on('close', () => {
      clearTimeout(regTimer);
      this.pendingIde--;
      this._unregister(conn);
    });
  }

  _onIdeCommand(conn, cmdStr) {
    const { name, args } = parseCommand(cmdStr);
    const tid = args.i ?? '0';
    const key = args.u;
    const reply = (err) => conn.sock.write(cloudResponse(name || 'error', tid, key ?? '', err));

    if (name === 'cloudinit') {
      if (!this._allowed(key)) {
        this.log(`ide ${conn.remote}: rejected key`);
        reply({ code: 401, message: 'Unknown or disallowed key' });
        conn.sock.end();
        return;
      }
      const set = this.listeners.get(key) ?? new Set();
      if (set.size >= this.opts.maxListenersPerKey) {
        reply({ code: 429, message: 'Too many listeners for this key' });
        conn.sock.end();
        return;
      }
      this._unregister(conn);
      conn.key = key;
      set.add(conn);
      this.listeners.set(key, set);
      this.log(`ide ${conn.remote}: listening for ${mask(key)} (${set.size} idle)`);
      reply();
    } else if (name === 'cloudstop') {
      if (!isValidKey(key)) {
        reply({ code: 400, message: 'Missing key' });
        return;
      }
      const set = this.listeners.get(key);
      if (set) {
        for (const c of set) if (c !== conn) c.sock.end();
        this.listeners.delete(key);
      }
      conn.key = null;
      this.log(`ide ${conn.remote}: cloudstop for ${mask(key)}`);
      reply();
    } else {
      reply({ code: 4, message: 'Not connected to a debug session' });
    }
  }

  _unregister(conn) {
    if (!conn.key) return;
    const set = this.listeners.get(conn.key);
    if (set) {
      set.delete(conn);
      if (!set.size) this.listeners.delete(conn.key);
    }
  }

  _takeListener(key) {
    const set = this.listeners.get(key);
    if (!set) return null;
    for (const c of set) {
      set.delete(c);
      if (!c.sock.destroyed && c.sock.writable) {
        if (!set.size) this.listeners.delete(key);
        return c;
      }
    }
    this.listeners.delete(key);
    return null;
  }

  // ------------------------------------------------------------- Xdebug side

  _onXdebug(sock) {
    const remote = `${sock.remoteAddress}:${sock.remotePort}`;
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 30_000);
    sock.on('error', (err) => this.log(`xdebug ${remote}: ${err.message}`));

    const parser = new FrameParser();
    const timer = setTimeout(() => { this.log(`xdebug ${remote}: no init packet, closing`); sock.destroy(); }, this.opts.initTimeoutMs);
    sock.on('close', () => clearTimeout(timer));

    const onData = (chunk) => {
      let frames;
      try {
        frames = parser.push(chunk);
      } catch (err) {
        this.log(`xdebug ${remote}: ${err.message}`);
        sock.destroy();
        return;
      }
      if (!frames.length) return;
      clearTimeout(timer);
      sock.off('data', onData);
      sock.pause();
      const pending = Buffer.concat([...frames.map((f) => f.raw), parser.rest()]);
      this._route(sock, remote, frames[0].xml, pending);
    };
    sock.on('data', onData);
  }

  _route(sock, remote, initXml, pending) {
    const key = initRoutingKey(initXml);
    if (!key) {
      this.log(`xdebug ${remote}: init packet without xdebug:userid or idekey, closing`);
      sock.destroy();
      return;
    }
    if (!this._allowed(key)) {
      this.log(`xdebug ${remote}: key not allowed, closing`);
      sock.destroy();
      return;
    }
    const ide = this._takeListener(key);
    if (!ide) {
      this.stats.unroutedTotal++;
      this.log(`xdebug ${remote}: no IDE listening for ${mask(key)}, closing`);
      sock.destroy();
      return;
    }
    this._pair(sock, ide, key, pending, remote);
  }

  _pair(xsock, ide, key, pending, remote) {
    const isock = ide.sock;
    ide.inSession = true;
    isock.off('data', ide.onData);
    const leftover = ide.cmdBuf;

    const session = { a: xsock, b: isock, key, startedAt: Date.now() };
    this.sessions.add(session);
    this.stats.sessionsTotal++;
    this.log(`session ${mask(key)}: ${remote} <-> ${ide.remote}`);

    isock.write(pending);
    if (leftover.length) xsock.write(leftover);
    xsock.pipe(isock);
    isock.pipe(xsock);
    xsock.resume();

    let ended = false;
    const end = (who) => () => {
      if (ended) return;
      ended = true;
      this.sessions.delete(session);
      this.log(`session ${mask(key)}: closed by ${who} after ${Date.now() - session.startedAt}ms`);
      for (const s of [xsock, isock]) {
        s.end();
        setTimeout(() => s.destroy(), 2000).unref();
      }
    };
    xsock.on('close', end('xdebug'));
    isock.on('close', end('ide'));
  }

  // -------------------------------------------------------------------- HTTP

  status(key) {
    let idle = 0;
    for (const set of this.listeners.values()) idle += set.size;
    const out = {
      status: 'ok',
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
      ports: { xdebug: this.ports.xdebug, ide: this.ports.ide },
      ideTls: Boolean(this.opts.tls),
      tlsFingerprint: this.opts.tls ? this.opts.tls.fingerprint : null,
      keysListening: this.listeners.size,
      idleConnections: idle,
      activeSessions: this.sessions.size,
      sessionsTotal: this.stats.sessionsTotal,
      unroutedTotal: this.stats.unroutedTotal,
    };
    if (key !== undefined) out.key = { listening: this.listeners.has(key), idle: this.listeners.get(key)?.size ?? 0 };
    return out;
  }

  _onHttp(req, res) {
    const url = new URL(req.url, 'http://x');
    const send = (code, type, body) => {
      res.writeHead(code, {
        'content-type': type,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      res.end(body);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'text/plain', 'method not allowed\n');
    if (url.pathname === '/health' || url.pathname === '/healthz') return send(200, 'application/json', '{"status":"ok"}\n');
    if (url.pathname === '/api/status') {
      const key = url.searchParams.get('key') ?? undefined;
      return send(200, 'application/json', JSON.stringify(this.status(key), null, 2) + '\n');
    }
    if (url.pathname === '/') {
      const host = this.opts.publicHost || (req.headers.host || 'localhost').replace(/:\d+$/, '');
      return send(200, 'text/html; charset=utf-8', renderStatusPage({ host, status: this.status() }));
    }
    send(404, 'text/plain', 'not found\n');
  }
}

function mask(key) {
  return key.length <= 8 ? '****' : `${key.slice(0, 4)}…${key.slice(-4)}`;
}

module.exports = { RelayServer };
