import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import BetterSqlite3 from "better-sqlite3";
import { expect, test } from "vitest";
import { createBroadcast } from "../src/broadcast.ts";
import { openDatabase } from "../src/db.ts";
import {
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
	setFactory,
	states,
	statusLabels,
	tasksOf,
	timeout,
	until,
} from "./factory-support.ts";
import { tempDbPath } from "./support.ts";

const migrationsDir = fileURLToPath(new URL("../drizzle", import.meta.url));

test(
	"step visits record cost and tokens without double-counting resumes, and finish reports show them",
	async () => {
		const github = await gitHub([
			ready(
				1,
				"Track usage",
				[
					"@implement cost 0.25 1000 400 200 50",
					"@implement bash echo checked",
					"@review cost 0.15 800 200 100 0",
				].join("\n"),
			),
		]);
		const { api, gateDir, server } = await serve(github);
		const { agent, factory, tasks } = await factoryOn(api, server.url);
		await setFactory(api, factory.id, { on: true });
		await assign(api, tasks(1), agent.id);
		const run = await runOf(api, tasks(1));

		const request = await until(async () => {
			const { requests } = await ok(
				api.permissions.requests.$get({
					query: { waiting: "true", runId: run.id },
				}),
			);
			const [first] = requests;
			if (!first) throw new Error("waiting for permission request");
			return first;
		});
		const duringWait = await ok(api.factories.$get());
		expect(
			duringWait.budget.spentUsd,
			"spend from a waiting step is already counted",
		).toBeCloseTo(0.25, 6);

		await ok(
			api.permissions.requests[":requestId"].answer.$post({
				param: { requestId: request.id },
				json: { decision: "allow" },
			}),
		);
		await release(gateDir, run.id);

		const [report] = await until(async () => {
			const { reports } = await ok(
				api.factories[":factoryId"].tasks[":taskId"].reports.$get({
					param: { factoryId: factory.id, taskId: tasks(1) },
				}),
			);
			if (reports.length === 0) throw new Error("report not ready");
			return reports;
		});
		expect(report?.steps.map((step) => step.usage)).toEqual([
			{
				costUsd: 0.25,
				inputTokens: 1000,
				outputTokens: 400,
				cacheReadTokens: 200,
				cacheCreationTokens: 50,
			},
			{
				costUsd: 0.15,
				inputTokens: 800,
				outputTokens: 200,
				cacheReadTokens: 100,
				cacheCreationTokens: 0,
			},
		]);
		expect(report?.usage).toEqual({
			costUsd: 0.4,
			inputTokens: 1800,
			outputTokens: 600,
			cacheReadTokens: 300,
			cacheCreationTokens: 50,
		});
		const after = await ok(api.factories.$get());
		expect(after.budget.spentUsd).toBeCloseTo(0.4, 6);
	},
	timeout,
);

