'use strict';

const crypto = require('node:crypto');

const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const XML_DECL = '<?xml version="1.0" encoding="iso-8859-1"?>\n';
const NS = 'xmlns="urn:debugger_protocol_v1" xmlns:xdebug="https://xdebug.org/dbgp/xdebug"';

/**
 * Parses engine -> IDE frames: "<byte length>\0<xml>\0".
 */
class FrameParser {
  constructor() {
    this.buf = Buffer.alloc(0);
  }

  /** @returns {{raw: Buffer, xml: string}[]} complete frames; throws on garbage. */
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames = [];
    for (;;) {
      const nul = this.buf.indexOf(0);
      if (nul < 0) {
        if (this.buf.length > 20) throw new Error('invalid DBGp frame header');
        break;
      }
      const lenStr = this.buf.subarray(0, nul).toString('latin1');
      if (!/^\d{1,10}$/.test(lenStr)) throw new Error('invalid DBGp frame length');
      const len = Number(lenStr);
      if (len > MAX_FRAME_BYTES) throw new Error('DBGp frame too large');
      const end = nul + 1 + len;
      if (this.buf.length < end + 1) break;
      if (this.buf[end] !== 0) throw new Error('DBGp frame is not NUL-terminated');
      frames.push({
        raw: this.buf.subarray(0, end + 1),
        xml: this.buf.subarray(nul + 1, end).toString('utf8'),
      });
      this.buf = this.buf.subarray(end + 1);
    }
    return frames;
  }

  /** Bytes received after the last complete frame. */
  rest() {
    return this.buf;
  }
}

/** Builds an engine -> IDE frame from an XML body (declaration added). */
function buildFrame(xmlBody) {
  const body = Buffer.from(XML_DECL + xmlBody, 'utf8');
  return Buffer.concat([Buffer.from(`${body.length}\0`, 'latin1'), body, Buffer.from([0])]);
}

/**
 * Parses an IDE -> engine command such as `cloudinit -i 1 -u KEY`.
 * Supports double-quoted values and a trailing `-- base64data`.
 */
function parseCommand(str) {
  const tokens = [];
  let i = 0;
  while (i < str.length) {
    while (i < str.length && /\s/.test(str[i])) i++;
    if (i >= str.length) break;
    if (str[i] === '"') {
      let out = '';
      i++;
      while (i < str.length && str[i] !== '"') {
        if (str[i] === '\\' && i + 1 < str.length) i++;
        out += str[i++];
      }
      i++;
      tokens.push(out);
    } else {
      let start = i;
      while (i < str.length && !/\s/.test(str[i])) i++;
      tokens.push(str.slice(start, i));
    }
  }
  const name = tokens.shift() || '';
  const args = {};
  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t];
    if (tok === '--') {
      args['--'] = tokens.slice(t + 1).join(' ');
      break;
    }
    if (/^-[A-Za-z]$/.test(tok)) {
      args[tok.slice(1)] = tokens[t + 1] ?? '';
      t++;
    }
  }
  return { name, args };
}

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function xmlUnescape(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
    const l = e.toLowerCase();
    if (l === 'amp') return '&';
    if (l === 'lt') return '<';
    if (l === 'gt') return '>';
    if (l === 'quot') return '"';
    if (l === 'apos') return "'";
    if (l.startsWith('#x')) return String.fromCodePoint(parseInt(l.slice(2), 16));
    return String.fromCodePoint(parseInt(l.slice(1), 10));
  });
}

/** Returns the attributes of the root element (e.g. <init ...>) or null. */
function rootElement(xml) {
  const m = /^\s*(?:<\?xml[^>]*\?>\s*)?<([A-Za-z_][\w:.-]*)((?:\s+[^\s=>/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*\/?>/.exec(xml);
  if (!m) return null;
  const attrs = {};
  const re = /([^\s=>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let a;
  while ((a = re.exec(m[2]))) attrs[a[1]] = xmlUnescape(a[2] ?? a[3]);
  return { name: m[1], attrs };
}

/** Routing key of an Xdebug init packet: cloud user id, else IDE key. */
function initRoutingKey(xml) {
  const root = rootElement(xml);
  if (!root || root.name !== 'init') return null;
  return root.attrs['xdebug:userid'] || root.attrs.idekey || null;
}

function cloudResponse(command, transactionId, key, error) {
  const base = `<${command} ${NS} transaction_id="${xmlEscape(transactionId)}"`;
  if (error) {
    return buildFrame(
      `${base} success="0"><error id="${error.code}"><message><![CDATA[${error.message}]]></message></error></${command}>`
    );
  }
  return buildFrame(`${base} success="1" userid="${xmlEscape(key)}"/>`);
}

// CRC-32 (IEEE), as used by Xdebug to pick the cloud host letter.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(str) {
  const buf = Buffer.from(str, 'utf8');
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** The hostname Xdebug (and IDEs) dial for a given cloud id. */
function cloudHost(key) {
  return `${String.fromCharCode(97 + (crc32(key) & 0x0f))}.cloud.xdebug.com`;
}

/** Xdebug treats a 36-char 8-4-4-4-12 trigger value/idekey as a cloud id. */
function looksLikeCloudId(key) {
  return key.length === 36 && key[8] === '-' && key[13] === '-' && key[18] === '-' && key[23] === '-';
}

/**
 * A key that Xdebug will NOT mistake for a cloud id, usable as idekey /
 * XDEBUG_SESSION trigger value with xdebug.client_host.
 */
function generateKey() {
  return `oxc-${crypto.randomBytes(16).toString('hex')}`;
}

function generateCloudId() {
  return crypto.randomUUID();
}

const KEY_RE = /^[\x21-\x7e]{1,128}$/;
function isValidKey(key) {
  return typeof key === 'string' && KEY_RE.test(key);
}

module.exports = {
  FrameParser,
  buildFrame,
  parseCommand,
  xmlEscape,
  rootElement,
  initRoutingKey,
  cloudResponse,
  crc32,
  cloudHost,
  looksLikeCloudId,
  generateKey,
  generateCloudId,
  isValidKey,
};
