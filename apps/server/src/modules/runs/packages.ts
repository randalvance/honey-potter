import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import {
	chmod,
	mkdir,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { git } from "../../git.ts";
import { splitCommand } from "../permissions/model.ts";
import type { RepoRef } from "../projects/model.ts";
import { real } from "./access.ts";
import type { PackageManager } from "./model.ts";
import { isDisallowedHostLiteral } from "./registry-proxy.ts";
import { clonePath } from "./worktrees.ts";

const execFileAsync = promisify(execFile);

export const MIN_RELEASE_AGE_DAYS = 7;
export const MIN_RELEASE_AGE_MINUTES = MIN_RELEASE_AGE_DAYS * 24 * 60;
export const DEFAULT_REGISTRY = "registry.npmjs.org";

/**
 * Sentinel for `npm_config_min_release_age_exclude`: npm ignores an empty env value
 * and falls back to project `.npmrc`, whereas a non-matching sentinel overrides it.
 */
const NPM_EXCLUDE_SENTINEL = "__honey_potter_no_release_age_exclude__";

export interface PackageManagerSupport {
	readonly npm:
		| {
				readonly supported: true;
				readonly bin: string;
				readonly mode: "min-release-age" | "before";
		  }
		| {
				readonly supported: false;
				readonly bin?: string;
				readonly reason: string;
		  };
	readonly pnpm:
		| {
				readonly supported: true;
				readonly bin: string;
		  }
		| {
				readonly supported: false;
				readonly bin?: string;
				readonly reason: string;
		  };
}

export interface RunPackageConfig {
	readonly runsCanInstallPackages: boolean;
	readonly allowNpmInstallScripts: boolean;
	readonly allowedRegistries: readonly string[];
}

export interface PreparedRunPackages {
	readonly rootDir: string;
	readonly binDir: string;
	readonly npmrcPath: string;
	readonly readPaths: readonly string[];
	readonly writePaths: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	readonly allowedRegistries: readonly string[];
	readonly support: PackageManagerSupport;
}

export interface DetectedInstall {
	readonly manager: PackageManager;
	readonly command: string;
}

/** Parses registry authorities (`host` or `host:port`) from `.npmrc` content. */
export function parseNpmrcRegistries(
	content: string,
	options?: { readonly allowLoopback?: boolean },
): string[] {
	const results: string[] = [];
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
		const eq = line.indexOf("=");
		if (eq === -1) continue;
		const key = line.slice(0, eq).trim();
		if (key !== "registry" && !/^@[^/\s:]+:registry$/i.test(key)) continue;
		let value = line.slice(eq + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1).trim();
		}
		if (value === "" || value.includes("${")) continue;
		const authority = normalizeRegistryUrl(value, options);
		if (authority !== undefined && !results.includes(authority)) {
			results.push(authority);
		}
	}
	return results;
}

/** Parses registry authorities from `pnpm-workspace.yaml` content (simple scalar `registry:` keys). */
export function parsePnpmWorkspaceRegistries(
	content: string,
	options?: { readonly allowLoopback?: boolean },
): string[] {
	const results: string[] = [];
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line === "" || line.startsWith("#")) continue;
		const match =
			/^(?:registry|['"]?@[^/\s:'"]+:registry['"]?)\s*:\s*(.+)$/.exec(line);
		if (!match?.[1]) continue;
		let value = match[1].replace(/\s+#.*$/, "").trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1).trim();
		}
		if (value === "" || value.includes("${")) continue;
		const authority = normalizeRegistryUrl(value, options);
		if (authority !== undefined && !results.includes(authority)) {
			results.push(authority);
		}
	}
	return results;
}

export function normalizeRegistryUrl(
	raw: string,
	options?: { readonly allowLoopback?: boolean },
): string | undefined {
	const parsed = URL.parse(raw);
	if (
		!parsed ||
		(parsed.protocol !== "https:" && parsed.protocol !== "http:")
	) {
		return undefined;
	}
	const host = parsed.hostname.toLowerCase();
	if (host === "") return undefined;
	if (!options?.allowLoopback && isDisallowedHostLiteral(host)) {
		return undefined;
	}
	const isDefaultPort =
		parsed.port === "" ||
		(parsed.protocol === "https:" && parsed.port === "443") ||
		(parsed.protocol === "http:" && parsed.port === "80");
	return isDefaultPort ? host : `${host}:${parsed.port}`;
}