test(
	"reaching the daily budget stops pickup and curator passes across all factories while running steps finish, and raising it or keeping going resumes work",
	async () => {
		const github = await gitHub(
			[
				ready(1, "Expensive task", "@implement cost 0.60\n@review cost 0.50"),
				ready(2, "Queued on A", "@implement cost 0.05\n@review cost 0.05"),
			],
			{
				"acme/web": [
					ready(3, "Running on B", "@implement cost 0.05\n@review cost 0.05"),
					ready(4, "Queued on B", "@implement cost 0.05\n@review cost 0.05"),
				],
			},
		);
		const { api, gateDir, server } = await serve(github);
		const a = await factoryOn(api, server.url, ["acme/api"]);
		const { project: webProject } = await ok(
			api.projects.$post({ json: { name: "Web", repos: ["acme/web"] } }),
			201,
		);
		const { board: webBoard } = await ok(
			api.boards.$post({
				json: { name: "Web", projectIds: [webProject.id], statusLabels },
			}),
			201,
		);
		await ok(
			api.boards[":boardId"].sync.$post({ param: { boardId: webBoard.id } }),
		);
		const { factory: webFactory } = await ok(
			api.factories.$post({ json: { boardId: webBoard.id } }),
			201,
		);
		const b = {
			agent: a.agent,
			factory: webFactory,
			tasks: await tasksOf(api, webBoard.id),
		};

		// Daily budget is off by default; keep-going conflicts while not reached.
		const initial = await ok(api.factories.$get());
		expect(initial.budget.limitUsd).toBeUndefined();
		expect(initial.budget.reached).toBe(false);
		expect(initial.budget.paused).toBe(false);
		const tooEarly = await api.factories.budget["keep-going"].$post();
		expect(tooEarly.status).toBe(409);

		// Allow 2 live runs across factories so both Task 1 and Task 3 start together.
		await ok(api.factories.limit.$put({ json: { runLimit: 2 } }));
		const setRes = await ok(
			api.factories.budget.$put({ json: { limitUsd: 1 } }),
		);
		expect(setRes.budget.limitUsd).toBe(1);

		await setFactory(api, a.factory.id, { on: true });
		await setFactory(api, b.factory.id, { on: true });
		await assign(api, a.tasks(1), a.agent.id);
		await assign(api, a.tasks(2), a.agent.id);
		await assign(api, b.tasks(3), b.agent.id);
		await assign(api, b.tasks(4), b.agent.id);

		const run1 = await runOf(api, a.tasks(1));
		const run3 = await runOf(api, b.tasks(3));

		// Finish Task 1 ($1.10 > $1.00) while Task 3 is still running at its gate.
		await release(gateDir, run1.id);
		await until(async () => {
			const list = await ok(api.factories.$get());
			if (!list.budget.paused) throw new Error("budget not reached yet");
			return list;
		});

		const pausedList = await ok(api.factories.$get());
		expect(pausedList.budget).toMatchObject({
			limitUsd: 1,
			spentUsd: 1.1,
			reached: true,
			keepGoingToday: false,
			paused: true,
		});
		expect(pausedList.factories.map((f) => f.state)).toEqual([
			"budget_reached",
			"budget_reached",
		]);
		const inbox = await ok(api.factories.inbox.$get());
		expect(inbox.budget).toEqual(pausedList.budget);

		// Task 3 was already running, so releasing its gate lets it finish cleanly.
		await release(gateDir, run3.id);
		await until(async () => {
			expect(await states(api, b.factory.id)).toEqual([
				"#4 queued",
				"#3 finished",
			]);
		});

		// Neither factory picks up its queued task while over budget.
		expect(await states(api, a.factory.id)).toEqual([
			"#2 queued",
			"#1 finished",
		]);
		expect((await listRuns(api)).length).toBe(2);

		// Assigning a curator while budget is reached does not start a curator pass.
		const { agent: curator } = await ok(
			api.agents.$post({
				json: {
					name: "Clerk",
					profile: {
						systemPrompt:
							'cost 0.25\ntool size_task {"task":"acme/api#2","size":"S","reason":"Small"}',
						skills: [],
						mcpServers: {},
					},
				},
			}),
			201,
		);
		await ok(
			api.factories[":factoryId"].$put({
				param: { factoryId: a.factory.id },
				json: { curator: { agentId: curator.id, everyMinutes: 30 } },
			}),
		);
		const aDetail = await readFactory(api, a.factory.id);
		expect(aDetail.curator?.lastPass).toBeUndefined();

		// "Keep going today" lifts the pause: pickup starts queued tasks and curator wakes.
		const kept = await ok(api.factories.budget["keep-going"].$post());
		expect(kept.budget).toMatchObject({
			reached: true,
			keepGoingToday: true,
			paused: false,
		});
		const run2 = await runOf(api, a.tasks(2));
		const run4 = await runOf(api, b.tasks(4));
		await release(gateDir, run2.id);
		await release(gateDir, run4.id);
		await until(async () => {
			expect(await states(api, a.factory.id)).toEqual([
				"#2 finished",
				"#1 finished",
			]);
			expect(await states(api, b.factory.id)).toEqual([
				"#4 finished",
				"#3 finished",
			]);
		});
		const { ledger } = await ok(
			api.factories[":factoryId"].ledger.$get({
				param: { factoryId: a.factory.id },
			}),
		);
		expect(ledger.some((entry) => entry.kind === "budget_kept_going")).toBe(
			true,
		);
	},
	timeout,
);

test(
	"curator passes count towards the daily budget and raising the budget resumes pickup",
	async () => {
		const github = await gitHub([
			ready(1, "Sized first", "@implement cost 0.05\n@review cost 0.05"),
		]);
		const { api, gateDir, server } = await serve(github);
		const { agent, factory, tasks } = await factoryOn(api, server.url);
		await ok(api.factories.budget.$put({ json: { limitUsd: 0.3 } }));
		await assign(api, tasks(1), agent.id);

		const { agent: curator } = await ok(
			api.agents.$post({
				json: {
					name: "Clerk",
					profile: {
						systemPrompt:
							'cost 0.35\ntool size_task {"task":"acme/api#1","size":"S","reason":"Quick fix"}',
						skills: [],
						mcpServers: {},
					},
				},
			}),
			201,
		);
		await ok(
			api.factories[":factoryId"].$put({
				param: { factoryId: factory.id },
				json: { curator: { agentId: curator.id, everyMinutes: 30 } },
			}),
		);
		await until(async () => {
			const detail = await readFactory(api, factory.id);
			if (detail.curator?.lastPass?.state !== "finished") {
				throw new Error("curator pass not finished");
			}
		});

		const afterCurator = await ok(api.factories.$get());
		expect(afterCurator.budget).toMatchObject({
			limitUsd: 0.3,
			spentUsd: 0.35,
			reached: true,
			paused: true,
		});

		// Turning the factory on starts nothing because the curator already spent the budget.
		await setFactory(api, factory.id, { on: true });
		expect(await states(api, factory.id)).toEqual(["#1 queued"]);
		expect(await listRuns(api)).toEqual([]);

		// Raising the budget resumes pickup immediately.
		const raised = await ok(
			api.factories.budget.$put({ json: { limitUsd: 2 } }),
		);
		expect(raised.budget.paused).toBe(false);
		const run = await runOf(api, tasks(1));
		await release(gateDir, run.id);
		await until(async () => {
			expect(await states(api, factory.id)).toEqual(["#1 finished"]);
		});
	},
	timeout,
);

