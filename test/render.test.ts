import { expect, test } from "bun:test";
import { ReminderRedrawClock } from "../reminder-clock.ts";
import { renderReminderCancelResult, renderReminderListResult, renderReminderToolResult, type ThemeLike } from "../render.ts";

const theme: ThemeLike = {
	bold: (text) => text,
	fg: (token, text) => `«${token}:${text}»`,
};

const cases = [
	{ state: "pending", icon: /^«toolBullet:● »/, bar: "toolBullet:▌", time: "accent", label: "" },
	{ state: "delivered", icon: /^«customMessageLabel:✓» /, bar: "customMessageLabel:│", time: "text", label: "" },
	{ state: "cancelled", icon: /^«muted:─» /, bar: "muted:┆", time: "muted", label: "cancelled" },
	{ state: "gone", icon: /^«warning:○» /, bar: "warning:·", time: "muted", label: "unavailable" },
] as const;

const result = { details: { scheduledAt: new Date(2026, 10, 7, 11, 15).toISOString(), message: "Check the build." } };

test.each([...cases])("Schedule Wake styles the $state row", ({ state, icon, bar, time, label }) => {
	const [header, body] = renderReminderToolResult(result, { expanded: false }, theme, {}, new ReminderRedrawClock(), () => state, () => true).render(180);
	expect(header).toMatch(icon);
	expect(body).toBe(`  «${bar}» Check the build.`);
	expect(header).toContain(`«${time}:for Nov 7, 11:15am»`);
	if (label) expect(header).toContain(`«muted:${label}»`);
});

test("the pending message bar and header share the accent fallback", () => {
	const stockTheme: ThemeLike = { ...theme, fg: (token, text) => theme.fg(token === "toolBullet" ? "text" : token, text) };
	const [header, body] = renderReminderToolResult(result, { expanded: false }, stockTheme, {}, new ReminderRedrawClock(), () => "pending", () => true).render(180);
	expect(header).toMatch(/^«accent:● »/);
	expect(body).toBe("  «accent:▌» Check the build.");
});

const failure = (text: string) => ({ content: [{ type: "text", text }] });
const failedRenders = {
	schedule_wake: (text: string, expanded: boolean) => renderReminderToolResult(failure(text), { expanded }, theme, { isError: true, args: { delayMinutes: 30, message: "Check the build." } }, new ReminderRedrawClock(), () => "pending", () => true),
	list_wakes: (text: string, expanded: boolean) => renderReminderListResult(failure(text), { expanded }, theme, { isError: true }),
	cancel_wakes: (text: string, expanded: boolean) => renderReminderCancelResult(failure(text), { expanded }, theme, { isError: true, args: { reminders: ["reminder-1"] } }),
};

test.each(Object.entries(failedRenders))("a failed %s shows a red bullet and the first line collapsed, every line expanded", (_tool, render) => {
	const collapsed = render("Refused: first line.\nSecond line.\nThird line.", false).render(180);
	expect(collapsed).toHaveLength(1);
	expect(collapsed[0]).toMatch(/^«error:● »/);
	expect(collapsed[0]).toEndWith("«dim: · »«error:Refused: first line.»");
	expect(render("Refused: first line.\nSecond line.\nThird line.", true).render(180)).toEqual([collapsed[0], "  «error:Second line.»", "  «error:Third line.»"]);
});

test.each(Object.entries(failedRenders))("a one-line %s error shows once, expanded too", (_tool, render) => {
	const collapsed = render("Refused.", false).render(180);
	expect(collapsed).toHaveLength(1);
	expect(render("Refused.", true).render(180)).toEqual(collapsed);
});

test("an expanded error's long line wraps under its indent", () => {
	const plain: ThemeLike = { bold: (text) => text, fg: (_token, text) => text };
	const lines = renderReminderListResult(failure(`Refused.\n${"word ".repeat(12).trim()}`), { expanded: true }, plain, { isError: true }).render(31);
	expect(lines).toEqual(["● List Wakes · Refused.", "  word word word word word", "  word word word word word", "  word word"]);
});

test("success rows draw exactly as before the error look", () => {
	const list = { details: { now: "Dec 8, 2026, 5:12pm GMT+2", reminders: [{ id: "reminder-1", slug: "calm-otter", armedAt: "Dec 8, 2026, 5:10pm GMT+2 (2m ago)", wakeAt: "Dec 8, 2026, 5:35pm GMT+2 (in 23m)" }] } };
	const cancel = { details: { results: [
		{ reminder: "calm-otter", id: "reminder-1", slug: "calm-otter", result: "cancelled", message: "Check the build.", wakeAt: "Dec 8, 2026, 5:35pm GMT+2 (in 23m)" },
		{ reminder: "reminder-9", result: "unknown" },
	] } };
	for (const expanded of [false, true]) {
		expect(renderReminderListResult(list, { expanded }, theme, {}).render(180)).toEqual([
			"«toolBullet:● »«text:List Wakes»«dim: · »«muted:1 pending»«dim: · »«dim:now 5:12pm GMT+2»",
			`  «borderMuted:│» «accent:calm-otter»  «muted:reminder-1»  «text:wakes »5:35pm  «success:in 23m»${" ".repeat(57)}«dim:armed 5:10pm, 2m ago»`,
		]);
		expect(renderReminderCancelResult(cancel, { expanded }, theme, { args: { reminders: ["calm-otter", "reminder-9"] } }).render(180)).toEqual([
			"«toolBullet:● »«text:Cancel Wakes»«dim: · »«muted:2 requested»«dim: · »«success:1 cancelled»«dim: · »«warning:1 unknown»",
			"  «borderMuted:│» «success:cancelled»  «accent:calm-otter»  «muted:reminder-1»  «text:was due »Dec 8, 5:35pm",
			"  «borderMuted:│»   «muted:▌» Check the build.",
			"  «borderMuted:│» «warning:unknown  »  «warning:reminder-9»  «muted:          »  «dim:no wake with this ID or slug»",
		]);
		expect(renderReminderToolResult(result, { expanded }, theme, {}, new ReminderRedrawClock(), () => "pending", () => true).render(180)).toEqual([
			"«toolBullet:● »«text:Schedule Wake »«accent:for Nov 7, 11:15am»«dim: · »«muted:~4 tokens»",
			"  «toolBullet:▌» Check the build.",
		]);
	}
});
