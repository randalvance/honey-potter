import type {
	ApiErrorBody,
	Bot,
	BotId,
	ChatStatus,
	ProjectId,
} from "@honey-potter/server/api";
import {
	Badge,
	Button,
	Input,
	NativeSelect,
	NativeSelectOption,
	Textarea,
} from "@primepaw/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, type FormEvent, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router";
import { MemoryNotes } from "@/bots/memory-notes";
import { ModelPicker, modelLabel } from "@/bots/model-picker";
import {
	blankDraft,
	fromDraft,
	hasRepeatedName,
	Issues,
	issuesOf,
	ProfileFields,
	profilePaths,
	SaveError,
	toDraft,
} from "@/bots/profile-fields";
import { BotAvatar } from "@/components/bot-avatar";
import { Field } from "@/components/field";
import { ApiRequestError, client, resolveApiUrl, unwrap } from "@/lib/api";
import {
	botKeys,
	botQueries,
	chatQueries,
	projectQueries,
	settingsQueries,
} from "@/lib/queries";
import { BotPermissions } from "@/permissions/bot-permissions";
import { FormError } from "@/projects/form-error";

export function BotPage() {
	const botId = useParams().botId as BotId | undefined;
	if (!botId) {
		return (
			<div className="flex max-w-2xl flex-col gap-8">
				<BotEditor />
				<MemoryNotes />
			</div>
		);
	}
	return <SavedBot key={botId} botId={botId} />;
}

function SavedBot({ botId }: { botId: BotId }) {
	const bot = useQuery(botQueries.bots.detail(botId));
	if (bot.error instanceof ApiRequestError && bot.error.status === 404) {
		return <Navigate to="/bots" replace />;
	}
	if (bot.error) return <FormError error={bot.error} />;
	if (!bot.data) return <p className="text-muted-foreground">Loading…</p>;
	return (
		<div className="flex max-w-2xl flex-col gap-8">
			<BotThreadsSection bot={bot.data} />
			<BotAvatarEditor bot={bot.data} />
			<BotEditor bot={bot.data} />
			<BotPermissions subject={bot.data.id} name={bot.data.name} />
			<MemoryNotes bot={bot.data} />
		</div>
	);
}

const threadStatusLabel: Record<ChatStatus, string> = {
	idle: "Idle",
	running: "Running",
	waiting: "Waiting",
	failed: "Failed",
};

