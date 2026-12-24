import crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { defineTool, getAgentDir, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { lockState, lockSupervisor, lockSupported, observeCheck, OverdueTracker, overdueDeadline, prepareCheckDirectory, readClock, spawnSupervisor, type CheckObservation, type CheckResult, type ClockSample, type Heartbeat, type Progress, type Started } from "./check-supervisor.ts";
import { humanDuration, humanTime } from "./time-text.ts";
import * as text from "./wake-when-text.ts";
import { clickToggledMessages, renderCheckMessage, wakeWhenRenderers } from "./wake-when-render.ts";

/** wake_when's Pi side: the tool, the session ledger, reconcile and delivery, and the "seen" receipt. */

export const checkType = "pi-wake-check";
/** The one attempt for a wake: appended before the send, so a wake is never sent twice. */
export const wakeRequestType = "pi-wake-check-wake";
export const wakeSeenType = "pi-wake-check-seen";
export const checkMessageType = "pi-wake-check-message";
export const RECONCILE_MS = 2_000;
/** A check's folder is removed this long after its outcome was delivered. */
export const RETENTION_MS = 7 * 24 * 60 * 60_000;
/** Any session's attach removes another session's idle check folder this long after its result was decided or, without a result, after its last write. */
export const ABANDONED_MS = 14 * 24 * 60 * 60_000;
const CHECK_ID = /^check-[0-9a-f]{8}$/;
/** Pi's own session ID shape (assertValidSessionId). */
const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const ARM_POLL_MS = 100;
const CANCEL_WAIT_MS = 3_000;

export interface CheckRecord {
	sessionId: string;
	id: string;
	slug: string;
	directory: string;
	command: string;
	cwd: string;
	timeoutMs: number;
	message?: string;
	launch: ClockSample;
}

export type WakeKind = "outcome" | "overdue" | "survivor";
export type Delivery = "wake" | "nextTurn";

export interface WakeRequest {
	sessionId: string;
	wakeId: string;
	checkId: string;
	kind: WakeKind;
	delivery: Delivery;
	requestedAt: string;
	/** The Pi process that sent it. Only that process can still hold the queued send. */
	processId: string;
	/** This wake already reported a program-lock holder left after the result. */
	reportsSurvivor: boolean;
}

export interface WakeSeen {
	wakeId: string;
	seenAt: string;
}

export type WakeStatus = "seen" | "requested" | "unknown";

const processKey = Symbol.for("giladbarnea.pi-wake.process-id");
const processState = globalThis as { [processKey]?: string };
/** Survives /reload in the same process, which keeps deferred sends alive. */
export const processId = processState[processKey] ??= crypto.randomUUID();

/** @example wakeId("check-1", "outcome") // "check-1:outcome" */
export const wakeId = (checkId: string, kind: WakeKind): string => `${checkId}:${kind}`;

export interface Ledger {
	checks: Map<string, CheckRecord>;
	requests: Map<string, WakeRequest>;
	/** Wake IDs Pi saw, with when. */
	seen: Map<string, string>;
	/** Wake IDs whose facts a saved tool reply already carried, with when that reply was saved. */
	replied: Map<string, string>;
}

/**
 * Reads this session's checks, wake requests, receipts and replies from all entries, every branch included.
 * @example checkLedger([], "s").checks.size // 0
 */
export function checkLedger(entries: readonly SessionEntry[], sessionId: string): Ledger {
	const ledger: Ledger = { checks: new Map(), requests: new Map(), seen: new Map(), replied: new Map() };
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === checkType && (entry.data as CheckRecord).sessionId === sessionId) ledger.checks.set((entry.data as CheckRecord).id, entry.data as CheckRecord);
		if (entry.type === "custom" && entry.customType === wakeRequestType && (entry.data as WakeRequest).sessionId === sessionId) ledger.requests.set((entry.data as WakeRequest).wakeId, entry.data as WakeRequest);
		if (entry.type === "custom" && entry.customType === wakeSeenType) ledger.seen.set((entry.data as WakeSeen).wakeId, (entry.data as WakeSeen).seenAt);
		if (entry.type === "message" && entry.message.role === "toolResult" && !entry.message.isError) {
			for (const id of (entry.message.details as { checkOutcomes?: string[] } | undefined)?.checkOutcomes ?? []) ledger.replied.set(id, entry.timestamp);
		}
	}
	return ledger;
}

