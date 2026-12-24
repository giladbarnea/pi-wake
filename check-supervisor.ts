import { spawn, spawnSync, type StdioOptions } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** The check supervisor's Pi-side half: prepare and lock a check directory, start the detached supervisor, read the boot-tagged clock and observe what the supervisor left. */

export const TOOL = fileURLToPath(new URL("./check-supervisor/tool.pl", import.meta.url));
export const TICK_MS = 1_000;
/** At most 30 seconds between heartbeats, plus a 2-second margin. */
export const STALL_MS = 32_000;
export const OVERDUE_GRACE_MS = 5_000;
/** How long an unconfirmed spawn may take before Pi calls the supervisor overdue. */
export const STARTUP_WINDOW_MS = 32_000;

const PERL = "/usr/bin/perl";
const LOCK_BUSY = 75;

/** A sample of the host's one sleep-inclusive elapsed clock (mach_continuous_time or CLOCK_BOOTTIME), tagged with its boot. */
export interface ClockSample {
	bootId: string;
	elapsedMs: number;
	wallMs: number;
}

export interface Heartbeat {
	elapsedMs: number;
	wallMs: number;
	text: string;
}

export interface Progress {
	/** The first valid heartbeat: the durable arm receipt. */
	arm: Heartbeat;
	latest: Heartbeat;
}

export interface Started extends ClockSample {
	timeoutMs: number;
	deadlineElapsedMs: number;
}

export type Cause = "exit" | "timeout" | "stall" | "cancel" | "sigterm" | "sighup" | "failure";

export interface CheckResult {
	cause: Cause;
	detail?: "startup" | "tick" | "helper-lost" | "jobs-snapshot";
	waitValue?: number;
	waitNote?: string;
	decided: ClockSample;
	arm: Heartbeat | null;
	latestHeartbeat: Heartbeat | null;
	observationGaps: Array<{ fromElapsedMs: number; toElapsedMs: number }>;
	outputTail: string;
	outputTruncated: boolean;
	outputLog: string;
	storageError?: string;
}

export interface SupervisorSpec {
	command: string;
	cwd: string;
	timeoutMs: number;
	tickMs?: number;
	stallMs?: number;
}

export function readClock(): ClockSample {
	const run = spawnSync(PERL, [TOOL, "clock"], { encoding: "utf8" });
	if (run.status !== 0) throw new Error(`Clock read failed: ${run.error?.message ?? run.stderr}`);
	return JSON.parse(run.stdout) as ClockSample;
}

/**
 * Creates the check directory without parents (a collision throws), its stable-inode lockfiles and logs, and the check's own copy of the supervisor's scripts.
 * The supervisor runs a script every tick, and a package update removes the installed ones under it.
 */
export function prepareCheckDirectory(directory: string): void {
	fs.mkdirSync(directory);
	for (const name of ["tool.pl", "supervisor.sh", "timeout.pl"]) fs.copyFileSync(path.join(path.dirname(TOOL), name), path.join(directory, name));
	for (const name of ["supervisor.lock", "program.lock", "heartbeat.log", "output.log"]) fs.writeFileSync(path.join(directory, name), "", { flag: "wx" });
}

/** Puts `descriptor` on fd 9 of a short lock utility (tool.pl's lock_command), which locks that open file description and exits. */
function lockDescriptor(descriptor: number): void {
	const stdio: StdioOptions = ["ignore", "ignore", "pipe", "ignore", "ignore", "ignore", "ignore", "ignore", "ignore", descriptor];
	const run = spawnSync(PERL, [TOOL, "lock", "9"], { stdio });
	if (run.status !== 0) throw new Error(`Could not take the supervisor lock: ${run.stderr}`);
}

const lockSupport = new Map<string, boolean>();

/** Whether macOS's lockf can lock an open descriptor, which it can from macOS 15. Checked once per process; Linux's flock always can. */
export function lockSupported(): boolean {
	const key = process.env.PI_WAKE_CHECK_TEST_LOCKF ?? "";
	if (process.platform !== "darwin" && !key) return true;
	if (!lockSupport.has(key)) {
		const run = spawnSync(PERL, [TOOL, "lock-check"], { encoding: "utf8" });
		if (run.status !== 0) throw new Error(`Lock check failed: ${run.error?.message ?? run.stderr}`);
		lockSupport.set(key, run.stdout.trim() === "yes");
	}
	return lockSupport.get(key)!;
}

/** Opens and locks supervisor.lock. Take it before publishing pending; the caller closes it right after spawnSupervisor. */
export function lockSupervisor(directory: string): number {
	const descriptor = fs.openSync(path.join(directory, "supervisor.lock"), "r+");
	try {
		lockDescriptor(descriptor);
	} catch (error) {
		fs.closeSync(descriptor);
		throw error;
	}
	return descriptor;
}

export interface SpawnedSupervisor {
	pid: number;
	/** Lets the supervisor start the job. If Pi dies first, the supervisor reads EOF and launches nothing. */
	authorize(): Promise<void>;
}

