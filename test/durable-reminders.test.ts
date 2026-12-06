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

test.each(["unsteered", "steered"] as const)("only new wake names register and old calls explain the retry in a %s turn", async (turn) => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wake-rename-"));
	const manager = SessionManager.inMemory(directory);
	const faux = fauxProvider({ models: [{ id: "faux-reminders" }] });
	const errors: unknown[] = [];
	const session = await startSession(directory, manager, faux, errors);
	const oldNames = ["schedule_reminder", "list_reminders", "cancel_reminders"];
	const replacements = ["schedule_wake", "list_wakes", "cancel_wakes"];
	try {
		const toolNames = session.resourceLoader.getExtensions().extensions.flatMap(extension => [...extension.tools.keys()]);
		assert.deepEqual(toolNames, [...replacements, "wake_when"]);
		const tools = session.resourceLoader.getExtensions().extensions.flatMap(extension => [...extension.tools.values()]);
		const description = (name: string) => (tools.find(tool => tool.definition.name === name)!.definition as { description: string }).description;
		assert.match(description("wake_when"), /^Wake this session when a shell command exits, stops sending heartbeats, or times out\./);
		assert.match(description("wake_when"), /Bound every blocking step with `timeout --foreground` if you have it\. Otherwise use `"\$WAKE_WHEN_TIMEOUT" <seconds> <command>`/);
		assert.ok(!description("wake_when").includes("homebrew"), "No Homebrew path");
		assert.match(description("list_wakes"), /left out\. Also lists your wake_when checks, with each one's progress and whether Pi has seen its wakes\.$/);
		assert.match(description("cancel_wakes"), /schedule_wake\. Also stops wake_when checks, by ID or slug or with all: true; a stopped check reports its outcome here instead of waking you\.$/);
		const messages = [
			"schedule_reminder was renamed to schedule_wake. Retry with schedule_wake and the same arguments. No wake was scheduled.",
			"list_reminders was renamed to list_wakes. Retry with list_wakes and the same arguments.",
			"cancel_reminders was renamed to cancel_wakes. Retry with cancel_wakes and the same arguments. Nothing was cancelled.",
		];
		const observed: string[] = [];
		faux.setResponses([async () => {
			if (turn === "steered") await session.steer("Continue checking the wake.");
			return fauxAssistantMessage(oldNames.map((name, index) => fauxToolCall(name, [{ delayMinutes: 30, message: "Old tool." }, {}, { all: true }][index]!)));
		}, context => {
			if (turn === "steered") assert.match(JSON.stringify(context.messages.at(-1)), /Continue checking the wake\./, "Steering must follow the tool results in the next provider request");
			for (const message of context.messages) {
				if (message.role !== "toolResult" || !oldNames.includes(message.toolName)) continue;
				observed.push(message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n"));
			}
			return fauxAssistantMessage("I will use the new tools.");
		}]);
		await session.prompt("Try the three retired names.");
		assert.deepEqual(observed, messages);
		assert.equal(manager.getEntries().some(entry => entry.type === "custom" && entry.customType === "pi-simple-team-reminder"), false);
		for (const [index, name] of oldNames.entries()) {
			const result = session.messages.find(message => message.role === "toolResult" && message.toolName === name);
			assert.ok(result?.role === "toolResult" && result.isError);
			const renderer = session.extensionRunner.resolveToolRenderers(name, () => undefined);
			initTheme("dark");
			const row = new ToolExecutionComponent(name, result.toolCallId, {}, undefined, renderer, { requestRender() {} } as TUI, directory);
			row.markExecutionStarted();
			row.updateResult({ content: result.content, details: result.details, isError: true });
			const output = stripVTControlCharacters(row.render(200).join("\n"));
			assert.ok(output.includes(["Schedule Wake", "List Wakes", "Cancel Wakes"][index]!));
			assert.ok(output.includes(messages[index]!), `Expected the replacement explanation in the error row: ${output}`);
		}
		faux.setResponses([context => {
			const historic = context.messages.filter(message => message.role === "toolResult" && oldNames.includes(message.toolName));
			assert.deepEqual(historic.map(message => message.content), oldNames.map(name => [{ type: "text", text: `Tool ${name} not found` }]), "A finished batch must not be projected on a later turn");
			return fauxAssistantMessage([fauxToolCall("schedule_wake", { delayMinutes: 30, message: "Retry." })]);
		}, fauxAssistantMessage("Scheduled.")]);
		await session.prompt("Retry with the new name.");
		const wakeRecords = manager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "pi-simple-team-reminder");
		assert.equal(wakeRecords.length, 1, "Only the retry may schedule a wake");
		assert.deepEqual(errors, []);
	} finally {
		await stopSession(session);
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
