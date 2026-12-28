import { randomUUID } from "node:crypto";
import { asc, eq, ne, sql } from "drizzle-orm";
import type { Database, Reader } from "../../db.ts";
import type { ServerEvent } from "../../events.ts";
import { ApiError, notFound } from "../../http.ts";
import { defaultPlaybookRules } from "../factories/model.ts";
import { factories } from "../factories/schema.ts";
import { workflowOf } from "../workflows/store.ts";
import {
	Playbook,
	PlaybookId,
	type PlaybookInput,
	seedPlaybooks,
	validatePlaybookBriefs,
} from "./model.ts";
import { playbooks } from "./schema.ts";

export interface Playbooks {
	/** In the order they were stored. */
	list(): Playbook[];
	/** Throws `not_found` for a missing playbook. */
	get(id: PlaybookId): Playbook;
	/** Throws `not_found` for a missing workflow, `invalid_request` for bad briefs, and `conflict` for a taken name ignoring case. */
	create(input: PlaybookInput): Playbook;
	/** Replaces the playbook's fields with the same checks as `create`. */
	update(id: PlaybookId, input: PlaybookInput): Playbook;
	/** Idempotent for a missing playbook. Throws `conflict` when a factory uses it as its default. */
	remove(id: PlaybookId): void;
}

type PlaybookRow = typeof playbooks.$inferSelect;

/** Stores the seed playbooks once, after the seed workflows exist. */
export function createPlaybooks(deps: { readonly db: Database }): Playbooks {
	const { db } = deps;
	const changed = (playbookId: PlaybookId): ServerEvent[] => [
		{ type: "playbook.changed", playbookId },
	];

	db.commit((tx) => {
		const at = new Date().toISOString();
		for (const playbook of seedPlaybooks) {
			tx.insert(playbooks)
				.values({
					id: playbook.id,
					name: playbook.name,
					fits: playbook.fits,
					workflowId: playbook.workflow,
					briefs: playbook.briefs,
					createdAt: at,
					updatedAt: at,
				})
				.onConflictDoNothing()
				.run();
		}
		return { value: undefined, events: [] };
	});

	// SQLite's lower() folds only ASCII, so the comparison runs here.
	const requireFreeName = (read: Reader, name: string, self?: PlaybookId) => {
		const folded = foldName(name);
		const taken = read
			.select({ name: playbooks.name })
			.from(playbooks)
			.where(self === undefined ? undefined : ne(playbooks.id, self))
			.all()
			.find((row) => foldName(row.name) === folded);
		if (taken) {
			throw new ApiError({
				code: "conflict",
				message: `a playbook named ${taken.name} already exists`,
			});
		}
	};

	const requireValidInput = (
		read: Reader,
		input: PlaybookInput,
		self?: PlaybookId,
	) => {
		const workflow = workflowOf(read, input.workflow);
		const issues = validatePlaybookBriefs(input.briefs, workflow);
		if (issues.length > 0) {
			throw new ApiError({
				code: "invalid_request",
				message: "invalid playbook briefs",
				issues,
			});
		}
		requireFreeName(read, input.name, self);
	};

	return {
		list() {
			return allPlaybooks(db.read);
		},

		get(id) {
			return playbookOf(db.read, id);
		},

		create(input) {
			const id = PlaybookId.parse(randomUUID());
			return db.commit((tx) => {
				requireValidInput(tx, input);
				const at = new Date().toISOString();
				tx.insert(playbooks)
					.values({
						id,
						name: input.name,
						fits: input.fits,
						workflowId: input.workflow,
						briefs: input.briefs,
						createdAt: at,
						updatedAt: at,
					})
					.run();
				return { value: playbookOf(tx, id), events: changed(id) };
			});
		},

		update(id, input) {
			return db.commit((tx) => {
				const existing = tx
					.select()
					.from(playbooks)
					.where(eq(playbooks.id, id))
					.get();
				if (!existing) throw new ApiError(notFound("playbook").error);
				requireValidInput(tx, input, id);
				if (
					existing.name === input.name &&
					existing.fits === input.fits &&
					existing.workflowId === input.workflow &&
					JSON.stringify(existing.briefs) === JSON.stringify(input.briefs)
				) {
					return { value: toPlaybook(existing), events: [] };
				}
				tx.update(playbooks)
					.set({
						name: input.name,
						fits: input.fits,
						workflowId: input.workflow,
						briefs: input.briefs,
						updatedAt: new Date().toISOString(),
					})
					.where(eq(playbooks.id, id))
					.run();
				return { value: playbookOf(tx, id), events: changed(id) };
			});
		},

		remove(id) {
			db.commit((tx) => {
				const used = tx
					.select({ id: factories.id })
					.from(factories)
					.where(eq(factories.defaultPlaybookId, id))
					.get();
				if (used) {
					throw new ApiError({
						code: "conflict",
						message: "a factory uses this playbook as its default",
					});
				}
				const ruleUsed = tx
					.select({ id: factories.id, playbookRules: factories.playbookRules })
					.from(factories)
					.all()
					.find((row) =>
						(row.playbookRules ?? defaultPlaybookRules).some(
							(rule) => rule.playbookId === id,
						),
					);
				if (ruleUsed) {
					throw new ApiError({
						code: "conflict",
						message: "a factory's playbook rules reference this playbook",
					});
				}
				const { changes } = tx
					.delete(playbooks)
					.where(eq(playbooks.id, id))
					.run();
				return { value: undefined, events: changes > 0 ? changed(id) : [] };
			});
		},
	};
}

export function allPlaybooks(read: Reader): Playbook[] {
	return read
		.select()
		.from(playbooks)
		.orderBy(asc(sql`rowid`))
		.all()
		.map(toPlaybook);
}

export function playbookOf(read: Reader, id: PlaybookId): Playbook {
	const row = read.select().from(playbooks).where(eq(playbooks.id, id)).get();
	if (!row) throw new ApiError(notFound("playbook").error);
	return toPlaybook(row);
}

function toPlaybook(row: PlaybookRow): Playbook {
	return Playbook.parse({
		id: row.id,
		name: row.name,
		fits: row.fits,
		workflow: row.workflowId,
		briefs: row.briefs,
	});
}

function foldName(name: string): string {
	return name.normalize("NFC").toLowerCase();
}
