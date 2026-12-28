import { z } from "zod";
import type { ApiIssue } from "../../http.ts";
import {
	featureWorkflow,
	StepId,
	seedWorkflow,
	type Workflow,
	WorkflowId,
} from "../workflows/model.ts";

export const PlaybookId = z.uuid().brand<"PlaybookId">();
export type PlaybookId = z.infer<typeof PlaybookId>;

export const Playbook = z.strictObject({
	id: PlaybookId,
	name: z.string().trim().min(1).max(80),
	fits: z.string().trim().min(1).max(2000),
	workflow: WorkflowId,
	briefs: z.record(StepId, z.string().trim().min(1).max(10_000)),
});
export type Playbook = z.infer<typeof Playbook>;

export const PlaybookInput = z.strictObject({
	name: z.string().trim().min(1).max(80),
	fits: z.string().trim().min(1).max(2000),
	workflow: WorkflowId,
	briefs: z.record(StepId, z.string().trim().max(10_000)),
});
export type PlaybookInput = z.infer<typeof PlaybookInput>;

/** Checks that a playbook gives a non-empty brief for every step in its workflow and names no unknown step. */
export function validatePlaybookBriefs(
	briefs: Readonly<Record<string, string>>,
	workflow: Workflow,
): ApiIssue[] {
	const issues: ApiIssue[] = [];
	for (const step of workflow.steps) {
		if (!(step.id in briefs) || (briefs[step.id] ?? "").trim() === "") {
			issues.push({
				path: `briefs.${step.id}`,
				message: `missing a brief for the step ${step.id}`,
			});
		}
	}
	for (const key of Object.keys(briefs)) {
		if (!workflow.steps.some((step) => step.id === key)) {
			issues.push({
				path: `briefs.${key}`,
				message: `the workflow has no step ${key}`,
			});
		}
	}
	return issues;
}

export const bugFixPlaybook: Playbook = Playbook.parse({
	id: "1c7e4a2b-9d3f-4b8e-a1c5-6f2d8e4b9a10",
	name: "Bug fix",
	fits: "Reproducible defects, regressions, broken behavior, crashes, or typos with a clear fix that does not need a separate planning step.",
	workflow: seedWorkflow.id,
	briefs: {
		implement:
			"Reproduce or pinpoint the root cause first, then make the smallest clean fix and add a regression test that fails without the fix.",
		review:
			"Verify the fix addresses the root cause rather than masking symptoms, check the regression test actually covers the bug, and confirm no unrelated code was changed.",
	},
});

export const featurePlaybook: Playbook = Playbook.parse({
	id: "3e8f5b1c-4a2d-4e9f-8b6a-7c1d9e3f5a20",
	name: "Feature",
	fits: "New user-facing capabilities, multi-file additions, new APIs or UI flows, or refactors that benefit from an explicit plan before implementation.",
	workflow: featureWorkflow.id,
	briefs: {
		plan: "Outline the design, affected modules, data shapes, edge cases, and verification plan before writing code. Keep the plan concrete enough for the implementer and reviewer to check against.",
		implement:
			"Follow the handed-over plan, keep changes scoped to the feature, and add tests covering the new behavior and edge cases. Note any deliberate deviations from the plan in your report.",
		review:
			"Check the implementation against both the task and the plan handed over from the Plan step. Verify edge cases, test coverage, and adherence to repo conventions.",
	},
});

export const seedPlaybooks: readonly Playbook[] = [
	bugFixPlaybook,
	featurePlaybook,
];
