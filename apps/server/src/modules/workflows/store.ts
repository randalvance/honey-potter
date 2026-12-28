import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Database, Reader } from "../../db.ts";
import type { ServerEvent } from "../../events.ts";
import { ApiError, notFound } from "../../http.ts";
import { validatePlaybookBriefs } from "../playbooks/model.ts";
import { playbooks } from "../playbooks/schema.ts";
import { runs } from "../runs/schema.ts";
import {
	seedWorkflows,
	Workflow,
	WorkflowId,
	type WorkflowInput,
} from "./model.ts";
import { workflows } from "./schema.ts";

export interface Workflows {
	/** In the order they were stored. */
	list(): Workflow[];
	/** Throws `not_found` for a missing workflow. */
	get(id: WorkflowId): Workflow;
	/** Stores a new workflow and emits `workflow.changed`. */
	create(input: WorkflowInput): Workflow;
	/** Replaces a stored workflow, refusing step changes that would break any playbook's briefs. */
	update(id: WorkflowId, input: WorkflowInput): Workflow;
}

/** Stores the seed workflows once, so a person can read the steps each playbook's workflow runs. */
export function createWorkflows(deps: { readonly db: Database }): Workflows {
	const { db } = deps;
	const changed = (workflowId: WorkflowId): ServerEvent[] => [
		{ type: "workflow.changed", workflowId },
	];
	db.commit((tx) => {
		const createdAt = new Date().toISOString();
		for (const workflow of seedWorkflows) {
			tx.insert(workflows)
				.values({
					id: workflow.id,
					definition: workflow,
					createdAt,
				})
				.onConflictDoNothing()
				.run();
		}
		return { value: undefined, events: [] };
	});
	return {
		list() {
			return allWorkflows(db.read);
		},
		get(id) {
			return workflowOf(db.read, id);
		},
		create(input) {
			const id = WorkflowId.parse(randomUUID());
			const workflow = Workflow.parse({ id, ...input });
			return db.commit((tx) => {
				tx.insert(workflows)
					.values({
						id,
						definition: workflow,
						createdAt: new Date().toISOString(),
					})
					.run();
				return { value: workflow, events: changed(id) };
			});
		},
		update(id, input) {
			const next = Workflow.parse({ id, ...input });
			return db.commit((tx) => {
				const existing = tx
					.select()
					.from(workflows)
					.where(eq(workflows.id, id))
					.get();
				if (!existing) throw new ApiError(notFound("workflow").error);
				const activeRun = tx
					.select({ id: runs.id })
					.from(runs)
					.where(and(eq(runs.workflowId, id), eq(runs.state, "running")))
					.get();
				if (activeRun) {
					throw new ApiError({
						code: "conflict",
						message: "cannot edit a workflow while a run using it is active",
					});
				}
				const broken = tx
					.select({ name: playbooks.name, briefs: playbooks.briefs })
					.from(playbooks)
					.where(eq(playbooks.workflowId, id))
					.all()
					.filter((row) => validatePlaybookBriefs(row.briefs, next).length > 0)
					.map((row) => row.name);
				if (broken.length > 0) {
					throw new ApiError({
						code: "conflict",
						message: `updating this workflow's steps would break briefs on playbook(s): ${broken.join(", ")}`,
					});
				}
				if (JSON.stringify(existing.definition) === JSON.stringify(next)) {
					return { value: next, events: [] };
				}
				tx.update(workflows)
					.set({ definition: next })
					.where(eq(workflows.id, id))
					.run();
				return { value: next, events: changed(id) };
			});
		},
	};
}

export function allWorkflows(read: Reader): Workflow[] {
	return read
		.select()
		.from(workflows)
		.orderBy(asc(sql`rowid`))
		.all()
		.map((row) => Workflow.parse(row.definition));
}

export function workflowOf(read: Reader, id: WorkflowId): Workflow {
	const row = read.select().from(workflows).where(eq(workflows.id, id)).get();
	if (!row) throw new ApiError(notFound("workflow").error);
	return Workflow.parse(row.definition);
}
