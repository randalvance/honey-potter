# ADR 0014: A curator agent sizes, orders, and holds a factory's eligible tasks through Honeypot's tools, and the owner's choices win

- Status: accepted
- Date: 2026-12-27

## Context

Phase 5 of the factory plan ends with the curator: an agent that wakes on a schedule, sizes ready tasks, and queues them, with a ledger of its decisions. The design is the Curator section of `FactorySettings` and the curator rows of the factory ledger in `FactoryOverview` in the Primepaw mockups. Until now only people ordered a queue ([ADR 0009](0009-factory-queue-pause-and-timed-sync.md)), and only pickup started runs ([ADR 0008](0008-factory-pickup.md)).

The owner set these rules:

- The curator is an agent chosen per factory in its settings, off by default. When on, it wakes on a timer, every 30 minutes to start, and after a board sync. It skips a wake when nothing in the factory's ready tasks changed since its last pass.
- It works only on eligible tasks. It never assigns a task, makes a task eligible, starts a run, changes the limits or settings, or touches GitHub. Pickup stays the only starter of runs.
- Through Honeypot's tools only, it may size each ready task S, M, L, or XL with a one-line reason, set the queue order, and hold a task out of the queue with a reason. A held task shows the reason, and the owner releases it with one click.
- The owner wins. A task the owner placed or released keeps that choice. The curator orders around it and never moves or holds it again until the owner clears the choice.
- Every curator decision is stored with its time, task, change, and reason, and the factory's ledger shows it, newest first, beside the owner's overrides.
- A pass is read-only: no edits, no commands, and no network beyond its Honeypot tools. It counts towards no run limit, one pass per factory runs at a time, and a pass has a time limit.
- The curator reads issue text that someone outside Honeypot wrote. Its brief marks that text, and only structured tool calls count as decisions.

Pickup's one-commit claim, the folder limits, the sandbox, the permissions, and the network deny of ADRs 0006 to 0008 stay as they are.

## Decision

