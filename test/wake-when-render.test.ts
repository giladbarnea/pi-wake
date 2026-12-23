import assert from "node:assert/strict";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import wake from "../index.ts";
import { visibleLength } from "../render-support/ansi.ts";
import * as text from "../wake-when-text.ts";

type Theme = { bold: (text: string) => string; fg: (token: string, text: string) => string };
type Rendered = { render: (width: number) => string[] };
type Tool = {
	renderCall?: (args: object, theme: Theme, context: object) => Rendered;
	renderResult?: (result: object, options: { expanded: boolean }, theme: Theme, context: object) => Rendered;
};
type MessageRenderer = (message: object, options: { expanded: boolean }, theme: Theme) => Rendered;

const tools = new Map<string, Tool>();
const messageRenderers = new Map<string, MessageRenderer>();
const handlers = new Map<string, Array<(event: object, context: object) => unknown>>();
wake({
	on: (event: string, handler: (event: object, context: object) => unknown) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
	getCommands: () => [],
	registerTool: (tool: Tool & { name: string }) => tools.set(tool.name, tool),
	registerToolRenderer: () => undefined,
	events: { on: () => () => undefined, emit: () => undefined },
	registerMessageRenderer: (customType: string, renderer: MessageRenderer) => messageRenderers.set(customType, renderer),
	getActiveTools: () => [...tools.keys()],
	setActiveTools: () => undefined,
	appendEntry: () => undefined,
	sendMessage: () => undefined,
} as unknown as ExtensionAPI);
// Pi Wake registers its tools at session start.
const sessionManager = { getEntries: () => [], getBranch: () => [], getSessionId: () => "render-session" };
for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "startup" }, { sessionManager, mode: "print", hasUI: false });
afterAll(async () => {
	for (const handler of handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown", reason: "quit" }, {});
});

const plain: Theme = { bold: (value) => value, fg: (_token, value) => value };
const tagged: Theme = { bold: (value) => value, fg: (token, value) => `«${token}:${value}»` };

// Clock labels are local times: render them in one known zone.
const previousTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
beforeAll(() => void (process.env.TZ = "Asia/Jerusalem"));
afterAll(() => void (process.env.TZ = previousTimeZone));

const log = "/home/gilad/.pi/agent/pi-wake/checks/mock-session/check-1a2b3c4d/output.log";
const args = { command: "bash desks/x/check-ci.sh", timeoutMinutes: 30, message: "CI for PR #31 finished?" };
const base = { checkId: "check-1a2b3c4d", slug: "amber-heron", log };
const armed = { ...base, state: "armed", deadline: "2026-12-08T15:40:02.000Z", armedAt: "2026-12-08T15:10:02.000Z" };
const outcome = { ...base, command: args.command, note: args.message, armed: true, lastHeartbeat: { at: "2026-12-08T15:31:00.000Z", text: "checking" } };
const wakes = {
	"exit 0": { kind: "outcome", facts: { ...outcome, cause: "exit", waitValue: 0, decidedAt: "2026-12-08T15:31:12.000Z", outputTail: "17:30:52 run 123 queued\n17:30:58 run 123 in_progress\n17:31:04 run 123 in_progress\n17:31:10 run 123 completed success\n" } },
	"exit 1": { kind: "outcome", facts: { ...outcome, cause: "exit", waitValue: 1, decidedAt: "2026-12-08T15:31:12.000Z", outputTail: "17:31:10 run 123 completed failure\nFAIL tests/render.test.ts\n" } },
	stalled: { kind: "outcome", facts: { ...outcome, cause: "stall", decidedAt: "2026-12-08T15:22:40.000Z", lastHeartbeat: { at: "2026-12-08T15:22:08.000Z", text: "checking" }, outputTail: "17:22:05 run 123 in_progress\n" } },
	"timed out": { kind: "outcome", facts: { ...outcome, cause: "timeout", decidedAt: "2026-12-08T15:40:02.000Z", lastHeartbeat: { at: "2026-12-08T15:39:58.000Z", text: "checking" }, outputTail: "17:39:55 run 123 queued\n" } },
	overdue: { kind: "overdue", facts: { checkId: "check-1a2b3c4d", slug: "amber-heron", startupConfirmed: true, observedAt: "2026-12-08T15:41:30.000Z", lastHeartbeat: { at: "2026-12-08T15:39:58.000Z", text: "checking" } } },
	survivor: { kind: "survivor", facts: { checkId: "check-1a2b3c4d", slug: "amber-heron", observedAt: "2026-12-08T15:41:30.000Z" } },
} as const;
type Scene = keyof typeof wakes | "armed reply";

function draw(scene: Scene, expanded: boolean, width = 120, theme = plain): string[] {
	if (scene === "armed reply") {
		const tool = tools.get("wake_when");
		assert.ok(tool?.renderResult, "wake_when registers a result renderer");
		return tool.renderResult({ content: [{ type: "text", text: text.facts("armed", armed) }], details: armed }, { expanded }, theme, { args }).render(width);
	}
	const renderer = messageRenderers.get("pi-wake-check-message");
	assert.ok(renderer, "wake_when registers a renderer for its wake messages");
	const { kind, facts } = wakes[scene];
	return renderer({ customType: "pi-wake-check-message", content: text.facts(kind, facts), display: true, details: { kind } }, { expanded }, theme).render(width);
}

describe("wake_when R3: one faint rule and one indent in both states", () => {
	test("collapsed, an outcome shows its cause and heartbeat in the header, the note behind its bar, and the output's tail behind the rule", () => {
		expect(draw("exit 0", false)).toEqual([
			"✓ Wake When amber-heron · exited 0 · 5:31pm · heartbeat 5:31pm",
			"  ▌ CI for PR #31 finished?",
			"  │ … 1 earlier line · ctrl+o to expand",
			"  │ 17:30:58 run 123 in_progress",
			"  │ 17:31:04 run 123 in_progress",
			"  │ 17:31:10 run 123 completed success",
		]);
		expect(draw("stalled", false)).toEqual([
			"✗ Wake When amber-heron · stalled · 5:22pm · no heartbeat for 32s · heartbeat 5:22pm",
			"  ▌ CI for PR #31 finished?",
			"  │ 17:22:05 run 123 in_progress",
		]);
	});

	test("expanded, an outcome shows only its verdict and time in the header and every fact behind the same rule", () => {
		expect(draw("exit 0", true)).toEqual([
			"✓ Wake When amber-heron · exited 0 · 5:31pm",
			"  ▌ CI for PR #31 finished?",
			"  │ command    bash desks/x/check-ci.sh",
			"  │ heartbeat  5:31pm  checking",
			"  │ log        ~/.pi/agent/pi-wake/checks/mock-session/check-1a2b3c4d/output.log",
			"  │ output     17:30:52 run 123 queued",
			"  │            17:30:58 run 123 in_progress",
			"  │            17:31:04 run 123 in_progress",
			"  │            17:31:10 run 123 completed success",
		]);
		expect(draw("timed out", true)).toEqual([
			"✗ Wake When amber-heron · timed out · 5:40pm",
			"  ▌ CI for PR #31 finished?",
			"  │ cause      reached its timeout",
			"  │ command    bash desks/x/check-ci.sh",
			"  │ heartbeat  5:39pm  checking",
			"  │ log        ~/.pi/agent/pi-wake/checks/mock-session/check-1a2b3c4d/output.log",
			"  │ output     17:39:55 run 123 queued",
		]);
	});

	test.each([46, 120])("ctrl+o moves nothing sideways at %i columns: the note and every row stay two columns in, and the note line does not change", (width) => {
		for (const scene of ["armed reply", ...Object.keys(wakes)] as Scene[]) {
			const collapsed = draw(scene, false, width);
			const expanded = draw(scene, true, width);
			// An expanded header longer than the width wraps flush left; the body starts at the first indented line.
			const body = (lines: string[]) => {
				const start = lines.findIndex((line, index) => index > 0 && line.startsWith(" "));
				return start === -1 ? [] : lines.slice(start);
			};
			for (const line of [...body(collapsed), ...body(expanded)]) expect(line).toMatch(/^  [▌│] /);
			const notes = (lines: string[]) => lines.filter((line) => line.startsWith("  ▌ "));
			expect(notes(expanded)).toEqual(notes(collapsed));
			expect(body(expanded).slice(0, notes(collapsed).length)).toEqual(notes(collapsed));
			for (const line of [...collapsed, ...expanded]) expect(visibleLength(line)).toBeLessThanOrEqual(width);
		}
	});

	test("expanded rows wrap under their value, behind the rule", () => {
		const lines = draw("exit 0", true, 47);
		const start = lines.findIndex((line) => line.startsWith("  │ log        "));
		const end = lines.findIndex((line) => line.startsWith("  │ output     "));
		const logRows = lines.slice(start, end);
		expect(logRows.length).toBeGreaterThan(1);
		for (const line of logRows.slice(1)) expect(line).toMatch(/^  │ {12}\S/);
		expect(logRows.map((line) => line.slice(15)).join("")).toBe("~/.pi/agent/pi-wake/checks/mock-session/check-1a2b3c4d/output.log");
	});

	test("the colored bar takes the faint rule's place on the note line, and only the verdict carries color", () => {
		const lines = draw("exit 0", false, 120, tagged);
		expect(lines[0]).toStartWith("«success:✓» «text:Wake When» «accent:amber-heron»«dim: · »«success:exited 0»");
		expect(lines[1]).toBe("  «success:▌» CI for PR #31 finished?");
		expect(lines[3]).toBe("  «borderMuted:│» «toolOutput:17:30:58 run 123 in_progress»");
		expect(draw("exit 1", true, 120, tagged)[2]).toBe("  «borderMuted:│» «muted:command  »  bash desks/x/check-ci.sh");
	});

	test("overdue has no note: its cause and heartbeat only", () => {
		expect(draw("overdue", false)).toEqual(["● Wake When amber-heron · overdue · 5:41pm · past its deadline with no outcome yet · heartbeat 5:39pm"]);
		expect(draw("overdue", true)).toEqual([
			"● Wake When amber-heron · overdue · 5:41pm",
			"  │ cause      past its deadline with no outcome yet",
			"  │ heartbeat  5:39pm  checking",
		]);
	});

	test("a survivor report has no facts to expand: its header alone, in both states", () => {
		for (const expanded of [false, true]) expect(draw("survivor", expanded)).toEqual(["! Wake When amber-heron · a process outlived the check · 5:41pm"]);
	});

	test("the armed reply shows the note collapsed and the call's facts expanded", () => {
		expect(draw("armed reply", false)).toEqual(["● Wake When amber-heron · armed until 5:40pm", "  ▌ CI for PR #31 finished?"]);
		expect(draw("armed reply", true)).toEqual([
			"● Wake When amber-heron · armed until 5:40pm",
			"  ▌ CI for PR #31 finished?",
			"  │ command  bash desks/x/check-ci.sh",
			"  │ timeout  30m",
			"  │ log      ~/.pi/agent/pi-wake/checks/mock-session/check-1a2b3c4d/output.log",
		]);
	});

	test("the call row has no body while it waits for the first heartbeat", () => {
		const tool = tools.get("wake_when");
		assert.ok(tool?.renderCall, "wake_when registers a call renderer");
		expect(tool.renderCall(args, plain, { executionStarted: true, isPartial: true }).render(120)).toEqual(["● Wake When bash desks/x/check-ci.sh · waiting for the first heartbeat"]);
		expect(tool.renderCall(args, plain, { executionStarted: true, isPartial: false }).render(120)).toEqual([]);
	});

	test("a failed call shows a red bullet and the error's first line, the rest expanded", () => {
		const tool = tools.get("wake_when");
		assert.ok(tool?.renderResult, "wake_when registers a result renderer");
		const failure = { content: [{ type: "text", text: `${text.rejections.blankCommand}\nSecond line.` }] };
		expect(tool.renderResult(failure, { expanded: false }, tagged, { args, isError: true }).render(200)).toEqual([
			`«error:● »«text:Wake When» «accent:${args.command}»«dim: · »«error:${text.rejections.blankCommand}»`,
		]);
		expect(tool.renderResult(failure, { expanded: true }, plain, { args, isError: true }).render(200)).toEqual([
			`● Wake When ${args.command} · ${text.rejections.blankCommand}`,
			"  Second line.",
		]);
	});
});
