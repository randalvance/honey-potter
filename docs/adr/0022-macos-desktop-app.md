# ADR 0022: Native macOS desktop app with Tauri 2

- Status: accepted. Extends [ADR 0001](0001-stack.md).
- Date: 2026-12-30

## Context

Honeypot runs as a local Hono server and React web app on loopback (`pnpm dev`). Opening Honeypot in a browser tab works for development, but a solo operator working in other apps misses agent questions and permission requests unless they keep checking the tab. They also have to start the server by hand in a terminal.

The web app and server must keep working unchanged without a desktop wrapper. Nothing in `apps/server` may depend on Tauri packages, and any Tauri client helper in `apps/web` must stay a no-op outside the desktop app.

## Decision

Add `apps/desktop` (`@honeypot/desktop`), a Tauri 2 wrapper that bundles the production build of `apps/web` into an unsigned local macOS `.app` bundle.

| Concern | Choice |
| --- | --- |
| Desktop shell | Tauri 2 (`tauri = 2.13.1`) wrapping `apps/web/dist` through `frontendDist`. Tauri uses macOS WebKit instead of shipping a Chromium runtime, keeping the local `.app` bundle around 14 MiB. |
| Desktop bridge in web and server | `tauri.conf.json` enables `withGlobalTauri`. `apps/web/src/lib/desktop.ts` checks `window.__TAURI__.core.invoke` behind `isDesktop()`. In any browser, every desktop helper is a no-op and desktop-only controls stay hidden. `apps/web` imports only `@tauri-apps/plugin-dialog` (pinned to `2.9.0`) behind `isDesktop()` for the native folder picker, and `apps/server` adds no Tauri dependency. |
| Server as a child process | The Rust backend in `apps/desktop/src-tauri/src/server.rs` resolves the host's installed Node.js (22.22 or later) rather than bundling Node. Before spawning, it probes `127.0.0.1:<port>` (`GET /api/health` and `GET /api/settings`). If a Honeypot server is already running there (for example from `pnpm dev`), the app attaches to it, shows a notice in the header, and leaves it running on quit so two servers never open the same SQLite database. Otherwise it spawns `node --env-file=../../.env src/main.ts` with `HONEYPOT_PORT`, any configured `HONEYPOT_DB_PATH` and runtime env vars, and `HONEYPOT_EXIT_ON_STDIN_EOF=1`. If Node is missing or too old, the window shows a clear message and a Retry button. |
| Shutdown and crash cleanup | The Rust backend holds the child's exact PID and keeps the write end of its stdin pipe open. On quit, it closes stdin, sends `SIGTERM` to that PID only, waits up to 3 seconds, and falls back to `SIGKILL` on that child handle. If the desktop app crashes (`SIGKILL` or panic), the kernel closes the pipe and `apps/server/src/main.ts` triggers its normal graceful `server.stop()` on stdin EOF. Honeypot never kills processes by name or pattern. |
| Web-to-server origin | In the built `.app`, WebKit loads `apps/web/dist` from `tauri://localhost`. `DesktopGate` sets the Hono RPC client and SSE base URL to the resolved `http://127.0.0.1:<port>` before mounting the router. `apps/server/src/app.ts` enables Hono's `cors` middleware for `tauri://localhost` and `http://tauri.localhost` only, leaving browser origins blocked. |
| Native macOS features | Five features only. macOS notifications through `tauri-plugin-notification` when a new waiting question or permission request arrives, with click navigation back to the run or chat. Dock icon badge count matching the Inbox waiting count through `window.set_badge_count`. A template menu bar icon with **Open Honeypot**, a checkable **Pause all factories** item calling `PUT /api/factories/pause`, and **Quit**. Closing the window hides it so notifications and the Dock badge stay active until **Quit** or `Cmd+Q`. A **Browse** button on the project repo folder field that opens macOS's native single-directory picker through `tauri-plugin-dialog` and `@tauri-apps/plugin-dialog` (`open({ directory: true, multiple: false })`) and passes the chosen absolute path through the existing server validation (hidden in browsers, leaving the field unchanged on cancel). No global shortcut, auto-updater, or launch at login. |
| App, tray, and web icons | The master icon lives at `apps/desktop/src-tauri/icons/source/honeypot-icon.png` (1024x1024 RGBA with transparent corners around the charcoal squircle). Desktop icons (`icon.icns`, `icon.ico`, and PNG sizes) are generated from it with `tauri icon`, and browser favicons (`favicon.ico` at 16/32/48, PNG sizes, and `apple-touch-icon.png`) live in `apps/web/public/` and link from `apps/web/index.html`. The menu bar uses monochrome black-on-transparent honey pot silhouette templates (`tray-template.png` at 22x22 and `tray-template@2x.png` at 44x44) loaded with `TrayIconBuilder::icon_templated` so macOS adapts them to light and dark menu bars. |
| Minimal permissions | `apps/desktop/src-tauri/capabilities/default.json` grants only `core:event:default` and `dialog:allow-open` to window `main`. The Rust backend spawns Node directly with `std::process::Command` and calls `tauri-plugin-notification` from narrow validated commands, while the dialog plugin grants only the open picker (no save, message, ask, or confirm permissions), so the webview still has no shell plugin, no filesystem plugin, and no arbitrary IPC plugin access. CSP restricts connections to `'self'` and `http://127.0.0.1:*`. |
| Supply-chain rule for crates | pnpm continues to enforce the 7-day `minimumReleaseAge` for `@tauri-apps/cli` and `@tauri-apps/plugin-dialog`. Cargo has no equivalent built-in gate, so every direct crate in `apps/desktop/src-tauri/Cargo.toml` is verified to be published at least 7 days before adoption, pinned with `=`, kept to the smallest possible set (7 direct crates including `tauri-plugin-dialog = "=2.9.0"`, using `std::net::TcpStream` for loopback HTTP instead of adding an HTTP client crate), and locked in a committed `Cargo.lock`. |
| Build and CI | Local unsigned macOS build via `pnpm desktop:build` and dev wrapper via `pnpm desktop:dev`. GitHub Actions keeps its existing Linux `check` job Rust-free (running `apps/web` Vitest desktop-guard tests and `apps/server` CORS/stdin-EOF tests). A separate macOS CI build job is omitted because compiling the Rust dependency tree on macOS runners for an unsigned local-only bundle is slow and expensive relative to local builds. |

