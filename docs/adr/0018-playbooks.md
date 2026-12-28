# ADR 0018: Playbooks pair workflows with owner-written step briefs and per-task selection

- Status: accepted
- Date: 2026-12-28
- Issues: #6, #5

## Context

Phase 4 gave factories one fixed workflow ("Implement, then review"). Different kinds of work need different strategies: a clear bug fix can go straight to Implement and Review, while a larger feature benefits from a Plan step first, and each step's agent needs guidance tailored to that kind of task without blurring the boundary between owner instructions and untrusted GitHub issue text.

The owner set these requirements:

- Ship two seed playbooks out of the box (**Bug fix** and **Feature**), with a second seed workflow (**Plan, implement, then review**).
- Keep every playbook brief written by the owner in Honeypot, marked separately from GitHub issue text, and recorded in the event log when delivered.
- Let a factory choose a playbook per task via owner override, curator choice, GitHub label rules, or the factory's default playbook, while pinning live runs to the playbook they started with.
- Provide Playbooks and Workflows editors with full domain rule validation and a live read-only step graph, keeping human gates out of scope.

## Decision

| Concern | Choice |
| --- | --- |
| Playbooks | A `Playbook` pairs a `name` (unique ignoring case), `fits` (what tasks it suits), `workflow` (`WorkflowId`), and `briefs` (`Record<StepId, string>`, one non-empty brief per step of its workflow). CRUD routes live at `/api/playbooks`; deleting a playbook referenced by any factory's default or label rules fails with `409 conflict`. |
| Seed playbooks & Feature workflow | Startup seeds two workflows (`Implement, then review` and `Plan, implement, then review`) and two playbooks (`Bug fix` on `Implement, then review`, `Feature` on `Plan, implement, then review`). Existing factories default to `Bug fix` and keep the initial `bug -> Bug fix` label rule. |
| Per-step briefs & event log | Each step visit adds a `# Playbook brief (<name>)` section written by the owner in Honeypot after the task brief (which keeps its external-text warning). Starting a step visit emits `run.step.started` with `playbookId` and `brief`, and snapshots `playbook` on the run and `brief` on `RunStep` so later edits or deletes never alter past runs. Playbook and workflow writes emit `playbook.changed` and `workflow.changed`. |
| Multi-step handoffs | In addition to the immediately preceding visit's handoff, `stepBrief` forwards the newest earlier handoff from each distinct earlier step, marked as information from an agent. A Plan note therefore reaches Implement and Review, including across review loops and retries. |
| Choosing order & label rules | A factory resolves each task's playbook in priority order: (1) owner override (`source: "owner"`), (2) curator choice (`source: "curator"`), (3) first matching case-insensitive GitHub label rule (`source: "rule"`), (4) the factory's `defaultPlaybookId` (`source: "default"`). |
| Curator `pick_playbook` | The curator receives the available playbooks (`name`, `fits`, workflow steps) and gains the `pick_playbook` tool. Its picks apply in the same commit that finishes the pass, skip tasks with an owner override, and record `playbook_picked` rows in the factory ledger. Playbook changes also wake the curator when eligible tasks exist. |
| Owner overrides & live-run pinning | `PUT /api/factories/:factoryId/tasks/:taskId/playbook` sets or clears (`null`) a per-task owner override and writes `playbook_overridden` or `playbook_cleared` to the ledger. Live runs keep the playbook they started with; an override takes effect on the next attempt. Retrying a blocked task resumes at its blocked step only when its playbook and workflow still match the blocked run; otherwise it starts fresh at the new workflow's entry step. |
| Step agents across workflows | Factory Settings merges factory-staffed steps across available workflows (for example Plan and Review) into one `stepAgents` map, so a factory can staff every step regardless of which playbook each task runs. |
| Workflow & playbook editors | `POST /api/workflows` and `PUT /api/workflows/:workflowId` enforce all eight domain workflow rules (`WorkflowInput`) and return `409 conflict` if a run using the workflow is active or if editing steps would break any referencing playbook's briefs. The web app adds `/playbooks` for playbook CRUD and extends `/workflows` with create/edit forms, live rule validation, and a read-only `WorkflowGraph` component styled with Primepaw semantic tokens. |
| Migrations | `0020_playbooks` adds the `playbooks` table, `factories.default_playbook_id`, and playbook/brief columns on runs and step visits; `0021_playbook_selection` adds `factories.playbook_rules` and `factory_task_playbooks` for curator picks and owner overrides. |

## Consequences

- Bug fixes and features can follow different workflows and per-step briefs inside the same factory, chosen automatically by label rules or the curator and overridden per task by the owner.
- Every step brief delivered to an agent is auditable in the event log (`run.step.started`) and clearly separated from GitHub issue text.
- The invariant "a playbook has a brief for every step in its workflow" holds in both directions: playbooks cannot save with missing or unknown step briefs, and workflows cannot drop or add steps while a referencing playbook depends on them.
- Human approval gates remain out of scope (`Staff` stays `"assignee" | "factory"`).

## Alternatives considered

- **Allow workflows to mutate steps and auto-fill blank briefs on referencing playbooks.** Rejected because empty or placeholder briefs silently weaken owner instructions and break the domain rule that every step has an owner-written brief.
- **Add a drag-and-drop graph canvas library for the workflow editor.** Rejected to keep dependencies minimal and preserve keyboard and screen-reader accessibility across all five Primepaw themes; form controls paired with a live read-only step graph cover workflow authoring cleanly.
- **Let the curator override owner playbook choices on the next pass.** Rejected for the same reason as queue placement and holds in ADR 0014: the owner's explicit choice always wins until the owner resets it.