function BotThreadsSection({ bot }: { bot: Bot }) {
	const chats = useQuery(chatQueries.list());
	const threads = (chats.data ?? []).filter(
		(chat) =>
			chat.kind === "thread" &&
			chat.bot.kind === "bot" &&
			chat.bot.botId === bot.id,
	);
	return (
		<section
			aria-label="Bot threads"
			className="flex flex-col gap-3 rounded-lg border p-4"
		>
			<div className="flex items-center justify-between gap-3">
				<div>
					<h3 className="font-heading text-base font-semibold">Threads</h3>
					<p className="text-xs text-muted-foreground">
						Talk with {bot.name} and let it start worker chats in your projects.
					</p>
				</div>
				<Button asChild size="sm">
					<Link to={`/bots/${bot.id}/threads/new`}>Start thread</Link>
				</Button>
			</div>
			{threads.length === 0 ? (
				<p className="text-sm text-muted-foreground">
					No threads with {bot.name} yet.
				</p>
			) : (
				<ul aria-label={`${bot.name} threads`} className="flex flex-col gap-1">
					{threads.map((thread) => (
						<li key={thread.id}>
							<Link
								to={`/bots/${bot.id}/threads/${thread.id}`}
								className="flex items-center justify-between gap-2 rounded-md px-2.5 py-2 text-sm transition-colors hover:bg-muted"
							>
								<span className="truncate font-medium">{thread.title}</span>
								{thread.status !== "idle" && (
									<Badge
										variant={
											thread.status === "failed" ? "destructive" : "default"
										}
										className="h-4 shrink-0 px-1.5 text-[10px]"
									>
										{threadStatusLabel[thread.status]}
									</Badge>
								)}
							</Link>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

function BotAvatarEditor({ bot }: { bot: Bot }) {
	const queryClient = useQueryClient();
	const fileInputRef = useRef<HTMLInputElement>(null);
	const upload = useMutation({
		mutationFn: async (file: File) => {
			const form = new FormData();
			form.set("avatar", file);
			const response = await fetch(
				resolveApiUrl(`/api/bots/${bot.id}/avatar`),
				{
					method: "POST",
					body: form,
				},
			);
			if (!response.ok) {
				const body = (await response.json().catch(() => undefined)) as
					| Partial<ApiErrorBody>
					| undefined;
				throw new ApiRequestError(
					response.status,
					body?.error ?? {
						code: "internal",
						message: `the server answered ${response.status}`,
					},
				);
			}
			return (await response.json()) as { bot: Bot };
		},
		onSuccess: ({ bot: updated }) => {
			queryClient.setQueryData(botKeys.bots.detail(bot.id), updated);
			void queryClient.invalidateQueries({ queryKey: botKeys.bots.list });
		},
	});
	const remove = useMutation({
		mutationFn: () =>
			unwrap(
				client.api.bots[":botId"].avatar.$delete({ param: { botId: bot.id } }),
			),
		onSuccess: ({ bot: updated }) => {
			queryClient.setQueryData(botKeys.bots.detail(bot.id), updated);
			void queryClient.invalidateQueries({ queryKey: botKeys.bots.list });
		},
	});

	const onFileChange = (event: ChangeEvent<HTMLInputElement>) => {
		const file = event.target.files?.[0];
		event.target.value = "";
		if (!file) return;
		upload.mutate(file);
	};

	return (
		<section
			aria-label="Avatar"
			className="flex flex-col gap-3 rounded-lg border p-4"
		>
			<div className="flex flex-wrap items-center gap-4">
				<BotAvatar name={bot.name} avatarUrl={bot.avatarUrl} size="lg" />
				<div className="flex flex-col gap-2">
					<div>
						<h3 className="text-sm font-medium">Avatar</h3>
						<p className="text-xs text-muted-foreground">
							PNG, JPEG, WebP, or GIF up to 2 MiB. Falls back to initials.
						</p>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<input
							ref={fileInputRef}
							type="file"
							aria-label="Avatar image"
							accept="image/png,image/jpeg,image/webp,image/gif"
							className="sr-only"
							onChange={onFileChange}
						/>
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={upload.isPending}
							onClick={() => fileInputRef.current?.click()}
						>
							{bot.avatarUrl ? "Change avatar" : "Upload avatar"}
						</Button>
						{bot.avatarUrl && (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								disabled={remove.isPending}
								onClick={() => remove.mutate()}
							>
								Remove avatar
							</Button>
						)}
					</div>
				</div>
			</div>
			<FormError error={upload.error ?? remove.error} />
		</section>
	);
}

function BotEditor({ bot }: { bot?: Bot }) {
	const navigate = useNavigate();
	const settings = useQuery(settingsQueries.settings());
	const models = useQuery(settingsQueries.models());
	const projects = useQuery(projectQueries.list());
	const [name, setName] = useState(bot?.name ?? "");
	const [model, setModel] = useState(bot?.model ?? "");
	const [homeProjectId, setHomeProjectId] = useState<string>(
		bot?.homeProjectId ?? "",
	);
	const [soul, setSoul] = useState(bot?.soul ?? "");
	const [profile, setProfile] = useState(() =>
		bot ? toDraft(bot.profile) : blankDraft,
	);
	const save = useMutation({
		mutationFn: () => {
			const json = {
				name,
				model: model === "" ? null : model,
				soul,
				homeProjectId:
					homeProjectId === "" ? null : (homeProjectId as ProjectId),
				profile: fromDraft(profile),
			};
			return bot
				? unwrap(
						client.api.bots[":botId"].$put({
							param: { botId: bot.id },
							json,
						}),
					)
				: unwrap(client.api.bots.$post({ json }));
		},
		onSuccess: ({ bot: saved }) => {
			if (!bot) return navigate(`/bots/${saved.id}`);
		},
	});
	const remove = useMutation({
		mutationFn: (id: BotId) =>
			unwrap(client.api.bots[":botId"].$delete({ param: { botId: id } })),
		onSuccess: () => navigate("/bots"),
	});
	const issues = issuesOf(save.error);
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (!hasRepeatedName(profile)) save.mutate();
	};
	const appDefault = settings.data?.defaultModel;
	const appDefaultName = modelLabel(appDefault, models.data);
	const sdkDefaultName = models.data?.sdkDefault?.displayName;
	const defaultLabel = appDefaultName
		? `Default (${appDefaultName})`
		: sdkDefaultName
			? `Default (${sdkDefaultName})`
			: "Default";
	return (
		<form onSubmit={submit} className="flex flex-col gap-4">
			<div className="flex items-center justify-between gap-3">
				<h2 className="font-heading text-xl font-semibold">
					{bot?.name ?? "New bot"}
				</h2>
				<div className="flex gap-2">
					{bot && (
						<Button
							type="button"
							variant="destructive"
							disabled={remove.isPending}
							onClick={() => remove.mutate(bot.id)}
						>
							Delete bot
						</Button>
					)}
					<Button type="submit" disabled={save.isPending}>
						Save bot
					</Button>
				</div>
			</div>
			<FormError error={remove.error} />
			<div className="grid gap-4 sm:grid-cols-2">
				<Field id="bot-name" label="Name">
					<Input
						id="bot-name"
						value={name}
						onChange={(e) => setName(e.target.value)}
					/>
					<Issues issues={issues} at="name" />
				</Field>
				<ModelPicker
					id="bot-model"
					label="Model"
					value={model}
					onChange={setModel}
					defaultLabel={defaultLabel}
					defaultNote={
						<>
							{appDefaultName
								? `Uses the app default (${appDefaultName}). `
								: sdkDefaultName
									? `Uses the Claude Agent SDK default (${sdkDefaultName}). `
									: "Uses the app default model. "}
							<Link to="/settings" className="text-link hover:underline">
								Change default
							</Link>
						</>
					}
				>
					<Issues issues={issues} at="model" />
				</ModelPicker>
			</div>
			<Field id="bot-home-project" label="Home project">
				<NativeSelect
					id="bot-home-project"
					value={homeProjectId}
					onChange={(e) => setHomeProjectId(e.target.value)}
				>
					<NativeSelectOption value="">None (app-wide)</NativeSelectOption>
					{projects.data?.map((project) => (
						<NativeSelectOption key={project.id} value={project.id}>
							{project.name}
						</NativeSelectOption>
					))}
				</NativeSelect>
				<p className="text-xs text-muted-foreground">
					Optional default project when this bot starts work.
				</p>
				<Issues issues={issues} at="homeProjectId" />
			</Field>
			<Field id="bot-soul" label="Soul">
				<Textarea
					id="bot-soul"
					rows={4}
					placeholder="Describe this bot's persona, tone, and principles in markdown…"
					value={soul}
					onChange={(e) => setSoul(e.target.value)}
				/>
				<Issues issues={issues} at="soul" />
			</Field>
			<ProfileFields
				id="bot"
				promptLabel="Prompt"
				value={profile}
				onChange={setProfile}
				issues={issues}
			/>
			<SaveError
				error={save.error}
				shown={[
					"name",
					"model",
					"soul",
					"homeProjectId",
					...profilePaths(profile),
				]}
			/>
		</form>
	);
}
