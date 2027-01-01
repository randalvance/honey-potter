import { PromptInputProvider } from "@primepaw/ui";

import { PromptBox } from "@/components/chat/prompt-box";
import { useStore } from "@/data/store";

/** Canned dictation results for the mock mic. */
const dictations = [
	"Figure out why the checkout test is flaky on CI and fix it",
	"Add pagination to the orders endpoint",
	"Review the session token refactor before Friday",
];

/**
 * The Triage composer is deliberately just a prompt: no workspace, agent or
 * model pickers. Triage decides all of that from what you write.
 */
export function Composer(props: {
	className?: string;
	autoFocus?: boolean;
	placeholder?: string;
}) {
	return (
		<PromptInputProvider>
			<ComposerInner {...props} />
		</PromptInputProvider>
	);
}

function ComposerInner({
	placeholder = "Ask Triage anything — it picks the workspace, agent and model",
	...props
}: {
	className?: string;
	autoFocus?: boolean;
	placeholder?: string;
}) {
	const { sendMessage, status, stop } = useStore();
	return (
		<PromptBox
			{...props}
			placeholder={placeholder}
			dictations={dictations}
			status={status}
			onSend={sendMessage}
			onStop={stop}
		/>
	);
}
