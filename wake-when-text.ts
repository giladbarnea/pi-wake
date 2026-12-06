/**
 * Every agent-facing string wake_when shows: the tool's description, replies, wakes and notes.
 * These are neutral placeholders that carry the facts. The approved text replaces this file before release.
 */

export const PLACEHOLDER = "wake_when (draft text pending approval)";

export const toolLabel = "Wake When";
export const toolDescription = PLACEHOLDER;
export const commandParameter = "Shell command";
export const timeoutParameter = "Timeout in minutes";
export const messageParameter = "Note";

export const rejections = {
	blankCommand: `${PLACEHOLDER}: command is blank. Nothing was started.`,
	badTimeout: `${PLACEHOLDER}: timeoutMinutes must be a positive finite number. Nothing was started.`,
	nonpersistentSession: `${PLACEHOLDER}: this session is not saved to disk. Nothing was started.`,
	unsupportedHost: (platform: string) => `${PLACEHOLDER}: unsupported host ${platform}. Nothing was started.`,
	unavailable: `${PLACEHOLDER}: this session's checks are owned by another Pi extension instance. Nothing was started.`,
};

/** Facts in, placeholder text out: a labelled JSON block the model can read until the approved wording lands. */
export function facts(kind: string, fields: Record<string, unknown>): string {
	return `[${PLACEHOLDER}] ${kind}\n${JSON.stringify(fields, null, 2)}`;
}
