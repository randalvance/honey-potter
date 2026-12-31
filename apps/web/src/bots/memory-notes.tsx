import type { Bot, MemoryNote } from "@honey-potter/server/api";
import { Badge, Button, Input, Textarea } from "@primepaw/ui";
import { useMutation } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Field } from "@/components/field";
import { client, unwrap } from "@/lib/api";
import { FormError } from "@/projects/form-error";

const memoryApi = client.api.bots[":botId"].memory;

export function MemoryNotes({ bot }: { bot?: Bot }) {
	return (
		<section className="flex flex-col gap-3">
			<h3 className="font-heading text-lg font-semibold">Memory</h3>
			<p className="text-sm text-muted-foreground">
				Named markdown notes the bot reads at the start of a session and can add
				to.
			</p>
			{bot ? (
				<>
					<ul aria-label="Memory notes" className="flex flex-col gap-2">
						{bot.memory.map((note) => (
							<NoteItem key={note.id} bot={bot} note={note} />
						))}
					</ul>
					<NoteForm bot={bot} labelPrefix="Note" action="Add note" />
				</>
			) : (
				<p className="text-sm">Save the bot to add notes.</p>
			)}
		</section>
	);
}

function NoteItem({ bot, note }: { bot: Bot; note: MemoryNote }) {
	const [editing, setEditing] = useState(false);
	const remove = useMutation({
		mutationFn: () =>
			unwrap(
				memoryApi[":noteId"].$delete({
					param: { botId: bot.id, noteId: note.id },
				}),
			),
	});
	if (editing) {
		return (
			<li className="rounded-lg border p-3">
				<NoteForm
					bot={bot}
					note={note}
					labelPrefix={`Edit ${note.name}`}
					action="Save note"
					onDone={() => setEditing(false)}
				/>
			</li>
		);
	}
	return (
		<li className="flex flex-col gap-2 rounded-lg border p-3">
			<div className="flex items-start justify-between gap-3">
				<div>
					<p className="font-mono text-sm">
						memory/{bot.name.toLowerCase()}/{note.name}.md
					</p>
					<p className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
						{note.source === "bot" ? (
							<Badge variant="secondary" className="text-[10px]">
								written by bot
							</Badge>
						) : (
							<span>written by you</span>
						)}
						<span>· {new Date(note.updatedAt).toLocaleString()}</span>
					</p>
				</div>
				<div className="flex gap-1">
					<Button
						variant="ghost"
						size="xs"
						aria-label={`Edit ${note.name}`}
						onClick={() => setEditing(true)}
					>
						Edit
					</Button>
					<Button
						variant="ghost"
						size="xs"
						aria-label={`Delete ${note.name}`}
						disabled={remove.isPending}
						onClick={() => remove.mutate()}
					>
						Delete
					</Button>
				</div>
			</div>
			<p className="whitespace-pre-wrap text-sm">{note.body}</p>
			<FormError error={remove.error} />
		</li>
	);
}

function NoteForm(props: {
	bot: Bot;
	note?: MemoryNote;
	labelPrefix: string;
	action: string;
	onDone?: () => void;
}) {
	const { bot, note, labelPrefix, action, onDone } = props;
	const [name, setName] = useState(note?.name ?? "");
	const [body, setBody] = useState(note?.body ?? "");
	const save = useMutation({
		mutationFn: () =>
			note
				? unwrap(
						memoryApi[":noteId"].$put({
							param: { botId: bot.id, noteId: note.id },
							json: { name, body },
						}),
					)
				: unwrap(
						memoryApi.$post({
							param: { botId: bot.id },
							json: { name, body },
						}),
					),
		onSuccess: () => {
			if (onDone) return onDone();
			setName("");
			setBody("");
		},
	});
	const submit = (event: FormEvent) => {
		event.preventDefault();
		save.mutate();
	};
	const prefix = labelPrefix.toLowerCase().replace(/\W+/g, "-");
	return (
		<form onSubmit={submit} className="flex flex-col gap-2">
			<Field id={`${prefix}-name`} label={`${labelPrefix} name`}>
				<Input
					id={`${prefix}-name`}
					placeholder="conventions"
					value={name}
					onChange={(e) => setName(e.target.value)}
				/>
			</Field>
			<Field id={`${prefix}-body`} label={`${labelPrefix} body`}>
				<Textarea
					id={`${prefix}-body`}
					value={body}
					onChange={(e) => setBody(e.target.value)}
				/>
			</Field>
			<div className="flex gap-2">
				<Button type="submit" disabled={save.isPending}>
					{action}
				</Button>
				{onDone && (
					<Button type="button" variant="ghost" onClick={onDone}>
						Cancel
					</Button>
				)}
			</div>
			<FormError error={save.error} />
		</form>
	);
}
