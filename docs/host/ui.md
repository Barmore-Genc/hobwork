---
title: UI, CSP and native features
description: Dashboard layout, React/Tailwind theme, browser client, CSP/cross-app rules, static/uploads and native bridge in Apple apps.
category: ui
---

# UI, CSP and native features

## Dashboard structure

- A handler-mode hob's UI is optional: `index.html` at hob root and code in `ui/`, built by `hobworkViteConfig()` from `@hobwork/sdk/vite` with Vite to `dist/index.html` and `dist/assets/`. Without `index.html` the build skips UI and clears `dist/index.html`, the hob page shows no app, and the app origin answers 404.
- React + Tailwind template uses `@hobwork/theme` mapping (`ui/index.css` imports Tailwind and theme; `index.html` loads `/theme/theme.css` with `vite-ignore`). Use theme utilities (`bg-bg`, `bg-surface`, `border-border`, `text-fg`, `text-muted`, `bg-accent`, `text-accent-fg`, `text-danger`, ...) instead of fixed colors or `dark:`; pages follow system theme unless root `data-theme="light"|"dark"`.
- Call routes with `api` from `@hobwork/sdk/browser`: `api.get('spools')`, `api.post('spools', body)`, etc. requests `/api/<path>` on app origin with session/CSRF; parses JSON and throws `RouteError` with handler error; `callRoute` is plain fetch. `files.upload(path, file, { onProgress })` for declared uploads.
- Host serves the UI at the hob's app origin (signed-in app session or share links), adds `<base href="/">` if absent, serves `index.html` for extensionless paths (client-side routing), caches `assets/` immutable, serves `/theme/...` and static mounts. `/_hobwork/` is reserved. Old `/p/<hob>/<path>` links redirect to app origin. App-mode hobs own their own UI/HTTP server instead; the host still handles static/uploads/theme/icons before proxying, and `/_hobwork/` stays reserved.

## Security rules (CSP and cross-app)

- Every app-origin response carries a strict CSP: scripts only from app origin (no inline `<script>`, no `eval`, no CDN scripts); connections/images/fonts/styles from own origin plus `data:`/`blob:` images and inline styles. Bundle dependencies with Vite; do not load CDN scripts. Add extra sources in `hobwork.json` `csp` per directive (`script-src`, `style-src`, `img-src`, `font-src`, `connect-src`, `media-src`, `frame-src`, `worker-src`, `manifest-src`, `form-action`; sources are `http(s)://`/`ws(s)://` origins with optional `*.` host, port and path, `data:`/`blob:` where allowed, and `'unsafe-inline'`/`'unsafe-eval'`/`'wasm-unsafe-eval'` only in `script-src`, which weaken protection). Bare `*`, scheme-only sources, nonces and other directives (`frame-ancestors`, `base-uri`, `object-src`, `default-src`) are rejected. Handler CSP on route responses can only tighten (both sent).
- Other hobs' apps cannot send requests to this app (any method, including GET). Allow specific hobs with `"crossAppRequests": ["other-hob"]`; own UI and Hobwork UI need no entry. Webhooks use their own token and are exempt. Requests from other sites/frames refused; app pages may be framed only by Hobwork UI (share links allow framing `*`).
- `iframe` embedding signs in through redirects automatically; UI runs in browser and in Hobwork/Apple apps web view.

## Native features (`@hobwork/sdk/native`)

- Only available inside the Apple Hobwork apps (`native.available` false in browser; calls reject `NativeError` `unavailable`). Feature-detect with `native.has(...)` and keep browser fallback (hide button, use `navigator.clipboard`, `window.print()`). Errors: `unavailable`, `denied`, `cancelled`, `failed`; treat `cancelled` as normal.
- Capabilities: haptics (`lift`, `tick`, `success`, `warning`, `error`, `impact`), print (`native.print.pdf(pdf, { mediaSize, printer, dialog, jobName })`, `printers`, `pickPrinter`), share, clipboard (`read`, `writeText`, `detect`, `paste`), image background removal, text/barcode reading, iPhone search (`spotlight.set([{ id, title, description?, keywords?, url }])`, `remove(ids)`, `clear()`: the hob's own items, up to 500, `url` a path on the hob; a tap opens it; items expire after 30 days, so set them when the page opens; not on Mac or branch previews), widget (`widgets.set({ title, lines, url })`, `clear`), local notifications (`schedule`, `cancel`), app info/appearance, NFC (`read`, `write`, `session`, `onScanned`; remote handoff via `device: 'lastActive'` on iPad/Mac), alarms (`timer`, `reschedule`, `set`, `cancel`, `list`, `on`), camera (`scanCode`, `scan`, `photo`), live activities (`start`, `update`, `end`, `status`), HomeKit (`homes`, `accessories`, `assignRoom`, `rename`, `services`, `get`, `set`), `links.onOpened`, `native.on(event, fn)`.
- Test UI native code with `createFakeBridge({ ... })` from `@hobwork/sdk/native`; call `uninstall()` after.
- Offline: `localStorage`/IndexedDB on app origin survive app restarts in the Hobwork app. Keep last data there and queue writes, sending when requests work again. Service workers do not run in the app web view.
- For drag and drop use pointer events (e.g. `@dnd-kit` with `PointerSensor`), not HTML drag-and-drop (touch broken in app).
- Uploads/large files: use `uploads` in `hobwork.json` and `files.upload`/upload tokens instead of routes (route body 10 MB); serve stored files with `static` mounts rather than routes returning bytes. See [data](data.md).
- Widget/intents/share/appLinks: declare in `hobwork.json` (`widget.route`, `intents`, `share`, `appLinks`); see schema and [handlers](handlers.md). Hob UI libraries: any npm package may be added; prefer platform set.
- Server data, screen addresses and local state: [ui-data](ui-data.md) — TanStack Query, TanStack Router, Zustand with zundo and persist.

See [handlers](handlers.md), [data](data.md) and [tools](tools.md).
