import BetterSqlite3 from "better-sqlite3";
import { hc } from "hono/client";
import { expect, test } from "vitest";
import type { AppType } from "../src/app.ts";
import type { EventOf } from "../src/events.ts";
import {
	bugFixPlaybook,
	featurePlaybook,
	type Playbook,
	type PlaybookId,
	seedPlaybooks,
} from "../src/modules/playbooks/model.ts";
import type { RunId } from "../src/modules/runs/model.ts";
import {
	featureWorkflow,
	StepId,
	seedWorkflow,
} from "../src/modules/workflows/model.ts";
import {
	type Api,
	assign,
	factoryOn,
	gitHub,
	listRuns,
	ok,
	readFactory,
	ready,
	release,
	runOf,
	serve,
	timeout,
	until,
} from "./factory-support.ts";
import {
	allowEdits,
	errorOf,
	headSeq,
	readEvents,
	startFresh,
	tempDbPath,
} from "./support.ts";

function briefOf(playbook: Playbook, step: string): string {
	const value = playbook.briefs[StepId.parse(step)];
	if (value === undefined) throw new Error(`missing brief for ${step}`);
	return value;
}

async function ended(api: Api, runId: RunId) {
	return until(async () => {
		const { run } = await ok(api.runs[":runId"].$get({ param: { runId } }));
		if (run.state.kind === "running" || run.state.kind === "waiting") {
			throw new Error(`run ${runId} is still ${run.state.kind}`);
		}
		return run;
	});
}

/** Returns the exact brief delivered to each step visit of a stub run, keyed by visit number. */
async function deliveredBriefs(api: Api, runId: RunId) {
	const { parts } = await ok(
		api.runs[":runId"].parts.$get({ param: { runId } }),
	);
	const byVisit = new Map<number, string>();
	for (const entry of parts) {
		if (
			entry.visit !== undefined &&
			entry.part.kind === "tool_call" &&
			entry.part.name === "Edit" &&
			typeof entry.part.input.brief === "string"
		) {
			byVisit.set(entry.visit, entry.part.input.brief);
		}
	}
	return byVisit;
}

async function stepStartedEvents(url: URL, runId: RunId) {
	const head = await headSeq(url);
	const events = await readEvents(url, { after: 0, count: head });
	return events.filter(
		(
			event,
		): event is EventOf<"run.step.started"> & {
			seq: typeof event.seq;
			at: string;
		} => event.type === "run.step.started" && event.runId === runId,
	);
}

test("the server seeds Bug fix and Feature playbooks and returns them by list and id", async () => {
	const server = await startFresh(tempDbPath());
	const api = hc<AppType>(server.url.href).api;

	const listed = await ok(api.playbooks.$get());
	expect(listed.playbooks).toEqual(seedPlaybooks);

	for (const playbook of seedPlaybooks) {
		const found = await ok(
			api.playbooks[":playbookId"].$get({ param: { playbookId: playbook.id } }),
		);
		expect(found.playbook).toEqual(playbook);
	}

	const missing = await api.playbooks[":playbookId"].$get({
		param: { playbookId: "00000000-0000-4000-8000-000000000099" },
	});
	expect(missing.status).toBe(404);
});

