import { z } from "zod";
import type { Seq } from "../../events.ts";
import type { ChatId } from "../chat/model.ts";
import type { PermissionRequestId } from "../permissions/model.ts";

export const companionActionTools = [
	"create_task",
	"assign_task",
	"set_task_playbook",
	"start_task",
	"cancel_run",
	"retry_task",
	"set_factory_enabled",
	"set_pause_all",
] as const;

export const CompanionActionTool = z.enum(companionActionTools);
export type CompanionActionTool = z.infer<typeof CompanionActionTool>;

export const CompanionActionStatus = z.enum([
	"confirmed",
	"declined",
	"withdrawn",
	"executed",
	"failed",
]);
export type CompanionActionStatus = z.infer<typeof CompanionActionStatus>;

const actionToolSet = new Set<string>(companionActionTools);

export function isCompanionActionTool(
	tool: string | undefined,
): tool is CompanionActionTool {
	return tool !== undefined && actionToolSet.has(tool);
}

export interface CompanionActionEntry {
	readonly seq: Seq;
	readonly at: string;
	readonly chatId: ChatId;
	readonly requestId?: PermissionRequestId;
	readonly callId?: string;
	readonly tool: CompanionActionTool;
	readonly summary: string;
	readonly status: CompanionActionStatus;
	readonly note?: string;
	readonly detail?: string;
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== ""
		? value.trim()
		: undefined;
}

/** One-line plain summary of what a companion action call will do or did. */
export function describeCompanionAction(
	tool: CompanionActionTool,
	input: Record<string, unknown>,
): string {
	switch (tool) {
		case "create_task": {
			const repo = str(input.repo);
			const title = str(input.title);
			if (repo && title) return `Create task in ${repo}: ${title}`;
			if (title) return `Create task: ${title}`;
			return "Create a task";
		}
		case "assign_task": {
			const task = str(input.task) ?? "task";
			const agent = str(input.agent);
			return agent ? `Assign ${task} to ${agent}` : `Unassign ${task}`;
		}
		case "set_task_playbook": {
			const task = str(input.task) ?? "task";
			const playbook = str(input.playbook);
			return playbook
				? `Set playbook for ${task} to ${playbook}`
				: `Reset playbook override for ${task}`;
		}
		case "start_task": {
			const task = str(input.task) ?? "task";
			const playbook = str(input.playbook);
			return playbook
				? `Start ${task} with playbook ${playbook}`
				: `Start ${task}`;
		}
		case "cancel_run": {
			const runId = str(input.run_id) ?? "run";
			return `Cancel run ${runId}`;
		}
		case "retry_task": {
			const task = str(input.task) ?? "task";
			const factory = str(input.factory);
			return factory
				? `Retry blocked task ${task} on ${factory}`
				: `Retry blocked task ${task}`;
		}
		case "set_factory_enabled": {
			const factory = str(input.factory) ?? "factory";
			return input.on === true
				? `Turn factory ${factory} on`
				: `Turn factory ${factory} off`;
		}
		case "set_pause_all":
			return input.paused === true
				? "Pause all factories"
				: "Resume all factories";
	}
}
