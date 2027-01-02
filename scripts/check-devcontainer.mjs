import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

const dockerfile = read(".devcontainer/Dockerfile");
const pkg = JSON.parse(read("package.json"));
const workspace = read("pnpm-workspace.yaml");
const nvmrc = read(".nvmrc").trim();

const errors = [];

const fromMatch = /^FROM\s+(\S+)/m.exec(dockerfile);
if (!fromMatch) {
	errors.push(".devcontainer/Dockerfile is missing a FROM instruction.");
} else {
	const imageRef = fromMatch[1];
	const digestMatch = /@sha256:[0-9a-f]{64}$/.exec(imageRef);
	if (!digestMatch) {
		errors.push(
			`.devcontainer/Dockerfile base image must be pinned by sha256 digest, found: ${imageRef}`,
		);
	}
	const nodeMatch = /^node:(\d+)\.(\d+)\.\d+-/.exec(imageRef);
	if (!nodeMatch) {
		errors.push(
			`.devcontainer/Dockerfile must use a pinned node:<major>.<minor>.<patch>-* base image, found: ${imageRef}`,
		);
	} else {
		const [, majorStr, minorStr] = nodeMatch;
		const major = Number(majorStr);
		const minor = Number(minorStr);
		if (majorStr !== nvmrc) {
			errors.push(
				`.devcontainer/Dockerfile Node major (${majorStr}) does not match .nvmrc (${nvmrc}).`,
			);
		}
		const engineMatch = /^>=(\d+)\.(\d+)/.exec(pkg.engines?.node ?? "");
		if (engineMatch) {
			const reqMajor = Number(engineMatch[1]);
			const reqMinor = Number(engineMatch[2]);
			if (major < reqMajor || (major === reqMajor && minor < reqMinor)) {
				errors.push(
					`.devcontainer/Dockerfile Node (${major}.${minor}) does not satisfy package.json engines.node (${pkg.engines.node}).`,
				);
			}
		}
	}
}

const pkgPnpmMatch = /^pnpm@(.+)$/.exec(pkg.packageManager ?? "");
const dockerPnpmMatch = /^ARG\s+PNPM_VERSION=(\S+)/m.exec(dockerfile);
if (!pkgPnpmMatch) {
	errors.push("package.json packageManager must be pnpm@<version>.");
} else if (!dockerPnpmMatch) {
	errors.push(
		".devcontainer/Dockerfile is missing ARG PNPM_VERSION=<version>.",
	);
} else if (dockerPnpmMatch[1] !== pkgPnpmMatch[1]) {
	errors.push(
		`.devcontainer/Dockerfile PNPM_VERSION (${dockerPnpmMatch[1]}) does not match package.json packageManager (${pkgPnpmMatch[1]}).`,
	);
}

const catalogBlock =
	/^catalog:\r?\n((?:[ \t]+.*\r?\n?)*)/m.exec(workspace)?.[1] ?? "";
const readCatalogVersion = (name) => {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(
		`^[ \\t]+(?:["']${escaped}["']|${escaped}):[ \\t]+["']?([^"'\\s#]+)["']?`,
		"m",
	);
	return re.exec(catalogBlock)?.[1] ?? null;
};

const playwrightVersion = readCatalogVersion("playwright");
const playwrightTestVersion = readCatalogVersion("@playwright/test");
const dockerPlaywrightMatch = /^ARG\s+PLAYWRIGHT_VERSION=(\S+)/m.exec(
	dockerfile,
);

if (!playwrightVersion || !playwrightTestVersion) {
	errors.push(
		"pnpm-workspace.yaml catalog must define both playwright and @playwright/test.",
	);
} else if (playwrightVersion !== playwrightTestVersion) {
	errors.push(
		`pnpm-workspace.yaml catalog playwright (${playwrightVersion}) differs from @playwright/test (${playwrightTestVersion}).`,
	);
} else if (!dockerPlaywrightMatch) {
	errors.push(
		".devcontainer/Dockerfile is missing ARG PLAYWRIGHT_VERSION=<version>.",
	);
} else if (dockerPlaywrightMatch[1] !== playwrightVersion) {
	errors.push(
		`.devcontainer/Dockerfile PLAYWRIGHT_VERSION (${dockerPlaywrightMatch[1]}) does not match pnpm-workspace.yaml (${playwrightVersion}).`,
	);
}

if (errors.length > 0) {
	for (const error of errors) {
		console.error(`devcontainer check failed: ${error}`);
	}
	process.exit(1);
}
