import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setSystemTime, test } from "bun:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { stripVTControlCharacters } from "node:util";
import type { TUI } from "@earendil-works/pi-tui";

const extensionPath = path.resolve(import.meta.dir, "..", "index.ts");

/** Starts a Pi session on `sessionManager` with the extension loaded, as one Pi process of that session. */
async function startSession(directory: string, sessionManager: SessionManager, faux: FauxProviderHandle, errors: unknown[], extensions = [extensionPath]) {
	const modelRuntime = await ModelRuntime.create({ authPath: path.join(directory, "auth.json"), modelsPath: null, refreshOnCreate: false });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.setRuntimeApiKey(faux.provider.id, "local-test");
	const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, additionalExtensionPaths: extensions, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: directory, agentDir: directory, model: faux.getModel(), modelRuntime, resourceLoader, sessionManager,
		settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
	});
	// A bound error listener makes the SDK emit session_start on reload too, as interactive Pi does.
	await session.bindExtensions({ onError: (error) => errors.push(error) });
	return session;
}

async function stopSession(session: Awaited<ReturnType<typeof startSession>>): Promise<void> {
	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	session.dispose();
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
	const deadline = performance.now() + 5_000;
	while (!predicate() && performance.now() < deadline) await Bun.sleep(20);
	assert.ok(predicate(), `Timed out waiting for ${label}`);
}

const reminderMessages = (sessionManager: SessionManager) => sessionManager.getEntries().flatMap((entry) => entry.type === "custom_message" && entry.customType === "pi-simple-team-reminder" ? [String(entry.content)] : []);

