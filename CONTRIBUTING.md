# Contributing

Thanks for helping. Bug reports, fixes, and reports of which IDEs and Xdebug versions work for you are all welcome.

## Ground rules

- **No runtime dependencies.** The relay and bridge use only the Node.js standard library (Node ≥ 20). Please keep it that way.
- **Keys are secrets.** Never log, return or expose a full key. Use `mask()` in logs.
- **Bytes after `init` are not touched.** The relay routes on the first packet, then pipes. Features that need to parse or rewrite DBGp traffic mid-session are probably out of scope. Open an issue first to discuss.

## Development

```sh
npm test                    # unit + end-to-end tests with a fake engine and IDE (fast, no Docker)
npm run test:integration    # real PHP + Xdebug in Docker; needs Docker with Compose v2
PHP_VERSION=8.1 XDEBUG_VERSION=3.1.6 npm run test:integration
```

The integration test publishes the relay on `127.0.0.1:19020/19021/18080`. If those ports are taken, set `OXC_IT_XDEBUG_PORT`, `OXC_IT_IDE_PORT` and `OXC_IT_HTTP_PORT`.

Run a relay locally:

```sh
XDEBUG_PORT=19020 IDE_PORT=19021 HTTP_PORT=18080 DATA_DIR=./data npm start
```

## Pull requests

- Add or update tests for behaviour changes. Protocol changes should be covered by `npm run test:integration`.
- Add a line under `## [Unreleased]` in `CHANGELOG.md`.
- Keep the README in sync with any new option or environment variable.

## Releasing (maintainers)

1. Move the `Unreleased` notes in `CHANGELOG.md` under a new version heading, and bump `version` in `package.json`.
2. Commit, then `git tag vX.Y.Z && git push --follow-tags`.
3. The release workflow tests, then publishes the Docker image to GHCR, the npm package, and a GitHub release.

npm publishing uses [trusted publishing](https://docs.npmjs.com/trusted-publishers), so there is no token to store. It is configured once on npmjs.com, under the package's **Settings → Trusted publishing**: GitHub Actions, repository `george-garzon/open-xdebug-cloud`, workflow `release.yml`. Trusted publishing can only be set up for a package that already exists, so the very first version was published by hand with `npm publish --access public`.

After the first release, make the GHCR package public: on GitHub, open the package (**Packages** on the repository page), then **Package settings → Change visibility → Public**. New packages start private.