test(
	"the daily budget and Keep going today reset at local midnight",
	async () => {
		let current = new Date(2026, 11, 27, 23, 55, 0, 0);
		const github = await gitHub([
			ready(1, "Before midnight", "@implement cost 0.30\n@review cost 0.30"),
			ready(2, "Wait for tomorrow", "@implement cost 0.30\n@review cost 0.30"),
			ready(3, "After second cap", "@implement cost 0.05\n@review cost 0.05"),
		]);
		const { api, gateDir, server } = await serve(
			github,
			tempDbPath(),
			undefined,
			undefined,
			() => new Date(current.getTime()),
		);
		const { agent, factory, tasks } = await factoryOn(api, server.url);
		await ok(api.factories.budget.$put({ json: { limitUsd: 0.5 } }));
		await setFactory(api, factory.id, { on: true });
		await assign(api, tasks(1), agent.id);
		await assign(api, tasks(2), agent.id);

		const run1 = await runOf(api, tasks(1));
		await release(gateDir, run1.id);
		await until(async () => {
			const list = await ok(api.factories.$get());
			if (!list.budget.paused) throw new Error("budget not reached");
			expect(await states(api, factory.id)).toEqual([
				"#2 queued",
				"#1 finished",
			]);
		});

		// Advance clock past local midnight into the next day.
		current = new Date(2026, 11, 28, 0, 0, 5, 0);
		const nextDay = await ok(api.factories.$get());
		expect(nextDay.budget).toMatchObject({
			limitUsd: 0.5,
			spentUsd: 0,
			reached: false,
			keepGoingToday: false,
			paused: false,
			day: "2026-12-28",
		});

		// Trigger pickup on the new day (e.g., assigning task 3); task 2 starts and reaches today's budget again.
		await assign(api, tasks(3), agent.id);
		const run2 = await runOf(api, tasks(2));
		await release(gateDir, run2.id);
		await until(async () => {
			const list = await ok(api.factories.$get());
			if (!list.budget.paused) throw new Error("new day budget not reached");
			expect(await states(api, factory.id)).toEqual([
				"#3 queued",
				"#2 finished",
				"#1 finished",
			]);
		});

		// Choose Keep going today on Dec 28, then advance to Dec 29: override expires cleanly.
		await ok(api.factories.budget["keep-going"].$post());
		expect((await ok(api.factories.$get())).budget.keepGoingToday).toBe(true);
		current = new Date(2026, 11, 29, 0, 0, 5, 0);
		expect((await ok(api.factories.$get())).budget).toMatchObject({
			spentUsd: 0,
			reached: false,
			keepGoingToday: false,
			paused: false,
			day: "2026-12-29",
		});
		// Clean up run 3 if it started during keep-going before clock jump.
		const all = await listRuns(api);
		for (const run of all) {
			if (run.state.kind === "running") {
				await release(gateDir, run.id).catch(() => {});
			}
		}
	},
	timeout,
);

