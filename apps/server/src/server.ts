import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "./app.ts";
import { createBroadcast } from "./broadcast.ts";
import { type Database, openDatabase } from "./db.ts";
import { createBoards } from "./modules/boards/store.ts";
import { createAvatarStore } from "./modules/bots/avatars.ts";
import { createSkillsLibrary } from "./modules/bots/skills.ts";
import { createBots } from "./modules/bots/store.ts";
import { createChats } from "./modules/chat/store.ts";
import { companionTools } from "./modules/companion/tools.ts";
import {
	createFactories,
	defaultSyncEveryMs,
} from "./modules/factories/store.ts";
import { createPermissions } from "./modules/permissions/store.ts";
import { createPlaybooks } from "./modules/playbooks/store.ts";
import { createGitHub, type GitHubConfig } from "./modules/projects/github.ts";
import { createLocalRepos } from "./modules/projects/local.ts";
import { createProjects } from "./modules/projects/store.ts";
import { createPullRequests } from "./modules/pull-requests/store.ts";
import { createQuestions } from "./modules/questions/store.ts";
import { createRuntime, type RuntimeConfig } from "./modules/runs/runtime.ts";
import { createRuns } from "./modules/runs/store.ts";
import {
	createModelService,
	createSettings,
} from "./modules/settings/store.ts";
import { createWorkflows } from "./modules/workflows/store.ts";

export interface Config {
	/** Port on 127.0.0.1. 0 asks the OS for a free one. */
	readonly port: number;
	readonly dbPath: string;
	/** The skills library folder. `start` creates it. */
	readonly skillsDir: string;
	/** Where runs keep Honey Potter's clones, their worktrees, and their scratch folders. `start` creates it. */
	readonly workspaceDir: string;
	readonly github: GitHubConfig;
	readonly runtime: RuntimeConfig;
	/** The timed sync's period. Ten minutes unless set. */
	readonly syncEveryMs?: number;
	/** How long a curator pass may run. Five minutes unless set. */
	readonly curatorPassMs?: number;
	readonly now?: () => Date;
}

export interface RunningServer {
	readonly url: URL;
	readonly db: Database;
	/** Ends open streams, waits up to a second for them to flush, closes every connection, stops every live run, then closes the database. Every call returns the first call's promise. */
	stop(): Promise<void>;
}

