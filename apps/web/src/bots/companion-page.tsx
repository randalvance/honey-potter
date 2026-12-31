import type { BotId, BotProfile, BotSummary } from "@honey-potter/server/api";
import {
	Badge,
	Button,
	Label,
	NativeSelect,
	NativeSelectOption,
	Section,
} from "@primepaw/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Link } from "react-router";
import { modelLabel } from "@/bots/model-picker";
import {
	fromDraft,
	hasRepeatedName,
	issuesOf,
	ProfileFields,
	profilePaths,
	SaveError,
	toDraft,
} from "@/bots/profile-fields";
import { client, unwrap } from "@/lib/api";
import { botKeys, botQueries, settingsQueries } from "@/lib/queries";
import { BotPermissions } from "@/permissions/bot-permissions";
import { FormError } from "@/projects/form-error";

export function CompanionPage() {
	const companion = useQuery(botQueries.companion());
	const bots = useQuery(botQueries.bots.list());
	if (companion.error) return <FormError error={companion.error} />;
	if (!companion.data) return <p className="text-muted-foreground">Loading…</p>;
	const picked = companion.data.bot;
	return (
		<div className="flex flex-col gap-8">
			<CompanionBotPicker
				key={picked?.id ?? "none"}
				picked={picked}
				bots={bots.data ?? []}
			/>
			{picked ? (
				<PickedBotSummary bot={picked} />
			) : (
				<CompanionEditor saved={companion.data.profile} />
			)}
			<BotPermissions
				subject="companion"
				name={picked ? `${picked.name} (Companion)` : "The companion"}
			/>
		</div>
	);
}

function CompanionBotPicker({
	picked,
	bots,
}: {
	picked?: BotSummary;
	bots: readonly BotSummary[];
}) {
	const queryClient = useQueryClient();
	const [selected, setSelected] = useState<string>(picked?.id ?? "");
	const save = useMutation({
		mutationFn: (botId: BotId | null) =>
			unwrap(client.api.companion.$put({ json: { botId } })),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: botKeys.companion });
		},
	});
	const submit = (event: FormEvent) => {
		event.preventDefault();
		save.mutate(selected === "" ? null : (selected as BotId));
	};
	return (
		<Section
			title="Companion bot"
			description="Pick one bot to serve as the companion. Its profile, soul, and memory notes are used in the command panel."
		>
			<form onSubmit={submit} className="flex flex-wrap items-end gap-3">
				<div className="flex min-w-56 flex-1 flex-col gap-1.5">
					<Label htmlFor="companion-bot-select">Bot</Label>
					<NativeSelect
						id="companion-bot-select"
						value={selected}
						onChange={(event) => setSelected(event.target.value)}
					>
						<NativeSelectOption value="">
							None (custom profile)
						</NativeSelectOption>
						{bots.map((bot) => (
							<NativeSelectOption key={bot.id} value={bot.id}>
								{bot.name}
							</NativeSelectOption>
						))}
					</NativeSelect>
				</div>
				<Button type="submit" disabled={save.isPending}>
					Use bot
				</Button>
			</form>
			<FormError error={save.error} />
		</Section>
	);
}

function PickedBotSummary({ bot }: { bot: BotSummary }) {
	const detail = useQuery(botQueries.bots.detail(bot.id));
	const models = useQuery(settingsQueries.models());
	if (detail.error) return <FormError error={detail.error} />;
	if (!detail.data) return <p className="text-muted-foreground">Loading…</p>;
	const { profile, memory } = detail.data;
	const servers = Object.entries(profile.mcpServers);
	return (
		<Section
			title={`${detail.data.name}'s profile and memory`}
			description="The companion uses this bot's model, soul, prompt, skills, MCP servers, and memory notes."
			action={
				<Button asChild variant="outline" size="sm">
					<Link to={`/bots/${bot.id}`}>Edit {detail.data.name}</Link>
				</Button>
			}
		>
			<div className="flex flex-col gap-3 text-sm">
				<div>
					<p className="font-medium">Model</p>
					<p className="text-muted-foreground">
						{detail.data.model
							? modelLabel(detail.data.model, models.data)
							: "Default"}
					</p>
				</div>
				{detail.data.soul && (
					<div>
						<p className="font-medium">Soul</p>
						<p className="whitespace-pre-wrap text-muted-foreground">
							{detail.data.soul}
						</p>
					</div>
				)}
				<div>
					<p className="font-medium">Prompt</p>
					<p className="whitespace-pre-wrap text-muted-foreground">
						{profile.systemPrompt || "None"}
					</p>
				</div>
				<div className="flex flex-wrap gap-6">
					<div>
						<p className="font-medium">Skills</p>
						{profile.skills.length === 0 ? (
							<p className="text-muted-foreground">None</p>
						) : (
							<ul className="font-mono">
								{profile.skills.map((ref) => (
									<li key={ref}>skills/{ref}</li>
								))}
							</ul>
						)}
					</div>
					<div>
						<p className="font-medium">MCP servers</p>
						{servers.length === 0 ? (
							<p className="text-muted-foreground">None</p>
						) : (
							<ul className="font-mono">
								{servers.map(([name, server]) => (
									<li key={name}>
										{name} · {server.type ?? "stdio"}
									</li>
								))}
							</ul>
						)}
					</div>
					<div>
						<p className="font-medium">Memory notes</p>
						{memory.length === 0 ? (
							<p className="text-muted-foreground">None</p>
						) : (
							<ul className="flex flex-wrap gap-1.5 pt-1">
								{memory.map((note) => (
									<li key={note.id}>
										<Badge variant="secondary">{note.name}</Badge>
									</li>
								))}
							</ul>
						)}
					</div>
				</div>
			</div>
		</Section>
	);
}

function CompanionEditor({ saved }: { saved: BotProfile }) {
	const [profile, setProfile] = useState(() => toDraft(saved));
	const save = useMutation({
		mutationFn: () =>
			unwrap(
				client.api.companion.$put({ json: { profile: fromDraft(profile) } }),
			),
	});
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (!hasRepeatedName(profile)) save.mutate();
	};
	return (
		<form onSubmit={submit} className="flex flex-col gap-4">
			<div className="flex items-center justify-between gap-3">
				<h2 className="font-heading text-xl font-semibold">
					Companion profile
				</h2>
				<Button type="submit" disabled={save.isPending}>
					Save companion
				</Button>
			</div>
			<ProfileFields
				id="companion"
				promptLabel="Prompt"
				value={profile}
				onChange={setProfile}
				issues={issuesOf(save.error)}
			/>
			<SaveError error={save.error} shown={profilePaths(profile)} />
		</form>
	);
}
