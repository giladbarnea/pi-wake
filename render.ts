import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { padVisible, stableRenderWidth, visibleLength } from "./render-support/ansi.ts";
import { glyphs, glyphStyle } from "./render-support/glyphs.ts";
import { stackPrefix, toolLabel, toolMarker, treeConnector, treeStem } from "./render-support/theme.ts";
import { plural, renderPendingCall, textContent } from "./render-support/text.ts";
import type { ReminderRedrawClock } from "./reminder-clock.ts";
import { MONTH_MILLISECONDS, nextElapsedChange, relativeReminderDue, reminderDueLabels, reminderTimeToken, type ReminderRowState } from "./presentation.ts";

export interface ThemeLike {
	bold(text: string): string;
	fg(token: string, text: string): string;
}

interface ToolRenderContextLike {
	args?: object;
	cwd?: string;
	executionStarted?: boolean;
	invalidate?: () => void;
	isError?: boolean;
	isPartial?: boolean;
	toolCallId?: string;
}

/** A plain line, a line whose wrapped rows continue under `hang` (default: its prefix), or a line with a right-aligned part. */
export type TeamLine = string | { prefix: string; text: string; hang?: string } | { left: string; right: string; rightFrom?: number };

function isRightAlignedTeamLine(line: TeamLine): line is Extract<TeamLine, { right: string }> {
	return typeof line !== "string" && "right" in line;
}

export function teamLineText(line: TeamLine): string {
	if (typeof line === "string") return line;
	if (isRightAlignedTeamLine(line)) return `${line.left}${line.right}`.trimEnd();
	return `${line.prefix}${line.text}`.trimEnd();
}

/** rightAlignedLine("left", "right", 12) === "left   right" */
function rightAlignedLine(left: string, right: string, width: number): string {
	const rightText = truncateToWidth(right, width, glyphs().ellipsis);
	const leftWidth = Math.max(0, width - visibleLength(rightText));
	return `${truncateToWidth(left, leftWidth, glyphs().ellipsis, true)}${rightText}`;
}

function wrapTeamLine(line: TeamLine, width: number): string[] {
	if (isRightAlignedTeamLine(line)) return [clipTeamLine(line, width)];
	if (typeof line === "string") {
		const wrapped = wrapTextWithAnsi(line, width);
		return wrapped.length > 0 ? wrapped : [""];
	}
	const contentWidth = Math.max(1, width - visibleLength(line.prefix));
	const wrapped = wrapTextWithAnsi(line.text, contentWidth);
	const parts = wrapped.length > 0 ? wrapped : [""];
	return parts.map((part, index) => clipToWidth(`${index === 0 ? line.prefix : line.hang ?? line.prefix}${part}`.trimEnd(), width));
}

function clipToWidth(line: string, width: number): string {
	return truncateToWidth(line, Math.max(1, width), glyphs().ellipsis);
}

/** Clips each logical line to exactly `width` columns, with no right-margin guard. */
export function clipTeamLines(lines: TeamLine[], width: number): string[] {
	return lines.map((line) => clipToWidth(clipTeamLine(line, width), width));
}

function clipTeamLine(line: TeamLine, width: number): string {
	if (isRightAlignedTeamLine(line) && width < (line.rightFrom ?? 0)) return clipToWidth(line.left, width);
	return isRightAlignedTeamLine(line) ? rightAlignedLine(line.left, line.right, width) : clipToWidth(teamLineText(line), width);
}

/** Clips each logical line to the render width (collapsed) or wraps it (expanded). */
export class TeamLines {
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(
		private readonly lines: TeamLine[],
		private readonly mode: "clip" | "wrap",
	) {}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const targetWidth = Math.max(1, stableRenderWidth(width));
		this.cachedLines = this.mode === "clip"
			? clipTeamLines(this.lines, targetWidth)
			: this.lines.flatMap((line) => wrapTeamLine(line, targetWidth)).map((line) => clipToWidth(line, targetWidth));
		this.cachedWidth = width;
		return this.cachedLines;
	}
}

