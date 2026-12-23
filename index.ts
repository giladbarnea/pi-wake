import crypto from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { defineTool, type ExtensionAPI, type ExtensionContext, type SlashCommandInfo, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { latestReminderRecords, MAX_LIVE_REMINDER_ROWS, recentReminderCalls, reminderIdsByCall, reminderType, type ReminderRecord } from "./records.ts";
import { ReminderRedrawClock } from "./reminder-clock.ts";
import { humanDayTime, humanDuration, humanTime } from "./time-text.ts";
import { MAX_WAKE_MINUTES, wakeAtTime } from "./wake-at.ts";
import { createWakeWhen } from "./wake-when.ts";
import type { ReminderRowState } from "./presentation.ts";
import { nestedRenderers } from "./nested-rows.ts";
import { renderReminderCancelCall, renderReminderCancelResult, renderReminderListCall, renderReminderListResult, renderReminderToolCall, renderReminderToolResult } from "./render.ts";

type JsonRecord = Record<string, unknown>;

function toolResult(payload: JsonRecord) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
		details: { ...payload },
	};
}

interface Reminder extends Omit<ReminderRecord, "armedAt" | "wakeAt"> {
	armedAt: Date;
	wakeAt: Date;
	timer?: ReturnType<typeof setTimeout>;
}

const reminderSlugWords = {
	adjectives: ["amber", "brisk", "calm", "clever", "dusty", "eager", "fuzzy", "gentle", "golden", "hollow", "jolly", "lively", "mellow", "misty", "nimble", "plucky", "quiet", "rapid", "rusty", "silver", "steady", "sunny", "swift", "witty"],
	nouns: ["badger", "beacon", "cedar", "comet", "falcon", "fern", "harbor", "heron", "lantern", "maple", "meadow", "otter", "pebble", "pine", "quail", "raven", "river", "robin", "sparrow", "spruce", "thistle", "tulip", "walrus", "willow"],
} as const;

const bareReminderSlugs = reminderSlugWords.adjectives.flatMap((adjective) => reminderSlugWords.nouns.map((noun) => `${adjective}-${noun}`));

/** Scan from a random starting point; use a suffix only when every bare name is taken. @example reminderSlug(new Set(bareReminderSlugs)) // a two-word name ending in -2 */
function reminderSlug(used: ReadonlySet<string>): string {
	const start = crypto.randomInt(reminderSlugWords.adjectives.length) * reminderSlugWords.nouns.length + crypto.randomInt(reminderSlugWords.nouns.length);
	for (let offset = 0; offset < bareReminderSlugs.length; offset++) {
		const slug = bareReminderSlugs[(start + offset) % bareReminderSlugs.length]!;
		if (!used.has(slug)) return slug;
	}
	const stem = bareReminderSlugs[start]!;
	let suffix = 2;
	while (used.has(`${stem}-${suffix}`)) suffix++;
	return `${stem}-${suffix}`;
}


const ownershipKey: unique symbol = Symbol.for("giladbarnea.pi-wake.owner");
type ReminderOwners = WeakMap<ExtensionContext["sessionManager"], symbol>;
const processState = globalThis as { [ownershipKey]?: ReminderOwners };
const owners = processState[ownershipKey] ??= new WeakMap();

export interface PendingReminder {
	readonly slug: string;
	readonly wakeAt: Date;
}

type PendingListener = (pending: readonly PendingReminder[]) => void;
interface PendingView {
	pending: readonly PendingReminder[];
	listeners: Set<PendingListener>;
}

// A Team widget may subscribe through a different installed Wake copy than the owner.
const pendingViewKey: unique symbol = Symbol.for("giladbarnea.pi-wake.pending-view");
const viewState = globalThis as { [pendingViewKey]?: WeakMap<ExtensionContext["sessionManager"], PendingView> };
const pendingViews = viewState[pendingViewKey] ??= new WeakMap();

/** Marks the renderers a copy offers while no copy has registered its tools, so another copy can tell them from a registered tool's. */
const earlyRowsKey: unique symbol = Symbol.for("giladbarnea.pi-wake.early-rows");

