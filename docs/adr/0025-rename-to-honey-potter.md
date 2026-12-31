# ADR 0025: Rename product from Honeypot to Honey Potter

- Status: accepted.
- Date: 2026-12-31

## Context

The owner renamed the product from Honeypot to Honey Potter and moved the GitHub repository to `https://github.com/randalvance/honey-potter`. User-facing copy, workspace package names, the macOS desktop bundle, and documentation should use the new name while keeping existing local databases, worktrees, macOS permissions, and shell configurations working without manual migration.

## Decision

Rename every user-facing and tooling-visible name from `Honeypot` to `Honey Potter` and from `honeypot` to `honey-potter`:

- Workspace packages and Nx projects: root `honey-potter`, `@honey-potter/server`, `@honey-potter/web`, and `@honey-potter/desktop`.
- macOS desktop app: `productName` and window title `Honey Potter` (bundling `Honey Potter.app`), menu bar item **Open Honey Potter**, tray tooltip `Honey Potter`, and Rust crate `honey-potter-desktop` (`honey_potter_desktop_lib`).
- Web app, server messages, bot prompts, pull request bodies, git commit trailers (`Honey-Potter-Run`, `Honey-Potter-Step`), bot git identity (`<botId>@bots.honey-potter.invalid`), and GitHub HTTP `User-Agent` (`honey-potter`).
- Primary environment variables: `HONEY_POTTER_*` across the server, Vite configs, Storybook, Playwright, devcontainer, and desktop app.
- Documentation and glossary: `README.md`, `PRODUCT.md`, `AGENTS.md`, `docs/domain.md`, and `design-system` repository metadata.

Keep the following identifiers unchanged so existing data and operator setup survive:

| Kept item | Location | Reason |
| --- | --- | --- |
| `apps/server/.data/honeypot.db` and sibling `.data` folders | `apps/server/src/main.ts`, docs, tests | Keeps the owner's existing SQLite database, workspaces, skills, avatars, and chat folders at their current paths. |
| `com.honeypot.desktop` | `apps/desktop/src-tauri/tauri.conf.json` | Changing the Tauri bundle identifier moves the macOS app container and resets macOS notification permission. |
| `HONEYPOT_*` environment variables | `apps/server/src/main.ts`, `apps/desktop/src-tauri/src/server.rs`, `apps/desktop/scripts/dev.mjs`, `apps/web/vite.config.ts`, `apps/prototype/vite.config.ts`, `libs/ui/package.json` | Kept as fallbacks when the matching `HONEY_POTTER_*` variable is unset so existing `.env` files, scripts, and shell profiles keep working. |
| `mcp:honeypot` (`boardKind`) and `honeypot` (`toolServerName`) | `apps/server/src/modules/permissions/model.ts`, `apps/server/src/modules/runs/runtime.ts`, `apps/web/src/permissions/` | Stored in `permission_levels`, `permission_rules`, `permission_requests`, `permission_decisions`, event history, and resumable Claude Code sessions. The UI displays **Board tools**. |
| `honeypot/run-<id>` (`runBranch`) | `apps/server/src/modules/runs/model.ts` | The `runs` table computes `branch` from `run.id` on read rather than storing it, so existing worktrees, bare-clone refs, and pull request retries depend on `refs/heads/honeypot/run-<id>`. |
| Historical ADRs (`0001` through `0024`), migration `0014_pull_requests.sql`, and historical event sample | `docs/adr/`, `apps/server/drizzle/`, `apps/server/test/event-history.test.ts` | Historical records keep their original wording, and committed migrations and event history fixtures stay immutable. |
| Master icon file `honeypot-icon.png` and generated app icons | `apps/desktop/src-tauri/icons/`, `apps/web/public/` | Visual assets remain unchanged. |
| Primepaw design system names | `design-system/`, `libs/ui`, `apps/prototype` | Primepaw is the design system name and stays separate from the product rename. |

## Consequences

- Existing `honeypot.db` databases load and operate without a schema migration or file move.
- Existing shell profiles and `.env` files using `HONEYPOT_*` keep working, while `HONEY_POTTER_*` takes precedence when both are set.
- `pnpm desktop:build` produces `Honey Potter.app` while keeping the macOS notification permission tied to `com.honeypot.desktop`.
- Any future change to `mcp:honeypot` or `honeypot/run-<id>` requires an explicit data migration for stored permission rows and run branches.