function dimDot(theme: ThemeLike): string {
	return theme.fg("dim", glyphs().dot);
}

function statLine(theme: ThemeLike, parts: string[]): string {
	return parts.filter((part) => part.length > 0).join(dimDot(theme));
}

function callBody(theme: ThemeLike, label: string, target: string, stats: string[] = []): string {
	const head = target ? `${toolLabel(theme, `${label} `)}${target}` : toolLabel(theme, label);
	const tail = statLine(theme, stats);
	return tail ? `${head}${dimDot(theme)}${tail}` : head;
}

function headerLine(theme: ThemeLike, label: string, target: string, stats: string[] = []): string {
	return `${stackPrefix(theme)}${callBody(theme, label, target, stats)}`;
}

/** A failed call: a red bullet and the error's first line beside the call; the rest only expanded. */
export function errorLines(theme: ThemeLike, body: string, errorText: string, expanded: boolean): TeamLine[] {
	const [firstLine, ...rest] = errorText.split(/\r?\n/);
	const header = `${theme.fg("error", glyphs().bullet)}${body}${dimDot(theme)}${theme.fg("error", firstLine || "failed")}`;
	return [header, ...(expanded ? rest : []).map((line): TeamLine => ({ prefix: "  ", text: theme.fg("error", line) }))];
}

/** The dim "N more lines · ctrl+o to expand" footer under a collapsed body. */
function expandHint(theme: ThemeLike, hidden: number): string {
	const g = glyphs();
	return theme.fg("dim", `${g.ellipsis} ${hidden} more line${hidden === 1 ? "" : "s"}${g.dot}ctrl+o to expand`);
}

function quotedBody(theme: ThemeLike, message: string, options: { lineLimit: number; barToken: string; indent?: string; barGlyph?: string }): TeamLine[] {
	const glyph = options.barGlyph ?? glyphs().codeBar;
	const marker = options.barToken === "toolBullet" ? toolMarker(theme, glyph) : theme.fg(options.barToken, glyph);
	const bar = `${options.indent ?? "  "}${marker} `;
	const lines = message.replace(/\r\n/g, "\n").split("\n");
	const shown = lines.slice(0, options.lineLimit);
	const body: TeamLine[] = shown.map((line) => ({ prefix: bar, text: line }));
	const hidden = lines.length - shown.length;
	if (hidden > 0) body.push({ prefix: bar, text: expandHint(theme, hidden) });
	return body;
}

const SEND_PREVIEW_LINES = 3;

/** @example reminderTokenCount("Check the build.") // "~4 tokens" */
function reminderTokenCount(message: string): string {
	const count = estimateTokens({ role: "user", content: message, timestamp: 0 });
	return `~${plural(count, "token")}`;
}

function reminderBody(theme: ThemeLike, target: string, message: string, count = reminderTokenCount(message)): string {
	return callBody(theme, "Schedule Wake", target, message ? [theme.fg("muted", count)] : []);
}

/** @example reminderCallTarget({ at: "2026-12-08 12:00" }) // "at 2026-12-08 12:00" */
function reminderCallTarget(args: Record<string, unknown>): string {
	if (typeof args.at === "string") return `at ${args.at}`;
	return typeof args.delayMinutes === "number" ? `in ${plural(args.delayMinutes, "minute")}` : "";
}

function reminderCallBody(theme: ThemeLike, args: Record<string, unknown>): string {
	const message = typeof args.message === "string" ? args.message : "";
	const target = reminderCallTarget(args);
	return reminderBody(theme, target ? theme.fg("accent", target) : "", message);
}

/**
 * A completed reminder row. While live in fullscreen: its due time (dated only when due on another day) and how long until or since it.
 * Otherwise its dated due time, which never changes, so a regular-mode row never redraws.
 */
