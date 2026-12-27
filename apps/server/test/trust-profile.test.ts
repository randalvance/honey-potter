import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import BetterSqlite3 from "better-sqlite3";
import { expect, test } from "vitest";
import { createBroadcast } from "../src/broadcast.ts";
import { openDatabase } from "../src/db.ts";
import type { TrustProfile } from "../src/modules/permissions/model.ts";
import {
	type Api,
	assign,
	gitHub,
	ok,
	readFactory,
	ready,
	release,
	runOf,
	serve,
	states,
	statusLabels,
	tasksOf,
	timeout,
	until,
} from "./factory-support.ts";
import { tempDbPath } from "./support.ts";

const migrationsDir = fileURLToPath(new URL("../drizzle", import.meta.url));

/** Sets up a project, board, factory, and an agent that starts with default levels (edit=ask, command=ask). */
async function setup(api: Api, trustProfile?: TrustProfile) {
	const { project } = await ok(
		api.projects.$post({ json: { name: "API", repos: ["acme/api"] } }),
		201,
	);
	const { board } = await ok(
		api.boards.$post({
			json: { name: "Launch", projectIds: [project.id], statusLabels },
		}),
		201,
	);
	await ok(api.boards[":boardId"].sync.$post({ param: { boardId: board.id } }));
	const { agent } = await ok(
		api.agents.$post({
			json: {
				name: "Scout",
				profile: { systemPrompt: "", skills: [], mcpServers: {} },
			},
		}),
		201,
	);
	const { factory } = await ok(
		api.factories.$post({ json: { boardId: board.id } }),
		201,
	);
	if (trustProfile !== undefined) {
		await ok(
			api.factories[":factoryId"].$put({
				param: { factoryId: factory.id },
				json: { trustProfile },
			}),
		);
	}
	return {
		project,
		board,
		agent,
		factory,
		tasks: await tasksOf(api, board.id),
	};
}

async function waitingRequest(api: Api, runId: string) {
	return until(async () => {
		const { requests } = await ok(
			api.permissions.requests.$get({ query: { waiting: "true", runId } }),
		);
		const [first] = requests;
		if (!first) throw new Error("no waiting request yet");
		return first;
	});
}

test(
	"Careful asks before edits and commands even when the agent's own levels allow them",
	async () => {
		const github = await gitHub([
			ready(1, "Run carefully", "@implement bash echo hi"),
		]);
		const { api, gateDir } = await serve(github);
		const { agent, factory, tasks } = await setup(api, "careful");
		await ok(
			api.permissions.subjects[":subject"].levels.$put({
				param: { subject: agent.id },
				json: { key: "edit", level: "allow" },
			}),
		);
		await ok(
			api.permissions.subjects[":subject"].levels.$put({
				param: { subject: agent.id },
				json: { key: "command", level: "allow" },
			}),
		);
		await assign(api, tasks(1), agent.id);
		const detail = await readFactory(api, factory.id);
		expect(detail.trustProfile).toBe("careful");
		expect(detail.asking).toHaveLength(1);
		expect(detail.asking[0]?.command).toBe(true);
		expect(detail.asking[0]?.edit).toHaveLength(1);

		await ok(
			api.factories[":factoryId"].$put({
				param: { factoryId: factory.id },
				json: { on: true },
			}),
		);
		const run = await runOf(api, tasks(1));

		// First asks for edit (Edit README.md), even though agent's edit level is Allow.
		const editReq = await waitingRequest(api, run.id);
		expect(editReq.action.kind).toBe("edit");
		await ok(
			api.permissions.requests[":requestId"].answer.$post({
				param: { requestId: editReq.id },
				json: { decision: "allow" },
			}),
		);

		// Then asks for command, even though agent's command level is Allow.
		const cmdReq = await until(async () => {
			const req = await waitingRequest(api, run.id);
			if (req.id === editReq.id) throw new Error("still the edit request");
			return req;
		});
		expect(cmdReq.action.kind).toBe("command");
		await ok(
			api.permissions.requests[":requestId"].answer.$post({
				param: { requestId: cmdReq.id },
				json: { decision: "allow" },
			}),
		);
		await release(gateDir, run.id);

		// Review step also edits README.md in the stub, so it asks once more.
		const reviewEdit = await waitingRequest(api, run.id);
		expect(reviewEdit.action.kind).toBe("edit");
		await ok(
			api.permissions.requests[":requestId"].answer.$post({
				param: { requestId: reviewEdit.id },
				json: { decision: "allow" },
			}),
		);
		await until(async () => {
			expect(await states(api, factory.id)).toEqual(["#1 finished"]);
		});
	},
	timeout,
);

