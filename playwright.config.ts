import { defineConfig, devices } from "@playwright/test";
import { e2ePorts } from "./e2e/ports.ts";

const web = `http://127.0.0.1:${e2ePorts.web}`;

export default defineConfig({
	testDir: "e2e",
	forbidOnly: !!process.env.CI,
	workers: 1,
	// The accessibility checks in every theme take over 30 seconds, Playwright's
	// default, on a 4-processor machine. A hung test still fails.
	timeout: 60_000,
	reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
	use: { baseURL: web, trace: "retain-on-failure" },
	projects: [
		{
			name: "chromium",
			use: { ...devices["Desktop Chrome"], colorScheme: "light" },
		},
	],
	webServer: {
		command: "pnpm --filter @honey-potter/web dev",
		url: web,
		reuseExistingServer: false,
		timeout: 60_000,
		env: {
			HONEY_POTTER_PORT: String(e2ePorts.server),
			HONEY_POTTER_WEB_PORT: String(e2ePorts.web),
		},
	},
});
