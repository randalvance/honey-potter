import type {
	ChatId,
	CompanionActionEntry,
	CompanionActionStatus,
} from "@honeypot/server/api";
import { Badge } from "@primepaw/ui";
import { useQuery } from "@tanstack/react-query";
import { agentQueries } from "@/lib/queries";
import { ago } from "@/permissions/words";
import { FormError } from "@/projects/form-error";

const statusLabel: Record<CompanionActionStatus, string> = {
	confirmed: "Confirmed",
	declined: "Declined",
	withdrawn: "Withdrawn",
	executed: "Executed",
	failed: "Failed",
};

const statusVariant: Record<
	CompanionActionStatus,
	"default" | "secondary" | "destructive" | "outline"
> = {
	confirmed: "outline",
	declined: "secondary",
	withdrawn: "secondary",
	executed: "default",
	failed: "destructive",
};

export function CompanionActionHistory({
	onSelectChat,
}: {
	onSelectChat?: (chatId: ChatId) => void;
}) {
	const query = useQuery(agentQueries.companionActions());
	if (query.error) return <FormError error={query.error} />;
	const actions = (query.data ?? []) as CompanionActionEntry[];
	if (actions.length === 0) {
		return (
			<p className="text-sm text-muted-foreground">
				No companion actions yet. Confirmed, declined, and executed actions
				appear here.
			</p>
		);
	}
	return (
		<ul
			aria-label="Companion action history"
			className="flex flex-col divide-y rounded-lg border"
		>
			{actions.map((entry) => (
				<li key={entry.seq} className="flex flex-col gap-1 px-3 py-2.5 text-sm">
					<div className="flex flex-wrap items-center gap-2">
						<Badge variant={statusVariant[entry.status]}>
							{statusLabel[entry.status]}
						</Badge>
						<span className="font-medium">{entry.summary}</span>
						<span className="ml-auto font-mono text-xs text-muted-foreground">
							#{entry.seq} · {ago(entry.at)} ago
						</span>
					</div>
					{entry.detail && (
						<p className="text-xs text-muted-foreground">{entry.detail}</p>
					)}
					{entry.note && (
						<p className="text-xs text-muted-foreground">
							Note: “{entry.note}”
						</p>
					)}
					{onSelectChat && (
						<div>
							<button
								type="button"
								onClick={() => onSelectChat(entry.chatId)}
								className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
							>
								Open thread
							</button>
						</div>
					)}
				</li>
			))}
		</ul>
	);
}