export function mergeAllowedRegistries(extra: readonly string[]): string[] {
	const out: string[] = [DEFAULT_REGISTRY];
	for (const entry of extra) {
		const lower = entry.toLowerCase();
		if (!out.includes(lower)) out.push(lower);
	}
	return out;
}

/** Detects a default setup command from top-level lockfiles. */
export function detectSetupCommandFromFiles(
	fileNames: readonly string[],
): string | null {
	const set = new Set(fileNames);
	if (set.has("pnpm-lock.yaml")) return "pnpm install --frozen-lockfile";
	if (set.has("package-lock.json") || set.has("npm-shrinkwrap.json")) {
		return "npm ci";
	}
	return null;
}

export function resolveSetupCommand(
	configured: string | null,
	detected: string | null,
): string | null {
	if (configured === null) return detected;
	const trimmed = configured.trim();
	return trimmed === "" ? null : trimmed;
}

/** Inspects a checked-out directory (worktree or local repo) for registries and lockfile setup command. */
export async function inspectDirectoryPackages(
	dir: string,
	options?: { readonly allowLoopback?: boolean },
): Promise<{
	readonly allowedRegistries: string[];
	readonly detectedSetupCommand: string | null;
}> {
	const [entries, npmrc, pnpmWorkspace] = await Promise.all([
		readdir(dir).catch(() => [] as string[]),
		readFile(join(dir, ".npmrc"), "utf8").catch(() => ""),
		readFile(join(dir, "pnpm-workspace.yaml"), "utf8").catch(() => ""),
	]);
	const extra = [
		...parseNpmrcRegistries(npmrc, options),
		...parsePnpmWorkspaceRegistries(pnpmWorkspace, options),
	];
	return {
		allowedRegistries: mergeAllowedRegistries(extra),
		detectedSetupCommand: detectSetupCommandFromFiles(entries),
	};
}

/** Inspects a project's repos (local folders directly, GitHub repos from their bare clone when present). */
export async function inspectProjectRunLimits(
	repos: readonly RepoRef[],
	workspaceDir: string,
): Promise<{
	readonly allowedRegistries: string[];
	readonly detectedSetupCommand: string | null;
}> {
	const extraRegistries: string[] = [];
	let detectedSetupCommand: string | null = null;
	for (const repo of repos) {
		if (repo.kind === "local") {
			const info = await inspectDirectoryPackages(repo.path);
			extraRegistries.push(...info.allowedRegistries);
			detectedSetupCommand ??= info.detectedSetupCommand;
		} else {
			const bare = clonePath(workspaceDir, repo);
			const ref = `refs/remotes/origin/${repo.defaultBranch}`;
			const files = await git(bare, ["ls-tree", "--name-only", ref])
				.then((out) => out.split("\n").filter(Boolean))
				.catch(() => [] as string[]);
			if (files.length === 0) continue;
			detectedSetupCommand ??= detectSetupCommandFromFiles(files);
			if (files.includes(".npmrc")) {
				const content = await git(bare, ["show", `${ref}:.npmrc`]).catch(
					() => "",
				);
				extraRegistries.push(...parseNpmrcRegistries(content));
			}
			if (files.includes("pnpm-workspace.yaml")) {
				const content = await git(bare, [
					"show",
					`${ref}:pnpm-workspace.yaml`,
				]).catch(() => "");
				extraRegistries.push(...parsePnpmWorkspaceRegistries(content));
			}
		}
	}
	return {
		allowedRegistries: mergeAllowedRegistries(extraRegistries),
		detectedSetupCommand,
	};
}

/** Finds the executable for `name` on `pathEnv`, skipping `excludeDir`. */
export function findOnPath(
	name: string,
	pathEnv: string,
	excludeDir?: string,
): string | undefined {
	for (const dir of pathEnv.split(delimiter)) {
		if (!dir || (excludeDir !== undefined && dir === excludeDir)) continue;
		const candidate = join(dir, name);
		try {
			accessSync(candidate, fsConstants.X_OK);
			return candidate;
		} catch {
			// Continue searching PATH.
		}
	}
	return undefined;
}

