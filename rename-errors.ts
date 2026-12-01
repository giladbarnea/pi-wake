import type { ContextEvent, ToolRenderers } from "@earendil-works/pi-coding-agent";

type ToolResult = Parameters<NonNullable<ToolRenderers["renderResult"]>>[0];

const retiredWakeErrors = new Map([
	["schedule_reminder", "schedule_reminder was renamed to schedule_wake. Retry with schedule_wake and the same arguments. No wake was scheduled."],
	["list_reminders", "list_reminders was renamed to list_wakes. Retry with list_wakes and the same arguments."],
	["cancel_reminders", "cancel_reminders was renamed to cancel_wakes. Retry with cancel_wakes and the same arguments. Nothing was cancelled."],
]);

export function explainRetiredWake<T extends Pick<ToolResult, "content">>(name: string, result: T, isError: boolean | undefined): T {
	const explanation = isError && retiredWakeErrors.get(name);
	const [part] = result.content;
	if (!explanation || result.content.length !== 1 || part?.type !== "text" || part.text !== `Tool ${name} not found`) return result;
	return { ...result, content: [{ type: "text", text: explanation }] };
}

/** Project the current tool batch's errors to the model without changing the saved messages. */
export function explainRetiredWakes({ messages }: ContextEvent): { messages: ContextEvent["messages"] } | undefined {
	const assistantIndex = messages.findLastIndex(message => message.role === "assistant");
	const assistant = messages[assistantIndex];
	if (assistant?.role !== "assistant") return;
	let projected: ContextEvent["messages"] | undefined;
	for (let index = assistantIndex + 1; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role !== "toolResult" || !message.isError || !retiredWakeErrors.has(message.toolName)) continue;
		if (!assistant.content.some(part => part.type === "toolCall" && part.id === message.toolCallId && part.name === message.toolName)) continue;
		const explained = explainRetiredWake(message.toolName, message, true);
		if (explained === message) continue;
		projected ??= messages.slice();
		projected[index] = explained;
	}
	return projected && { messages: projected };
}
