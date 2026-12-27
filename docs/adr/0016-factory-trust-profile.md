# ADR 0016: A factory's trust profile chooses what its agents ask about without widening any limit

- Status: accepted
- Date: 2026-12-27

## Context

[ADR 0007](0007-agent-permissions.md) gives each agent its own permission levels, starting with `edit` and `command` at Ask. [ADR 0008](0008-factory-pickup.md) kept those levels for factory runs and warned the owner before saving a project allow rule for edits. Running several factories with different risk profiles (for example, an internal docs board versus a production API board) meant either editing every agent's global levels or saving rules per project and per agent.

The owner set these requirements:

- A per-factory trust profile chooses which permission levels apply to agents while they work for that factory:
  - **Agent's own levels** (`agent`, default): today's behaviour.
  - **Careful** (`careful`): edits and commands ask.
  - **Standard** (`standard`): edits in the run's own copy of the code are allowed, commands ask.
  - **Trusted** (`trusted`): edits and commands are allowed.
- It only changes what is asked about. It never widens the sandbox, folder limits, network deny, or what ADR 0007 always blocks, and saved rules still apply.
- Chats and plain runs are not affected.
- Factory Settings clearly states what each profile lets agents do without asking.

## Decision

| Concern | Choice |
| --- | --- |
| Storage | `factories.trust_profile` (`text`, not null, default `'agent'`), added by `0019_trust_profile.sql` with `ALTER TABLE` so every existing factory keeps `"agent"` and no table is rebuilt. `PUT /api/factories/:id` accepts `trustProfile`. |
| Scope | `runs/store.ts` passes a live reader `trustProfile: (read) => trustProfileOf(read, factoryId)` in `GateScope` only for runs with `run.task !== undefined`. Hand-started runs (`run.task === undefined`) and chats omit it and are unaffected. |
| Evaluation order | Unchanged from ADR 0007: fixed limits (`checkFileTool` folder check and `git push`/`checkout`/`switch` refusals) run before `evaluate`, then deny rules, then a kind or tool set to Deny, then allow rules, then the effective level. |
| Level override | `applyTrustProfile` overrides only `edit` and `command` when the agent's own level for that kind is not `deny`: `careful` sets both to `ask`, `standard` sets `edit` to `allow` and `command` to `ask`, and `trusted` sets both to `allow`. An explicit `deny` level on an agent (for example, a read-only reviewer with `edit: deny`) stays `deny`, `network` stays fixed at `deny`, and `other` and `mcp:*` keep the agent's own levels. |
| Decision history | `DecidedBy` (`type: "level"`) gains optional `profile?: TrustProfile` when a non-default trust profile supplied the level, so permission history names both the level and the trust profile. |
| Asking warnings | `askingAgents` in `factories/store.ts` applies `applyTrustProfile` before computing edit and command warnings, so a `standard` factory warns only about commands and a `trusted` factory shows no edit or command warnings. |
| UI | Factory Settings adds a **Trust profile** radio group naming each profile and what it allows without asking, with a note stating what stays fixed. Non-default profiles also appear in the factory header and factory card footer. |

## Consequences

- An owner can run a factory unattended on edits (`standard`) or on edits and sandboxed tests (`trusted`) without changing each agent's levels for chats or plain runs.
- A `careful` factory forces edits and commands to ask even for an agent whose own levels allow them, unless a saved allow rule matches.
- Folder limits (ADR 0006), the OS sandbox, network deny, git push/branch blocks, risky-action checks, explicit `deny` levels, and saved deny rules remain unchanged under every profile.
- Changing a factory's trust profile takes effect on the next tool call of its live runs because the gate reads the factory row on each check.

## Alternatives considered

- **Add a factory scope to `permission_rules`.** Rules match patterns per subject and kind, whereas a trust profile applies cleanly to every agent working any step of the factory.
- **Let `trusted` override explicit `deny` levels.** That would let a factory setting lift a deliberate denial on a read-only agent, violating "it only changes what is asked about".
- **Override `permissionMode` or `autoAllowBashIfSandboxed` in `claude.ts`.** That would bypass Honeypot's permission hook, saved deny rules, and decision history. Keeping the profile inside `evaluate` preserves every invariant of ADRs 0006 and 0007.