function parseSemver(version: string): [number, number, number] | undefined {
	const match = /(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
	if (!match) return undefined;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function semverAtLeast(
	actual: [number, number, number],
	minimum: [number, number, number],
): boolean {
	if (actual[0] !== minimum[0]) return actual[0] > minimum[0];
	if (actual[1] !== minimum[1]) return actual[1] > minimum[1];
	return actual[2] >= minimum[2];
}

const supportCacheSymbol = Symbol.for(
	"honey-potter.packageManagerSupportCache",
);

function getSupportCache(): Map<string, PackageManagerSupport> {
	const host = globalThis as Record<
		symbol,
		Map<string, PackageManagerSupport> | undefined
	>;
	host[supportCacheSymbol] ??= new Map();
	return host[supportCacheSymbol];
}

/**
 * Probes installed `npm` and `pnpm` binaries to confirm they can enforce the 7-day minimum package age.
 * Results are cached per resolved binary path tuple unless `fresh` is set.
 */
export async function probePackageManagers(options?: {
	readonly npmBin?: string;
	readonly pnpmBin?: string;
	readonly pathEnv?: string;
	readonly fresh?: boolean;
}): Promise<PackageManagerSupport> {
	const pathEnv = options?.pathEnv ?? process.env.PATH ?? "";
	const npmBin = options?.npmBin ?? findOnPath("npm", pathEnv);
	const pnpmBin = options?.pnpmBin ?? findOnPath("pnpm", pathEnv);
	const key = `${npmBin ?? ""}|${pnpmBin ?? ""}`;
	const cache = getSupportCache();
	const cached = options?.fresh ? undefined : cache.get(key);
	if (cached !== undefined) return cached;
	const [npm, pnpm] = await Promise.all([probeNpm(npmBin), probePnpm(pnpmBin)]);
	const value: PackageManagerSupport = { npm, pnpm };
	if (!options?.fresh) cache.set(key, value);
	return value;
}

async function probeNpm(
	bin: string | undefined,
): Promise<PackageManagerSupport["npm"]> {
	if (!bin) {
		return {
			supported: false,
			reason: "npm is not installed on PATH.",
		};
	}
	const baseEnv: NodeJS.ProcessEnv = {
		PATH: process.env.PATH ?? "",
		HOME: process.env.HOME ?? "",
		npm_config_userconfig: "/dev/null",
	};
	try {
		const { stdout, stderr } = await execFileAsync(
			bin,
			["config", "get", "min-release-age"],
			{
				cwd: tmpdir(),
				env: {
					...baseEnv,
					npm_config_min_release_age: String(MIN_RELEASE_AGE_DAYS),
				},
				timeout: 10_000,
			},
		);
		if (
			stdout.trim() === String(MIN_RELEASE_AGE_DAYS) &&
			!/unknown (?:env )?config/i.test(stderr)
		) {
			return { supported: true, bin, mode: "min-release-age" };
		}
	} catch {
		// Fall through to check `before`.
	}
	try {
		const probeDate = new Date(
			Date.now() - MIN_RELEASE_AGE_DAYS * 86_400_000,
		).toISOString();
		const { stdout, stderr } = await execFileAsync(
			bin,
			["config", "get", "before"],
			{
				cwd: tmpdir(),
				env: { ...baseEnv, npm_config_before: probeDate },
				timeout: 10_000,
			},
		);
		if (
			stdout.trim() !== "" &&
			stdout.trim() !== "null" &&
			stdout.trim() !== "undefined" &&
			!/unknown (?:env )?config/i.test(stderr)
		) {
			return { supported: true, bin, mode: "before" };
		}
	} catch {
		// Fall through to unsupported.
	}
	return {
		supported: false,
		bin,
		reason:
			"Installed npm does not support min-release-age or before, so Honey Potter cannot enforce the 7-day minimum package age.",
	};
}

async function probePnpm(
	bin: string | undefined,
): Promise<PackageManagerSupport["pnpm"]> {
	if (!bin) {
		return {
			supported: false,
			reason: "pnpm is not installed on PATH.",
		};
	}
	const baseEnv: NodeJS.ProcessEnv = {
		PATH: process.env.PATH ?? "",
		HOME: process.env.HOME ?? "",
		npm_config_userconfig: "/dev/null",
	};
	try {
		const { stdout: versionOut } = await execFileAsync(bin, ["--version"], {
			env: baseEnv,
			timeout: 10_000,
		});
		const parsed = parseSemver(versionOut);
		// pnpm added `minimumReleaseAge` in 10.16.0; older versions accept unknown `--config.*` keys silently.
		if (!parsed || !semverAtLeast(parsed, [10, 16, 0])) {
			return {
				supported: false,
				bin,
				reason: `Installed pnpm (${versionOut.trim() || "unknown"}) is older than 10.16.0 and cannot enforce the 7-day minimum package age.`,
			};
		}
		const { stdout } = await execFileAsync(
			bin,
			[
				`--config.minimum-release-age=${MIN_RELEASE_AGE_MINUTES}`,
				"config",
				"get",
				"minimum-release-age",
			],
			{ env: baseEnv, timeout: 10_000 },
		);
		if (stdout.trim() === String(MIN_RELEASE_AGE_MINUTES)) {
			return { supported: true, bin };
		}
	} catch {
		// Fall through to unsupported.
	}
	return {
		supported: false,
		bin,
		reason:
			"Installed pnpm could not verify minimum-release-age enforcement, so Honey Potter refused installs.",
	};
}

/**
 * Prepares the run-scoped read-only `bin/` shims, run-scoped `npmrc`, and writable cache/store dirs
 * inside `scratch/packages`. Never modifies user global config or the project's committed files.
 */
export async function prepareRunPackages(options: {
	readonly scratch: string;
	readonly config: RunPackageConfig;
	readonly now?: Date;
	readonly support?: PackageManagerSupport;
	readonly pathEnv?: string;
}): Promise<PreparedRunPackages> {
	const pathEnv = options.pathEnv ?? process.env.PATH ?? "";
	const support = options.support ?? (await probePackageManagers({ pathEnv }));
	const rootDir = join(options.scratch, "packages");
	const binDir = join(rootDir, "bin");
	const npmrcPath = join(rootDir, "npmrc");
	const npmCache = join(rootDir, "npm-cache");
	const pnpmStore = join(rootDir, "pnpm-store");
	const xdgCache = join(rootDir, "xdg-cache");
	const xdgConfig = join(rootDir, "xdg-config");
	const xdgData = join(rootDir, "xdg-data");
	const xdgState = join(rootDir, "xdg-state");
	const corepackHome = join(rootDir, "corepack");

	// Reset read-only dirs if a resumed run re-prepares them.
	await chmod(binDir, 0o755).catch(() => {});
	await rm(binDir, { recursive: true, force: true }).catch(() => {});
	await rm(npmrcPath, { force: true }).catch(() => {});

	const writePaths = [
		npmCache,
		pnpmStore,
		xdgCache,
		xdgConfig,
		xdgData,
		xdgState,
		corepackHome,
	];
	await Promise.all([
		mkdir(binDir, { recursive: true }),
		...writePaths.map((dir) => mkdir(dir, { recursive: true })),
	]);

	const now = options.now ?? new Date();
	const cutoffIso = new Date(
		now.getTime() - MIN_RELEASE_AGE_DAYS * 86_400_000,
	).toISOString();

	const npmrcLines = [`before=${cutoffIso}`, `cache=${npmCache}`];
	if (support.npm.supported && support.npm.mode === "min-release-age") {
		npmrcLines.unshift(`min-release-age=${MIN_RELEASE_AGE_DAYS}`);
	}
	await writeFile(npmrcPath, `${npmrcLines.join("\n")}\n`, { mode: 0o444 });
	await chmod(npmrcPath, 0o444);

	const shims: Record<string, string> = {
		npm: buildNpmShim({
			support: support.npm,
			runsCanInstallPackages: options.config.runsCanInstallPackages,
			allowNpmInstallScripts: options.config.allowNpmInstallScripts,
			cutoffIso,
			npmrcPath,
			npmCache,
		}),
		npx: buildNpxShim({
			npmSupport: support.npm,
			npxBin: findOnPath("npx", pathEnv, binDir),
			runsCanInstallPackages: options.config.runsCanInstallPackages,
			allowNpmInstallScripts: options.config.allowNpmInstallScripts,
			cutoffIso,
			npmrcPath,
			npmCache,
		}),
		pnpm: buildPnpmShim({
			support: support.pnpm,
			runsCanInstallPackages: options.config.runsCanInstallPackages,
			npmrcPath,
			pnpmStore,
		}),
		pnpx: buildPnpxShim({
			pnpmSupport: support.pnpm,
			runsCanInstallPackages: options.config.runsCanInstallPackages,
			npmrcPath,
			pnpmStore,
		}),
		yarn: buildUnsupportedManagerShim(
			"yarn",
			findOnPath("yarn", pathEnv, binDir),
		),
		bun: buildUnsupportedManagerShim("bun", findOnPath("bun", pathEnv, binDir)),
		corepack: buildCorepackShim(),
	};

	await Promise.all(
		Object.entries(shims).map(async ([name, content]) => {
			const file = join(binDir, name);
			await writeFile(file, content, { mode: 0o555 });
			await chmod(file, 0o555);
		}),
	);

	const filteredPath = pathEnv
		.split(delimiter)
		.filter((entry) => entry !== "" && entry !== binDir)
		.join(delimiter);

	const env: Record<string, string> = {
		PATH: `${binDir}${delimiter}${filteredPath}`,
		npm_config_userconfig: npmrcPath,
		npm_config_globalconfig: "/dev/null",
		npm_config_cache: npmCache,
		npm_config_before: cutoffIso,
		pnpm_config_store_dir: pnpmStore,
		PNPM_HOME: pnpmStore,
		COREPACK_HOME: corepackHome,
		XDG_CACHE_HOME: xdgCache,
		XDG_CONFIG_HOME: xdgConfig,
		XDG_DATA_HOME: xdgData,
		XDG_STATE_HOME: xdgState,
		// Prevent packages such as Playwright from trying to download browsers outside registries.
		PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
		PUPPETEER_SKIP_DOWNLOAD: "1",
		CYPRESS_INSTALL_BINARY: "0",
	};
	if (support.npm.supported && support.npm.mode === "min-release-age") {
		env.npm_config_min_release_age = String(MIN_RELEASE_AGE_DAYS);
		env.npm_config_min_release_age_exclude = NPM_EXCLUDE_SENTINEL;
	}

	const toolchainReadPaths = runtimeToolchainReadPaths([
		process.execPath,
		support.npm.bin,
		support.pnpm.bin,
	]);

	return {
		rootDir,
		binDir,
		npmrcPath,
		readPaths: [binDir, npmrcPath, ...toolchainReadPaths],
		writePaths,
		env,
		allowedRegistries: [...options.config.allowedRegistries],
		support,
	};
}

/**
 * Read-only install prefixes for node/npm/pnpm when they live inside the user's home folder
 * (such as `~/.nvm/versions/node/vX.Y.Z`), so sandboxed commands can execute them without opening `~`.
 */
export function runtimeToolchainReadPaths(
	binaries: readonly (string | undefined)[],
): string[] {
	const roots = new Set<string>();
	for (const bin of binaries) {
		if (!bin) continue;
		const resolved = real(bin);
		const parent = dirname(resolved);
		// Standard `<prefix>/bin/<tool>` layout: allow the `<prefix>` root read-only.
		const prefix = parent.endsWith("/bin") ? dirname(parent) : parent;
		roots.add(prefix);
		const origParent = dirname(bin);
		if (origParent !== parent) roots.add(origParent);
	}
	return [...roots];
}

function shQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function buildNpmShim(params: {
	readonly support: PackageManagerSupport["npm"];
	readonly runsCanInstallPackages: boolean;
	readonly allowNpmInstallScripts: boolean;
	readonly cutoffIso: string;
	readonly npmrcPath: string;
	readonly npmCache: string;
}): string {
	const realBin = params.support.bin ? shQuote(params.support.bin) : "";
	const rejectFlagLines = [
		"--min-release-age|--min-release-age=*|--before|--before=*|--min-release-age-exclude|--min-release-age-exclude=*)",
		`  echo "Honey Potter refused npm: the 7-day minimum package age cannot be overridden." >&2`,
		"  exit 1 ;;",
		...(params.allowNpmInstallScripts
			? []
			: [
					"--ignore-scripts=false|--no-ignore-scripts|--allow-scripts|--allow-scripts=*|--dangerously-allow-all-scripts|--dangerously-allow-all-scripts=*)",
					`  echo "Honey Potter refused npm: npm install scripts are disabled for this project." >&2`,
					"  exit 1 ;;",
				]),
	].join("\n    ");

	const extraFlags: string[] = [
		`--before=${params.cutoffIso}`,
		...(params.support.supported && params.support.mode === "min-release-age"
			? [
					`--min-release-age=${MIN_RELEASE_AGE_DAYS}`,
					`--min-release-age-exclude=${NPM_EXCLUDE_SENTINEL}`,
				]
			: []),
	];
	const installFlags = params.allowNpmInstallScripts
		? extraFlags
		: [...extraFlags, "--ignore-scripts"];

	const installGuard = !params.runsCanInstallPackages
		? `echo "Honey Potter refused npm $subcmd: package installs are disabled for this project." >&2\n  exit 1`
		: !params.support.supported
			? `echo ${shQuote(`Honey Potter refused npm install: ${params.support.reason}`)} >&2\n  exit 1`
			: "";

	return `#!/bin/sh
set -eu
for arg in "$@"; do
  case "$arg" in
    ${rejectFlagLines}
  esac
done
subcmd=""
for arg in "$@"; do
  case "$arg" in
    -*) ;;
    *) subcmd="$arg"; break ;;
  esac
done
is_install=0
case "$subcmd" in
  i|install|ci|add|in|ins|inst|insta|instal|isnt|isnta|isntal|isntall|update|up|upgrade|udpate|install-test|it|install-clean|ic|exec|create|init|audit|outdated|fund)
    is_install=1 ;;
esac
export npm_config_userconfig=${shQuote(params.npmrcPath)}
export npm_config_globalconfig=/dev/null
export npm_config_cache=${shQuote(params.npmCache)}
export npm_config_before=${shQuote(params.cutoffIso)}
${
	params.support.supported && params.support.mode === "min-release-age"
		? `export npm_config_min_release_age=${MIN_RELEASE_AGE_DAYS}\nexport npm_config_min_release_age_exclude=${shQuote(NPM_EXCLUDE_SENTINEL)}`
		: ""
}
${params.allowNpmInstallScripts ? "" : "export npm_config_ignore_scripts=true"}
if [ "$is_install" -eq 1 ]; then
  ${installGuard || ":"}
  exec ${realBin || "false"} ${installFlags.map(shQuote).join(" ")} "$@"
fi
${
	realBin
		? `exec ${realBin} "$@"`
		: `echo "Honey Potter could not find npm on PATH." >&2\nexit 127`
}
`;
}

function buildNpxShim(params: {
	readonly npmSupport: PackageManagerSupport["npm"];
	readonly npxBin: string | undefined;
	readonly runsCanInstallPackages: boolean;
	readonly allowNpmInstallScripts: boolean;
	readonly cutoffIso: string;
	readonly npmrcPath: string;
	readonly npmCache: string;
}): string {
	if (!params.runsCanInstallPackages) {
		return `#!/bin/sh
echo "Honey Potter refused npx: package installs are disabled for this project." >&2
exit 1
`;
	}
	if (!params.npmSupport.supported) {
		return `#!/bin/sh
echo ${shQuote(`Honey Potter refused npx: ${params.npmSupport.reason}`)} >&2
exit 1
`;
	}
	const realBin = params.npxBin ? shQuote(params.npxBin) : "";
	return `#!/bin/sh
set -eu
for arg in "$@"; do
  case "$arg" in
    --min-release-age|--min-release-age=*|--before|--before=*|--min-release-age-exclude|--min-release-age-exclude=*)
      echo "Honey Potter refused npx: the 7-day minimum package age cannot be overridden." >&2
      exit 1 ;;
    ${
			params.allowNpmInstallScripts
				? ""
				: `--ignore-scripts=false|--no-ignore-scripts)
      echo "Honey Potter refused npx: npm install scripts are disabled for this project." >&2
      exit 1 ;;`
		}
  esac
done
export npm_config_userconfig=${shQuote(params.npmrcPath)}
export npm_config_globalconfig=/dev/null
export npm_config_cache=${shQuote(params.npmCache)}
export npm_config_before=${shQuote(params.cutoffIso)}
${
	params.npmSupport.mode === "min-release-age"
		? `export npm_config_min_release_age=${MIN_RELEASE_AGE_DAYS}\nexport npm_config_min_release_age_exclude=${shQuote(NPM_EXCLUDE_SENTINEL)}`
		: ""
}
${params.allowNpmInstallScripts ? "" : "export npm_config_ignore_scripts=true"}
${
	realBin
		? `exec ${realBin} "$@"`
		: `echo "Honey Potter could not find npx on PATH." >&2\nexit 127`
}
`;
}

function buildPnpmShim(params: {
	readonly support: PackageManagerSupport["pnpm"];
	readonly runsCanInstallPackages: boolean;
	readonly npmrcPath: string;
	readonly pnpmStore: string;
}): string {
	const realBin = params.support.bin ? shQuote(params.support.bin) : "";
	const installGuard = !params.runsCanInstallPackages
		? `echo "Honey Potter refused pnpm $subcmd: package installs are disabled for this project." >&2\n  exit 1`
		: !params.support.supported
			? `echo ${shQuote(`Honey Potter refused pnpm install: ${params.support.reason}`)} >&2\n  exit 1`
			: "";

	return `#!/bin/sh
set -eu
for arg in "$@"; do
  case "$arg" in
    --config.minimum-release-age|--config.minimum-release-age=*|--config.minimumReleaseAge|--config.minimumReleaseAge=*|--minimum-release-age|--minimum-release-age=*|--config.minimum-release-age-exclude|--config.minimum-release-age-exclude=*|--config.minimumReleaseAgeExclude|--config.minimumReleaseAgeExclude=*)
      echo "Honey Potter refused pnpm: the 7-day minimum package age cannot be overridden." >&2
      exit 1 ;;
  esac
done
subcmd=""
for arg in "$@"; do
  case "$arg" in
    -*) ;;
    *) subcmd="$arg"; break ;;
  esac
done
is_install=0
case "$subcmd" in
  i|install|add|up|update|upgrade|fetch|dlx|create|install-test|it|audit|outdated|import)
    is_install=1 ;;
esac
export npm_config_userconfig=${shQuote(params.npmrcPath)}
export npm_config_minimum_release_age=${MIN_RELEASE_AGE_MINUTES}
export pnpm_config_store_dir=${shQuote(params.pnpmStore)}
export npm_config_store_dir=${shQuote(params.pnpmStore)}
if [ "$is_install" -eq 1 ]; then
  ${installGuard || ":"}
  exec ${realBin || "false"} --config.minimum-release-age=${MIN_RELEASE_AGE_MINUTES} --config.minimum-release-age-exclude= "$@"
fi
${
	realBin
		? `exec ${realBin} "$@"`
		: `echo "Honey Potter could not find pnpm on PATH." >&2\nexit 127`
}
`;
}

function buildPnpxShim(params: {
	readonly pnpmSupport: PackageManagerSupport["pnpm"];
	readonly runsCanInstallPackages: boolean;
	readonly npmrcPath: string;
	readonly pnpmStore: string;
}): string {
	if (!params.runsCanInstallPackages) {
		return `#!/bin/sh
echo "Honey Potter refused pnpx: package installs are disabled for this project." >&2
exit 1
`;
	}
	if (!params.pnpmSupport.supported) {
		return `#!/bin/sh
echo ${shQuote(`Honey Potter refused pnpx: ${params.pnpmSupport.reason}`)} >&2
exit 1
`;
	}
	return `#!/bin/sh
set -eu
export npm_config_userconfig=${shQuote(params.npmrcPath)}
export npm_config_minimum_release_age=${MIN_RELEASE_AGE_MINUTES}
export pnpm_config_store_dir=${shQuote(params.pnpmStore)}
export npm_config_store_dir=${shQuote(params.pnpmStore)}
exec ${shQuote(params.pnpmSupport.bin)} --config.minimum-release-age=${MIN_RELEASE_AGE_MINUTES} --config.minimum-release-age-exclude= dlx "$@"
`;
}

function buildUnsupportedManagerShim(
	name: "yarn" | "bun",
	realBin: string | undefined,
): string {
	const real = realBin ? shQuote(realBin) : "";
	return `#!/bin/sh
set -eu
subcmd=""
for arg in "$@"; do
  case "$arg" in
    -*) ;;
    *) subcmd="$arg"; break ;;
  esac
done
case "$subcmd" in
  ""|i|install|add|up|upgrade|dlx|create)
    echo "Honey Potter refused ${name} install: Honey Potter enforces the 7-day minimum package age only for npm and pnpm." >&2
    exit 1 ;;
esac
${
	real
		? `exec ${real} "$@"`
		: `echo "Honey Potter could not find ${name} on PATH." >&2\nexit 127`
}
`;
}

function buildCorepackShim(): string {
	return `#!/bin/sh
echo "Honey Potter refused corepack: run npm or pnpm directly so Honey Potter's 7-day minimum package age and registry limits apply." >&2
exit 1
`;
}

const installSubcommands: Record<PackageManager, RegExp> = {
	npm: /^(i|install|ci|add|in|ins|inst|insta|instal|update|up|upgrade|it|install-test|ic|install-clean|exec|create|init)$/,
	pnpm: /^(i|install|add|up|update|upgrade|fetch|dlx|create|it|install-test|import)$/,
	yarn: /^(i|install|add|up|upgrade|dlx|create)$/,
	bun: /^(i|install|add|update|x|create)$/,
};

/** Detects whether a shell command invokes a package manager install/add/ci/dlx subcommand. */
export function detectInstallCommand(
	command: string,
): DetectedInstall | undefined {
	for (const segment of splitCommand(command).segments) {
		const tokens = tokenizeSimple(segment);
		let index = 0;
		while (
			index < tokens.length &&
			/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index] ?? "")
		) {
			index++;
		}
		if (tokens[index] === "env") {
			index++;
			while (
				index < tokens.length &&
				(tokens[index]?.startsWith("-") ||
					/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index] ?? ""))
			) {
				index++;
			}
		}
		const programRaw = tokens[index];
		if (!programRaw) continue;
		let program = programRaw.includes("/")
			? programRaw.slice(programRaw.lastIndexOf("/") + 1)
			: programRaw;
		if (program === "corepack") {
			const nextIndex = tokens.findIndex(
				(token, i) => i > index && !token.startsWith("-"),
			);
			const delegated = nextIndex === -1 ? undefined : tokens[nextIndex];
			if (
				delegated === "npm" ||
				delegated === "pnpm" ||
				delegated === "npx" ||
				delegated === "pnpx" ||
				delegated === "yarn" ||
				delegated === "bun"
			) {
				program = delegated;
				index = nextIndex;
			} else if (
				delegated === "install" ||
				delegated === "prepare" ||
				delegated === "up" ||
				delegated === "use"
			) {
				return { manager: "pnpm", command: segment };
			} else {
				continue;
			}
		}
		if (program === "npx") {
			return { manager: "npm", command: segment };
		}
		if (program === "pnpx") {
			return { manager: "pnpm", command: segment };
		}
		if (
			program !== "npm" &&
			program !== "pnpm" &&
			program !== "yarn" &&
			program !== "bun"
		) {
			continue;
		}
		const sub = tokens.slice(index + 1).find((token) => !token.startsWith("-"));
		if (sub !== undefined && installSubcommands[program].test(sub)) {
			return { manager: program, command: segment };
		}
		if (program === "yarn" && sub === undefined) {
			return { manager: "yarn", command: segment };
		}
	}
	return undefined;
}

