# ADR 0017: A factory's live floor view renders each step's seats, waiting work, queue, holds, parked tasks, and finished belt from existing events

- Status: accepted
- Date: 2026-12-27

## Context

Phase 5 of the factory plan ends with the live floor view from `FactoryFloor` in the Primepaw mockups: seeing at a glance which agent is working on which task and in which step, who is waiting on the owner, and what is queued, held, blocked, or finished, updating as events arrive.

The owner set these requirements:

- Show which agent is working on which task and in which step, who is waiting on the owner, and what is queued and held, updating as events arrive.
- Follow the `FactoryFloor` design and leave out decoration that needs new assets or dependencies (the "biome"), documenting what was left out.
- Pass the app's accessibility checks in every theme the web app offers, and work with reduced motion.

## Decision

| Concern | Choice |
| --- | --- |
| Route and tab | `/factory/:factoryId/floor`, reached from a **Floor** tab beside **Overview** and **Tasks** in `FactoryPage`. |
| Data source | Uses the existing `factoryQueries.detail(factoryId)` and `factoryQueries.list()` queries with no new server endpoint, table, or event type. The existing SSE invalidation (`run.changed`, `run.handoff`, `factory.changed`, `task.assigned`, `tasks.synced`, `pull_request.changed`) updates the floor live as runs start, wait, hand off between steps, finish, or block. |
| Layout | Matches `FactoryFloor.dc.html`: an **Up next** sidebar (waiting, queued, and held tasks), a floor header with a visual slot gauge (`working`, `waiting`, `free`), a **Belt in** strip for queued and held tasks, one room card per workflow step showing occupied seats (agent avatar, status dot, issue ref, title, round, elapsed time or **Waiting on you** badge) and free seats up to remaining factory slots, a **Parked** panel for blocked and held tasks, and a **Belt out** panel for finished tasks with pull request badges. Every task card and chip links to `/factory/:factoryId/tasks/:taskId`. |
| Reduced motion | All spinning and pulsing indicators on the floor and factory badges use `motion-safe:animate-spin` and `motion-safe:animate-pulse`, so `prefers-reduced-motion: reduce` stops every animation. |
| Accessibility | Tested with `@axe-core/playwright` across all five Primepaw themes (`vscode-dark`, `vscode-light`, `darcula`, `one-dark-pro`, `nord`) and with `reducedMotion: "reduce"`. |

### Left out from `FactoryFloor`

- **The animated biome (`Grass`, `Sand`, `Snow`) and pixel/sprite scene.** Left out because it is decorative and would need new assets or rendering dependencies.
- **Per-step decorative room and floor names (`Office · Ground floor`, `Workshop · First floor`) and per-step min/max instance counts.** Left out because Honeypot's seed workflow has two steps (`Implement` and `Review`) governed by one factory `runLimit` rather than per-step room allocations. Each step room shows who staffs it and the factory's remaining free seats instead.

## Consequences

- Operators can monitor live factory activity across steps, waiting asks, queue, holds, parked tasks, and finished outputs on one screen that updates automatically over SSE.
- No server migration or API surface expansion is required; the floor stays a pure presentation of `FactoryDetail`.
- Adding more steps to a workflow automatically renders one room card per step.

## Alternatives considered

- **Add a dedicated `/api/factories/:id/floor` endpoint.** Unnecessary because `FactoryDetail` already carries every task's state, workflow step visits, agents, queue order, holds, and run limits.
- **Render a canvas or SVG floor map.** Adds custom hit-testing and accessibility complexity compared to semantic HTML landmarks, lists, and links styled with Primepaw tokens.
