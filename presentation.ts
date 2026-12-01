import type { ReminderRecord } from "./records.ts";

export type ReminderRowState = ReminderRecord["state"] | "gone";

const REMINDER_TIME_TOKENS = { pending: "accent", delivered: "text", cancelled: "muted", gone: "muted" } as const;

/** @example reminderTimeToken("pending") // "accent" */
export function reminderTimeToken(state: ReminderRowState): "accent" | "text" | "muted" {
	return REMINDER_TIME_TOKENS[state];
}

/** @example reminderDueLabels(new Date(2026, 10, 7, 11, 15)).dated // "Nov 7, 11:15am" */
export function reminderDueLabels(due: Date): { time: string; dated: string; dayStart: number; dayEnd: number } {
	const hour = due.getHours();
	const time = `${hour % 12 || 12}:${String(due.getMinutes()).padStart(2, "0")}${hour < 12 ? "am" : "pm"}`;
	const dated = `${due.toDateString().slice(4, 7)} ${due.getDate()}, ${time}`;
	const midnight = new Date(due.getTime());
	const dayStart = midnight.setHours(0, 0, 0, 0);
	const dayEnd = midnight.setDate(midnight.getDate() + 1);
	return { time, dated, dayStart, dayEnd };
}

/** @example relativeReminderDue(0, 0) // "due now" */
export function relativeReminderDue(dueMilliseconds: number, now: number): string {
	if (now < dueMilliseconds) return futureTime(dueMilliseconds, now);
	const relative = relativeTime(dueMilliseconds, now);
	return relative === "just now" ? "due now" : relative;
}

const MINUTE_MILLISECONDS = 60_000;
const HOUR_MILLISECONDS = 60 * MINUTE_MILLISECONDS;
const DAY_MILLISECONDS = 24 * HOUR_MILLISECONDS;
const WEEK_MILLISECONDS = 7 * DAY_MILLISECONDS;
export const MONTH_MILLISECONDS = 30 * DAY_MILLISECONDS;

const ELAPSED_TIERS = [
	{ until: HOUR_MILLISECONDS, step: MINUTE_MILLISECONDS },
	{ until: 4 * HOUR_MILLISECONDS, step: MINUTE_MILLISECONDS },
	{ until: DAY_MILLISECONDS, step: HOUR_MILLISECONDS },
	{ until: 2 * DAY_MILLISECONDS, step: HOUR_MILLISECONDS },
	{ until: WEEK_MILLISECONDS, step: DAY_MILLISECONDS },
	{ until: MONTH_MILLISECONDS, step: WEEK_MILLISECONDS },
	{ until: Infinity, step: MONTH_MILLISECONDS },
] as const;

/** @example nextElapsedChange(5 * 3_600_000, false) // { delay: 3_600_000, resolution: 3_600_000 } */
export function nextElapsedChange(elapsedMilliseconds: number, approaching: boolean): { delay: number; resolution: number } {
	const index = ELAPSED_TIERS.findIndex(({ until }) => elapsedMilliseconds < until);
	const { until, step } = ELAPSED_TIERS[index]!;
	if (approaching) {
		if (elapsedMilliseconds < 2 * MINUTE_MILLISECONDS) return { delay: elapsedMilliseconds, resolution: step };
		const lower = index === 0 ? 0 : ELAPSED_TIERS[index - 1]!.until;
		const boundary = Math.max(lower, Math.floor(elapsedMilliseconds / step) * step);
		const crossesTier = boundary === lower;
		return { delay: elapsedMilliseconds - boundary + 1, resolution: crossesTier ? ELAPSED_TIERS[Math.max(0, index - 1)]!.step : step };
	}
	return { delay: Math.min(until - elapsedMilliseconds, step - elapsedMilliseconds % step), resolution: step };
}

/** formatElapsed(12 * 60_000) === "12m"; formatElapsed(33 * 3_600_000) === "1d 9h"; formatElapsed(5 * 86_400_000) === "5d" */
function formatElapsed(elapsedMilliseconds: number): string {
	const tier = ELAPSED_TIERS.findIndex(({ until }) => elapsedMilliseconds < until);
	const hours = Math.floor(elapsedMilliseconds / HOUR_MILLISECONDS);
	switch (tier) {
		case 0: return `${Math.max(1, Math.floor(elapsedMilliseconds / MINUTE_MILLISECONDS))}m`;
		case 1: return `${hours}h ${String(Math.floor((elapsedMilliseconds % HOUR_MILLISECONDS) / MINUTE_MILLISECONDS)).padStart(2, "0")}m`;
		case 2: return `${hours}h`;
		case 3: return `1d ${hours - 24}h`;
		case 4: return `${Math.floor(elapsedMilliseconds / DAY_MILLISECONDS)}d`;
		case 5: return `${Math.floor(elapsedMilliseconds / WEEK_MILLISECONDS)}w`;
	}
	return `${Math.floor(elapsedMilliseconds / MONTH_MILLISECONDS)}mo`;
}

/**
 * Elapsed-only relative time, one grammar across all tiers.
 * relativeTime(now - 20_000, now) === "just now"; relativeTime(now - 12 * 60_000, now) === "12m ago"; relativeTime(now - 5 * 86_400_000, now) === "5d ago"
 */
export function relativeTime(epochMilliseconds: number, nowMilliseconds: number): string {
	const elapsed = Math.max(0, nowMilliseconds - epochMilliseconds);
	if (elapsed < MINUTE_MILLISECONDS) return "just now";
	return `${formatElapsed(elapsed)} ago`;
}

/**
 * futureTime(now + 20 * 86_400_000, now) === "in 2w"
 */
export function futureTime(epochMilliseconds: number, nowMilliseconds: number): string {
	return `in ${formatElapsed(Math.max(0, epochMilliseconds - nowMilliseconds))}`;
}
