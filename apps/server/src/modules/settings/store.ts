import type { Database, Reader } from "../../db.ts";
import type { RuntimeAdapter } from "../runs/runtime.ts";
import type { AppSettings, AppSettingsInput, ModelCatalog } from "./model.ts";
import { appSettings } from "./schema.ts";

export interface Settings {
	get(): AppSettings;
	save(input: AppSettingsInput): AppSettings;
	setLastProjectParent(parent: string): void;
}

export function createSettings(deps: { readonly db: Database }): Settings {
	const { db } = deps;

	const read = (reader: Reader): AppSettings => {
		const row = reader.select().from(appSettings).get();
		return {
			...(row?.defaultModel != null ? { defaultModel: row.defaultModel } : {}),
			...(row?.lastProjectParent != null
				? { lastProjectParent: row.lastProjectParent }
				: {}),
		};
	};

	return {
		get() {
			return read(db.read);
		},

		save(input) {
			return db.commit((tx) => {
				const existing = tx.select().from(appSettings).get();
				const current = existing?.defaultModel ?? null;
				const next = input.defaultModel;
				if (current === next) {
					return { value: read(tx), events: [] };
				}
				tx.insert(appSettings)
					.values({ id: 1, defaultModel: next })
					.onConflictDoUpdate({
						target: appSettings.id,
						set: { defaultModel: next },
					})
					.run();
				return {
					value: read(tx),
					events: [{ type: "settings.changed" }],
				};
			});
		},

		setLastProjectParent(parent) {
			db.commit((tx) => {
				const existing = tx.select().from(appSettings).get();
				if (existing?.lastProjectParent === parent) {
					return { value: undefined, events: [] };
				}
				tx.insert(appSettings)
					.values({ id: 1, lastProjectParent: parent })
					.onConflictDoUpdate({
						target: appSettings.id,
						set: { lastProjectParent: parent },
					})
					.run();
				return {
					value: undefined,
					events: [{ type: "settings.changed" }],
				};
			});
		},
	};
}

export interface ModelService {
	list(options?: {
		readonly refresh?: boolean;
		readonly signal?: AbortSignal;
	}): Promise<ModelCatalog>;
}

const defaultCacheTtlMs = 5 * 60_000;

export function createModelService(deps: {
	readonly runtime: RuntimeAdapter;
	readonly ttlMs?: number;
	readonly now?: () => number;
}): ModelService {
	const ttlMs = deps.ttlMs ?? defaultCacheTtlMs;
	const now = deps.now ?? (() => Date.now());
	let cached:
		| { readonly catalog: ModelCatalog; readonly at: number }
		| undefined;
	let inFlight: Promise<ModelCatalog> | undefined;

	return {
		async list(options) {
			const refresh = options?.refresh === true;
			if (!refresh && cached?.catalog.available && now() - cached.at < ttlMs) {
				return cached.catalog;
			}
			if (inFlight !== undefined) {
				return await inFlight;
			}
			const load = deps.runtime
				.listModels()
				.then((catalog) => {
					if (catalog.available) {
						cached = { catalog, at: now() };
					}
					return catalog;
				})
				.finally(() => {
					if (inFlight === load) inFlight = undefined;
				});
			inFlight = load;
			return await load;
		},
	};
}
