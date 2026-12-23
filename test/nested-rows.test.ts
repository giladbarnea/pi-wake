import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, createEventBus, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager, ToolExecutionComponent, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

const extensionPath = path.resolve(import.meta.dir, "..", "index.ts");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wake-nested-rows-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
afterAll(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	fs.rmSync(root, { recursive: true, force: true });
});

async function startSession(name: string, extensions = [extensionPath]) {
	initTheme("dark");
	const directory = path.join(root, name);
	fs.mkdirSync(directory);
	const faux = fauxProvider({ models: [{ id: "faux-nested" }] });
	const modelRuntime = await ModelRuntime.create({ authPath: path.join(directory, "auth.json"), modelsPath: null, refreshOnCreate: false });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.setRuntimeApiKey(faux.provider.id, "local-test");
	const eventBus = createEventBus();
	const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, additionalExtensionPaths: extensions, eventBus, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: directory, agentDir: directory, model: faux.getModel(), modelRuntime, resourceLoader, sessionManager: SessionManager.create(directory, path.join(directory, "sessions")),
		settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
	});
	await session.bindExtensions({});
	return {
		session, faux, directory,
		/** Pretty Codemode's renderer lookup, as it asks on Pi's shared event bus. */
		lookup(toolName: string): ToolRenderers | undefined {
			const request: { toolName: string; renderers?: ToolRenderers } = { toolName };
			eventBus.emit("pi-tool-renderers:lookup", request);
			return request.renderers;
		},
		/** Runs a tool as Pi runs a Code Mode script's call: under a nested ID, with no entry for the call or its result. */
		async runNested(toolName: string, args: Record<string, unknown>, id: string) {
			return session.getToolDefinition(toolName)!.execute(id, args as never, undefined, undefined, { sessionManager: session.sessionManager, cwd: directory } as never);
		},
		async stop() {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		},
	};
}

type Call = { name: string; id: string; args: object; result: { content: unknown; details?: unknown; isError?: boolean } };

/** Pi's own row for a finished call; `requestRender` hears when the row asks to be drawn again. */
function buildRow(renderers: ToolRenderers | undefined, { name, id, args, result }: Call, expanded: boolean, requestRender = () => {}): ToolExecutionComponent {
	const row = new ToolExecutionComponent(name, id, args, { showImages: false, outputPad: 0 }, renderers, { requestRender } as unknown as TUI, root);
	row.markExecutionStarted();
	row.updateResult({ ...result, isError: result.isError ?? false } as never);
	row.setExpanded(expanded);
	return row;
}
const text = (row: ToolExecutionComponent): string[] => row.render(120).map((line) => stripVTControlCharacters(line).trimEnd());

test("nested in Code Mode, each wake tool draws exactly its direct row when expanded, and only its header line when collapsed", async () => {
	const { session, faux, lookup, stop } = await startSession("looks");
	try {
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall("schedule_wake", { delayMinutes: 30, message: "First line.\nSecond line." }),
				fauxToolCall("schedule_wake", { delayMinutes: 0.0001, at: "both", message: "Refused." }),
				fauxToolCall("wake_when", { command: "echo early; exit 5", timeoutMinutes: 1, message: "Check note." }),
			]),
			fauxAssistantMessage([fauxToolCall("list_wakes", {})]),
			fauxAssistantMessage([fauxToolCall("cancel_wakes", { all: true })]),
			fauxAssistantMessage("Done."),
		]);
		await session.prompt("Use every wake tool.");
		const calls = session.messages.flatMap((message) => message.role === "assistant" ? message.content : []).flatMap((part): Call[] => {
			if (part.type !== "toolCall") return [];
			const result = session.messages.find((message) => message.role === "toolResult" && message.toolCallId === part.id);
			assert.ok(result?.role === "toolResult");
			return [{ name: part.name, id: part.id, args: part.arguments, result }];
		});
		assert.deepEqual(calls.map(({ name }) => name), ["schedule_wake", "schedule_wake", "wake_when", "list_wakes", "cancel_wakes"]);
		for (const call of calls) {
			const direct = (expanded: boolean) => buildRow(session.getToolDefinition(call.name), call, expanded).render(120);
			assert.deepEqual(buildRow(lookup(call.name), call, true).render(120), direct(true), `${call.name}, expanded`);
			assert.deepEqual(buildRow(lookup(call.name), call, false).render(120), direct(false).slice(0, 2), `${call.name}, collapsed: Pi's blank line and the header`);
		}
		assert.equal(lookup("read"), undefined);
	} finally {
		await stop();
	}
}, 30_000);

test("a nested wake's row asks to be drawn again once its wake is cancelled or delivered, and then shows that state", async () => {
	const { faux, lookup, runNested, stop } = await startSession("states");
	try {
		faux.setResponses([fauxAssistantMessage("Woken.")]);
		const armed = async (id: string, delayMinutes: number) => {
			const args = { delayMinutes, message: "Note." };
			const redraws = { count: 0 };
			const row = buildRow(lookup("schedule_wake"), { name: "schedule_wake", id, args, result: await runNested("schedule_wake", args, id) }, true, () => redraws.count++);
			assert.match(text(row)[1]!, /^● Schedule Wake for /);
			redraws.count = 0;
			return { row, redraws };
		};
		const cancelled = await armed("script/schedule_wake/1", 30);
		const delivered = await armed("script/schedule_wake/2", 0.01);
		await runNested("cancel_wakes", { reminders: ["reminder-1"] }, "script/cancel_wakes/3");
		assert.equal(cancelled.redraws.count, 1, "The cancelled wake's row must ask once");
		assert.equal(delivered.redraws.count, 0, "Another wake's row must not");
		assert.match(text(cancelled.row)[1]!, /^─ Schedule Wake for .* · cancelled · /);
		await Bun.sleep(1_000);
		assert.equal(delivered.redraws.count, 1, "The delivered wake's row must ask once");
		assert.equal(cancelled.redraws.count, 1, "A wake that is over needs no further redraw");
		assert.match(text(delivered.row)[1]!, /^✓ Schedule Wake for /);
	} finally {
		await stop();
	}
}, 30_000);

test("with two copies loaded, the one that owns the wakes answers, so a nested wake never reads as unavailable", async () => {
	const secondCopy = path.join(root, "second-copy.ts");
	fs.writeFileSync(secondCopy, `import { registerReminders } from ${JSON.stringify(extensionPath)};\nexport default (pi) => registerReminders(pi, () => {});\n`);
	const { lookup, runNested, stop } = await startSession("two-copies", [extensionPath, secondCopy]);
	try {
		const args = { delayMinutes: 30, message: "Note." };
		const result = await runNested("schedule_wake", args, "script/schedule_wake/1");
		assert.match(text(buildRow(lookup("schedule_wake"), { name: "schedule_wake", id: "script/schedule_wake/1", args, result }, true))[1]!, /^● Schedule Wake for /);
	} finally {
		await stop();
	}
}, 30_000);