test("creating and updating playbooks validates briefs, workflow existence, and case-insensitive unique names", async () => {
	const server = await startFresh(tempDbPath());
	const api = hc<AppType>(server.url.href).api;

	const unknownWorkflow = await api.playbooks.$post({
		json: {
			name: "Custom",
			fits: "Custom tasks",
			workflow: "00000000-0000-4000-8000-000000000099",
			briefs: { implement: "Do it.", review: "Check it." },
		},
	});
	expect(unknownWorkflow.status).toBe(404);

	const badBriefs = await api.playbooks.$post({
		json: {
			name: "Broken",
			fits: "Tasks with bad briefs",
			workflow: seedWorkflow.id,
			briefs: { implement: "   ", deploy: "Unknown step." },
		},
	});
	expect(badBriefs.status).toBe(400);
	expect(await errorOf(badBriefs)).toMatchObject({
		code: "invalid_request",
		issues: [
			{
				path: "briefs.implement",
				message: "missing a brief for the step implement",
			},
			{
				path: "briefs.review",
				message: "missing a brief for the step review",
			},
			{
				path: "briefs.deploy",
				message: "the workflow has no step deploy",
			},
		],
	});

	const duplicateSeed = await api.playbooks.$post({
		json: {
			name: "  bug FIX ",
			fits: "Another bug fix",
			workflow: seedWorkflow.id,
			briefs: { implement: "Fix it.", review: "Verify it." },
		},
	});
	expect(duplicateSeed.status).toBe(409);

	const { playbook: created } = await ok(
		api.playbooks.$post({
			json: {
				name: "Chore",
				fits: "Small dependency bumps and cleanup.",
				workflow: seedWorkflow.id,
				briefs: {
					implement: "Keep the diff minimal.",
					review: "Verify CI and formatting.",
				},
			},
		}),
		201,
	);
	expect(created).toMatchObject({
		name: "Chore",
		fits: "Small dependency bumps and cleanup.",
		workflow: seedWorkflow.id,
		briefs: {
			implement: "Keep the diff minimal.",
			review: "Verify CI and formatting.",
		},
	});

	const badUpdate = await api.playbooks[":playbookId"].$put({
		param: { playbookId: created.id },
		json: {
			name: "Chore",
			fits: "Small dependency bumps.",
			workflow: featureWorkflow.id,
			briefs: { implement: "Keep minimal.", review: "", extra: "Nope." },
		},
	});
	expect(badUpdate.status).toBe(400);
	expect(await errorOf(badUpdate)).toMatchObject({
		code: "invalid_request",
		issues: [
			{ path: "briefs.plan", message: "missing a brief for the step plan" },
			{
				path: "briefs.review",
				message: "missing a brief for the step review",
			},
			{ path: "briefs.extra", message: "the workflow has no step extra" },
		],
	});

	const dupUpdate = await api.playbooks[":playbookId"].$put({
		param: { playbookId: created.id },
		json: {
			name: "FEATURE",
			fits: "Clash",
			workflow: seedWorkflow.id,
			briefs: { implement: "Fix it.", review: "Check it." },
		},
	});
	expect(dupUpdate.status).toBe(409);

	const { playbook: updated } = await ok(
		api.playbooks[":playbookId"].$put({
			param: { playbookId: created.id },
			json: {
				name: "Chore updated",
				fits: "Cleanup and docs.",
				workflow: featureWorkflow.id,
				briefs: {
					plan: "List files to clean.",
					implement: "Clean them safely.",
					review: "Check no behavior changed.",
				},
			},
		}),
	);
	expect(updated.name).toBe("Chore updated");
	expect(updated.workflow).toBe(featureWorkflow.id);

	const deleted = await api.playbooks[":playbookId"].$delete({
		param: { playbookId: created.id },
	});
	expect(deleted.status).toBe(204);

	const gone = await api.playbooks[":playbookId"].$get({
		param: { playbookId: created.id },
	});
	expect(gone.status).toBe(404);

	const head = await headSeq(server.url);
	const events = await readEvents(server.url, { after: 0, count: head });
	expect(
		events.filter(
			(event) =>
				event.type === "playbook.changed" && event.playbookId === created.id,
		),
	).toHaveLength(3);
});