function isBundledTeamCommand(command: SlashCommandInfo): boolean {
	if (command.source !== "extension" || !/^team(?::\d+)?$/.test(command.name)) return false;
	try {
		const packagePath = join(dirname(realpathSync(command.sourceInfo.path)), "package.json");
		const manifest: { name?: string; dependencies?: Record<string, string> } = JSON.parse(readFileSync(packagePath, "utf8"));
		return manifest.name === "@giladbarnea/pi-simple-team" && !manifest.dependencies?.["@giladbarnea/pi-wake"];
	} catch {
		return false;
	}
}

export function registerReminders(pi: ExtensionAPI, onPendingChanged?: PendingListener): void {
	const token = Symbol();
	/** The attached session, owned or not. */
	let session: ExtensionContext["sessionManager"] | undefined;
	let savedWakes: { leafId: string | null; callIds: Map<string, string>; records: Map<string, ReminderRecord> } | undefined;
	let owner: ExtensionContext["sessionManager"] | undefined;
	let pendingView: PendingView | undefined;
	let unsubscribe: (() => void) | undefined;
	let toolsRegistered = false;
	let reminderCallIds = new Map<string, string>();
	let liveReminderCalls = new Set<string>();
	const reminderClock = new ReminderRedrawClock();
	/** This session's reminders by ID, restored from the session's records on every session start. */
	const reminders = new Map<string, Reminder>();
	let reminderCount = 0;
	const reminderSlugs = (): string[] => [...reminders.values()].map((reminder) => reminder.slug);
	/** Redraws a pending wake's row inside a Code Mode row, which keeps drawn lines until told, by the call's ID. */
	const nestedPendingRows = new Map<string, () => void>();
	const wakeWhen = createWakeWhen(pi, { newSlug: (checkSlugs) => reminderSlug(new Set([...reminderSlugs(), ...checkSlugs])) });

	/** A wake row's state. Unknown only while Pi has redrawn the chat but not yet sent session_start; the row then looks pending. */
	function rowState(toolCallId: string): ReminderRowState {
		if (owner) return reminders.get(reminderCallIds.get(toolCallId) ?? "")?.state ?? "gone";
		if (!session) return "pending";
		// This copy stood down. The owner, which may be older than this copy, writes every change to the session's records: read them again when an entry was added.
		const leafId = session.getLeafId();
		if (savedWakes?.leafId !== leafId) {
			const entries = session.getEntries();
			savedWakes = { leafId, callIds: reminderIdsByCall(entries, session.getSessionId()), records: latestReminderRecords(entries, session.getSessionId()) };
		}
		return savedWakes.records.get(savedWakes.callIds.get(toolCallId) ?? "")?.state ?? "gone";
	}

	const tools = defineTools();
	const earlyRows = new Map<string, ToolRenderers>(tools.map(({ name, renderShell, renderCall, renderResult }) => [name, { renderShell, renderCall, renderResult, [earlyRowsKey]: true }]));
	// /reload, /resume and /fork redraw the chat before session_start, when no copy has registered its tools yet, and a row keeps the renderers it was built with.
	// Resolvers run in load order, so the first loaded copy, the one that will own the session, replaces a later copy's offer with its own.
	pi.registerToolRenderer((name, next) => {
		const drawn = next();
		return drawn && !(earlyRowsKey in drawn) ? drawn : earlyRows.get(name) ?? drawn;
	});

	const nestedRows = new Map<string, ToolRenderers>(tools.map((tool) => [tool.name, nestedRenderers(tool, ({ toolCallId, invalidate }) => {
		if (rowState(toolCallId) === "pending") nestedPendingRows.set(toolCallId, invalidate);
	})]));
	// Pretty Codemode asks here for a nested call's renderers. Only the owner answers: a nested call leaves no entry from which another copy could read its wake's state.
	pi.events.on("pi-tool-renderers:lookup", (request) => {
		const renderers = owner && nestedRows.get((request as { toolName: string }).toolName);
		if (renderers) Object.assign(request as object, { renderers });
	});

	function publishPending(): void {
		const view = pendingView!;
		view.pending = [...reminders.values()].flatMap((reminder) => reminder.state === "pending" ? [{ slug: reminder.slug, wakeAt: new Date(reminder.wakeAt) }] : []);
		for (const listener of view.listeners) listener(view.pending);
	}

	function remindersChanged(): void {
		publishPending();
		reminderClock.repaint();
		for (const [toolCallId, redraw] of nestedPendingRows) {
			if (rowState(toolCallId) === "pending") continue;
			nestedPendingRows.delete(toolCallId);
			redraw();
		}
	}

	function recordReminder(reminder: Reminder): void {
		const { timer: _timer, ...fields } = reminder;
		pi.appendEntry<ReminderRecord>(reminderType, { ...fields, armedAt: reminder.armedAt.toISOString(), wakeAt: reminder.wakeAt.toISOString() });
	}

	/** Arms a pending reminder's timer. One that is already due fires at once and says how late it is. */
	function armReminder(reminder: Reminder): void {
		const delayMilliseconds = reminder.wakeAt.getTime() - Date.now();
		reminder.timer = setTimeout(() => {
			if (!owner || owners.get(owner) !== token || reminder.state !== "pending" || reminders.get(reminder.id) !== reminder) return;
			const now = new Date();
			const lateness = delayMilliseconds < 0 ? ` It is ${humanDuration(Math.round((now.getTime() - reminder.wakeAt.getTime()) / 1000))} late: it was due at ${humanTime(reminder.wakeAt)}.` : "";
			reminder.state = "delivered";
			recordReminder(reminder);
			pi.sendMessage(
				{ customType: reminderType, content: `Scheduled wake ${reminder.slug}: it's ${humanTime(now)} now.${lateness}\n\n${reminder.message}`, display: false },
				{ deliverAs: "followUp", triggerTurn: true },
			);
			remindersChanged();
		}, Math.max(0, delayMilliseconds));
		reminder.timer.unref();
	}

	function clearTimers(): void {
		for (const reminder of reminders.values()) clearTimeout(reminder.timer);
		reminders.clear();
	}

	function releaseOwner(): void {
		clearTimers();
		wakeWhen.detach();
		reminderClock.stop();
		reminderCallIds.clear();
		liveReminderCalls.clear();
		nestedPendingRows.clear();
		if (owner && owners.get(owner) === token) {
			owners.delete(owner);
			pendingView!.pending = [];
		}
		owner = undefined;
		pendingView = undefined;
	}

	pi.on("session_start", (_event, context) => {
		const manager = context.sessionManager;
		session = manager;
		savedWakes = undefined;
		unsubscribe?.();
		unsubscribe = undefined;
		if (owner && owner !== manager) releaseOwner();
		// Legacy Simple Team has already registered its tools and will arm its timer even when those tools are excluded.
		if (pi.getCommands().some(isBundledTeamCommand)) return;
		const view = pendingViews.get(manager) ?? { pending: [], listeners: new Set<PendingListener>() };
		pendingViews.set(manager, view);
		const listener = context.mode === "tui" ? onPendingChanged : undefined;
		if (listener) {
			view.listeners.add(listener);
			unsubscribe = () => view.listeners.delete(listener);
		}
		const currentOwner = owners.get(manager);
		if (currentOwner && currentOwner !== token) {
			listener?.(view.pending);
			return;
		}
		owners.set(manager, token);
		owner = manager;
		pendingView = view;
		if (!toolsRegistered) {
			for (const tool of tools) pi.registerTool(tool);
			toolsRegistered = true;
		}

		// RPC can emit session_start twice; replace the previous arms. A fork's inherited records remain with its origin.
		clearTimers();
		if (context.hasUI) context.ui.setWidget("pi-simple-team-reminder-clock", reminderClock.widget);
		const entries = manager.getEntries?.() ?? [];
		const sessionId = manager.getSessionId?.();
		const records = latestReminderRecords(entries, sessionId);
		reminderCallIds = reminderIdsByCall(entries, sessionId);
		liveReminderCalls = recentReminderCalls(manager.getBranch?.() ?? []);
		reminderCount = records.size;
		for (const record of records.values()) {
			const reminder: Reminder = { ...record, armedAt: new Date(record.armedAt), wakeAt: new Date(record.wakeAt) };
			reminders.set(reminder.id, reminder);
			if (reminder.state === "pending") armReminder(reminder);
		}
		publishPending();
		wakeWhen.attach(context);
	});

	pi.on("session_tree", (_event, context) => {
		savedWakes = undefined;
		if (owner !== context.sessionManager) return;
		liveReminderCalls = recentReminderCalls(context.sessionManager.getBranch());
		reminderClock.repaint();
	});

	pi.on("tool_result", (event, context) => {
		if (owner !== context.sessionManager || event.toolName !== "schedule_wake" || event.parentToolCallId || event.isError) return;
		liveReminderCalls.add(event.toolCallId);
		if (liveReminderCalls.size > MAX_LIVE_REMINDER_ROWS) liveReminderCalls.delete(liveReminderCalls.values().next().value!);
	});

	pi.on("session_shutdown", () => {
		session = undefined;
		unsubscribe?.();
		unsubscribe = undefined;
		releaseOwner();
	});

	function defineTools() {
		return [
			defineTool({
				name: "schedule_wake",
				label: "Schedule Wake",
				description: "Schedule a one-shot wake for this session. If work needs a later check, arm it before ending your turn. For periodic checks, arm the next after each check. A fork doesn't inherit your wakes.",
				renderShell: "self",
				renderCall: (args, theme, context) => renderReminderToolCall(args, theme, context),
				renderResult: (result, options, theme, context) => renderReminderToolResult(result, options, theme, context, reminderClock, () => rowState(context.toolCallId), () => liveReminderCalls.has(context.toolCallId)),
				parameters: Type.Object({
					delayMinutes: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: MAX_WAKE_MINUTES, description: "Minutes until this session wakes" })),
					at: Type.Optional(Type.String({ description: "When this session wakes, instead of delayMinutes: a local date-time like 2026-12-08 12:00 (this machine's time zone), or an ISO time with an offset like 2026-12-09T10:00+01:00" })),
					message: Type.String({ minLength: 1, description: "Custom message that wakes you" }),
				}, { additionalProperties: false }),
				async execute(toolCallId, params, _signal, _onUpdate, context) {
					if ((params.at === undefined) === (params.delayMinutes === undefined)) throw new Error("Pass exactly one of at (a date-time) or delayMinutes (minutes from now) to schedule_wake. No wake was scheduled.");
					const armedAt = new Date();
					const wakeAt = params.at === undefined ? new Date(armedAt.getTime() + params.delayMinutes! * 60_000) : wakeAtTime(params.at, armedAt);
					const delaySeconds = Math.round((wakeAt.getTime() - armedAt.getTime()) / 1000);
					const slug = reminderSlug(new Set([...reminderSlugs(), ...wakeWhen.slugs()]));
					const reminder: Reminder = { sessionId: context.sessionManager.getSessionId(), id: `reminder-${++reminderCount}`, slug, message: params.message, armedAt, wakeAt, state: "pending" };
					reminders.set(reminder.id, reminder);
					reminderCallIds.set(toolCallId, reminder.id);
					recordReminder(reminder);
					armReminder(reminder);
					publishPending();
					return {
						content: [{ type: "text" as const, text: `Scheduled wake ${slug}: It's ${humanDayTime(armedAt)} now. This session will wake in ${delaySeconds} seconds (${humanDuration(delaySeconds)}) at ${humanDayTime(wakeAt)}.` }],
						details: { scheduledAt: wakeAt.toISOString(), message: params.message, slug },
					};
				},
			}),

			defineTool({
				name: "list_wakes",
				label: "List Wakes",
				renderShell: "self",
				renderCall: (_args, theme, context) => renderReminderListCall(theme, context),
				renderResult: (result, options, theme, context) => renderReminderListResult(result, options, theme, context),
				description: "List your pending wakes in this session: ID, slug, and when each was armed and is due, in absolute and relative time. Delivered and cancelled wakes are left out. Also lists your wake_when checks, with each one's progress and whether Pi has seen its wakes.",
				parameters: Type.Object({}, { additionalProperties: false }),
				async execute() {
					const now = Date.now();
					const pending = [...reminders.values()].filter((reminder) => reminder.state === "pending").sort((first, second) => first.wakeAt.getTime() - second.wakeAt.getTime());
					const checks = wakeWhen.allChecks().length > 0 ? { checks: wakeWhen.list() } : {};
					return toolResult({
						now: humanTime(new Date(now)),
						reminders: pending.map((reminder) => ({
							id: reminder.id, slug: reminder.slug,
							armedAt: `${humanTime(reminder.armedAt)} (${humanDuration(Math.round((now - reminder.armedAt.getTime()) / 1000))} ago)`,
							wakeAt: `${humanTime(reminder.wakeAt)} (in ${humanDuration(Math.max(0, Math.round((reminder.wakeAt.getTime() - now) / 1000)))})`,
						})),
						...checks,
					});
				},
			}),

			defineTool({
				name: "cancel_wakes",
				label: "Cancel Wakes",
				renderShell: "self",
				renderCall: (args, theme, context) => renderReminderCancelCall(args, theme, context),
				renderResult: (result, options, theme, context) => renderReminderCancelResult(result, options, theme, context),
				description: "Cancel your pending wakes in this session, by ID or slug, or all of them with all: true. Each result says cancelled, delivered or unknown; a cancelled one returns its message and wake time, so you can schedule it again with schedule_wake. Also stops wake_when checks, by ID or slug or with all: true; a stopped check reports its outcome here instead of waking you.",
				parameters: Type.Object({
					reminders: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Wake IDs or slugs to cancel" })),
					all: Type.Optional(Type.Boolean({ description: "Cancel every pending wake. Leaving out reminders without all: true cancels nothing." })),
				}, { additionalProperties: false }),
				async execute(_toolCallId, params) {
					if (params.reminders && params.all) throw new Error("Pass either reminders or all: true to cancel_wakes, not both. Nothing was cancelled.");
					if (!params.reminders && params.all !== true) throw new Error("Pass the wake IDs or slugs to cancel, or all: true to cancel every pending wake. Nothing was cancelled.");
					let changed = false;
					const cancel = (reminder: Reminder): JsonRecord => {
						if (reminder.state === "pending") {
							clearTimeout(reminder.timer);
							reminder.state = "cancelled";
							recordReminder(reminder);
							changed = true;
						}
						return { id: reminder.id, slug: reminder.slug, result: reminder.state, ...(reminder.state === "cancelled" ? { message: reminder.message, wakeAt: humanTime(reminder.wakeAt) } : {}) };
					};
					const matchesReminder = (identifier: string) => [...reminders.values()].some((reminder) => reminder.id === identifier || reminder.slug === identifier);
					const checks = params.reminders
						? params.reminders.filter((identifier) => !matchesReminder(identifier)).flatMap((identifier) => wakeWhen.findChecks(identifier))
						: wakeWhen.allChecks().filter((check) => wakeWhen.isRunning(check));
					const isCheck = (identifier: string) => checks.some((check) => check.id === identifier || check.slug === identifier);
					const results: JsonRecord[] = params.reminders
						? params.reminders.filter((identifier) => !isCheck(identifier)).map((identifier) => {
							const matches = [...reminders.values()].filter((reminder) => reminder.id === identifier || reminder.slug === identifier);
							const reminder = matches.find((candidate) => candidate.state === "pending") ?? matches.at(-1);
							return reminder ? { reminder: identifier, ...cancel(reminder) } : { reminder: identifier, result: "unknown" };
						})
						: [...reminders.values()].filter((reminder) => reminder.state === "pending").map(cancel);
					if (changed) remindersChanged();
					if (checks.length === 0) return toolResult({ results });
					const stopped = await wakeWhen.cancel(checks);
					return toolResult({ results: [...results, ...stopped.results], checkOutcomes: stopped.checkOutcomes });
				},
			}),

			wakeWhen.tool,
		];
	}
}

export default function (pi: ExtensionAPI): void {
	registerReminders(pi);
}
