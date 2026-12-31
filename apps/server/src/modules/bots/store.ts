import { randomUUID } from "node:crypto";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import type { Database, Reader } from "../../db.ts";
import type { ServerEvent } from "../../events.ts";
import { ApiError, notFound } from "../../http.ts";
import type { ProjectId } from "../projects/model.ts";
import { projects } from "../projects/schema.ts";
import {
	type AvatarMediaType,
	type AvatarStore,
	botAvatarUrl,
	validateAvatarUpload,
} from "./avatars.ts";
import {
	type Bot,
	BotId,
	type BotInput,
	BotProfile,
	type BotSummary,
	type Companion,
	type CompanionInput,
	type CompanionRuntime,
	emptyProfile,
	type MemoryNote,
	MemoryNoteId,
	type MemoryNoteSource,
	type NoteInput,
} from "./model.ts";
import { bots, companion as companionTable, memoryNotes } from "./schema.ts";
import type { SkillsLibrary } from "./skills.ts";

export interface BotAvatarFile {
	readonly bytes: Uint8Array;
	readonly mediaType: AvatarMediaType;
}

/** Every bot method that misses its bot throws `not_found`. A write that changes nothing logs no event. */
export interface Bots {
	companion(): Companion;
	/** The companion's picked bot (if any), effective soul, profile, and memory notes. */
	companionRuntime(): CompanionRuntime;
	/** A skill missing from the library is `invalid_request` at `profile.skills.<i>`. A missing botId is `not_found`. */
	saveCompanion(input: CompanionInput): Promise<Companion>;
	/** Ordered by name. */
	listBots(): BotSummary[];
	getBot(id: BotId): Bot;
	/** The same skill check as `saveCompanion`. A taken name, ignoring case, is a `conflict`. */
	createBot(input: BotInput): Promise<Bot>;
	/** Replaces the name, model, soul, home project, and profile, with the same checks as `createBot`. */
	saveBot(id: BotId, input: BotInput): Promise<Bot>;
	/** Idempotent. Deletes the bot's memory and avatar file in the same operation. */
	deleteBot(id: BotId): void;
	/** Validates and stores an uploaded avatar image for the bot. */
	setAvatar(id: BotId, bytes: Uint8Array, declaredType?: string): Promise<Bot>;
	/** Reads the bot's stored avatar image, or throws `not_found` if the bot or avatar is missing. */
	getAvatar(id: BotId): Promise<BotAvatarFile>;
	/** Removes the bot's avatar image. Idempotent when the bot has no avatar. */
	deleteAvatar(id: BotId): Promise<Bot>;
	/** A note name the bot already has, ignoring case, is a `conflict`. */
	addNote(id: BotId, input: NoteInput, source?: MemoryNoteSource): MemoryNote;
	editNote(
		id: BotId,
		noteId: MemoryNoteId,
		input: NoteInput,
		source?: MemoryNoteSource,
	): MemoryNote;
	/** Adds or updates a note by name (ignoring case), used by bot tools to record learned notes. */
	upsertNoteByName(
		id: BotId,
		input: NoteInput,
		source: MemoryNoteSource,
	): MemoryNote;
	/** Idempotent for a missing note. */
	deleteNote(id: BotId, noteId: MemoryNoteId): void;
}

