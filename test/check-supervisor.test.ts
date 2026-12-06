import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, test } from "bun:test";
import { lockState, lockSupervisor, lockSupported, observeCheck, OverdueTracker, overdueDeadline, prepareCheckDirectory, readClock, spawnSupervisor, type CheckResult, type ClockSample, type SupervisorSpec } from "../check-supervisor.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wake-check-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
let checks = 0;

/** Rows of every live process: PID, parent, group and command line. */
function processes() {
	const output = spawnSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,pgid=,stat=,command="], { encoding: "utf8" }).stdout;
	return output.trim().split("\n").map((line) => {
		const [pid, parent, group, state, ...command] = line.trim().split(/\s+/);
		return { pid: Number(pid), parent: Number(parent), group: Number(group), state: state!, command: command.join(" ") };
	});
}

const groupMembers = (group: number) => processes().filter((row) => row.group === group && !row.state.startsWith("Z"));

/** Every live descendant of `ancestor`, by parent links. */
function descendants(ancestor: number) {
	const rows = processes();
	const found = new Set([ancestor]);
	for (let grew = true; grew;) {
		grew = false;
		for (const row of rows) if (found.has(row.parent) && !found.has(row.pid)) { found.add(row.pid); grew = true; }
	}
	return rows.filter((row) => row.pid !== ancestor && found.has(row.pid) && !row.state.startsWith("Z"));
}

async function waitFor<T>(read: () => T | undefined | null | false, label: string, milliseconds = 10_000): Promise<T> {
	const deadline = performance.now() + milliseconds;
	for (;;) {
		const value = read();
		if (value) return value;
		assert.ok(performance.now() < deadline, `Timed out waiting for ${label}`);
		await Bun.sleep(20);
	}
}

/** Starts one check the way the tool will: lock, spawn with the held lock, close Pi's copy, authorize. */
async function startCheck(command: string, spec: Partial<SupervisorSpec> = {}, prepare?: (directory: string) => void) {
	const directory = path.join(root, `check-${++checks}`);
	prepareCheckDirectory(directory);
	prepare?.(directory);
	const descriptor = lockSupervisor(directory);
	const supervisor = spawnSupervisor(directory, descriptor, { command, cwd: directory, timeoutMs: 60_000, tickMs: 100, stallMs: 32_000, ...spec });
	fs.closeSync(descriptor);
	await supervisor.authorize();
	const file = (name: string) => path.join(directory, name);
	const read = (name: string) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), "utf8").trim() : undefined);
	return {
		directory,
		supervisor: supervisor.pid,
		file,
		read,
		/** The command's leader PID, which is also its process group. */
		leader: () => waitFor(() => Number(read("leader")) || undefined, "the command's leader"),
		supervisorAlive: () => processes().some((row) => row.pid === supervisor.pid && !row.state.startsWith("Z")),
		result: () => waitFor(() => (read("result.json") ? (JSON.parse(read("result.json")!) as CheckResult) : undefined), "the result"),
		/** Waits for the supervisor to exit, which follows its stop within its bounded cleanup, then returns the group's remaining members. */
		async finished(group?: number) {
			const asked = performance.now();
			await waitFor(() => !processes().some((row) => row.pid === supervisor.pid && !row.state.startsWith("Z")), "the supervisor to exit");
			assert.ok(performance.now() - asked < 3_000, "The group went before the supervisor's 5-second cleanup bound ran out");
			return group === undefined ? [] : groupMembers(group);
		},
	};
}

test("an exit reports the command's own wait value, without claiming a signal", async () => {
	const cases: Array<[string, number]> = [
		["false", 1], ["if true; then exit 3; fi", 3], ["true # comment", 0], ["exec sleep 0", 0], ["set -e; false; true", 1],
		["if true; then", 2], ["sleep 0 &", 0], ["mkdir sub; cd sub; true", 0], ["exit 137", 137],
	];
	await Promise.all(cases.map(async ([command, expected]) => {
		const check = await startCheck(command);
		const result = await check.result();
		assert.equal(result.cause, "exit", command);
		assert.equal(result.waitValue, expected, command);
		assert.equal(result.arm, null, `${command} never sent a heartbeat`);
		assert.equal(result.waitNote, expected >= 128 ? "may mean signal 9" : undefined, command);
		assert.ok(!fs.existsSync(path.join(check.directory, "sub", "result.json")), "The result stays in the check directory");
		await check.finished();
	}));
}, 20_000);

