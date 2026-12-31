import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Matches the server's `node --env-file`, which reads only the root .env and lets the shell win.
const dotenv = parseEnv(
	readFileSync(new URL("../../.env", import.meta.url), "utf8"),
);
const pick = (primary: string, legacy: string) =>
	process.env[primary] ||
	process.env[legacy] ||
	dotenv[primary] ||
	dotenv[legacy];

export default defineConfig({
	plugins: [react(), tailwindcss()],
	resolve: { tsconfigPaths: true },
	server: {
		host: pick("HONEY_POTTER_DEV_HOST", "HONEYPOT_DEV_HOST") ?? "127.0.0.1",
		port: Number(pick("HONEY_POTTER_WEB_PORT", "HONEYPOT_WEB_PORT") ?? 5173),
		strictPort: true,
		proxy: {
			"/api": `http://127.0.0.1:${pick("HONEY_POTTER_PORT", "HONEYPOT_PORT")}`,
		},
	},
});
