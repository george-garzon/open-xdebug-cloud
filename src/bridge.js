'use strict';

const net = require('node:net');
const tls = require('node:tls');
const { EventEmitter } = require('node:events');
const { FrameParser, rootElement } = require('./dbgp');
const { normalizeFingerprint } = require('./certs');

/**
 * Readable text for a socket error. Connecting to a host with several
 * addresses (IPv4 + IPv6) fails with an AggregateError whose message is empty,
 * so fall back to the code and per-address errors.
 */
function describeError(err) {
  const parts = [];
  if (Array.isArray(err.errors) && err.errors.length) {
    for (const e of err.errors) {
      const where = e.address ? ` ${e.address.includes(':') ? `[${e.address}]` : e.address}:${e.port}` : '';
      parts.push(`${e.code || e.message}${where}`);
    }
  }
  const text = parts.length ? parts.join(', ') : err.message || err.code || String(err);
  return text;
}

/** Likely cause for a failed connection to the relay, or ''. */
function connectHint(err, host, port) {
  const codes = new Set([err.code, ...(err.errors || []).map((e) => e.code)]);
  if (codes.has('ETIMEDOUT')) {
    return ` (port ${port} on ${host} is not reachable: check the server firewall, and that the DNS record is not proxied, e.g. by Cloudflare, which only passes HTTP; use a DNS-only record)`;
  }
  if (codes.has('ECONNREFUSED')) return ` (nothing is listening on ${host}:${port}: is the relay running, with port ${port} published?)`;
  if (codes.has('ENOTFOUND')) return ` (cannot resolve ${host})`;
  return '';
}

/**
 * Runs on the developer machine. Keeps `pool` outbound connections registered
 * with the relay for `key`; when a debug session arrives on one, it is piped
 * to the IDE listening locally (default 127.0.0.1:9003) and a fresh idle
 * connection is opened so concurrent requests keep working.
 */
class Bridge extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = {
      host: 'localhost',
      port: 9021,
      key: '',
      ideHost: '127.0.0.1',
      idePort: 9003,
      tls: true,
      fingerprint: '',
      insecure: false,
      pool: 1,
      log: () => {},
      ...opts,
    };
    this.log = this.opts.log;
    this.stopped = false;
    this.slots = new Set();
    this.sessions = new Set();
  }

  start() {
    for (let i = 0; i < this.opts.pool; i++) this._slot();
    return this;
  }

  stop() {
    this.stopped = true;
    for (const s of this.slots) { clearTimeout(s.timer); s.sock?.destroy(); }
    for (const s of this.sessions) s.destroy();
    this.slots.clear();
  }

  _fatal(err) {
    if (this.stopped) return;
    this.stop();
    this.emit('error', err);
  }

  /** One pool slot: connects, registers, waits for a session, reconnects. */
  _slot() {
    const slot = { sock: null, timer: null, backoff: 1000 };
    this.slots.add(slot);
    this._connect(slot);
  }

  _retry(slot) {
    if (this.stopped) return;
    const delay = slot.backoff;
    slot.backoff = Math.min(slot.backoff * 2, 30_000);
    slot.timer = setTimeout(() => this._connect(slot), delay);
  }

  _connect(slot) {
    if (this.stopped) return;
    const { host, port, key } = this.opts;
    const pinned = normalizeFingerprint(this.opts.fingerprint);
    const sock = this.opts.tls
      ? tls.connect({
        host,
        port,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: !(pinned || this.opts.insecure),
      })
      : net.connect({ host, port });
    slot.sock = sock;
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 30_000);

    let state = 'connecting';
    const parser = new FrameParser();

    const register = () => {
      if (pinned) {
        const got = normalizeFingerprint(sock.getPeerCertificate().fingerprint256);
        if (got !== pinned) {
          this._fatal(new Error(`relay certificate fingerprint mismatch: expected ${this.opts.fingerprint}, got ${sock.getPeerCertificate().fingerprint256}`));
          return;
        }
      }
      state = 'registering';
      sock.write(`cloudinit -i 1 -u ${key}\0`);
    };
    sock.once(this.opts.tls ? 'secureConnect' : 'connect', register);

    const onData = (chunk) => {
      if (state === 'idle') {
        startSession(chunk);
        return;
      }
      let frames;
      try {
        frames = parser.push(chunk);
      } catch (err) {
        this.log(`relay sent invalid data: ${err.message}`);
        sock.destroy();
        return;
      }
      if (!frames.length) return;
      const root = rootElement(frames[0].xml);
      if (!root || root.name !== 'cloudinit') {
        this.log(`unexpected response from relay: ${frames[0].xml.slice(0, 200)}`);
        sock.destroy();
        return;
      }
      if (root.attrs.success !== '1') {
        const msg = /<message>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/message>/.exec(frames[0].xml)?.[1] || 'unknown error';
        this._fatal(new Error(`relay rejected registration: ${msg}`));
        return;
      }
      state = 'idle';
      slot.backoff = 1000;
      this.emit('ready');
      this.log(`registered with ${host}:${port}, waiting for Xdebug`);
      const leftover = Buffer.concat([...frames.slice(1).map((f) => f.raw), parser.rest()]);
      if (leftover.length) startSession(leftover);
    };
    sock.on('data', onData);

    const startSession = (initial) => {
      state = 'session';
      sock.off('data', onData);
      sock.pause();
      // Hand this socket over to the session and refill the pool slot.
      this.slots.delete(slot);
      this._slot();

      this.sessions.add(sock);
      const ide = net.connect({ host: this.opts.ideHost, port: this.opts.idePort });
      ide.setNoDelay(true);
      this.sessions.add(ide);
      ide.once('connect', () => {
        this.log(`debug session started -> IDE ${this.opts.ideHost}:${this.opts.idePort}`);
        this.emit('session');
        ide.write(initial);
        sock.pipe(ide);
        ide.pipe(sock);
        sock.resume();
      });
      ide.on('error', (err) => {
        if (err.code === 'ECONNREFUSED') {
          this.log(`IDE is not listening on ${this.opts.ideHost}:${this.opts.idePort} — start "listen for Xdebug" in your IDE. Session dropped.`);
        } else {
          this.log(`IDE connection error: ${describeError(err)}`);
        }
        sock.destroy();
      });
      const cleanup = () => {
        this.sessions.delete(sock);
        this.sessions.delete(ide);
        sock.end();
        ide.end();
      };
      ide.on('close', cleanup);
      sock.on('close', () => {
        cleanup();
        this.log('debug session ended');
      });
    };

    sock.on('error', (err) => {
      if (/SELF_SIGNED|UNABLE_TO_VERIFY|CERT_/.test(err.code || '')) {
        this._fatal(new Error(
          `relay TLS certificate is not trusted (${err.code}). Pass --fingerprint <SHA-256 shown on the relay status page> ` +
          '(recommended) or --insecure.'
        ));
        return;
      }
      if (state === 'session') return;
      const hint = state === 'connecting' ? connectHint(err, host, port) : '';
      this.log(`relay connection error: ${describeError(err)}${hint}`);
    });
    sock.on('close', () => {
      if (state === 'session' || this.stopped || !this.slots.has(slot)) return;
      if (state === 'idle') this.log('relay connection lost, reconnecting');
      this._retry(slot);
    });
  }
}

module.exports = { Bridge, describeError };
