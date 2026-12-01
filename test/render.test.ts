import { expect, test } from "bun:test";
import { ReminderRedrawClock } from "../reminder-clock.ts";
import { renderReminderToolResult, type ThemeLike } from "../render.ts";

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
