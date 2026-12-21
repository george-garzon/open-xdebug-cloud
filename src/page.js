'use strict';

const { xmlEscape: esc } = require('./dbgp');

function renderStatusPage({ host, status }) {
  const fp = status.tlsFingerprint;
  const data = JSON.stringify({ host, xdebugPort: status.ports.xdebug, idePort: status.ports.ide, fp, tls: status.ideTls })
    .replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Open Xdebug Cloud relay</title>
<style>
  :root { color-scheme: light dark; --bg:#fafaf9; --fg:#1c1917; --mut:#78716c; --line:#e7e5e4; --card:#fff; --acc:#4f46e5; --ok:#15803d; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0c0a09; --fg:#f5f5f4; --mut:#a8a29e; --line:#292524; --card:#1c1917; --acc:#818cf8; --ok:#4ade80; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.55 system-ui, -apple-system, Segoe UI, sans-serif; }
  main { max-width: 860px; margin: 0 auto; padding: 48px 20px 80px; }
  h1 { font-size: 26px; margin: 0 0 4px; letter-spacing: -.01em; }
  h2 { font-size: 17px; margin: 36px 0 10px; }
  p { margin: 6px 0; }
  .sub { color: var(--mut); margin-bottom: 28px; }
  .stats { display:grid; grid-template-columns: repeat(auto-fit, minmax(150px,1fr)); gap: 12px; }
  .stat { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px 16px; }
  .stat b { display:block; font-size: 24px; font-variant-numeric: tabular-nums; }
  .stat span { color: var(--mut); font-size: 13px; }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; background:var(--ok); margin-right:6px; vertical-align: middle; }
  code, pre { font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
  pre { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px 16px; overflow-x:auto; margin: 8px 0 0; white-space: pre; }
  .fp { word-break: break-all; }
  .row { display:flex; gap:8px; flex-wrap: wrap; align-items:center; margin: 10px 0; }
  input { flex: 1 1 320px; font: 14px ui-monospace, Menlo, monospace; padding: 9px 11px; border-radius: 8px; border:1px solid var(--line); background: var(--card); color: var(--fg); }
  button { font: inherit; font-size: 14px; padding: 9px 14px; border-radius: 8px; border: 1px solid var(--line); background: var(--card); color: var(--fg); cursor: pointer; }
  button.primary { background: var(--acc); border-color: var(--acc); color: #fff; }
  .tabs { display:flex; gap: 6px; margin-top: 14px; flex-wrap: wrap; }
  .tabs button[aria-selected="true"] { border-color: var(--acc); color: var(--acc); }
  .note { color: var(--mut); font-size: 13.5px; }
  a { color: var(--acc); }
</style>
</head>
<body>
<main>
  <h1>Open Xdebug Cloud relay</h1>
  <p class="sub"><span class="dot"></span>Running on <code>${esc(host)}</code>. A self-hosted DBGp relay that speaks the Xdebug Cloud protocol. Not affiliated with Xdebug or xdebug.cloud.</p>

  <div class="stats">
    <div class="stat"><b>${status.keysListening}</b><span>keys with an IDE listening</span></div>
    <div class="stat"><b>${status.activeSessions}</b><span>active debug sessions</span></div>
    <div class="stat"><b>${status.sessionsTotal}</b><span>sessions since start</span></div>
    <div class="stat"><b>${status.unroutedTotal}</b><span>connections with no IDE</span></div>
  </div>

  <h2>Endpoints</h2>
  <p>Xdebug (PHP) connects to <code>${esc(host)}:${status.ports.xdebug}</code>. IDEs and the bridge connect to <code>${esc(host)}:${status.ports.ide}</code>${status.ideTls ? ' over TLS' : ' (plain TCP)'}.</p>
  ${fp ? `<p>TLS certificate SHA-256 fingerprint. Pin it in the bridge with <code>--fingerprint</code>:</p><pre class="fp">${esc(fp)}</pre>` : ''}

  <h2>Your debug key</h2>
  <p class="note">The key routes Xdebug connections to your IDE, so treat it like a password. It is generated in your browser and never sent to the server.</p>
  <div class="row">
    <input id="key" spellcheck="false" autocomplete="off" placeholder="oxc-…" aria-label="Debug key">
    <button class="primary" id="gen">Generate key</button>
    <button id="copy">Copy</button>
  </div>
  <div class="tabs" role="tablist">
    <button role="tab" data-tab="bridge" aria-selected="true">Bridge (any IDE)</button>
    <button role="tab" data-tab="native">Native cloud mode</button>
  </div>
  <div id="out"></div>
  <p class="note" style="margin-top:28px">JSON status: <a href="/api/status">/api/status</a> (add <code>?key=…</code> to check whether your IDE is registered). Health check: <a href="/health">/health</a>. Prometheus: <a href="/metrics">/metrics</a>.</p>
</main>
<script>
const C = ${data};
const $ = (s) => document.querySelector(s);
const T = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (s) => { let c = 0xffffffff; for (const b of new TextEncoder().encode(s)) c = T[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const cloudHost = (k) => String.fromCharCode(97 + (crc32(k) & 15)) + '.cloud.xdebug.com';
const hex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');
let tab = 'bridge';
function render() {
  const raw = $('#key').value.trim();
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw);
  const key = raw || (tab === 'native' ? '<your-uuid-key>' : '<your-key>');
  const pin = C.tls ? (C.fp ? ' \\\\\\n  --fingerprint ' + C.fp : ' --insecure') : ' --no-tls';
  let html = '';
  if (tab === 'bridge') {
    html += '<p>1. PHP side: point Xdebug at the relay.</p><pre>' + esc(
      'xdebug.mode=debug\\nxdebug.start_with_request=trigger   ; or yes\\nxdebug.client_host=' + C.host + '\\nxdebug.client_port=' + C.xdebugPort + '\\nxdebug.idekey=' + key) + '</pre>';
    if (isUuid) html += '<p class="note"><b>Warning:</b> Xdebug treats a UUID-shaped idekey as an xdebug.cloud ID and ignores client_host. Use a generated <code>oxc-…</code> key for this mode.</p>';
    html += '<p>Trigger it with <code>XDEBUG_SESSION=' + esc(key) + '</code> (cookie, GET or POST parameter, or environment variable).</p>';
    html += '<p>2. Your machine: run the bridge, then start "Listen for Xdebug" in your IDE on port 9003 as usual.</p><pre>' + esc(
      'oxc bridge \\\\\\n  --server ' + C.host + ':' + C.idePort + ' \\\\\\n  --key ' + key + pin) + '</pre>';
  } else {
    const h = raw ? cloudHost(raw) : '<letter>.cloud.xdebug.com';
    html += '<p>Wire-compatible with Xdebug Cloud: use <code>xdebug.cloud_id</code>, and point its hostname at this relay.</p>';
    if (raw && !isUuid) html += '<p class="note">Tip: a UUID key also works as an <code>XDEBUG_SESSION</code> trigger value. Other keys only work through <code>xdebug.cloud_id</code>.</p>';
    html += '<p>1. PHP container: set the cloud id, and resolve its cloud host to the relay.</p><pre>' + esc(
      'xdebug.mode=debug\\nxdebug.cloud_id=' + key + '\\n\\n# docker-compose.yml of your PHP app\\nextra_hosts:\\n  - "' + h + ':<relay-ip>"') + '</pre>';
    html += '<p>2. VS Code (PHP Debug extension): add <code>"xdebugCloudToken": "' + esc(key) + '"</code> to your launch config, and the same hosts entry to <code>/etc/hosts</code>:</p><pre>' + esc('<relay-ip>  ' + h) + '</pre>';
    html += '<p class="note">VS Code does not verify the relay certificate in cloud mode, so self-signed works. PhpStorm should use the bridge instead.</p>';
  }
  $('#out').innerHTML = html;
}
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
$('#gen').onclick = () => {
  $('#key').value = tab === 'native' ? crypto.randomUUID() : 'oxc-' + hex(16);
  render();
};
$('#copy').onclick = () => navigator.clipboard && $('#key').value && navigator.clipboard.writeText($('#key').value);
$('#key').oninput = render;
document.querySelectorAll('[data-tab]').forEach((b) => b.onclick = () => {
  tab = b.dataset.tab;
  document.querySelectorAll('[data-tab]').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
  render();
});
render();
</script>
</body>
</html>
`;
}

module.exports = { renderStatusPage };