test("deleting a playbook used as a factory default fails with 409 conflict", async () => {
	const github = await gitHub([ready(1, "Task one")]);
	const { api, server } = await serve(github);
	const { factory } = await factoryOn(api, server.url);

	const response = await api.playbooks[":playbookId"].$delete({
		param: { playbookId: bugFixPlaybook.id },
	});
	expect(response.status).toBe(409);
	expect(await errorOf(response)).toEqual({
		code: "conflict",
		message: "a factory uses this playbook as its default",
	});

	const { playbook: custom } = await ok(
		api.playbooks.$post({
			json: {
				name: "Spike",
				fits: "Exploratory spikes.",
				workflow: seedWorkflow.id,
				briefs: { implement: "Prototype.", review: "Evaluate." },
			},
		}),
		201,
	);
	await ok(
		api.factories[":factoryId"].$put({
			param: { factoryId: factory.id },
			json: { defaultPlaybookId: custom.id },
		}),
	);

	const blockedDelete = await api.playbooks[":playbookId"].$delete({
		param: { playbookId: custom.id },
	});
	expect(blockedDelete.status).toBe(409);

	await ok(
		api.factories[":factoryId"].$put({
			param: { factoryId: factory.id },
			json: { defaultPlaybookId: bugFixPlaybook.id },
		}),
	);
	const okDelete = await api.playbooks[":playbookId"].$delete({
		param: { playbookId: custom.id },
	});
	expect(okDelete.status).toBe(204);
});

test(
	"a Bug fix task delivers Bug fix step briefs to each step and records run.step.started events",
	async () => {
		const github = await gitHub([
			ready(
				1,
				"Fix crash on empty input",
				[
					'@implement tool report_outcome {"outcome":"done","note":"Added null check and test."}',
					'@review tool report_outcome {"outcome":"approved","note":"Root cause fixed."}',
				].join("\n"),
			),
		]);
		const { api, gateDir, server } = await serve(github);
		const { agent, factory, tasks } = await factoryOn(api, server.url);
		expect(factory.defaultPlaybookId).toBe(bugFixPlaybook.id);

		await ok(
			api.factories[":factoryId"].$put({
				param: { factoryId: factory.id },
				json: { on: true },
			}),
		);
		await assign(api, tasks(1), agent.id);
		const run = await runOf(api, tasks(1));
		await release(gateDir, run.id);
		const finished = await ended(api, run.id);

		expect(finished.state.kind).toBe("succeeded");
		expect(finished.playbook).toEqual({
			id: bugFixPlaybook.id,
			name: "Bug fix",
		});
		expect(finished.workflow?.steps.map((s) => [s.step, s.brief])).toEqual([
			["implement", briefOf(bugFixPlaybook, "implement")],
			["review", briefOf(bugFixPlaybook, "review")],
		]);

		const briefs = await deliveredBriefs(api, run.id);
		expect(briefs.get(0)).toContain("# Playbook brief (Bug fix)");
		expect(briefs.get(0)).toContain(
			"Written by the owner in Honeypot for the Implement step:",
		);
		expect(briefs.get(0)).toContain(briefOf(bugFixPlaybook, "implement"));

		expect(briefs.get(1)).toContain("# Playbook brief (Bug fix)");
		expect(briefs.get(1)).toContain(
			"Written by the owner in Honeypot for the Review step:",
		);
		expect(briefs.get(1)).toContain(briefOf(bugFixPlaybook, "review"));

		const started = await stepStartedEvents(server.url, run.id);
		expect(started).toMatchObject([
			{
				type: "run.step.started",
				runId: run.id,
				visit: 0,
				step: "implement",
				agentId: agent.id,
				playbookId: bugFixPlaybook.id,
				brief: briefOf(bugFixPlaybook, "implement"),
			},
			{
				type: "run.step.started",
				runId: run.id,
				visit: 1,
				step: "review",
				agentId: agent.id,
				playbookId: bugFixPlaybook.id,
				brief: briefOf(bugFixPlaybook, "review"),
			},
		]);
	},
	timeout,
);

