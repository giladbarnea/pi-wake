/**
 * wake_when's rows: the call, its reply and its wake messages, read only from the model-facing facts and the call's arguments.
 * One indent and one faint rule in both states, at the note bar's column, so ctrl+o adds rows below and moves nothing sideways.
 */
import os from "node:os";
import { type Component, Container, MouseRegion } from "@earendil-works/pi-tui";
import { errorLines, TeamLines, type TeamLine, type ThemeLike } from "./render.ts";
import { padVisible } from "./render-support/ansi.ts";
import { glyphs } from "./render-support/glyphs.ts";
import { renderPendingCall, textContent } from "./render-support/text.ts";
import { faintRule, stackPrefix, toolLabel } from "./render-support/theme.ts";
import { reminderDueLabels } from "./presentation.ts";

type Facts = Record<string, any>;
type Verdict = { marker: (theme: ThemeLike) => string; token: string; label: string; at?: string; cause?: string };
type Row = { key: string; value: string; continuation?: string[] };

const OUTPUT_PREVIEW = 3;

/**
 * Splits a wake_when reply or wake into its kind and facts.
 * @example parseFacts('wake_when armed\n{"slug":"a"}') // { kind: "armed", facts: { slug: "a" } }
 */
export function parseFacts(text: string): { kind: string; facts: Facts } {
	const match = /^wake_when (\S+)\n([\s\S]+)$/.exec(text);
	if (!match) throw new Error(`Not a wake_when reply: ${text.split("\n")[0]}`);
	return { kind: match[1]!, facts: JSON.parse(match[2]!) as Facts };
}

const clock = (iso: string): string => reminderDueLabels(new Date(iso)).time;
const home = (file: string): string => file.replace(os.homedir(), "~").replace(/^\/home\/[^/]+/, "~");
const mark = (token: string, glyph: () => string) => (theme: ThemeLike) => `${theme.fg(token, glyph().trimEnd())} `;

function verdict(kind: string, facts: Facts): Verdict {
	if (kind === "armed") return { marker: (theme) => stackPrefix(theme), token: "accent", label: `armed until ${clock(facts.deadline)}` };
	if (kind === "arming") return { marker: mark("warning", () => glyphs().bullet), token: "warning", label: "still arming", cause: "the call was interrupted before the first heartbeat" };
	if (kind === "overdue") return { marker: mark("warning", () => glyphs().bullet), token: "warning", label: "overdue", at: facts.observedAt, cause: "past its deadline with no outcome yet" };
	if (kind === "outcome-expired") return { marker: mark("muted", () => glyphs().emptyBullet), token: "muted", label: "outcome lost", cause: `its folder was removed after ${facts.removedAfter}` };
	if (kind === "survivor") return { marker: mark("warning", () => "!"), token: "warning", label: "a process outlived the check", at: facts.observedAt };
	const at = facts.decidedAt ?? facts.observedAt;
	const notArmed = kind === "not-armed" || kind === "outcome-not-armed" ? "not armed · " : "";
	const failed = (token: string, label: string, cause?: string): Verdict => ({ marker: mark(token, () => glyphs().cross), token, label: `${notArmed}${label}`, at, cause });
	switch (facts.cause) {
		case "exit":
			return facts.waitValue === 0
				? { marker: mark("success", () => glyphs().ok), token: "success", label: `${notArmed}exited 0`, at }
				: failed("error", `exited ${facts.waitValue}${facts.waitNote ? ` (${facts.waitNote})` : ""}`);
		case "stall":
			return failed("warning", "stalled", "no heartbeat for 32s");
		case "timeout":
			return failed("warning", "timed out", "reached its timeout");
		case "cancel":
			return { marker: mark("muted", () => glyphs().line), token: "muted", label: "stopped", at };
		case "sigterm":
		case "sighup":
			return failed("warning", `stopped by ${String(facts.cause).toUpperCase()}`);
		case "supervisor-lost":
			return failed("warning", "its supervisor was lost");
	}
	return failed("error", "its supervisor failed");
}

function outputLines(facts: Facts): string[] {
	const tail = typeof facts.outputTail === "string" ? facts.outputTail.replace(/\n$/, "") : "";
	return tail ? tail.split("\n") : [];
}

/** The expanded facts, in order; a fact without a value has no row. */
function factRows(facts: Facts, args: Facts, cause?: string): Row[] {
	const output = outputLines(facts);
	const timeout = facts.timeoutMinutes ?? args.timeoutMinutes;
	const heartbeat = facts.lastHeartbeat === undefined ? undefined : facts.lastHeartbeat ? `${clock(facts.lastHeartbeat.at)}  ${facts.lastHeartbeat.text}` : "none";
	const rows: Array<Row | undefined> = [
		cause ? { key: "cause", value: cause } : undefined,
		{ key: "command", value: String(facts.command ?? args.command ?? "") },
		timeout ? { key: "timeout", value: `${timeout}m` } : undefined,
		heartbeat ? { key: "heartbeat", value: heartbeat } : undefined,
		facts.log ? { key: "log", value: home(facts.log) } : undefined,
		output.length > 0 ? { key: "output", value: output[0]!, continuation: output.slice(1) } : undefined,
	];
	return rows.filter((row): row is Row => row !== undefined && row.value !== "");
}

/** Collapsed, the header also carries the cause and the last heartbeat; expanded shows them as rows. */
function header(theme: ThemeLike, view: Verdict, facts: Facts, expanded: boolean): string {
	const dot = theme.fg("dim", glyphs().dot);
	const heartbeat = facts.lastHeartbeat === undefined ? [] : [theme.fg("dim", facts.lastHeartbeat ? `heartbeat ${clock(facts.lastHeartbeat.at)}` : "no heartbeat")];
	const extra = expanded ? [] : [...(view.cause ? [theme.fg("muted", view.cause)] : []), ...heartbeat];
	const parts = [theme.fg(view.token, view.label), ...(view.at ? [theme.fg("dim", clock(view.at))] : []), ...extra];
	return `${view.marker(theme)}${toolLabel(theme, "Wake When")}${facts.slug ? ` ${theme.fg("accent", facts.slug)}` : ""}${dot}${parts.join(dot)}`;
}

