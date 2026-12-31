# ADR 0024: Bot threads, always-accept messages, and worker chats

## Status

Accepted

## Context

Bots now have persistent identity: avatar, soul, prompt, memory, model, and an optional home project (ADR 0023). The owner wants a dedicated place to talk with a bot over time (a **thread**) and let the bot kick off **worker chats** in projects to carry out work, while keeping normal chats unchanged.

Three architectural choices are hard to reverse once persisted and wired into the UI and runtime:

1. How threads and worker chats are modeled relative to normal chats.
2. How a thread guarantees it always accepts new messages without blocking on a running turn or on worker chats.
3. How a bot in a thread starts worker chats, enforces folder limits, and receives results back into the thread.

## Decision

### 1. Model threads and worker chats as chat kinds

Add three additive columns to `chats` (migration `0027_threads_and_workers.sql`):

- `kind`: `"chat" | "thread" | "worker"`, defaulting to `"chat"` so every existing chat remains a normal chat untouched.
- `parent_thread_id`: nullable self-reference to `chats(id)` with `ON DELETE SET NULL`, linking a worker chat back to the thread that started it without cascading deletion of project work when a thread is removed.
- `worker_reported_at`: nullable ISO timestamp acting as an idempotency guard so a worker chat reports its initial completion or failure back to its parent thread at most once.

Normal chats (`kind: "chat"`) keep their exact API, UI, and 409 conflict semantics. Threads (`kind: "thread"`) must belong to a bot and live under `/bots/:botId/threads/:threadId`. Worker chats (`kind: "worker"`) are created only by a bot's thread tools, live under `/chat/:chatId`, appear in the sidebar under their project with the bot's avatar badge, and link back to their parent thread.

### 2. Always-accept messages on threads via interrupt-and-resume

Honeypot's `RuntimeAdapter.chat` is turn-based: each turn runs a single Claude Agent SDK `query()` call with an `AbortSignal` and persists `claudeSessionId` so later turns resume the same session. There is no long-lived multi-message stdin pipe across HTTP requests or restarts.

Therefore, when `POST /api/chats/:chatId/messages` targets a `kind: "thread"` chat that is `running` or `waiting`:

1. Increment a per-chat monotonic `generation` counter in memory.
2. Abort any active turn's `AbortController` and withdraw any waiting permission request or question (`"Superseded by a new message in the thread."`).
3. Commit synchronously: mark any `streaming` assistant message `stopped` (preserving partial output), append the new `user` message (`status: "done"`) and a fresh `assistant` message (`status: "streaming"`), set the chat `status: "running"`, and return HTTP 201 immediately (never 409).
4. Queue the user's message in `pendingUserPrompts` for that thread and wait for the aborted turn's promise (`prev.settled`) to exit before launching the next turn with the latest `claudeSessionId` from SQLite.
5. If additional messages arrive before the previous turn finishes aborting, each increments `generation`, appends to `pendingUserPrompts`, and supersedes the pending launch so only the latest generation drains all queued prompts into one resumed turn.

Why interrupt-and-resume over a background message queue? A queue leaves the user staring at stale work until the old turn finishes or blocks on a permission prompt. Interrupt-and-resume immediately cancels stale tool work or waiting prompts and hands the bot the user's latest message on the same Claude session, while `prev.settled` guarantees two SDK queries never mutate the same `claudeSessionId` concurrently.

Normal chats (`kind: "chat"`) and worker chats (`kind: "worker"`) retain their existing `409 conflict` guard while `running` or `waiting`.

### 3. Honeypot MCP thread tools and idempotent worker result reporting

A thread's Claude session receives Honeypot's in-process MCP tool server (`threadTools` in `apps/server/src/modules/chat/thread-tools.ts`), served over the existing `mcp:honeypot` transport (allowed by default for bots, and testable with the stub runtime's `tool <name> <json>` syntax):

- `list_projects`: lists projects, repos, and which project is the bot's home project.
- `start_worker_chat`: starts a `kind: "worker"` chat in the chosen project (defaulting to the bot's `homeProjectId`, auto-selecting the first local repo or else the first repo when `repo` is omitted). Returns immediately with `{ chat_id, title, project_id, project_name, repo, status }` so the thread is never blocked while the worker runs.
- `list_worker_chats` / `get_worker_chat`: lets the bot inspect worker chats started from its thread.
- `list_memory_notes` / `save_memory_note`: lets the bot read its memory and create or update named notes marked `source: "bot"`.

Worker chats run through the exact same `driveTurn` path as normal chats (`access: { write: [cwd], read: localRepo ? [localRepo] : [] }`, OS sandbox, network deny, and the bot's permission levels/rules), and do not receive `threadTools`, preventing recursive worker spawning.

When a worker chat finishes (`idle`) or fails (`failed`), the store atomically claims `worker_reported_at` (`WHERE worker_reported_at IS NULL`) and constructs a quoted worker report. If the parent thread is `idle` or `failed`, Honeypot appends the report and launches a follow-up turn in the thread so the bot receives the result in its session history. If the parent thread is currently `running` or `waiting`, the report waits in an in-memory per-thread queue and flushes as soon as the active turn completes, ensuring worker completions never interrupt the user's active conversation.

## Consequences

- Existing chats migrate cleanly with zero table rebuilds (`ALTER TABLE chats ADD ...`).
- Threads stay responsive at all times: neither long-running bot turns, waiting permission prompts, nor running worker chats can block the user from sending a message.
- Worker chats inherit every existing folder, sandbox, permission, and transcript guarantee with no second execution engine.
- Pending worker reports held in memory while a thread is mid-turn are not re-queued across a hard server crash; the worker chat remains visible in the thread's worker strip and sidebar so the user and bot can still inspect it via `get_worker_chat`.
