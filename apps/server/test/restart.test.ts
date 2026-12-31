import { randomUUID } from "node:crypto";
import {
	copyFileSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import BetterSqlite3 from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { EventSource } from "eventsource";
import { hc } from "hono/client";
import { expect, onTestFinished, test, vi } from "vitest";
import type { AppType } from "../src/app.ts";
import type { StoredEvent } from "../src/events.ts";
import { connectEvents, type StreamStatus } from "../src/events-wire.ts";
import {
	bugFixPlaybook,
	featurePlaybook,
	seedPlaybooks,
} from "../src/modules/playbooks/model.ts";
import {
	featureWorkflow,
	seedWorkflow,
	seedWorkflows,
} from "../src/modules/workflows/model.ts";
import { git, initRepo } from "./git.ts";
import { startGitHubStub } from "./github-stub.ts";
import { headSeq, readEvents, startFresh, tempDbPath } from "./support.ts";

test("a row written before a restart reads back unchanged after it", async () => {
	const dbPath = tempDbPath();

	const first = await startFresh(dbPath);
	const before = await readEvents(first.url, { after: 0, count: 1 });
	await first.stop();
	await expect(
		fetch(new URL("/api/health", first.url)),
		"the first server stopped answering",
	).rejects.toThrow();

	const second = await startFresh(dbPath);
	const after = await readEvents(second.url, { after: 0, count: 2 });

	expect(before).toEqual([expect.objectContaining({ type: "server.started" })]);
	expect(after[0], "the first startFresh's row is unchanged").toEqual(
		before[0],
	);
	expect(after[1]).toMatchObject({ type: "server.started" });
	expect(after[1]?.seq).toBeGreaterThan(before[0]?.seq ?? Infinity);
});

test("a full replay after a restart delivers a backlog of many pages once, in order", async () => {
	const dbPath = tempDbPath();
	const first = await startFresh(dbPath);
	const backlog = Array.from({ length: 600 }, () => ({
		type: "server.started" as const,
	}));
	first.db.commit(() => ({ value: undefined, events: backlog }));
	await first.stop();

	const second = await startFresh(dbPath);
	const head = await headSeq(second.url);
	const replay = await readEvents(second.url, { after: 0, count: head });
	expect(replay.map((e) => e.seq)).toEqual(
		Array.from({ length: head }, (_, i) => i + 1),
	);
});

test("a client connected across a restart receives what was written while it was away, once", async () => {
	const dbPath = tempDbPath();
	const first = await startFresh(dbPath);

	const received: StoredEvent[] = [];
	const statuses: StreamStatus[] = [];
	const client = connectEvents({
		baseUrl: first.url.href,
		EventSource,
		retryMs: 20,
		onEvent: (event) => received.push(event),
		onStatus: (status) => statuses.push(status),
	});
	onTestFinished(() => client.close());

	await vi.waitFor(() => expect(statuses).toContain("live"));
	await first.stop();
	const second = await startFresh(dbPath, { port: Number(first.url.port) });
	const log = await readEvents(second.url, { after: 0, count: 2 });

	await vi.waitFor(() => expect(received).toHaveLength(1));
	expect(received, "exactly the second startFresh's row").toEqual([log[1]]);
	expect(statuses).toEqual(["connecting", "live", "reconnecting", "live"]);
});

/** The columns that the workflows and playbooks migrations add to old tables, with the value they give every old row. */
const workflowColumns: Record<string, Record<string, unknown>> = {
	agents: { model: null },
	projects: {
		runs_can_install_packages: 1,
		allow_npm_install_scripts: 0,
		setup_command: null,
	},
	runs: {
		workflow_id: null,
		resumed_from: null,
		playbook_id: null,
		playbook_name: null,
		playbook_briefs: null,
		model: null,
	},
	run_steps: { model: null },
	run_parts: { visit: null },
	chat_messages: { model: null },
	curator_passes: { model: null },
	factories: {
		fix_rounds: 2,
		trust_profile: "agent",
		default_playbook_id: bugFixPlaybook.id,
		playbook_rules: null,
	},
};

/**
 * Reads `table` from either a pre-0026 or post-0026 database, projecting post-0026 bot table/column
 * renames back to their pre-0026 shape while asserting every newly added column has its expected default.
 */
function readTableAsPreBots(
	db: BetterSqlite3.Database,
	table: string,
): unknown[] {
	const hasTable = (name: string) =>
		db
			.prepare("select 1 from sqlite_master where type = 'table' and name = ?")
			.get(name) !== undefined;
	const postBots = hasTable("bots");
	if (!postBots) {
		return db.prepare(`select * from ${table} order by rowid`).all();
	}
	const actual =
		table === "agents"
			? "bots"
			: table === "factory_step_agents"
				? "factory_step_bots"
				: table;
	const rows = db
		.prepare(`select * from ${actual} order by rowid`)
		.all() as Record<string, unknown>[];
	return rows.map((row) => {
		const next = { ...row };
		if (table === "agents") {
			expect(next.soul, "migrated bot.soul").toBe("");
			expect(next.home_project_id, "migrated bot.home_project_id").toBeNull();
			expect(next.avatar_file, "migrated bot.avatar_file").toBeNull();
			expect(
				next.avatar_media_type,
				"migrated bot.avatar_media_type",
			).toBeNull();
			delete next.soul;
			delete next.home_project_id;
			delete next.avatar_file;
			delete next.avatar_media_type;
		}
		if (table === "memory_notes") {
			expect(next.source, "migrated memory_notes.source").toBe("user");
			delete next.source;
		}
		if ("bot_id" in next) {
			next.agent_id = next.bot_id;
			delete next.bot_id;
		}
		if ("bot_name" in next) {
			next.agent_name = next.bot_name;
			delete next.bot_name;
		}
		if (table === "chats" && "bot_kind" in next) {
			next.agent_kind = next.bot_kind === "bot" ? "agent" : next.bot_kind;
			delete next.bot_kind;
		}
		if (table === "chats" && "kind" in next) {
			expect(next.kind, "migrated chats.kind").toBe("chat");
			expect(
				next.parent_thread_id,
				"migrated chats.parent_thread_id",
			).toBeNull();
			expect(
				next.worker_reported_at,
				"migrated chats.worker_reported_at",
			).toBeNull();
			delete next.kind;
			delete next.parent_thread_id;
			delete next.worker_reported_at;
		}
		if (table === "factories" && next.trust_profile === "bot") {
			next.trust_profile = "agent";
		}
		if (
			table === "task_events" &&
			(next.kind === "assigned" || next.kind === "unassigned") &&
			typeof next.data === "string"
		) {
			const parsed = JSON.parse(next.data) as Record<string, unknown>;
			if ("bot" in parsed) {
				const { bot, ...rest } = parsed;
				next.data = JSON.stringify({ agent: bot, ...rest });
			}
		}
		if (table === "events" && typeof next.data === "string") {
			const parsed = JSON.parse(next.data) as Record<string, unknown>;
			if (next.type === "bot.changed") {
				next.type = "agent.changed";
				next.data = JSON.stringify({ agentId: parsed.botId });
			} else if (
				(next.type === "run.step.started" || next.type === "task.assigned") &&
				"botId" in parsed
			) {
				parsed.agentId = parsed.botId;
				delete parsed.botId;
				next.data = JSON.stringify(parsed);
			}
		}
		return next;
	});
}

/** The rows without the workflows migration's columns, once each holds the value an old row gets. */
function withoutWorkflowColumns(table: string, rows: unknown[]): unknown[] {
	const added = workflowColumns[table] ?? {};
	return rows.map((row) => {
		const rest = { ...(row as Record<string, unknown>) };
		for (const [column, value] of Object.entries(added)) {
			if (!(column in rest)) continue;
			expect(rest[column], `${table}.${column} of an old row`).toEqual(value);
			delete rest[column];
		}
		return rest;
	});
}

/** Strips columns added by `0024_run_packages` and `0025_agent_models` once each holds the default an old row gets. */
function withoutProjectPackageColumns(
	table: string,
	rows: unknown[],
): unknown[] {
	const addedByTable: Record<string, Record<string, unknown>> = {
		projects: workflowColumns.projects ?? {},
		agents: { model: null },
		runs: { model: null },
		run_steps: { model: null },
		chat_messages: { model: null },
		curator_passes: { model: null },
	};
	const added = addedByTable[table];
	if (added === undefined) return rows;
	return rows.map((row) => {
		const rest = { ...(row as Record<string, unknown>) };
		for (const [column, value] of Object.entries(added)) {
			if (!(column in rest)) continue;
			expect(rest[column], `${table}.${column} of an old row`).toEqual(value);
			delete rest[column];
		}
		return rest;
	});
}

/** Opens a database at `dbPath` with the migrations up to and including `lastTag` applied, as a server of that version left it. */
function databaseAt(dbPath: string, lastTag: string): BetterSqlite3.Database {
	const source = fileURLToPath(new URL("../drizzle/", import.meta.url));
	const folder = join(dirname(dbPath), "migrations");
	mkdirSync(join(folder, "meta"), { recursive: true });
	const journal = JSON.parse(
		readFileSync(join(source, "meta", "_journal.json"), "utf8"),
	) as { entries: { tag: string }[] };
	const last = journal.entries.findIndex(({ tag }) => tag === lastTag);
	if (last === -1) throw new Error(`no migration ${lastTag}`);
	const entries = journal.entries.slice(0, last + 1);
	for (const { tag } of entries) {
		copyFileSync(join(source, `${tag}.sql`), join(folder, `${tag}.sql`));
	}
	writeFileSync(
		join(folder, "meta", "_journal.json"),
		JSON.stringify({ ...journal, entries }),
	);
	const sqlite = new BetterSqlite3(dbPath);
	migrate(drizzle({ client: sqlite }), { migrationsFolder: folder });
	return sqlite;
}

test("projects and runs stored before folder repos existed read back as GitHub repos after the upgrade", async () => {
	const dbPath = tempDbPath();
	const projectId = randomUUID();
	const runId = randomUUID();
	const old = databaseAt(dbPath, "0004_runs");
	old
		.prepare("insert into projects (id, name) values (?, ?)")
		.run(projectId, "Checkout");
	const repo = old.prepare(
		"insert into project_repos (project_id, owner, name, default_branch) values (?, ?, ?, ?)",
	);
	repo.run(projectId, "acme", "api", "main");
	repo.run(projectId, "Acme", "Web", "trunk");
	old
		.prepare(
			`insert into runs (id, project_id, repo_owner, repo_name, repo_default_branch, minion_id, minion_name, brief, state, head, started_at, ended_at)
			values (?, ?, 'Acme', 'Web', 'trunk', ?, 'Scout', 'add a line', 'succeeded', 'f00d', '2026-11-18T09:41:12.207Z', '2026-11-18T09:42:00.000Z')`,
		)
		.run(runId, projectId, randomUUID());
	old.close();

	const server = await startFresh(dbPath);
	const api = hc<AppType>(server.url.href).api;
	const readRepos = async () => {
		const response = await api.projects[":projectId"].$get({
			param: { projectId },
		});
		if (response.status !== 200)
			throw new Error(`get answered ${response.status}`);
		return (await response.json()).project.repos;
	};

	expect(await readRepos()).toEqual([
		{ kind: "github", owner: "acme", name: "api", defaultBranch: "main" },
		{ kind: "github", owner: "Acme", name: "Web", defaultBranch: "trunk" },
	]);
	const run = await api.runs[":runId"].$get({ param: { runId } });
	if (run.status !== 200) throw new Error(`run answered ${run.status}`);
	expect((await run.json()).run).toMatchObject({
		repo: {
			kind: "github",
			owner: "Acme",
			name: "Web",
			defaultBranch: "trunk",
		},
		state: { kind: "succeeded", head: "f00d" },
	});

	const detached = await api.projects[":projectId"].repos[":key"].$delete({
		param: { projectId, key: encodeURIComponent("acme/web") },
	});
	expect(detached.status, "a migrated repo detaches by its key").toBe(204);
	expect(await readRepos()).toEqual([
		{ kind: "github", owner: "acme", name: "api", defaultBranch: "main" },
	]);
});

test("minions, their memory, runs, chats, and events stored before the rename read back as agents after the upgrade", async () => {
	const dbPath = tempDbPath();
	const projectId = randomUUID();
	const agentId = randomUUID();
	const noteId = randomUUID();
	const runId = randomUUID();
	const agentChatId = randomUUID();
	const companionChatId = randomUUID();
	const profile = { systemPrompt: "Scout ahead.", skills: [], mcpServers: {} };
	const at = "2026-12-16T10:00:00.000Z";
	const old = databaseAt(dbPath, "0007_transcript_and_chat");
	old
		.prepare("insert into projects (id, name) values (?, ?)")
		.run(projectId, "Checkout");
	old
		.prepare("insert into minions (id, name, profile) values (?, 'Scout', ?)")
		.run(agentId, JSON.stringify(profile));
	old
		.prepare(
			"insert into memory_notes (id, minion_id, name, body, updated_at) values (?, ?, 'conventions', 'Tabs.', ?)",
		)
		.run(noteId, agentId, at);
	old
		.prepare(
			`insert into runs (id, project_id, repo_kind, repo_key, repo_default_branch, minion_id, minion_name, brief, state, head, started_at, ended_at)
			values (?, ?, 'github', 'acme/web', 'main', ?, 'Scout', 'add a line', 'succeeded', 'f00d', ?, ?)`,
		)
		.run(runId, projectId, agentId, at, at);
	const chat = old.prepare(
		`insert into chats (id, title, agent_kind, minion_id, minion_name, status, created_at, updated_at)
		values (?, ?, ?, ?, ?, 'idle', ?, ?)`,
	);
	chat.run(agentChatId, "Scout chat", "minion", agentId, "Scout", at, at);
	chat.run(companionChatId, "Companion chat", "companion", null, null, at, at);
	const message = old.prepare(
		"insert into chat_messages (id, chat_id, role, parts, status, created_at) values (?, ?, ?, ?, 'done', ?)",
	);
	const text = (value: string) =>
		JSON.stringify([{ kind: "text", text: value }]);
	message.run(randomUUID(), agentChatId, "user", text("first"), at);
	message.run(randomUUID(), companionChatId, "user", text("hello"), at);
	message.run(randomUUID(), agentChatId, "assistant", text("second"), at);
	old
		.prepare(
			"insert into events (type, at, data) values ('minion.changed', ?, ?)",
		)
		.run(at, JSON.stringify({ minionId: agentId }));
	old.close();

	const server = await startFresh(dbPath);
	const api = hc<AppType>(server.url.href).api;
	const ok = async (
		response: Promise<{ status: number; json(): Promise<unknown> }>,
	) => {
		const answered = await response;
		if (answered.status !== 200) throw new Error(`answered ${answered.status}`);
		return await answered.json();
	};

	expect(
		await ok(api.bots[":botId"].$get({ param: { botId: agentId } })),
	).toEqual({
		bot: {
			id: agentId,
			name: "Scout",
			soul: "",
			profile,
			memory: [
				{
					id: noteId,
					name: "conventions",
					body: "Tabs.",
					source: "user",
					updatedAt: at,
				},
			],
		},
	});
	expect(await ok(api.runs[":runId"].$get({ param: { runId } }))).toMatchObject(
		{ run: { bot: { id: agentId, name: "Scout" } } },
	);
	const agentChat = await ok(
		api.chats[":chatId"].$get({ param: { chatId: agentChatId } }),
	);
	expect(agentChat).toMatchObject({
		chat: { bot: { kind: "bot", botId: agentId, name: "Scout" } },
		messages: [
			{ role: "user", parts: [{ kind: "text", text: "first" }] },
			{ role: "assistant", parts: [{ kind: "text", text: "second" }] },
		],
	});
	expect(
		await ok(api.chats[":chatId"].$get({ param: { chatId: companionChatId } })),
	).toMatchObject({
		chat: { bot: { kind: "companion" } },
		messages: [{ parts: [{ kind: "text", text: "hello" }] }],
	});
	expect(await readEvents(server.url, { after: 0, count: 1 })).toMatchObject([
		{ type: "bot.changed", botId: agentId, seq: 1, at },
	]);

	const note = await api.bots[":botId"].memory.$post({
		param: { botId: agentId },
		json: { name: "Conventions", body: "Spaces." },
	});
	expect(note.status, "a migrated note name is still taken").toBe(409);
});

test("every row stored before boards existed is still there after the upgrade, and a board works on an old project", async () => {
	const dbPath = tempDbPath();
	const projectId = randomUUID();
	const agentId = randomUUID();
	const runId = randomUUID();
	const chatId = randomUUID();
	const at = "2026-12-18T10:00:00.000Z";
	const old = databaseAt(dbPath, "0008_rename_minion_to_agent");
	old
		.prepare("insert into projects (id, name) values (?, 'Checkout')")
		.run(projectId);
	old
		.prepare(
			"insert into project_repos (project_id, kind, key, default_branch) values (?, 'github', 'acme/api', 'main')",
		)
		.run(projectId);
	old
		.prepare(
			"insert into context_entries (id, project_id, title, body) values (?, ?, 'Conventions', 'Tabs.')",
		)
		.run(randomUUID(), projectId);
	old
		.prepare("insert into agents (id, name, profile) values (?, 'Scout', ?)")
		.run(
			agentId,
			JSON.stringify({ systemPrompt: "", skills: [], mcpServers: {} }),
		);
	old
		.prepare(
			"insert into memory_notes (id, agent_id, name, body, updated_at) values (?, ?, 'notes', 'Body.', ?)",
		)
		.run(randomUUID(), agentId, at);
	old
		.prepare(
			`insert into runs (id, project_id, repo_kind, repo_key, repo_default_branch, agent_id, agent_name, brief, state, head, started_at, ended_at)
			values (?, ?, 'github', 'acme/api', 'main', ?, 'Scout', 'add a line', 'succeeded', 'f00d', ?, ?)`,
		)
		.run(runId, projectId, agentId, at, at);
	const part = JSON.stringify({ kind: "text", text: "done" });
	old
		.prepare("insert into run_parts (run_id, part, at) values (?, ?, ?)")
		.run(runId, part, at);
	old
		.prepare(
			`insert into chats (id, title, agent_kind, agent_id, agent_name, project_id, status, created_at, updated_at)
			values (?, 'Scout chat', 'agent', ?, 'Scout', ?, 'idle', ?, ?)`,
		)
		.run(chatId, agentId, projectId, at, at);
	const message = old.prepare(
		"insert into chat_messages (id, chat_id, role, parts, status, created_at) values (?, ?, ?, ?, 'done', ?)",
	);
	message.run(randomUUID(), chatId, "user", `[${part}]`, at);
	message.run(randomUUID(), chatId, "assistant", `[${part}]`, at);
	old
		.prepare(
			"insert into events (type, at, data) values ('project.changed', ?, ?)",
		)
		.run(at, JSON.stringify({ projectId }));
	const tables = [
		"projects",
		"project_repos",
		"context_entries",
		"agents",
		"memory_notes",
		"runs",
		"run_parts",
		"chats",
		"chat_messages",
		"events",
	];
	const dump = (db: BetterSqlite3.Database) =>
		Object.fromEntries(
			tables.map((table) => [
				table,
				withoutWorkflowColumns(table, readTableAsPreBots(db, table)),
			]),
		);
	const before = dump(old);
	expect(
		Object.values(before).every((rows) => rows.length > 0),
		"every table from before the upgrade holds a row",
	).toBe(true);
	old.close();

	const github = await startGitHubStub({
		"acme/api": {
			defaultBranch: "main",
			issues: [{ number: 1, title: "One" }],
		},
	});
	onTestFinished(() => github.close());
	const server = await startFresh(dbPath, { github: github.config });
	const upgraded = new BetterSqlite3(dbPath, { readonly: true });
	onTestFinished(() => {
		upgraded.close();
	});
	const after = dump(upgraded);
	// The start itself appends server.started.
	// A later migration adds `origin` to project repos, null for these rows.
	// Another adds a run's session and the time it began to wait, null for a run that ended.
	expect({
		...after,
		runs: after.runs?.map((row) => {
			const { claude_session_id, waiting_since, task_id, factory_id, ...rest } =
				row as Record<string, unknown>;
			expect([claude_session_id, waiting_since, task_id, factory_id]).toEqual([
				null,
				null,
				null,
				null,
			]);
			return rest;
		}),
		project_repos: after.project_repos?.map((row) => {
			const { origin, ...rest } = row as Record<string, unknown>;
			expect(origin).toBeNull();
			return rest;
		}),
		events: after.events?.slice(0, 1),
	}).toEqual(before);
	expect(upgraded.pragma("foreign_key_check"), "no dangling reference").toEqual(
		[],
	);

	const api = hc<AppType>(server.url.href).api;
	const created = await api.boards.$post({
		json: {
			name: "Launch",
			projectIds: [projectId],
			statusLabels: {
				backlog: [],
				ready: [],
				in_progress: [],
				in_review: [],
				done: [],
			},
		},
	});
	if (created.status !== 201) throw new Error(`answered ${created.status}`);
	const { board } = await created.json();
	const synced = await api.boards[":boardId"].sync.$post({
		param: { boardId: board.id },
	});
	expect(await synced.json()).toMatchObject({ added: 1 });
	const chat = await api.chats[":chatId"].$get({ param: { chatId } });
	expect(await chat.json()).toMatchObject({
		messages: [{ role: "user" }, { role: "assistant" }],
	});
});

test("a board saved on a local project before origins were read keeps its rows after the upgrade, and its first sync reads the folder's origin", async () => {
	const dbPath = tempDbPath();
	const folder = join(dirname(dbPath), "finance-app");
	await initRepo(folder, "main");
	const path = realpathSync(folder);
	const github = await startGitHubStub({
		"acme/finance-app": {
			defaultBranch: "main",
			issues: [
				{ number: 1, title: "One" },
				{ number: 2, title: "Two" },
			],
		},
	});
	onTestFinished(() => github.close());
	await git(
		folder,
		"remote",
		"add",
		"origin",
		new URL("acme/finance-app.git", github.config.serverUrl).href,
	);
	const projectId = randomUUID();
	const boardId = randomUUID();
	const old = databaseAt(dbPath, "0009_boards");
	old
		.prepare("insert into projects (id, name) values (?, 'Finance')")
		.run(projectId);
	old
		.prepare(
			"insert into project_repos (project_id, kind, key, default_branch) values (?, 'local', ?, 'main')",
		)
		.run(projectId, path);
	old
		.prepare(
			"insert into boards (id, name, status_labels, created_at) values (?, 'Finance', ?, '2026-12-19T10:00:00.000Z')",
		)
		.run(
			boardId,
			JSON.stringify({
				backlog: [],
				ready: [],
				in_progress: [],
				in_review: [],
				done: [],
			}),
		);
	old
		.prepare("insert into board_projects (board_id, project_id) values (?, ?)")
		.run(boardId, projectId);
	const tables = ["projects", "project_repos", "boards", "board_projects"];
	const dump = (db: BetterSqlite3.Database) =>
		tables.map((table) =>
			withoutWorkflowColumns(table, readTableAsPreBots(db, table)),
		);
	const before = dump(old);
	old.close();

	const server = await startFresh(dbPath, { github: github.config });
	const upgraded = new BetterSqlite3(dbPath, { readonly: true });
	onTestFinished(() => {
		upgraded.close();
	});
	expect(
		dump(upgraded).map((rows) =>
			rows.map((row) => {
				const { origin, ...rest } = row as Record<string, unknown>;
				expect(origin ?? null, "no origin is made up").toBeNull();
				return rest;
			}),
		),
	).toEqual(before);

	const api = hc<AppType>(server.url.href).api;
	const project = await api.projects[":projectId"].$get({
		param: { projectId },
	});
	expect(await project.json()).toMatchObject({
		project: { repos: [{ kind: "local", path }] },
	});
	const synced = await api.boards[":boardId"].sync.$post({
		param: { boardId },
	});
	expect(await synced.json()).toMatchObject({
		added: 2,
		board: { sync: { kind: "idle" } },
	});
	const after = await api.projects[":projectId"].$get({ param: { projectId } });
	expect(await after.json()).toMatchObject({
		project: {
			repos: [{ origin: { kind: "github", repo: "acme/finance-app" } }],
		},
	});
});

test("every row stored before permissions existed is still there after the upgrade, and an old agent starts at the starting levels", async () => {
	const dbPath = tempDbPath();
	const projectId = randomUUID();
	const agentId = randomUUID();
	const endedRun = randomUUID();
	const chatId = randomUUID();
	const at = "2026-12-19T10:00:00.000Z";
	const old = databaseAt(dbPath, "0010_local_repo_origin");
	old
		.prepare("insert into projects (id, name) values (?, 'Checkout')")
		.run(projectId);
	old
		.prepare(
			"insert into project_repos (project_id, kind, key, default_branch) values (?, 'github', 'acme/api', 'main')",
		)
		.run(projectId);
	old
		.prepare("insert into agents (id, name, profile) values (?, 'Scout', ?)")
		.run(
			agentId,
			JSON.stringify({ systemPrompt: "", skills: [], mcpServers: {} }),
		);
	old
		.prepare(
			"insert into memory_notes (id, agent_id, name, body, updated_at) values (?, ?, 'notes', 'Body.', ?)",
		)
		.run(randomUUID(), agentId, at);
	old
		.prepare(
			`insert into runs (id, project_id, repo_kind, repo_key, repo_default_branch, agent_id, agent_name, brief, state, head, started_at, ended_at)
			values (?, ?, 'github', 'acme/api', 'main', ?, 'Scout', 'add a line', 'succeeded', 'f00d', ?, ?)`,
		)
		.run(endedRun, projectId, agentId, at, at);
	const part = JSON.stringify({ kind: "text", text: "done" });
	const runPart = old.prepare(
		"insert into run_parts (run_id, part, at) values (?, ?, ?)",
	);
	runPart.run(endedRun, part, at);
	runPart.run(endedRun, part, at);
	old
		.prepare(
			`insert into chats (id, title, agent_kind, agent_id, agent_name, project_id, claude_session_id, status, created_at, updated_at)
			values (?, 'Scout chat', 'agent', ?, 'Scout', ?, 'session-1', 'idle', ?, ?)`,
		)
		.run(chatId, agentId, projectId, at, at);
	const message = old.prepare(
		"insert into chat_messages (id, chat_id, role, parts, status, created_at) values (?, ?, ?, ?, 'done', ?)",
	);
	message.run(randomUUID(), chatId, "user", `[${part}]`, at);
	message.run(randomUUID(), chatId, "assistant", `[${part}]`, at);
	old
		.prepare(
			"insert into events (type, at, data) values ('agent.changed', ?, ?)",
		)
		.run(at, JSON.stringify({ agentId }));
	const tables = [
		"projects",
		"project_repos",
		"agents",
		"memory_notes",
		"runs",
		"run_parts",
		"chats",
		"chat_messages",
		"events",
	];
	const dump = (db: BetterSqlite3.Database) =>
		Object.fromEntries(
			tables.map((table) => [
				table,
				withoutWorkflowColumns(table, readTableAsPreBots(db, table)),
			]),
		);
	const before = dump(old);
	expect(
		Object.values(before).every((rows) => rows.length > 0),
		"every table holds a row before the upgrade",
	).toBe(true);
	old.close();

	const server = await startFresh(dbPath);
	const upgraded = new BetterSqlite3(dbPath, { readonly: true });
	onTestFinished(() => {
		upgraded.close();
	});
	const after = dump(upgraded);
	expect({
		...after,
		runs: after.runs?.map((row) => {
			const { claude_session_id, waiting_since, task_id, factory_id, ...rest } =
				row as Record<string, unknown>;
			expect([claude_session_id, waiting_since, task_id, factory_id]).toEqual([
				null,
				null,
				null,
				null,
			]);
			return rest;
		}),
		// The start itself appends server.started.
		events: after.events?.slice(0, 1),
	}).toEqual(before);
	expect(upgraded.pragma("foreign_key_check"), "no dangling reference").toEqual(
		[],
	);

	const api = hc<AppType>(server.url.href).api;
	for (const subject of [agentId, "companion"]) {
		const response = await api.permissions.subjects[":subject"].$get({
			param: { subject },
		});
		if (response.status !== 200) throw new Error("expected 200");
		const permissions = await response.json();
		expect(
			Object.fromEntries(
				permissions.levels.map((row) => [row.kind, row.level]),
			),
		).toEqual({
			read: "allow",
			edit: "ask",
			command: "ask",
			commit: "allow",
			network: "deny",
			other: "ask",
			"mcp:honeypot": "allow",
		});
		expect(permissions.rules).toEqual([]);
	}
	const chat = await api.chats[":chatId"].$get({ param: { chatId } });
	expect(await chat.json()).toMatchObject({
		chat: { status: "idle", claudeSessionId: "session-1" },
		messages: [{ role: "user" }, { role: "assistant" }],
	});
	const sent = await api.chats[":chatId"].messages.$post({
		param: { chatId },
		json: { message: "bash make test" },
	});
	expect(sent.status).toBe(201);
	await vi.waitFor(async () => {
		const waiting = await api.permissions.requests.$get({
			query: { waiting: "true", chatId },
		});
		if (waiting.status !== 200) throw new Error("expected 200");
		expect((await waiting.json()).requests).toMatchObject([
			{ subject: agentId, action: { kind: "command", target: "make test" } },
		]);
	});
});

test("every row in every table stored before factories existed is still there after the upgrade, and an old board's assigned task starts from its new factory", async () => {
	const github = await startGitHubStub({
		"acme/api": { defaultBranch: "main" },
	});
	onTestFinished(() => github.close());
	const dbPath = tempDbPath();
	const ids = {
		project: randomUUID(),
		agent: randomUUID(),
		run: randomUUID(),
		failedRun: randomUUID(),
		chat: randomUUID(),
		board: randomUUID(),
		task: randomUUID(),
		request: randomUUID(),
	};
	const at = "2026-12-21T10:00:00.000Z";
	const old = databaseAt(dbPath, "0011_permissions");
	const insert = (sql: string, ...values: unknown[]) =>
		old.prepare(sql).run(...values);
	const profile = JSON.stringify({
		systemPrompt: "",
		skills: [],
		mcpServers: {},
	});
	insert("insert into projects (id, name) values (?, 'Checkout')", ids.project);
	insert(
		"insert into project_repos (project_id, kind, key, default_branch) values (?, 'github', 'acme/api', 'main')",
		ids.project,
	);
	insert(
		"insert into context_entries (id, project_id, title, body) values (?, ?, 'Style', 'Tabs.')",
		randomUUID(),
		ids.project,
	);
	insert("insert into companion (id, profile) values (1, ?)", profile);
	insert(
		"insert into agents (id, name, profile) values (?, 'Scout', ?)",
		ids.agent,
		profile,
	);
	insert(
		"insert into memory_notes (id, agent_id, name, body, updated_at) values (?, ?, 'notes', 'Body.', ?)",
		randomUUID(),
		ids.agent,
		at,
	);
	insert(
		`insert into runs (id, project_id, repo_kind, repo_key, repo_default_branch, agent_id, agent_name, brief, state, head, started_at, ended_at)
		values (?, ?, 'github', 'acme/api', 'main', ?, 'Scout', 'add a line', 'succeeded', 'f00d', ?, ?)`,
		ids.run,
		ids.project,
		ids.agent,
		at,
		at,
	);
	insert(
		`insert into runs (id, project_id, repo_kind, repo_key, repo_default_branch, agent_id, agent_name, brief, state, reason, message, started_at, ended_at)
		values (?, ?, 'github', 'acme/api', 'main', ?, 'Scout', 'add a test', 'failed', 'cancelled', 'cancelled by user', ?, ?)`,
		ids.failedRun,
		ids.project,
		ids.agent,
		at,
		at,
	);
	const part = JSON.stringify({ kind: "text", text: "done" });
	insert(
		"insert into run_parts (run_id, part, at) values (?, ?, ?)",
		ids.run,
		part,
		at,
	);
	insert(
		`insert into chats (id, title, agent_kind, agent_id, agent_name, project_id, claude_session_id, status, created_at, updated_at)
		values (?, 'Scout chat', 'agent', ?, 'Scout', ?, 'session-1', 'idle', ?, ?)`,
		ids.chat,
		ids.agent,
		ids.project,
		at,
		at,
	);
	insert(
		"insert into chat_messages (id, chat_id, role, parts, status, created_at) values (?, ?, 'user', ?, 'done', ?)",
		randomUUID(),
		ids.chat,
		`[${part}]`,
		at,
	);
	insert(
		"insert into boards (id, name, status_labels, last_synced_at, created_at) values (?, 'Launch', ?, ?, ?)",
		ids.board,
		JSON.stringify({
			backlog: [],
			ready: ["status: ready"],
			in_progress: [],
			in_review: [],
			done: [],
		}),
		at,
		at,
	);
	insert(
		"insert into board_projects (board_id, project_id) values (?, ?)",
		ids.board,
		ids.project,
	);
	insert(
		`insert into tasks (id, project_id, repo_key, number, issue_url, issue_state, title, body, labels, assignees, agent_id, created_at, updated_at)
		values (?, ?, 'acme/api', 12, 'https://github.com/acme/api/issues/12', 'open', 'Fix the login', 'It fails.', ?, '[]', ?, ?, ?)`,
		ids.task,
		ids.project,
		JSON.stringify(["status: ready"]),
		ids.agent,
		at,
		at,
	);
	insert(
		"insert into task_events (task_id, at, kind, data) values (?, ?, 'assigned', ?)",
		ids.task,
		at,
		JSON.stringify({
			agent: { id: ids.agent, name: "Scout" },
			by: { kind: "person" },
		}),
	);
	insert(
		"insert into permission_levels (subject, key, level) values (?, 'edit', 'allow')",
		ids.agent,
	);
	insert(
		"insert into permission_rules (id, subject, effect, kind, pattern, scope, created_at) values (?, ?, 'allow', 'command', 'make test', ?, ?)",
		randomUUID(),
		ids.agent,
		JSON.stringify({ kind: "all" }),
		at,
	);
	const action = JSON.stringify({ kind: "command", target: "make lint" });
	insert(
		`insert into permission_requests (id, subject, agent_name, owner_kind, owner_id, owner_label, project_id, call_id, tool, input, action, risky, state, state_kind, created_at)
		values (?, ?, 'Scout', 'run', ?, 'add a test', ?, 'call-1', 'Bash', ?, ?, 0, ?, 'withdrawn', ?)`,
		ids.request,
		ids.agent,
		ids.failedRun,
		ids.project,
		JSON.stringify({ command: "make lint" }),
		action,
		JSON.stringify({ kind: "withdrawn", reason: "The run was cancelled.", at }),
		at,
	);
	insert(
		`insert into permission_decisions (at, subject, agent_name, owner_kind, owner_id, owner_label, call_id, tool, action, outcome, by, by_type, request_id)
		values (?, ?, 'Scout', 'run', ?, 'add a test', 'call-1', 'Bash', ?, 'cancelled', ?, 'nobody', ?)`,
		at,
		ids.agent,
		ids.failedRun,
		action,
		JSON.stringify({ type: "nobody", reason: "The run was cancelled." }),
		ids.request,
	);
	insert(
		"insert into events (type, at, data) values ('board.changed', ?, ?)",
		at,
		JSON.stringify({ boardId: ids.board }),
	);
	const tables = (
		old
			.prepare(
				"select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '__drizzle%' order by name",
			)
			.all() as { name: string }[]
	).map(({ name }) => name);
	const dump = (db: BetterSqlite3.Database) =>
		Object.fromEntries(
			tables.map((table) => [
				table,
				withoutWorkflowColumns(table, readTableAsPreBots(db, table)),
			]),
		);
	const before = dump(old);
	expect(
		tables.filter((table) => before[table]?.length === 0),
		"every table holds a row before the upgrade",
	).toEqual([]);
	old.close();

	const gateDir = join(dirname(dbPath), "gate");
	mkdirSync(gateDir, { recursive: true });
	const server = await startFresh(dbPath, {
		github: github.config,
		runtime: { kind: "stub" },
	});
	const upgraded = new BetterSqlite3(dbPath, { readonly: true });
	onTestFinished(() => {
		upgraded.close();
	});
	const after = dump(upgraded);
	expect({
		...after,
		companion: after.companion?.map((row) => {
			const { agent_id, ...rest } = row as Record<string, unknown>;
			expect(agent_id, "an old companion row had no picked agent").toBeNull();
			return rest;
		}),
		runs: after.runs?.map((row) => {
			const { task_id, factory_id, ...rest } = row as Record<string, unknown>;
			expect([task_id, factory_id], "an old run was started by hand").toEqual([
				null,
				null,
			]);
			return rest;
		}),
		// The start itself appends server.started.
		events: after.events?.slice(0, 1),
	}).toEqual(before);
	expect(upgraded.pragma("foreign_key_check"), "no dangling reference").toEqual(
		[],
	);

	const api = hc<AppType>(server.url.href).api;
	const runs = await api.runs.$get();
	if (runs.status !== 200) throw new Error("expected 200");
	expect(
		(await runs.json()).runs.map((run) => [run.id, run.task]),
		"no factory existed, so nothing started on the upgrade",
	).toEqual([
		[ids.failedRun, undefined],
		[ids.run, undefined],
	]);
	const created = await api.factories.$post({ json: { boardId: ids.board } });
	if (created.status !== 201) throw new Error("expected 201");
	const { factory } = await created.json();
	await api.factories[":factoryId"].$put({
		param: { factoryId: factory.id },
		json: { on: true },
	});
	await vi.waitFor(
		async () => {
			const response = await api.runs.$get();
			if (response.status !== 200) throw new Error("expected 200");
			const started = (await response.json()).runs.find(
				(run) => run.task?.id === ids.task,
			);
			expect(started).toMatchObject({
				bot: { id: ids.agent, name: "Scout" },
				task: { factoryId: factory.id },
				state: { kind: "succeeded" },
			});
		},
		{ timeout: 10_000, interval: 20 },
	);
});

test("every factory row stored before queue order and Pause all existed is still there after the upgrade, and a retried task still goes first", async () => {
	const github = await startGitHubStub({
		"acme/api": { defaultBranch: "main" },
	});
	onTestFinished(() => github.close());
	const dbPath = tempDbPath();
	const ids = {
		project: randomUUID(),
		agent: randomUUID(),
		board: randomUUID(),
		factory: randomUUID(),
		retried: randomUUID(),
		queued: randomUUID(),
		failedRun: randomUUID(),
	};
	const at = "2026-12-23T10:00:00.000Z";
	const old = databaseAt(dbPath, "0012_factories");
	const insert = (sql: string, ...values: unknown[]) =>
		old.prepare(sql).run(...values);
	const profile = JSON.stringify({
		systemPrompt: "",
		skills: [],
		mcpServers: {},
	});
	insert("insert into projects (id, name) values (?, 'Checkout')", ids.project);
	insert(
		"insert into project_repos (project_id, kind, key, default_branch) values (?, 'github', 'acme/api', 'main')",
		ids.project,
	);
	insert(
		"insert into agents (id, name, profile) values (?, 'Scout', ?)",
		ids.agent,
		profile,
	);
	insert(
		"insert into permission_levels (subject, key, level) values (?, 'edit', 'allow')",
		ids.agent,
	);
	insert(
		"insert into boards (id, name, status_labels, last_synced_at, created_at) values (?, 'Launch', ?, ?, ?)",
		ids.board,
		JSON.stringify({
			backlog: [],
			ready: ["status: ready"],
			in_progress: [],
			in_review: [],
			done: [],
		}),
		new Date().toISOString(),
		at,
	);
	insert(
		"insert into board_projects (board_id, project_id) values (?, ?)",
		ids.board,
		ids.project,
	);
	for (const [id, number] of [
		[ids.queued, 11],
		[ids.retried, 12],
	] as const) {
		insert(
			`insert into tasks (id, project_id, repo_key, number, issue_url, issue_state, title, body, labels, assignees, agent_id, created_at, updated_at)
			values (?, ?, 'acme/api', ?, ?, 'open', ?, '', ?, '[]', ?, ?, ?)`,
			id,
			ids.project,
			number,
			`https://github.com/acme/api/issues/${number}`,
			`Task ${number}`,
			JSON.stringify(["status: ready"]),
			ids.agent,
			at,
			at,
		);
		insert(
			"insert into task_events (task_id, at, kind, data) values (?, ?, 'assigned', ?)",
			id,
			at,
			JSON.stringify({
				agent: { id: ids.agent, name: "Scout" },
				by: { kind: "person" },
			}),
		);
	}
	insert(
		'insert into factories (id, board_id, "on", run_limit, created_at) values (?, ?, 0, 1, ?)',
		ids.factory,
		ids.board,
		at,
	);
	insert("insert into factory_settings (id, run_limit) values (1, 3)");
	insert(
		`insert into runs (id, project_id, repo_kind, repo_key, repo_default_branch, agent_id, agent_name, brief, state, reason, message, started_at, ended_at, task_id, factory_id)
		values (?, ?, 'github', 'acme/api', 'main', ?, 'Scout', 'Work on acme/api#12', 'failed', 'interrupted', 'the server stopped', ?, ?, ?, ?)`,
		ids.failedRun,
		ids.project,
		ids.agent,
		at,
		at,
		ids.retried,
		ids.factory,
	);
	insert(
		"insert into factory_retries (run_id, at) values (?, ?)",
		ids.failedRun,
		at,
	);
	insert(
		"insert into events (type, at, data) values ('factory.changed', ?, ?)",
		at,
		JSON.stringify({ factoryId: ids.factory }),
	);
	const tables = [
		"factories",
		"factory_settings",
		"factory_retries",
		"runs",
		"tasks",
		"task_events",
	];
	const dump = (db: BetterSqlite3.Database) =>
		Object.fromEntries(
			tables.map((table) => [
				table,
				withoutWorkflowColumns(table, readTableAsPreBots(db, table)),
			]),
		);
	const before = dump(old);
	old.close();

	const server = await startFresh(dbPath, {
		github: github.config,
		runtime: { kind: "stub" },
	});
	const upgraded = new BetterSqlite3(dbPath, { readonly: true });
	onTestFinished(() => {
		upgraded.close();
	});
	const after = dump(upgraded);
	expect(after.factory_settings, "Pause all starts off").toEqual([
		{
			id: 1,
			run_limit: 3,
			paused: 0,
			daily_budget_usd: null,
			budget_override_day: null,
		},
	]);
	expect({ ...after, factory_settings: before.factory_settings }).toEqual(
		before,
	);
	expect(upgraded.pragma("foreign_key_check"), "no dangling reference").toEqual(
		[],
	);

	const api = hc<AppType>(server.url.href).api;
	const listed = await api.factories.$get();
	if (listed.status !== 200) throw new Error("expected 200");
	const list = await listed.json();
	expect(list.paused).toBe(false);
	expect(list.limit.runLimit).toBe(3);
	const read = await api.factories[":factoryId"].$get({
		param: { factoryId: ids.factory },
	});
	if (read.status !== 200) throw new Error("expected 200");
	expect(
		(await read.json()).factory.tasks.map((entry) => [
			entry.task.issue.number,
			entry.state,
		]),
		"the task retried before the upgrade still waits first",
	).toEqual([
		[12, "queued"],
		[11, "queued"],
	]);
});

test("every row stored before pull requests existed is still there after the upgrade, and a task that finished before it waits for a person to ask for its pull request", async () => {
	const github = await startGitHubStub({
		"acme/api": { defaultBranch: "main" },
	});
	onTestFinished(() => github.close());
	const dbPath = tempDbPath();
	const ids = {
		project: randomUUID(),
		agent: randomUUID(),
		board: randomUUID(),
		factory: randomUUID(),
		finishedTask: randomUUID(),
		blockedTask: randomUUID(),
		finishedRun: randomUUID(),
		failedRun: randomUUID(),
		handRun: randomUUID(),
	};
	const at = "2026-12-25T10:00:00.000Z";
	const old = databaseAt(dbPath, "0013_factory_queue");
	const insert = (sql: string, ...values: unknown[]) =>
		old.prepare(sql).run(...values);
	insert("insert into projects (id, name) values (?, 'Checkout')", ids.project);
	insert(
		"insert into project_repos (project_id, kind, key, default_branch) values (?, 'github', 'acme/api', 'main')",
		ids.project,
	);
	insert(
		"insert into agents (id, name, profile) values (?, 'Scout', ?)",
		ids.agent,
		JSON.stringify({ systemPrompt: "", skills: [], mcpServers: {} }),
	);
	insert(
		"insert into boards (id, name, status_labels, last_synced_at, created_at) values (?, 'Launch', ?, ?, ?)",
		ids.board,
		JSON.stringify({
			backlog: [],
			ready: ["status: ready"],
			in_progress: [],
			in_review: [],
			done: [],
		}),
		new Date().toISOString(),
		at,
	);
	insert(
		"insert into board_projects (board_id, project_id) values (?, ?)",
		ids.board,
		ids.project,
	);
	for (const [id, number] of [
		[ids.finishedTask, 21],
		[ids.blockedTask, 22],
	] as const) {
		insert(
			`insert into tasks (id, project_id, repo_key, number, issue_url, issue_state, title, body, labels, assignees, agent_id, created_at, updated_at)
			values (?, ?, 'acme/api', ?, ?, 'open', ?, '', ?, '[]', ?, ?, ?)`,
			id,
			ids.project,
			number,
			`https://github.com/acme/api/issues/${number}`,
			`Task ${number}`,
			JSON.stringify(["status: ready"]),
			ids.agent,
			at,
			at,
		);
	}
	insert(
		'insert into factories (id, board_id, "on", run_limit, created_at) values (?, ?, 0, 1, ?)',
		ids.factory,
		ids.board,
		at,
	);
	const runColumns =
		"id, project_id, repo_kind, repo_key, repo_default_branch, agent_id, agent_name, brief, state, head, reason, message, started_at, ended_at, task_id, factory_id";
	insert(
		`insert into runs (${runColumns}) values (?, ?, 'github', 'acme/api', 'main', ?, 'Scout', 'Work on acme/api#21', 'succeeded', ?, null, null, ?, ?, ?, ?)`,
		ids.finishedRun,
		ids.project,
		ids.agent,
		"a".repeat(40),
		at,
		at,
		ids.finishedTask,
		ids.factory,
	);
	insert(
		`insert into runs (${runColumns}) values (?, ?, 'github', 'acme/api', 'main', ?, 'Scout', 'Work on acme/api#22', 'failed', null, 'agent_failed', 'it broke', ?, ?, ?, ?)`,
		ids.failedRun,
		ids.project,
		ids.agent,
		at,
		at,
		ids.blockedTask,
		ids.factory,
	);
	insert(
		`insert into runs (${runColumns}) values (?, ?, 'github', 'acme/api', 'main', ?, 'Scout', 'By hand', 'succeeded', ?, null, null, ?, ?, null, null)`,
		ids.handRun,
		ids.project,
		ids.agent,
		"b".repeat(40),
		at,
		at,
	);
	insert(
		"insert into run_parts (run_id, part, at) values (?, ?, ?)",
		ids.finishedRun,
		JSON.stringify({ kind: "text", text: "Done" }),
		at,
	);
	const tables = [
		"projects",
		"project_repos",
		"agents",
		"boards",
		"tasks",
		"factories",
		"runs",
		"run_parts",
	];
	const dump = (db: BetterSqlite3.Database) =>
		Object.fromEntries(
			tables.map((table) => [
				table,
				withoutWorkflowColumns(table, readTableAsPreBots(db, table)),
			]),
		);
	const before = dump(old);
	old.close();

	const server = await startFresh(dbPath, {
		github: github.config,
		runtime: { kind: "stub" },
	});
	const upgraded = new BetterSqlite3(dbPath, { readonly: true });
	onTestFinished(() => {
		upgraded.close();
	});
	expect(dump(upgraded)).toEqual(before);
	expect(
		upgraded.prepare("select run_id, state, at from pull_requests").all(),
		"only the finished factory run gets a row, and it waits",
	).toEqual([{ run_id: ids.finishedRun, state: "held", at }]);
	expect(upgraded.pragma("foreign_key_check"), "no dangling reference").toEqual(
		[],
	);

	const api = hc<AppType>(server.url.href).api;
	const detail = async () => {
		const read = await api.factories[":factoryId"].$get({
			param: { factoryId: ids.factory },
		});
		if (read.status !== 200) throw new Error("expected 200");
		const { factory } = await read.json();
		return factory.tasks.find((entry) => entry.task.id === ids.finishedTask);
	};
	expect(await detail()).toMatchObject({
		state: "finished",
		pullRequest: { state: "held" },
	});
	expect(
		github.requests.filter((path) => path.includes("/pulls")),
		"nothing goes to GitHub for work finished before the upgrade",
	).toEqual([]);

	const asked = await api["pull-requests"][":runId"].open.$post({
		param: { runId: ids.finishedRun },
	});
	expect(asked.status).toBe(200);
	await vi.waitFor(
		async () => {
			expect(await detail()).toMatchObject({
				pullRequest: { state: "failed", step: "push" },
			});
		},
		{ timeout: 10_000, interval: 20 },
	);
});

test("every row stored before workflows existed is still there after the upgrade, an old run reads as one agent's work, and Retry of an old blocked task starts the workflow from its entry step", async () => {
	const github = await startGitHubStub({
		"acme/api": { defaultBranch: "main" },
	});
	onTestFinished(() => github.close());
	const dbPath = tempDbPath();
	const ids = {
		project: randomUUID(),
		agent: randomUUID(),
		board: randomUUID(),
		factory: randomUUID(),
		finishedTask: randomUUID(),
		blockedTask: randomUUID(),
		finishedRun: randomUUID(),
		failedRun: randomUUID(),
		handRun: randomUUID(),
	};
	const at = "2026-12-01T10:00:00.000Z";
	const old = databaseAt(dbPath, "0014_pull_requests");
	const insert = (sql: string, ...values: unknown[]) =>
		old.prepare(sql).run(...values);
	insert("insert into projects (id, name) values (?, 'Checkout')", ids.project);
	insert(
		"insert into project_repos (project_id, kind, key, default_branch) values (?, 'github', 'acme/api', 'main')",
		ids.project,
	);
	insert(
		"insert into agents (id, name, profile) values (?, 'Scout', ?)",
		ids.agent,
		JSON.stringify({ systemPrompt: "", skills: [], mcpServers: {} }),
	);
	insert(
		"insert into permission_levels (subject, key, level) values (?, 'edit', 'allow')",
		ids.agent,
	);
	insert(
		"insert into boards (id, name, status_labels, last_synced_at, created_at) values (?, 'Launch', ?, ?, ?)",
		ids.board,
		JSON.stringify({
			backlog: [],
			ready: ["status: ready"],
			in_progress: [],
			in_review: [],
			done: [],
		}),
		new Date().toISOString(),
		at,
	);
	insert(
		"insert into board_projects (board_id, project_id) values (?, ?)",
		ids.board,
		ids.project,
	);
	for (const [id, number] of [
		[ids.finishedTask, 21],
		[ids.blockedTask, 22],
	] as const) {
		insert(
			`insert into tasks (id, project_id, repo_key, number, issue_url, issue_state, title, body, labels, assignees, agent_id, created_at, updated_at)
			values (?, ?, 'acme/api', ?, ?, 'open', ?, '', ?, '[]', ?, ?, ?)`,
			id,
			ids.project,
			number,
			`https://github.com/acme/api/issues/${number}`,
			`Task ${number}`,
			JSON.stringify(["status: ready"]),
			ids.agent,
			at,
			at,
		);
		insert(
			"insert into task_events (task_id, at, kind, data) values (?, ?, 'assigned', ?)",
			id,
			at,
			JSON.stringify({
				agent: { id: ids.agent, name: "Scout" },
				by: { kind: "person" },
			}),
		);
	}
	insert(
		'insert into factories (id, board_id, "on", run_limit, created_at) values (?, ?, 1, 1, ?)',
		ids.factory,
		ids.board,
		at,
	);
	const runColumns =
		"id, project_id, repo_kind, repo_key, repo_default_branch, agent_id, agent_name, brief, state, head, reason, message, started_at, ended_at, task_id, factory_id";
	insert(
		`insert into runs (${runColumns}) values (?, ?, 'github', 'acme/api', 'main', ?, 'Scout', 'Work on acme/api#21', 'succeeded', ?, null, null, ?, ?, ?, ?)`,
		ids.finishedRun,
		ids.project,
		ids.agent,
		"a".repeat(40),
		at,
		at,
		ids.finishedTask,
		ids.factory,
	);
	insert(
		`insert into runs (${runColumns}) values (?, ?, 'github', 'acme/api', 'main', ?, 'Scout', 'Work on acme/api#22', 'failed', null, 'interrupted', 'the server stopped during the run', ?, ?, ?, ?)`,
		ids.failedRun,
		ids.project,
		ids.agent,
		at,
		at,
		ids.blockedTask,
		ids.factory,
	);
	insert(
		`insert into runs (${runColumns}) values (?, ?, 'github', 'acme/api', 'main', ?, 'Scout', 'By hand', 'succeeded', ?, null, null, ?, ?, null, null)`,
		ids.handRun,
		ids.project,
		ids.agent,
		"b".repeat(40),
		at,
		at,
	);
	insert(
		"insert into run_parts (run_id, part, at) values (?, ?, ?)",
		ids.finishedRun,
		JSON.stringify({ kind: "text", text: "Done" }),
		at,
	);
	insert(
		"insert into pull_requests (run_id, state, at) values (?, 'held', ?)",
		ids.finishedRun,
		at,
	);
	const tables = [
		"projects",
		"project_repos",
		"agents",
		"boards",
		"tasks",
		"task_events",
		"factories",
		"runs",
		"run_parts",
		"pull_requests",
	];
	const dump = (db: BetterSqlite3.Database) =>
		Object.fromEntries(
			tables.map((table) => [
				table,
				withoutWorkflowColumns(table, readTableAsPreBots(db, table)),
			]),
		);
	const before = dump(old);
	expect(
		tables.filter((table) => before[table]?.length === 0),
		"every table holds a row before the upgrade",
	).toEqual([]);
	old.close();

	const server = await startFresh(dbPath, {
		github: github.config,
		runtime: { kind: "stub" },
	});
	const upgraded = new BetterSqlite3(dbPath, { readonly: true });
	onTestFinished(() => {
		upgraded.close();
	});
	const after = dump(upgraded);
	expect({ ...after, runs: after.runs?.slice(0, 3) }).toEqual(before);
	expect(upgraded.prepare("select count(*) as n from run_steps").get()).toEqual(
		{ n: 0 },
	);
	expect(
		upgraded.prepare("select id from workflows order by rowid").all(),
	).toEqual(seedWorkflows.map(({ id }) => ({ id })));
	expect(upgraded.pragma("foreign_key_check"), "no dangling reference").toEqual(
		[],
	);

	const api = hc<AppType>(server.url.href).api;
	const detail = async () => {
		const read = await api.factories[":factoryId"].$get({
			param: { factoryId: ids.factory },
		});
		if (read.status !== 200) throw new Error("expected 200");
		return (await read.json()).factory;
	};
	const factory = await detail();
	expect(factory).toMatchObject({ fixRounds: 2, stepBots: {} });
	const finished = factory.tasks.find(
		(entry) => entry.task.id === ids.finishedTask,
	);
	expect(finished).toMatchObject({ state: "finished" });
	expect(finished?.run?.workflow, "an old run follows no workflow").toBe(
		undefined,
	);

	const retried = await api.factories[":factoryId"].tasks[
		":taskId"
	].retry.$post({
		param: { factoryId: ids.factory, taskId: ids.blockedTask },
	});
	expect(retried.status).toBe(200);
	await vi.waitFor(
		async () => {
			const entry = (await detail()).tasks.find(
				(candidate) => candidate.task.id === ids.blockedTask,
			);
			expect(entry?.state).toBe("finished");
			expect(entry?.run?.resumedFrom).toBe(undefined);
			expect(
				entry?.run?.workflow?.steps.map(
					(visit) => `${visit.step} ${visit.handoff?.to}`,
				),
				"the old run had no handoff to carry on from, so the workflow starts at its entry step",
			).toEqual(["implement review", "review done"]);
		},
		{ timeout: 10_000, interval: 20 },
	);
}, 30_000);

test("every row stored before questions existed is still there after the upgrade, and a run and a chat that waited on a request still wait on it", async () => {
	const dbPath = tempDbPath();
	const ids = {
		project: randomUUID(),
		agent: randomUUID(),
		run: randomUUID(),
		chat: randomUUID(),
		runRequest: randomUUID(),
		chatRequest: randomUUID(),
	};
	const at = "2026-12-20T10:00:00.000Z";
	const old = databaseAt(dbPath, "0015_workflows");
	const insert = (sql: string, ...values: unknown[]) =>
		old.prepare(sql).run(...values);
	insert("insert into projects (id, name) values (?, 'Checkout')", ids.project);
	insert(
		"insert into project_repos (project_id, kind, key, default_branch) values (?, 'github', 'acme/api', 'main')",
		ids.project,
	);
	insert(
		"insert into agents (id, name, profile) values (?, 'Scout', ?)",
		ids.agent,
		JSON.stringify({ systemPrompt: "", skills: [], mcpServers: {} }),
	);
	insert(
		`insert into runs (id, project_id, repo_kind, repo_key, repo_default_branch, agent_id, agent_name, brief, state, started_at, claude_session_id, waiting_since)
		values (?, ?, 'github', 'acme/api', 'main', ?, 'Scout', 'add a line', 'running', ?, 'session-run', ?)`,
		ids.run,
		ids.project,
		ids.agent,
		at,
		at,
	);
	insert(
		"insert into run_parts (run_id, part, at) values (?, ?, ?)",
		ids.run,
		JSON.stringify({
			kind: "tool_call",
			callId: "call-1",
			name: "Edit",
			input: { file_path: "README.md" },
		}),
		at,
	);
	insert(
		`insert into chats (id, title, agent_kind, agent_id, agent_name, project_id, claude_session_id, status, created_at, updated_at)
		values (?, 'Scout chat', 'agent', ?, 'Scout', ?, 'session-chat', 'waiting', ?, ?)`,
		ids.chat,
		ids.agent,
		ids.project,
		at,
		at,
	);
	insert(
		"insert into chat_messages (id, chat_id, role, parts, status, created_at) values (?, ?, 'assistant', '[]', 'streaming', ?)",
		randomUUID(),
		ids.chat,
		at,
	);
	const request = (
		id: string,
		ownerKind: string,
		ownerId: string,
		tool: string,
		input: object,
		action: object,
	) =>
		insert(
			`insert into permission_requests (id, subject, agent_name, owner_kind, owner_id, owner_label, project_id, call_id, tool, input, action, risky, state, state_kind, created_at)
			values (?, ?, 'Scout', ?, ?, 'add a line', ?, ?, ?, ?, ?, 0, '{"kind":"waiting"}', 'waiting', ?)`,
			id,
			ids.agent,
			ownerKind,
			ownerId,
			ids.project,
			`call-${id}`,
			tool,
			JSON.stringify(input),
			JSON.stringify(action),
			at,
		);
	request(
		ids.runRequest,
		"run",
		ids.run,
		"Edit",
		{ file_path: "README.md" },
		{ kind: "edit", target: "README.md" },
	);
	request(
		ids.chatRequest,
		"chat",
		ids.chat,
		"Bash",
		{ command: "make test" },
		{ kind: "command", target: "make test" },
	);
	insert(
		`insert into permission_decisions (at, subject, agent_name, owner_kind, owner_id, owner_label, call_id, tool, action, outcome, by, by_type)
		values (?, ?, 'Scout', 'run', ?, 'add a line', 'call-0', 'Read', ?, 'allowed', ?, 'level')`,
		at,
		ids.agent,
		ids.run,
		JSON.stringify({ kind: "read", target: "README.md" }),
		JSON.stringify({ type: "level", kind: "read", level: "allow" }),
	);
	insert(
		"insert into events (type, at, data) values ('run.changed', ?, ?)",
		at,
		JSON.stringify({ runId: ids.run }),
	);
	const tables = (
		old
			.prepare(
				"select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '__drizzle%'",
			)
			.all() as { name: string }[]
	).map(({ name }) => name);
	const dump = (db: BetterSqlite3.Database) =>
		Object.fromEntries(
			tables.map((table) => [
				table,
				withoutProjectPackageColumns(table, readTableAsPreBots(db, table)),
			]),
		);
	const before = dump(old);
	old.close();

	const server = await startFresh(dbPath);
	const upgraded = new BetterSqlite3(dbPath, { readonly: true });
	onTestFinished(() => {
		upgraded.close();
	});
	const after = dump(upgraded);
	const seedWorkflowIds = new Set<string>(seedWorkflows.map(({ id }) => id));
	expect({
		...after,
		// The start itself appends server.started and seeds the workflows.
		runs: after.runs?.map((row) => {
			const { playbook_id, playbook_name, playbook_briefs, ...rest } =
				row as Record<string, unknown>;
			expect([playbook_id, playbook_name, playbook_briefs]).toEqual([
				null,
				null,
				null,
			]);
			return rest;
		}),
		events: after.events?.slice(0, 1),
		workflows: after.workflows?.filter(
			(row) => !seedWorkflowIds.has((row as { id: string }).id),
		),
	}).toEqual(before);
	expect(upgraded.prepare("select count(*) as n from questions").get()).toEqual(
		{ n: 0 },
	);

	const api = hc<AppType>(server.url.href).api;
	const run = await api.runs[":runId"].$get({ param: { runId: ids.run } });
	if (run.status !== 200) throw new Error("expected 200");
	expect((await run.json()).run.state).toEqual({ kind: "waiting", since: at });
	const chat = await api.chats[":chatId"].$get({ param: { chatId: ids.chat } });
	if (chat.status !== 200) throw new Error("expected 200");
	expect((await chat.json()).chat.status).toBe("waiting");
	const waiting = await api.permissions.requests.$get({
		query: { waiting: "true" },
	});
	if (waiting.status !== 200) throw new Error("expected 200");
	expect((await waiting.json()).requests.map((row) => row.id).sort()).toEqual(
		[ids.runRequest, ids.chatRequest].sort(),
	);
	const questions = await api.questions.$get({ query: { waiting: "true" } });
	if (questions.status !== 200) throw new Error("expected 200");
	expect((await questions.json()).questions).toEqual([]);
});

test("every factory row stored before the curator existed is still there after the upgrade, and a task the owner moved stays the owner's through a curator pass", async () => {
	const github = await startGitHubStub({
		"acme/api": { defaultBranch: "main" },
	});
	onTestFinished(() => github.close());
	const dbPath = tempDbPath();
	const ids = {
		project: randomUUID(),
		agent: randomUUID(),
		reviewer: randomUUID(),
		board: randomUUID(),
		factory: randomUUID(),
		tasks: [randomUUID(), randomUUID(), randomUUID()],
		failedRun: randomUUID(),
	};
	const at = "2026-12-26T10:00:00.000Z";
	const old = databaseAt(dbPath, "0016_questions");
	const insert = (sql: string, ...values: unknown[]) =>
		old.prepare(sql).run(...values);
	const profile = JSON.stringify({
		systemPrompt: "",
		skills: [],
		mcpServers: {},
	});
	insert("insert into projects (id, name) values (?, 'Checkout')", ids.project);
	insert(
		"insert into project_repos (project_id, kind, key, default_branch) values (?, 'github', 'acme/api', 'main')",
		ids.project,
	);
	for (const [id, name] of [
		[ids.agent, "Scout"],
		[ids.reviewer, "Critic"],
	]) {
		insert(
			"insert into agents (id, name, profile) values (?, ?, ?)",
			id,
			name,
			profile,
		);
	}
	insert(
		"insert into boards (id, name, status_labels, last_synced_at, created_at) values (?, 'Launch', ?, ?, ?)",
		ids.board,
		JSON.stringify({
			backlog: [],
			ready: ["status: ready"],
			in_progress: [],
			in_review: [],
			done: [],
		}),
		new Date().toISOString(),
		at,
	);
	insert(
		"insert into board_projects (board_id, project_id) values (?, ?)",
		ids.board,
		ids.project,
	);
	const assignedSeq: number[] = [];
	ids.tasks.forEach((id, index) => {
		const number = 31 + index;
		insert(
			`insert into tasks (id, project_id, repo_key, number, issue_url, issue_state, title, body, labels, assignees, agent_id, created_at, updated_at)
			values (?, ?, 'acme/api', ?, ?, 'open', ?, '', ?, '[]', ?, ?, ?)`,
			id,
			ids.project,
			number,
			`https://github.com/acme/api/issues/${number}`,
			`Task ${number}`,
			JSON.stringify(["status: ready"]),
			ids.agent,
			at,
			at,
		);
		assignedSeq.push(
			Number(
				insert(
					"insert into task_events (task_id, at, kind, data) values (?, ?, 'assigned', ?)",
					id,
					at,
					JSON.stringify({
						agent: { id: ids.agent, name: "Scout" },
						by: { kind: "person" },
					}),
				).lastInsertRowid,
			),
		);
	});
	insert(
		'insert into factories (id, board_id, "on", run_limit, created_at, fix_rounds) values (?, ?, 0, 1, ?, 3)',
		ids.factory,
		ids.board,
		at,
	);
	insert(
		"insert into factory_step_agents (factory_id, step_id, agent_id) values (?, 'review', ?)",
		ids.factory,
		ids.reviewer,
	);
	insert(
		"insert into factory_settings (id, run_limit, paused) values (1, 3, 0)",
	);
	// The owner moved task 33 to the front of the queue before the upgrade.
	insert(
		"insert into factory_queue_ranks (factory_id, task_id, assigned_seq, rank) values (?, ?, ?, ?)",
		ids.factory,
		ids.tasks[2],
		assignedSeq[2],
		0,
	);
	insert(
		"insert into events (type, at, data) values ('factory.changed', ?, ?)",
		at,
		JSON.stringify({ factoryId: ids.factory }),
	);
	const tables = [
		"factories",
		"factory_step_agents",
		"factory_settings",
		"factory_queue_ranks",
		"tasks",
		"task_events",
		"agents",
	];
	const dump = (db: BetterSqlite3.Database) =>
		Object.fromEntries(
			tables.map((table) => [
				table,
				withoutProjectPackageColumns(table, readTableAsPreBots(db, table)),
			]),
		);
	const before = dump(old);
	old.close();

	const server = await startFresh(dbPath, {
		github: github.config,
		runtime: { kind: "stub" },
	});
	const upgraded = new BetterSqlite3(dbPath, { readonly: true });
	onTestFinished(() => {
		upgraded.close();
	});
	const after = dump(upgraded);
	expect(
		after.factory_queue_ranks,
		"a place stored before the curator is the owner's",
	).toEqual(
		(before.factory_queue_ranks as object[]).map((row) => ({
			...row,
			by_owner: 1,
		})),
	);
	expect(after.factory_settings, "daily budget starts off").toEqual(
		(before.factory_settings as object[]).map((row) => ({
			...row,
			daily_budget_usd: null,
			budget_override_day: null,
		})),
	);
	expect(
		after.factories,
		"trust profile starts at agent and default playbook starts at Bug fix",
	).toEqual(
		(before.factories as object[]).map((row) => ({
			...row,
			trust_profile: "agent",
			default_playbook_id: bugFixPlaybook.id,
			playbook_rules: null,
		})),
	);
	expect({
		...after,
		factories: before.factories,
		factory_queue_ranks: before.factory_queue_ranks,
		factory_settings: before.factory_settings,
	}).toEqual(before);
	expect(upgraded.pragma("foreign_key_check"), "no dangling reference").toEqual(
		[],
	);

	const api = hc<AppType>(server.url.href).api;
	const read = async () => {
		const response = await api.factories[":factoryId"].$get({
			param: { factoryId: ids.factory },
		});
		if (response.status !== 200) throw new Error("expected 200");
		return (await response.json()).factory;
	};
	const factory = await read();
	expect(factory.curator, "the curator starts off").toBeUndefined();
	expect(factory.fixRounds).toBe(3);
	expect(Object.values(factory.stepBots).map((bot) => bot?.name)).toEqual([
		"Critic",
	]);
	expect(
		factory.tasks.map((entry) => [
			entry.task.issue.number,
			entry.state === "queued" && entry.ownerPlaced === true,
		]),
	).toEqual([
		[33, true],
		[31, false],
		[32, false],
	]);

	const created = await api.bots.$post({
		json: {
			name: "Clerk",
			profile: {
				systemPrompt: `tool set_queue_order ${JSON.stringify({ tasks: ["acme/api#32", "acme/api#31", "acme/api#33"], reason: "Newest first" })}`,
				skills: [],
				mcpServers: {},
			},
		},
	});
	if (created.status !== 201) throw new Error("expected 201");
	const { bot } = await created.json();
	const saved = await api.factories[":factoryId"].$put({
		param: { factoryId: ids.factory },
		json: { curator: { botId: bot.id, everyMinutes: 30 } },
	});
	expect(saved.status).toBe(200);
	const curated = await vi.waitFor(
		async () => {
			const factory = await read();
			if (factory.curator?.lastPass?.state !== "finished") {
				throw new Error("the pass has not finished");
			}
			return factory;
		},
		{ timeout: 10_000, interval: 20 },
	);
	expect(
		curated.tasks.map((entry) => entry.task.issue.number),
		"the owner's place from before the upgrade wins",
	).toEqual([33, 32, 31]);
});

test("every row stored before playbooks existed is still there after the upgrade, existing factories default to Bug fix, and both seed playbooks exist", async () => {
	const github = await startGitHubStub({
		"acme/api": { defaultBranch: "main" },
	});
	onTestFinished(() => github.close());
	const dbPath = tempDbPath();
	const ids = {
		project: randomUUID(),
		agent: randomUUID(),
		board: randomUUID(),
		factory: randomUUID(),
		task: randomUUID(),
		run: randomUUID(),
	};
	const at = "2026-12-27T10:00:00.000Z";
	const old = databaseAt(dbPath, "0019_trust_profile");
	const insert = (sql: string, ...values: unknown[]) =>
		old.prepare(sql).run(...values);
	insert("insert into projects (id, name) values (?, 'Checkout')", ids.project);
	insert(
		"insert into project_repos (project_id, kind, key, default_branch) values (?, 'github', 'acme/api', 'main')",
		ids.project,
	);
	insert(
		"insert into agents (id, name, profile) values (?, 'Scout', ?)",
		ids.agent,
		JSON.stringify({ systemPrompt: "", skills: [], mcpServers: {} }),
	);
	insert(
		"insert into workflows (id, definition, created_at) values (?, ?, ?)",
		seedWorkflow.id,
		JSON.stringify(seedWorkflow),
		at,
	);
	insert(
		"insert into boards (id, name, status_labels, last_synced_at, created_at) values (?, 'Launch', ?, ?, ?)",
		ids.board,
		JSON.stringify({
			backlog: [],
			ready: ["status: ready"],
			in_progress: [],
			in_review: [],
			done: [],
		}),
		new Date().toISOString(),
		at,
	);
	insert(
		"insert into board_projects (board_id, project_id) values (?, ?)",
		ids.board,
		ids.project,
	);
	insert(
		`insert into tasks (id, project_id, repo_key, number, issue_url, issue_state, title, body, labels, assignees, agent_id, created_at, updated_at)
		values (?, ?, 'acme/api', 41, 'https://github.com/acme/api/issues/41', 'open', 'Old finished task', '', ?, '[]', ?, ?, ?)`,
		ids.task,
		ids.project,
		JSON.stringify(["status: ready"]),
		ids.agent,
		at,
		at,
	);
	insert(
		'insert into factories (id, board_id, "on", run_limit, created_at, fix_rounds, trust_profile) values (?, ?, 0, 2, ?, 2, ?)',
		ids.factory,
		ids.board,
		at,
		"standard",
	);
	insert(
		`insert into runs (id, project_id, repo_kind, repo_key, repo_default_branch, agent_id, agent_name, brief, state, head, started_at, ended_at, task_id, factory_id, workflow_id)
		values (?, ?, 'github', 'acme/api', 'main', ?, 'Scout', 'Work on acme/api#41', 'succeeded', ?, ?, ?, ?, ?, ?)`,
		ids.run,
		ids.project,
		ids.agent,
		"c".repeat(40),
		at,
		at,
		ids.task,
		ids.factory,
		seedWorkflow.id,
	);
	insert(
		`insert into run_steps (run_id, visit, step_id, agent_id, agent_name, started_at, outcome, note, handoff_to, head, ended_at, cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, usage_at)
		values (?, 0, 'implement', ?, 'Scout', ?, 'done', 'Fixed it.', 'review', ?, ?, 0.02, 120, 60, 0, 0, ?)`,
		ids.run,
		ids.agent,
		at,
		"c".repeat(40),
		at,
		at,
	);
	insert(
		"insert into run_parts (run_id, part, at, visit) values (?, ?, ?, 0)",
		ids.run,
		JSON.stringify({ kind: "text", text: "Done" }),
		at,
	);
	insert(
		"insert into pull_requests (run_id, state, at) values (?, 'held', ?)",
		ids.run,
		at,
	);
	insert(
		"insert into events (type, at, data) values ('factory.changed', ?, ?)",
		at,
		JSON.stringify({ factoryId: ids.factory }),
	);
	const tables = [
		"projects",
		"project_repos",
		"agents",
		"boards",
		"board_projects",
		"tasks",
		"factories",
		"runs",
		"run_steps",
		"run_parts",
		"pull_requests",
		"events",
	];
	const dump = (db: BetterSqlite3.Database) =>
		Object.fromEntries(
			tables.map((table) => [
				table,
				withoutProjectPackageColumns(table, readTableAsPreBots(db, table)),
			]),
		);
	const before = dump(old);
	old.close();

	const server = await startFresh(dbPath, {
		github: github.config,
		runtime: { kind: "stub" },
	});
	const upgraded = new BetterSqlite3(dbPath, { readonly: true });
	onTestFinished(() => {
		upgraded.close();
	});
	const after = dump(upgraded);
	expect(
		after.factories,
		"existing factories default to Bug fix playbook",
	).toEqual(
		(before.factories as object[]).map((row) => ({
			...row,
			default_playbook_id: bugFixPlaybook.id,
			playbook_rules: null,
		})),
	);
	expect(after.runs, "existing runs keep null playbook columns").toEqual(
		(before.runs as object[]).map((row) => ({
			...row,
			playbook_id: null,
			playbook_name: null,
			playbook_briefs: null,
		})),
	);
	expect(
		after.run_steps,
		"existing step visits keep null playbook_brief",
	).toEqual(
		(before.run_steps as object[]).map((row) => ({
			...row,
			playbook_brief: null,
		})),
	);
	expect({
		...after,
		factories: before.factories,
		runs: before.runs,
		run_steps: before.run_steps,
		events: after.events?.slice(0, 1),
	}).toEqual(before);
	expect(
		upgraded.prepare("select id from workflows order by rowid").all(),
	).toEqual([{ id: seedWorkflow.id }, { id: featureWorkflow.id }]);
	expect(
		upgraded.prepare("select id from playbooks order by rowid").all(),
	).toEqual([{ id: bugFixPlaybook.id }, { id: featurePlaybook.id }]);
	expect(upgraded.pragma("foreign_key_check"), "no dangling reference").toEqual(
		[],
	);

	const api = hc<AppType>(server.url.href).api;
	const listedPlaybooks = await api.playbooks.$get();
	expect(listedPlaybooks.status).toBe(200);
	if (listedPlaybooks.status !== 200) return;
	expect((await listedPlaybooks.json()).playbooks).toEqual(seedPlaybooks);

	const read = await api.factories[":factoryId"].$get({
		param: { factoryId: ids.factory },
	});
	expect(read.status).toBe(200);
	if (read.status !== 200) return;
	const { factory } = await read.json();
	expect(factory.defaultPlaybookId).toBe(bugFixPlaybook.id);
	expect(factory.workflow.id).toBe(seedWorkflow.id);
	expect(factory.trustProfile).toBe("standard");
	const finished = factory.tasks.find((entry) => entry.task.id === ids.task);
	expect(finished).toMatchObject({
		state: "finished",
		playbook: {
			id: bugFixPlaybook.id,
			name: "Bug fix",
			workflowId: seedWorkflow.id,
			source: "default",
		},
	});
	expect(finished?.run?.playbook).toBeUndefined();
});

test("every row stored before playbook selection existed is still there after 0021_playbook_selection, existing factories get the default bug rule, and owner overrides persist across restart", async () => {
	const github = await startGitHubStub({
		"acme/api": { defaultBranch: "main" },
	});
	onTestFinished(() => github.close());
	const dbPath = tempDbPath();
	const ids = {
		project: randomUUID(),
		agent: randomUUID(),
		board: randomUUID(),
		factory: randomUUID(),
		bugTask: randomUUID(),
		featureTask: randomUUID(),
	};
	const at = "2026-12-28T10:00:00.000Z";
	const old = databaseAt(dbPath, "0020_playbooks");
	const insert = (sql: string, ...values: unknown[]) =>
		old.prepare(sql).run(...values);
	insert("insert into projects (id, name) values (?, 'Checkout')", ids.project);
	insert(
		"insert into project_repos (project_id, kind, key, default_branch) values (?, 'github', 'acme/api', 'main')",
		ids.project,
	);
	insert(
		"insert into agents (id, name, profile) values (?, 'Scout', ?)",
		ids.agent,
		JSON.stringify({ systemPrompt: "", skills: [], mcpServers: {} }),
	);
	for (const wf of seedWorkflows) {
		insert(
			"insert into workflows (id, definition, created_at) values (?, ?, ?)",
			wf.id,
			JSON.stringify(wf),
			at,
		);
	}
	for (const pb of seedPlaybooks) {
		insert(
			"insert into playbooks (id, name, fits, workflow_id, briefs, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?)",
			pb.id,
			pb.name,
			pb.fits,
			pb.workflow,
			JSON.stringify(pb.briefs),
			at,
			at,
		);
	}
	insert(
		"insert into boards (id, name, status_labels, last_synced_at, created_at) values (?, 'Launch', ?, ?, ?)",
		ids.board,
		JSON.stringify({
			backlog: [],
			ready: ["status: ready"],
			in_progress: [],
			in_review: [],
			done: [],
		}),
		new Date().toISOString(),
		at,
	);
	insert(
		"insert into board_projects (board_id, project_id) values (?, ?)",
		ids.board,
		ids.project,
	);
	insert(
		`insert into tasks (id, project_id, repo_key, number, issue_url, issue_state, title, body, labels, assignees, agent_id, created_at, updated_at)
		values (?, ?, 'acme/api', 51, 'https://github.com/acme/api/issues/51', 'open', 'Bug task', '', ?, '[]', ?, ?, ?)`,
		ids.bugTask,
		ids.project,
		JSON.stringify(["status: ready", "bug"]),
		ids.agent,
		at,
		at,
	);
	insert(
		`insert into tasks (id, project_id, repo_key, number, issue_url, issue_state, title, body, labels, assignees, agent_id, created_at, updated_at)
		values (?, ?, 'acme/api', 52, 'https://github.com/acme/api/issues/52', 'open', 'Feature task', '', ?, '[]', ?, ?, ?)`,
		ids.featureTask,
		ids.project,
		JSON.stringify(["status: ready"]),
		ids.agent,
		at,
		at,
	);
	insert(
		'insert into factories (id, board_id, "on", run_limit, created_at, fix_rounds, trust_profile, default_playbook_id) values (?, ?, 0, 1, ?, 2, ?, ?)',
		ids.factory,
		ids.board,
		at,
		"agent",
		featurePlaybook.id,
	);
	const tables = [
		"projects",
		"project_repos",
		"agents",
		"workflows",
		"playbooks",
		"boards",
		"board_projects",
		"tasks",
		"factories",
	];
	const dump = (db: BetterSqlite3.Database) =>
		Object.fromEntries(
			tables.map((table) => [
				table,
				withoutProjectPackageColumns(table, readTableAsPreBots(db, table)),
			]),
		);
	const before = dump(old);
	old.close();

	const first = await startFresh(dbPath, {
		github: github.config,
		runtime: { kind: "stub" },
	});
	const upgraded = new BetterSqlite3(dbPath, { readonly: true });
	onTestFinished(() => {
		upgraded.close();
	});
	const after = dump(upgraded);
	expect(after.factories).toEqual(
		(before.factories as object[]).map((row) => ({
			...row,
			playbook_rules: null,
		})),
	);
	expect({ ...after, factories: before.factories }).toEqual(before);
	expect(upgraded.pragma("foreign_key_check"), "no dangling reference").toEqual(
		[],
	);

	const api1 = hc<AppType>(first.url.href).api;
	const read1 = await api1.factories[":factoryId"].$get({
		param: { factoryId: ids.factory },
	});
	expect(read1.status).toBe(200);
	if (read1.status !== 200) return;
	const { factory: f1 } = await read1.json();
	expect(f1.playbookRules).toEqual([
		{ label: "bug", playbookId: bugFixPlaybook.id },
	]);
	expect(
		f1.tasks.find((entry) => entry.task.id === ids.bugTask)?.playbook,
	).toMatchObject({
		id: bugFixPlaybook.id,
		source: "rule",
		reason: "bug",
	});
	expect(
		f1.tasks.find((entry) => entry.task.id === ids.featureTask)?.playbook,
	).toMatchObject({
		id: featurePlaybook.id,
		source: "default",
	});

	// Set an owner override and verify it persists across restart.
	const setOverride = await api1.factories[":factoryId"].tasks[
		":taskId"
	].playbook.$put({
		param: { factoryId: ids.factory, taskId: ids.bugTask },
		json: { playbookId: featurePlaybook.id },
	});
	expect(setOverride.status).toBe(200);
	await first.stop();

	const second = await startFresh(dbPath, {
		github: github.config,
		runtime: { kind: "stub" },
	});
	const api2 = hc<AppType>(second.url.href).api;
	const read2 = await api2.factories[":factoryId"].$get({
		param: { factoryId: ids.factory },
	});
	expect(read2.status).toBe(200);
	if (read2.status !== 200) return;
	const { factory: f2 } = await read2.json();
	expect(
		f2.tasks.find((entry) => entry.task.id === ids.bugTask)?.playbook,
	).toMatchObject({
		id: featurePlaybook.id,
		name: "Feature",
		source: "owner",
	});
});

test("every row stored before 0025_agent_models survives the upgrade with Default model and new models persist", async () => {
	const github = await startGitHubStub({
		"acme/api": { defaultBranch: "main" },
	});
	onTestFinished(() => github.close());
	const dbPath = tempDbPath();
	const old = databaseAt(dbPath, "0024_run_packages");
	const at = "2026-12-29T12:00:00.000Z";
	const ids = {
		project: "11111111-1111-4111-8111-111111111111",
		agent: "22222222-2222-4222-8222-222222222222",
		board: "33333333-3333-4333-8333-333333333333",
		factory: "44444444-4444-4444-8444-444444444444",
		run: "55555555-5555-4555-8555-555555555555",
		chat: "66666666-6666-4666-8666-666666666666",
		message: "77777777-7777-4777-8777-777777777777",
		pass: "88888888-8888-4888-8888-888888888888",
	};
	const insert = (sqlText: string, ...values: unknown[]) =>
		old.prepare(sqlText).run(...values);
	insert(
		"insert into projects (id, name, runs_can_install_packages, allow_npm_install_scripts, setup_command) values (?, 'API', 1, 0, null)",
		ids.project,
	);
	insert(
		"insert into project_repos (project_id, kind, key, default_branch) values (?, 'github', 'acme/api', 'main')",
		ids.project,
	);
	insert(
		"insert into agents (id, name, profile) values (?, 'Scout', ?)",
		ids.agent,
		JSON.stringify({
			systemPrompt: "Keep it simple.",
			skills: [],
			mcpServers: {},
		}),
	);
	insert(
		"insert into boards (id, name, status_labels, created_at) values (?, 'Launch', ?, ?)",
		ids.board,
		JSON.stringify({
			backlog: [],
			ready: ["status: ready"],
			in_progress: [],
			in_review: [],
			done: [],
		}),
		at,
	);
	insert(
		"insert into board_projects (board_id, project_id) values (?, ?)",
		ids.board,
		ids.project,
	);
	insert(
		'insert into factories (id, board_id, "on", run_limit, created_at, fix_rounds, trust_profile, default_playbook_id) values (?, ?, 0, 1, ?, 2, ?, ?)',
		ids.factory,
		ids.board,
		at,
		"agent",
		bugFixPlaybook.id,
	);
	insert(
		`insert into runs (id, project_id, repo_kind, repo_key, repo_default_branch, agent_id, agent_name, brief, state, head, started_at, ended_at)
		values (?, ?, 'github', 'acme/api', 'main', ?, 'Scout', 'Old brief', 'succeeded', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', ?, ?)`,
		ids.run,
		ids.project,
		ids.agent,
		at,
		at,
	);
	insert(
		`insert into run_steps (run_id, visit, step_id, agent_id, agent_name, started_at, outcome, note, handoff_to, head, ended_at)
		values (?, 0, 'implement', ?, 'Scout', ?, 'done', 'Finished.', 'done', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', ?)`,
		ids.run,
		ids.agent,
		at,
		at,
	);
	insert(
		`insert into chats (id, title, agent_kind, agent_id, agent_name, status, created_at, updated_at)
		values (?, 'Old chat', 'agent', ?, 'Scout', 'idle', ?, ?)`,
		ids.chat,
		ids.agent,
		at,
		at,
	);
	insert(
		`insert into chat_messages (id, chat_id, role, parts, status, created_at)
		values (?, ?, 'assistant', ?, 'done', ?)`,
		ids.message,
		ids.chat,
		JSON.stringify([{ kind: "text", text: "Old reply" }]),
		at,
	);
	insert(
		`insert into curator_passes (id, factory_id, agent_id, started_at, ended_at, state, fingerprint)
		values (?, ?, ?, ?, ?, 'finished', 'abc')`,
		ids.pass,
		ids.factory,
		ids.agent,
		at,
		at,
	);
	const tables = [
		"agents",
		"runs",
		"run_steps",
		"chats",
		"chat_messages",
		"curator_passes",
	];
	const rawDump = (db: BetterSqlite3.Database) =>
		Object.fromEntries(
			tables.map((table) => [table, readTableAsPreBots(db, table)]),
		);
	const before = rawDump(old);
	old.close();

	const first = await startFresh(dbPath, {
		github: github.config,
		runtime: { kind: "stub" },
	});
	const upgraded = new BetterSqlite3(dbPath, { readonly: true });
	onTestFinished(() => {
		upgraded.close();
	});
	const after = rawDump(upgraded);
	for (const table of [
		"agents",
		"runs",
		"run_steps",
		"chat_messages",
		"curator_passes",
	]) {
		expect(
			after[table],
			`existing ${table} rows keep data with null model`,
		).toEqual(
			(before[table] as object[]).map((row) => ({ ...row, model: null })),
		);
	}
	expect(after.chats).toEqual(before.chats);
	expect(upgraded.pragma("foreign_key_check")).toEqual([]);

	const api1 = hc<AppType>(first.url.href).api;
	const botRes = await api1.bots[":botId"].$get({
		param: { botId: ids.agent },
	});
	expect(botRes.status).toBe(200);
	if (botRes.status !== 200) return;
	const { bot } = await botRes.json();
	expect(bot.name).toBe("Scout");
	expect(bot.model).toBeUndefined();

	const settingsRes = await api1.settings.$get();
	expect(settingsRes.status).toBe(200);
	if (settingsRes.status !== 200) return;
	expect(await settingsRes.json()).toEqual({ settings: {} });

	const updateBot = await api1.bots[":botId"].$put({
		param: { botId: ids.agent },
		json: { name: "Scout", model: "sonnet", profile: bot.profile },
	});
	expect(updateBot.status).toBe(200);
	await first.stop();

	const second = await startFresh(dbPath, {
		github: github.config,
		runtime: { kind: "stub" },
	});
	const api2 = hc<AppType>(second.url.href).api;
	const afterRestart = await api2.bots[":botId"].$get({
		param: { botId: ids.agent },
	});
	expect(afterRestart.status).toBe(200);
	if (afterRestart.status !== 200) return;
	expect((await afterRestart.json()).bot.model).toBe("sonnet");
});

test("every row stored at 0025_agent_models survives migration 0026_bots with models and chat messages intact", async () => {
	const dbPath = tempDbPath();
	const at = "2026-12-30T10:00:00.000Z";
	const ids = {
		project: randomUUID(),
		agent: randomUUID(),
		note: randomUUID(),
		board: randomUUID(),
		task: randomUUID(),
		factory: randomUUID(),
		run: randomUUID(),
		chat: randomUUID(),
		msgUser: randomUUID(),
		msgBot: randomUUID(),
		pass: randomUUID(),
	};
	const github = await startGitHubStub({
		"acme/api": {
			defaultBranch: "main",
			issues: [{ number: 42, title: "Migrate safely" }],
		},
	});
	onTestFinished(() => github.close());

	const old = databaseAt(dbPath, "0025_agent_models");
	const insert = (sql: string, ...params: unknown[]) =>
		old.prepare(sql).run(...params);
	insert("insert into projects (id, name) values (?, 'Checkout')", ids.project);
	insert(
		"insert into project_repos (project_id, kind, key, default_branch) values (?, 'github', 'acme/api', 'main')",
		ids.project,
	);
	insert(
		"insert into agents (id, name, model, profile) values (?, 'Scout', 'sonnet', ?)",
		ids.agent,
		JSON.stringify({
			systemPrompt: "Keep commits small.",
			skills: [],
			mcpServers: {},
		}),
	);
	insert(
		"insert into companion (id, profile, agent_id) values (1, ?, ?)",
		JSON.stringify({ systemPrompt: "", skills: [], mcpServers: {} }),
		ids.agent,
	);
	insert(
		"insert into memory_notes (id, agent_id, name, body, updated_at) values (?, ?, 'conventions', 'Use pnpm.', ?)",
		ids.note,
		ids.agent,
		at,
	);
	insert(
		"insert into boards (id, name, status_labels, created_at) values (?, 'Launch', ?, ?)",
		ids.board,
		JSON.stringify({
			backlog: [],
			ready: ["status: ready"],
			in_progress: [],
			in_review: [],
			done: [],
		}),
		at,
	);
	insert(
		"insert into board_projects (board_id, project_id) values (?, ?)",
		ids.board,
		ids.project,
	);
	insert(
		`insert into tasks (id, project_id, repo_key, number, issue_url, issue_state, title, body, labels, assignees, agent_id, created_at, updated_at)
		values (?, ?, 'acme/api', 42, 'https://github.com/acme/api/issues/42', 'open', 'Migrate safely', 'Body', '["status: ready"]', '[]', ?, ?, ?)`,
		ids.task,
		ids.project,
		ids.agent,
		at,
		at,
	);
	insert(
		"insert into task_events (task_id, at, kind, data) values (?, ?, 'assigned', ?)",
		ids.task,
		at,
		JSON.stringify({
			agent: { id: ids.agent, name: "Scout" },
			by: { kind: "person" },
		}),
	);
	insert(
		'insert into factories (id, board_id, "on", run_limit, created_at, fix_rounds, trust_profile, default_playbook_id) values (?, ?, 0, 1, ?, 2, ?, ?)',
		ids.factory,
		ids.board,
		at,
		"agent",
		bugFixPlaybook.id,
	);
	insert(
		"insert into factory_step_agents (factory_id, step_id, agent_id) values (?, 'review', ?)",
		ids.factory,
		ids.agent,
	);
	insert(
		"insert into factory_curators (factory_id, agent_id, every_minutes) values (?, ?, 30)",
		ids.factory,
		ids.agent,
	);
	insert(
		`insert into runs (id, project_id, repo_kind, repo_key, repo_default_branch, agent_id, agent_name, brief, state, head, started_at, ended_at, model)
		values (?, ?, 'github', 'acme/api', 'main', ?, 'Scout', 'Old brief', 'succeeded', 'f00d', ?, ?, 'claude-sonnet-5-5')`,
		ids.run,
		ids.project,
		ids.agent,
		at,
		at,
	);
	insert(
		`insert into run_steps (run_id, visit, step_id, agent_id, agent_name, started_at, outcome, note, handoff_to, head, ended_at, model)
		values (?, 0, 'implement', ?, 'Scout', ?, 'done', 'Done.', 'done', 'f00d', ?, 'claude-sonnet-5-5')`,
		ids.run,
		ids.agent,
		at,
		at,
	);
	insert(
		`insert into chats (id, title, agent_kind, agent_id, agent_name, project_id, status, created_at, updated_at)
		values (?, 'Scout chat', 'agent', ?, 'Scout', ?, 'idle', ?, ?)`,
		ids.chat,
		ids.agent,
		ids.project,
		at,
		at,
	);
	insert(
		`insert into chat_messages (id, chat_id, role, parts, status, model, created_at)
		values (?, ?, 'user', ?, 'done', null, ?)`,
		ids.msgUser,
		ids.chat,
		JSON.stringify([{ kind: "text", text: "Hi" }]),
		at,
	);
	insert(
		`insert into chat_messages (id, chat_id, role, parts, status, model, created_at)
		values (?, ?, 'assistant', ?, 'done', 'claude-sonnet-5-5', ?)`,
		ids.msgBot,
		ids.chat,
		JSON.stringify([{ kind: "text", text: "Hello" }]),
		at,
	);
	insert(
		`insert into curator_passes (id, factory_id, agent_id, started_at, ended_at, state, fingerprint, model)
		values (?, ?, ?, ?, ?, 'finished', 'fp', 'claude-sonnet-5-5')`,
		ids.pass,
		ids.factory,
		ids.agent,
		at,
		at,
	);
	insert(
		"insert into events (type, at, data) values ('agent.changed', ?, ?)",
		at,
		JSON.stringify({ agentId: ids.agent }),
	);
	insert(
		"insert into events (type, at, data) values ('task.assigned', ?, ?)",
		at,
		JSON.stringify({
			taskId: ids.task,
			projectId: ids.project,
			agentId: ids.agent,
		}),
	);
	old.close();

	const server = await startFresh(dbPath, {
		github: github.config,
		runtime: { kind: "stub" },
	});
	const upgraded = new BetterSqlite3(dbPath, { readonly: true });
	onTestFinished(() => {
		upgraded.close();
	});
	expect(upgraded.pragma("foreign_key_check")).toEqual([]);

	const api = hc<AppType>(server.url.href).api;
	const botRes = await api.bots[":botId"].$get({ param: { botId: ids.agent } });
	expect(botRes.status).toBe(200);
	if (botRes.status !== 200) return;
	expect((await botRes.json()).bot).toEqual({
		id: ids.agent,
		name: "Scout",
		model: "sonnet",
		soul: "",
		profile: {
			systemPrompt: "Keep commits small.",
			skills: [],
			mcpServers: {},
		},
		memory: [
			{
				id: ids.note,
				name: "conventions",
				body: "Use pnpm.",
				source: "user",
				updatedAt: at,
			},
		],
	});

	const compRes = await api.companion.$get();
	expect(compRes.status).toBe(200);
	if (compRes.status !== 200) return;
	expect((await compRes.json()).companion.bot).toEqual({
		id: ids.agent,
		name: "Scout",
		model: "sonnet",
	});

	const chatRes = await api.chats[":chatId"].$get({
		param: { chatId: ids.chat },
	});
	expect(chatRes.status).toBe(200);
	if (chatRes.status !== 200) return;
	expect(await chatRes.json()).toMatchObject({
		chat: {
			id: ids.chat,
			bot: { kind: "bot", botId: ids.agent, name: "Scout" },
		},
		messages: [
			{ id: ids.msgUser, role: "user" },
			{ id: ids.msgBot, role: "assistant", model: "claude-sonnet-5-5" },
		],
	});

	const taskRes = await api.tasks[":taskId"].$get({
		param: { taskId: ids.task },
	});
	expect(taskRes.status).toBe(200);
	if (taskRes.status !== 200) return;
	expect(await taskRes.json()).toMatchObject({
		task: { id: ids.task, bot: { id: ids.agent, name: "Scout" } },
		activity: [{ kind: "assigned", bot: { id: ids.agent, name: "Scout" } }],
	});

	const factoryRes = await api.factories[":factoryId"].$get({
		param: { factoryId: ids.factory },
	});
	expect(factoryRes.status).toBe(200);
	if (factoryRes.status !== 200) return;
	expect((await factoryRes.json()).factory).toMatchObject({
		trustProfile: "bot",
		stepBots: { review: { id: ids.agent, name: "Scout" } },
		curator: { bot: { id: ids.agent, name: "Scout" } },
	});

	expect(await readEvents(server.url, { after: 0, count: 2 })).toMatchObject([
		{ type: "bot.changed", botId: ids.agent, seq: 1, at },
		{
			type: "task.assigned",
			taskId: ids.task,
			projectId: ids.project,
			botId: ids.agent,
			seq: 2,
			at,
		},
	]);
});

test("chats stored at 0026_bots survive migration to 0027_threads_and_workers as normal chats", async () => {
	const dbPath = tempDbPath();
	const old = databaseAt(dbPath, "0026_bots");
	const at = "2026-12-30T10:00:00.000Z";
	const botId = "77777777-7777-4777-8777-777777777777";
	const chatId = "88888888-8888-4888-8888-888888888888";
	const msgId = "99999999-9999-4999-8999-999999999999";

	old
		.prepare(
			"insert into bots (id, name, profile, soul, model, home_project_id, avatar_file, avatar_media_type) values (?, ?, ?, '', 'sonnet', null, null, null)",
		)
		.run(
			botId,
			"Scout",
			JSON.stringify({ systemPrompt: "", skills: [], mcpServers: {} }),
		);
	old
		.prepare(
			"insert into chats (id, title, bot_kind, bot_id, bot_name, project_id, repo_kind, repo_key, repo_default_branch, claude_session_id, status, error, created_at, updated_at) values (?, ?, 'bot', ?, 'Scout', null, null, null, null, 'sess-old', 'idle', null, ?, ?)",
		)
		.run(chatId, "Pre-threads chat", botId, at, at);
	old
		.prepare(
			"insert into chat_messages (id, chat_id, role, parts, status, model, created_at) values (?, ?, 'user', ?, 'done', null, ?)",
		)
		.run(msgId, chatId, JSON.stringify([{ kind: "text", text: "Hello" }]), at);
	old.close();

	const server = await startFresh(dbPath);
	const api = hc<AppType>(server.url.href).api;
	const res = await api.chats[":chatId"].$get({ param: { chatId } });
	expect(res.status).toBe(200);
	if (res.status !== 200) return;
	expect(await res.json()).toMatchObject({
		chat: {
			id: chatId,
			kind: "chat",
			title: "Pre-threads chat",
			bot: { kind: "bot", botId, name: "Scout" },
		},
		messages: [{ id: msgId, role: "user" }],
		workers: [],
	});

	const upgraded = new BetterSqlite3(dbPath, { readonly: true });
	onTestFinished(() => {
		upgraded.close();
	});
	expect(upgraded.pragma("foreign_key_check")).toEqual([]);
});