test("$WAKE_WHEN_TIMEOUT stops a slow step inside the command's group, passes exit codes through, and fails loudly on a missing command", async () => {
	const check = await startCheck([
		"echo $$ > leader",
		`"$WAKE_WHEN_TIMEOUT" 0.5 sh -c 'ps -o pgid= -p $$ > step-group; sleep 30'; echo "slow=$?"`,
		// Like a Go program or Bash 3.2's read -t: the step ignores or resets SIGALRM, and the helper still stops it with TERM.
		"before=$(/usr/bin/perl -MTime::HiRes=time -e 'print time')",
		`"$WAKE_WHEN_TIMEOUT" 0.5 /usr/bin/perl -e '$SIG{ALRM} = "IGNORE"; alarm 1; sleep 30'; echo "ignores-alarm=$?"`,
		`/usr/bin/perl -MTime::HiRes=time -e 'printf "ignores-alarm-took=%.1f\\n", time - $ARGV[0]' "$before"`,
		// A step that ignores TERM too gets KILL after the grace period.
		`"$WAKE_WHEN_TIMEOUT" 0.5 /usr/bin/perl -e '$SIG{ALRM} = $SIG{TERM} = "IGNORE"; sleep 30'; echo "ignores-term=$?"`,
		`"$WAKE_WHEN_TIMEOUT" 5 sh -c 'kill -TERM $$'; echo "signalled=$?"`,
		`"$WAKE_WHEN_TIMEOUT" 5 sh -c 'exit 7'; echo "exit=$?"`,
		`"$WAKE_WHEN_TIMEOUT" 5 no-such-command-for-wake-when; echo "missing=$?"`,
		`"$WAKE_WHEN_TIMEOUT" 5; echo "usage=$?"`,
	].join("\n"));
	const group = await check.leader();
	const result = await check.result();
	assert.equal(result.cause, "exit");
	assert.match(result.outputTail, /slow=124\n/, "A timed-out step reports 124, as timeout does");
	assert.match(result.outputTail, /ignores-alarm=124\n/, "TERM stops a step that ignores SIGALRM");
	assert.ok(Number(/ignores-alarm-took=([\d.]+)/.exec(result.outputTail)![1]) < 1.5, "TERM, not the later KILL, stopped it");
	assert.match(result.outputTail, /ignores-term=124\n/, "KILL stops a step that ignores TERM");
	assert.match(result.outputTail, /signalled=143\n/, "A step killed by a signal reports 128 + the signal");
	assert.match(result.outputTail, /exit=7\n/);
	assert.match(result.outputTail, /cannot run no-such-command-for-wake-when: .+\nmissing=127\n/);
	assert.match(result.outputTail, /usage=125\n/);
	assert.equal(Number(check.read("step-group")), group, "The bounded step ran in the command's own process group");
	assert.ok(result.decided.elapsedMs - JSON.parse(check.read("started.json")!).elapsedMs < 6_000, "Three 30-second steps were each cut within half a second plus the grace");
}, 20_000);

test("a lock utility without the descriptor form is refused, and the real one is accepted", () => {
	assert.equal(lockSupported(), true);
	const stub = path.join(root, "old-lockf");
	// Like lockf before macOS 15: a bare descriptor number is not a lockable file, and no command is a usage error.
	fs.writeFileSync(stub, "#!/bin/sh\necho 'usage: lockf [-kns] [-t seconds] file command [arguments]' >&2\nexit 64\n", { mode: 0o755 });
	process.env.PI_WAKE_CHECK_TEST_LOCKF = stub;
	try {
		assert.equal(lockSupported(), false);
	} finally {
		delete process.env.PI_WAKE_CHECK_TEST_LOCKF;
	}
	assert.equal(lockSupported(), true);
});