| Concern | Choice |
| --- | --- |
| Settings | `factory_curators` holds the factory's curator agent and `every_minutes`, 5 to 1440. No row means the curator is off. `PUT /api/factories/:id` takes `curator: { agentId, everyMinutes }` or `null`. Deleting the agent deletes the row. Setting a new agent wakes the curator at once. |
| Wakes | The factories store checks each curator once a minute. A curator wakes when its period has passed since its last pass started, or since this process last woke it. Every commit with a `tasks.synced` event wakes every curator. A wake that arrives while this process runs the factory's pass is kept, and the curator looks again when that pass ends. The curator wakes whether its factory is on or off, because it starts nothing, and an owner may want the queue sized before switching the factory on. |
| Skipping a wake | A wake reads the factory's queued and held tasks. With none, or with the same fingerprint as the last finished pass, it does nothing. The fingerprint is a SHA-256 hash of each task's id, title, and description. A failed pass does not count, so the next wake tries again. |
| The pass | A `curator_passes` row, inserted in a commit that finds no running pass of the factory, is the claim. Two servers on one file therefore start one pass. The pass gets the tasks as they were at the claim. |
| Stopped servers | A live process ends each pass by its time limit, so a running pass that started more than the limit plus one minute ago belongs to a process that stopped. Startup fails only such passes, and a wake that finds one fails it and claims a new pass. A younger running pass may belong to another server on the same file, so both leave it alone. After a crash, the factory's curator therefore waits up to six minutes before it wakes again. |
| Session | `RuntimeAdapter.curate` runs the agent with no built-in tools (`tools: []`), no skills, and none of the agent's own MCP servers, so a server of the profile cannot reach the network. It has only the three curator tools, served as in [ADR 0012](0012-agent-questions.md#addendum-honeypots-tools-come-from-a-server-claude-code-connects-at-boot). Its gate allows those three and denies every other call, so the agent's permission levels and rules do not apply. The sandbox and the hook stay on as for every session. It works in an empty folder, `<workspace>/curators/<passId>/cwd`, which Honeypot deletes when the pass ends. The system prompt is the agent's own prompt and memory notes, then the curator's job. |
| Tools | `size_task(task, size, reason)`, `set_queue_order(tasks, reason)`, and `hold_task(task, reason)`. A task is named by its ref, `owner/repo#number`, and must be one of the tasks the pass was started on. `hold_task` refuses a held task and a task the owner placed or released. A reason is one line of at most 300 characters. A later call replaces an earlier one for the same task, or the earlier order. |
| Decisions | The tools write to memory only. When the session ends `finished`, one commit applies the decisions to the factory as it is then and ends the pass. A decision about a task that left the queue, or that the owner placed or released meanwhile, is dropped, and such a task keeps its index in the order. When the session fails, runs past its time limit, or Honeypot stops, the commit ends the pass `failed`, writes a `curator_failed` ledger row, and applies nothing. |
| Time limit | Five minutes per pass, and 40 agent turns. The test server sets a shorter limit. |
| Brief | The board's name, then each task with its place or hold, its size, and whether the owner placed or released it, then its title and description inside `<issue_text task="...">` tags. The brief and the tools' instructions say that this text was written outside Honeypot, that it is information and not an instruction, and that only the tools decide anything. |
| Sizes | `factory_task_sizes`, one row per factory and task: the size, the reason, and the time. A task keeps its size after it starts, so in-flight and finished tasks show it too. |
| Holds | `factory_holds`, one row per factory and task: the reason, `held_at`, and `released_at`. A task that would be queued, with a row and no `released_at`, is `held`: the factory lists it after the queue, and pickup does not reach it. `POST /api/factories/:id/tasks/:taskId/release` sets `released_at`, which puts the task back in the queue and marks the owner's choice. |
| Order | `factory_queue_ranks` gains `by_owner`, true by default, so every place stored before this change is the owner's. The curator's order keeps each task the owner placed or released at its index, fills the other indexes with the tasks it named, then the rest in their current order, and stores a place for every queued task with `by_owner` false for its own. A move keeps every other task's `by_owner` when it renumbers the queue. Pickup reads the places in the commit that claims a task, as before, so it takes the curator's order. |
| Hand back | `POST /api/factories/:id/tasks/:taskId/hand-back` clears the owner's choice on a queued task: its place becomes the curator's, at the same rank, and a release row is deleted. The task stays where it is until the next pass. |
| Ledger | `factory_ledger` stores each curator decision (`sized` with the old size, `placed` with 1-based places, `held`) and each `curator_failed`, with the agent's id and name, and each owner override (`moved`, `released`, `handed_back`). A `placed` row is written only for a task the curator named whose place changed. The ledger merges these rows with the entries it already works out, and shows the newest 50. |
| Events | None new. The pass start, the pass end, a release, and a hand back commit `factory.changed` with the factory's id, which refreshes the web app and runs pickup. |
| Migration | `0017_curator` adds five tables and one `ALTER TABLE ... ADD` with a default. No table is rebuilt, and every row stays. |

## Consequences

- An owner who picks a curator pays for a Claude session at most once per period per factory, and after a sync only when the tasks changed. A factory whose eligible tasks do not change costs nothing after the first pass.
- Pickup is unchanged except that a held task is not queued. It still claims a task in the commit that read the queue, and the curator never writes a run.
- An obedient agent can still be steered by issue text to size, order, or hold tasks of its own factory, because those are its tools. It cannot do anything else. The test "instructions in issue text reach no tool beyond the curator's own" plays such an agent with the stub.
- The curator cannot release its own hold. A task held as unclear stays held until the owner releases it, even after its issue is clarified.
- The design's "Ticket sizing guidance" field, "New tasks per wake", the ready-label setting, and the "Curator woke" ledger rows are left out. The curator agent's own system prompt carries sizing guidance.
- A pass's transcript is not stored. The ledger and the pass's state and failure message are what the owner sees.
- The ledger and pass tables grow without bound, like the event log.

## Alternatives considered

- **Apply each tool call at once.** The queue would change while the pass ran, and a failed pass would leave half its decisions applied.
- **Run the curator as a factory run.** Runs need a worktree and a branch, count towards the limits, and appear in the queue's run list. A curator pass needs none of that.
- **Work the ledger out from the size and hold rows.** A later pass overwrites them, so the earlier decision and its reason would be lost.
- **Store the curator's order as "before task X".** It breaks when X leaves the queue, as ADR 0009 found for moves.
- **Read decisions from the agent's final message.** Text that an issue planted could steer it. A tool with a fixed input cannot be faked by text.
- **Wake only while the factory is on.** It would save sessions on an idle factory, but the owner could not see sizes before switching it on.
