# ADR 0020: Runs install packages from registries only with an enforced 7-day age, run a sandboxed setup command, and keep local binding off

- Status: accepted. Extends [ADR 0006](0006-agent-folder-limits.md) for runs only; chats and curator passes keep full network deny.
- Date: 2026-12-29

## Context

[ADR 0006](0006-agent-folder-limits.md) closed all network access for sandboxed commands. Because of that, a factory run could not install project dependencies from npm or pnpm and therefore could not build or run project tests.

At the same time, Honeypot runs on its owner's laptop and must assume untrusted issue text or repository files could try to steer an agent:

- Outbound network access must remain closed to arbitrary hosts (including GitHub). Only package registries (`registry.npmjs.org` plus any registry named in the project's `.npmrc` or `pnpm-workspace.yaml`, excluding loopback and private addresses) may be reached, and only during runs. Chats stay completely offline.
- A 7-day minimum package release age must always apply to runs, regardless of user or project config (including attempts in `.npmrc` or `pnpm-workspace.yaml` to set age to 0, set a future `before` date, or add exclusions). If the host's npm or pnpm cannot enforce it, installs must be refused rather than allowed unprotected.
- Dependency build scripts stay constrained: pnpm keeps its default (`onlyBuiltDependencies` allowed by the project); npm runs with `--ignore-scripts` unless enabled per project (off by default).
- A per-project setup command (default detected from the lockfile, editable, can be empty) should run in the run's worktree under the same limits before the first step, blocking the run with its output if it fails.
- Every install, setup run, and refused network request must be recorded in the run's event log.

### Why local port binding stays off (`allowLocalBinding: false`)

During design we tested `sandbox.network.allowLocalBinding: true` directly against macOS Seatbelt (`sandbox-exec`) and Claude Code v2.1.351 and uncovered two platform limits on macOS:

1. **Seatbelt cannot restrict `network-bind` to `127.0.0.1` only.** macOS Seatbelt rejects IP literals (`(local ip "127.0.0.1:*")` fails to compile with `host must be * or localhost in network address`), and even `(allow network-bind (local ip "localhost:*"))` allows binding `0.0.0.0` and the machine's LAN IP. Moreover, Claude Code v2.1.351's `allowLocalBinding: true` emits `(allow network-bind (local ip "*:*"))` and `(allow network-inbound (local ip "*:*"))`. Unlike Linux `bwrap --unshare-net` (which isolates loopback inside a private network namespace), macOS cannot block LAN-exposed binds while `allowLocalBinding` is on.
2. **`allowLocalBinding: true` on macOS opens `localhost:*` outbound, exposing Honeypot's own API.** Claude Code's `allowLocalBinding: true` emits `(allow network-outbound (remote ip "localhost:*"))`. Because Honeypot's local HTTP server (`127.0.0.1:4317`) currently has no loopback authentication, any sandboxed command could call Honeypot's API directly to approve its own permission requests, start or cancel work, or alter settings.

Because both risks are unacceptable on the owner's laptop, `allowLocalBinding` stays `false` for runs, setup commands, and chats. Supporting local test servers is tracked as a follow-up that first adds authentication for loopback callers to Honeypot's API.

## Decision

| Concern | Choice |
| --- | --- |
| Run-scoped registry proxy | For runs where `runsCanInstallPackages` is true, Honeypot starts a per-run loopback HTTP forward/CONNECT proxy (`127.0.0.1:0`) and a deny-all SOCKS5 listener (`127.0.0.1:0`), passed to Claude Code via `sandbox.network.httpProxyPort` and `sandbox.network.socksProxyPort` with `allowLocalBinding: false`. The proxy checks exact allowed registry authorities (`registry.npmjs.org` plus valid non-loopback registries from `.npmrc` and `pnpm-workspace.yaml`), resolves DNS before dialing, refuses private/loopback/link-local IPs, and emits `run.network.refused` for every blocked HTTP, CONNECT, or SOCKS5 attempt. When `runsCanInstallPackages` is false, no proxy starts and `sandbox.network` is omitted (full network deny). Chats and curator passes never receive a proxy. |
| 7-day minimum package age | Honeypot probes the host's `npm` (`min-release-age` on npm 11+, or `before` on npm 10.9+) and `pnpm` (version >= 10.16.0 and `--config.minimum-release-age=10080`). Because `pnpm-workspace.yaml` overrides env vars in pnpm and `.npmrc`'s `min-release-age-exclude` overrides `before` in npm, Honeypot places read-only run-scoped wrapper shims (`npm`, `pnpm`, `npx`, `pnpx`, `yarn`, `bun`) first on `PATH` under `<scratch>/packages/bin` alongside a run-scoped read-only `npmrc` and isolated cache/store folders under `<scratch>/packages`. The shims inject `--config.minimum-release-age=10080 --config.minimum-release-age-exclude=` for pnpm and `--before=<now-7d>` (plus `--min-release-age=7 --min-release-age-exclude=<sentinel>` when supported) for npm, reject CLI override flags, refuse `yarn`/`bun` installs, and refuse npm/pnpm installs with a clear message if the installed binary cannot enforce the 7-day age. `PreToolUse` also refuses direct path invocations or env/flag bypass attempts as a fixed limit. |
| Install scripts | The `npm` and `npx` shims set `npm_config_ignore_scripts=true` and pass `--ignore-scripts` unless `projects.allow_npm_install_scripts` is true (default `false`). `pnpm` does not receive `--ignore-scripts`, keeping pnpm's default of blocking dependency build scripts except those listed in the project's `onlyBuiltDependencies`. |
| Package caches & toolchains | `npm_config_cache`, `pnpm_config_store_dir`, `PNPM_HOME`, `COREPACK_HOME`, and `XDG_*` point inside `<scratch>/packages/*` (added to `FolderAccess.commands.write`), keeping `homedir()` closed. Read-only prefixes for the host's `node`/`npm`/`pnpm` binaries (such as `~/.nvm/versions/node/<ver>`) are added to `FolderAccess.commands.read` so commands work inside Seatbelt without opening `~`. Inherited `NPM_TOKEN`, `NODE_AUTH_TOKEN`, proxy vars, and `npm_config_*`/`pnpm_config_*` are stripped from the agent environment. |
| Per-project settings | Migration `0024_run_packages.sql` adds `runs_can_install_packages` (default `true`), `allow_npm_install_scripts` (default `false`), and `setup_command` (nullable: `null` = auto-detect from lockfile, `""` = disabled) to `projects` via `ALTER TABLE ADD COLUMN`, keeping all existing rows intact. `PATCH /api/projects/:projectId` updates them and `GET /api/projects/:projectId/run-limits` inspects repos for allowed registries and lockfile-detected setup commands. Shown on the Project page under **Folder limits and packages**. |
| Pre-run setup command | On a fresh worktree open (before step 0), Honeypot resolves the setup command (`pnpm-lock.yaml` -> `pnpm install --frozen-lockfile`, `package-lock.json`/`npm-shrinkwrap.json` -> `npm ci` when unset) and runs it inside the OS sandbox (`sandbox-exec` on macOS, `bwrap` on Linux) with the exact same folder limits, stripped env, read-only package shims, registry proxy, and no local binding. On failure, Honeypot ends the run with `RunFailure` `"setup_failed"` and the setup output, so the agent never starts and a factory task is blocked. |
| Event log & run activity | Three new events record everything: `run.setup`, `run.install`, and `run.network.refused`. `GET /api/runs/:runId/activity` reads them from the `events` table for the run view. |
| External browser / tool downloads | `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`, `PUPPETEER_SKIP_DOWNLOAD=1`, and `CYPRESS_INSTALL_BINARY=0` are set in the run environment, and non-registry hosts are blocked by the proxy. Tests needing downloaded browsers or local servers fail with a clear error. |

## Consequences

- Factory and hand-started runs can install dependencies from allowed registries and run unit/integration tests that do not bind local sockets or download external binaries.
- Every refused network connection, package install, and setup run is durable in SQLite (`events`) and visible in the run view.
- Chats remain completely offline with full network deny.
- Existing projects and runs migrate with zero data loss; existing projects default to `runsCanInstallPackages: true`, `allowNpmInstallScripts: false`, and lockfile-detected `setupCommand`.
- Tests that try to start a local HTTP server fail with `EPERM` on macOS Seatbelt. **Follow-up:** add loopback caller authentication to Honeypot's server API first, then revisit isolated local binding for tests.

## Alternatives considered

- **Use Claude Code's built-in `sandbox.network.allowedDomains` + `strictAllowlist: true`.** Rejected because Claude Code does not emit structured SDK events for refused hosts (only text blocks on some platforms), and a separate proxy would still be needed for the pre-run setup command. Running Honeypot's own loopback HTTP proxy + deny-all SOCKS5 listener gives one identical enforcement and audit path for both setup and agent commands.
- **Enforce 7-day age with env vars only.** Rejected after probing: `pnpm-workspace.yaml` overrides `npm_config_minimum_release_age`, and `.npmrc`'s `min-release-age-exclude` overrides `npm_config_before`. Read-only `PATH` shims plus env vars plus `PreToolUse` checks enforce it against all three vectors.
- **Enable `sandbox.network.allowLocalBinding: true` on macOS.** Rejected because Seatbelt cannot restrict bind to `127.0.0.1` and opens `localhost:*` outbound, letting sandboxed commands reach Honeypot's unauthenticated API on port 4317.