class ReminderResultView {
	private live?: boolean;
	private dated?: boolean;
	private nextChange = Infinity;
	private state?: ReminderRowState;
	private resolution = 0;
	private lines?: TeamLines;
	private readonly count: string;
	private readonly labels: ReturnType<typeof reminderDueLabels>;

	constructor(
		private readonly theme: ThemeLike,
		private readonly dueMilliseconds: number,
		private readonly message: string,
		private readonly expanded: boolean,
		private readonly clock: ReminderRedrawClock,
		private readonly reminderState: () => ReminderRowState,
		private readonly withinLiveWindow: () => boolean,
	) {
		this.labels = reminderDueLabels(new Date(dueMilliseconds));
		this.count = reminderTokenCount(message);
	}

	invalidate(): void {
		this.lines = undefined;
	}

	render(width: number): string[] {
		const now = Date.now();
		const elapsed = now - this.dueMilliseconds;
		const state = this.reminderState();
		const live = this.clock.fullscreen && (state === "pending" || state === "delivered") && elapsed < MONTH_MILLISECONDS && this.withinLiveWindow();
		const { dayStart, dayEnd } = this.labels;
		const sameDay = now >= dayStart && now < dayEnd;
		const dated = !live || !sameDay;
		if (live !== this.live || dated !== this.dated || state !== this.state || now >= this.nextChange || !this.lines) {
			const timeToken = reminderTimeToken(state);
			const dueTime = this.theme.fg(timeToken, `for ${dated ? this.labels.dated : this.labels.time}`);
			const suffix = REMINDER_TERMINAL_LABELS[state] ?? (live ? relativeReminderDue(this.dueMilliseconds, now) : "");
			const target = suffix ? `${dueTime}${dimDot(this.theme)}${this.theme.fg(timeToken, suffix)}` : dueTime;
			const timing = live ? nextElapsedChange(Math.abs(elapsed), elapsed < 0) : undefined;
			this.nextChange = timing ? now + timing.delay : Infinity;
			this.resolution = timing?.resolution ?? 0;
			this.live = live;
			this.dated = dated;
			this.state = state;
			this.lines = new TeamLines(scheduleReminderLines(this.theme, { target, message: this.message, expanded: this.expanded, count: this.count, state }), this.expanded ? "wrap" : "clip");
		}
		if (live) {
			const nextDayChange = now < dayStart ? dayStart : sameDay ? dayEnd : Infinity;
			this.clock.requestAt(this.nextChange, now, this.resolution);
			this.clock.requestAt(Math.min(nextDayChange, this.dueMilliseconds + MONTH_MILLISECONDS), now);
		}
		return this.lines.render(width);
	}
}

const REMINDER_TERMINAL_LABELS: Partial<Record<ReminderRowState, string>> = { cancelled: "cancelled", gone: "unavailable" };

const REMINDER_MARKERS = {
	delivered: { token: "customMessageLabel", glyph: "ok", bar: { unicode: "│", ascii: ":" } },
	cancelled: { token: "muted", glyph: "line", bar: { unicode: "┆", ascii: "-" } },
	gone: { token: "warning", glyph: "emptyBullet", bar: { unicode: "·", ascii: "." } },
} as const;

function scheduleReminderLines(theme: ThemeLike, options: { target: string; message: string; expanded: boolean; count: string; state: ReminderRowState }): TeamLine[] {
	const marker = options.state === "pending" ? undefined : REMINDER_MARKERS[options.state];
	const prefix = marker ? `${theme.fg(marker.token, glyphs()[marker.glyph].trimEnd())} ` : stackPrefix(theme);
	const header = `${prefix}${reminderBody(theme, options.target, options.message, options.count)}`;
	const lineLimit = options.expanded ? Number.POSITIVE_INFINITY : SEND_PREVIEW_LINES;
	return [header, ...quotedBody(theme, options.message, { lineLimit, barToken: marker?.token ?? "toolBullet", barGlyph: marker?.bar[glyphStyle()] })];
}

