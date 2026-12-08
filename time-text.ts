/** Time wording shared by schedule_wake and wake_when. */

/**
 * Formats a moment in the process time zone, with the time zone name the runtime's English locale data provides.
 * @example humanTime(new Date("2026-11-07T08:47:00Z")) // with TZ=Asia/Jerusalem: "Nov 7, 2026, 10:47am GMT+2"
 */
export function humanTime(moment: Date): string {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true, timeZoneName: "short" })
			.formatToParts(moment)
			.map((part) => [part.type, part.value]),
	) as Record<Intl.DateTimeFormatPartTypes, string>;
	return `${parts.month} ${parts.day}, ${parts.year}, ${parts.hour}:${parts.minute}${parts.dayPeriod.toLowerCase()} ${parts.timeZoneName}`;
}

/**
 * humanTime with the weekday in front, for schedule_wake's reply only.
 * @example humanDayTime(new Date("2026-11-07T08:47:00Z")) // with TZ=Asia/Jerusalem: "Sat, Nov 7, 2026, 10:47am GMT+2"
 */
export function humanDayTime(moment: Date): string {
	return `${new Intl.DateTimeFormat("en-US", { weekday: "short" }).format(moment)}, ${humanTime(moment)}`;
}

/**
 * @example humanDuration(3665) // "1h, 1m and 5s"
 * @example humanDuration(2700) // "45m"
 * @example humanDuration(0) // "0s"
 */
export function humanDuration(totalSeconds: number): string {
	const units = [
		[Math.floor(totalSeconds / 3600), "h"],
		[Math.floor((totalSeconds % 3600) / 60), "m"],
		[totalSeconds % 60, "s"],
	] as const;
	const parts = units.filter(([count]) => count > 0).map(([count, unit]) => `${count}${unit}`);
	if (parts.length === 0) return "0s";
	return parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}
