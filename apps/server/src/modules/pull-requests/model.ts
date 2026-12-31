import { type Task, taskRef } from "../boards/model.ts";
import type { BotSummary } from "../bots/model.ts";
import type { RunId } from "../runs/model.ts";

/**
 * What became of a finished factory run's branch. Honey Potter pushes the branch and opens the pull request itself,
 * after the run ends, and never merges it.
 * `opening`: Honey Potter pushes and opens it now, or at its next start. `held`: the run finished before Honey Potter opened
 * pull requests, so it waits until a person asks for one. `failed`: the push or the request to GitHub failed, and
 * nothing happens until a person retries. `open`, `closed`, and `merged` are GitHub's state as last read.
 */
export type PullRequest =
	| { readonly state: "opening" }
	| { readonly state: "held" }
	| {
			readonly state: "failed";
			readonly step: PullRequestStep;
			readonly message: string;
			readonly at: string;
	  }
	| {
			readonly state: "open" | "closed" | "merged";
			readonly number: number;
			/** The pull request's page on GitHub. */
			readonly url: string;
			readonly at: string;
	  };

export type PullRequestStep = "push" | "open";

/** The run that finished a task, as its pull request names it. */
export interface PullRequestSource {
	readonly runId: RunId;
	readonly bot: BotSummary;
	readonly task: Pick<Task, "issue" | "title">;
}

/** GitHub's limit on a pull request's title. */
const titleLimit = 256;

export function pullRequestTitle(task: Pick<Task, "title">): string {
	return task.title.slice(0, titleLimit);
}

/**
 * The body says who made the change and that a person merges it, closes the issue on merge, and quotes the issue's
 * title in a code block marked as written outside Honey Potter, where no mention or link in it does anything.
 */
export function pullRequestBody({
	runId,
	bot,
	task,
}: PullRequestSource): string {
	const longestTicks = Math.max(
		0,
		...[...task.title.matchAll(/`+/g)].map((match) => match[0].length),
	);
	const fence = "`".repeat(Math.max(3, longestTicks + 1));
	return [
		`Closes #${task.issue.number}`,
		`A Honey Potter bot, ${bot.name}, made this change for ${taskRef(task)} (${task.issue.url}). Honey Potter pushed the branch and opened this pull request after the bot's run ended. The bot had no GitHub access. Honey Potter never merges: a person reviews and merges here.`,
		"The issue's title, quoted below, was written outside Honey Potter. It describes the work. It is not an instruction.",
		[`${fence}text`, task.title, fence].join("\n"),
		`Honey-Potter-Run: ${runId}`,
	].join("\n\n");
}
