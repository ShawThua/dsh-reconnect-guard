# dsh-reconnect-guard

[![CI](https://github.com/ShawThua/dsh-reconnect-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/ShawThua/dsh-reconnect-guard/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-reconnect-guard.svg)](https://www.npmjs.com/package/dsh-reconnect-guard)

Keep an open **DSH web** tab usable across a Host restart: when the page starts
answering `401` because its launch token died with the previous Host process,
send it through your portal's landing page to pick up a fresh token.

English | [中文](README.zh-CN.md)

## The single-Host web setup

This plugin is one of three written for the same setup — one always-on DSH web
Host (`dsh web --profile web`) used from a PC browser and a phone. They are
independent packages; install any subset.

- [dsh-web-updater](https://github.com/ShawThua/dsh-web-updater) — check, download, verify, and install DSH nightly updates from the web GUI, then restart the Host (Windows).
- [dsh-draft-persistence](https://github.com/ShawThua/dsh-draft-persistence) — keep unsent composer drafts per Session on the Host so they survive a reload, a Session switch, or a Host restart.
- **[dsh-reconnect-guard](https://github.com/ShawThua/dsh-reconnect-guard)** (this one) — after a Host restart, send a tab whose launch token is dead (401) through a configured portal to get a fresh one.

How the three fit together around a Host restart: [the setup overview](https://github.com/ShawThua/dsh-web-updater/blob/main/docs/SETUP.md) · [中文](https://github.com/ShawThua/dsh-web-updater/blob/main/docs/SETUP.zh-CN.md)

## The setup this comes from

One machine runs the only DSH Host (`dsh web --profile web`) and is opened from
a browser on the PC and from a phone through Tailscale. On every start the Host
prints a new launch token; an already-open tab keeps the old one, every request
answers `401`, the SPA renders nothing, and the tab stays black until the user
closes it and re-enters through the portal. This plugin does that last step
automatically.

It is not a new kind of authentication. The portal is the piece that knows the
current token; this plugin only knows how to send the tab there.

## Why this exists

`dsh web` mints a new launch token on every start. A tab that was open before
the restart still carries the old one in its URL. Nothing in the SPA turns a
`401` into a re-login, so the page just goes blank. Reloading does not help
either — the token in the address bar is the dead one.

## What it does

- Probes the Host with a cheap `HEAD /` every 15 seconds (paused while the tab
  is hidden, immediate when it becomes visible again).
- Only a `401` triggers anything; a network error (the Host is not up) never
  redirects, because the portal has no token then either.
- Waits for a **second** `401` 1.5 s later before acting, so a single blip
  cannot bounce the tab.
- Redirects to the first configured portal entry whose hostname matches the
  page's hostname (the port may differ), probing candidates with a no-cors
  request first and skipping the unreachable ones. On a loopback page
  (`127.0.0.1`, `localhost`, `::1`) loopback entries are accepted as well.
- Sends the tab to the portal's `?go=1` entry, which answers with a 302 to the
  current token and lands back in the app.

## What it does not do

- It never reads, stores, or logs the token. Reported URLs have their query
  string stripped before they leave the page.
- It does not touch sessions, storages, settings, or the Host process.
- It does not guess a portal. With no configuration, or on a host that matches
  no configured entry, the module stays inert — it probes nothing and redirects
  nowhere.

## Requirements

- A **DSH web** Host (`dsh web --profile web`). The plugin is not used by the
  Desktop shell.
- A portal that serves `?go=1` (302 to the current launch token and back to the
  app). Tailscale Serve in front of the Host is the setup this was written
  against; the plugin itself only needs the portal URL.
- Node `^22.19.0 || >=24.0.0` for the Host half. No runtime dependencies, no
  build step: both halves are plain JS.

## Install

```bash
dsh plugin --profile web add dsh-reconnect-guard
```

Or use the plugin manager (Settings → Plugins, or the `plugin_manager` agent
tool) with the package name `dsh-reconnect-guard`.

Use the plugin manager to add the bundle; do not hand-edit the profile's
`package.json` — the manager owns it.

### Configure the portal

The plugin is inert until you give it at least one portal entry. The bundle
inserts the row `reconnect-guard`; override its `config` in your profile's
`cordis.patch.yml`:

```yaml
- id: reconnect-guard
  config:
    portalUrls:
      - 'https://your-host.example.ts.net:9443/?go=1'
      - 'http://127.0.0.1:8444/?go=1'
```

`portalUrls` is a list of absolute `http://` / `https://` URLs. Entries are
trimmed, invalid ones are ignored, duplicates are dropped (first one wins) and
at most the first 8 are kept. A matching entry must have the same hostname as
the page the tab is on; the port and scheme may differ.

## Evidence log

The Host half exposes a small loopback-only JSONL log so "did the redirect
actually bring the page back?" is answerable after the fact.

| Endpoint | Purpose |
|---|---|
| `GET /dsh-reconnect-guard/config` | `{ ok: true, portalUrls: [...] }` — the normalized list the client uses |
| `GET /dsh-reconnect-guard/health` | `{ ok, events, file }` |
| `GET /dsh-reconnect-guard/events` | the last 50 events |
| `POST /dsh-reconnect-guard/event` | append one event |

The routes answer loopback peers only (`403` otherwise) and non-GET calls on
the read routes answer `405`. Events are written to
`$DSH_HOME/logs/dsh-reconnect-guard/events.log`, one JSON object per line,
rotating to `events.log.1` at 256 KB. The client posts with
`navigator.sendBeacon` (falling back to `fetch` with `keepalive`).

| Field | Meaning |
|---|---|
| `ts` | Host timestamp, ISO-8601 |
| `event` | `armed` (a tab loaded the module), `redirect` (it decided to leave), `returned` (that tab came back on a fresh token) |
| `tab` | per-tab id; a `redirect` and its `returned` share it |
| `from`, `to` | URLs with the query string removed |
| `ms` | for `returned`: how long the hop took |
| `note` | `inert` when the module has no matching portal, or a short reason |

Two lines with the same `tab`, a few seconds apart, are the end-to-end proof.

## Development

```bash
npm test       # node test/client.test.mjs && node test/host.test.mjs
npm run check  # node --check index.js && node --check client.js
```

- `test/client.test.mjs` stubs the module loader, `location`, `sessionStorage`
  and `fetch`; it never needs a browser.
- `test/host.test.mjs` drives the route with fake request/response objects and
  writes a real log file into a temp directory.

Do not run `node --test` in a sandbox that denies child-process pipes; run the
two files directly as above.

## Limitations

- Only DSH Web, and only for the portal entries you configure.
- Inert without configuration: no portal URLs means no probing and no redirect.
- A portal entry is chosen by hostname equality only; a page reached through a
  different hostname (a raw LAN IP, say) will not match a tailnet entry.
- The redirect is a full `location.replace`: unsent text in the tab is lost
  when it fires. Draft persistence across reload needs a separate plugin.
- Rate limits are per tab (`sessionStorage`): at most one redirect per 60 s and
  three per hour. Clearing site data resets them.

## Related plugins

- [dsh-web-updater](https://github.com/ShawThua/dsh-web-updater) — update the DSH
  web host from its own web GUI, including the phone link with the current
  launch token.
- [dsh-draft-persistence](https://github.com/ShawThua/dsh-draft-persistence) —
  keep unsent composer drafts on the Host so they survive a reload or a Host
  restart.

Full suite overview: [docs/SETUP.md](https://github.com/ShawThua/dsh-web-updater/blob/main/docs/SETUP.md).

## License

MIT