export function renderReminderToolCall(args: Record<string, unknown>, theme: ThemeLike, context: ToolRenderContextLike) {
	return renderPendingCall(reminderCallBody(theme, args ?? {}), theme, context, context?.cwd);
}

export function renderReminderToolResult(
	result: { isError?: boolean; details?: unknown; content?: unknown },
	options: { expanded: boolean },
	theme: ThemeLike,
	context: ToolRenderContextLike,
	clock: ReminderRedrawClock,
	reminderState: () => ReminderRowState,
	withinLiveWindow: () => boolean,
): TeamLines | ReminderResultView {
	const args = (context?.args ?? {}) as Record<string, unknown>;
	if (context?.isError || result?.isError) {
		return new TeamLines(errorLines(theme, reminderCallBody(theme, args), textContent(result), options.expanded), options.expanded ? "wrap" : "clip");
	}
	const details = result.details as { scheduledAt: string; message: string };
	return new ReminderResultView(theme, Date.parse(details.scheduledAt), details.message, options.expanded, clock, reminderState, withinLiveWindow);
}

interface ReminderClock {
	day: string;
	time: string;
	relative: string;
}

/**
 * Splits a reminder tool's time text into its day, its time with zone, and its relative part.
 * @example reminderClock("Nov 27, 2026, 6:45pm GMT+2 (in 15m)") // { day: "Nov 27", time: "6:45pm GMT+2", relative: "in 15m" }
 */
function reminderClock(text: string): ReminderClock {
	const match = /^(\w+ \d+), \d+, (\S+ \S+)(?: \((.+)\))?$/.exec(text)!;
	return { day: match[1]!, time: match[2]!, relative: match[3] ?? "" };
}

/** @example clockText({ day: "Nov 28", time: "9:00am GMT+2", relative: "" }, "Nov 27") // "Nov 28, 9:00am" */
function clockText(clock: ReminderClock, today: string): string {
	const time = clock.time.replace(/ \S+$/, "");
	return clock.day === today ? time : `${clock.day}, ${time}`;
}

/** A wake_when time on the list's clock. @example isoClock("2026-12-08T15:40:00.000Z").time // "5:40pm" in Asia/Jerusalem */
function isoClock(iso: string): ReminderClock {
	const { time, dated } = reminderDueLabels(new Date(iso));
	return { day: dated.slice(0, dated.indexOf(",")), time, relative: "" };
}

type CheckState = "running" | "result" | "lost";
type WakeStatus = "seen" | "requested" | "unknown";

interface CheckListRow {
	id: string;
	slug: string;
	state: CheckState;
	deadline?: string;
	lastHeartbeat: string | null;
	wakes: Array<{ kind: string; status: WakeStatus }>;
}

interface ReminderListDetails {
	now: string;
	reminders: Array<{ id: string; slug: string; armedAt: string; wakeAt: string }>;
	checks?: CheckListRow[];
}

const CHECK_STATES: Record<CheckState, { label: string; token: string }> = { running: { label: "running", token: "success" }, result: { label: "ended", token: "muted" }, lost: { label: "lost", token: "warning" } };
const WAKE_STATUS_TOKENS: Record<WakeStatus, string> = { seen: "success", requested: "muted", unknown: "warning" };

