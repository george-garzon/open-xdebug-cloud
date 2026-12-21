# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0]

### Added

- `STATUS_PASSWORD` (and `STATUS_USER`, default `admin`): HTTP basic auth for the status page, `/api/status` and `/metrics`. `/health` stays open. Failed logins are limited to 10 per minute per client. The relay logs at startup when the status page is public.

### Security

- `TRUST_PROXY` took the client address from the leftmost `X-Forwarded-For` entry, which clients can forge, so the per-client rate limits could be bypassed. It now counts proxies from the right: `TRUST_PROXY` is the number of proxies in front of the relay (`true` = 1).

## [0.1.1]

### Fixed

- The bridge logged an empty `relay connection error:` when every address of the relay's hostname failed (IPv4 and IPv6). It now shows each address with its error code, and a hint: firewall or proxied DNS for timeouts, relay not running for refused connections.

### Documentation

- README: a Cloudflare-proxied hostname cannot carry the raw TCP ports. Use a DNS-only record.

## [0.1.0]

First public release.

### Added

- DBGp relay that speaks the Xdebug Cloud protocol (`cloudinit` / `cloudstop`), routing sessions by `xdebug:userid` (native cloud mode) or `idekey` (bridge mode).
- `oxc bridge`: connects any IDE listening locally (PhpStorm, VS Code, …) to the relay, with a connection pool for concurrent requests.
- TLS on the IDE port with a generated self-signed certificate, pinned by the bridge by SHA-256 fingerprint. Bring-your-own certificate supported.
- `ALLOWED_KEYS` allowlist, and a startup warning when it is not set.
- Limits: unidentified connections on both ports (`MAX_PENDING_XDEBUG`), idle IDE connections per key, and per-client rate limiting of `/api/status?key=` lookups (`KEY_LOOKUPS_PER_MINUTE`, `TRUST_PROXY`).
- Idle debug sessions are closed after `SESSION_IDLE_TIMEOUT_MS` (default 1 hour).
- Status page with setup snippets, `/health`, `/api/status` and Prometheus `/metrics`.
- `oxc healthcheck` for Docker health checks; works with any `HTTP_PORT`, including `off`.
- Docker image and Coolify-ready `docker-compose.yml`.
- launchd and systemd examples for running the bridge in the background (`contrib/`).
- End-to-end tests against real PHP + Xdebug 3.1 to 3.5 in Docker.

[Unreleased]: https://github.com/george-garzon/open-xdebug-cloud/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/george-garzon/open-xdebug-cloud/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/george-garzon/open-xdebug-cloud/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/george-garzon/open-xdebug-cloud/releases/tag/v0.1.0
