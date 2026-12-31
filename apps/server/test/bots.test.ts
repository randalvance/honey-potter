import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { hc } from "hono/client";
import { expect, expectTypeOf, onTestFinished, test } from "vitest";
import type { z } from "zod";
import type { AppType } from "../src/app.ts";
import type { ApiErrorBody } from "../src/http.ts";
import type { BotId, BotInput, NoteInput } from "../src/modules/bots/model.ts";
import { startGitHubStub } from "./github-stub.ts";
import {
	errorOf,
	headSeq,
	readEvents,
	startFresh,
	tempDbPath,
} from "./support.ts";

type AgentBody = z.input<typeof BotInput>;
type McpServersBody = AgentBody["profile"]["mcpServers"];

async function serve(dbPath = tempDbPath()) {
	const skillsDir = join(dirname(dbPath), "skills");
	const server = await startFresh(dbPath, { skillsDir });
	return { server, skillsDir, api: hc<AppType>(server.url.href).api };
}

type Api = Awaited<ReturnType<typeof serve>>["api"];

function writeSkill(folder: string) {
	mkdirSync(folder, { recursive: true });
	writeFileSync(
		join(folder, "SKILL.md"),
		`---\nname: ${basename(folder)}\ndescription: Use when testing.\n---\n`,
	);
}

function plain(name: string, mcpServers: McpServersBody = {}): AgentBody {
	return { name, profile: { systemPrompt: "", skills: [], mcpServers } };
}

async function createAgent(api: Api, json: AgentBody) {
	const response = await api.bots.$post({ json });
	if (response.status !== 201) {
		throw new Error(`create answered ${response.status}`);
	}
	return (await response.json()).bot;
}

async function readAgent(api: Api, botId: string) {
	const response = await api.bots[":botId"].$get({ param: { botId } });
	if (response.status !== 200) {
		throw new Error(`get answered ${response.status}`);
	}
	return (await response.json()).bot;
}

async function addNote(api: Api, botId: string, json: NoteInput) {
	const response = await api.bots[":botId"].memory.$post({
		param: { botId },
		json,
	});
	if (response.status !== 201) {
		throw new Error(`add note answered ${response.status}`);
	}
	return (await response.json()).note;
}

