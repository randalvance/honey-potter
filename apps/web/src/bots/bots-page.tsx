import type { BotProfile } from "@honeypot/server/api";
import { Badge, Button } from "@primepaw/ui";
import { useQuery } from "@tanstack/react-query";
import { Link, NavLink, Outlet } from "react-router";
import { modelLabel } from "@/bots/model-picker";
import { BotAvatar } from "@/components/bot-avatar";
import { botQueries, settingsQueries } from "@/lib/queries";
import { FormError } from "@/projects/form-error";

export function BotsPage() {
	const companion = useQuery(botQueries.companion());
	const bots = useQuery(botQueries.bots.list());
	const models = useQuery(settingsQueries.models());
	return (
		<div className="flex gap-8">
			<div className="flex w-80 shrink-0 flex-col gap-6">
				<div className="flex items-center justify-between">
					<h1 className="font-heading text-2xl font-semibold">Bots</h1>
					<Button asChild>
						<Link to="new">New bot</Link>
					</Button>
				</div>
				<section
					aria-label="The companion"
					className="flex flex-col gap-3 rounded-lg border p-3"
				>
					<div>
						<h2 className="font-heading text-lg font-semibold">
							The companion
						</h2>
						<p className="text-sm text-muted-foreground">
							{companion.data?.bot
								? `Using bot ${companion.data.bot.name} (profile, soul, and memory).`
								: "Pick a bot in settings, or configure a custom profile."}
						</p>
					</div>
					<FormError error={companion.error} />
					{companion.data && (
						<ProfileSummary profile={companion.data.profile} />
					)}
					<div>
						<Button asChild variant="outline" size="sm">
							<Link to="companion">Edit companion profile</Link>
						</Button>
					</div>
				</section>
				<section className="flex flex-col gap-2">
					<h2 className="font-heading text-lg font-semibold">Bots</h2>
					<FormError error={bots.error} />
					{bots.data?.length === 0 && (
						<p className="text-muted-foreground">No bots yet.</p>
					)}
					<ul aria-label="Bots" className="flex flex-col gap-1">
						{bots.data?.map((bot) => (
							<li key={bot.id}>
								<Button
									asChild
									variant="ghost"
									className="w-full justify-between gap-2 aria-[current=page]:bg-muted"
								>
									<NavLink to={bot.id}>
										<span className="flex min-w-0 items-center gap-2">
											<span aria-hidden="true" className="inline-flex shrink-0">
												<BotAvatar
													name={bot.name}
													avatarUrl={bot.avatarUrl}
													size="sm"
												/>
											</span>
											<span className="truncate">{bot.name}</span>
										</span>
										{bot.model && (
											<Badge
												variant="outline"
												className="ml-2 shrink-0 text-[10px]"
											>
												{modelLabel(bot.model, models.data)}
											</Badge>
										)}
									</NavLink>
								</Button>
							</li>
						))}
					</ul>
				</section>
			</div>
			<div className="min-w-0 max-w-2xl flex-1">
				<Outlet />
			</div>
		</div>
	);
}

export function BotsIndex() {
	return (
		<p className="text-muted-foreground">
			Pick the companion or a bot to edit its profile.
		</p>
	);
}

function ProfileSummary({ profile }: { profile: BotProfile }) {
	const servers = Object.entries(profile.mcpServers);
	return (
		<div className="flex flex-col gap-2 text-sm">
			<div>
				<p className="font-medium">Skills</p>
				<ul aria-label="Companion skills" className="font-mono">
					{profile.skills.map((ref) => (
						<li key={ref}>skills/{ref}</li>
					))}
				</ul>
				{profile.skills.length === 0 && (
					<p className="text-muted-foreground">None</p>
				)}
			</div>
			<div>
				<p className="font-medium">MCP servers</p>
				<ul aria-label="Companion MCP servers" className="font-mono">
					{servers.map(([name, server]) => (
						<li key={name}>
							{name} · {server.type ?? "stdio"}
						</li>
					))}
				</ul>
				{servers.length === 0 && <p className="text-muted-foreground">None</p>}
			</div>
		</div>
	);
}
