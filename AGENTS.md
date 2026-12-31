# Lamplight (青灯伴读) — Agent Guide

macOS deep-reading app: reads web pages, Markdown, EPUB and PDF; selecting text
streams an AI translation / answer / note into a side panel. Go services +
React 19 frontend in one binary via [mygo](https://mygo.egoist.dev/) (WebView +
native UI). Product copy is Chinese; code and doc comments are English.

## Commands

| Command | What it does |
| --- | --- |
| `bun install` | Install JS deps (see lockfile gotcha below) |
| `bun run dev` | Full desktop app: `mygo dev` starts Vite on `127.0.0.1:5173` and loads it in the webview |
| `bun run dev:web` | Frontend only in a plain browser, with mock Go services (`src/dev-mock.ts`); answers only `mock://article`, needs no model key |
| `bun run typecheck` | `tsc --noEmit` (the only frontend check; there is no JS test runner) |
| `bun run build` | Package the app into `build/`; pass platforms through, e.g. `bun run build -- -platform darwin/arm64,darwin/amd64` |
| `bun run generate` | `mygo generate`: regenerate `src/mygo.ts` typed bindings from the Go services (needs the Go toolchain) |
| `go test ./...` | Go unit tests (hermetic: `httptest`, `t.TempDir()`, no network, no cgo) |
| `LAMPLIGHT_E2E=1 go test -run TestE2E -v .` | E2E driving the real native app (built frontend + real webview bridge). Needs a desktop session (macOS); skips otherwise. Slow. |

Hygiene used in this repo: `gofmt -l`, `go vet`. Go version comes from `go.mod`
(currently 1.27.x; `GOTOOLCHAIN=auto` helps if the local toolchain is older).

## Architecture

```
main.go (native shell: title bar, toolbar, tray, menus, crash recovery)
   └── mygo WebView hosting the React app (src/)
         ⇅  typed bindings (src/mygo.ts) + streaming Channels + events
internal/app  Go services, bound in main.go with mygo.Bind:
   Docs     fetch/parse documents; hidden-window rendering for JS pages;
            Cloudflare challenge handling; loopback asset server for local
            files, EPUB (unpacked + spine joined) and PDF
   LLM      Anthropic Messages API, Grok (xAI) Responses API, or a local
            agent CLI (claude, codex, gemini, ...); streams deltas
   Settings config persistence + page/model proxy
   Session  SQLite (history.db): tabs, per-document results, history, anthology
   Fonts    system font enumeration
   Shell    address/open-external bridge to the native window
```

Frontend↔Go flow worth knowing:

- Go exported methods on the bound services become the API in `src/mygo.ts`
  (`call("Service.Method", ...)`). Streaming results: the Go method takes
  `out *mygo.Channel[string]`; the page passes `new Channel<string>(onDelta)`
  and receives batched text deltas.
- Go→page events (`events.*.on(...)` in `src/mygo.ts`, e.g. `shell:navigate`,
  `shell:files`) carry native UI actions (tray, menus, file drops) into React.
- The reading pipeline: address → `Docs.Fetch` / `Read*` → `FetchedDoc` →
  React renders it (Markdown pipeline or pdf.js) → selection toolbar →
  `LLM.Translate` / `LLM.Ask` streams into results cards.

## Code map

- `main.go` — native window shell; `nativeShell` draws the title bar and drives
  the page via events. Crash recovery reloads a page whose web content process
  died, rate-limited to once per 10s (no reload loops).
- `internal/app/` — one file per service/concern, `*_test.go` beside each.
  Platform splits: `fonts_darwin.go`/`fonts_other.go`,
  `webview_proxy_darwin.go`/`webview_proxy_other.go`.
- `cmd/probe` — minimal probe that this environment can open a mygo window.
  `cmd/fetchdump` — dumps `Docs.Fetch` output to a file for sanitizer testing.