/** Each line of `text` behind the colored note bar, two columns in. */
function quote(theme: ThemeLike, text: string, token: string): TeamLine[] {
	return text.split("\n").map((line) => ({ prefix: `  ${theme.fg(token, glyphs().codeBar)} `, text: line }));
}

/** The header, the note behind its colored bar, then behind the faint rule: the output's tail (collapsed) or every fact (expanded). */
export function outcomeLines(theme: ThemeLike, kind: string, facts: Facts, args: Facts, expanded: boolean): TeamLine[] {
	const view = verdict(kind, facts);
	const note: string | undefined = facts.note ?? args.message;
	const rule = faintRule(theme);
	const top = [header(theme, view, facts, expanded), ...(note ? quote(theme, note, view.token) : [])];
	if (!expanded) {
		const output = outputLines(facts);
		const shown = output.slice(-OUTPUT_PREVIEW);
		const hidden = output.length - shown.length;
		const hint = `${glyphs().ellipsis} ${hidden} earlier line${hidden === 1 ? "" : "s"}${glyphs().dot}ctrl+o to expand`;
		return [
			...top,
			...(hidden > 0 ? [`${rule}${theme.fg("dim", hint)}`] : []),
			...shown.map((line): TeamLine => ({ prefix: rule, text: theme.fg("toolOutput", line) })),
		];
	}
	const rows = factRows(facts, args, view.cause);
	const keyWidth = Math.max(0, ...rows.map((row) => row.key.length));
	const hang = `${rule}${" ".repeat(keyWidth + 2)}`;
	return [
		...top,
		...rows.flatMap((row): TeamLine[] => [
			{ prefix: `${rule}${theme.fg("muted", padVisible(row.key, keyWidth))}  `, text: row.key === "output" ? theme.fg("toolOutput", row.value) : row.value, hang },
			...(row.continuation ?? []).map((line): TeamLine => ({ prefix: hang, text: theme.fg("toolOutput", line) })),
		]),
	];
}

type RenderContext = { args?: object; isError?: boolean; isPartial?: boolean; executionStarted?: boolean; cwd?: string };

const callBody = (theme: ThemeLike, args: Facts): string => `${toolLabel(theme, "Wake When")} ${theme.fg("accent", String(args.command ?? ""))}`;

export const wakeWhenRenderers = {
	renderShell: "self" as const,
	renderCall(args: Facts, theme: ThemeLike, context: RenderContext) {
		return renderPendingCall(`${callBody(theme, args ?? {})}${theme.fg("dim", glyphs().dot)}${theme.fg("muted", "waiting for the first heartbeat")}`, theme, context, context?.cwd);
	},
	renderResult(result: { content?: unknown; details?: unknown }, options: { expanded: boolean }, theme: ThemeLike, context: RenderContext) {
		const args = (context?.args ?? {}) as Facts;
		const mode = options.expanded ? "wrap" : "clip";
		if (context?.isError) return new TeamLines(errorLines(theme, callBody(theme, args), textContent(result), options.expanded), mode);
		const { kind, facts } = parseFacts(textContent(result));
		return new TeamLines(outcomeLines(theme, kind, facts, args, options.expanded), mode);
	},
};

/** A wake message: its outcome like the reply's, or a reattach note behind a muted bar. */
export function renderCheckMessage(message: { content: unknown; details?: unknown }, options: { expanded: boolean }, theme: ThemeLike) {
	const mode = options.expanded ? "wrap" : "clip";
	const content = typeof message.content === "string" ? message.content : textContent(message as { content?: unknown });
	if ((message.details as { kind?: string } | undefined)?.kind === "reattach") {
		return new TeamLines([`${stackPrefix(theme)}${toolLabel(theme, "Wake When")}${theme.fg("dim", glyphs().dot)}${theme.fg("muted", "reattached")}`, ...quote(theme, content, "muted")], "wrap");
	}
	const { kind, facts } = parseFacts(content);
	return new TeamLines(outcomeLines(theme, kind, facts, {}, options.expanded), mode);
}

/**
 * Wraps a message renderer so a left click toggles that one message, as Pi's tool rows do.
 * Shown = Ctrl+O's global `expanded` OR the message's clicked flag. Pi tells a renderer of a Ctrl+O change only by
 * rendering again with the new `expanded`, so the first render that sees a change clears every clicked flag.
 */
export function clickToggledMessages<Message extends { content: unknown }, Options extends { expanded: boolean }, Theme>(
	render: (message: Message, options: Options, theme: Theme) => Component,
): (message: Message, options: Options, theme: Theme) => Component {
	/** By content, which names its check and outlives the message object when Pi rebuilds the chat. */
	const clicked = new Set<string>();
	let globalExpanded = false;
	return (message, options, theme) => {
		if (options.expanded !== globalExpanded) clicked.clear();
		globalExpanded = options.expanded;
		const key = JSON.stringify(message.content);
		const view = (): Component => render(message, { ...options, expanded: options.expanded || clicked.has(key) }, theme);
		const holder = new Container();
		holder.addChild(view());
		return new MouseRegion(holder, (event) => {
			if (event.type !== "click" || event.button !== "left") return undefined;
			if (!clicked.delete(key)) clicked.add(key);
			holder.clear();
			holder.addChild(view());
			return { handled: true };
		});
	};
}
