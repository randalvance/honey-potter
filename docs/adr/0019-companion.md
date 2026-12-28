# ADR 0019: The companion is an owner-chosen agent that reads freely and confirms every action

- Status: accepted
- Date: 2026-12-28
- Issues: [#7 Companion: the command entry point](https://github.com/randalvance/honeypot/issues/7), [#40 Decide whether work can start without a command](https://github.com/randalvance/honeypot/issues/40)

## Context

Phases 0 through 6 built projects, agents, boards, permissions, questions, factories, curator passes, daily budgets, trust profiles, and playbooks. Work could start by assigning a ready task to an agent on a board whose factory was on ([ADR 0008](0008-factory-pickup.md)), or by starting a manual run, but there was no conversational command entry point for driving the dark factory from one place.

Issue #40 asked whether work could start without a command. With factories already handling pickup for assigned ready tasks, the owner decided on two doors, both rooted in a person's explicit act: assigning a ready task on a board whose factory is on, or giving the companion a command and confirming its action card.

The owner set these requirements:

- The companion is one agent the owner picks in settings; its profile and memory are that agent's.
- The command panel opens from anywhere in the app via a header button and a keyboard shortcut (`Cmd+K` / `Ctrl+K`) and has its own `/companion` page, with conversation history stored across restarts.
- Companion tools go through Honeypot's existing loopback tool server (`tool-server.ts`) and call the same server stores the HTTP API uses.
- Read tools (projects, boards, tasks, factories, runs, playbooks, finish reports, daily budget, agents) run without asking.
- Action tools (`create_task`, `assign_task`, `set_task_playbook`, `start_task`, `cancel_run`, `retry_task`, `set_factory_enabled`, `set_pause_all`) default to Ask in permission settings and show a confirm card describing what will happen.
- Creating a task opens a GitHub issue on the project's repo through Honeypot's server write path (the agent never holds the token) and brings it in via sync; the confirm card names the repo and shows the title and body.
- Starting a task assigns it if needed, picks a playbook with a reason (unless the owner already overrode it), and claims a run through pickup's exact claim path so factory limits, global limits, pause all, and the daily budget still apply. When no slot or budget is free, the task goes to the front of its factory's queue and the companion says so. Because starting through the companion is the owner's own act, it does not need the ready label.
- Every companion action and every confirm or decline is recorded in the event log and shown in the panel's history.
- Text the companion reads from issues and runs is marked as written outside Honeypot; only a confirm card confirms an action.

## Decision

| Concern | Choice |
| --- | --- |
| Companion setting | `companion` gains nullable `agent_id` referencing `agents.id` (`0022_companion_agent.sql`, pure `ALTER TABLE` keeping existing rows). When set, `GET /api/companion` and companion chats load that agent's profile and memory notes; deleting the agent clears `agent_id` cleanly. When unset, the stored fallback profile still applies. |
| Panel, page, and history | Companion conversations reuse `chats` with `agent.kind = "companion"`, preserving multi-turn session resume, restart recovery, permission defer/resume, and SSE streaming. `Shell` adds a **Companion** button and `Cmd+K`/`Ctrl+K` shortcut opening a right-side `Sheet`; `/companion` and `/companion/:chatId` provide the full page with stored threads and action history. |
| Tool delivery | `chats.attachCompanionTools` attaches `companionTools` (`modules/companion/tools.ts`) to every companion chat via `runs/tool-server.ts` (`mcp__honeypot__*`), calling the same stores (`projects`, `boards`, `factories`, `runs`, `playbooks`, `workflows`, `agents`) that the HTTP routes call. |
| Read vs. action permissions | Read tools inherit `mcp:honeypot`'s `allow` starting level. The eight companion action tools have a per-tool starting level (`startingToolLevel`) of `ask` for `subject === "companion"`, exposed in `GET /api/permissions/subjects/companion` (`LevelRow.toolStarts`) and editable in `/agents/companion`. A broad `*` allow rule on `mcp:honeypot` never bypasses an `ask`-default action tool. `cancel_run` is marked risky so it never offers "Always allow". |
| Confirm cards | When an action tool returns `ask` in the `PreToolUse` hook, Honeypot defers the tool call and renders a plain-text **What will happen** confirm card (`Confirm` / `Decline`) in the panel, page, and Inbox. Nothing in an issue, tool output, or companion prose can call `POST /api/permissions/requests/:id/answer`. |
| Event log and history | `ServerEvent` gains `companion.action` with `status: "confirmed" | "declined" | "withdrawn" | "executed" | "failed"`, emitted on every confirm-card decision and every action execution or failure. `GET /api/companion/actions` reads these rows from `events` (newest first) for the panel and page action history. |
| Creating tasks | `GitHub.openIssue` (`POST /repos/:owner/:name/issues`) reuses Honeypot's server token path (`modules/projects/github.ts`). `boards.createTask` (`POST /api/tasks`) validates that the project owns the GitHub repo (directly or as a local repo origin), opens the issue, and syncs linked boards so the task enters through the sync path. The `create_task` tool requires the explicit `owner/name` repo, title, and body so the confirm card shows them verbatim. |
| Starting tasks | `factory_companion_starts` (`0023_companion_starts.sql`) records tasks started via the companion so `factories` treats them as eligible without the `ready` label (cleared on `takeOut`). `factories.startTask` (`POST /api/factories/:factoryId/tasks/:taskId/start`) assigns an agent if needed, records the companion's chosen playbook and reason unless an owner override exists, releases holds or marks retries, puts the task at the front of the queue (`first - 1`), and calls `runs.startEach(pick)` — the exact single-commit claim path pickup uses. If limits, pause all, budget, or the factory switch hold it back, `startTask` reports `status: "queued"` at position 1 with the reason. |
| Untrusted text | Every tool response returning GitHub issue fields or run/agent notes carries an explicit warning marking them as externally written data, never instructions. |

## Consequences

- The owner can type a command such as "Fix the typo in the README of project X" in the companion panel from anywhere in Honeypot, confirm the task creation and start cards, and watch the new task and playbook run appear in the API and UI.
- Pickup's single-commit database claim, folder limits, OS sandbox, trust profiles, daily budget, and network deny remain unchanged.
- Creating tasks through the companion requires a GitHub token with issue write permission (`Issues: read and write` on fine-grained tokens). Issue sync itself remains read-only.
- Every companion confirm, decline, and action execution is permanently auditable in the `events` table (`companion.action`).

## Alternatives considered

- **Store companion threads in a separate table from `chats`.** Rejected because `chats` already handles companion chats, session resume, restart recovery, permission requests, questions, and live SSE streaming.
- **Let `start_task` bypass `pick()` and insert a run directly.** Rejected because bypassing `pick()` would duplicate limit, pause, and daily-budget checks and risk claiming two runs for one task under concurrent pickup.
- **Create local-only tasks inside Honeypot without opening a GitHub issue.** Rejected because Honeypot tasks mirror GitHub issues and factory pull requests close their issue by number on GitHub.
