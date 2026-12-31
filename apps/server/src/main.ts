import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { loadGitHubToken } from "./modules/projects/github.ts";
import { hasClaudeCredential } from "./modules/runs/claude.ts";
import { RuntimeConfig } from "./modules/runs/runtime.ts";
import { start } from "./server.ts";

const pickEnv = (primary: string, legacy: string): string | undefined => {
	const value = process.env[primary];
	if (value !== undefined && value !== "") return value;
	const fallback = process.env[legacy];
	return fallback !== undefined && fallback !== "" ? fallback : undefined;
};

const Env = z.object({
	// Not 0, because the Vite proxy reads this port and cannot follow an ephemeral one.
	port: z.coerce.number().int().min(1).max(65535),
	dbPath: z
		.string()
		.min(1)
		.default(fileURLToPath(new URL("../.data/honeypot.db", import.meta.url))),
	skillsDir: z.string().min(1).optional(),
	workspaceDir: z.string().min(1).optional(),
	runtime: z.string().default("claude"),
	claudePath: z.string().min(1).optional(),
	stubGateDir: z.string().min(1).optional(),
	syncEveryMs: z.coerce.number().int().min(1000).optional(),
	githubApiUrl: z.url().default("https://api.github.com"),
	githubServerUrl: z.url().default("https://github.com"),
});

const env = Env.safeParse({
	port: pickEnv("HONEY_POTTER_PORT", "HONEYPOT_PORT"),
	dbPath: pickEnv("HONEY_POTTER_DB_PATH", "HONEYPOT_DB_PATH"),
	skillsDir: pickEnv("HONEY_POTTER_SKILLS_DIR", "HONEYPOT_SKILLS_DIR"),
	workspaceDir: pickEnv("HONEY_POTTER_WORKSPACE_DIR", "HONEYPOT_WORKSPACE_DIR"),
	runtime: pickEnv("HONEY_POTTER_RUNTIME", "HONEYPOT_RUNTIME"),
	claudePath: pickEnv("HONEY_POTTER_CLAUDE_PATH", "HONEYPOT_CLAUDE_PATH"),
	stubGateDir: pickEnv("HONEY_POTTER_STUB_GATE_DIR", "HONEYPOT_STUB_GATE_DIR"),
	syncEveryMs: pickEnv("HONEY_POTTER_SYNC_EVERY_MS", "HONEYPOT_SYNC_EVERY_MS"),
	githubApiUrl: process.env.GITHUB_API_URL,
	githubServerUrl: process.env.GITHUB_SERVER_URL,
});
if (!env.success) throw new Error(z.prettifyError(env.error));
const gateDir = env.data.stubGateDir;
const executablePath = env.data.claudePath;
const runtime = RuntimeConfig.safeParse({
	kind: env.data.runtime,
	...(gateDir === undefined ? {} : { gateDir }),
	...(env.data.runtime === "claude" && executablePath !== undefined
		? { executablePath }
		: {}),
});
if (!runtime.success) {
	throw new Error(
		`HONEY_POTTER_RUNTIME and HONEY_POTTER_STUB_GATE_DIR: ${z.prettifyError(runtime.error)}`,
	);
}
if (runtime.data.kind === "claude" && !hasClaudeCredential(process.env)) {
	console.warn(
		"no ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN: runs and chats use this machine's Claude Code login and its config folder, and fail when it is not signed in. Sign in with `claude`, set one of the variables, or set HONEY_POTTER_RUNTIME=stub.",
	);
}

const token = await loadGitHubToken(process.env);
if (token === undefined) {
	console.warn(
		"no GitHub token: set GITHUB_TOKEN or run gh auth login. Repo checks will fail.",
	);
}
const server = await start({
	port: env.data.port,
	dbPath: env.data.dbPath,
	skillsDir: env.data.skillsDir ?? join(dirname(env.data.dbPath), "skills"),
	workspaceDir:
		env.data.workspaceDir ?? join(dirname(env.data.dbPath), "workspace"),
	github: {
		apiUrl: new URL(env.data.githubApiUrl),
		serverUrl: new URL(env.data.githubServerUrl),
		token,
		reloadToken: () => loadGitHubToken(process.env),
	},
	runtime: runtime.data,
	...(env.data.syncEveryMs === undefined
		? {}
		: { syncEveryMs: env.data.syncEveryMs }),
});
console.log(`honey-potter server listening on ${server.url.href}`);
let shuttingDown = false;
const shutdown = () => {
	if (shuttingDown) return;
	shuttingDown = true;
	void server.stop().then(() => process.exit(0));
};
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, shutdown);
}
if (
	pickEnv("HONEY_POTTER_EXIT_ON_STDIN_EOF", "HONEYPOT_EXIT_ON_STDIN_EOF") ===
	"1"
) {
	process.stdin.resume();
	process.stdin.once("end", shutdown);
	process.stdin.once("close", shutdown);
}
