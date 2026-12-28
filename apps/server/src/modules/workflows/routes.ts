import { Hono } from "hono";
import { z } from "zod";
import { jsonBodyLimit, validate } from "../../http.ts";
import { WorkflowId, WorkflowInput } from "./model.ts";
import type { Workflows } from "./store.ts";

const WorkflowParam = z.object({ workflowId: WorkflowId });

export function workflowsRoute(workflows: Workflows) {
	return new Hono()
		.get("/", (c) => c.json({ workflows: workflows.list() }, 200))
		.get("/:workflowId", validate("param", WorkflowParam), (c) =>
			c.json({ workflow: workflows.get(c.req.valid("param").workflowId) }, 200),
		)
		.post("/", jsonBodyLimit, validate("json", WorkflowInput), (c) =>
			c.json({ workflow: workflows.create(c.req.valid("json")) }, 201),
		)
		.put(
			"/:workflowId",
			validate("param", WorkflowParam),
			jsonBodyLimit,
			validate("json", WorkflowInput),
			(c) =>
				c.json(
					{
						workflow: workflows.update(
							c.req.valid("param").workflowId,
							c.req.valid("json"),
						),
					},
					200,
				),
		);
}
