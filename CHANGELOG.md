# Changelog

All notable changes to the Maypop SDK are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project uses [Semantic Versioning](https://semver.org/).

## 1.16.0 - 2026-12-31

### Changed

- The badge on published app pages and the app shell says `Hosted on Maypop` for apps built outside Studio, and `Made with Maypop` for every other app.

## 1.15.0 - 2026-12-31

### Added

- `maypop.ai.audio()` types accept `kind`, and `duration_seconds` and `loop` for sound effects.

### Changed

- `maypop.ai.image()` types accept the `lite`, `smart` and `pro` tiers. `fast` and `quality` still work as deprecated names for `lite` and `pro`.
- `maypop.share()` can be called without a `path`, or with `"/"`, to share the app's main screen, and `maypop.link.to("/")` returns the same link as `maypop.link.to()`.

### Fixed

- AI calls that send data, such as `maypop.ai.audio.transcribe`, no longer fail with a 403 on the local dev server.
- The local sandbox now grants multiplayer scopes and serves the local multiplayer rendezvous routes so `maypop.multiplayer` works without `maypop/forbidden`.

## 1.14.0 - 2026-12-28

### Added

- Server functions accept `access = "signed_in"`, and the local dev host can act as a signed-in visitor with `viewer.session` set to `"guest"` in `dev.json`.
- `maypop.haptics` plays short tactile feedback with `impact()`, `selection()` and `notification()`: native haptics in Maypop's iPhone and Android apps, and a short vibration in browsers that support it.
- `maypop.kv.seed(prefix, entries)` adds starter or sample entries once, after the first sync, and never replaces or restores an entry someone changed or deleted.
- The SDK tells the Maypop app whether an app's `maypop.kv` changes are waiting to upload, uploading, saved or refused.
- The SDK can start from a session the Maypop app saved: `maypop.kv` reads and saves on the device, then uploads when a connection returns.
- `maypop.share()` accepts an optional `text` to send with the link, and works in Maypop's iPhone and Android apps.

### Changed

- The `Made with Maypop` badge links to the app's plain address and adds its referral parameters only when clicked.
- `maypop.link.to(path)` now returns `/app/<app>/p/<path>` links inside Maypop, and older `?launchPath=` links still open.
- The package homepage and README link to the Maypop site and documentation.
- A `maypop.kv` change that Maypop uploads while your app is closed and refuses now shows its notice and fires `writerefused` the next time the app opens.
- In the local dev host, an anonymous viewer who signs in as a `writer` now gets a guest session, as on a public app, so functions with `access = "member"` refuse them.
- An app saved on the device starts up to three seconds sooner when the device is connected but Maypop doesn't answer.

### Fixed

- A refused request now reports the reason the server gave instead of always saying a scope is missing.
- `maypop.kv` uploads a large offline queue in parts, refuses a write the server can't read without holding up the others, and keeps changes on the device when Maypop turns away the whole upload.
- The `ai.image` and `ai.video` type docs now describe the higher-detail default image and which clips always include sound.

## 1.13.0 - 2026-12-22

### Changed

- The `maypop.ai.decide` types and docs describe `video_url` parts in `state` (inline base64 mp4, mpeg, mov or webm) and the 24 MiB request limit.
- The Made with Maypop badge draws the refined Maypop mark, with finer dots.

### Fixed

- The local sandbox and app shell now let interactive apps request pointer lock.
- Standalone apps now bypass the cache worker for `/_maypop/*` navigation callbacks, resolve `maypop.signOut()` immediately after a session is revoked, and close the KV poke stream before sign-out so no stale pull fires.
- Drive writes and saved-data refusals now say when the app's storage is full, using the server's message when it sends one.

## 1.12.1 - 2026-12-17

### Fixed

- Standalone SDK repository tests no longer depend on external monorepo backend files, allowing the package test suite to pass cleanly in isolation.

## 1.12.0 - 2026-12-17

### Added

- Added `maypop.standalone` and `maypop.signOut()`, refreshed `maypop.user` on identity changes, and added `"standalone": true` local sandbox simulation.
- Standalone apps opened at their own public address now support `maypop.apps.open()`, `maypop.share()`, `maypop.mcp.request()`, and Maypop's out-of-credits notice on `maypop/ai-limit` (`maypop.group.openSettings()` rejects with `maypop/unsupported` there).
- Added `maypop.mcp.request()` so viewers can connect their own personal accounts; discovery and tool lists default to shared connections and accept `scope` for personal connections, including `"scope": "personal"` in local MCP fixtures.
- Added `maypop.language` and the `languagechange` event to follow the viewer's language.
- Added `maypop.session.isPreview` to detect template previews where KV and Drive changes last until reload, and live Explore card previews where `maypop.ready()` resolves without a session (`maypop.preview` is `true`, `user` is `null`, and session-only calls reject with `maypop/read-only`).
- Refused KV writes roll back and fire `maypop.on("writerefused", …)` with the key, value, and reason.
- Published app pages and the app shell show a dismissible `Made with Maypop` badge in the corner when enabled by the app owner.
- Added the `@basilica-digital/maypop-sdk/sandbox` entry exporting `createMaypopSandboxRuntime` for hosting local Maypop apps in Node.

### Changed

- The `Made with Maypop` badge opens its link in the same tab with a short exit animation (modified clicks still open a new tab).
- Activity reported to Maypop now marks whether a viewer's own input caused it, so script-driven events do not mark someone as online.

### Fixed

- Public and unlisted apps opened directly on their standalone domain or shell start a guest session automatically without duplicate bridge requests when the host already supplies a session.
- `maypop.link.to()` returns the app's link inside the native app and on the app's own public address, and `navigator.share` / `navigator.clipboard.writeText` replace an app's internal address with its clean link.
- KV writes that finish saving survive closing or navigating away before the next sync, and the local dev sandbox rolls back refused KV writes and fires `writerefused` instead of retrying forever.
- Only HTTP 402 responses with the `quota_exceeded` error code map to `maypop/ai-limit`, and the hosted shell forwards `maypop/ai-limit` refusals to the host app.
- Apps recover from temporary connection failures while loading the viewer session or shared data, the hosted shell retries when the session bridge arrives after startup, and the app cache worker leaves private apps' versioned files to the browser so they keep sign-in cookies.

## 1.11.1 - 2026-12-08

### Fixed

- The local SDK sandbox accepts KV policies with entitlement rules when strict storage is enabled.

## 1.11.0 - 2026-12-02

### Changed

- The app cache worker keeps an app's versioned JavaScript and CSS files (`?v=` URLs) on the device when the host confirms the revision that served them.
- The local sandbox accepts the KV policy presets `shared_app_data` and `everyone_reads_admins_write`, alongside the older `shared_group_data` and `group_read_admin_write`.
- `maypop.ready()` resolves as soon as the host hands over the session, without a separate `/app-api/me` request when the host already includes the viewer.
- The app host shell no longer accepts a `?b=` bootstrap token in its URL. It opens an app only from an existing session.

### Fixed

- The SDK takes `maypop:init`, `maypop:theme`, and `maypop:activity-init` only from the page that embeds the app, so a window the app opens cannot redirect its API calls or stop its active-time count.
- A synced app makes one KV pull when it starts instead of two.

## 1.10.0 - 2026-11-26

### Added

- Apps can sell their products with `maypop.purchase()`, list them with display prices with `maypop.products()`, and read what the viewer owns with `maypop.owned()` and the `ownedchange` event (`useMaypopOwned()` in React). Maypop shows its own purchase sheet; on a host that cannot sell, each call resolves `unavailable` instead of waiting.
- In Maypop's Android app, `maypop.purchase()`, `maypop.products()` and `maypop.owned()` answer `unavailable` with reason `platform` at once instead of after a wait.

### Changed

- The `ai.stream` documentation says reply text is markdown and shows it going through a markdown renderer.

### Fixed

- When an app's file storage is full, the error now says the app's storage is full rather than the group's, and the `viewer.role`, `Member.role` and `members()` docs describe the app's real audience: its author, the groups and people it is shared with, and, for someone with neither, the link's role (`view` gives `reader`, `use` gives `writer`, `reader` while signed out).
- Inside the Maypop Android app, the app shell now passes `maypop.apps.open()` to the app around it instead of leaving it unanswered until the call timed out, and a shell opened in a browser tab refuses it at once with `maypop/unsupported`.

## 1.9.1 - 2026-11-18

### Fixed

- In a shell opened in its own browser tab, the camera, microphone and location card remembers Allow and Don't allow across reloads until the tab closes. A duplicated tab, or a window the app opens, keeps the same answers; a tab you open fresh asks again. Allow this time still answers one request only.

## 1.9.0 - 2026-11-17

### Added

- Apps can discover unavailable integrations and handle connection failures with a typed error.
