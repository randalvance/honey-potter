import { Hono } from "hono";
import { z } from "zod";
import { jsonBodyLimit, validate } from "../../http.ts";
import { PlaybookId, PlaybookInput } from "./model.ts";
import type { Playbooks } from "./store.ts";

const PlaybookParam = z.object({ playbookId: PlaybookId });

export function playbooksRoute(playbooks: Playbooks) {
	return new Hono()
		.get("/", (c) => c.json({ playbooks: playbooks.list() }, 200))
		.get("/:playbookId", validate("param", PlaybookParam), (c) =>
			c.json({ playbook: playbooks.get(c.req.valid("param").playbookId) }, 200),
		)
		.post("/", jsonBodyLimit, validate("json", PlaybookInput), (c) =>
			c.json({ playbook: playbooks.create(c.req.valid("json")) }, 201),
		)
		.put(
			"/:playbookId",
			validate("param", PlaybookParam),
			jsonBodyLimit,
			validate("json", PlaybookInput),
			(c) =>
				c.json(
					{
						playbook: playbooks.update(
							c.req.valid("param").playbookId,
							c.req.valid("json"),
						),
					},
					200,
				),
		)
		.delete("/:playbookId", validate("param", PlaybookParam), (c) => {
			playbooks.remove(c.req.valid("param").playbookId);
			return c.body(null, 204);
		});
}