test(
	"a Feature task runs plan -> implement -> review with a review loop, staffs plan and review from stepAgents, and propagates the plan to both implement and review",
	async () => {
		const planNote =
			"PLAN_MARKER: Add PlaybooksStore, wire /api/playbooks, and add tests.";
		const github = await gitHub([
			ready(
				1,
				"Add playbooks feature",
				[
					`@plan tool report_outcome ${JSON.stringify({ outcome: "done", note: planNote })}`,
					'@implement#1 tool report_outcome {"outcome":"done","note":"Implemented first pass."}',
					'@review#1 tool report_outcome {"outcome":"changes_requested","note":"Handle duplicate names."}',
					'@implement#2 tool report_outcome {"outcome":"done","note":"Added duplicate name check."}',
					'@review#2 tool report_outcome {"outcome":"approved","note":"Matches the plan and tests pass."}',
				].join("\n"),
			),
		]);
		const { api, gateDir, server } = await serve(github);
		const {
			agent: implementer,
			factory,
			tasks,
		} = await factoryOn(api, server.url);
		const { agent: planner } = await ok(
			api.agents.$post({
				json: {
					name: "Planner",
					profile: { systemPrompt: "", skills: [], mcpServers: {} },
				},
			}),
			201,
		);
		const { agent: reviewer } = await ok(
			api.agents.$post({
				json: {
					name: "Reviewer",
					profile: { systemPrompt: "", skills: [], mcpServers: {} },
				},
			}),
			201,
		);
		await allowEdits(server.url, planner.id);
		await allowEdits(server.url, reviewer.id);

		await ok(
			api.factories[":factoryId"].$put({
				param: { factoryId: factory.id },
				json: {
					on: true,
					defaultPlaybookId: featurePlaybook.id,
					stepAgents: { plan: planner.id, review: reviewer.id },
				},
			}),
		);

		await assign(api, tasks(1), implementer.id);
		const run = await runOf(api, tasks(1));
		await release(gateDir, run.id);
		const finished = await ended(api, run.id);

		expect(finished.state.kind).toBe("succeeded");
		expect(finished.playbook).toEqual({
			id: featurePlaybook.id,
			name: "Feature",
		});
		expect(finished.workflow?.id).toBe(featureWorkflow.id);
		expect(
			finished.workflow?.steps.map((s) => [s.step, s.agent.name, s.brief]),
		).toEqual([
			["plan", "Planner", briefOf(featurePlaybook, "plan")],
			["implement", "Scout", briefOf(featurePlaybook, "implement")],
			["review", "Reviewer", briefOf(featurePlaybook, "review")],
			["implement", "Scout", briefOf(featurePlaybook, "implement")],
			["review", "Reviewer", briefOf(featurePlaybook, "review")],
		]);

		const briefs = await deliveredBriefs(api, run.id);
		// Visit 0: plan gets Feature's plan brief.
		expect(briefs.get(0)).toContain("# Playbook brief (Feature)");
		expect(briefs.get(0)).toContain(briefOf(featurePlaybook, "plan"));

		// Visit 1: implement round 1 gets Feature's implement brief + plan as immediate handoff.
		expect(briefs.get(1)).toContain(briefOf(featurePlaybook, "implement"));
		expect(briefs.get(1)).toContain("# What the Plan step handed over");
		expect(briefs.get(1)).toContain(planNote);

		// Visit 2: review round 1 gets Feature's review brief + implement as immediate handoff + plan as earlier handoff.
		expect(briefs.get(2)).toContain(briefOf(featurePlaybook, "review"));
		expect(briefs.get(2)).toContain("# What the Implement step handed over");
		expect(briefs.get(2)).toContain("Implemented first pass.");
		expect(briefs.get(2)).toContain("# Earlier handoff from Plan");
		expect(briefs.get(2)).toContain(planNote);

		// Visit 3: implement round 2 gets review's changes_requested as immediate handoff + plan as earlier handoff.
		expect(briefs.get(3)).toContain("# What the Review step handed over");
		expect(briefs.get(3)).toContain("Handle duplicate names.");
		expect(briefs.get(3)).toContain("# Earlier handoff from Plan");
		expect(briefs.get(3)).toContain(planNote);

		// Visit 4: review round 2 gets implement round 2 as immediate handoff + plan as earlier handoff.
		expect(briefs.get(4)).toContain("# What the Implement step handed over");
		expect(briefs.get(4)).toContain("Added duplicate name check.");
		expect(briefs.get(4)).toContain("# Earlier handoff from Plan");
		expect(briefs.get(4)).toContain(planNote);

		const started = await stepStartedEvents(server.url, run.id);
		expect(
			started.map((e) => [e.visit, e.step, e.agentId, e.playbookId, e.brief]),
		).toEqual([
			[
				0,
				"plan",
				planner.id,
				featurePlaybook.id,
				briefOf(featurePlaybook, "plan"),
			],
			[
				1,
				"implement",
				implementer.id,
				featurePlaybook.id,
				briefOf(featurePlaybook, "implement"),
			],
			[
				2,
				"review",
				reviewer.id,
				featurePlaybook.id,
				briefOf(featurePlaybook, "review"),
			],
			[
				3,
				"implement",
				implementer.id,
				featurePlaybook.id,
				briefOf(featurePlaybook, "implement"),
			],
			[
				4,
				"review",
				reviewer.id,
				featurePlaybook.id,
				briefOf(featurePlaybook, "review"),
			],
		]);

		// Verify finish report includes playbook, uses implement for summary, and puts plan + reviews in verdicts.
		const { reports } = await ok(
			api.factories[":factoryId"].tasks[":taskId"].reports.$get({
				param: { factoryId: factory.id, taskId: tasks(1) },
			}),
		);
		expect(reports).toHaveLength(1);
		expect(reports[0]?.playbook).toEqual({
			id: featurePlaybook.id,
			name: "Feature",
		});
		expect(reports[0]?.lookBack.summary).toMatchObject({
			stepId: "implement",
			note: "Added duplicate name check.",
		});
		expect(
			reports[0]?.lookBack.verdicts.map((v) => [v.stepId, v.outcome]),
		).toEqual([
			["plan", "done"],
			["review", "changes_requested"],
			["review", "approved"],
		]);
	},
	timeout,
);