/**
 * Seen once Pi preflighted the wake or took it into a run. Without a receipt it stays requested only while the sending process lives.
 * @example wakeStatus({ wakeId: "w", processId: "a" } as WakeRequest, new Set(), "b") // "unknown"
 */
export function wakeStatus(request: WakeRequest, seen: ReadonlyMap<string, string>, currentProcess: string): WakeStatus {
	if (seen.has(request.wakeId)) return "seen";
	return request.processId === currentProcess ? "requested" : "unknown";
}

/** Wall time of an elapsed-clock instant, projected from a sample on the same boot. */
const wallAt = (elapsedMs: number, sample: Pick<ClockSample, "elapsedMs" | "wallMs">): Date => new Date(sample.wallMs + elapsedMs - sample.elapsedMs);
const iso = (wallMs: number): string => new Date(wallMs).toISOString();
const heartbeatFacts = (heartbeat: Heartbeat | null | undefined) => (heartbeat ? { at: iso(heartbeat.wallMs), text: heartbeat.text } : null);

function readJson<T>(file: string): T | null {
	return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as T) : null;
}

function outcomeFacts(check: CheckRecord, observation: Extract<CheckObservation, { state: "result" | "lost" }>, survivor: boolean): Record<string, unknown> {
	const common = { checkId: check.id, slug: check.slug, command: check.command, note: check.message, log: path.join(check.directory, "output.log") };
	if (observation.state === "lost") {
		return { ...common, cause: "supervisor-lost", observedAt: new Date().toISOString(), armed: observation.armed, startupConfirmed: observation.startupConfirmed, programLockHeld: observation.programLockHeld, lastHeartbeat: heartbeatFacts(observation.progress?.latest) };
	}
	const result: CheckResult = observation.result;
	return {
		...common, cause: result.cause, detail: result.detail, waitValue: result.waitValue, waitNote: result.waitNote, decidedAt: iso(result.decided.wallMs),
		armed: result.arm !== null, lastHeartbeat: heartbeatFacts(result.latestHeartbeat),
		observationGaps: result.observationGaps.length > 0 ? result.observationGaps.map((gap) => ({ from: wallAt(gap.fromElapsedMs, result.decided).toISOString(), to: wallAt(gap.toElapsedMs, result.decided).toISOString() })) : undefined,
		storageError: result.storageError,
		survivor: survivor || undefined, outputTruncated: result.outputTruncated, outputTail: result.outputTail,
	};
}

const isDirectory = (file: string): boolean => fs.lstatSync(file).isDirectory();

/** When a check folder last mattered: its result's decision time, otherwise its newest file's mtime. */
function lastActivity(directory: string): number {
	const result = readJson<CheckResult>(path.join(directory, "result.json"));
	if (result) return result.decided.wallMs;
	return Math.max(...fs.readdirSync(directory).map((name) => fs.lstatSync(path.join(directory, name)).mtimeMs));
}

/**
 * Removes other sessions' check folders idle for ABANDONED_MS, then their emptied session folders.
 * Runs once per attachment. Only real `checks/<sessionId>/<checkId>` folders qualify, locks are probed only past the age cutoff, and a held lock keeps the folder.
 */
