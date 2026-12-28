import { desc, eq } from "drizzle-orm";
import type { Database } from "../../db.ts";
import { Seq, StoredEvent } from "../../events.ts";
import { events as eventRows } from "../../schema.ts";
import type { ChatId } from "../chat/model.ts";
import type { CompanionActionEntry } from "./actions.ts";

/** Reads companion action events from the append-only event log, newest first. */
export function listCompanionActions(
	db: Database,
	filter: { readonly chatId?: ChatId; readonly limit?: number } = {},
): CompanionActionEntry[] {
	const limit = filter.limit ?? 100;
	const rows = db.read
		.select()
		.from(eventRows)
		.where(eq(eventRows.type, "companion.action"))
		.orderBy(desc(eventRows.seq))
		.limit(filter.chatId === undefined ? limit : 500)
		.all();
	const actions: CompanionActionEntry[] = [];
	for (const row of rows) {
		const parsed = StoredEvent.safeParse({
			...row.data,
			type: row.type,
			seq: Seq.parse(row.seq),
			at: row.at,
		});
		if (!parsed.success || parsed.data.type !== "companion.action") continue;
		const event = parsed.data;
		if (filter.chatId !== undefined && event.chatId !== filter.chatId) continue;
		actions.push({
			seq: event.seq,
			at: event.at,
			chatId: event.chatId,
			...(event.requestId === undefined ? {} : { requestId: event.requestId }),
			...(event.callId === undefined ? {} : { callId: event.callId }),
			tool: event.tool,
			summary: event.summary,
			status: event.status,
			...(event.note === undefined ? {} : { note: event.note }),
			...(event.detail === undefined ? {} : { detail: event.detail }),
		});
		if (actions.length >= limit) break;
	}
	return actions;
}
