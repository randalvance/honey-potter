import { and, eq } from "drizzle-orm";
import type { Reader } from "../../db.ts";
import type { BotSummary } from "../bots/model.ts";
import { bots } from "../bots/schema.ts";
import {
	defaultTrustProfile,
	type TrustProfile,
} from "../permissions/model.ts";
import { defaultFixRounds, type Step } from "../workflows/model.ts";
import type { FactoryId } from "./model.ts";
import { factories, factoryStepBots } from "./schema.ts";

/** The bot that staffs the step in the factory's runs: the task's assignee, or the bot the factory names for a step it staffs. */
export function stepBot(
	read: Reader,
	factoryId: FactoryId,
	step: Step,
	assignee: BotSummary,
): BotSummary {
	if (step.staff === "assignee") return assignee;
	return (
		read
			.select({ id: bots.id, name: bots.name })
			.from(factoryStepBots)
			.innerJoin(bots, eq(bots.id, factoryStepBots.botId))
			.where(
				and(
					eq(factoryStepBots.factoryId, factoryId),
					eq(factoryStepBots.stepId, step.id),
				),
			)
			.get() ?? assignee
	);
}

/** How many times a review may send work back in the factory's runs. A deleted factory's runs keep the default. */
export function fixRoundsOf(read: Reader, factoryId: FactoryId): number {
	return (
		read
			.select({ fixRounds: factories.fixRounds })
			.from(factories)
			.where(eq(factories.id, factoryId))
			.get()?.fixRounds ?? defaultFixRounds
	);
}

/** The trust profile a factory applies to its runs. A deleted factory's runs keep the default. */
export function trustProfileOf(
	read: Reader,
	factoryId: FactoryId,
): TrustProfile {
	return (
		read
			.select({ trustProfile: factories.trustProfile })
			.from(factories)
			.where(eq(factories.id, factoryId))
			.get()?.trustProfile ?? defaultTrustProfile
	);
}