test("an armed reminder survives /reload and a restart, fires late once on start, and is never delivered again", async () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wake-durable-reminders-"));
	const faux = fauxProvider({ models: [{ id: "faux-reminders" }] });
	const errors: unknown[] = [];
	const previousTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	process.env.TZ = "Asia/Jerusalem";
	setSystemTime(new Date("2026-11-07T08:47:00Z"));
	let session: Awaited<ReturnType<typeof startSession>> | undefined;
	try {
		const firstProcess = SessionManager.create(directory, path.join(directory, "sessions"));
		session = await startSession(directory, firstProcess, faux, errors);
		faux.setResponses([fauxAssistantMessage([fauxToolCall("schedule_wake", { delayMinutes: 30, message: "Durable." })]), fauxAssistantMessage("Armed.")]);
		await session.prompt("Arm a reminder.");

		await session.reload();
		faux.setResponses([fauxAssistantMessage([fauxToolCall("list_wakes", {})]), fauxAssistantMessage("Listed.")]);
		await session.prompt("List reminders.");
		const listResult = session.messages.findLast((message) => message.role === "toolResult" && message.toolName === "list_wakes");
		const listed = JSON.parse((listResult as { content: Array<{ text: string }> }).content[0]!.text) as { reminders: Array<{ id: string; slug: string }> };
		assert.deepEqual(listed.reminders.map((reminder) => reminder.id), ["reminder-1"], "list_wakes reads the reminder armed before /reload.");
		const slug = listed.reminders[0]!.slug;
		const sessionFile = firstProcess.getSessionFile()!;
		await stopSession(session);
		session = undefined;

		setSystemTime(new Date("2026-11-07T10:47:00Z"));
		faux.setResponses([fauxAssistantMessage("Woke.")]);
		const secondProcess = SessionManager.open(sessionFile);
		session = await startSession(directory, secondProcess, faux, errors);
		await waitFor(() => session!.messages.some((message) => message.role === "assistant" && JSON.stringify(message.content).includes("Woke.")), "the late reminder's turn");
		assert.match(reminderMessages(secondProcess).join("\n---\n"), new RegExp(`^Scheduled wake ${slug}: it's Nov 7, 2026, 12:47pm GMT\\+2 now\\. It is 1h and 30m late: it was due at Nov 7, 2026, 11:17am GMT\\+2\\.\\n\\nDurable\\.$`));
		await stopSession(session);
		session = undefined;

		const thirdProcess = SessionManager.open(sessionFile);
		session = await startSession(directory, thirdProcess, faux, errors);
		await Bun.sleep(300);
		assert.equal(reminderMessages(thirdProcess).length, 1, "A delivered reminder is not delivered again on the next start.");
		assert.deepEqual(errors, []);
	} finally {
		if (session) await stopSession(session);
		setSystemTime();
		process.env.TZ = previousTimeZone;
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

/** Pi's own row for a saved tool result, through the renderers the extension resolves for that tool name. */
function renderSavedRow(session: Awaited<ReturnType<typeof startSession>>, directory: string, call: { id: string; name: string; arguments: Record<string, unknown> }): string {
	const result = session.messages.find(message => message.role === "toolResult" && message.toolCallId === call.id);
	assert.ok(result?.role === "toolResult", `Missing the result of ${call.id}`);
	initTheme("dark");
	const renderers = session.extensionRunner.resolveToolRenderers(call.name, () => session.getToolDefinition(call.name));
	const row = new ToolExecutionComponent(call.name, call.id, call.arguments, undefined, renderers, { requestRender() {} } as TUI, directory);
	row.markExecutionStarted();
	row.updateResult({ content: result.content, details: result.details, isError: result.isError });
	return stripVTControlCharacters(row.render(200).join("\n"));
}

test("old wake names are unknown tools: Pi's plain error, nothing scheduled, listed or cancelled, and nothing projected", async () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wake-old-names-"));
	const manager = SessionManager.inMemory(directory);
	const faux = fauxProvider({ models: [{ id: "faux-reminders" }] });
	const errors: unknown[] = [];
	const session = await startSession(directory, manager, faux, errors);
	const oldNames = ["schedule_reminder", "list_reminders", "cancel_reminders"];
	const wakeRecords = () => manager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "pi-simple-team-reminder");
	try {
		const toolNames = session.resourceLoader.getExtensions().extensions.flatMap(extension => [...extension.tools.keys()]);
		assert.deepEqual(toolNames, ["schedule_wake", "list_wakes", "cancel_wakes", "wake_when"]);
		const tools = session.resourceLoader.getExtensions().extensions.flatMap(extension => [...extension.tools.values()]);
		const description = (name: string) => (tools.find(tool => tool.definition.name === name)!.definition as { description: string }).description;
		assert.match(description("wake_when"), /^Wake this session when a shell command exits, stops sending heartbeats, or times out\./);
		assert.match(description("wake_when"), /Bound every blocking step with `timeout --foreground` if you have it\. Otherwise use `"\$WAKE_WHEN_TIMEOUT" <seconds> <command>`/);
		assert.ok(!description("wake_when").includes("homebrew"), "No Homebrew path");
		assert.match(description("list_wakes"), /left out\. Also lists your wake_when checks, with each one's progress and whether Pi has seen its wakes\.$/);
		assert.match(description("cancel_wakes"), /schedule_wake\. Also stops wake_when checks, by ID or slug or with all: true; a stopped check reports its outcome here instead of waking you\.$/);

		faux.setResponses([fauxAssistantMessage([fauxToolCall("schedule_wake", { delayMinutes: 30, message: "Keep me." })]), fauxAssistantMessage("Armed.")]);
		await session.prompt("Arm one wake.");
		assert.equal(wakeRecords().length, 1);

		const observed: string[] = [];
		faux.setResponses([
			fauxAssistantMessage(oldNames.map((name, index) => fauxToolCall(name, [{ delayMinutes: 30, message: "Old tool." }, {}, { all: true }][index]!))),
			context => {
				for (const message of context.messages) {
					if (message.role !== "toolResult" || !oldNames.includes(message.toolName)) continue;
					observed.push(message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n"));
				}
				return fauxAssistantMessage("Those tools do not exist.");
			},
		]);
		await session.prompt("Try the three old names.");
		assert.deepEqual(observed, oldNames.map(name => `Tool ${name} not found`), "The model sees Pi's own unknown-tool error, unchanged");
		assert.equal(wakeRecords().length, 1, "No old-name call may schedule or cancel a wake");

		for (const [index, name] of oldNames.entries()) {
			const result = session.messages.find(message => message.role === "toolResult" && message.toolName === name);
			assert.ok(result?.role === "toolResult" && result.isError);
			assert.deepEqual(result.content, [{ type: "text", text: `Tool ${name} not found` }]);
			const output = renderSavedRow(session, directory, { id: result.toolCallId, name, arguments: {} });
			assert.ok(!output.includes(["Schedule Wake", "List Wakes", "Cancel Wakes"][index]!), output);
			assert.ok(output.includes(`Tool ${name} not found`), `Expected Pi's plain error in the row: ${output}`);
		}

		faux.setResponses([fauxAssistantMessage([fauxToolCall("list_wakes", {})]), fauxAssistantMessage("Listed.")]);
		await session.prompt("List the wakes.");
		const listResult = session.messages.findLast(message => message.role === "toolResult" && message.toolName === "list_wakes");
		const listed = JSON.parse((listResult as { content: Array<{ text: string }> }).content[0]!.text) as { reminders: Array<{ id: string }> };
		assert.deepEqual(listed.reminders.map(reminder => reminder.id), ["reminder-1"], "The wake armed before the old-name calls is still pending");
		assert.deepEqual(errors, []);
	} finally {
		await stopSession(session);
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

test("a past session's schedule_reminder wakes re-arm, fire once and are found by list and cancel, while their rows are Pi's plain rows", async () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wake-old-session-"));
	const faux = fauxProvider({ models: [{ id: "faux-reminders" }] });
	const errors: unknown[] = [];
	const previousTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	process.env.TZ = "Asia/Jerusalem";
	setSystemTime(new Date("2026-11-07T08:30:00Z"));
	let session: Awaited<ReturnType<typeof startSession>> | undefined;
	try {
		const writer = SessionManager.create(directory, path.join(directory, "sessions"));
		session = await startSession(directory, writer, faux, errors);
		faux.setResponses([fauxAssistantMessage([
			fauxToolCall("schedule_wake", { delayMinutes: 30, message: "Due while closed." }),
			fauxToolCall("schedule_wake", { delayMinutes: 120, message: "Still ahead." }),
		]), fauxAssistantMessage("Armed.")]);
		await session.prompt("Arm two wakes.");
		await stopSession(session);
		session = undefined;

		// What Simple Team 2.0.48 and older saved: the same records, under the old tool name.
		const savedFile = writer.getSessionFile()!;
		const oldFile = path.join(directory, "old-session.jsonl");
		const renamed = fs.readFileSync(savedFile, "utf8").trim().split("\n").map(line => {
			const entry = JSON.parse(line);
			if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "schedule_wake") entry.message.toolName = "schedule_reminder";
			if (entry.type === "message" && entry.message.role === "assistant") entry.message.content = entry.message.content.map((part: { type: string; name?: string }) => part.type === "toolCall" && part.name === "schedule_wake" ? { ...part, name: "schedule_reminder" } : part);
			return JSON.stringify(entry);
		});
		fs.writeFileSync(oldFile, `${renamed.join("\n")}\n`);
		assert.equal(fs.readFileSync(oldFile, "utf8").match(/"toolName":"schedule_reminder"/g)?.length, 2, "The old session's results name only schedule_reminder");

		setSystemTime(new Date("2026-11-07T09:30:00Z"));
		faux.setResponses([fauxAssistantMessage("Woke.")]);
		const reopened = SessionManager.open(oldFile);
		session = await startSession(directory, reopened, faux, errors);
		await waitFor(() => session!.messages.some(message => message.role === "assistant" && JSON.stringify(message.content).includes("Woke.")), "the overdue old-name wake");
		assert.equal(reminderMessages(reopened).length, 1);
		assert.match(reminderMessages(reopened)[0]!, /It is 30m late: it was due at Nov 7, 2026, 11:00am GMT\+2\.\n\nDue while closed\.$/);

		const oldCalls = session.messages.flatMap(message => message.role === "assistant" ? message.content : []).filter(part => part.type === "toolCall" && part.name === "schedule_reminder");
		assert.equal(oldCalls.length, 2);
		for (const call of oldCalls) {
			const row = renderSavedRow(session, directory, call as { id: string; name: string; arguments: Record<string, unknown> });
			const lines = row.split("\n").map(line => line.trim()).filter(line => line.length > 0);
			assert.equal(lines[0], "schedule_reminder", `Pi's plain row heads an old-name row with the tool name: ${row}`);
			assert.match(lines.at(-1)!, /^Scheduled wake [a-z]+-[a-z]+: It's Sat, Nov 7, 2026, 10:30am GMT\+2 now\./, "and shows the saved result text");
			assert.ok(!row.includes("Schedule Wake"), `No wake renderer: ${row}`);
		}

		faux.setResponses([fauxAssistantMessage([fauxToolCall("list_wakes", {})]), fauxAssistantMessage("Listed.")]);
		await session.prompt("List the wakes.");
		const listResult = session.messages.findLast(message => message.role === "toolResult" && message.toolName === "list_wakes");
		const listed = JSON.parse((listResult as { content: Array<{ text: string }> }).content[0]!.text) as { reminders: Array<{ id: string; slug: string }> };
		assert.deepEqual(listed.reminders.map(reminder => reminder.id), ["reminder-2"]);

		faux.setResponses([fauxAssistantMessage([fauxToolCall("cancel_wakes", { reminders: [listed.reminders[0]!.slug] })]), fauxAssistantMessage("Cancelled.")]);
		await session.prompt("Cancel it.");
		const cancelResult = session.messages.findLast(message => message.role === "toolResult" && message.toolName === "cancel_wakes");
		const cancelled = JSON.parse((cancelResult as { content: Array<{ text: string }> }).content[0]!.text) as { results: Array<{ id: string; result: string }> };
		assert.deepEqual(cancelled.results.map(({ id, result }) => [id, result]), [["reminder-2", "cancelled"]]);
		await stopSession(session);
		session = undefined;

		setSystemTime(new Date("2026-11-07T12:00:00Z"));
		const again = SessionManager.open(oldFile);
		session = await startSession(directory, again, faux, errors);
		await Bun.sleep(300);
		assert.equal(reminderMessages(again).length, 1, "Neither old-name wake is delivered again");
		assert.deepEqual(errors, []);
	} finally {
		if (session) await stopSession(session);
		setSystemTime();
		process.env.TZ = previousTimeZone;
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

test("two extension paths claiming one Pi session record just one wake for an overdue reminder", async () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wake-dual-load-"));
	const otherEntry = path.join(directory, "second-copy.ts");
	fs.writeFileSync(otherEntry, `export { default } from ${JSON.stringify(extensionPath)};\n`);
	const manager = SessionManager.create(directory, path.join(directory, "sessions"));
	manager.appendCustomEntry("pi-simple-team-reminder", {
		sessionId: manager.getSessionId(), id: "reminder-1", slug: "amber-badger", message: "Wake once.",
		armedAt: "2026-11-07T08:00:00.000Z", wakeAt: "2026-11-07T08:30:00.000Z", state: "pending",
	});
	const faux = fauxProvider({ models: [{ id: "faux-reminders" }] });
	faux.setResponses([fauxAssistantMessage("Woke."), fauxAssistantMessage("Woke twice.")]);
	const errors: unknown[] = [];
	setSystemTime(new Date("2026-11-07T09:00:00Z"));
	let session: Awaited<ReturnType<typeof startSession>> | undefined;
	try {
		session = await startSession(directory, manager, faux, errors, [extensionPath, otherEntry]);
		await waitFor(() => reminderMessages(manager).length > 0, "the overdue reminder");
		await Bun.sleep(100);
		assert.equal(reminderMessages(manager).length, 1, "Loading a second reminder extension must not wake the session again.");
		const reminderToolNames = ["cancel_wakes", "list_wakes", "schedule_wake"];
		const registered = session.resourceLoader.getExtensions().extensions.flatMap((extension) => [...extension.tools.keys()]);
		assert.deepEqual(registered.filter((name) => reminderToolNames.includes(name)).sort(), reminderToolNames, "There must be one registration set before Pi deduplicates tools.");
		assert.deepEqual(errors, []);
	} finally {
		if (session) await stopSession(session);
		setSystemTime();
		fs.rmSync(directory, { recursive: true, force: true });
	}
});