## Consequences

- Running `pnpm dev` in a browser works unchanged and starts no desktop code paths.
- The desktop app and `pnpm dev` share `apps/server/.data/honeypot.db` and `.env` by default without risking concurrent writers on the same database.
- Updating any crate in `apps/desktop/src-tauri/Cargo.toml` requires checking its publish date on crates.io (at least 7 days old), pinning the exact version with `=`, and committing the updated `Cargo.lock`.
- Folder limits, the OS sandbox, network rules, permissions, trust profiles, the daily budget, and factory pickup behavior are unchanged.

## Alternatives considered

- **Electron.** Rejected because bundling Chromium adds over 150 MiB and duplicates a browser runtime macOS already provides.
- **Tauri shell plugin (`tauri-plugin-shell`) for spawning Node.** Rejected because spawning from Rust with `std::process::Command` keeps shell execution out of the webview capability surface entirely and avoids adding another crate and npm plugin.
- **Bundling a Node.js binary inside `Honeypot.app`.** Rejected because Honeypot's server relies on the machine's native `better-sqlite3` build, `git`, `gh`, and Claude Code CLI login. Using the owner's installed Node keeps behavior identical between `pnpm dev` and `Honeypot.app`.
- **Adding a macOS Rust build job to GitHub Actions.** Rejected for now because macOS runner minutes carry a high multiplier and compiling ~430 Tauri crates on every PR adds cost for an unsigned local-only artifact. The web desktop-guard tests and server desktop-host tests run in the existing Linux CI job.
