import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// These tests start real servers and git processes, so a busy 4-processor
		// machine runs past Vitest's 5 seconds. A hung test still fails.
		testTimeout: 30_000,
	},
});