export function createBots(deps: {
	readonly db: Database;
	readonly library: SkillsLibrary;
	readonly avatars: AvatarStore;
}): Bots {
	const { db, library, avatars } = deps;
	const changed = (botId: BotId): ServerEvent[] => [
		{ type: "bot.changed", botId },
	];

	const requireSkills = async (profile: BotProfile) => {
		const present = await Promise.all(profile.skills.map(library.has));
		const issues = profile.skills.flatMap((ref, index) =>
			present[index]
				? []
				: [
						{
							path: `profile.skills.${index}`,
							message: `skills/${ref} has no SKILL.md`,
						},
					],
		);
		if (issues.length > 0) {
			throw new ApiError({
				code: "invalid_request",
				message: "the skills library is missing a listed skill",
				issues,
			});
		}
	};

	const requireBot = (read: Reader, id: BotId) => {
		const row = read.select().from(bots).where(eq(bots.id, id)).get();
		if (!row) throw new ApiError(notFound("bot").error);
		return row;
	};

	const requireProject = (read: Reader, id: ProjectId) => {
		const row = read
			.select({ id: projects.id })
			.from(projects)
			.where(eq(projects.id, id))
			.get();
		if (!row) throw new ApiError(notFound("project").error);
	};

	// SQLite's lower() folds only ASCII, so the comparison runs here.
	const requireFreeName = (read: Reader, name: string, self?: BotId) => {
		const folded = foldName(name);
		const taken = read
			.select({ name: bots.name })
			.from(bots)
			.where(self === undefined ? undefined : ne(bots.id, self))
			.all()
			.find((row) => foldName(row.name) === folded);
		if (taken) {
			throw new ApiError({
				code: "conflict",
				message: `a bot named ${taken.name} already exists`,
			});
		}
	};

	const requireFreeNoteName = (
		read: Reader,
		id: BotId,
		name: string,
		self?: MemoryNoteId,
	) => {
		const taken = read
			.select({ name: memoryNotes.name })
			.from(memoryNotes)
			.where(
				and(
					eq(memoryNotes.botId, id),
					eq(sql`lower(${memoryNotes.name})`, sql`lower(${name})`),
					self === undefined ? undefined : ne(memoryNotes.id, self),
				),
			)
			.get();
		if (taken) {
			throw new ApiError({
				code: "conflict",
				message: `the bot already has a note named ${taken.name}`,
			});
		}
	};

	const toSummary = (row: {
		id: BotId;
		name: string;
		model: string | null;
		homeProjectId: ProjectId | null;
		avatarFile: string | null;
	}): BotSummary => {
		const avatarUrl = botAvatarUrl(row.id, row.avatarFile);
		return {
			id: row.id,
			name: row.name,
			...(row.model === null ? {} : { model: row.model }),
			...(row.homeProjectId === null
				? {}
				: { homeProjectId: row.homeProjectId }),
			...(avatarUrl === undefined ? {} : { avatarUrl }),
		};
	};

	const readNotes = (read: Reader, id: BotId): MemoryNote[] =>
		read
			.select({
				id: memoryNotes.id,
				name: memoryNotes.name,
				body: memoryNotes.body,
				source: memoryNotes.source,
				updatedAt: memoryNotes.updatedAt,
			})
			.from(memoryNotes)
			.where(eq(memoryNotes.botId, id))
			.orderBy(asc(sql`lower(${memoryNotes.name})`))
			.all();

	const getBot = (id: BotId): Bot => {
		const row = requireBot(db.read, id);
		const avatarUrl = botAvatarUrl(row.id, row.avatarFile);
		return {
			id,
			name: row.name,
			...(row.model === null ? {} : { model: row.model }),
			soul: row.soul,
			...(row.homeProjectId === null
				? {}
				: { homeProjectId: row.homeProjectId }),
			...(avatarUrl === undefined ? {} : { avatarUrl }),
			profile: BotProfile.parse(row.profile),
			memory: readNotes(db.read, id),
		};
	};

	const readCompanionRuntime = (read: Reader): CompanionRuntime => {
		const row = read.select().from(companionTable).get();
		if (row?.botId != null) {
			const botRow = read
				.select()
				.from(bots)
				.where(eq(bots.id, row.botId))
				.get();
			if (botRow) {
				return {
					bot: toSummary(botRow),
					soul: botRow.soul,
					profile: BotProfile.parse(botRow.profile),
					memory: readNotes(read, botRow.id),
				};
			}
		}
		return {
			soul: "",
			profile: row ? BotProfile.parse(row.profile) : emptyProfile,
			memory: [],
		};
	};

	const readCompanion = (read: Reader): Companion => {
		const runtime = readCompanionRuntime(read);
		return {
			...(runtime.bot === undefined ? {} : { bot: runtime.bot }),
			profile: runtime.profile,
		};
	};

	return {
		companion() {
			return readCompanion(db.read);
		},

		companionRuntime() {
			return readCompanionRuntime(db.read);
		},

		async saveCompanion(input) {
			const nextProfile = "profile" in input ? input.profile : undefined;
			const nextBotId = "botId" in input ? input.botId : undefined;
			if (nextProfile !== undefined) {
				await requireSkills(nextProfile);
			}
			return db.commit((tx) => {
				if (nextBotId !== undefined && nextBotId !== null) {
					requireBot(tx, nextBotId);
				}
				const row = tx.select().from(companionTable).get();
				const storedProfile = row?.profile ?? emptyProfile;
				const storedBotId = row?.botId ?? null;
				const profile = nextProfile ?? storedProfile;
				const botId = nextBotId === undefined ? storedBotId : nextBotId;
				const profileChanged = !sameJson(storedProfile, profile);
				const botChanged = storedBotId !== botId;
				if (!profileChanged && !botChanged) {
					return { value: readCompanion(tx), events: [] };
				}
				tx.insert(companionTable)
					.values({ id: 1, profile, botId })
					.onConflictDoUpdate({
						target: companionTable.id,
						set: { profile, botId },
					})
					.run();
				return {
					value: readCompanion(tx),
					events: [{ type: "companion.changed" }],
				};
			});
		},

		listBots() {
			return db.read
				.select({
					id: bots.id,
					name: bots.name,
					model: bots.model,
					homeProjectId: bots.homeProjectId,
					avatarFile: bots.avatarFile,
				})
				.from(bots)
				.orderBy(asc(sql`lower(${bots.name})`))
				.all()
				.map(toSummary);
		},

		getBot,

		async createBot(input) {
			await requireSkills(input.profile);
			const id = BotId.parse(randomUUID());
			const model = input.model ?? null;
			const soul = input.soul ?? "";
			const homeProjectId = input.homeProjectId ?? null;
			db.commit((tx) => {
				requireFreeName(tx, input.name);
				if (homeProjectId !== null) requireProject(tx, homeProjectId);
				tx.insert(bots)
					.values({
						id,
						name: input.name,
						model,
						soul,
						homeProjectId,
						avatarFile: null,
						avatarMediaType: null,
						profile: input.profile,
					})
					.run();
				return { value: undefined, events: changed(id) };
			});
			return getBot(id);
		},

		async saveBot(id, input) {
			requireBot(db.read, id);
			await requireSkills(input.profile);
			const model = input.model ?? null;
			db.commit((tx) => {
				const row = requireBot(tx, id);
				const soul = input.soul === undefined ? row.soul : input.soul;
				const homeProjectId =
					input.homeProjectId === undefined
						? row.homeProjectId
						: input.homeProjectId;
				if (
					row.name === input.name &&
					row.model === model &&
					row.soul === soul &&
					row.homeProjectId === homeProjectId &&
					sameJson(row.profile, input.profile)
				) {
					return { value: undefined, events: [] };
				}
				requireFreeName(tx, input.name, id);
				if (homeProjectId !== null) requireProject(tx, homeProjectId);
				tx.update(bots)
					.set({
						name: input.name,
						model,
						soul,
						homeProjectId,
						profile: input.profile,
					})
					.where(eq(bots.id, id))
					.run();
				return { value: undefined, events: changed(id) };
			});
			return getBot(id);
		},

		deleteBot(id) {
			const deletedAvatar = db.commit((tx) => {
				const existing = tx
					.select({ avatarFile: bots.avatarFile })
					.from(bots)
					.where(eq(bots.id, id))
					.get();
				const wasCompanion =
					tx.select({ botId: companionTable.botId }).from(companionTable).get()
						?.botId === id;
				if (wasCompanion) {
					tx.update(companionTable)
						.set({ botId: null })
						.where(eq(companionTable.id, 1))
						.run();
				}
				tx.delete(memoryNotes).where(eq(memoryNotes.botId, id)).run();
				const { changes } = tx.delete(bots).where(eq(bots.id, id)).run();
				const events: ServerEvent[] = [
					...(changes > 0 ? changed(id) : []),
					...(wasCompanion ? [{ type: "companion.changed" as const }] : []),
				];
				return { value: existing?.avatarFile ?? null, events };
			});
			if (deletedAvatar !== null) {
				void avatars.remove(deletedAvatar);
			}
		},

		async setAvatar(id, bytes, declaredType) {
			requireBot(db.read, id);
			const mediaType = validateAvatarUpload(bytes, declaredType);
			const nextFile = await avatars.save(id, bytes, mediaType);
			let previousFile: string | null = null;
			try {
				previousFile = db.commit((tx) => {
					const row = requireBot(tx, id);
					if (
						row.avatarFile === nextFile &&
						row.avatarMediaType === mediaType
					) {
						return { value: null, events: [] };
					}
					tx.update(bots)
						.set({ avatarFile: nextFile, avatarMediaType: mediaType })
						.where(eq(bots.id, id))
						.run();
					return { value: row.avatarFile, events: changed(id) };
				});
			} catch (error) {
				await avatars.remove(nextFile);
				throw error;
			}
			if (previousFile !== null && previousFile !== nextFile) {
				await avatars.remove(previousFile);
			}
			return getBot(id);
		},

		async getAvatar(id) {
			const row = requireBot(db.read, id);
			if (row.avatarFile === null || row.avatarMediaType === null) {
				throw new ApiError(notFound("avatar").error);
			}
			const bytes = await avatars.read(row.avatarFile);
			if (bytes === undefined) {
				throw new ApiError(notFound("avatar").error);
			}
			return {
				bytes,
				mediaType: row.avatarMediaType as AvatarMediaType,
			};
		},

		async deleteAvatar(id) {
			const previousFile = db.commit((tx) => {
				const row = requireBot(tx, id);
				if (row.avatarFile === null && row.avatarMediaType === null) {
					return { value: null, events: [] };
				}
				tx.update(bots)
					.set({ avatarFile: null, avatarMediaType: null })
					.where(eq(bots.id, id))
					.run();
				return { value: row.avatarFile, events: changed(id) };
			});
			if (previousFile !== null) {
				await avatars.remove(previousFile);
			}
			return getBot(id);
		},

		addNote(id, input, source = "user") {
			return db.commit((tx) => {
				requireBot(tx, id);
				requireFreeNoteName(tx, id, input.name);
				const note: MemoryNote = {
					id: MemoryNoteId.parse(randomUUID()),
					...input,
					source,
					updatedAt: new Date().toISOString(),
				};
				tx.insert(memoryNotes)
					.values({ ...note, botId: id })
					.run();
				return { value: note, events: changed(id) };
			});
		},

		editNote(id, noteId, input, source = "user") {
			return db.commit((tx) => {
				requireBot(tx, id);
				const where = and(
					eq(memoryNotes.id, noteId),
					eq(memoryNotes.botId, id),
				);
				const row = tx.select().from(memoryNotes).where(where).get();
				if (!row) throw new ApiError(notFound("memory note").error);
				if (
					row.name === input.name &&
					row.body === input.body &&
					row.source === source
				) {
					const { botId: _, ...note } = row;
					return { value: note, events: [] };
				}
				requireFreeNoteName(tx, id, input.name, noteId);
				const note: MemoryNote = {
					id: noteId,
					...input,
					source,
					updatedAt: new Date().toISOString(),
				};
				tx.update(memoryNotes).set(note).where(where).run();
				return { value: note, events: changed(id) };
			});
		},

		upsertNoteByName(id, input, source) {
			return db.commit((tx) => {
				requireBot(tx, id);
				const existing = tx
					.select()
					.from(memoryNotes)
					.where(
						and(
							eq(memoryNotes.botId, id),
							eq(sql`lower(${memoryNotes.name})`, sql`lower(${input.name})`),
						),
					)
					.get();
				if (existing) {
					if (
						existing.name === input.name &&
						existing.body === input.body &&
						existing.source === source
					) {
						const { botId: _, ...note } = existing;
						return { value: note, events: [] };
					}
					const note: MemoryNote = {
						id: existing.id,
						name: input.name,
						body: input.body,
						source,
						updatedAt: new Date().toISOString(),
					};
					tx.update(memoryNotes)
						.set(note)
						.where(eq(memoryNotes.id, existing.id))
						.run();
					return { value: note, events: changed(id) };
				}
				const note: MemoryNote = {
					id: MemoryNoteId.parse(randomUUID()),
					...input,
					source,
					updatedAt: new Date().toISOString(),
				};
				tx.insert(memoryNotes)
					.values({ ...note, botId: id })
					.run();
				return { value: note, events: changed(id) };
			});
		},

		deleteNote(id, noteId) {
			db.commit((tx) => {
				requireBot(tx, id);
				const { changes } = tx
					.delete(memoryNotes)
					.where(and(eq(memoryNotes.id, noteId), eq(memoryNotes.botId, id)))
					.run();
				return { value: undefined, events: changes > 0 ? changed(id) : [] };
			});
		},
	};
}

function foldName(name: string): string {
	return name.normalize("NFC").toLowerCase();
}

function sameJson(stored: unknown, next: unknown): boolean {
	return JSON.stringify(stored) === JSON.stringify(next);
}
