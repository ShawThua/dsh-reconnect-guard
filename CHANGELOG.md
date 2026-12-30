# Changelog

## 0.1.2 — 2026-12-30

Documentation only; `index.js` and `client.js` are unchanged.

- README (English and Chinese): a new "single-Host web setup" section near the
  top lists all three plugins of the suite (dsh-web-updater,
  dsh-draft-persistence, dsh-reconnect-guard) and links the suite overview in
  dsh-web-updater's docs; the "Related plugins" section now also points to it.

## 0.1.1 — 2026-12-30

Trusted-publishing validation release. No runtime or behaviour changes from
0.1.0.

- Publish through GitHub Actions OIDC with provenance, validating the npm
  Trusted Publisher configuration (repository `ShawThua/dsh-reconnect-guard`,
  workflow `release.yml`).

## 0.1.0 — 2026-12-30

First public release.

- Configurable portal entries: the Host row takes `portalUrls` (absolute
  `http://` / `https://` URLs, e.g. `https://<host>:9443/?go=1`), trimmed,
  deduplicated in order, capped at 8, invalid entries ignored. An empty list
  leaves the plugin inert — nothing is hardcoded.
- Host half: `GET /dsh-reconnect-guard/config` returns
  `{ ok: true, portalUrls: [...] }` to loopback peers (405 for non-GET, 403 for
  non-loopback), alongside the existing `/health`, `/events`, `/event` routes.
- Client half: fetches the config at startup and waits for it (or its timeout)
  before the first probe. A candidate is kept only when its hostname equals the
  page's hostname (the port may differ), plus loopback entries when the page is
  on a loopback origin. Unconfigured, unknown origin, or an unreachable config
  endpoint means the module stays inert.
- Evidence log unchanged: one JSONL line per `armed` / `redirect` / `returned`
  under `$DSH_HOME/logs/dsh-reconnect-guard/events.log`, query strings stripped.
- Packaging: MIT license, English and Chinese README, plugin-list metadata,
  detail document with a feature image, icon, CI and release workflows.