test(
	"Standard allows edits in the run's copy without asking and still asks before commands",
	async () => {
		const github = await gitHub([
			ready(1, "Standard work", "@implement bash echo test"),
		]);
		const { api, gateDir } = await serve(github);
		const { agent, factory, tasks } = await setup(api, "standard");
		await assign(api, tasks(1), agent.id);
		const detail = await readFactory(api, factory.id);
		expect(detail.asking).toEqual([
			{ agent: { id: agent.id, name: "Scout" }, edit: [], command: true },
		]);

		await ok(
			api.factories[":factoryId"].$put({
				param: { factoryId: factory.id },
				json: { on: true },
			}),
		);
		const run = await runOf(api, tasks(1));

		// Skips asking on edit, stops only on the bash command.
		const cmdReq = await waitingRequest(api, run.id);
		expect(cmdReq.action).toEqual({ kind: "command", target: "echo test" });
		await ok(
			api.permissions.requests[":requestId"].answer.$post({
				param: { requestId: cmdReq.id },
				json: { decision: "allow" },
			}),
		);
		await release(gateDir, run.id);
		await until(async () => {
			expect(await states(api, factory.id)).toEqual(["#1 finished"]);
		});

		const { decisions } = await ok(
			api.permissions.decisions.$get({ query: { runId: run.id } }),
		);
		const editDecision = decisions.find((d) => d.action.kind === "edit");
		expect(editDecision?.outcome).toBe("allowed");
		expect(editDecision?.by).toEqual({
			type: "level",
			kind: "edit",
			level: "allow",
			profile: "standard",
		});
	},
	timeout,
);

test(
	"Trusted allows edits and commands without asking, while never widening folder limits, network deny, git push blocks, explicit Deny levels, or saved rules, and leaving plain runs and chats unaffected",
	async () => {
		const github = await gitHub([
			ready(
				1,
				"Trusted checks",
				[
					"@implement bash echo ok",
					"@implement edit ../outside.txt escaped",
					"@implement fetch https://example.com",
					"@implement bash git push origin main",
					"@implement bash echo blocked-by-rule",
				].join("\n"),
			),
		]);
		const { api, gateDir } = await serve(github);
		const { project, agent, factory, tasks } = await setup(api, "trusted");

		// Save a deny rule for one command; Trusted must still honor it.
		await ok(
			api.permissions.subjects[":subject"].rules.$post({
				param: { subject: agent.id },
				json: {
					effect: "deny",
					kind: "command",
					pattern: "echo blocked-by-rule",
					scope: { kind: "all" },
				},
			}),
			201,
		);
		await assign(api, tasks(1), agent.id);
		expect((await readFactory(api, factory.id)).asking).toEqual([]);

		await ok(
			api.factories[":factoryId"].$put({
				param: { factoryId: factory.id },
				json: { on: true },
			}),
		);
		const run = await runOf(api, tasks(1));
		await release(gateDir, run.id);
		await until(async () => {
			expect(await states(api, factory.id)).toEqual(["#1 finished"]);
		});

		// Zero permission requests were created.
		const { requests } = await ok(
			api.permissions.requests.$get({ query: { runId: run.id } }),
		);
		expect(requests).toEqual([]);

		const { decisions } = await ok(
			api.permissions.decisions.$get({ query: { runId: run.id } }),
		);
		const byTarget = (substr: string) =>
			decisions.find((d) => d.action.target.includes(substr));
		expect(byTarget("echo ok")).toMatchObject({
			outcome: "allowed",
			by: {
				type: "level",
				kind: "command",
				level: "allow",
				profile: "trusted",
			},
		});
		expect(byTarget("outside.txt")).toMatchObject({
			outcome: "denied",
			by: { type: "limit" },
		});
		expect(byTarget("example.com")).toMatchObject({
			outcome: "denied",
			by: { type: "level", kind: "network", level: "deny" },
		});
		expect(byTarget("git push")).toMatchObject({
			outcome: "denied",
			by: { type: "limit" },
		});
		expect(byTarget("blocked-by-rule")).toMatchObject({
			outcome: "denied",
			by: { type: "rule", effect: "deny", pattern: "echo blocked-by-rule" },
		});

		// Plain run for the same agent still uses the agent's own levels (edit asks).
		const { run: plainRun } = await ok(
			api.runs.$post({
				json: {
					projectId: project.id,
					agentId: agent.id,
					repo: "acme/api",
					brief: "Plain run edit",
				},
			}),
			201,
		);
		const plainReq = await waitingRequest(api, plainRun.id);
		expect(plainReq.action.kind).toBe("edit");
		await ok(
			api.runs[":runId"].cancel.$post({ param: { runId: plainRun.id } }),
		);

		// Chat for the same agent still uses the agent's own levels (command asks).
		const { chat } = await ok(
			api.chats.$post({
				json: {
					agent: { kind: "agent", agentId: agent.id },
					projectId: project.id,
					message: "bash echo from-chat",
				},
			}),
			201,
		);
		await until(async () => {
			const { requests: chatReqs } = await ok(
				api.permissions.requests.$get({
					query: { waiting: "true", chatId: chat.id },
				}),
			);
			expect(chatReqs[0]?.action.kind).toBe("command");
		});
		await ok(api.chats[":chatId"].stop.$post({ param: { chatId: chat.id } }));
	},
	timeout,
);