test("a command that signals its own group cannot end the supervisor's steps", async () => {
	const check = await startCheck("trap '' HUP TERM INT; echo hb >&3; for i in 1 2 3 4 5 6 7 8; do kill -TERM 0; kill -HUP 0; kill -INT 0; sleep 0.1; done; exit 4");
	const result = await check.result();
	assert.deepEqual([result.cause, result.detail, result.waitValue], ["exit", undefined, 4]);
	await check.finished();
}, 20_000);

test("a heartbeat and an exit seen on the same tick save the arm receipt first", async () => {
	const check = await startCheck("echo finishing >&3; echo done; exit 3", { tickMs: 500 });
	const result = await check.result();
	assert.equal(result.cause, "exit");
	assert.equal(result.waitValue, 3);
	assert.equal(result.arm?.text, "finishing");
	assert.equal(result.outputTail, "done\n");
	assert.deepEqual(JSON.parse(check.read("progress.json")!).arm, result.arm);
}, 20_000);

test("an exit already observed wins over a waiting cancel", async () => {
	const check = await startCheck("echo $$ > leader; exit 8", { tickMs: 1_000 });
	const leader = await check.leader();
	await waitFor(() => !processes().some((row) => row.pid === leader && !row.state.startsWith("Z")), "the command to exit");
	assert.equal(check.read(".tick-state") && JSON.parse(check.read(".tick-state")!).stamp, JSON.parse(check.read("started.json")!).elapsedMs, "No tick has sampled yet");
	fs.writeFileSync(check.file("cancel"), "");
	const result = await check.result();
	assert.deepEqual([result.cause, result.waitValue], ["exit", 8]);
}, 20_000);

test("the deadline stops a check that never sent a heartbeat, and it was never armed", async () => {
	const check = await startCheck("echo $$ > leader; sleep 60", { timeoutMs: 500 });
	const group = await check.leader();
	const result = await check.result();
	const started = JSON.parse(check.read("started.json")!);
	assert.equal(result.cause, "timeout");
	assert.equal(result.waitValue, undefined, "A stop decision carries no wait value");
	assert.equal(result.arm, null);
	assert.ok(result.decided.elapsedMs >= started.deadlineElapsedMs, "Timeout is decided on the first sample at or past the deadline");
	assert.ok(result.decided.elapsedMs < started.deadlineElapsedMs + 1_000);
	assert.deepEqual(await check.finished(group), []);
}, 20_000);

test("heartbeats that stop make a stall at the bound, and an earlier burst cannot extend it", async () => {
	// 30,000 records: draining them over later ticks would keep the check fresh for seconds.
	const check = await startCheck("echo $$ > leader; seq -f beat-%g 30000 >&3; sleep 60", { stallMs: 1_000 });
	const group = await check.leader();
	const result = await check.result();
	const spawn = JSON.parse(check.read("started.json")!).elapsedMs;
	assert.equal(result.cause, "stall");
	assert.ok(result.arm, "The burst armed the check");
	assert.ok(fs.statSync(check.file("heartbeat.log")).size > 4096 * 10, "The burst far exceeded one tick's read budget");
	const credited = result.latestHeartbeat!.elapsedMs - spawn, decided = result.decided.elapsedMs - spawn;
	assert.ok(credited < 500, `The last credited heartbeat came from the burst's first ticks, at ${credited} ms`);
	assert.ok(decided >= 1_000 && decided < 1_800, `Stalled ${decided} ms after spawn`);
	assert.deepEqual(await check.finished(group), []);
}, 20_000);

