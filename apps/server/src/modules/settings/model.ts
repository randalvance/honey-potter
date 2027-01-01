import { z } from "zod";

/** Non-empty Claude model alias (such as `sonnet`) or full model id (such as `claude-haiku-4-5-20251001`). */
export const ModelId = z
	.string()
	.trim()
	.min(1, "must not be empty")
	.max(128, "must be 128 characters or fewer")
	.regex(/^\S+$/, "must not contain spaces")
	.refine(
		(value) => value.toLowerCase() !== "default",
		'leave empty or null to use "Default"',
	);
export type ModelId = z.infer<typeof ModelId>;

export interface AppSettings {
	/** App-wide default model used by any agent without its own model. Unset uses the SDK's default. */
	readonly defaultModel?: string;
	/** Last parent folder path used when creating a project in a new folder. */
	readonly lastProjectParent?: string;
}

export const AppSettingsInput = z.strictObject({
	defaultModel: ModelId.nullable(),
});
export type AppSettingsInput = z.infer<typeof AppSettingsInput>;

export interface AvailableModel {
	readonly value: string;
	readonly displayName: string;
	readonly description: string;
	readonly resolvedModel?: string;
}

export interface ModelCatalog {
	/** Available models excluding the synthetic `"default"` entry. */
	readonly models: readonly AvailableModel[];
	readonly sdkDefault?: {
		readonly displayName: string;
		readonly resolvedModel?: string;
	};
	readonly available: boolean;
	readonly error?: string;
}

export interface ModelFallback {
	readonly requestedModel: string;
	/** Fallback model used, or `"default"` when falling back to the SDK default. */
	readonly fallbackModel: string;
	readonly reason: string;
}

export function resolveSessionModels(
	agentModel: string | undefined,
	appDefaultModel: string | undefined,
): {
	readonly model?: string;
	readonly fallbackModel?: string;
} {
	if (agentModel !== undefined) {
		return {
			model: agentModel,
			...(appDefaultModel !== undefined && appDefaultModel !== agentModel
				? { fallbackModel: appDefaultModel }
				: {}),
		};
	}
	if (appDefaultModel !== undefined) {
		return { model: appDefaultModel };
	}
	return {};
}

export function isModelAvailable(
	requested: string,
	catalog: ModelCatalog,
): boolean {
	if (!catalog.available) return false;
	if (catalog.sdkDefault?.resolvedModel === requested) return true;
	return catalog.models.some(
		(entry) => entry.value === requested || entry.resolvedModel === requested,
	);
}

export function canonicalModelId(
	requested: string,
	catalog: ModelCatalog,
): string | undefined {
	const match = catalog.models.find(
		(entry) => entry.value === requested || entry.resolvedModel === requested,
	);
	if (match !== undefined) return match.resolvedModel ?? match.value;
	if (catalog.sdkDefault?.resolvedModel === requested) return requested;
	return undefined;
}
