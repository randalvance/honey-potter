import { Button } from "@primepaw/ui";
import {
	CheckIcon,
	FilePlusIcon,
	GitCompareIcon,
	LinkIcon,
	type LucideIcon,
} from "lucide-react";

import { type Finding, findings } from "@/data/notes";
import { settledKey, useNotes } from "@/data/notes-store";

import { NoteText } from "./note-text";

const kinds: Record<Finding["kind"], { label: string; icon: LucideIcon }> = {
	contradiction: { label: "Pages disagree", icon: GitCompareIcon },
	missing: { label: "Missing page", icon: FilePlusIcon },
	orphan: { label: "Nothing links here", icon: LinkIcon },
};

/** One thing a check turned up, and the choices that settle it. */
export function FindingCard({
	id,
	messageId,
}: {
	id: string;
	messageId: string;
}) {
	const { pages, settled, settle } = useNotes();
	const finding = findings.find((f) => f.id === id);
	if (!finding) return null;
	const key = settledKey(messageId, id);
	const outcome =
		settled[key] ?? (finding.applies(pages) ? undefined : "Settled since");
	const { label, icon: Icon } = kinds[finding.kind];
	return (
		<article
			aria-label={finding.title}
			className="space-y-2 rounded-xl border bg-card p-3"
		>
			<p className="flex items-center gap-1.5 text-xs text-muted-foreground">
				<Icon aria-hidden className="size-3.5" />
				{label}
			</p>
			<h2 className="text-sm font-medium">{finding.title}</h2>
			<div className="text-sm">
				<NoteText>{finding.detail}</NoteText>
			</div>
			<div
				className="flex min-h-7 flex-wrap items-center gap-2"
				aria-live="polite"
			>
				{outcome ? (
					<p className="flex items-center gap-1.5 text-xs text-muted-foreground">
						<CheckIcon aria-hidden className="size-3.5" />
						{outcome}
					</p>
				) : (
					finding.options.map((option) => (
						<Button
							key={option.label}
							variant={option.edits.length ? "outline" : "ghost"}
							size="sm"
							onClick={() => settle(key, finding.title, option)}
						>
							{option.label}
						</Button>
					))
				)}
			</div>
		</article>
	);
}
