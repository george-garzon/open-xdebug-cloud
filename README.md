# open-xdebug-cloud

[![CI](https://github.com/george-garzon/open-xdebug-cloud/actions/workflows/ci.yml/badge.svg)](https://github.com/george-garzon/open-xdebug-cloud/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/open-xdebug-cloud)](https://www.npmjs.com/package/open-xdebug-cloud)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

A self-hosted, open-source DBGp relay that speaks the **Xdebug Cloud protocol**. Run it on your own server (one-click with **Coolify**). PHP apps anywhere (staging, containers, CI, a teammate's laptop) can then step-debug into the IDE on your machine, with no port forwarding, VPN, or SSH tunnels.

> Independent project. Not affiliated with or endorsed by Xdebug or xdebug.cloud. If Xdebug Cloud fits your needs, consider supporting it: it funds Xdebug's development.

```
 PHP + Xdebug ──TCP:9020──▶ ┌──────────────┐ ◀──TLS:9021── oxc bridge ──▶ IDE on 127.0.0.1:9003
 (anywhere)                 │ relay server │                (your laptop)  (PhpStorm, VS Code, …)
                            └──────────────┘ ◀──TLS:9021── VS Code "xdebugCloudToken" (native mode)
```

Both sides connect **out** to the relay, so neither needs to be reachable. Sessions are routed by a **debug key**, which works like a password.

- **Zero dependencies:** Node ≥ 20, standard library only.
- **Two ways to connect.** Use the *bridge* (any IDE, nothing to change in the IDE) or *native cloud mode* (`xdebug.cloud_id` / VS Code `xdebugCloudToken`, wire-compatible with Xdebug Cloud).
- **Concurrent requests:** the bridge keeps a pool of connections, so parallel requests (AJAX, workers) each get a session.
- **TLS on the IDE port:** the relay generates a self-signed certificate on first start, and the bridge pins it by SHA-256 fingerprint. Optional `ALLOWED_KEYS` allowlist.
- **Status page, health check and Prometheus metrics** on port 8080, for Coolify.
- **Tested against real Xdebug** 3.1 to 3.5 on PHP 8.1 to 8.4, in both modes, on every commit.

![Status page with setup snippets](docs/status-page.png)

## 1. Deploy the relay with Coolify

1. Push this repository to your Git host.
2. In Coolify: **+ New → Public/Private Repository** → choose the repo → **Build Pack: Docker Compose** (it uses `docker-compose.yml`).
3. On the `relay` service, set the **domain** to `https://xdebug.example.com:8080`. The `:8080` tells Coolify which container port to proxy; it serves the status page.
4. Environment variables (see [Configuration](#configuration)): `PUBLIC_HOST=xdebug.example.com`, and **`ALLOWED_KEYS=…`**. Without an allowlist the relay accepts any key, and logs a warning at startup.
5. Deploy. Then **open TCP ports 9020 and 9021** in your server firewall or cloud security group. They are raw TCP, published directly, not through Coolify's HTTP proxy.

   > **Using Cloudflare?** A proxied DNS record (orange cloud) only passes HTTP, so ports 9020/9021 time out through it. Add a second, **DNS-only** record (grey cloud) such as `relay.example.com` pointing at the server, use it for `client_host` and `--server`, and set `PUBLIC_HOST` to it. The status page can stay on the proxied name.
6. Open `https://xdebug.example.com`. The page shows the TLS fingerprint and generates a key with ready-to-paste config.

The generated certificate is stored in the `relay-data` volume, so its fingerprint survives redeploys.

**Without Coolify:** use the published image,

```sh
docker run -d --name oxc --restart unless-stopped \
  -p 9020:9020 -p 9021:9021 -p 8080:8080 -v oxc-data:/data \
  -e PUBLIC_HOST=xdebug.example.com -e ALLOWED_KEYS=oxc-your-key \
  ghcr.io/george-garzon/open-xdebug-cloud:latest
```

or `docker compose up -d --build` in a clone, or `PUBLIC_HOST=xdebug.example.com npx open-xdebug-cloud server` on any machine with Node ≥ 20 and `openssl`.

## 2. Get a debug key

Generate one on the status page, or:

```sh
node bin/oxc.js key          # oxc-3f9c…  (bridge mode)
node bin/oxc.js key --uuid   # 1b4e28ba-…  (native cloud mode)
```

> ⚠️ For bridge mode, **don't use a UUID-shaped key**. Xdebug treats a 36-character `8-4-4-4-12` trigger value or idekey as an Xdebug Cloud ID and dials `*.cloud.xdebug.com`, ignoring `client_host`.

## 3a. Bridge mode (recommended: any IDE)

**PHP side.** Point Xdebug at the relay:

```ini
xdebug.mode=debug
xdebug.start_with_request=trigger      ; or "yes" to debug every request
xdebug.client_host=xdebug.example.com
xdebug.client_port=9020
xdebug.idekey=oxc-your-key             ; used with start_with_request=yes
```

With `trigger`, the key is the trigger value: `XDEBUG_SESSION=oxc-your-key` as a cookie, GET/POST parameter, or environment variable for CLI scripts. Browser extensions such as "Xdebug helper" let you set it as the IDE key.

**Your machine.** Run the bridge, then click "Start Listening for PHP Debug Connections" (PhpStorm) or start a "Listen for Xdebug" config (VS Code) on port 9003, exactly as you would for local debugging:

```sh
npm install -g open-xdebug-cloud      # or run it without installing: npx open-xdebug-cloud bridge …
oxc bridge --server xdebug.example.com --key oxc-your-key \
  --fingerprint AB:CD:…   # from the status page or the relay's logs
```

| Option | Env | Default |
|---|---|---|
| `--server host[:port]` | `OXC_SERVER` | port 9021 |
| `--key` | `OXC_KEY` | none |
| `--ide [host:]port` | `OXC_IDE` | `127.0.0.1:9003` |
| `--fingerprint sha256` | `OXC_FINGERPRINT` | none. Required for a self-signed relay cert unless `--insecure` is passed |
| `--insecure` | `OXC_INSECURE=1` | off |
| `--pool n` | `OXC_POOL` | 2 (sessions that can start at the same moment; the pool refills immediately) |
| `--no-tls` | `OXC_TLS=0` | TLS on |

If you use a real certificate (`TLS_CERT_FILE`/`TLS_KEY_FILE`), the bridge verifies it normally and needs no fingerprint.

Path mappings work as usual: configure them in the IDE (PhpStorm: *Servers*; VS Code: `pathMappings`).

**Run the bridge in the background.** Examples are in [`contrib/`](contrib/): a launchd agent for macOS ([`com.open-xdebug-cloud.bridge.plist`](contrib/com.open-xdebug-cloud.bridge.plist)) and a systemd user service for Linux ([`oxc-bridge.service`](contrib/oxc-bridge.service)). The bridge reconnects to the relay on its own, so it can stay running all day.

## 3b. Native cloud mode (drop-in for Xdebug Cloud)

Xdebug and the VS Code extension hard-code the host `<letter>.cloud.xdebug.com` (letter = CRC32 of the ID) and ports 9020/9021. Resolve that one hostname to your relay and everything else is the original protocol:

```sh
node bin/oxc.js host 1b4e28ba-2fa1-41d2-883f-0016d3cca427   # -> e.g. k.cloud.xdebug.com
```

```yaml
# PHP app's docker-compose.yml
services:
  php:
    environment:
      XDEBUG_CONFIG: "cloud_id=1b4e28ba-2fa1-41d2-883f-0016d3cca427"   # or xdebug.cloud_id in php.ini
    extra_hosts:
      - "k.cloud.xdebug.com:203.0.113.10"   # your relay's IP
```

For VS Code, add `"xdebugCloudToken": "1b4e28ba-…"` to the launch config and the same line to `/etc/hosts` on your machine. The extension does not check the relay's certificate in this mode. For PhpStorm, use the bridge: its built-in cloud client expects xdebug.com's certificate.

In this mode, Xdebug always dials port 9020, so keep the relay's public Xdebug port at 9020.

## Configuration

| Variable | Default | |
|---|---|---|
| `PUBLIC_HOST` | request host | Hostname shown in setup snippets, and the certificate CN |
| `ALLOWED_KEYS` | (any) | Comma-separated allowlist of keys. Recommended for shared servers |
| `XDEBUG_PORT` / `IDE_PORT` / `HTTP_PORT` | 9020 / 9021 / 8080 | Container ports. `HTTP_PORT=off` disables HTTP |
| `IDE_TLS` | `true` | `false` serves the IDE port as plain TCP |
| `TLS_CERT_FILE` / `TLS_KEY_FILE` | (generated) | Bring your own certificate (PEM) |
| `DATA_DIR` | `/data` | Where the generated certificate is kept |
| `XDEBUG_PUBLIC_PORT` / `IDE_PUBLIC_PORT` | (the container ports) | Ports clients use, if Docker publishes them on different ones. Shown on the status page. `docker-compose.yml` sets them from the same variables it publishes with |
| `INIT_TIMEOUT_MS` | 10000 | Time a new connection has to identify itself |
| `MAX_LISTENERS_PER_KEY` | 16 | Idle IDE connections allowed per key |
| `MAX_PENDING_XDEBUG` | 1024 | Xdebug connections allowed at once that haven't sent their `init` packet yet |
| `SESSION_IDLE_TIMEOUT_MS` | 3600000 (1 h) | Close a debug session after this long with no traffic in either direction. `0` disables |
| `KEY_LOOKUPS_PER_MINUTE` | 30 | Per-client limit for `/api/status?key=…`. `0` disables |
| `TRUST_PROXY` | `false` (`true` in `docker-compose.yml`) | Number of reverse proxies in front of the HTTP port (`true` = 1), used to find the client's address in `X-Forwarded-For` for the rate limits. Only enable it behind a proxy. Don't count a CDN such as Cloudflare if the page is also reachable without it: a too-high value lets clients forge their address. Too low only makes clients behind the CDN share a limit |
| `STATUS_PASSWORD` | (none: public) | Require HTTP basic auth for `/`, `/api/status` and `/metrics`. `/health` stays open for health checks. After 10 failed logins in a minute, a client is refused for the rest of that minute |
| `STATUS_USER` | `admin` | Username for `STATUS_PASSWORD` |
| `QUIET` | off | Disable logs |

HTTP endpoints (all but `/health` require a login when `STATUS_PASSWORD` is set):

- `/`: status and setup page.
- `/health`: liveness check. The image's `HEALTHCHECK` runs `oxc healthcheck`, which follows `HTTP_PORT` and falls back to a TCP check when HTTP is off.
- `/api/status`: counts only, or `?key=…` to check whether an IDE is registered for your key (rate limited).
- `/metrics`: Prometheus metrics (`oxc_active_sessions`, `oxc_sessions_total`, `oxc_unrouted_total`, `oxc_rejected_total`, …). Counts only, never keys.

## Security notes

- Anyone who knows a key can register as its IDE or send it debug sessions. Use long random keys, and **set `ALLOWED_KEYS`** unless ports 9020/9021 are firewalled to hosts you trust. Without it, anyone can use your server as a relay.
- The Xdebug port (9020) is plain TCP, because Xdebug can't speak TLS. Debug traffic between PHP and the relay can include source code and variable values. Keep the relay close to your PHP hosts, or restrict 9020 by firewall to their IPs.
- The relay never stores session data, and its logs show only masked keys.
- The status page shows no secrets (counts, host, ports and the certificate fingerprint, which every TLS client receives anyway), but you can hide it with `STATUS_PASSWORD`. Serve it over HTTPS, as Coolify does, so the password isn't sent in the clear.
- Connection limits, the idle timeout and the rate limit on key lookups bound what an unauthenticated client can do. Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## Compatibility

| | Status |
|---|---|
| Xdebug 3.1.6, 3.3.2, latest (3.5) on PHP 8.1 to 8.4 | ✅ Automated: real Xdebug in Docker, both modes, every commit (`npm run test:integration`) |
| Any DBGp IDE via the bridge (PhpStorm, VS Code PHP Debug, …) | The bridge hands the IDE an unmodified Xdebug session on port 9003. Tested with a scripted DBGp client |
| VS Code PHP Debug, `xdebugCloudToken` (native mode) | Handshake tested with a client mimicking the extension |
| Xdebug 2 | ❌ No cloud support. Bridge mode may work via `xdebug.remote_host`, but it is untested |

Tried it with an IDE or version not listed? Please [open an issue](https://github.com/george-garzon/open-xdebug-cloud/issues) either way.

## How it works

DBGp sessions are initiated by Xdebug with an `<init>` packet. The relay reads that first packet and takes the routing key from `xdebug:userid` (cloud mode) or `idekey` (normal mode). It hands the connection to an idle IDE-side connection that registered with `cloudinit -i 1 -u <key>`, and from then on pipes bytes both ways untouched. Each IDE-side connection carries one session. `cloudstop -u <key>` drops a key's registrations. No IDE registered for the key? The relay closes the connection at once, and PHP carries on without debugging.

## Development

```sh
npm test                                     # end-to-end tests with a fake engine and IDE
npm run test:integration                     # real PHP + Xdebug in Docker (PHP_VERSION, XDEBUG_VERSION to choose)
XDEBUG_PORT=19020 IDE_PORT=19021 HTTP_PORT=18080 DATA_DIR=./data npm start
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [changelog](CHANGELOG.md).

## License

MIT