test("cancel stops the whole group and frees both locks", async () => {
	const check = await startCheck("echo $$ > leader; sleep 60 & echo hb >&3; wait");
	const group = await check.leader();
	assert.equal(lockState(check.file("program.lock")), "busy");
	assert.equal(lockState(check.file("supervisor.lock")), "busy");
	await waitFor(() => groupMembers(group).length >= 3, "leader, helper and the background sleep in one group");
	fs.writeFileSync(check.file("cancel"), "");
	const result = await check.result();
	assert.equal(result.cause, "cancel");
	assert.deepEqual(await check.finished(group), []);
	assert.equal(lockState(check.file("program.lock")), "free");
	assert.equal(lockState(check.file("supervisor.lock")), "free");
	assert.ok(fs.existsSync(check.file("lifeline-eof")), "The helper saw the lifeline close");
}, 20_000);

test("an ordinary exit with a child left alive still closes the lifeline on that child", async () => {
	const check = await startCheck("echo $$ > leader; sleep 60 & echo $! > leaf; exit 7");
	const group = await check.leader();
	const result = await check.result();
	assert.equal(result.waitValue, 7);
	assert.deepEqual(await check.finished(group), []);
	assert.equal(lockState(check.file("program.lock")), "free");
}, 20_000);

test("SIGTERM to the supervisor acts at once, even while it waits on a long tick", async () => {
	const check = await startCheck("echo $$ > leader; echo hb >&3; sleep 60", { tickMs: 8_000 });
	const group = await check.leader();
	await waitFor(() => descendants(check.supervisor).some((row) => row.command.includes("tool.pl tick")), "the first tick");
	const signalled = performance.now();
	process.kill(check.supervisor, "SIGTERM");
	const result = await check.result();
	assert.equal(result.cause, "sigterm");
	assert.deepEqual(await check.finished(group), []);
	assert.ok(performance.now() - signalled < 2_000, "The 8-second tick did not delay the stop");
}, 20_000);

test("SIGKILL to the supervisor: the helper stops the group, and Pi sees an armed loss with no holder", async () => {
	const check = await startCheck("echo $$ > leader; echo hb >&3; sleep 60 & wait", { tickMs: 8_000 });
	const group = await check.leader();
	await waitFor(() => check.read("progress.json"), "the arm receipt");
	const owned = await waitFor(() => { const rows = descendants(check.supervisor); return rows.some((row) => row.command.includes("tool.pl tick") && row.group === group) && rows; }, "the second tick, joined to the group");
	assert.ok(owned.every((row) => row.group === group), "Every supervisor child, the blocked tick included, is in the job's group");
	process.kill(check.supervisor, "SIGKILL");
	await waitFor(() => !processes().some((row) => owned.some((gone) => gone.pid === row.pid) && !row.state.startsWith("Z")), "every owned process to go", 5_000);
	assert.deepEqual(groupMembers(group), []);
	assert.equal(check.read("result.json"), undefined);
	assert.deepEqual(observeCheck(check.directory), { state: "lost", armed: true, startupConfirmed: true, programLockHeld: false, progress: JSON.parse(check.read("progress.json")!) });
}, 20_000);

test("the helper ignores HUP, TERM and INT and holds neither lock", async () => {
	const check = await startCheck("echo $$ > leader; echo hb >&3; sleep 60");
	const group = await check.leader();
	const helper = await waitFor(() => groupMembers(group).find((row) => row.command.includes("tool.pl job")), "the helper");
	process.kill(helper.pid, "SIGHUP");
	process.kill(helper.pid, "SIGTERM");
	process.kill(helper.pid, "SIGINT");
	await Bun.sleep(300);
	assert.ok(groupMembers(group).some((row) => row.pid === helper.pid), "The helper survived HUP, TERM and INT");
	if (process.platform === "linux") {
		const targets = fs.readdirSync(`/proc/${helper.pid}/fd`).map((fd) => { try { return fs.readlinkSync(`/proc/${helper.pid}/fd/${fd}`); } catch { return ""; } });
		assert.ok(!targets.some((target) => target.endsWith(".lock")), `The helper holds no lock: ${targets.join(", ")}`);
		const leader = fs.readdirSync(`/proc/${group}/fd`).map((fd) => `${fd}:${fs.readlinkSync(`/proc/${group}/fd/${fd}`)}`);
		assert.deepEqual(leader.map((entry) => entry.split(":")[0]).sort(), ["0", "1", "2", "3", "4"], `The command keeps only stdio, the heartbeat and the program lock: ${leader.join(", ")}`);
		assert.ok(leader.includes(`4:${check.file("program.lock")}`));
	}
	fs.writeFileSync(check.file("cancel"), "");
	assert.equal((await check.result()).cause, "cancel");
	assert.deepEqual(await check.finished(group), []);
}, 20_000);

