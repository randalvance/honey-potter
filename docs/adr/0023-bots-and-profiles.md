# ADR 0023: Rename Agent to Bot and add bot profile fields (avatar, prompt, soul, home project, and memory source)

- Status: accepted. Extends [ADR 0021](0021-agent-model-choice.md).
- Date: 2026-12-31

## Context

Honeypot previously called its configurable worker persona an `Agent`, storing only `name`, an optional `model`, a `profile` (`systemPrompt`, `skills`, `mcpServers`), and unnamed-source `memory_notes`.

The owner decided to unify the product around **Bots**:

- Rename `Agent` to `Bot` everywhere (database tables/columns, events, HTTP API, TypeScript types, and web UI) with a migration that preserves every existing row and its model choice.
- Keep model choice, prompt (`profile.systemPrompt`), skills, MCP servers, and memory notes.
- Add four bot profile capabilities:
  - **Avatar**: a locally stored uploaded image with size and format limits, falling back to initials.
  - **Soul**: editable markdown persona text delivered alongside the bot's prompt and memory.
  - **Home project**: optional default project for app-wide bots (used as the default project when a bot starts worker chats).
  - **Memory source**: mark every named memory note as written by `"user"` or `"bot"` (closing the shape gap from decision issue #45).

## Decision

| Concern | Choice |
| --- | --- |
| Rename and migration | Migration `0026_bots.sql` renames `agents` to `bots`, `factory_step_agents` to `factory_step_bots`, and `agent_id`/`agent_name`/`agent_kind` columns across `companion`, `memory_notes`, `tasks`, `runs`, `run_steps`, `chats`, `factory_step_bots`, `factory_curators`, `curator_passes`, `factory_ledger`, `permission_requests`, `permission_decisions`, and `questions`. It rebuilds `chats` while preserving `chat_messages` (including `model`), updates `factories.trust_profile = 'agent'` to `'bot'`, and rewrites stored `task_events` and `events` payloads (`agent.changed` -> `bot.changed`, `agentId` -> `botId`). Existing rows and models survive intact. |
| API and routes | `/api/agents` becomes `/api/bots` (with `/api/bots/:botId/avatar` and `/api/bots/:botId/memory`). Task assignment moves from `/api/tasks/:taskId/agent` to `/api/tasks/:taskId/bot`. Companion read tool `list_agents` becomes `list_bots`. Web routes move from `/agents` to `/bots`. |
| Soul and prompt | `bots` gains `soul TEXT NOT NULL DEFAULT ''`. `BotProfile.systemPrompt` remains the editable instructions text (labeled **Prompt** in the UI) so existing profile JSON and companion fallback profiles require no rewriting. Both `soul` (under `# Soul`) and `profile.systemPrompt` are injected into chat turns, runs, companion turns, and curator passes. |
| Home project | `bots` gains nullable `home_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL`. Bots stay app-wide; deleting a project clears the reference cleanly. |
| Avatar storage | Uploaded images are validated by magic bytes (PNG, JPEG, WebP, or GIF only; SVG rejected) and capped at 2 MiB. Files are stored locally under `<dataDir>/avatars/<botId>-<hash>.<ext>` (already inside Honeypot's `hiddenDirs`, unreachable from agent sandboxes) and served at `GET /api/bots/:botId/avatar?v=<file>` with `X-Content-Type-Options: nosniff` and immutable caching. Replacing or deleting an avatar or bot removes the old file. Without an uploaded image, the UI renders deterministic initials via `@primepaw/ui`'s `AgentAvatar`. |
| Memory source | `memory_notes` gains `source TEXT NOT NULL DEFAULT 'user'` (`"user" | "bot"`). Existing rows default to `"user"`. User API writes record `"user"`; bot writes via `upsertNoteByName` record `"bot"`. The bot page displays a badge distinguishing bot-written notes from user-written notes, and users can view, edit, and delete any note. |
| RunFailure compatibility | Stored `RunFailure` enum values (including `"agent_failed"`) stay unchanged so historical run rows and finish reports parse identically. |

## Consequences

- Every existing agent becomes a bot with its name, model, prompt, skills, MCP servers, memory notes, permissions, task assignments, runs, chats, and companion link preserved.
- Avatar images never enter SQLite blobs and never live inside a folder accessible to sandboxed Claude sessions.
- The Primepaw UI library (`libs/ui`) and prototype (`apps/prototype`) keep their design-system component names per ADR 0004; `apps/web` wraps `AgentAvatar` in `BotAvatar`.

## Alternatives considered

- **Keep `agents` in the database and alias only the UI.** Rejected because the owner asked for one canonical concept everywhere (DB, API, types, UI, and glossary) with no synonyms, matching the earlier `minion` -> `agent` rename (migration `0008`).
- **Store avatar bytes as a SQLite BLOB or base64 data URL.** Rejected because serving local files from `<dataDir>/avatars/` keeps the database compact, enables immutable HTTP caching with versioned URLs, and avoids bloating JSON payloads.
- **Accept SVG avatars.** Rejected because serving user-uploaded SVGs can introduce script execution risks; raster formats verified by magic bytes avoid that surface entirely.