function sendJson(
	url: URL,
	method: "POST" | "PUT",
	path: string,
	body: unknown,
) {
	return fetch(new URL(path, url), {
		method,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

test("an agent with a system prompt, one skill, and one MCP server reads back as entered after a restart", async () => {
	const dbPath = tempDbPath();
	const first = await serve(dbPath);
	writeSkill(join(first.skillsDir, "tdd"));
	const scout: AgentBody = {
		name: "Scout",
		profile: {
			systemPrompt: "You implement one task in one git worktree.",
			skills: ["tdd"],
			mcpServers: {
				github: {
					type: "stdio",
					command: "npx",
					args: ["-y", "@modelcontextprotocol/server-github"],
					env: { GITHUB_TOKEN: "ghp_example" },
				},
			},
		},
	};

	const created = await createAgent(first.api, scout);
	const expected = { id: created.id, ...scout, soul: "", memory: [] };
	expect(created).toEqual(expected);
	await first.server.stop();

	const { api } = await serve(dbPath);
	expect(await readAgent(api, created.id)).toEqual(expected);
	expect(await (await api.bots.$get()).json()).toEqual({
		bots: [{ id: created.id, name: "Scout" }],
	});
});

test.each<[string, unknown, string, string, McpServersBody]>([
	[
		"an http server with no url",
		{ linear: { type: "http" } },
		"profile.mcpServers.linear.url",
		"is required for an http server",
		{ linear: { type: "http", url: "https://mcp.linear.app/mcp" } },
	],
	[
		"an http server with an empty url",
		{ linear: { type: "http", url: "" } },
		"profile.mcpServers.linear.url",
		"is required for an http server",
		{ linear: { type: "http", url: "https://mcp.linear.app/mcp" } },
	],
	[
		"an http server with an ftp url",
		{ linear: { type: "http", url: "ftp://mcp.linear.app" } },
		"profile.mcpServers.linear.url",
		"must be an http or https URL",
		{ linear: { type: "http", url: "https://mcp.linear.app/mcp" } },
	],
	[
		"a stdio server with no command",
		{ github: { type: "stdio", args: ["-y"] } },
		"profile.mcpServers.github.command",
		"is required for a stdio server",
		{ github: { command: "npx", args: ["-y"] } },
	],
	[
		"an sse server",
		{ legacy: { type: "sse", url: "https://legacy.example/sse" } },
		"profile.mcpServers.legacy.type",
		"must be stdio or http",
		{ legacy: { type: "http", url: "https://legacy.example/mcp" } },
	],
	[
		"a key the entry does not have",
		{ docs: { type: "http", url: "https://docs.example/mcp", timeout: 5000 } },
		"profile.mcpServers.docs",
		'Unrecognized key: "timeout"',
		{ docs: { type: "http", url: "https://docs.example/mcp" } },
	],
	[
		"a server name with a space",
		{ "has space": { command: "npx" } },
		"profile.mcpServers.has space",
		"is not a server name: use a letter, then letters, digits, - or _",
		{ "has-space": { command: "npx" } },
	],
	[
		"an environment variable name with a dash",
		{ github: { command: "npx", env: { "GITHUB-TOKEN": "ghp_example" } } },
		"profile.mcpServers.github.env.GITHUB-TOKEN",
		"is not an environment variable name",
		{ github: { command: "npx", env: { GITHUB_TOKEN: "ghp_example" } } },
	],
])(
	"the API rejects %s with a message at the bad field and stores nothing",
	async (_, bad, path, message, fixed) => {
		const { server, api } = await serve();

		const rejected = await sendJson(server.url, "POST", "/api/bots", {
			name: "Scout",
			profile: { systemPrompt: "", skills: [], mcpServers: bad },
		});
		expect(rejected.status).toBe(400);
		expect(await errorOf(rejected)).toMatchObject({
			code: "invalid_request",
			issues: [{ path, message }],
		});
		expect(await (await api.bots.$get()).json()).toEqual({ bots: [] });

		const control = await createAgent(api, plain("Scout", fixed));
		expect(
			control.profile.mcpServers,
			"the fixed entry saves and reads back as sent",
		).toEqual(fixed);
	},
);

test("the companion rejects an invalid MCP server entry at the bad field and keeps its profile", async () => {
	const { server, api } = await serve();

	const rejected = await sendJson(server.url, "PUT", "/api/companion", {
		profile: {
			systemPrompt: "",
			skills: [],
			mcpServers: { linear: { type: "http" } },
		},
	});
	expect(rejected.status).toBe(400);
	expect(await errorOf(rejected)).toMatchObject({
		code: "invalid_request",
		issues: [
			{
				path: "profile.mcpServers.linear.url",
				message: "is required for an http server",
			},
		],
	});
	expect(await (await api.companion.$get()).json()).toEqual({
		companion: { profile: { systemPrompt: "", skills: [], mcpServers: {} } },
	});
});

test("a memory note written through the API reads back after a restart", async () => {
	const dbPath = tempDbPath();
	const first = await serve(dbPath);
	const bot = await createAgent(first.api, plain("Scout"));
	const body = "# Conventions\n\nUse pnpm. Keep commits small.";

	const note = await addNote(first.api, bot.id, {
		name: "conventions",
		body,
	});
	expect(note).toMatchObject({ name: "conventions", body });
	await first.server.stop();

	const { api } = await serve(dbPath);
	expect((await readAgent(api, bot.id)).memory).toEqual([note]);
});

test("a memory note can be renamed, rewritten, and deleted", async () => {
	const { api } = await serve();
	const bot = await createAgent(api, plain("Scout"));
	const note = await addNote(api, bot.id, { name: "draft", body: "x" });
	const param = { botId: bot.id, noteId: note.id };

	const edit = { name: "conventions", body: "Use pnpm." };
	const edited = await api.bots[":botId"].memory[":noteId"].$put({
		param,
		json: edit,
	});
	expect(edited.status).toBe(200);
	expect((await readAgent(api, bot.id)).memory).toMatchObject([
		{ id: note.id, ...edit },
	]);

	const remove = () => api.bots[":botId"].memory[":noteId"].$delete({ param });
	expect((await remove()).status).toBe(204);
	expect((await readAgent(api, bot.id)).memory).toEqual([]);
	expect((await remove()).status, "a second delete is a no-op").toBe(204);
});

test("the skills library lists each folder with a SKILL.md, symlinked folders included", async () => {
	const { skillsDir, api } = await serve();
	writeSkill(join(skillsDir, "tdd"));
	const elsewhere = join(dirname(skillsDir), "my-skills", "pr");
	writeSkill(elsewhere);
	symlinkSync(elsewhere, join(skillsDir, "pr"));
	mkdirSync(join(skillsDir, "no-skill-md"));
	writeSkill(join(skillsDir, "Not A Ref"));

	expect(await (await api.skills.$get()).json()).toEqual({
		skills: ["pr", "tdd"],
	});
	const bot = await createAgent(api, {
		name: "Scout",
		profile: { systemPrompt: "", skills: ["tdd", "pr"], mcpServers: {} },
	});
	expect(bot.profile.skills).toEqual(["tdd", "pr"]);
});

test.each([
	[["missing"], "profile.skills.0", "skills/missing has no SKILL.md"],
	[["no-skill-md"], "profile.skills.0", "skills/no-skill-md has no SKILL.md"],
	[["tdd", "tdd"], "profile.skills.1", "is already in this profile"],
])(
	"a profile listing %j is a 400 at the skill and stores nothing",
	async (skills, path, message) => {
		const { skillsDir, api } = await serve();
		writeSkill(join(skillsDir, "tdd"));
		mkdirSync(join(skillsDir, "no-skill-md"));
		const profile = { systemPrompt: "", skills, mcpServers: {} };

		for (const rejected of [
			await api.bots.$post({ json: { name: "Scout", profile } }),
			await api.companion.$put({ json: { profile } }),
		]) {
			expect(rejected.status).toBe(400);
			expect(await errorOf(rejected)).toMatchObject({
				code: "invalid_request",
				issues: [{ path, message }],
			});
		}
		expect(await (await api.bots.$get()).json()).toEqual({ bots: [] });
		expect(await (await api.companion.$get()).json()).toEqual({
			companion: { profile: { systemPrompt: "", skills: [], mcpServers: {} } },
		});
	},
);

test("the companion starts empty, keeps a saved profile across a restart, and logs nothing for an unchanged save", async () => {
	const dbPath = tempDbPath();
	const first = await serve(dbPath);
	expect(await (await first.api.companion.$get()).json()).toEqual({
		companion: { profile: { systemPrompt: "", skills: [], mcpServers: {} } },
	});
	writeSkill(join(first.skillsDir, "pick-playbook"));
	const profile = {
		systemPrompt: "You pick a playbook for each task.",
		skills: ["pick-playbook"],
		mcpServers: {
			"companion-api": { type: "stdio" as const, command: "node" },
		},
	};
	expect((await first.api.companion.$put({ json: { profile } })).status).toBe(
		200,
	);
	await first.server.stop();

	const { server, api } = await serve(dbPath);
	expect(await (await api.companion.$get()).json()).toEqual({
		companion: { profile },
	});
	const head = await headSeq(server.url);
	await api.companion.$put({ json: { profile } });
	expect(await headSeq(server.url), "an unchanged save logs nothing").toBe(
		head,
	);
	await api.companion.$put({
		json: { profile: { ...profile, systemPrompt: "Pick carefully." } },
	});
	expect(await readEvents(server.url, { after: head, count: 1 })).toEqual([
		expect.objectContaining({ type: "companion.changed" }),
	]);
});

test("deleting an agent takes its memory with it, and a second delete is a no-op", async () => {
	const { server, api } = await serve();
	const bot = await createAgent(api, plain("Scout"));
	const note = await addNote(api, bot.id, {
		name: "conventions",
		body: "Use pnpm.",
	});
	const param = { botId: bot.id };
	const noteParam = { ...param, noteId: note.id };
	const json = { name: "conventions", body: "Use npm." };
	const head = await headSeq(server.url);

	expect((await api.bots[":botId"].$delete({ param })).status).toBe(204);
	expect((await api.bots[":botId"].$get({ param })).status).toBe(404);
	const noteAnswers = [
		await api.bots[":botId"].memory.$post({ param, json }),
		await api.bots[":botId"].memory[":noteId"].$put({
			param: noteParam,
			json,
		}),
		await api.bots[":botId"].memory[":noteId"].$delete({
			param: noteParam,
		}),
	];
	expect(noteAnswers.map((answer) => answer.status)).toEqual([404, 404, 404]);
	expect(
		(await api.bots[":botId"].$delete({ param })).status,
		"a second delete is a no-op",
	).toBe(204);

	expect(await readEvents(server.url, { after: head, count: 1 })).toEqual([
		expect.objectContaining({ type: "bot.changed", botId: bot.id }),
	]);
	expect(await headSeq(server.url), "only the first delete logged").toBe(
		head + 1,
	);
	expect(await (await api.bots.$get()).json()).toEqual({ bots: [] });
});

test("agent names and an agent's note names are unique ignoring case", async () => {
	const { api } = await serve();
	const scout = await createAgent(api, plain("Scout"));
	const scribe = await createAgent(api, plain("Scribe"));

	const taken = await api.bots.$post({ json: plain("scout") });
	expect(taken.status).toBe(409);
	expect((await errorOf(taken)).message).toContain("Scout");
	const renamed = await api.bots[":botId"].$put({
		param: { botId: scribe.id },
		json: plain("SCOUT"),
	});
	expect(renamed.status).toBe(409);
	expect(await (await api.bots.$get()).json()).toEqual({
		bots: [
			{ id: scout.id, name: "Scout" },
			{ id: scribe.id, name: "Scribe" },
		],
	});

	const note = await addNote(api, scout.id, { name: "conventions", body: "" });
	const repeated = await api.bots[":botId"].memory.$post({
		param: { botId: scout.id },
		json: { name: "Conventions", body: "Again." },
	});
	expect(repeated.status).toBe(409);
	expect((await readAgent(api, scout.id)).memory).toEqual([note]);
});

test("agent names that differ only in non-ASCII case are taken", async () => {
	const { api } = await serve();
	const echo = await createAgent(api, plain("Écho"));

	const taken = await api.bots.$post({ json: plain("écho") });
	expect(taken.status).toBe(409);
	expect((await errorOf(taken)).message).toContain("Écho");
	expect(await (await api.bots.$get()).json()).toEqual({
		bots: [{ id: echo.id, name: "Écho" }],
	});
});

test("the web client sees branded bot ids and the 400 body", () => {
	type Create = Awaited<ReturnType<Api["bots"]["$post"]>>;
	type BodyAt<S extends number> = Awaited<
		ReturnType<Extract<Create, { status: S }>["json"]>
	>;
	expectTypeOf<BodyAt<201>["bot"]["id"]>().toEqualTypeOf<BotId>();
	expectTypeOf<BodyAt<400>>().toEqualTypeOf<ApiErrorBody>();
});

// Minimal 1x1 transparent PNG.
const samplePng = Buffer.from(
	"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
	"hex",
);

test("a bot stores soul, optional home project, and avatar image with validation and deletion", async () => {
	const dbPath = tempDbPath();
	const github = await startGitHubStub({
		"acme/api": { defaultBranch: "main" },
	});
	onTestFinished(() => github.close());
	const firstServer = await startFresh(dbPath, { github: github.config });
	const first = {
		server: firstServer,
		api: hc<AppType>(firstServer.url.href).api,
	};
	const projectRes = await first.api.projects.$post({
		json: { name: "Checkout", repos: ["acme/api"] },
	});
	expect(projectRes.status).toBe(201);
	if (projectRes.status !== 201) return;
	const project = (await projectRes.json()).project;

	const created = await createAgent(first.api, {
		name: "Atlas",
		soul: "# Persona\n\nCalm, direct, and curious.",
		homeProjectId: project.id,
		profile: {
			systemPrompt: "Verify changes with tests.",
			skills: [],
			mcpServers: {},
		},
	});
	expect(created.soul).toBe("# Persona\n\nCalm, direct, and curious.");
	expect(created.homeProjectId).toBe(project.id);
	expect(created.avatarUrl).toBeUndefined();

	// Missing avatar returns 404.
	const missingAvatar = await fetch(
		new URL(`/api/bots/${created.id}/avatar`, first.server.url),
	);
	expect(missingAvatar.status).toBe(404);

	// Reject non-image SVG payload.
	const badForm = new FormData();
	badForm.set(
		"avatar",
		new File(["<svg></svg>"], "evil.svg", { type: "image/svg+xml" }),
	);
	const rejectedSvg = await fetch(
		new URL(`/api/bots/${created.id}/avatar`, first.server.url),
		{ method: "POST", body: badForm },
	);
	expect(rejectedSvg.status).toBe(400);

	// Reject oversized payload (> 2 MiB).
	const huge = Buffer.concat([samplePng, Buffer.alloc(2 * 1024 * 1024 + 10)]);
	const rejectedBig = await fetch(
		new URL(`/api/bots/${created.id}/avatar`, first.server.url),
		{ method: "POST", headers: { "content-type": "image/png" }, body: huge },
	);
	expect(rejectedBig.status).toBe(400);

	// Upload a valid PNG via multipart FormData.
	const form = new FormData();
	form.set("avatar", new File([samplePng], "atlas.png", { type: "image/png" }));
	const uploaded = await fetch(
		new URL(`/api/bots/${created.id}/avatar`, first.server.url),
		{ method: "POST", body: form },
	);
	expect(uploaded.status).toBe(200);
	const uploadedBody = (await uploaded.json()) as {
		bot: { avatarUrl?: string };
	};
	expect(uploadedBody.bot.avatarUrl).toMatch(
		new RegExp(`^/api/bots/${created.id}/avatar\\?v=`),
	);

	// Fetch avatar back and verify bytes and headers across a server restart.
	await first.server.stop();
	const secondServer = await startFresh(dbPath, { github: github.config });
	const second = {
		server: secondServer,
		api: hc<AppType>(secondServer.url.href).api,
	};
	const reread = await readAgent(second.api, created.id);
	expect(reread.soul).toBe("# Persona\n\nCalm, direct, and curious.");
	expect(reread.homeProjectId).toBe(project.id);
	expect(reread.avatarUrl).toBe(uploadedBody.bot.avatarUrl);

	const fetched = await fetch(
		new URL(reread.avatarUrl as string, second.server.url),
	);
	expect(fetched.status).toBe(200);
	expect(fetched.headers.get("content-type")).toBe("image/png");
	expect(fetched.headers.get("x-content-type-options")).toBe("nosniff");
	expect(Buffer.from(await fetched.arrayBuffer())).toEqual(samplePng);

	// Delete avatar clears avatarUrl and returns 404 on next fetch.
	const removed = await second.api.bots[":botId"].avatar.$delete({
		param: { botId: created.id },
	});
	expect(removed.status).toBe(200);
	if (removed.status === 200) {
		expect((await removed.json()).bot.avatarUrl).toBeUndefined();
	}
	const afterDelete = await fetch(
		new URL(`/api/bots/${created.id}/avatar`, second.server.url),
	);
	expect(afterDelete.status).toBe(404);
});
