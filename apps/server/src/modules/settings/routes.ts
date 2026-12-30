import { Hono } from "hono";
import { z } from "zod";
import { jsonBodyLimit, validate } from "../../http.ts";
import { AppSettingsInput } from "./model.ts";
import type { ModelService, Settings } from "./store.ts";

const ModelsQuery = z.object({
	refresh: z.enum(["true", "false"]).optional(),
});

export function settingsRoute(settings: Settings) {
	return new Hono()
		.get("/", (c) => c.json({ settings: settings.get() }, 200))
		.put("/", jsonBodyLimit, validate("json", AppSettingsInput), (c) =>
			c.json({ settings: settings.save(c.req.valid("json")) }, 200),
		);
}

export function modelsRoute(models: ModelService) {
	return new Hono().get("/", validate("query", ModelsQuery), async (c) => {
		const refresh = c.req.valid("query").refresh === "true";
		return c.json(await models.list({ refresh }), 200);
	});
}