test(
	"Trusted does not override an agent's explicit Deny level, and Careful still honours saved allow rules",
	async () => {
		const github = await gitHub([
			ready(1, "Deny level stands", "@implement bash echo forbidden"),
			ready(2, "Allow rule stands", "@implement bash echo allowed-by-rule"),
		]);
		const { api, gateDir } = await serve(github);
		const { agent, factory, tasks } = await setup(api, "trusted");

		await ok(
			api.permissions.subjects[":subject"].levels.$put({
				param: { subject: agent.id },
				json: { key: "command", level: "deny" },
			}),
		);
		await assign(api, tasks(1), agent.id);
		await ok(
			api.factories[":factoryId"].$put({
				param: { factoryId: factory.id },
				json: { on: true },
			}),
		);
		const run1 = await runOf(api, tasks(1));
		await release(gateDir, run1.id);
		await until(async () => {
			expect(await states(api, factory.id)).toEqual(["#1 finished"]);
		});
		const { decisions: d1 } = await ok(
			api.permissions.decisions.$get({ query: { runId: run1.id } }),
		);
		expect(d1.find((d) => d.action.target === "echo forbidden")).toMatchObject({
			outcome: "denied",
			by: { type: "level", kind: "command", level: "deny" },
		});

		// Reset command level to ask, switch factory to Careful, and add allow rules for edit and one command.
		await ok(
			api.permissions.subjects[":subject"].levels.$put({
				param: { subject: agent.id },
				json: { key: "command", level: null },
			}),
		);
		await ok(
			api.permissions.subjects[":subject"].rules.$post({
				param: { subject: agent.id },
				json: {
					effect: "allow",
					kind: "edit",
					pattern: "*",
					scope: { kind: "all" },
				},
			}),
			201,
		);
		await ok(
			api.permissions.subjects[":subject"].rules.$post({
				param: { subject: agent.id },
				json: {
					effect: "allow",
					kind: "command",
					pattern: "echo allowed-by-rule",
					scope: { kind: "all" },
				},
			}),
			201,
		);
		await ok(
			api.factories[":factoryId"].$put({
				param: { factoryId: factory.id },
				json: { trustProfile: "careful" },
			}),
		);
		await assign(api, tasks(2), agent.id);
		const run2 = await runOf(api, tasks(2));
		await release(gateDir, run2.id);
		await until(async () => {
			expect(await states(api, factory.id)).toEqual([
				"#2 finished",
				"#1 finished",
			]);
		});
		const { requests: r2 } = await ok(
			api.permissions.requests.$get({ query: { runId: run2.id } }),
		);
		expect(r2).toEqual([]);
	},
	timeout,
);

test("migration 0019_trust_profile keeps existing factories at agent default", () => {
	const dbPath = tempDbPath();
	const raw = new BetterSqlite3(dbPath);
	raw.pragma("foreign_keys = ON");
	const pre0019 = readdirSync(migrationsDir)
		.filter((name) => name.endsWith(".sql") && name < "0019_")
		.sort();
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
	for (const file of pre0019) {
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
	const now = "2026-12-27T10:00:00.000Z";
	const boardId = "33333333-3333-4333-8333-333333333333";
	const factoryId = "44444444-4444-4444-8444-444444444444";
	raw.exec(`
		INSERT INTO boards (id, name, status_labels, created_at) VALUES ('${boardId}', 'Launch', '{"backlog":[],"ready":[],"in_progress":[],"in_review":[],"done":[]}', '${now}');
		INSERT INTO factories (id, board_id, "on", run_limit, created_at, fix_rounds) VALUES ('${factoryId}', '${boardId}', 1, 2, '${now}', 3);
	`);
	raw.close();

	// Opening with openDatabase runs 0019_trust_profile on the populated DB.
	const db = openDatabase(dbPath, createBroadcast());
	db.close();

	const verifyDb = new BetterSqlite3(dbPath, { readonly: true });
	expect(
		verifyDb
			.prepare("SELECT id, run_limit, fix_rounds, trust_profile FROM factories")
			.get(),
	).toEqual({
		id: factoryId,
		run_limit: 2,
		fix_rounds: 3,
		trust_profile: "agent",
	});
	verifyDb.close();
});
