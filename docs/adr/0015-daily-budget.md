# ADR 0015: One daily budget across all factories pauses pickup and curators at local midnight boundaries, and step visits record SDK cost and tokens

- Status: accepted
- Date: 2026-12-27

## Context

[ADR 0008](0008-factory-pickup.md) and [ADR 0009](0009-factory-queue-pause-and-timed-sync.md) cap concurrent factory runs, and [ADR 0014](0014-factory-curator.md) adds scheduled curator passes. None of those bounds total daily spend, and [ADR 0013](0013-finish-reports.md) left cost and token use out of finish reports because Honeypot did not record what the runtime reported.

The pinned `@anthropic-ai/claude-agent-sdk` (0.3.322) already reports `total_cost_usd` and per-model token totals (`modelUsage`) on every `SDKResultMessage` (both success and error results).

The owner set these requirements:

- Record cost and tokens per run step, and show them in finish reports.
- One daily budget for all factories, set in factory settings, off by default. Curator passes count towards it.
- When today's spend reaches the budget, pickup starts nothing new in any factory and no curator pass starts. Running steps finish, the same as turning a factory off.
- The factory list and the Inbox say "Daily budget reached", with the amount spent.
- The budget resets at local midnight. The owner can raise the budget, or choose "Keep going today", which lifts the pause until local midnight.
- Pickup still reads state from the database and claims in one commit; the budget check is part of that read.

The folder limits, the sandbox, the permissions, the network deny, and pickup's one-commit claim of ADRs 0006 to 0008 stay as they are.

## Decision

| Concern | Choice |
| --- | --- |
| SDK usage | `claude.ts` extracts `Usage` (`costUsd`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheCreationTokens`) from `SDKResultMessage.total_cost_usd` and `modelUsage` (falling back to `usage` when `modelUsage` is empty) on every run and curator result, including waiting and failed results. Non-finite or negative values clamp to zero at the adapter boundary. |
| Step usage storage | `run_steps` gains nullable `cost_usd`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`, and `usage_at` columns. Because a resumed session in the Claude Agent SDK reports cumulative totals for the session, updating a step visit takes the maximum of existing and incoming fields so resumes never double-count and a zeroed crash result never erases recorded spend. `usage_at` is set when usage is written, because failed and waiting step visits leave `ended_at` null. |
| Curator spend | `curator_passes` gains the same five nullable usage columns, written when a pass finishes or fails. Curator passes already record `ended_at` (with `started_at` as fallback). |
| Budget settings | `factory_settings` gains nullable `daily_budget_usd` (null means off) and `budget_override_day` (a local `YYYY-MM-DD` date string for "Keep going today"). `PUT /api/factories/budget` sets or clears the limit and clears any same-day override. `POST /api/factories/budget/keep-going` records today's local date key and conflicts when the budget has not been reached. |
| Today's spend and local midnight | `localDay(now)` computes the server's local calendar day key and the UTC ISO timestamps of local midnight and the next local midnight. Today's spend sums `run_steps.cost_usd` where `usage_at` falls in that window plus `curator_passes.cost_usd` where `coalesce(ended_at, started_at)` falls in that window, rounded to microdollars (`1e-6`). At local midnight the window shifts and any prior `budget_override_day` no longer matches, so both spend and the override reset with no counter mutation. A timer fires at the next local midnight to wake pickup and curators and publish `factory.changed`. |
| Pickup and curator check | `pick(tx)` inside `runs.startEach`'s one `db.commit` checks `budgetOf(tx).paused` and returns nothing while paused. `wake(factoryId)` checks `budgetOf(tx).paused` inside its pass-claim commit and avoids stamping the in-memory wake timestamp when blocked so lifting the pause wakes overdue curators at once. Running steps and passes finish normally. |
| Factory state and Inbox | `FactoryState` gains `budget_reached` for an `on` factory that is not manually paused while the daily budget is reached. `GET /api/factories` and `GET /api/factories/inbox` both return `budget: DailyBudget`. The Factory list, factory header, and Inbox show "Daily budget reached" with today's spend, a link to raise the budget, and "Keep going today". |
| Finish reports | `ReportStep` and `FinishReport` gain optional `usage`. `FinishReport.usage` sums the worked steps' usage. Pre-existing runs with null columns omit usage. |
| Ledger and event | `factory.changed` gains optional `budgetKeptGoing` so the factory ledger records when the owner chose "Keep going today". |
| Migration | `0018_daily_budget` uses `ALTER TABLE ... ADD` for 13 nullable columns across `curator_passes`, `factory_settings`, and `run_steps`. No table is rebuilt, and every existing row stays intact. |

## Consequences

- Daily spend is an estimate reported by the Claude Agent SDK, not a billing statement.
- Only factory run steps and curator passes count towards the factory daily budget. Hand-started runs and chats do not.
- Because spend is written when a step turn ends (waiting, finished, or failed), a very long-running step does not stop other factories until its turn finishes, and a step already running when the budget is reached finishes its turn.
- If a step pauses before local midnight and resumes after midnight, its cumulative session spend moves into the new day's window, which is slightly conservative for the new day and never undercounts.
- Two servers sharing one database file enforce the same daily budget and override because pickup and curator claims read `factory_settings`, `run_steps`, and `curator_passes` inside their transactions.

## Alternatives considered

- **Maintain a mutable `spent_today` counter column reset by a midnight job.** A missed midnight job or a crash would leave stale spend, and two servers could drift. Summing committed step and pass rows in today's local window is stateless and idempotent.
- **Count agent minutes instead of USD.** The pinned Claude Agent SDK already reports `total_cost_usd` and `modelUsage` directly.
- **Cancel running steps when the budget is reached.** The owner chose to let running steps finish, matching turning a factory off.