/** Starts the supervisor in its own session, handing it the held lock as fd 9 with no unlock in between. */
export function spawnSupervisor(directory: string, lockDescriptor: number, spec: SupervisorSpec): SpawnedSupervisor {
	const log = fs.openSync(path.join(directory, "supervisor.log"), "a");
	try {
		const child = spawn(PERL, [path.join(directory, "tool.pl"), "start", directory, spec.cwd, String(spec.timeoutMs), String(spec.tickMs ?? TICK_MS), String(spec.stallMs ?? STALL_MS), spec.command], {
			cwd: directory,
			detached: true,
			stdio: ["ignore", log, log, "ignore", "pipe", "ignore", "ignore", "ignore", "ignore", lockDescriptor],
		});
		// A failed spawn throws below; its later error event must not crash Pi a second time.
		child.once("error", () => undefined);
		child.unref();
		const authorization = child.stdio[4] as NodeJS.WritableStream & { unref?(): void };
		authorization.unref?.();
		if (child.pid === undefined) throw new Error("The supervisor did not start.");
		return {
			pid: child.pid,
			authorize: () => new Promise<void>((resolve, reject) => {
				authorization.once("error", reject);
				authorization.end("launch\n", resolve);
			}),
		};
	} finally {
		fs.closeSync(log);
	}
}

export type LockState = "free" | "busy";

function lockProbe(lockfile: string, command: string[], cwd?: string) {
	if (!fs.existsSync(lockfile)) throw new Error(`Missing lockfile ${lockfile}`);
	const run = spawnSync(PERL, [TOOL, "lock", lockfile, ...command], { encoding: "utf8", cwd });
	if (run.status !== 0 && run.status !== LOCK_BUSY) throw new Error(`Lock probe failed on ${lockfile}: ${run.status} ${run.stderr}`);
	return { state: (run.status === 0 ? "free" : "busy") as LockState, stdout: run.stdout };
}

/** Probes a lockfile without blocking. A lock I/O error throws: it is neither busy nor free. */
export function lockState(lockfile: string): LockState {
	return lockProbe(lockfile, ["/usr/bin/true"]).state;
}

function readJson<T>(file: string): T | null {
	return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as T) : null;
}

export type CheckObservation =
	| { state: "result"; result: CheckResult; progress: Progress | null; /** The supervisor exited, so the program lock was probed. */ cleanupObserved: boolean; /** A program-lock holder remained after the supervisor exited. */ survivor: boolean }
	| { state: "running"; progress: Progress | null; started: Started | null }
	| { state: "lost"; armed: boolean; startupConfirmed: boolean; programLockHeld: boolean; progress: Progress | null };

/** Pi's reconcile read. A free supervisor lock is held while result and progress are reread, so a result published before the supervisor exited wins. */
export function observeCheck(directory: string): CheckObservation {
	const file = (name: string) => path.join(directory, name);
	const probe = lockProbe(file("supervisor.lock"), [PERL, TOOL, "records"], directory);
	if (probe.state === "busy") {
		const result = readJson<CheckResult>(file("result.json"));
		const progress = readJson<Progress>(file("progress.json"));
		return result ? { state: "result", result, progress, cleanupObserved: false, survivor: false } : { state: "running", progress, started: readJson<Started>(file("started.json")) };
	}
	const records = JSON.parse(probe.stdout) as { result: CheckResult | null; progress: Progress | null };
	const programLockHeld = lockState(file("program.lock")) === "busy";
	if (records.result) return { state: "result", result: records.result, progress: records.progress, cleanupObserved: true, survivor: programLockHeld };
	return { state: "lost", armed: records.progress?.arm != null, startupConfirmed: fs.existsSync(file("started.json")), programLockHeld, progress: records.progress };
}

export interface OverdueDeadline {
	bootId: string;
	elapsedMs: number;
	startupConfirmed: boolean;
}

/** The supervisor's own deadline, or the launch sample plus the startup window when no spawn was confirmed. */
export function overdueDeadline(started: Started | null, launch: ClockSample): OverdueDeadline {
	return started
		? { bootId: started.bootId, elapsedMs: started.deadlineElapsedMs, startupConfirmed: true }
		: { bootId: launch.bootId, elapsedMs: launch.elapsedMs + STARTUP_WINDOW_MS, startupConfirmed: false };
}

export interface OverduePoll {
	/** Distinguishes reconciles; repeating one is not a second observation. */
	pollId: number;
	now: ClockSample;
	deadline: OverdueDeadline;
	supervisorLock: LockState;
	/** Rereads whether a result exists. */
	hasResult(): boolean;
}

/**
 * Reports one overdue-supervisor diagnostic after two distinct reconciles past deadline + grace, with the lock busy and no result.
 * It never signals anything, and a later result stays a separate outcome.
 *
 * @example
 * const tracker = new OverdueTracker();
 * const poll = (pollId: number, elapsedMs: number) => tracker.observe({ pollId, now: { bootId: "b", elapsedMs, wallMs: 0 }, deadline: { bootId: "b", elapsedMs: 0, startupConfirmed: true }, supervisorLock: "busy", hasResult: () => false });
 * [poll(1, 5_001), poll(2, 5_002), poll(3, 5_003)] // ["quiet", "overdue", "quiet"]
 */
export class OverdueTracker {
	private lastPollId?: number;
	private qualifying = 0;
	private reported = false;

	observe(poll: OverduePoll): "terminal" | "overdue" | "quiet" {
		if (poll.hasResult()) return "terminal";
		if (poll.pollId === this.lastPollId) return "quiet";
		this.lastPollId = poll.pollId;
		const past = poll.supervisorLock === "busy" && poll.now.bootId === poll.deadline.bootId && poll.now.elapsedMs > poll.deadline.elapsedMs + OVERDUE_GRACE_MS;
		this.qualifying = past ? this.qualifying + 1 : 0;
		if (this.qualifying < 2 || this.reported) return "quiet";
		if (poll.hasResult()) return "terminal";
		this.reported = true;
		return "overdue";
	}
}
