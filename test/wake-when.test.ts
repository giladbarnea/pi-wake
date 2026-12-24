import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterAll, setSystemTime, test } from "bun:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { lockState } from "../check-supervisor.ts";
import { pendingWakeCount, reminderType } from "../records.ts";
import { checkLedger, checkMessageType, checkType, processId, wakeRequestType, wakeSeenType, wakeStatus, type WakeRequest } from "../wake-when.ts";

const extensionPath = path.resolve(import.meta.dir, "..", "index.ts");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wake-when-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
afterAll(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	fs.rmSync(root, { recursive: true, force: true });
});
let directories = 0;

async function startSession(directory: string, sessionManager: SessionManager, faux: FauxProviderHandle, errors: unknown[], extension = extensionPath) {
	const modelRuntime = await ModelRuntime.create({ authPath: path.join(directory, "auth.json"), modelsPath: null, refreshOnCreate: false });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.setRuntimeApiKey(faux.provider.id, "local-test");
	const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, additionalExtensionPaths: [extension], noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: directory, agentDir: directory, model: faux.getModel(), modelRuntime, resourceLoader, sessionManager,
		settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
	});
	await session.bindExtensions({ onError: (error) => errors.push(error) });
	return session;
}
type Session = Awaited<ReturnType<typeof startSession>>;

async function stopSession(session: Session): Promise<void> {
	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	session.dispose();
}

async function waitFor<T>(read: () => T | undefined | false, label: string, milliseconds = 15_000): Promise<T> {
	const deadline = performance.now() + milliseconds;
	for (;;) {
		const value = read();
		if (value) return value;
		assert.ok(performance.now() < deadline, `Timed out waiting for ${label}`);
		await Bun.sleep(20);
	}
}

const custom = <T>(manager: SessionManager, type: string): T[] => manager.getEntries().flatMap((entry) => entry.type === "custom" && entry.customType === type ? [entry.data as T] : []);
const wakeMessages = (manager: SessionManager) => manager.getEntries().flatMap((entry) => entry.type === "custom_message" && entry.customType === checkMessageType ? [entry] : []);
const factsOf = (content: unknown): Record<string, unknown> => JSON.parse(String(content).slice(String(content).indexOf("\n") + 1));
const noted = () => Array.from({ length: 12 }, () => fauxAssistantMessage("Noted."));

/** A persisted session with the extension, its faux provider, and the reply of one wake_when call. */
async function armed(command: string, timeoutMinutes = 1, extension = extensionPath) {
	const directory = path.join(root, `session-${++directories}`);
	fs.mkdirSync(directory);
	const manager = SessionManager.create(directory, path.join(directory, "sessions"));
	const faux = fauxProvider({ models: [{ id: "faux-wake-when" }] });
	const errors: unknown[] = [];
	const session = await startSession(directory, manager, faux, errors, extension);
	faux.setResponses([fauxAssistantMessage([fauxToolCall("wake_when", { command, timeoutMinutes, message: "Check the build." })]), ...noted()]);
	await session.prompt("Arm a check.");
	const result = session.messages.find((message) => message.role === "toolResult" && message.toolName === "wake_when");
	assert.ok(result?.role === "toolResult", "wake_when replied");
	return { directory, manager, faux, errors, session, result, details: result.details as Record<string, any> };
}

