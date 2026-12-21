'use strict';

const crypto = require('node:crypto');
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
      maxPendingXdebug: 1024,
      sessionIdleTimeoutMs: 3_600_000, // 0 disables
      keyLookupsPerMinute: 30,
      // Reverse proxies in front of the HTTP port (0 = none). Each appends the address it
      // received the connection from to X-Forwarded-For, so the client is the entry
      // `trustProxy` places from the right. Entries further left are client-supplied.
      trustProxy: 0,
      // HTTP basic auth for /, /api/status and /metrics (/health stays open). Off when no password.
      statusUser: 'admin',
      statusPassword: '',
      authFailuresPerMinute: 10,
      publicHost: '',
      // Ports clients should use, when they differ from the listening ports (e.g. Docker remaps).
      publicXdebugPort: 0,
      publicIdePort: 0,
      log: () => {},
      ...opts,
    };
    this.log = this.opts.log;
    /** @type {Map<string, Set<object>>} idle IDE connections per key */
    this.listeners = new Map();
    this.sessions = new Set();
    this.pendingIde = 0;
    this.pendingXdebug = 0;
    /** @type {Map<string, {count: number, resetAt: number}>} */
    this.lookups = new Map();
    /** @type {Map<string, {count: number, resetAt: number}>} failed status-page logins per client */
    this.authFailures = new Map();
    this.startedAt = Date.now();
    this.stats = { sessionsTotal: 0, unroutedTotal: 0, rejectedTotal: 0, idleTimeoutsTotal: 0 };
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
    this.lookupSweep = setInterval(() => {
      const now = Date.now();
      for (const map of [this.lookups, this.authFailures]) {
        for (const [ip, e] of map) if (e.resetAt <= now) map.delete(ip);
      }
    }, 60_000).unref();
    this.servers = [this.xdebugServer, this.ideServer, this.httpServer].filter(Boolean);
    return this.ports;
  }

  async stop() {
    clearInterval(this.lookupSweep);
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
      this.stats.rejectedTotal++;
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
        this.stats.rejectedTotal++;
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
    sock.on('error', (err) => this.log(`xdebug ${remote}: ${err.message}`));
    if (this.pendingXdebug >= this.opts.maxPendingXdebug) {
      this.log(`xdebug ${remote}: too many unidentified connections, refusing`);
      this.stats.rejectedTotal++;
      sock.destroy();
      return;
    }
    // Counts connections that have not sent their init packet yet.
    this.pendingXdebug++;
    let pending = true;
    const settle = () => { if (pending) { pending = false; this.pendingXdebug--; } };
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 30_000);

    const parser = new FrameParser();
    const timer = setTimeout(() => { this.log(`xdebug ${remote}: no init packet, closing`); sock.destroy(); }, this.opts.initTimeoutMs);
    sock.on('close', () => { clearTimeout(timer); settle(); });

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
      settle();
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
      this.stats.rejectedTotal++;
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
    // Piped bytes count as activity on both sockets, so one timer covers both directions.
    if (this.opts.sessionIdleTimeoutMs > 0) {
      xsock.setTimeout(this.opts.sessionIdleTimeoutMs, () => {
        this.stats.idleTimeoutsTotal++;
        end('idle timeout')();
      });
    }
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
      rejectedTotal: this.stats.rejectedTotal,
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
    if (this.opts.statusPassword) {
      const ip = this._clientIp(req);
      if (this._peek(this.authFailures, ip) >= this.opts.authFailuresPerMinute) {
        return send(429, 'text/plain', 'too many failed logins, try again in a minute\n');
      }
      const auth = this._checkAuth(req.headers.authorization);
      if (auth !== true) {
        if (auth === false) this._hit(this.authFailures, ip);
        res.setHeader('www-authenticate', 'Basic realm="open-xdebug-cloud", charset="UTF-8"');
        return send(401, 'text/plain', 'authentication required\n');
      }
    }
    if (url.pathname === '/metrics') return send(200, 'text/plain; version=0.0.4', this.metrics());
    if (url.pathname === '/api/status') {
      const key = url.searchParams.get('key') ?? undefined;
      if (key !== undefined && !this._lookupAllowed(this._clientIp(req))) {
        return send(429, 'application/json', '{"error":"too many key lookups, try again in a minute"}\n');
      }
      return send(200, 'application/json', JSON.stringify(this.status(key), null, 2) + '\n');
    }
    if (url.pathname === '/') {
      const host = this.opts.publicHost || (req.headers.host || 'localhost').replace(/:\d+$/, '');
      return send(200, 'text/html; charset=utf-8', renderStatusPage({ host, status: this._publicStatus() }));
    }
    send(404, 'text/plain', 'not found\n');
  }

  /** Status as clients see it: ports replaced by the public ones, if configured. */
  _publicStatus() {
    const s = this.status();
    s.ports = {
      xdebug: this.opts.publicXdebugPort || s.ports.xdebug,
      ide: this.opts.publicIdePort || s.ports.ide,
    };
    return s;
  }

  _clientIp(req) {
    const hops = Number(this.opts.trustProxy) || 0;
    const fwd = req.headers['x-forwarded-for'];
    if (hops > 0 && typeof fwd === 'string') {
      const list = fwd.split(',').map((s) => s.trim()).filter(Boolean);
      if (list.length) return list[Math.max(0, list.length - hops)];
    }
    return req.socket.remoteAddress || '';
  }

  /** Fixed-window rate limit for `/api/status?key=`, so keys can't be probed in bulk. */
  _lookupAllowed(ip) {
    const limit = this.opts.keyLookupsPerMinute;
    if (!(limit > 0)) return true;
    return this._hit(this.lookups, ip) <= limit;
  }

  /** Counts one event for ip in a fixed one-minute window; returns the count. */
  _hit(map, ip) {
    const now = Date.now();
    let e = map.get(ip);
    if (!e || e.resetAt <= now) {
      e = { count: 0, resetAt: now + 60_000 };
      map.set(ip, e);
    }
    return ++e.count;
  }

  /** Current count for ip in its window, without counting. */
  _peek(map, ip) {
    const e = map.get(ip);
    return e && e.resetAt > Date.now() ? e.count : 0;
  }

  /**
   * Checks an Authorization header against statusUser/statusPassword.
   * Returns true (ok), false (wrong credentials) or null (no credentials sent).
   */
  _checkAuth(header) {
    const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header || '');
    if (!m) return null;
    const decoded = Buffer.from(m[1], 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon < 0) return false;
    // Compare digests so the comparison is constant-time regardless of length.
    const digest = (s) => crypto.createHash('sha256').update(s, 'utf8').digest();
    const userOk = crypto.timingSafeEqual(digest(decoded.slice(0, colon)), digest(this.opts.statusUser));
    const passOk = crypto.timingSafeEqual(digest(decoded.slice(colon + 1)), digest(this.opts.statusPassword));
    return userOk && passOk;
  }

  /** Prometheus text exposition format. Counts only, never keys. */
  metrics() {
    const s = this.status();
    const lines = [];
    const metric = (name, type, help, value) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, `${name} ${value}`);
    };
    metric('oxc_uptime_seconds', 'gauge', 'Seconds since the relay started.', s.uptimeSeconds);
    metric('oxc_keys_listening', 'gauge', 'Keys with at least one idle IDE connection.', s.keysListening);
    metric('oxc_idle_ide_connections', 'gauge', 'Registered IDE connections waiting for a session.', s.idleConnections);
    metric('oxc_active_sessions', 'gauge', 'Debug sessions currently relayed.', s.activeSessions);
    metric('oxc_pending_xdebug_connections', 'gauge', 'Xdebug connections that have not sent init yet.', this.pendingXdebug);
    metric('oxc_sessions_total', 'counter', 'Debug sessions relayed since start.', s.sessionsTotal);
    metric('oxc_unrouted_total', 'counter', 'Xdebug connections dropped because no IDE was listening.', s.unroutedTotal);
    metric('oxc_rejected_total', 'counter', 'Connections refused (disallowed key or connection limit).', s.rejectedTotal);
    metric('oxc_idle_timeouts_total', 'counter', 'Sessions closed by the idle timeout.', this.stats.idleTimeoutsTotal);
    return lines.join('\n') + '\n';
  }
}

function mask(key) {
  return key.length <= 8 ? '****' : `${key.slice(0, 4)}…${key.slice(-4)}`;
}

module.exports = { RelayServer };