/** Listens on loopback only, commits `server.started`, fails the runs that a previous process left running, then starts pickup and the pull requests of finished factory runs. A failed start writes nothing and leaves nothing open. */
export async function start(config: Config): Promise<RunningServer> {
	mkdirSync(dirname(config.dbPath), { recursive: true });
	mkdirSync(config.skillsDir, { recursive: true });
	mkdirSync(config.workspaceDir, { recursive: true });
	const broadcast = createBroadcast();
	const db = openDatabase(config.dbPath, broadcast);
	const workflows = createWorkflows({ db });
	const playbooks = createPlaybooks({ db });
	const settings = createSettings({ db });
	const github = createGitHub(config.github);
	const projects = createProjects({
		db,
		github,
		local: createLocalRepos({ serverUrl: config.github.serverUrl }),
		workspaceDir: config.workspaceDir,
		settings,
	});
	const boards = createBoards({ db, projects, github });
	const library = createSkillsLibrary(config.skillsDir);
	const avatars = createAvatarStore(join(dirname(config.dbPath), "avatars"));
	const bots = createBots({ db, library, avatars });
	const hiddenDirs = [
		dirname(config.dbPath),
		config.skillsDir,
		config.workspaceDir,
		checkoutDir,
	].map((dir) => resolve(dir));
	const questions = createQuestions({ db });
	const permissions = createPermissions({ db, bots, questions });
	const runtime = createRuntime(config.runtime, {
		skillsDir: config.skillsDir,
		hiddenDirs,
	});
	const models = createModelService({ runtime });
	const runs = createRuns({
		db,
		projects,
		bots,
		boards,
		permissions,
		questions,
		workspaceDir: config.workspaceDir,
		serverUrl: config.github.serverUrl,
		hiddenDirs,
		runtimeConfig: config.runtime,
		runtime,
		settings,
		...(config.now === undefined ? {} : { now: config.now }),
	});
	const chats = createChats({
		db,
		projects,
		bots,
		boards,
		permissions,
		questions,
		workspaceDir: config.workspaceDir,
		runtime,
		settings,
	});
	permissions.attach({
		carryOn: (owner) =>
			owner.kind === "chat"
				? chats.carryOn(owner.chatId)
				: runs.carryOn(owner.runId),
		stop: (owner) => {
			if (owner.kind === "chat") chats.stop(owner.chatId);
			else runs.cancel(owner.runId);
		},
	});
	const pullRequests = createPullRequests({
		db,
		runs,
		boards,
		github,
		workspaceDir: config.workspaceDir,
		readEveryMs: config.syncEveryMs ?? defaultSyncEveryMs,
	});
	const factories = createFactories({
		db,
		boards,
		projects,
		runs,
		permissions,
		questions,
		pullRequests,
		bots,
		runtime,
		settings,
		workspaceDir: config.workspaceDir,
		...(config.syncEveryMs === undefined
			? {}
			: { syncEveryMs: config.syncEveryMs }),
		...(config.curatorPassMs === undefined
			? {}
			: { curatorPassMs: config.curatorPassMs }),
		...(config.now === undefined ? {} : { now: config.now }),
	});
	chats.attachCompanionTools((context) =>
		companionTools(
			{
				db,
				projects,
				boards,
				factories,
				runs,
				playbooks,
				workflows,
				bots,
				settings,
			},
			context,
		),
	);
	const handle = getRequestListener(
		createApp(
			db,
			projects,
			bots,
			library,
			runs,
			chats,
			boards,
			permissions,
			questions,
			factories,
			pullRequests,
			workflows,
			playbooks,
			settings,
			models,
		).fetch,
	);
	const responses = new Set<ServerResponse>();
	const http = createServer((req, res) => {
		responses.add(res);
		res.once("close", () => responses.delete(res));
		void handle(req, res);
	});
	let port: number;
	try {
		port = await listen(http, config.port);
		db.commit(() => ({
			value: undefined,
			events: [{ type: "server.started" }],
		}));
		runs.recover();
		chats.recover();
		factories.start();
		pullRequests.start();
	} catch (error) {
		http.close();
		db.close();
		throw error;
	}

	let stopping: Promise<void> | undefined;
	const stop = async () => {
		const closed = new Promise<void>((resolve, reject) =>
			http.close((error) => (error ? reject(error) : resolve())),
		);
		broadcast.close();
		// Let the ended streams flush before dropping sockets. The Vite proxy
		// holds a dropped upstream open, so a browser would never see the end.
		// A client that stops reading never flushes, so the wait has a limit.
		await Promise.race([
			Promise.all([...responses].map((res) => once(res, "close"))),
			delay(flushLimitMs, undefined, { ref: false }),
		]);
		// An ended SSE response still leaves its keep-alive socket holding close() open.
		http.closeAllConnections();
		await closed;
		await Promise.all([factories.close(), pullRequests.close()]);
		await Promise.all([runs.close(), chats.close(), boards.close()]);
		db.close();
	};
	return {
		url: new URL(`http://127.0.0.1:${port}/`),
		db,
		stop: () => {
			stopping ??= stop();
			return stopping;
		},
	};
}

const flushLimitMs = 1000;

/** The Honey Potter checkout this server runs from. It can hold a `.env` file with tokens. */
const checkoutDir = fileURLToPath(new URL("../../..", import.meta.url));

function listen(http: Server, port: number): Promise<number> {
	return new Promise((resolve, reject) => {
		http.once("error", reject);
		http.listen(port, "127.0.0.1", () => {
			http.off("error", reject);
			const address = http.address();
			if (address === null || typeof address === "string") {
				reject(new Error(`unexpected server address ${address}`));
			} else {
				resolve(address.port);
			}
		});
	});
}
