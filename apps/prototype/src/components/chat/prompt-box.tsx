import {
	cn,
	PromptInput,
	PromptInputBody,
	PromptInputButton,
	PromptInputFooter,
	PromptInputHeader,
	PromptInputSubmit,
	PromptInputTextarea,
	PromptInputTools,
	usePromptInputController,
} from "@primepaw/ui";
import type { ChatStatus } from "ai";
import { MicIcon, SquareIcon } from "lucide-react";
import { useEffect, useState } from "react";

/**
 * The field you write to an agent in: a prompt, dictation, and send or stop.
 * Needs a `PromptInputProvider` around it.
 */
export function PromptBox({
	className,
	autoFocus,
	placeholder,
	inputId,
	label,
	header,
	dictations,
	status,
	onSend,
	onStop,
}: {
	className?: string;
	autoFocus?: boolean;
	placeholder: string;
	inputId?: string;
	/** Names the field for assistive technology. Without one, the placeholder does. */
	label?: string;
	/** Shown above the text, such as what the message is about. */
	header?: React.ReactNode;
	/** Canned results for the mock mic. */
	dictations: string[];
	status: ChatStatus;
	onSend: (text: string) => void;
	onStop: () => void;
}) {
	const { textInput } = usePromptInputController();
	const [listening, setListening] = useState(false);

	// Mock dictation: "hears" a sentence after a couple of seconds.
	useEffect(() => {
		if (!listening) return;
		const t = window.setTimeout(() => {
			const said = dictations[Math.floor(Math.random() * dictations.length)];
			if (said === undefined) throw new Error("No mock dictation to play");
			textInput.setInput(textInput.value ? `${textInput.value} ${said}` : said);
			setListening(false);
		}, 2200);
		return () => clearTimeout(t);
	}, [listening, textInput, dictations]);

	const busy = status === "streaming" || status === "submitted";

	return (
		<PromptInput
			className={cn("rounded-2xl bg-card shadow-sm", className)}
			onSubmit={(message) => {
				if (busy) return;
				setListening(false);
				onSend(message.text);
			}}
		>
			{header && <PromptInputHeader>{header}</PromptInputHeader>}
			<PromptInputBody>
				<PromptInputTextarea
					autoFocus={autoFocus}
					id={inputId}
					aria-label={label}
					placeholder={listening ? "Listening…" : placeholder}
					className="min-h-14 text-[15px]"
				/>
			</PromptInputBody>
			<PromptInputFooter>
				<PromptInputTools>
					{listening && <ListeningIndicator />}
				</PromptInputTools>
				<div className="flex items-center gap-1">
					<PromptInputButton
						variant={listening ? "destructive" : "ghost"}
						size="icon-sm"
						aria-label={listening ? "Stop dictation" : "Dictate"}
						aria-pressed={listening}
						tooltip={listening ? "Stop" : "Dictate"}
						onClick={() => setListening((v) => !v)}
						className="rounded-full"
					>
						{listening ? (
							<SquareIcon className="size-3.5" />
						) : (
							<MicIcon className="size-4" />
						)}
					</PromptInputButton>
					<PromptInputSubmit
						status={status}
						onStop={onStop}
						className="rounded-full"
					/>
				</div>
			</PromptInputFooter>
		</PromptInput>
	);
}

function ListeningIndicator() {
	return (
		<div
			className="flex items-center gap-2 px-2 text-xs text-muted-foreground"
			aria-live="polite"
		>
			<span className="flex h-4 items-end gap-0.5" aria-hidden>
				{[0, 1, 2, 3, 4].map((i) => (
					<span
						key={i}
						className="w-0.5 animate-pulse rounded-full bg-destructive"
						style={{
							height: `${[40, 90, 60, 100, 50][i]}%`,
							animationDelay: `${i * 120}ms`,
							animationDuration: "700ms",
						}}
					/>
				))}
			</span>
			Listening…
		</div>
	);
}
