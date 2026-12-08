/** Resolves schedule_wake's `at` to a moment. */
import { humanDayTime } from "./time-text.ts";

/** The longest single timer Node and Bun hold, in whole minutes. */
export const MAX_WAKE_MINUTES = 35_791;

const MINUTE_MILLISECONDS = 60_000;
const DAY_MILLISECONDS = 24 * 60 * MINUTE_MILLISECONDS;
const AT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/;
const NOT_SCHEDULED = "No wake was scheduled.";

/** The process time zone's offset at an instant, in minutes east of UTC. */
function offsetAt(instant: number): number {
	return -new Date(instant).getTimezoneOffset();
}

/** @example offsetText(-300) // "-05:00" */
function offsetText(minutes: number): string {
	const absolute = Math.abs(minutes);
	return `${minutes < 0 ? "-" : "+"}${String(Math.floor(absolute / 60)).padStart(2, "0")}:${String(absolute % 60).padStart(2, "0")}`;
}

/** The instant a local wall time names, given as UTC milliseconds of the same fields. Throws when a clock change skips or repeats it. */
function localInstant(at: string, wall: number): number {
	const offsets = new Set([wall - DAY_MILLISECONDS, wall, wall + DAY_MILLISECONDS].map(offsetAt));
	const instants = [...offsets].map((offset) => wall - offset * MINUTE_MILLISECONDS).filter((instant) => instant + offsetAt(instant) * MINUTE_MILLISECONDS === wall).sort((first, second) => first - second);
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	if (instants.length === 0) throw new Error(`at "${at}" does not exist in ${zone}: the clocks jump forward past it. ${NOT_SCHEDULED}`);
	if (instants.length === 1) return instants[0]!;
	const [first, second] = instants.map((instant) => `"${at.replace(" ", "T")}${offsetText((wall - instant) / MINUTE_MILLISECONDS)}"`);
	throw new Error(`at "${at}" happens twice in ${zone}: the clocks go back over it. Pass ${first} for the first or ${second} for the second. ${NOT_SCHEDULED}`);
}

/**
 * The moment `at` names: a local date-time in the process time zone, or an ISO time with `Z` or an offset.
 * Throws, naming the reason, for a malformed, nonexistent, repeated, past or out-of-range time.
 * @example wakeAtTime("2026-12-09T10:00+01:00", new Date("2026-12-07T14:48:00Z")).toISOString() // "2026-12-09T09:00:00.000Z"
 */
export function wakeAtTime(at: string, now: Date): Date {
	const match = AT_PATTERN.exec(at);
	if (!match) throw new Error(`at must be a local date-time like "2026-12-08 12:00", or an ISO time with an offset like "2026-12-09T10:00+01:00". Got "${at}". ${NOT_SCHEDULED}`);
	const [, year, month, day, hour, minute, second = "00", zone] = match;
	const fields = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
	const wall = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
	if (new Date(wall).toISOString().slice(0, 19) !== fields) throw new Error(`at "${at}" is not a real date and time. ${NOT_SCHEDULED}`);
	const wakeAt = new Date(zone ? Date.parse(`${fields}${zone}`) : localInstant(at, wall));
	if (Number.isNaN(wakeAt.getTime())) throw new Error(`at "${at}" is not a real date and time. ${NOT_SCHEDULED}`);
	const ahead = wakeAt.getTime() - now.getTime();
	if (ahead <= 0) throw new Error(`at "${at}" is ${humanDayTime(wakeAt)}, which is not in the future: it's ${humanDayTime(now)} now. ${NOT_SCHEDULED}`);
	if (ahead > MAX_WAKE_MINUTES * MINUTE_MILLISECONDS) throw new Error(`at "${at}" is ${humanDayTime(wakeAt)}, more than ${MAX_WAKE_MINUTES} minutes (about 24.8 days) from now, the longest a wake can wait. ${NOT_SCHEDULED}`);
	return wakeAt;
}
