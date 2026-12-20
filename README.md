# open-xdebug-cloud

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
- **Status page and health check** on port 8080, for Coolify.

## 1. Deploy the relay with Coolify

1. Push this repository to your Git host.
2. In Coolify: **+ New → Public/Private Repository** → choose the repo → **Build Pack: Docker Compose** (it uses `docker-compose.yml`).
3. On the `relay` service, set the **domain** to `https://xdebug.example.com:8080`. The `:8080` tells Coolify which container port to proxy; it serves the status page.
4. Optional environment variables (see [Configuration](#configuration)): `PUBLIC_HOST=xdebug.example.com`, `ALLOWED_KEYS=…`.
5. Deploy. Then **open TCP ports 9020 and 9021** in your server firewall or cloud security group. They are raw TCP, published directly, not through Coolify's HTTP proxy.
6. Open `https://xdebug.example.com`. The page shows the TLS fingerprint and generates a key with ready-to-paste config.

The generated certificate is stored in the `relay-data` volume, so its fingerprint survives redeploys.

**Without Coolify:** `docker compose up -d --build`, or `PUBLIC_HOST=xdebug.example.com npm start` on any machine with Node and `openssl`.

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
npm install -g github:george-garzon/open-xdebug-cloud   # or: git clone … && node bin/oxc.js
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
| `INIT_TIMEOUT_MS` | 10000 | Time a new connection has to identify itself |
| `MAX_LISTENERS_PER_KEY` | 16 | Idle IDE connections allowed per key |
| `QUIET` | off | Disable logs |

HTTP endpoints: `/` status and setup page; `/health`; `/api/status` (counts only, or `?key=…` to check whether an IDE is registered for your key).

## Security notes

- Anyone who knows a key can register as its IDE or send it debug sessions. Use long random keys, and set `ALLOWED_KEYS` if the relay is shared.
- The Xdebug port (9020) is plain TCP, because Xdebug can't speak TLS. Debug traffic between PHP and the relay can include source code and variable values. Keep the relay close to your PHP hosts, or restrict 9020 by firewall to their IPs.
- The relay never stores session data, and its logs show only masked keys.

## How it works

DBGp sessions are initiated by Xdebug with an `<init>` packet. The relay reads that first packet and takes the routing key from `xdebug:userid` (cloud mode) or `idekey` (normal mode). It hands the connection to an idle IDE-side connection that registered with `cloudinit -i 1 -u <key>`, and from then on pipes bytes both ways untouched. Each IDE-side connection carries one session. `cloudstop -u <key>` drops a key's registrations. No IDE registered for the key? The relay closes the connection at once, and PHP carries on without debugging.

## Development

```sh
npm test                                     # end-to-end tests with a fake engine and IDE
XDEBUG_PORT=19020 IDE_PORT=19021 HTTP_PORT=18080 DATA_DIR=./data npm start
```

## License

MIT