function sweepAbandoned(ownSessionId: string): void {
	const root = path.join(getAgentDir(), "pi-wake", "checks");
	if (!fs.existsSync(root)) return;
	const cutoff = Date.now() - ABANDONED_MS;
	for (const owner of fs.readdirSync(root)) {
		const ownerDirectory = path.join(root, owner);
		if (owner === ownSessionId || !SESSION_ID.test(owner)) continue;
		try {
			if (!isDirectory(ownerDirectory)) continue;
			for (const id of fs.readdirSync(ownerDirectory)) sweepFolder(path.join(ownerDirectory, id), cutoff);
			if (fs.readdirSync(ownerDirectory).length === 0) fs.rmdirSync(ownerDirectory);
		} catch (error) {
			console.error(`pi-wake: could not sweep the check folders in ${ownerDirectory}: ${(error as Error).message}`);
		}
	}
}

function sweepFolder(directory: string, cutoff: number): void {
	try {
		if (!CHECK_ID.test(path.basename(directory)) || !isDirectory(directory) || lastActivity(directory) > cutoff) return;
		if (lockState(path.join(directory, "supervisor.lock")) === "busy" || lockState(path.join(directory, "program.lock")) === "busy") return;
		fs.rmSync(directory, { recursive: true, force: true });
	} catch (error) {
		console.error(`pi-wake: could not sweep the check folder ${directory}: ${(error as Error).message}`);
	}
}

export interface WakeWhenHost {
	/** A fresh slug, distinct from every wake and check slug in this session. */
	newSlug(checkSlugs: ReadonlySet<string>): string;
}

type ArmWait = { state: "armed"; progress: Progress; started: Started } | { state: "result" | "lost"; observation: Extract<CheckObservation, { state: "result" | "lost" }> } | { state: "aborted" };