test(
	"changing defaultPlaybookId while a run is live keeps the live run on its original playbook, and a subsequent Retry starts fresh at the new playbook's entry step",
	async () => {
		const github = await gitHub([
			ready(
				1,
				"Flaky review then switch to Feature",
				[
					'@plan tool report_outcome {"outcome":"done","note":"Fresh plan on retry."}',
					'@implement tool report_outcome {"outcome":"done","note":"Did the work."}',
					'@review tool report_outcome {"outcome":"changes_requested","note":"Needs another pass."}',
				].join("\n"),
			),
		]);
		const { api, gateDir, server } = await serve(github);
		const { agent, factory, tasks } = await factoryOn(api, server.url);

		await ok(
			api.factories[":factoryId"].$put({
				param: { factoryId: factory.id },
				json: { on: true, fixRounds: 0 },
			}),
		);
		await assign(api, tasks(1), agent.id);
		const first = await runOf(api, tasks(1));

		// Switch the factory's default playbook to Feature while the Bug fix run is live at visit 0.
		await ok(
			api.factories[":factoryId"].$put({
				param: { factoryId: factory.id },
				json: { defaultPlaybookId: featurePlaybook.id },
			}),
		);
		const updatedFactory = await readFactory(api, factory.id);
		expect(updatedFactory.defaultPlaybookId).toBe(featurePlaybook.id);
		expect(updatedFactory.workflow.id).toBe(featureWorkflow.id);

		// Release the live run: it must still finish its original Bug fix workflow (implement -> review -> fix_rounds).
		await release(gateDir, first.id);
		const blocked = await ended(api, first.id);
		expect(blocked.state).toMatchObject({
			kind: "failed",
			reason: "fix_rounds",
		});
		expect(blocked.playbook).toEqual({
			id: bugFixPlaybook.id,
			name: "Bug fix",
		});
		expect(blocked.workflow?.id).toBe(seedWorkflow.id);
		// Visit 2 (unstarted fix_rounds visit) must NOT emit run.step.started.
		const firstStarted = await stepStartedEvents(server.url, first.id);
		expect(firstStarted.map((e) => [e.visit, e.step, e.playbookId])).toEqual([
			[0, "implement", bugFixPlaybook.id],
			[1, "review", bugFixPlaybook.id],
		]);

		// Now retry: because the playbook changed to Feature, the new run starts fresh at Feature's entry step (plan).
		await ok(
			api.factories[":factoryId"].tasks[":taskId"].retry.$post({
				param: { factoryId: factory.id, taskId: tasks(1) },
			}),
		);
		const second = await until(async () => {
			const found = (await listRuns(api)).find((r) => r.id !== first.id);
			if (!found) throw new Error("retry run has not started yet");
			return found;
		});
		expect(second.playbook).toEqual({
			id: featurePlaybook.id,
			name: "Feature",
		});
		expect(second.workflow?.id).toBe(featureWorkflow.id);
		expect(second.resumedFrom).toBeUndefined();
		expect(second.workflow?.steps[0]?.step).toBe("plan");
		expect(second.workflow?.steps[0]?.brief).toBe(
			briefOf(featurePlaybook, "plan"),
		);

		await release(gateDir, second.id);
		await ended(api, second.id);
	},
	timeout,
);