test("a lost helper is detected, and the supervisor stops its still-owned job", async () => {
	const check = await startCheck("echo $$ > leader; echo hb >&3; sleep 60 & wait");
	const group = await check.leader();
	const helper = await waitFor(() => groupMembers(group).find((row) => row.command.includes("tool.pl job")), "the helper");
	process.kill(helper.pid, "SIGKILL");
	const result = await check.result();
	assert.deepEqual([result.cause, result.detail], ["failure", "helper-lost"]);
	assert.deepEqual(await check.finished(group), []);
	assert.equal(check.read("lifeline-eof"), undefined, "The dead helper never saw EOF");
}, 20_000);

test("a stopped command is not an exit", async () => {
	const check = await startCheck("echo $$ > leader; echo hb >&3; sleep 60");
	const group = await check.leader();
	process.kill(group, "SIGSTOP");
	await Bun.sleep(600);
	assert.equal(check.read("result.json"), undefined);
	fs.writeFileSync(check.file("cancel"), "");
	assert.equal((await check.result()).cause, "cancel");
	assert.deepEqual(await check.finished(group), []);
}, 20_000);

test("without Pi's authorization the supervisor launches nothing, and Pi sees an unconfirmed startup", async () => {
	const directory = path.join(root, `check-${++checks}`);
	prepareCheckDirectory(directory);
	const descriptor = lockSupervisor(directory);
	assert.equal(lockState(path.join(directory, "supervisor.lock")), "busy");
	// A launcher that hands over the held lock (its fd 3) and dies before authorizing: the supervisor reads EOF instead of "launch".
	const launcher = spawn(process.execPath, ["-e", `
		const { spawnSupervisor } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../check-supervisor.ts"))});
		spawnSupervisor(${JSON.stringify(directory)}, 3, { command: "touch started-command", cwd: ${JSON.stringify(directory)}, timeoutMs: 60000 });
		process.exit(0);
	`], { stdio: ["inherit", "inherit", "inherit", descriptor] });
	fs.closeSync(descriptor);
	await new Promise((resolve) => launcher.once("exit", resolve));
	await waitFor(() => lockState(path.join(directory, "supervisor.lock")) === "free", "the supervisor to give up");
	assert.ok(!fs.existsSync(path.join(directory, "started-command")));
	assert.deepEqual(observeCheck(directory), { state: "lost", armed: false, startupConfirmed: false, programLockHeld: false, progress: null });
}, 20_000);

test.skipIf(process.platform !== "linux")("a result with a program-lock holder left is a survivor observation", async () => {
	const check = await startCheck("true");
	await check.result();
	await check.finished();
	const holder = spawn("/usr/bin/flock", ["-n", check.file("program.lock"), "sleep", "30"], { stdio: "ignore" });
	try {
		await waitFor(() => lockState(check.file("program.lock")) === "busy", "the stand-in holder");
		const observation = observeCheck(check.directory);
		assert.equal(observation.state, "result");
		assert.equal(observation.state === "result" && observation.survivor, true);
	} finally {
		holder.kill("SIGKILL");
	}
}, 20_000);

test("the output tail is the last 16 KiB, starting on a whole UTF-8 character", async () => {
	const check = await startCheck(`printf 'x'; for i in $(seq 9000); do printf 'é'; done; echo; echo 'last!'`);
	const result = await check.result();
	assert.equal(result.outputTruncated, true);
	assert.ok(Buffer.byteLength(result.outputTail) <= 16_384);
	assert.ok(!result.outputTail.includes("\uFFFD"), "No broken character at the cut");
	assert.match(result.outputTail, /^é+\nlast!\n$/);
	assert.equal(result.outputLog, check.file("output.log"));
}, 20_000);

