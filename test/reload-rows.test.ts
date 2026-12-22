import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager, ToolExecutionComponent, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

const extensionPath = path.resolve(import.meta.dir, "..", "index.ts");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wake-reload-rows-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
afterAll(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	fs.rmSync(root, { recursive: true, force: true });
});

async function startSession(directory: string, extensions: string[], errors: unknown[], sessionManager = SessionManager.create(directory, path.join(directory, "sessions"))) {
	const faux = fauxProvider({ models: [{ id: "faux-reload" }] });
	const modelRuntime = await ModelRuntime.create({ authPath: path.join(directory, "auth.json"), modelsPath: null, refreshOnCreate: false });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.setRuntimeApiKey(faux.provider.id, "local-test");
	const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, additionalExtensionPaths: extensions, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: directory, agentDir: directory, model: faux.getModel(), modelRuntime, resourceLoader, sessionManager,
		settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
	});
	await session.bindExtensions({ onError: (error) => errors.push(error) });
	return { session, faux };
}
type Session = Awaited<ReturnType<typeof startSession>>["session"];

async function stopSession(session: Session): Promise<void> {
	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	session.dispose();
}

/** Builds Pi's own row for every saved call, as interactive mode does when it redraws the chat: each row keeps the renderers it was built with. */
function buildRows(session: Session, directory: string): ToolExecutionComponent[] {
	return session.messages.flatMap((message) => message.role === "assistant" ? message.content : []).flatMap((call) => {
		if (call.type !== "toolCall") return [];
		const result = session.messages.find((message) => message.role === "toolResult" && message.toolCallId === call.id);
		assert.ok(result?.role === "toolResult", `Missing the result of ${call.name}`);
		const renderers = session.extensionRunner.resolveToolRenderers(call.name, () => session.getToolDefinition(call.name));
		const row = new ToolExecutionComponent(call.name, call.id, call.arguments, undefined, renderers, { requestRender() {} } as TUI, directory);
		row.updateResult({ content: result.content, details: result.details, isError: result.isError });
		return [row];
	});
}
const draw = (rows: ToolExecutionComponent[]): string[] => rows.map((row) => stripVTControlCharacters(row.render(160).join("\n")).split("\n").map((line) => line.trimEnd()).filter((line) => line).join("\n"));

const copy = (name: string, source: string): string => {
	const file = path.join(root, `${name}.ts`);
	fs.writeFileSync(file, source);
	return file;
};
/** Another installed copy, loaded as a package of its own, and the way Simple Team loads the copy it bundles. */
const secondCopy = copy("second-copy", `export { default } from ${JSON.stringify(extensionPath)};\n`);
const bundledCopy = copy("bundled-copy", `import { registerReminders } from ${JSON.stringify(extensionPath)};\nexport default (pi) => registerReminders(pi, () => {});\n`);
/** A copy from before the early rows, such as the one inside Simple Team 2.0.59: it draws nothing until it registers its tools at session_start. */
const olderCopy = copy("older-copy", `import wake from ${JSON.stringify(extensionPath)};\nexport default (pi) => wake(Object.assign(Object.create(pi), { registerToolRenderer() {} }));\n`);
const loadings: Record<string, string[]> = {
	"alone": [extensionPath],
	"before a second copy": [extensionPath, secondCopy],
	"before a bundled copy": [extensionPath, bundledCopy],
	"after a bundled copy": [bundledCopy, extensionPath],
	"before an older copy": [extensionPath, olderCopy],
	"after an older copy": [olderCopy, extensionPath],
};

test.each(Object.entries(loadings))("/reload keeps the look and the state of earlier wake rows, with Pi Wake loaded %s", async (label, extensions) => {
	initTheme("dark");
	const directory = path.join(root, label.replaceAll(" ", "-"));
	fs.mkdirSync(directory);
	const errors: unknown[] = [];
	const { session, faux } = await startSession(directory, extensions, errors);
	try {
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall("schedule_wake", { delayMinutes: 0.002, message: "Delivered note." }),
				fauxToolCall("schedule_wake", { delayMinutes: 30, message: "Cancelled note." }),
				fauxToolCall("schedule_wake", { delayMinutes: 45, message: "Pending note." }),
			]),
			fauxAssistantMessage([
				fauxToolCall("list_wakes", {}),
				fauxToolCall("wake_when", { command: "echo early; exit 5", timeoutMinutes: 1, message: "Check note." }),
				fauxToolCall("cancel_wakes", { reminders: ["reminder-2"] }),
			]),
			...Array.from({ length: 4 }, () => fauxAssistantMessage("Done.")),
		]);
		await session.prompt("Use every wake tool.");
		await Bun.sleep(400);
		await session.agent.waitForIdle();
		faux.setResponses([fauxAssistantMessage([fauxToolCall("schedule_wake", { delayMinutes: 0.04, message: "Fires after the reload." })]), fauxAssistantMessage("Done.")]);
		await session.prompt("Arm one more.");
		const before = draw(buildRows(session, directory));
		assert.match(before[0]!, /^✓ Schedule Wake for .*\n  │ Delivered note\.$/);
		assert.match(before[1]!, /^─ Schedule Wake for .* · cancelled · .*\n  ┆ Cancelled note\.$/);
		assert.match(before[2]!, /^● Schedule Wake for .*\n  ▌ Pending note\.$/);
		assert.deepEqual(before.slice(3).map((row) => /^\S (List Wakes|Wake When|Cancel Wakes) /.exec(row)?.[1]), ["List Wakes", "Wake When", "Cancel Wakes", undefined]);
		assert.match(before[6]!, /^● Schedule Wake for .*\n  ▌ Fires after the reload\.$/);

		// Interactive Pi redraws the chat here: after the extensions load again, before their session_start.
		let rows: ToolExecutionComponent[] = [];
		await session.reload({ beforeSessionStart: () => void (rows = buildRows(session, directory)) });
		assert.deepEqual(draw(rows), before);

		// The same rows follow what happens next, whichever copy owns the wakes.
		faux.setResponses([fauxAssistantMessage([fauxToolCall("cancel_wakes", { reminders: ["reminder-3"] })]), ...Array.from({ length: 3 }, () => fauxAssistantMessage("Done."))]);
		await session.prompt("Cancel the pending wake.");
		assert.match(draw(rows)[2]!, /^─ Schedule Wake for .* · cancelled · .*\n  ┆ Pending note\.$/);
		await Bun.sleep(2_600);
		assert.match(draw(rows)[6]!, /^✓ Schedule Wake for .*\n  │ Fires after the reload\.$/);

		const wakeTools = session.resourceLoader.getExtensions().extensions.map((extension) => extension.tools.size);
		assert.deepEqual(wakeTools, extensions.map((_, index) => index === 0 ? 4 : 0), "Only the first loaded copy registers its tools");
		assert.deepEqual(errors, []);
	} finally {
		await stopSession(session);
	}
}, 30_000);