test("an armed check that exits wakes the session once with its wait value, output tail and log, and Pi sees the wake", async () => {
	const check = await armed("echo checking; echo hb >&3; sleep 1; echo done; exit 3");
	try {
		assert.equal(check.result.isError, false);
		assert.equal(check.details.state, "armed");
		assert.match(JSON.stringify(check.result.content), /^\[\{"type":"text","text":"wake_when armed\\n/);
		assert.match(check.details.log, /pi-wake\/checks\/.+\/output\.log$/);
		const [wake] = await waitFor(() => wakeMessages(check.manager).length > 0 && wakeMessages(check.manager), "the exit wake");
		const facts = factsOf(wake!.content);
		assert.equal(String(wake!.content).split("\n")[0], "wake_when outcome", "A plain header, no draft placeholder");
		assert.deepEqual([facts.cause, facts.waitValue, facts.outputTail, facts.log, facts.note], ["exit", 3, "checking\ndone\n", check.details.log, "Check the build."]);
		await waitFor(() => custom(check.manager, wakeSeenType).length > 0, "the seen receipt");
		await Bun.sleep(2_500);
		assert.equal(wakeMessages(check.manager).length, 1, "One wake, however many reconciles run");
		assert.equal(custom(check.manager, wakeRequestType).length, 1);
		assert.equal(custom(check.manager, wakeSeenType).length, 1, "Preflight and message_start each saw the wake; one receipt");
		assert.deepEqual(check.errors, []);
	} finally {
		await stopSession(check.session);
	}
}, 30_000);

test("an outcome before the first heartbeat comes back in the tool reply and is not woken again", async () => {
	const check = await armed("echo early; exit 5");
	try {
		assert.equal(check.details.state, "not-armed");
		assert.deepEqual([check.details.outcome.cause, check.details.outcome.waitValue, check.details.outcome.outputTail], ["exit", 5, "early\n"]);
		await Bun.sleep(4_500);
		assert.equal(wakeMessages(check.manager).length, 0);
		assert.equal(custom(check.manager, wakeRequestType).length, 0);
	} finally {
		await stopSession(check.session);
	}
}, 30_000);

test("a running check survives an update that takes the installed package away for a while, and its exit still wakes the session", async () => {
	const source = path.dirname(extensionPath);
	const installed = path.join(root, "installed", "pi-wake");
	for (const name of fs.readdirSync(source).filter((name) => /\.ts$|^(?:check-supervisor|render-support|package\.json)$/.test(name))) fs.cpSync(path.join(source, name), path.join(installed, name), { recursive: true });
	const go = path.join(root, "update-go");
	const check = await armed(`until [ -e '${go}' ]; do "$WAKE_WHEN_TIMEOUT" 5 true || exit 9; echo hb >&3; sleep 0.2; done; echo cleaned up; exit 3`, 1, path.join(installed, "index.ts"));
	const consoleError = console.error;
	console.error = () => undefined;
	try {
		assert.equal(check.details.state, "armed");
		fs.renameSync(installed, `${installed}-old`);
		await Bun.sleep(3_500);
		fs.renameSync(`${installed}-old`, installed);
		fs.writeFileSync(go, "");
		const [wake] = await waitFor(() => wakeMessages(check.manager).length > 0 && wakeMessages(check.manager), "the exit wake");
		const facts = factsOf(wake!.content);
		assert.deepEqual([facts.cause, facts.waitValue, facts.outputTail], ["exit", 3, "cleaned up\n"]);
		assert.deepEqual(check.errors, []);
	} finally {
		console.error = consoleError;
		await stopSession(check.session);
	}
}, 30_000);

test("the deadline wakes an armed check with the timeout cause", async () => {
	const check = await armed("echo hb >&3; sleep 60", 0.03);
	try {
		assert.equal(check.details.state, "armed");
		const [wake] = await waitFor(() => wakeMessages(check.manager).length > 0 && wakeMessages(check.manager), "the timeout wake");
		const facts = factsOf(wake!.content);
		assert.deepEqual([facts.cause, facts.waitValue, facts.armed], ["timeout", undefined, true]);
	} finally {
		await stopSession(check.session);
	}
}, 30_000);

test("a missing Perl module fails the call before anything is pending or started", async () => {
	const previous = process.env.PERL5OPT;
	process.env.PERL5OPT = "-MPiWakeMissingModule";
	try {
		const check = await armed("echo hb >&3; exit 0");
		try {
			assert.equal(check.result.isError, true);
			assert.match(JSON.stringify(check.result.content), /PiWakeMissingModule/);
			assert.equal(custom(check.manager, checkType).length, 0, "No pending check");
			assert.ok(!fs.existsSync(path.join(process.env.PI_CODING_AGENT_DIR!, "pi-wake", "checks", check.manager.getSessionId())));
		} finally {
			await stopSession(check.session);
		}
	} finally {
		if (previous === undefined) delete process.env.PERL5OPT;
		else process.env.PERL5OPT = previous;
	}
}, 30_000);

test("after a restart a running check gets one reattach note without a turn, and cancel returns its outcome instead of a wake", async () => {
	const check = await armed("while :; do echo hb >&3; sleep 0.3; done", 5);
	let session: Session | undefined;
	try {
		const file = check.manager.getSessionFile()!;
		await stopSession(check.session);
		const reopened = SessionManager.open(file);
		session = await startSession(check.directory, reopened, check.faux, check.errors);
		await Bun.sleep(500);
		assert.equal(session.messages.filter((message) => message.role === "assistant").length, 2, "Reattaching does not start a turn");
		check.faux.setResponses([fauxAssistantMessage([fauxToolCall("cancel_wakes", { reminders: [check.details.slug] })]), ...noted()]);
		await session.prompt("Stop the check.");
		const notes = wakeMessages(reopened).filter((entry) => (entry.details as { kind?: string }).kind === "reattach");
		assert.equal(notes.length, 1, "The reattach note joined the next turn");
		const time = "[A-Z][a-z]{2} \\d{1,2}, \\d{4}, \\d{1,2}:\\d{2}[ap]m \\S+";
		assert.match(String(notes[0]!.content), new RegExp(`^Reattached the check ${check.details.slug}\\. Your last recorded session activity: ${time}\\. Last check heartbeat: ${time}\\. It is now ${time}; you will be woken when it exits, stops sending heartbeats, or times out at ${time} \\(4m(, | and )\\d+s from now\\)\\.$`), "The approved reattach note, filled in");
		const cancelled = session.messages.findLast((message) => message.role === "toolResult" && message.toolName === "cancel_wakes");
		const details = cancelled?.role === "toolResult" ? cancelled.details as { results: Array<Record<string, any>>; checkOutcomes: string[] } : undefined;
		assert.deepEqual([details?.results[0]!.result, details?.results[0]!.outcome.cause], ["stopped", "cancel"]);
		assert.deepEqual(details?.checkOutcomes, [`${check.details.checkId}:outcome`]);
		await Bun.sleep(4_500);
		assert.equal(wakeMessages(reopened).filter((entry) => (entry.details as { kind?: string }).kind === "outcome").length, 0, "The cancel reply carried the outcome");
	} finally {
		if (session) await stopSession(session);
	}
}, 40_000);

test("an outcome decided while Pi was down wakes the resumed session with the supervisor's decision time, and a reload does not resend it", async () => {
	const check = await armed("echo hb >&3; sleep 1; exit 0");
	let session: Session | undefined;
	try {
		const file = check.manager.getSessionFile()!;
		await stopSession(check.session);
		const result = await waitFor(() => fs.existsSync(path.join(path.dirname(check.details.log), "result.json")) && JSON.parse(fs.readFileSync(path.join(path.dirname(check.details.log), "result.json"), "utf8")), "the result while Pi is down");
		await Bun.sleep(1_000);
		const reopened = SessionManager.open(file);
		session = await startSession(check.directory, reopened, check.faux, check.errors);
		const [wake] = await waitFor(() => wakeMessages(reopened).length > 0 && wakeMessages(reopened), "the late wake");
		assert.equal(factsOf(wake!.content).decidedAt, new Date(result.decided.wallMs).toISOString());
		await waitFor(() => custom(reopened, wakeSeenType).length > 0, "the seen receipt");
		await session.reload();
		await Bun.sleep(4_500);
		assert.equal(wakeMessages(reopened).length, 1, "The one attempt is not repeated after /reload");
	} finally {
		if (session) await stopSession(session);
	}
}, 40_000);

test("a supervisor overdue past its deadline gets one diagnostic wake, kept across /reload, and its later result wakes separately", async () => {
	const check = await armed("while :; do echo hb >&3; sleep 0.2; done", 0.1);
	const directory = path.dirname(check.details.log);
	const rows = Bun.spawnSync(["/bin/ps", "-axww", "-o", "pid=,command="]).stdout.toString().trim().split("\n");
	const supervisor = Number(rows.find((row) => row.includes("supervisor.sh") && row.includes(directory))!.trim().split(/\s+/)[0]);
	try {
		process.kill(supervisor, "SIGSTOP");
		const kinds = () => wakeMessages(check.manager).map((entry) => (entry.details as { kind: string }).kind);
		await waitFor(() => kinds().includes("overdue"), "the overdue diagnostic", 30_000);
		const overdue = factsOf(wakeMessages(check.manager).find((entry) => (entry.details as { kind: string }).kind === "overdue")!.content);
		assert.deepEqual(Object.keys(overdue.lastHeartbeat as object).sort(), ["at", "text"], "The same heartbeat shape as an outcome wake");
		assert.equal(fs.existsSync(path.join(directory, "result.json")), false, "Overdue is not a result");
		await check.session.reload();
		await Bun.sleep(5_000);
		assert.deepEqual(kinds().filter((kind) => kind !== "reattach"), ["overdue"], "The new attachment's own two reconciles do not send it again");
		process.kill(supervisor, "SIGCONT");
		await waitFor(() => kinds().includes("outcome"), "the real result");
		const outcome = wakeMessages(check.manager).find((entry) => (entry.details as { kind: string }).kind === "outcome")!;
		assert.equal(factsOf(outcome.content).cause, "timeout");
		const gaps = (factsOf(outcome.content).observationGaps ?? []) as Array<Record<string, string>>;
		assert.ok(gaps.length > 0 && gaps.every((gap) => !Number.isNaN(Date.parse(gap.from)) && Date.parse(gap.to) > Date.parse(gap.from)), `Observation gaps as wall times: ${JSON.stringify(gaps)}`);
	} finally {
		try { process.kill(supervisor, "SIGCONT"); } catch {}
		await stopSession(check.session);
	}
}, 60_000);

/** Logs each Pi-side `tool.pl clock` and `tool.pl records` run through PERL5OPT, for the duration of `run`. */
async function countingPerl<T>(run: (calls: () => string[]) => Promise<T>): Promise<T> {
	const directory = fs.mkdtempSync(path.join(root, "perl-log-"));
	const log = path.join(directory, "calls");
	fs.writeFileSync(log, "");
	fs.writeFileSync(path.join(directory, "PiWakeCallLog.pm"), `package PiWakeCallLog;\nif (($ARGV[0] // '') =~ /^(?:clock|records)$/) { open(my $f, '>>', '${log}') or die; print $f "$ARGV[0]\\n"; close $f }\n1;\n`);
	const previous = process.env.PERL5OPT;
	process.env.PERL5OPT = `-I${directory} -MPiWakeCallLog`;
	try {
		return await run(() => fs.readFileSync(log, "utf8").split("\n").filter(Boolean));
	} finally {
		if (previous === undefined) delete process.env.PERL5OPT;
		else process.env.PERL5OPT = previous;
	}
}

test("once its checks settle, a session stops reading the clock and observing them, also after a restart", async () => {
	await countingPerl(async (calls) => {
		const check = await armed("echo hb >&3; sleep 0.5; exit 0");
		let session = check.session;
		try {
			await waitFor(() => custom(check.manager, wakeSeenType).length > 0, "the seen receipt");
			await Bun.sleep(3_000);
			assert.ok(calls().includes("clock"), "The running check was reconciled with the clock");
			const settled = calls().length;
			await Bun.sleep(5_000);
			assert.deepEqual(calls().slice(settled), [], "No clock read or observation after the check settled");
			const file = check.manager.getSessionFile()!;
			await stopSession(session);
			session = await startSession(check.directory, SessionManager.open(file), check.faux, check.errors);
			await Bun.sleep(5_000);
			assert.deepEqual(calls().slice(settled), [], "A fresh attachment does not observe a check whose outcome was delivered");
		} finally {
			await stopSession(session);
		}
	});
}, 40_000);

test("a reattach note never rides along with its own check's outcome wake", async () => {
	const check = await armed("while :; do echo hb >&3; sleep 0.2; done", 0.05);
	let session: Session | undefined;
	try {
		const file = check.manager.getSessionFile()!;
		await stopSession(check.session);
		const reopened = SessionManager.open(file);
		session = await startSession(check.directory, reopened, check.faux, check.errors);
		await waitFor(() => custom(reopened, wakeSeenType).length > 0, "the timeout wake's receipt", 20_000);
		await waitFor(() => session!.messages.at(-1)?.role === "assistant", "the wake's turn");
		const kinds = wakeMessages(reopened).map((entry) => (entry.details as { kind: string }).kind);
		assert.deepEqual(kinds, ["outcome"], "No stale 'still running' note on the outcome turn");
	} finally {
		if (session) await stopSession(session);
	}
}, 40_000);

test("on a Mac whose lockf cannot lock an open file, wake_when refuses before anything is pending", async () => {
	const stub = path.join(root, "old-lockf");
	fs.writeFileSync(stub, "#!/bin/sh\nexit 64\n", { mode: 0o755 });
	process.env.PI_WAKE_CHECK_TEST_LOCKF = stub;
	try {
		const check = await armed("echo hb >&3; exit 0");
		try {
			assert.equal(check.result.isError, true);
			assert.deepEqual(check.result.content, [{ type: "text", text: "wake_when needs macOS 15 or newer: this Mac's /usr/bin/lockf can't lock an open file." }]);
			assert.equal(custom(check.manager, checkType).length, 0, "No pending check");
			assert.ok(!fs.existsSync(path.join(process.env.PI_CODING_AGENT_DIR!, "pi-wake", "checks", check.manager.getSessionId())));
		} finally {
			await stopSession(check.session);
		}
	} finally {
		delete process.env.PI_WAKE_CHECK_TEST_LOCKF;
	}
}, 30_000);

test("seven days after Pi saw its outcome, a check's folder is removed on attach; running, unseen and newer checks are kept", async () => {
	const directory = path.join(root, `session-${++directories}`);
	fs.mkdirSync(directory);
	const manager = SessionManager.create(directory, path.join(directory, "sessions"));
	const faux = fauxProvider({ models: [{ id: "faux-wake-when" }] });
	const errors: unknown[] = [];
	const day = 24 * 60 * 60_000;
	const start = Date.now();
	const call = (command: string, timeoutMinutes = 1) => fauxToolCall("wake_when", { command, timeoutMinutes });
	let session = await startSession(directory, manager, faux, errors);
	const folders = () => fs.readdirSync(path.join(process.env.PI_CODING_AGENT_DIR!, "pi-wake", "checks", manager.getSessionId())).sort();
	const replies = () => session.messages.flatMap((message) => message.role === "toolResult" && message.toolName === "wake_when" ? [message.details as { checkId: string }] : []);
	let runningCheck: string | undefined;
	try {
		faux.setResponses([fauxAssistantMessage([call("echo hb >&3; exit 0"), call("exit 4"), call("while :; do echo hb >&3; sleep 0.2; done", 60 * 24 * 30), call("echo hb >&3; exit 0")]), ...noted()]);
		await session.prompt("Arm four checks.");
		const [woken, replied, running, unseen] = replies().map((reply) => reply.checkId);
		runningCheck = running;
		const seenFor = (id: string) => custom<{ wakeId: string }>(manager, wakeSeenType).some((seen) => seen.wakeId === `${id}:outcome`);
		await waitFor(() => seenFor(woken!) && seenFor(unseen!), "both woken checks seen");
		setSystemTime(new Date(start + 2 * day));
		faux.setResponses([fauxAssistantMessage([call("echo hb >&3; exit 0")]), ...noted()]);
		await session.prompt("Arm a newer check.");
		const newer = replies().at(-1)!.checkId;
		await waitFor(() => custom<WakeRequest>(manager, wakeRequestType).some((request) => request.checkId === newer), "the newer check's wake");
		assert.deepEqual(folders(), [woken, replied, running, unseen, newer].sort());
		const file = manager.getSessionFile()!;
		await stopSession(session);
		// As if Pi died before the receipt: the wake was requested but never seen.
		fs.writeFileSync(file, fs.readFileSync(file, "utf8").split("\n").filter((line) => !(line.includes(wakeSeenType) && line.includes(`${unseen}:outcome`))).join("\n"));

		setSystemTime(new Date(start + 7 * day - 60_000));
		session = await startSession(directory, SessionManager.open(file), faux, errors);
		await Bun.sleep(500);
		assert.deepEqual(folders(), [woken, replied, running, unseen, newer].sort(), "Not yet seven days");
		await stopSession(session);

		setSystemTime(new Date(start + 7 * day + 60_000));
		const reopened = SessionManager.open(file);
		session = await startSession(directory, reopened, faux, errors);
		await waitFor(() => folders().length === 3, "the old folders to go");
		assert.deepEqual(folders(), [running, unseen, newer].sort(), "Only seen or replied outcomes older than seven days were removed");
		faux.setResponses([fauxAssistantMessage([fauxToolCall("list_wakes", {})]), ...noted()]);
		await session.prompt("List.");
		const listed = session.messages.findLast((message) => message.role === "toolResult" && message.toolName === "list_wakes");
		assert.deepEqual((listed?.role === "toolResult" ? (listed.details as { checks: Array<{ id: string }> }).checks.map((row) => row.id) : []).sort(), [running, unseen, newer].sort(), "Removed checks are no longer listed");
		assert.deepEqual(errors, []);
	} finally {
		setSystemTime();
		if (runningCheck) fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR!, "pi-wake", "checks", manager.getSessionId(), runningCheck, "cancel"), "");
		await stopSession(session);
	}
}, 60_000);

test("two checks ending together each get one wake and one receipt", async () => {
	const directory = path.join(root, `session-${++directories}`);
	fs.mkdirSync(directory);
	const manager = SessionManager.create(directory, path.join(directory, "sessions"));
	const faux = fauxProvider({ models: [{ id: "faux-wake-when" }] });
	const errors: unknown[] = [];
	const session = await startSession(directory, manager, faux, errors);
	try {
		const call = (name: string) => fauxToolCall("wake_when", { command: `echo hb >&3; while [ ! -e ${directory}/go ]; do sleep 0.05; done; echo ${name}`, timeoutMinutes: 1 });
		faux.setResponses([fauxAssistantMessage([call("first"), call("second")]), ...noted()]);
		await session.prompt("Arm two checks.");
		fs.writeFileSync(path.join(directory, "go"), "");
		await waitFor(() => custom<{ wakeId: string }>(manager, wakeSeenType).length === 2, "two receipts");
		await Bun.sleep(2_500);
		const requests = custom<WakeRequest>(manager, wakeRequestType);
		assert.equal(requests.length, 2);
		assert.deepEqual(custom<{ wakeId: string }>(manager, wakeSeenType).map((seen) => seen.wakeId).sort(), requests.map((request) => request.wakeId).sort());
		assert.equal(wakeMessages(manager).length, 2);
	} finally {
		await stopSession(session);
	}
}, 30_000);

test("a wake without a receipt is requested only in the process that sent it, otherwise unknown, and never seen", () => {
	const entries = [
		{ type: "custom", customType: wakeRequestType, data: { sessionId: "s", wakeId: "c:outcome", checkId: "c", kind: "outcome", delivery: "wake", requestedAt: "", processId, reportsSurvivor: false } },
		{ type: "custom", customType: wakeRequestType, data: { sessionId: "s", wakeId: "d:outcome", checkId: "d", kind: "outcome", delivery: "wake", requestedAt: "", processId: "an earlier process", reportsSurvivor: false } },
		{ type: "custom", customType: wakeRequestType, data: { sessionId: "s", wakeId: "e:outcome", checkId: "e", kind: "outcome", delivery: "wake", requestedAt: "", processId: "an earlier process", reportsSurvivor: false } },
		{ type: "custom", customType: wakeSeenType, data: { wakeId: "e:outcome", seenAt: "" } },
		{ type: "custom", customType: wakeRequestType, data: { sessionId: "other", wakeId: "f:outcome", checkId: "f", kind: "outcome", delivery: "wake", requestedAt: "", processId, reportsSurvivor: false } },
	] as unknown as SessionEntry[];
	const ledger = checkLedger(entries, "s");
	assert.deepEqual([...ledger.requests.values()].map((request) => [request.wakeId, wakeStatus(request, ledger.seen, processId)]), [["c:outcome", "requested"], ["d:outcome", "unknown"], ["e:outcome", "seen"]]);
});

const checksRoot = () => path.join(process.env.PI_CODING_AGENT_DIR!, "pi-wake", "checks");
const DAY = 24 * 60 * 60_000;

/** A check folder as a supervisor leaves it, with every file's mtime and the result's decision time backdated. */
function fixtureCheck(directory: string, { filesAgeDays, decidedAgeDays }: { filesAgeDays: number; decidedAgeDays?: number }): string {
	fs.mkdirSync(directory, { recursive: true });
	for (const name of ["supervisor.lock", "program.lock", "heartbeat.log", "output.log", "spec.json"]) fs.writeFileSync(path.join(directory, name), "");
	if (decidedAgeDays !== undefined) fs.writeFileSync(path.join(directory, "result.json"), JSON.stringify({ cause: "exit", decided: { bootId: "b", elapsedMs: 0, wallMs: Date.now() - decidedAgeDays * DAY } }));
	const mtime = new Date(Date.now() - filesAgeDays * DAY);
	for (const name of fs.readdirSync(directory)) fs.utimesSync(path.join(directory, name), mtime, mtime);
	return directory;
}

async function unrelatedAttach(): Promise<unknown[]> {
	const directory = path.join(root, `session-${++directories}`);
	fs.mkdirSync(directory);
	const errors: unknown[] = [];
	const session = await startSession(directory, SessionManager.create(directory, path.join(directory, "sessions")), fauxProvider({ models: [{ id: "faux-wake-when" }] }), errors);
	await stopSession(session);
	return errors;
}

test("any session's attach removes other sessions' idle check folders 14 days after they ended; younger, busy, malformed and symlinked ones stay", async () => {
	const checks = checksRoot();
	const sessionA = "019d0000-0000-7000-8000-00000000000a";
	const sessionB = "019d0000-0000-7000-8000-00000000000b";
	const outside = path.join(root, "outside-target");
	const seenAt8 = fixtureCheck(path.join(checks, sessionA, "check-0000000a"), { filesAgeDays: 20, decidedAgeDays: 8 });
	const unseenAt15 = fixtureCheck(path.join(checks, sessionA, "check-0000000b"), { filesAgeDays: 15, decidedAgeDays: 15 });
	const unseenAt13 = fixtureCheck(path.join(checks, sessionA, "check-0000000d"), { filesAgeDays: 13, decidedAgeDays: 13 });
	const malformed = fixtureCheck(path.join(checks, sessionA, "check-zz"), { filesAgeDays: 30, decidedAgeDays: 30 });
	const lostAt15 = fixtureCheck(path.join(checks, sessionB, "check-0000000c"), { filesAgeDays: 15 });
	const busy = fixtureCheck(path.join(checks, "019d0000-0000-7000-8000-00000000000c", "check-0000000e"), { filesAgeDays: 30, decidedAgeDays: 30 });
	const badSession = fixtureCheck(path.join(checks, ".hidden", "check-00000010"), { filesAgeDays: 30, decidedAgeDays: 30 });
	const target = fixtureCheck(path.join(outside, "check-0000000f"), { filesAgeDays: 30, decidedAgeDays: 30 });
	fs.mkdirSync(path.join(checks, "019d0000-0000-7000-8000-00000000000d"));
	fs.symlinkSync(target, path.join(checks, "019d0000-0000-7000-8000-00000000000d", "check-0000000f"));
	fs.symlinkSync(outside, path.join(checks, "019d0000-0000-7000-8000-00000000000e"));
	const holder = Bun.spawn(["/usr/bin/perl", path.resolve(import.meta.dir, "..", "check-supervisor", "tool.pl"), "lock", path.join(busy, "program.lock"), "/bin/sleep", "60"]);
	try {
		await Bun.sleep(300);
		assert.deepEqual(await unrelatedAttach(), []);
		const exists = (file: string) => fs.existsSync(file);
		assert.deepEqual([seenAt8, unseenAt13, malformed, busy, badSession, target].map(exists), [true, true, true, true, true, true], "Younger, busy, malformed, badly named and symlink targets stay");
		assert.deepEqual([unseenAt15, lostAt15].map(exists), [false, false], "Unseen and lost folders past 14 days are removed");
		assert.equal(exists(path.join(checks, sessionB)), false, "The emptied session folder is removed");
		assert.ok(fs.lstatSync(path.join(checks, "019d0000-0000-7000-8000-00000000000d", "check-0000000f")).isSymbolicLink(), "A symlinked check folder is left alone");
		assert.ok(fs.lstatSync(path.join(checks, "019d0000-0000-7000-8000-00000000000e")).isSymbolicLink(), "A symlinked session folder is left alone");
	} finally {
		holder.kill();
		await holder.exited;
		for (const name of fs.readdirSync(checks)) if (name.startsWith("019d0000") || name === ".hidden") fs.rmSync(path.join(checks, name), { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	}
}, 30_000);

test("an owner opened after its unseen check was swept gets one outcome-expired wake that starts a turn, then nothing, also after reopening", async () => {
	const check = await armed("echo hb >&3; sleep 1; exit 0");
	let session: Session | undefined;
	const logged: unknown[] = [];
	const consoleError = console.error;
	console.error = (...parts: unknown[]) => { logged.push(parts); };
	try {
		const file = check.manager.getSessionFile()!;
		const folder = path.dirname(check.details.log);
		await stopSession(check.session);
		const resultFile = path.join(folder, "result.json");
		const result = await waitFor(() => fs.existsSync(resultFile) && JSON.parse(fs.readFileSync(resultFile, "utf8")), "the result while Pi is down");
		await waitFor(() => lockState(path.join(folder, "supervisor.lock")) === "free", "the supervisor to exit");
		fs.writeFileSync(resultFile, JSON.stringify({ ...result, decided: { ...result.decided, wallMs: Date.now() - 15 * DAY } }));
		assert.equal(pendingWakeCount(SessionManager.open(file).getEntries(), check.manager.getSessionId()), 1, "The undelivered outcome is pending");

		assert.deepEqual(await unrelatedAttach(), []);
		assert.equal(fs.existsSync(path.dirname(folder)), false, "Swept with its session folder");

		const reopened = SessionManager.open(file);
		const assistants = () => reopened.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "assistant").length;
		const before = assistants();
		session = await startSession(check.directory, reopened, check.faux, check.errors);
		const [wake] = await waitFor(() => wakeMessages(reopened).length > 0 && wakeMessages(reopened), "the expired wake");
		assert.equal(String(wake!.content).split("\n")[0], "wake_when outcome-expired");
		assert.deepEqual(factsOf(wake!.content), { checkId: check.details.checkId, slug: check.details.slug, command: "echo hb >&3; sleep 1; exit 0", note: "Check the build.", removedAfter: "14 days" });
		await waitFor(() => assistants() > before, "the wake's turn");
		await Bun.sleep(4_500);
		assert.equal(wakeMessages(reopened).length, 1, "One expired wake, however many rounds run");
		assert.equal(pendingWakeCount(reopened.getEntries(), check.manager.getSessionId()), 0);
		await stopSession(session);
		session = undefined;

		await countingPerl(async (calls) => {
			const again = SessionManager.open(file);
			session = await startSession(check.directory, again, check.faux, check.errors);
			await Bun.sleep(4_500);
			assert.equal(wakeMessages(again).length, 1, "Reopening sends nothing more");
			assert.deepEqual(calls(), [], "Nothing left to observe");
		});
		assert.deepEqual(check.errors, []);
		assert.deepEqual(logged, [], "Nothing logged");
	} finally {
		console.error = consoleError;
		if (session) await stopSession(session);
	}
}, 60_000);

test("pendingWakeCount counts this session's pending schedule_wake records and checks whose outcome was neither woken nor replied", () => {
	const custom = (customType: string, data: Record<string, unknown>) => ({ type: "custom", customType, data });
	const entries = [
		custom(reminderType, { sessionId: "s", id: "r1", state: "pending" }),
		custom(reminderType, { sessionId: "s", id: "r2", state: "pending" }),
		custom(reminderType, { sessionId: "s", id: "r2", state: "delivered" }),
		custom(reminderType, { sessionId: "other", id: "r3", state: "pending" }),
		custom(checkType, { sessionId: "s", id: "check-1" }),
		custom(checkType, { sessionId: "s", id: "check-2" }),
		custom(wakeRequestType, { sessionId: "s", wakeId: "check-2:outcome", processId: "an earlier process" }),
		custom(checkType, { sessionId: "s", id: "check-3" }),
		{ type: "message", timestamp: "", message: { role: "toolResult", isError: false, details: { checkOutcomes: ["check-3:outcome"] } } },
		custom(checkType, { sessionId: "other", id: "check-4" }),
	] as unknown as SessionEntry[];
	assert.equal(pendingWakeCount(entries, "s"), 2);
	assert.equal(pendingWakeCount([], "s"), 0);
});

/** Waits for a check's supervisor to exit, then backdates its result's decision time. */
async function backdateResult(folder: string, days: number): Promise<void> {
	const resultFile = path.join(folder, "result.json");
	await waitFor(() => fs.existsSync(resultFile) && lockState(path.join(folder, "supervisor.lock")) === "free", "the supervisor to exit");
	const result = JSON.parse(fs.readFileSync(resultFile, "utf8"));
	fs.writeFileSync(resultFile, JSON.stringify({ ...result, decided: { ...result.decided, wallMs: Date.now() - days * DAY } }));
}

test("an attached owner whose delivered check another session sweeps still lists and cancels its wakes, and gets no extra wake", async () => {
	const check = await armed("echo hb >&3; sleep 1; exit 0");
	const logged: unknown[] = [];
	const consoleError = console.error;
	console.error = (...parts: unknown[]) => { logged.push(parts); };
	try {
		await waitFor(() => custom(check.manager, wakeSeenType).length > 0, "the outcome wake's receipt");
		const folder = path.dirname(check.details.log);
		await backdateResult(folder, 15);
		assert.deepEqual(await unrelatedAttach(), []);
		assert.equal(fs.existsSync(folder), false, "Swept while its owner stays attached");
		check.faux.setResponses([fauxAssistantMessage([fauxToolCall("list_wakes", {})]), fauxAssistantMessage([fauxToolCall("cancel_wakes", { all: true })]), fauxAssistantMessage([fauxToolCall("cancel_wakes", { reminders: [check.details.slug] })]), ...noted()]);
		await check.session.prompt("List, then cancel everything, then cancel the check by name.");
		const replies = check.session.messages.flatMap((message) => message.role === "toolResult" && (message.toolName === "list_wakes" || message.toolName === "cancel_wakes") ? [message] : []);
		assert.deepEqual(replies.map((reply) => [reply.toolName, reply.isError]), [["list_wakes", false], ["cancel_wakes", false], ["cancel_wakes", false]], JSON.stringify(replies.map((reply) => reply.content)));
		assert.equal((replies[0]!.details as { checks?: unknown[] }).checks, undefined, "The swept check is no longer listed");
		await Bun.sleep(2_500);
		assert.deepEqual(wakeMessages(check.manager).map((entry) => (entry.details as { kind: string }).kind), ["outcome"], "A delivered outcome settles silently");
		assert.deepEqual(check.errors, []);
		assert.deepEqual(logged, [], "Nothing logged");
	} finally {
		console.error = consoleError;
		await stopSession(check.session);
	}
}, 60_000);

test("an owner reopened 15 days after its unseen outcome was decided gets the real outcome: no session sweeps its own folders", async () => {
	const check = await armed("echo hb >&3; sleep 1; exit 0");
	let session: Session | undefined;
	try {
		const file = check.manager.getSessionFile()!;
		const folder = path.dirname(check.details.log);
		await stopSession(check.session);
		await backdateResult(folder, 15);
		const reopened = SessionManager.open(file);
		session = await startSession(check.directory, reopened, check.faux, check.errors);
		const [wake] = await waitFor(() => wakeMessages(reopened).length > 0 && wakeMessages(reopened), "the outcome wake");
		assert.equal(String(wake!.content).split("\n")[0], "wake_when outcome");
		assert.equal(factsOf(wake!.content).cause, "exit");
		assert.ok(fs.existsSync(folder), "The owner's own folder stays until seven days after it saw the outcome");
	} finally {
		if (session) await stopSession(session);
	}
}, 60_000);

test("list_wakes and cancel_wakes draw a wake_when check's row in Pi's own theme", async () => {
	initTheme("dark", false);
	const piTheme = (globalThis as Record<symbol, unknown>)[Symbol.for("@earendil-works/pi-coding-agent:theme")];
	const command = "while :; do echo hb >&3; sleep 0.3; done";
	const check = await armed(command, 5);
	try {
		const args = { reminders: [check.details.slug] };
		check.faux.setResponses([fauxAssistantMessage([fauxToolCall("list_wakes", {})]), fauxAssistantMessage([fauxToolCall("cancel_wakes", args)]), ...noted()]);
		await check.session.prompt("List, then stop the check.");
		const draw = (toolName: string, toolArgs: object): string[] => {
			const reply = check.session.messages.findLast((message) => message.role === "toolResult" && message.toolName === toolName);
			assert.ok(reply?.role === "toolResult" && !reply.isError, `${toolName} replied`);
			type Render = NonNullable<ReturnType<typeof check.session.getToolDefinition>>["renderResult"] & {};
			const render = check.session.getToolDefinition(toolName)!.renderResult as Render;
			const context = { args: toolArgs, toolCallId: reply.toolCallId, isError: false } as unknown as Parameters<Render>[3];
			return render({ content: reply.content, details: reply.details }, { expanded: false, isPartial: false }, piTheme as Parameters<Render>[2], context).render(120).map((line) => stripVTControlCharacters(line));
		};
		const { slug, checkId } = check.details;
		assert.deepEqual(draw("cancel_wakes", args), [
			"● Cancel Wakes · 1 requested · 1 stopped",
			`  │ stopped  ${slug}  ${checkId}  cause cancel`,
			`  │   ▌ ${command}`,
		]);
		const list = draw("list_wakes", {});
		assert.equal(list.length, 2, list.join("\n"));
		assert.match(list[0]!, /^● List Wakes · 0 pending · 1 check running · now \S+ \S+$/);
		assert.match(list[1]!, new RegExp(`^  │ ${slug}  ${checkId}  running  until \\d{1,2}:\\d{2}[ap]m +heartbeat \\d{1,2}:\\d{2}[ap]m$`));
	} finally {
		await stopSession(check.session);
	}
}, 30_000);