function reminderListLines(theme: ThemeLike, details: ReminderListDetails): TeamLine[] {
	const now = reminderClock(details.now);
	const checks = details.checks ?? [];
	const checkCounts = (Object.keys(CHECK_STATES) as CheckState[]).flatMap((state) => {
		const count = checks.filter((check) => check.state === state).length;
		return count > 0 ? [theme.fg(CHECK_STATES[state].token, `${plural(count, "check")} ${CHECK_STATES[state].label}`)] : [];
	});
	const header = headerLine(theme, "List Wakes", "", [theme.fg("muted", `${details.reminders.length} pending`), ...checkCounts, theme.fg("dim", `now ${now.time}`)]);
	if (details.reminders.length + checks.length === 0) return [header, `${treeConnector(theme, "└")}${theme.fg("muted", "no pending wakes")}`];
	const reminders = details.reminders.map((reminder) => ({ ...reminder, wake: reminderClock(reminder.wakeAt), armed: reminderClock(reminder.armedAt) }));
	const slugWidth = Math.max(...[...reminders, ...checks].map((row) => row.slug.length));
	const idWidth = Math.max(...[...reminders, ...checks].map((row) => row.id.length));
	const wakeWidth = Math.max(0, ...reminders.map((row) => clockText(row.wake, now.day).length));
	const stateWidth = Math.max(0, ...checks.map((check) => CHECK_STATES[check.state].label.length));
	const reminderCells = reminders.map((row) => ({
		...row,
		facts: `${theme.fg("text", "wakes ")}${theme.bold(padVisible(clockText(row.wake, now.day), wakeWidth))}  ${theme.fg("success", row.wake.relative)}`,
		right: `armed ${clockText(row.armed, now.day)}, ${row.armed.relative}`,
	}));
	const checkCells = checks.map((check) => ({
		...check,
		facts: [
			theme.fg(CHECK_STATES[check.state].token, padVisible(CHECK_STATES[check.state].label, stateWidth)),
			check.state === "running" && check.deadline ? `${theme.fg("text", "until ")}${theme.bold(clockText(isoClock(check.deadline), now.day))}` : "",
			check.wakes.map((wake) => theme.fg(WAKE_STATUS_TOKENS[wake.status], `${wake.kind} ${wake.status}`)).join(theme.fg("dim", ", ")),
		].filter((part) => part.length > 0).join("  "),
		right: check.lastHeartbeat ? `heartbeat ${clockText(isoClock(check.lastHeartbeat), now.day)}` : "no heartbeat",
	}));
	const rows = [...reminderCells, ...checkCells];
	const cells = rows.map((row, index) => {
		const branch = index === rows.length - 1 ? "└" : "├";
		const left = `${treeConnector(theme, branch)}${theme.fg("accent", padVisible(row.slug, slugWidth))}  ${theme.fg("muted", padVisible(row.id, idWidth))}  ${row.facts}`;
		return { left, right: theme.fg("dim", row.right) };
	});
	// The armed column yields as a whole, before any row's wake facts would clip.
	const rightFrom = Math.max(...cells.map((cell) => visibleLength(cell.left) + 2 + visibleLength(cell.right)));
	return [header, ...cells.map((cell): TeamLine => ({ ...cell, rightFrom }))];
}

export function renderReminderListCall(theme: ThemeLike, context: ToolRenderContextLike) {
	return renderPendingCall(callBody(theme, "List Wakes", ""), theme, context, context?.cwd);
}

export function renderReminderListResult(result: { isError?: boolean; content?: unknown; details?: unknown }, options: { expanded: boolean }, theme: ThemeLike, context: ToolRenderContextLike): TeamLines {
	const mode = options.expanded ? "wrap" : "clip";
	if (context?.isError || result?.isError) return new TeamLines(errorLines(theme, callBody(theme, "List Wakes", ""), textContent(result), options.expanded), mode);
	return new TeamLines(reminderListLines(theme, result.details as ReminderListDetails), mode);
}

type CancelOutcome = "cancelled" | "delivered" | "unknown" | "stopped" | "stop-requested" | "already-ended" | "supervisor-gone";

interface CancelResultView {
	reminder?: string;
	id?: string;
	slug?: string;
	result: CancelOutcome;
	message?: string;
	wakeAt?: string;
	/** A wake_when check's command, quoted under its row as a cancelled wake's message is. */
	command?: string;
	outcome?: { cause: string };
}

