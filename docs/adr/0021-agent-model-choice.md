# ADR 0021: Each agent carries an optional model with an app-wide default and runtime fallback

- Status: accepted. Extends [ADR 0003](0003-agent-runtime.md) and [ADR 0013](0013-finish-reports.md).
- Date: 2026-12-30
- Issue: [#43 Decide whether an agent has a photo, description, color, and model](https://github.com/randalvance/honeypot/issues/43)

## Context

Decision issue #43 asked which fields from the prototype belong on `Agent`. The owner chose per-agent model selection and excluded photo, color, and description.

Before this decision, `agents` stored only `id`, `name`, and `profile`, and `claude.ts` never set `Options.model`, so every session used the Claude Agent SDK default model. Different roles in a dark factory need different models, such as a faster model for routine steps or curation and a larger model for planning or review.

## Decision

| Concern | Choice |
| --- | --- |
| Storage | Migration `0025_agent_models.sql` adds nullable `model` columns to `agents`, `runs`, `run_steps`, `chat_messages`, and `curator_passes` via `ALTER TABLE ADD COLUMN`, and creates the single-row `app_settings` table (`id = 1`, `default_model TEXT`). Existing rows keep their data and start with `NULL`, meaning Default. |
| Model precedence | One pure helper, `resolveSessionModels(agentModel, appDefaultModel)`, resolves the model for every session: the agent's `model`, else `app_settings.default_model`, else unset (SDK default). It applies to hand-started runs, each factory workflow step visit (using that step's agent), agent chats, companion chats (using the picked companion agent), and curator passes. |
| Listing available models | `RuntimeAdapter.listModels()` queries the installed Claude Agent SDK's `query().supportedModels()` in a temporary empty directory with no prompt turn, strips the synthetic `"default"` entry into `sdkDefault`, and caches successful results for 5 minutes via `GET /api/models`. When the list cannot be fetched, `GET /api/models` returns HTTP 200 with `available: false` and an empty list so the agent editor keeps the saved value and never blocks saving other fields. |
| Unavailable model fallback | Before starting a query, `claude.ts` checks the requested model against the cached `supportedModels()` catalog by `value` or `resolvedModel`. If the model is absent, or if the SDK returns `error: "model_not_found"` at startup, Honeypot falls back to the app-wide default (if available) or the SDK default instead of failing the session. For runs, Honeypot appends a `run.model.fallback` event to `events`, exposes it in `GET /api/runs/:runId/activity`, and renders it in `RunTranscript`. |
| Recording actual model used | `claude.ts` captures the model reported on non-synthetic `assistant` messages and `result.modelUsage` (falling back to `system/init`) and reports it via `onModel` and the session result. Honeypot persists it on `runs.model` (hand-started runs), `run_steps.model` (workflow step visits), `chat_messages.model` (assistant turns), and `curator_passes.model`. `FinishReport` and `RunTranscript` display it next to cost and tokens. |
| Companion tools | `list_agents` returns each agent's `model` and the app-wide `default_model`. `get_run` includes `model`. No companion action tool modifies an agent's model or app settings. |
| Excluded fields | Photo, color, description, per-step model overrides, and non-Claude providers stay out. The prototype agent editor drops its photo and description editors and adds Default to its model picker. |

## Consequences

- Existing agents keep today's behavior until the owner picks a model on the agent or sets an app-wide default in **Settings** (`/settings`).
- Every run, workflow step, chat reply, and curator pass has an auditable record of which model actually ran.
- Retired or inaccessible saved models never break automated factory runs; the run succeeds on the fallback model and records `run.model.fallback`.
- Folder limits, the OS sandbox, network rules, permissions, trust profiles, the daily budget, and pickup's claim path are unchanged.

## Alternatives considered

- **Store `model` inside `agents.profile` JSON.** Rejected because `companion` shares `AgentProfile` for its fallback profile, and a nullable `agents.model` column keeps `agents` queryable with an explicit additive migration.
- **Hardcode a static list of Claude model ids.** Rejected because account access and available models change over time. Querying `supportedModels()` from the SDK reflects the signed-in account directly and degrades cleanly when offline.
- **Fail runs when a saved model is unavailable.** Rejected because retiring a model would stall an unattended factory until manual intervention. Falling back and logging `run.model.fallback` keeps work moving while making the mismatch visible.