- `src/app.tsx` — tabs, reader area, results panel (the hub; most state lives here).
- `src/doc-*.ts(x)` — document-view features (fonts, scroll, TOC, markup, menu, width).
- `src/markdown-*.ts` — Markdown/EPUB render pipeline (marked, KaTeX, Prism,
  viz-js Graphviz, Obsidian callouts) with `markdown-cache.ts`.
- `src/pdf-view.tsx` — pdf.js reader (lazy per-page loading).
- `src/registry/components/<name>/` — self-contained UI components
  (button, dialog, input, select, skeleton, textarea, tooltip): one `.tsx` +
  `.module.css` per folder, shared tokens in `registry/foundation.css` and
  `motion-tokens.ts`.
- Frontend filenames are kebab-case; styling is CSS Modules.

## Gotchas

- **`src/mygo.ts` is generated — never hand-edit it.** After changing any
  exported method (or its doc comment) on the bound Go services, run
  `bun run generate` and commit the regenerated file. Go doc comments on
  service methods surface as API docs in the bindings, so keep them accurate.
- **Markdown cache version**: `src/markdown-cache.ts` holds `RENDER_VERSION`.
  Bump it whenever the rendered HTML output changes, or readers keep seeing
  stale cached pages (cache key: address + render version + source hash,
  stored via `Session`/`Docs` in SQLite).
- **Lockfiles**: `package-lock.json` is the authoritative lockfile. `bun.lock`
  predates current deps, so `bun install --frozen-lockfile` fails; CI runs
  `npm ci`. `bun install` (without frozen) works locally.
- **Old-WebKit target**: Vite builds with `target: "es2020"` because Intel Macs
  run Safari 15-era WebKit. Missing runtime APIs go in `src/polyfills.ts`.
  Don't introduce newer syntax/APIs without a polyfill.
- **pdf.js data files**: `cmaps`/`standard_fonts` are looked up by name at
  runtime, so they bypass Vite's hashed asset pipeline; a custom plugin in
  `vite.config.ts` serves/copies them under `/pdfjs/`. Keep that prefix in
  sync with `src/pdf-view.tsx`.
- **Import aliases**: `@` → `src/`; `motion/react` is aliased to
  `src/lib/motion-react.ts` (a framer-motion re-export). Registry components
  must import `motion/react` (not `framer-motion` directly).
- **cgo-free Go backend** (purego, modernc sqlite): keep it that way so both
  darwin architectures cross-compile from one machine. `Settings.ApplyProxy`
  must run on the main thread (documented on the binding).
- **Two proxy knobs**: `proxy` (page requests; in manual mode it mirrors the
  entry `activeProxy` picks from the `proxies` list) and `modelProxy` (whether
  model API traffic goes through the page proxy or direct). Don't conflate
  them.
- **E2E discipline**: e2e tests (`e2e_test.go`) drive the real app with
  `httptest` stand-ins for the model API and reset state with the
  `emptySession` JSON between tests; they require a desktop session and
  `LAMPLIGHT_E2E=1`. Unit tests must stay hermetic.
- **Browser-mode mocks**: outside the app, `src/dev-mock.ts` stands in for the
  Go services and only answers `mock://article`; `test-harness.html` stubs
  `window.mygo` so the real code paths run in plain-browser E2E. Real URLs are
  never hijacked by the mock.
- **Data locations**: `settings.json` and `history.db` (SQLite) live in the app
  user-data dir (`~/Library/Application Support/青灯伴读/`); legacy
  `session.json` migrates to SQLite on first launch.
- **Comment style**: both Go and TS are heavily doc-commented explaining the
  *why* behind non-obvious decisions (see `main.go` crash recovery, `llm.go`
  delta batching). Match that style when adding non-obvious code.
- **Releases**: version lives in `mygo.config.ts`; pushing a version tag
  (`1.0.0` or `v1.0.0`) publishes a GitHub Release with both dmg files via
  `.github/workflows/build-macos.yml` (macos-15 runner, `npm ci`, builds
  darwin/arm64 + darwin/amd64). Signing/notarization is not yet configured
  (ad-hoc signed).