const CANCEL_OUTCOME_TOKENS: Record<CancelOutcome, string> = {
	cancelled: "success", delivered: "muted", unknown: "warning",
	stopped: "success", "stop-requested": "warning", "already-ended": "muted", "supervisor-gone": "warning",
};
const CANCEL_OUTCOME_NOTES: Record<Exclude<CancelOutcome, "cancelled" | "stopped">, string> = {
	delivered: "already delivered, nothing to cancel", unknown: "no wake with this ID or slug",
	"stop-requested": "still running, its outcome will wake you", "already-ended": "already ended, nothing to stop", "supervisor-gone": "its supervisor exited without a result",
};

function cancelNote(theme: ThemeLike, entry: CancelResultView): string {
	if (entry.result === "cancelled") return `${theme.fg("text", "was due ")}${theme.bold(clockText(reminderClock(entry.wakeAt!), ""))}`;
	if (entry.result === "stopped") return `${theme.fg("text", "cause ")}${theme.bold(entry.outcome!.cause)}`;
	return theme.fg("dim", CANCEL_OUTCOME_NOTES[entry.result]);
}

function cancelCallBody(theme: ThemeLike, args: Record<string, unknown>, counts: string[] = []): string {
	const requested = args.reminders as string[] | undefined;
	return callBody(theme, "Cancel Wakes", "", [theme.fg("muted", requested ? `${requested.length} requested` : "all pending"), ...counts]);
}

function cancelReminderLines(theme: ThemeLike, args: Record<string, unknown>, results: CancelResultView[], expanded: boolean): TeamLine[] {
	const counts = (Object.keys(CANCEL_OUTCOME_TOKENS) as CancelOutcome[]).flatMap((outcome) => {
		const count = results.filter((entry) => entry.result === outcome).length;
		return count > 0 ? [theme.fg(CANCEL_OUTCOME_TOKENS[outcome], `${count} ${outcome}`)] : [];
	});
	const header = `${stackPrefix(theme)}${cancelCallBody(theme, args, counts)}`;
	if (results.length === 0) return [header, `${treeConnector(theme, "└")}${theme.fg("muted", "nothing to cancel")}`];
	const outcomeWidth = Math.max(...results.map((entry) => entry.result.length));
	const nameWidth = Math.max(...results.map((entry) => (entry.slug ?? entry.reminder!).length));
	const idWidth = Math.max(...results.map((entry) => (entry.id ?? "").length));
	const lineLimit = expanded ? Number.POSITIVE_INFINITY : SEND_PREVIEW_LINES;
	return [header, ...results.flatMap((entry, index): TeamLine[] => {
		const branch = index === results.length - 1 ? "└" : "├";
		const name = entry.slug ? theme.fg("accent", padVisible(entry.slug, nameWidth)) : theme.fg("warning", padVisible(entry.reminder!, nameWidth));
		const row = `${treeConnector(theme, branch)}${theme.fg(CANCEL_OUTCOME_TOKENS[entry.result], padVisible(entry.result, outcomeWidth))}  ${name}  ${theme.fg("muted", padVisible(entry.id ?? "", idWidth))}  ${cancelNote(theme, entry)}`;
		const body = entry.message ?? entry.command;
		if (body === undefined) return [row];
		return [row, ...quotedBody(theme, body, { lineLimit, barToken: "muted", indent: `${treeStem(theme, branch)}  ` })];
	})];
}

export function renderReminderCancelCall(args: Record<string, unknown>, theme: ThemeLike, context: ToolRenderContextLike) {
	return renderPendingCall(cancelCallBody(theme, args ?? {}), theme, context, context?.cwd);
}

export function renderReminderCancelResult(result: { isError?: boolean; content?: unknown; details?: unknown }, options: { expanded: boolean }, theme: ThemeLike, context: ToolRenderContextLike): TeamLines {
	const mode = options.expanded ? "wrap" : "clip";
	const args = (context?.args ?? {}) as Record<string, unknown>;
	if (context?.isError || result?.isError) return new TeamLines(errorLines(theme, cancelCallBody(theme, args), textContent(result), options.expanded), mode);
	return new TeamLines(cancelReminderLines(theme, args, (result.details as { results: CancelResultView[] }).results, options.expanded), mode);
}