test.each([["before a second copy", [extensionPath, secondCopy]], ["after a bundled copy", [bundledCopy, extensionPath]]] as const)("in fullscreen, a pending row keeps its countdown after /reload, with Pi Wake loaded %s", async (label, extensions) => {
	initTheme("dark");
	const directory = path.join(root, `fullscreen-${label.replaceAll(" ", "-")}`);
	fs.mkdirSync(directory);
	const { session, faux } = await startSession(directory, [...extensions], []);
	try {
		const tui = { mode: "fullscreen", requestRender() {} };
		const uiContext = { setWidget: (_key: string, widget: unknown) => void (typeof widget === "function" && widget(tui)) } as unknown as ExtensionUIContext;
		await session.bindExtensions({ uiContext, mode: "tui" });
		faux.setResponses([fauxAssistantMessage([fauxToolCall("schedule_wake", { delayMinutes: 30, message: "Note." })]), fauxAssistantMessage("Done.")]);
		await session.prompt("Arm a wake.");
		let rows: ToolExecutionComponent[] = [];
		await session.reload({ beforeSessionStart: () => void (rows = buildRows(session, directory)) });
		assert.match(draw(rows)[0]!, /^● Schedule Wake for .* · in (29|30)m · .*\n  ▌ Note\.$/);
	} finally {
		await stopSession(session);
	}
}, 30_000);

test("until session_start restores a wake's state, its row shows the due time and claims no outcome", async () => {
	initTheme("dark");
	const directory = path.join(root, "before-session-start");
	fs.mkdirSync(directory);
	const { session, faux } = await startSession(directory, [extensionPath], []);
	try {
		faux.setResponses([fauxAssistantMessage([fauxToolCall("schedule_wake", { delayMinutes: 30, message: "Note." })]), fauxAssistantMessage("Done.")]);
		await session.prompt("Arm a wake.");
		let early: string[] = [];
		await session.reload({ beforeSessionStart: () => void (early = draw(buildRows(session, directory))) });
		assert.match(early[0]!, /^● Schedule Wake for [A-Z][a-z]{2} \d+, \d+:\d\d[ap]m · ~\d+ tokens\n  ▌ Note\.$/);
	} finally {
		await stopSession(session);
	}
}, 30_000);

test("beside a Simple Team from before Pi Wake, which keeps the wakes itself, rows show the state that Team records", async () => {
	initTheme("dark");
	const directory = path.join(root, "old-team");
	const team = path.join(directory, "pi-simple-team");
	fs.mkdirSync(team, { recursive: true });
	fs.writeFileSync(path.join(team, "package.json"), JSON.stringify({ name: "@giladbarnea/pi-simple-team", type: "module" }));
	fs.writeFileSync(path.join(team, "index.ts"), `export default (pi) => pi.registerCommand("team", { description: "Team", handler: async () => {} });\n`);
	const errors: unknown[] = [];
	const first = await startSession(directory, [extensionPath], errors);
	first.faux.setResponses([
		fauxAssistantMessage(["Cancelled note.", "Pending note."].map((message) => fauxToolCall("schedule_wake", { delayMinutes: 30, message }))),
		fauxAssistantMessage([fauxToolCall("cancel_wakes", { reminders: ["reminder-1"] })]),
		fauxAssistantMessage("Done."),
	]);
	await first.session.prompt("Arm two wakes, cancel one.");
	const file = first.session.sessionFile!;
	await stopSession(first.session);

	const manager = SessionManager.open(file);
	const { session } = await startSession(directory, [path.join(team, "index.ts"), extensionPath], errors, manager);
	try {
		let rows: ToolExecutionComponent[] = [];
		await session.reload({ beforeSessionStart: () => void (rows = buildRows(session, directory)) });
		assert.match(draw(rows)[0]!, /^─ Schedule Wake for .* · cancelled · .*\n  ┆ Cancelled note\.$/);
		assert.match(draw(rows)[1]!, /^● Schedule Wake for .*\n  ▌ Pending note\.$/);
		const pending = manager.getEntries().findLast((entry) => entry.type === "custom" && (entry.data as { id?: string }).id === "reminder-2");
		assert.ok(pending?.type === "custom");
		manager.appendCustomEntry(pending.customType, { ...pending.data as object, state: "delivered" });
		assert.match(draw(rows)[1]!, /^✓ Schedule Wake for .*\n  │ Pending note\.$/);
		assert.deepEqual(errors, []);
	} finally {
		await stopSession(session);
	}
}, 30_000);
