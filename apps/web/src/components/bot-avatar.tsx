import { AgentAvatar, type AgentAvatarSize } from "@primepaw/ui";
import { resolveApiUrl } from "@/lib/api";

const palette = [
	"#4f46e5",
	"#0891b2",
	"#059669",
	"#d97706",
	"#e11d48",
	"#7c3aed",
	"#2563eb",
	"#0d9488",
] as const;

function colorFor(name: string): string {
	let hash = 0;
	for (let index = 0; index < name.length; index++) {
		hash = (hash * 31 + name.charCodeAt(index)) >>> 0;
	}
	return palette[hash % palette.length] ?? "#64748b";
}

export function BotAvatar({
	name,
	avatarUrl,
	size = "md",
	active,
	className,
}: {
	name: string;
	avatarUrl?: string;
	size?: AgentAvatarSize;
	active?: boolean;
	className?: string;
}) {
	return (
		<AgentAvatar
			name={name}
			color={colorFor(name)}
			photo={avatarUrl ? resolveApiUrl(avatarUrl) : undefined}
			size={size}
			active={active}
			className={className}
		/>
	);
}