test("a failed jobs snapshot is an observation failure, not an exit", async () => {
	const check = await startCheck("echo $$ > leader; sleep 60", {}, (directory) => fs.mkdirSync(path.join(directory, ".jobs")));
	const group = await check.leader();
	const result = await check.result();
	assert.deepEqual([result.cause, result.detail, result.waitValue], ["failure", "jobs-snapshot", undefined]);
	assert.deepEqual(await check.finished(group), []);
}, 20_000);

test("when the result cannot be published, the lifeline still closes", async () => {
	const check = await startCheck("echo $$ > leader; sleep 60", {}, (directory) => fs.mkdirSync(path.join(directory, "result.json")));
	const group = await check.leader();
	fs.writeFileSync(check.file("cancel"), "");
	assert.deepEqual(await check.finished(group), []);
	assert.ok(fs.statSync(check.file("result.json")).isDirectory(), "Nothing was published over the obstacle");
	assert.equal(lockState(check.file("program.lock")), "free");
}, 20_000);

test("the clock is the host's boot-tagged, sleep-inclusive elapsed clock", () => {
	const first = readClock();
	const second = readClock();
	assert.equal(second.bootId, first.bootId);
	assert.ok(second.elapsedMs >= first.elapsedMs);
	if (process.platform === "linux") {
		assert.equal(first.bootId, fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
		const uptimeMs = Number(fs.readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000;
		assert.ok(Math.abs(uptimeMs - first.elapsedMs) < 1_000, "CLOCK_BOOTTIME matches /proc/uptime");
	}
}, 20_000);

test("overdue needs two distinct reconciles past deadline and grace, with the lock busy and no result, and reports once", () => {
	const now = (elapsedMs: number, bootId = "boot"): ClockSample => ({ bootId, elapsedMs, wallMs: 0 });
	const deadline = overdueDeadline({ bootId: "boot", elapsedMs: 0, wallMs: 0, timeoutMs: 1_000, deadlineElapsedMs: 1_000 }, now(0));
	const tracker = new OverdueTracker();
	const poll = (pollId: number, elapsedMs: number, options: { bootId?: string; lock?: "busy" | "free"; result?: () => boolean } = {}) =>
		tracker.observe({ pollId, now: now(elapsedMs, options.bootId), deadline, supervisorLock: options.lock ?? "busy", hasResult: options.result ?? (() => false) });
	assert.equal(poll(1, 6_000), "quiet", "Exactly at deadline + grace is not past it");
	assert.equal(poll(2, 6_001), "quiet");
	assert.equal(poll(3, 6_002, { bootId: "other" }), "quiet", "Another boot is never compared");
	assert.equal(poll(4, 6_003), "quiet");
	assert.equal(poll(5, 6_004, { lock: "free" }), "quiet");
	assert.equal(poll(6, 6_005), "quiet");
	assert.equal(poll(6, 6_005), "quiet", "The same reconcile twice is one observation");
	assert.equal(poll(7, 6_006), "overdue");
	assert.equal(poll(8, 6_007), "quiet", "Reported once");
	assert.equal(poll(9, 6_008, { result: () => true }), "terminal", "A later result is its own outcome");

	const racing = new OverdueTracker();
	const busy = { now: now(7_000), deadline, supervisorLock: "busy" as const };
	racing.observe({ ...busy, pollId: 1, hasResult: () => false });
	let reads = 0;
	assert.equal(racing.observe({ ...busy, pollId: 2, hasResult: () => ++reads === 2 }), "terminal", "A result on the last reread wins over the diagnostic");

	assert.deepEqual(overdueDeadline(null, now(500)), { bootId: "boot", elapsedMs: 32_500, startupConfirmed: false }, "Without a confirmed spawn, the launch sample plus the startup window");
}, 20_000);