test("updating a factory rejects an unknown defaultPlaybookId with 404", async () => {
	const github = await gitHub([ready(1, "Task one")]);
	const { api, server } = await serve(github);
	const { factory } = await factoryOn(api, server.url);

	const response = await api.factories[":factoryId"].$put({
		param: { factoryId: factory.id },
		json: {
			defaultPlaybookId: "00000000-0000-4000-8000-000000000099" as PlaybookId,
		},
	});
	expect(response.status).toBe(404);
});

test(
	"retrying a pre-playbook run after switching to another playbook on the same workflow starts fresh at the entry step",
	async () => {
		const github = await gitHub([
			ready(
				1,
				"Legacy blocked task",
				[
					'@implement tool report_outcome {"outcome":"done","note":"Implemented."}',
					'@review tool report_outcome {"outcome":"failed","note":"Reviewer crashed."}',
				].join("\n"),
			),
		]);
		const { api, gateDir, server, dbPath } = await serve(github);
		const { agent, factory, tasks } = await factoryOn(api, server.url);
		await ok(
			api.factories[":factoryId"].$put({
				param: { factoryId: factory.id },
				json: { on: true },
			}),
		);
		await assign(api, tasks(1), agent.id);
		const first = await runOf(api, tasks(1));
		await release(gateDir, first.id);
		const blocked = await ended(api, first.id);
		expect(blocked.state.kind).toBe("failed");
		expect(blocked.workflow?.steps.at(-1)?.step).toBe("review");

		// Simulate a run created before playbooks existed.
		const sqlite = new BetterSqlite3(dbPath);
		sqlite
			.prepare(
				"update runs set playbook_id = null, playbook_name = null, playbook_briefs = null where id = ?",
			)
			.run(first.id);
		sqlite.close();

		const { playbook: custom } = await ok(
			api.playbooks.$post({
				json: {
					name: "Hotfix",
					fits: "Urgent hotfixes on the two-step workflow.",
					workflow: seedWorkflow.id,
					briefs: {
						implement: "Apply the minimal hotfix.",
						review: "Check for regressions only.",
					},
				},
			}),
			201,
		);
		await ok(
			api.factories[":factoryId"].$put({
				param: { factoryId: factory.id },
				json: { defaultPlaybookId: custom.id },
			}),
		);

		await ok(
			api.factories[":factoryId"].tasks[":taskId"].retry.$post({
				param: { factoryId: factory.id, taskId: tasks(1) },
			}),
		);
		const second = await until(async () => {
			const found = (await listRuns(api)).find((r) => r.id !== first.id);
			if (!found) throw new Error("retry run has not started yet");
			return found;
		});
		expect(second.playbook).toEqual({ id: custom.id, name: "Hotfix" });
		expect(second.resumedFrom).toBeUndefined();
		expect(second.workflow?.steps[0]?.step).toBe("implement");
		expect(second.workflow?.steps[0]?.brief).toBe("Apply the minimal hotfix.");

		await release(gateDir, second.id);
		await ended(api, second.id);
	},
	timeout,
);