test("migration 0018_daily_budget preserves every existing row in a populated database", () => {
	const dbPath = tempDbPath();
	const raw = new BetterSqlite3(dbPath);
	raw.pragma("foreign_keys = ON");
	const pre0018 = readdirSync(migrationsDir)
		.filter((name) => name.endsWith(".sql") && name < "0018_")
		.sort();
	expect(pre0018.length).toBeGreaterThan(0);
	raw.exec(`
		CREATE TABLE IF NOT EXISTS __drizzle_migrations (
			id SERIAL PRIMARY KEY,
			hash text NOT NULL,
			created_at numeric
		);
	`);
	const journal = JSON.parse(
		readFileSync(join(migrationsDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { tag: string; when: number }[] };
	for (const file of pre0018) {
		const sqlText = readFileSync(join(migrationsDir, file), "utf8");
		for (const stmt of sqlText.split("--> statement-breakpoint")) {
			const trimmed = stmt.trim();
			if (trimmed) raw.exec(trimmed);
		}
		const tag = file.replace(/\.sql$/, "");
		const entry = journal.entries.find((e) => e.tag === tag);
		raw
			.prepare(
				"INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
			)
			.run(tag, entry?.when ?? 0);
	}

	const now = "2026-12-26T10:00:00.000Z";
	const projectId = "11111111-1111-4111-8111-111111111111";
	const agentId = "22222222-2222-4222-8222-222222222222";
	const boardId = "33333333-3333-4333-8333-333333333333";
	const factoryId = "44444444-4444-4444-8444-444444444444";
	const runId = "55555555-5555-4555-8555-555555555555";
	const passId = "66666666-6666-4666-8666-666666666666";

	raw.exec(`
		INSERT INTO projects (id, name) VALUES ('${projectId}', 'API');
		INSERT INTO agents (id, name, profile) VALUES ('${agentId}', 'Scout', '{"systemPrompt":"","skills":[],"mcpServers":{}}');
		INSERT INTO boards (id, name, status_labels, created_at) VALUES ('${boardId}', 'Launch', '{"backlog":[],"ready":[],"in_progress":[],"in_review":[],"done":[]}', '${now}');
		INSERT INTO factories (id, board_id, "on", run_limit, created_at, fix_rounds) VALUES ('${factoryId}', '${boardId}', 1, 2, '${now}', 2);
		INSERT INTO factory_settings (id, run_limit, paused) VALUES (1, 3, 0);
		INSERT INTO runs (id, project_id, repo_kind, repo_key, repo_default_branch, agent_id, agent_name, brief, state, head, started_at, ended_at, factory_id)
		VALUES ('${runId}', '${projectId}', 'github', 'acme/api', 'main', '${agentId}', 'Scout', 'Fix bug', 'succeeded', 'abc123', '${now}', '${now}', '${factoryId}');
		INSERT INTO run_parts (run_id, part, at, visit) VALUES ('${runId}', '{"kind":"text","text":"Done"}', '${now}', 0);
		INSERT INTO run_steps (run_id, visit, step_id, agent_id, agent_name, started_at, outcome, note, handoff_to, head, ended_at)
		VALUES ('${runId}', 0, 'implement', '${agentId}', 'Scout', '${now}', 'done', 'Finished', 'done', 'abc123', '${now}');
		INSERT INTO curator_passes (id, factory_id, agent_id, started_at, ended_at, state, fingerprint)
		VALUES ('${passId}', '${factoryId}', '${agentId}', '${now}', '${now}', 'finished', 'fp1');
	`);
	raw.close();

	// Opening with openDatabase runs 0018_daily_budget.sql on the populated DB.
	const db = openDatabase(dbPath, createBroadcast());
	db.close();

	const verify = new BetterSqlite3(dbPath, { readonly: true });
	expect(
		verify
			.prepare(
				"SELECT run_limit, paused, daily_budget_usd, budget_override_day FROM factory_settings",
			)
			.get(),
	).toEqual({
		run_limit: 3,
		paused: 0,
		daily_budget_usd: null,
		budget_override_day: null,
	});
	expect(
		verify
			.prepare("SELECT count(*) as n FROM run_parts WHERE run_id = ?")
			.get(runId),
	).toEqual({ n: 1 });
	expect(
		verify
			.prepare(
				"SELECT step_id, cost_usd, usage_at FROM run_steps WHERE run_id = ?",
			)
			.get(runId),
	).toEqual({ step_id: "implement", cost_usd: null, usage_at: null });
	expect(
		verify
			.prepare("SELECT state, cost_usd FROM curator_passes WHERE id = ?")
			.get(passId),
	).toEqual({ state: "finished", cost_usd: null });
	verify.close();
});

test(
	"cancelling a running step still records returned usage toward today's spend",
	async () => {
		const github = await gitHub([
			ready(1, "Cancelled task", "@implement cost 0.75 900 100"),
		]);
		const { api, gateDir, server } = await serve(github);
		const { agent, factory, tasks } = await factoryOn(api, server.url);
		await ok(api.factories.budget.$put({ json: { limitUsd: 0.5 } }));
		await setFactory(api, factory.id, { on: true });
		await assign(api, tasks(1), agent.id);
		const run = await runOf(api, tasks(1));

		const gate = join(gateDir, `${run.id}.held`);
		await until(async () => {
			if (!existsSync(gate)) throw new Error("waiting for gate");
		});

		await ok(api.runs[":runId"].cancel.$post({ param: { runId: run.id } }));

		const { budget } = await until(async () => {
			const list = await ok(api.factories.$get());
			if (list.budget.spentUsd < 0.75) {
				throw new Error(`spend still ${list.budget.spentUsd}`);
			}
			return list;
		});
		expect(budget.spentUsd).toBeCloseTo(0.75, 4);
		expect(budget.paused).toBe(true);
	},
	timeout,
);
