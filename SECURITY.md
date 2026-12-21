# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report them privately through GitHub: on this repository, go to **Security → Report a vulnerability** ([private advisory form](https://github.com/george-garzon/open-xdebug-cloud/security/advisories/new)). Include what you found, how to reproduce it, and the version or commit you tested.

You can expect an acknowledgement within a week. Once a fix is released, the advisory is published with credit to you, unless you prefer otherwise.

## Supported versions

Only the latest release receives security fixes.

## Scope and threat model

Things the relay is designed to protect:

- **Keys are secrets.** Anyone who knows a key can receive that key's debug sessions, which can include source code and variable values. Keys must not leak through logs, `/metrics` or the status page. Logs show masked keys only.
- **The IDE port uses TLS**, and the bridge pins the relay's certificate.
- **Resource limits.** Unauthenticated clients should not be able to exhaust memory or connections easily (see the `MAX_*` settings).

Known limitations, by design, and not vulnerabilities:

- The Xdebug port (9020) is plain TCP, because Xdebug cannot speak TLS. Restrict it by firewall.
- With `ALLOWED_KEYS` unset, any key is accepted, so anyone who can reach the ports can use the relay.
- In native cloud mode, the VS Code extension does not verify the relay's certificate.

See also the *Security notes* section of the README.
