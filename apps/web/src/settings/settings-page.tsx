import { Button, Section } from "@primepaw/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { ModelPicker } from "@/agents/model-picker";
import { client, unwrap } from "@/lib/api";
import { settingsKeys, settingsQueries } from "@/lib/queries";
import { FormError } from "@/projects/form-error";

export function SettingsPage() {
	const settings = useQuery(settingsQueries.settings());
	const [savedNotice, setSavedNotice] = useState(false);
	if (settings.error) return <FormError error={settings.error} />;
	if (!settings.data) return <p className="text-muted-foreground">Loading…</p>;
	return (
		<SettingsForm
			key={settings.data.defaultModel ?? "__default__"}
			savedDefaultModel={settings.data.defaultModel ?? ""}
			savedNotice={savedNotice}
			onSaved={() => setSavedNotice(true)}
			onDirty={() => setSavedNotice(false)}
		/>
	);
}

function SettingsForm({
	savedDefaultModel,
	savedNotice,
	onSaved,
	onDirty,
}: {
	savedDefaultModel: string;
	savedNotice: boolean;
	onSaved: () => void;
	onDirty: () => void;
}) {
	const queryClient = useQueryClient();
	const models = useQuery(settingsQueries.models());
	const [defaultModel, setDefaultModel] = useState(savedDefaultModel);

	const save = useMutation({
		mutationFn: async () =>
			(
				await unwrap(
					client.api.settings.$put({
						json: { defaultModel: defaultModel === "" ? null : defaultModel },
					}),
				)
			).settings,
		onSuccess: (next) => {
			queryClient.setQueryData(settingsKeys.settings, next);
			onSaved();
		},
	});

	const sdkDefaultName = models.data?.sdkDefault?.displayName;
	const defaultLabel = sdkDefaultName
		? `Default (${sdkDefaultName})`
		: "Default";

	const submit = (event: FormEvent) => {
		event.preventDefault();
		save.mutate();
	};

	return (
		<div className="flex max-w-2xl flex-col gap-6">
			<div>
				<h1 className="font-heading text-2xl font-semibold">Settings</h1>
				<p className="text-sm text-muted-foreground">
					App-wide defaults used across runs, workflow steps, chats, the
					companion, and curators.
				</p>
			</div>
			<form onSubmit={submit} className="flex flex-col gap-4">
				<Section
					title="Default model"
					description="Used by any agent whose own model is set to Default. Leave as Default to keep the Claude Agent SDK's default model."
				>
					<div className="max-w-md">
						<ModelPicker
							id="settings-default-model"
							label="Default model"
							value={defaultModel}
							onChange={(next) => {
								setDefaultModel(next);
								onDirty();
							}}
							defaultLabel={defaultLabel}
							defaultNote={
								sdkDefaultName
									? `Uses the Claude Agent SDK default (${sdkDefaultName}).`
									: "Uses the Claude Agent SDK default model."
							}
						/>
					</div>
				</Section>
				<FormError error={save.error} />
				<div className="flex items-center gap-3">
					<Button type="submit" disabled={save.isPending}>
						Save settings
					</Button>
					{savedNotice && (
						<span role="status" className="text-sm text-muted-foreground">
							Saved.
						</span>
					)}
				</div>
			</form>
		</div>
	);
}