const bypassFlagPattern =
	/(?:^|\s)(--min-release-age(?:=|\s|$)|--before(?:=|\s|$)|--min-release-age-exclude(?:=|\s|$)|--config\.minimum-release-age(?:=|\s|$)|--config\.minimumReleaseAge(?:=|\s|$)|--minimum-release-age(?:=|\s|$)|--config\.minimum-release-age-exclude(?:=|\s|$)|--config\.minimumReleaseAgeExclude(?:=|\s|$))/;

const bypassEnvPattern =
	/(?:^|\s)(npm_config_min_release_age=|npm_config_before=|npm_config_min_release_age_exclude=|npm_config_minimum_release_age=|pnpm_config_minimum_release_age=|npm_config_userconfig=|npm_config_ignore_scripts=)/i;

const directManagerPathPattern =
	/(?:^|\s)\S+\/(npm|pnpm|npx|pnpx|yarn|bun|corepack)(?:\s|$)/;

const corepackInvokePattern = /(?:^|\s)corepack(?:\s|$)/;

/**
 * Checks a Bash command for attempts to weaken Honey Potter's 7-day minimum package age
 * or bypass the run-scoped package manager shims.
 */
export function checkPackageManagerBypass(
	command: string,
	options?: { readonly allowNpmInstallScripts?: boolean },
): string | undefined {
	for (const segment of splitCommand(command).segments) {
		if (bypassFlagPattern.test(segment) || bypassEnvPattern.test(segment)) {
			return "Honey Potter enforces the 7-day minimum package age and run-scoped package settings; overriding those flags or variables is not allowed.";
		}
		if (
			!options?.allowNpmInstallScripts &&
			/(?:^|\s)(--no-ignore-scripts|--ignore-scripts=false|--allow-scripts(?:=|\s|$)|--dangerously-allow-all-scripts(?:=|\s|$))/.test(
				segment,
			)
		) {
			return "Honey Potter disables npm install scripts for this project; overriding --ignore-scripts is not allowed.";
		}
		if (directManagerPathPattern.test(segment)) {
			return "Run npm or pnpm by name so Honey Potter's run-scoped package limits apply; invoking a package manager by path is not allowed.";
		}
		if (corepackInvokePattern.test(segment)) {
			return "Honey Potter refuses corepack in runs because it can bypass Honey Potter's 7-day minimum package age and run-scoped package limits. Run npm or pnpm directly.";
		}
		if (/(?:^|\s)PATH=/.test(segment) && detectInstallCommand(segment)) {
			return "Changing PATH before a package install is not allowed because it bypasses Honey Potter's package limits.";
		}
	}
	return undefined;
}

function tokenizeSimple(segment: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | undefined;
	for (let i = 0; i < segment.length; i++) {
		const char = segment[i] as string;
		if (quote !== undefined) {
			if (char === quote) quote = undefined;
			else current += char;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			continue;
		}
		if (/\s/.test(char)) {
			if (current !== "") {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += char;
	}
	if (current !== "") tokens.push(current);
	return tokens;
}
