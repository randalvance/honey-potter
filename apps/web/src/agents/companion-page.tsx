import type { AgentId, AgentProfile, AgentSummary } from "@honeypot/server/api";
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
import { modelLabel } from "@/agents/model-picker";
import {
	fromDraft,
	hasRepeatedName,
	issuesOf,
	ProfileFields,
	profilePaths,
	SaveError,
	toDraft,
} from "@/agents/profile-fields";
import { client, unwrap } from "@/lib/api";
import { agentKeys, agentQueries, settingsQueries } from "@/lib/queries";
import { AgentPermissions } from "@/permissions/agent-permissions";
import { FormError } from "@/projects/form-error";

export function CompanionPage() {
	const companion = useQuery(agentQueries.companion());
	const agents = useQuery(agentQueries.agents.list());
	if (companion.error) return <FormError error={companion.error} />;
	if (!companion.data) return <p className="text-muted-foreground">Loading…</p>;
	const picked = companion.data.agent;
	return (
		<div className="flex flex-col gap-8">
			<CompanionAgentPicker
				key={picked?.id ?? "none"}
				picked={picked}
				agents={agents.data ?? []}
			/>
			{picked ? (
				<PickedAgentSummary agent={picked} />
			) : (
				<CompanionEditor saved={companion.data.profile} />
			)}
			<AgentPermissions
				subject="companion"
				name={picked ? `${picked.name} (Companion)` : "The companion"}
			/>
		</div>
	);
}

function CompanionAgentPicker({
	picked,
	agents,
}: {
	picked?: AgentSummary;
	agents: readonly AgentSummary[];
}) {
	const queryClient = useQueryClient();
	const [selected, setSelected] = useState<string>(picked?.id ?? "");
	const save = useMutation({
		mutationFn: (agentId: AgentId | null) =>
			unwrap(client.api.companion.$put({ json: { agentId } })),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: agentKeys.companion });
		},
	});
	const submit = (event: FormEvent) => {
		event.preventDefault();
		save.mutate(selected === "" ? null : (selected as AgentId));
	};
	return (
		<Section
			title="Companion agent"
			description="Pick one agent to serve as the companion. Its profile and memory notes are used in the command panel."
		>
			<form onSubmit={submit} className="flex flex-wrap items-end gap-3">
				<div className="flex min-w-56 flex-1 flex-col gap-1.5">
					<Label htmlFor="companion-agent-select">Agent</Label>
					<NativeSelect
						id="companion-agent-select"
						value={selected}
						onChange={(event) => setSelected(event.target.value)}
					>
						<NativeSelectOption value="">
							None (custom profile)
						</NativeSelectOption>
						{agents.map((agent) => (
							<NativeSelectOption key={agent.id} value={agent.id}>
								{agent.name}
							</NativeSelectOption>
						))}
					</NativeSelect>
				</div>
				<Button type="submit" disabled={save.isPending}>
					Use agent
				</Button>
			</form>
			<FormError error={save.error} />
		</Section>
	);
}

function PickedAgentSummary({ agent }: { agent: AgentSummary }) {
	const detail = useQuery(agentQueries.agents.detail(agent.id));
	const models = useQuery(settingsQueries.models());
	if (detail.error) return <FormError error={detail.error} />;
	if (!detail.data) return <p className="text-muted-foreground">Loading…</p>;
	const { profile, memory } = detail.data;
	const servers = Object.entries(profile.mcpServers);
	return (
		<Section
			title={`${detail.data.name}'s profile and memory`}
			description="The companion uses this agent's model, system prompt, skills, MCP servers, and memory notes."
			action={
				<Button asChild variant="outline" size="sm">
					<Link to={`/agents/${agent.id}`}>Edit {detail.data.name}</Link>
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
				<div>
					<p className="font-medium">System prompt</p>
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

function CompanionEditor({ saved }: { saved: AgentProfile }) {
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
				value={profile}
				onChange={setProfile}
				issues={issuesOf(save.error)}
			/>
			<SaveError error={save.error} shown={profilePaths(profile)} />
		</form>
	);
}