export function createWakeWhen(pi: ExtensionAPI, host: WakeWhenHost) {
	let context: ExtensionContext | undefined;
	let sessionId = "";
	let ledger: Ledger = checkLedger([], "");
	let timer: ReturnType<typeof setInterval> | undefined;
	let attachment = 0;
	let pollId = 0;
	/** Checks whose arm call is still running in this process; its reply carries their early outcome. */
	const liveCalls = new Set<string>();
	/** Checks with nothing left to observe in this attachment. */
	const settled = new Set<string>();
	const trackers = new Map<string, OverdueTracker>();
	/** Checks whose folder another session swept before their outcome was delivered: each gets one outcome-expired wake. */
	let expired: CheckRecord[] = [];

	pi.registerMessageRenderer(checkMessageType, clickToggledMessages(renderCheckMessage));

	const retired = (id: string): boolean => ledger.requests.has(id) || ledger.replied.has(id);

	/** The one attempt: persist the request, then send, in one synchronous stretch. */
	function deliver(check: CheckRecord, kind: WakeKind, delivery: Delivery, content: string, reportsSurvivor = false): void {
		const id = wakeId(check.id, kind);
		if (retired(id)) return;
		const request: WakeRequest = { sessionId, wakeId: id, checkId: check.id, kind, delivery, requestedAt: new Date().toISOString(), processId, reportsSurvivor };
		pi.appendEntry(wakeRequestType, request);
		ledger.requests.set(id, request);
		pi.sendMessage(
			{ customType: checkMessageType, content, display: true, details: { wakeId: id, checkId: check.id, kind } },
			delivery === "wake" ? { deliverAs: "followUp", triggerTurn: true } : { deliverAs: "nextTurn" },
		);
	}

	function reconcileCheck(check: CheckRecord, now: () => ClockSample): void {
		const observation = observeCheck(check.directory);
		const outcome = wakeId(check.id, "outcome");
		if (observation.state === "running") {
			const tracker = trackers.get(check.id) ?? new OverdueTracker();
			trackers.set(check.id, tracker);
			const verdict = tracker.observe({ pollId, now: now(), deadline: overdueDeadline(observation.started, check.launch), supervisorLock: "busy", hasResult: () => fs.existsSync(path.join(check.directory, "result.json")) });
			if (verdict === "overdue") deliver(check, "overdue", "wake", text.facts("overdue", { checkId: check.id, slug: check.slug, startupConfirmed: observation.started !== null, observedAt: new Date().toISOString(), lastHeartbeat: heartbeatFacts(observation.progress?.latest) }));
			return;
		}
		if (liveCalls.has(check.id)) return;
		// Cleanup is watched separately from delivery: a holder of the program lock left after the supervisor exited is reported once.
		const survivor = observation.state === "result" && observation.survivor;
		if (!retired(outcome)) {
			const armed = observation.state === "lost" || observation.result.arm !== null;
			deliver(check, "outcome", armed ? "wake" : "nextTurn", text.facts(armed ? "outcome" : "outcome-not-armed", outcomeFacts(check, observation, survivor)), survivor);
		}
		if (observation.state === "result" && !observation.cleanupObserved) return;
		if (survivor && !ledger.requests.get(outcome)?.reportsSurvivor) deliver(check, "survivor", "nextTurn", text.facts("survivor", { checkId: check.id, slug: check.slug, observedAt: new Date().toISOString() }), true);
		settled.add(check.id);
	}

	const unsettled = (): CheckRecord[] => [...ledger.checks.values()].filter((check) => !settled.has(check.id));

	function stopTimer(): void {
		clearInterval(timer);
		timer = undefined;
	}

	function reconcile(owned: number): void {
		if (owned !== attachment || !context) return;
		forgetSwept();
		for (const check of expired.splice(0)) deliver(check, "outcome", "wake", text.facts("outcome-expired", { checkId: check.id, slug: check.slug, command: check.command, note: check.message, removedAfter: "14 days" }));
		const open = unsettled();
		// With nothing left to observe, stop polling; a new check starts the timer again.
		if (open.length === 0) return stopTimer();
		pollId++;
		// One clock read per round, taken only when a running check needs it.
		let sample: ClockSample | undefined;
		const now = () => (sample ??= readClock());
		for (const check of open) {
			try {
				reconcileCheck(check, now);
			} catch (error) {
				// Malformed or unreadable state, or a failed clock read, is an observation failure, not a result: look again next round.
				console.error(`pi-wake: could not observe check ${check.slug}: ${(error as Error).message}`);
			}
		}
	}

	function startTimer(): void {
		if (timer) return;
		const owned = attachment;
		timer = setInterval(() => reconcile(owned), RECONCILE_MS);
		timer.unref();
		setTimeout(() => reconcile(owned), 0).unref();
	}

	/** Reattach notes held for this attachment, rendered and injected by the next run's preflight. */
	let pendingNotes: { checks: Set<string>; lastActivity: string } | undefined;

	/** One message with a note per check that is still running and has no outcome wake yet; ended checks are dropped. */
	function reattachMessage() {
		const held = pendingNotes;
		pendingNotes = undefined;
		if (!held) return undefined;
		const now = readClock();
		// Only armed checks running on this boot get a note: the others have no heartbeat or deadline to state.
		const running = [...held.checks].flatMap((id) => {
			const check = ledger.checks.get(id);
			if (!check || retired(wakeId(id, "outcome"))) return [];
			const observation = observeCheck(check.directory);
			const heartbeat = observation.state === "running" ? observation.progress?.latest : undefined;
			const started = observation.state === "running" ? observation.started : null;
			return heartbeat && started && started.bootId === now.bootId ? [{ check, heartbeat, deadline: wallAt(started.deadlineElapsedMs, now) }] : [];
		});
		if (running.length === 0) return undefined;
		const notes = running.map(({ check, heartbeat, deadline }) => text.reattachNote({
			slug: check.slug, activity: humanTime(new Date(held.lastActivity)), heartbeat: humanTime(new Date(heartbeat.wallMs)), now: humanTime(new Date(now.wallMs)),
			deadline: humanTime(deadline), remaining: humanDuration(Math.max(0, Math.round((deadline.getTime() - now.wallMs) / 1000))),
		}));
		return { customType: checkMessageType, display: true, content: notes.join("\n\n"), details: { kind: "reattach", checkIds: running.map(({ check }) => check.id) } };
	}

	function attach(attached: ExtensionContext): void {
		detach();
		context = attached;
		attachment++;
		sessionId = attached.sessionManager.getSessionId();
		const entries = attached.sessionManager.getEntries();
		ledger = checkLedger(entries, sessionId);
		// A check whose outcome was already delivered or replied cannot be running: it is not observed again.
		for (const check of ledger.checks.values()) if (retired(wakeId(check.id, "outcome"))) settled.add(check.id);
		removeExpired();
		sweepAbandoned(sessionId);
		forgetSwept();
		const open = unsettled();
		if (open.length === 0) return;
		pendingNotes = { checks: new Set(open.map((check) => check.id)), lastActivity: entries.at(-1)!.timestamp };
		startTimer();
	}

	/** When Pi got the check's outcome: the seen receipt of its wake, or the saved tool reply that carried it. A wake without a receipt never counts. */
	function deliveredAt(check: CheckRecord): number | undefined {
		const outcome = wakeId(check.id, "outcome");
		const at = ledger.seen.get(outcome) ?? ledger.replied.get(outcome);
		return at === undefined ? undefined : Date.parse(at);
	}

	/**
	 * Removes the folders of checks whose outcome Pi got at least seven days ago, and forgets them for this attachment.
	 * Runs once per attachment, off the reconcile path; only this session's own well-formed folders, and never one whose program lock is still held.
	 */
	function removeExpired(): void {
		const cutoff = Date.now() - RETENTION_MS;
		const root = path.join(getAgentDir(), "pi-wake", "checks", sessionId);
		for (const check of [...ledger.checks.values()]) {
			const delivered = deliveredAt(check);
			if (delivered === undefined || delivered > cutoff || !CHECK_ID.test(check.id) || check.directory !== path.join(root, check.id)) continue;
			try {
				if (fs.existsSync(check.directory) && lockState(path.join(check.directory, "program.lock")) === "busy") continue;
				fs.rmSync(check.directory, { recursive: true, force: true });
				ledger.checks.delete(check.id);
				settled.delete(check.id);
			} catch (error) {
				console.error(`pi-wake: could not remove the folder of check ${check.slug}: ${(error as Error).message}`);
			}
		}
	}

	/**
	 * Forgets checks whose folder is gone, before anything observes them; one whose outcome was never delivered is queued for its outcome-expired wake.
	 * Another session can sweep a folder while this one stays attached, so it runs at attach, every reconcile round and every list or cancel.
	 */
	function forgetSwept(): void {
		for (const check of [...ledger.checks.values()]) {
			if (fs.existsSync(check.directory)) continue;
			ledger.checks.delete(check.id);
			settled.delete(check.id);
			if (!retired(wakeId(check.id, "outcome"))) expired.push(check);
		}
		if (expired.length > 0) startTimer();
	}

	const presentChecks = (): CheckRecord[] => {
		forgetSwept();
		return [...ledger.checks.values()];
	};

	function detach(): void {
		stopTimer();
		attachment++;
		context = undefined;
		pendingNotes = undefined;
		expired = [];
		settled.clear();
		trackers.clear();
	}

	/** Appends one receipt per wake when Pi preflights it or takes it into a run. */
	function receipt(message: { customType?: string; details?: unknown } | undefined): void {
		if (!context || message?.customType !== checkMessageType) return;
		const id = (message.details as { wakeId?: string } | undefined)?.wakeId;
		if (!id || ledger.seen.has(id)) return;
		const seenAt = new Date().toISOString();
		ledger.seen.set(id, seenAt);
		pi.appendEntry<WakeSeen>(wakeSeenType, { wakeId: id, seenAt });
	}

	pi.on("before_agent_start", (event) => {
		receipt(event.messageType === "custom" ? event.message : undefined);
		if (!context) return undefined;
		const message = reattachMessage();
		return message ? { message } : undefined;
	});
	pi.on("message_start", (event) => receipt(event.message.role === "custom" ? event.message : undefined));

	async function waitForArm(directory: string, signal: AbortSignal | undefined): Promise<ArmWait> {
		const file = (name: string) => path.join(directory, name);
		for (let round = 1; ; round++) {
			const progress = readJson<Progress>(file("progress.json"));
			if (progress) return { state: "armed", progress, started: readJson<Started>(file("started.json"))! };
			if (fs.existsSync(file("result.json")) || (round % 10 === 0 && lockState(file("supervisor.lock")) === "free")) {
				const observation = observeCheck(directory);
				if (observation.state !== "running") return { state: observation.state, observation } as ArmWait;
			}
			if (signal?.aborted) return { state: "aborted" };
			await new Promise((resolve) => setTimeout(resolve, ARM_POLL_MS));
		}
	}

	const tool = defineTool({
		name: "wake_when",
		label: text.toolLabel,
		...wakeWhenRenderers,
		description: text.toolDescription,
		parameters: Type.Object({
			command: Type.String({ description: text.commandParameter }),
			timeoutMinutes: Type.Number({ description: text.timeoutParameter }),
			message: Type.Optional(Type.String({ description: text.messageParameter })),
		}, { additionalProperties: false }),
		async execute(_toolCallId, params, signal, _onUpdate, toolContext) {
			if (!params.command.trim()) throw new Error(text.rejections.blankCommand);
			if (!Number.isFinite(params.timeoutMinutes) || params.timeoutMinutes <= 0) throw new Error(text.rejections.badTimeout);
			if (!toolContext.sessionManager.getSessionFile()) throw new Error(text.rejections.nonpersistentSession);
			if (process.platform !== "darwin" && process.platform !== "linux") throw new Error(text.rejections.unsupportedHost(process.platform));
			if (!context || context.sessionManager !== toolContext.sessionManager) throw new Error(text.rejections.unavailable);
			// The clock read doubles as the host preflight: missing Perl or modules fail here, before anything is pending.
			const launch = readClock();
			if (!lockSupported()) throw new Error(text.rejections.lockUnsupported);
			const id = `check-${crypto.randomUUID().slice(0, 8)}`;
			const directory = path.join(getAgentDir(), "pi-wake", "checks", sessionId, id);
			fs.mkdirSync(path.dirname(directory), { recursive: true });
			prepareCheckDirectory(directory);
			const check: CheckRecord = {
				sessionId, id, slug: host.newSlug(new Set([...ledger.checks.values()].map((existing) => existing.slug))), directory,
				command: params.command, cwd: toolContext.cwd, timeoutMs: Math.round(params.timeoutMinutes * 60_000), message: params.message, launch,
			};
			fs.writeFileSync(path.join(directory, "spec.json"), JSON.stringify(check), { flag: "wx" });
			let descriptor: number;
			try {
				descriptor = lockSupervisor(directory);
			} catch (error) {
				// Nothing is pending yet: leave no directory behind.
				fs.rmSync(directory, { recursive: true });
				throw error;
			}
			let authorize: () => Promise<void>;
			try {
				pi.appendEntry(checkType, check);
				ledger.checks.set(id, check);
				liveCalls.add(id);
				authorize = spawnSupervisor(directory, descriptor, { command: check.command, cwd: check.cwd, timeoutMs: check.timeoutMs }).authorize;
			} finally {
				fs.closeSync(descriptor);
			}
			startTimer();
			try {
				await authorize();
				const armed = await waitForArm(directory, signal);
				const base = { checkId: id, slug: check.slug, log: path.join(directory, "output.log") };
				if (armed.state === "armed") {
					const deadline = wallAt(armed.started.deadlineElapsedMs, armed.progress.arm);
					const details = { ...base, state: "armed", deadline: deadline.toISOString(), armedAt: iso(armed.progress.arm.wallMs) };
					return { content: [{ type: "text" as const, text: text.facts("armed", details) }], details };
				}
				if (armed.state === "aborted") {
					const details = { ...base, state: "arming" };
					return { content: [{ type: "text" as const, text: text.facts("arming", details) }], details };
				}
				const outcome = outcomeFacts(check, armed.observation, false);
				const details = { ...base, state: "not-armed", outcome, checkOutcomes: [wakeId(id, "outcome")] };
				// If this reply is never saved, the next attachment no longer finds it and recovers the outcome on the next turn.
				ledger.replied.set(wakeId(id, "outcome"), new Date().toISOString());
				return { content: [{ type: "text" as const, text: text.facts("not-armed", outcome) }], details };
			} finally {
				liveCalls.delete(id);
			}
		},
	});

	/** list_wakes rows: each check with its state, deadline and its wakes' delivery status. */
	function list(): Record<string, unknown>[] {
		return presentChecks().map((check) => {
			const observation = observeCheck(check.directory);
			const started = observation.state === "running" ? observation.started : readJson<Started>(path.join(check.directory, "started.json"));
			return {
				id: check.id, slug: check.slug, command: check.command.length > 80 ? `${check.command.slice(0, 77)}...` : check.command,
				state: observation.state, armed: observation.state === "lost" ? observation.armed : observation.progress?.arm != null,
				deadline: started ? iso(started.wallMs + started.timeoutMs) : undefined,
				lastHeartbeat: observation.progress?.latest ? iso(observation.progress.latest.wallMs) : null,
				wakes: [...ledger.requests.values()].filter((request) => request.checkId === check.id).map((request) => ({ kind: request.kind, status: wakeStatus(request, ledger.seen, processId) })),
			};
		});
	}

	function findChecks(identifier: string): CheckRecord[] {
		return presentChecks().filter((check) => check.id === identifier || check.slug === identifier);
	}

	/** Writes each stop request, then briefly waits for the real outcomes; a returned outcome retires its wake. */
	async function cancel(checks: readonly CheckRecord[]): Promise<{ results: Record<string, unknown>[]; checkOutcomes: string[] }> {
		const running = checks.filter((check) => observeCheck(check.directory).state === "running");
		// While this call waits, its reply owns the outcomes it may carry, as an arm call's does.
		const claimed = running.filter((check) => !liveCalls.has(check.id));
		for (const check of claimed) liveCalls.add(check.id);
		for (const check of running) fs.writeFileSync(path.join(check.directory, "cancel"), "");
		const deadline = Date.now() + CANCEL_WAIT_MS;
		while (running.some((check) => !fs.existsSync(path.join(check.directory, "result.json"))) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, ARM_POLL_MS));
		const checkOutcomes: string[] = [];
		const results = checks.map((check) => {
			const observation = observeCheck(check.directory);
			const base = { id: check.id, slug: check.slug, command: check.command, timeoutMinutes: check.timeoutMs / 60_000 };
			if (!running.includes(check)) return { ...base, result: observation.state === "lost" ? "supervisor-gone" : "already-ended" };
			if (observation.state === "running") return { ...base, result: "stop-requested" };
			const id = wakeId(check.id, "outcome");
			if (!retired(id)) checkOutcomes.push(id);
			return { ...base, result: observation.state === "lost" ? "supervisor-gone" : "stopped", outcome: outcomeFacts(check, observation, false) };
		});
		for (const id of checkOutcomes) ledger.replied.set(id, new Date().toISOString());
		for (const check of claimed) liveCalls.delete(check.id);
		return { results, checkOutcomes };
	}

	return {
		attach,
		detach,
		tool,
		list,
		findChecks,
		allChecks: presentChecks,
		isRunning: (check: CheckRecord) => observeCheck(check.directory).state === "running",
		cancel,
		slugs: () => new Set([...ledger.checks.values()].map((check) => check.slug)),
	};
}
