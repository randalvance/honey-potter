import type { AvailableModel, ModelCatalog } from "@honey-potter/server/api";
import { Button, NativeSelect, NativeSelectOption } from "@primepaw/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Field } from "@/components/field";
import { client, unwrap } from "@/lib/api";
import { settingsKeys, settingsQueries } from "@/lib/queries";

export function modelLabel(
	model: string | undefined,
	catalog: ModelCatalog | undefined,
): string | undefined {
	if (!model) return undefined;
	const match = catalog?.models.find(
		(entry) => entry.value === model || entry.resolvedModel === model,
	);
	return match?.displayName ?? model;
}

export function ModelPicker({
	id,
	label = "Model",
	value,
	onChange,
	defaultLabel,
	defaultNote,
	children,
}: {
	id: string;
	label?: string;
	/** Empty string means Default. */
	value: string;
	onChange: (value: string) => void;
	defaultLabel: string;
	defaultNote: React.ReactNode;
	children?: React.ReactNode;
}) {
	const queryClient = useQueryClient();
	const modelsQuery = useQuery(settingsQueries.models());
	const refresh = useMutation({
		mutationFn: async () =>
			await unwrap(client.api.models.$get({ query: { refresh: "true" } })),
		onSuccess: (catalog) => {
			queryClient.setQueryData(settingsKeys.models, catalog);
		},
	});

	const catalog = modelsQuery.data;
	const availableModels: readonly AvailableModel[] = catalog?.available
		? catalog.models
		: [];
	const directMatch = availableModels.find((entry) => entry.value === value);
	const resolvedMatch =
		directMatch ??
		availableModels.find((entry) => entry.resolvedModel === value);
	const needsSavedOption = value !== "" && directMatch === undefined;
	const catalogFailed =
		modelsQuery.isError || (catalog !== undefined && !catalog.available);
	const matchesSdkDefault =
		value !== "" && catalog?.sdkDefault?.resolvedModel === value;
	const savedUnavailable =
		value !== "" &&
		catalog !== undefined &&
		catalog.available &&
		resolvedMatch === undefined &&
		!matchesSdkDefault;

	return (
		<Field id={id} label={label}>
			<NativeSelect
				id={id}
				className="w-full"
				value={value}
				onChange={(event) => onChange(event.target.value)}
			>
				<NativeSelectOption value="">{defaultLabel}</NativeSelectOption>
				{needsSavedOption && (
					<NativeSelectOption value={value}>
						{resolvedMatch !== undefined
							? `${resolvedMatch.displayName} (${value})`
							: savedUnavailable
								? `${value} (unavailable)`
								: `${value} (saved)`}
					</NativeSelectOption>
				)}
				{availableModels.map((entry) => (
					<NativeSelectOption key={entry.value} value={entry.value}>
						{entry.displayName}
					</NativeSelectOption>
				))}
			</NativeSelect>
			{value === "" ? (
				<p className="text-xs text-muted-foreground">{defaultNote}</p>
			) : resolvedMatch !== undefined ? (
				<p className="text-xs text-muted-foreground">
					{resolvedMatch.description}
					{resolvedMatch.resolvedModel &&
					resolvedMatch.resolvedModel !== resolvedMatch.value
						? ` · ${resolvedMatch.resolvedModel}`
						: ""}
				</p>
			) : savedUnavailable ? (
				<p className="text-xs text-muted-foreground">
					This saved model is not currently available for your account. Sessions
					will fall back to the default model.
				</p>
			) : null}
			{catalogFailed && (
				<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
					<span>
						Could not load available models from Claude. You can keep the saved
						value or switch to Default.
					</span>
					<Button
						type="button"
						variant="outline"
						size="xs"
						disabled={refresh.isPending}
						onClick={() => refresh.mutate()}
					>
						Retry
					</Button>
				</div>
			)}
			{children}
		</Field>
	);
}
