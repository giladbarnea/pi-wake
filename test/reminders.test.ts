import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, setSystemTime, spyOn, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import wake from "../index.ts";
import { visibleLength } from "../render-support/ansi.ts";

type JsonRecord = Record<string, unknown>;
const TOOL_CALL_ID = "test-call";

type ToolResult = {
	content: Array<{ type: string; text: string }>;
	details?: JsonRecord;
};

type RenderedToolResult = {
	render: (width: number) => string[];
};

type RegisteredTool = {
	name: string;
	description: string;
	promptSnippet?: string;
	parameters: TSchema;
	renderShell?: "self";
	renderCall?: (
		args: JsonRecord,
		theme: { bold: (text: string) => string; fg: (token: string, text: string) => string },
		context: { executionStarted?: boolean; isPartial?: boolean },
	) => RenderedToolResult;
	renderResult?: (
		result: ToolResult,
		options: { expanded: boolean },
		theme: { bold: (text: string) => string; fg: (token: string, text: string) => string },
		context: { args: JsonRecord; toolCallId: string; isError?: boolean },
	) => RenderedToolResult;
	execute: (
		toolCallId: string,
		params: JsonRecord,
		signal: AbortSignal,
		onUpdate: undefined,
		context: unknown,
	) => Promise<ToolResult>;
};

type ExtensionEventHandler = (event: JsonRecord, context: unknown) => Promise<unknown> | unknown;

type RecordedMessage = {
	customType: string;
	content: string;
	display: boolean;
	options?: {
		deliverAs?: "steer" | "followUp" | "nextTurn";
		triggerTurn?: boolean;
	};
};

/** A session's custom entries, shared by the hosts that stand for that session's successive Pi processes. */
type RecordedSession = { id: string; entries: Array<{ type: "custom"; customType: string; data: JsonRecord }> };

class ExtensionHost {
	readonly messages: RecordedMessage[] = [];
	readonly shutdownHandlers: ExtensionEventHandler[] = [];
	readonly sessionStartHandlers: ExtensionEventHandler[] = [];
	readonly tools = new Map<string, RegisteredTool>();
	readonly context: ExtensionContext;

	constructor(onMessage: () => void = () => undefined, _scopedModels: unknown[] = [], readonly session: RecordedSession = { id: "session-1", entries: [] }) {
		this.context = {
			sessionManager: { getEntries: () => session.entries, getSessionId: () => session.id },
			shutdown: () => undefined,
		} as unknown as ExtensionContext;
		const api = {
			on: (event: string, handler: ExtensionEventHandler) => {
				if (event === "session_shutdown") this.shutdownHandlers.push(handler);
				// Pi reports extension event-handler errors without crashing the session; the harness mirrors that.
				if (event === "session_start") this.sessionStartHandlers.push(handler);
				if (event === "session_start") void Promise.resolve(handler({ reason: "startup" }, this.context)).catch(() => undefined);
			},
			getCommands: () => [],
			registerTool: (tool: RegisteredTool) => this.tools.set(tool.name, tool),
			registerMessageRenderer: () => undefined,
			registerToolRenderer: () => undefined,
			events: { on: () => () => undefined, emit: () => undefined },
			getActiveTools: () => [...this.tools.keys()],
			setActiveTools: () => undefined,
			appendEntry: (customType: string, data: JsonRecord) => session.entries.push({ type: "custom", customType, data }),
			sendMessage: (message: RecordedMessage, options: RecordedMessage["options"]) => {
				this.messages.push({ ...message, options });
				onMessage();
			},
		} as unknown as ExtensionAPI;

		wake(api);
	}

	async execute<T extends JsonRecord>(toolName: string, params: JsonRecord): Promise<T> {
		const result = await this.executeResult(toolName, params);
		assert.ok(result.details, `Expected ${toolName} to return structured result details.`);
		return result.details as T;
	}

	async executeResult(toolName: string, params: JsonRecord, context: unknown = this.context): Promise<ToolResult> {
		const tool = this.tools.get(toolName);
		assert.ok(tool, `Expected extension host to register tool ${JSON.stringify(toolName)}.`);
		return tool.execute(TOOL_CALL_ID, params, new AbortController().signal, undefined, context);
	}

	renderResult(toolName: string, result: ToolResult, args: JsonRecord, view: { expanded?: boolean; width?: number; plain?: boolean; isError?: boolean } = {}): string[] {
		const tool = this.tools.get(toolName);
		assert.ok(tool?.renderResult, `Expected ${toolName} to register a result renderer.`);
		const theme = {
			bold: (text: string) => text,
			fg: (token: string, text: string) => view.plain ? text : `«${token}:${text}»`,
		};
		return tool.renderResult(result, { expanded: view.expanded ?? false }, theme, { args, toolCallId: TOOL_CALL_ID, isError: view.isError }).render(view.width ?? 300);
	}

	async shutdown(): Promise<void> {
		for (const handler of this.shutdownHandlers) {
			await handler({ type: "session_shutdown", reason: "quit" }, {});
		}
	}
}

/** Runs `body` with the system clock at `isoTime` in time zone `timeZone`, then restores both. */
async function atLocalTime(timeZone: string, isoTime: string, body: () => Promise<void>): Promise<void> {
	// Bun keeps the last time zone it was given, so deleting TZ would not bring the local zone back. Restore it by name.
	const previousTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	process.env.TZ = timeZone;
	setSystemTime(new Date(isoTime));
	try {
		await body();
	} finally {
		setSystemTime();
		process.env.TZ = previousTimeZone;
	}
}

describe("schedule_wake", () => {
	test.each([
		{
			now: "2026-11-07T08:47:00Z",
			delayMinutes: 3665 / 60,
			armed: "It's Sat, Nov 7, 2026, 10:47am GMT+2 now. This session will wake in 3665 seconds (1h, 1m and 5s) at Sat, Nov 7, 2026, 11:48am GMT+2.",
		},
		{
			now: "2026-07-07T23:30:00Z",
			delayMinutes: 45,
			armed: "It's Wed, Jul 8, 2026, 2:30am GMT+3 now. This session will wake in 2700 seconds (45m) at Wed, Jul 8, 2026, 3:15am GMT+3.",
		},
		{
			now: "2026-11-07T21:59:30Z",
			delayMinutes: 0.5,
			armed: "It's Sat, Nov 7, 2026, 11:59pm GMT+2 now. This session will wake in 30 seconds (30s) at Sun, Nov 8, 2026, 12:00am GMT+2.",
		},
	])("arming at $now tells the agent the local time with its weekday, the delay and the wake time", async ({ now, delayMinutes, armed }) => {
		await atLocalTime("Asia/Jerusalem", now, async () => {
			const host = new ExtensionHost();
			try {
				const result = await host.executeResult("schedule_wake", { delayMinutes, message: "Check the team." });
				const text = result.content.map((part) => part.text).join("\n");
				const match = /^Scheduled wake ([a-z]+-[a-z]+): (.*)$/s.exec(text);
				assert.ok(match, `Expected "Scheduled wake <slug-slug>: ...". Got: ${text}`);
				assert.equal(match[2], armed, "Expected the arm text to state the current and wake times in local human-readable form.");
			} finally {
				await host.shutdown();
			}
		});
	});

	test("returns before waking the manager once with its custom message and the time computed at wake", async () => {
		const message = "Check whether the team needs help.";

		await atLocalTime("Asia/Jerusalem", "2026-11-07T08:47:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const armedResult = await host.executeResult("schedule_wake", {
					delayMinutes: 0.002,
					message,
				});
				const result = armedResult.details as { scheduledAt: string; message: string };
				const slug = /^Scheduled wake ([a-z]+-[a-z]+):/.exec(armedResult.content[0]?.text ?? "")?.[1];
				assert.ok(slug, `Expected the arm text to name the reminder slug. Got: ${armedResult.content[0]?.text}`);

				assert.equal(host.messages.length, 0, "Expected schedule_wake to return without waiting for its timer.");
				assert.equal(result.message, message, "Expected the scheduled result to retain the agent-defined message.");
				assert.ok(Number.isFinite(Date.parse(result.scheduledAt)), `Expected an ISO scheduled time. Got: ${result.scheduledAt}`);

				setSystemTime(new Date("2026-11-07T10:52:00Z"));
				await new Promise((resolve) => setTimeout(resolve, 200));

				assert.deepEqual(
					host.messages,
					[
						{
							customType: "pi-simple-team-reminder",
							content: `Scheduled wake ${slug}: it's Nov 7, 2026, 12:52pm GMT+2 now.\n\n${message}`,
							display: false,
							options: { deliverAs: "followUp", triggerTurn: true },
						},
					],
					"Expected one custom follow-up message that names the armed slug, states the time at wake rather than the scheduled time, and carries the custom message.",
				);
			} finally {
				await host.shutdown();
			}
		});
	});

	test("accepts only a positive delay within the single-timer range", async () => {
		const host = new ExtensionHost();
		const schema = host.tools.get("schedule_wake")?.parameters;
		assert.ok(schema, "Expected managers to receive the schedule_wake schema.");

		assert.equal(Value.Check(schema, { delayMinutes: 30, message: "Check the team." }), true, "Expected a normal future delay to pass validation.");
		assert.equal(Value.Check(schema, { delayMinutes: 0, message: "Check the team." }), false, "Expected a zero delay to fail validation.");
		assert.equal(Value.Check(schema, { delayMinutes: 35_792, message: "Check the team." }), false, "Expected a delay beyond the runtime timer range to fail validation.");
		assert.equal(Value.Check(schema, { delayMinutes: 30, message: "" }), false, "Expected an empty wake-up message to fail validation.");
		assert.equal(Value.Check(schema, { at: "2026-12-08 12:00", message: "Check the team." }), true, "Expected an at call without delayMinutes to pass validation.");

		await host.shutdown();
	});

	test("an old saved delayMinutes call still renders its delay", async () => {
		const host = new ExtensionHost();
		try {
			const args = { delayMinutes: 30, message: "Check the team." };
			const error = { content: [{ type: "text", text: "Failed." }] };
			assert.deepEqual(host.renderResult("schedule_wake", error, args, { plain: true, isError: true }), ["● Schedule Wake in 30 minutes · ~4 tokens · Failed."]);
			const call = host.tools.get("schedule_wake")!.renderCall!(args, { bold: (text) => text, fg: (_token, text) => text }, { executionStarted: true, isPartial: true }).render(300);
			assert.deepEqual(call, ["● Schedule Wake in 30 minutes · ~4 tokens"]);
		} finally {
			await host.shutdown();
		}
	});

	test("renders a compact reminder instead of raw result JSON", async () => {
		const host = new ExtensionHost();
		const args = { delayMinutes: 30, message: "Check whether the team needs help." };

		try {
			const tool = host.tools.get("schedule_wake");
			assert.equal(tool?.renderShell, "self", "Expected schedule_wake to replace Pi's default tool shell.");
			assert.equal(typeof tool?.renderCall, "function", "Expected schedule_wake to render its pending call.");
			// Armed at 23:45 UTC, so the due time falls after midnight: a row that is not live always carries its date.
			let lines: string[] = [];
			await atLocalTime("UTC", "2026-11-07T23:45:00Z", async () => {
				lines = host.renderResult("schedule_wake", await host.executeResult("schedule_wake", args), args);
			});
			const output = lines.join("\n");

			assert.equal(lines.length, 2, `Expected one stat line and one message line. Got: ${output}`);
			assert.match(lines[0]!, /Schedule Wake/, `Expected the tool label in the stat line. Got: ${lines[0]}`);
			assert.match(lines[0]!, /for Nov 8, 12:15am/, `Expected the dated due time in the stat line. Got: ${lines[0]}`);
			assert.match(lines[0]!, /~9 tokens/, `Expected the estimated message size in the stat line. Got: ${lines[0]}`);
			assert.match(lines[1]!, /▌/, `Expected the reminder message behind the shared quote bar. Got: ${lines[1]}`);
			assert.match(lines[1]!, new RegExp(args.message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `Expected the custom reminder message in the body. Got: ${lines[1]}`);
			assert.doesNotMatch(output, /scheduledAt|"message"|[{}]/, `Expected no raw result JSON. Got: ${output}`);
		} finally {
			await host.shutdown();
		}
	});

	test("cancels a pending reminder when its session shuts down", async () => {
		const host = new ExtensionHost();

		await host.execute("schedule_wake", {
			delayMinutes: 0.002,
			message: "This message must not reach a replacement session.",
		});
		await host.shutdown();
		await new Promise((resolve) => setTimeout(resolve, 200));

		assert.equal(host.messages.length, 0, "Expected session shutdown to cancel pending reminders.");
	});
});

describe("schedule_wake at", () => {
	/** Gilad's Dec 7 case: at 4:48pm on Monday he asks for tomorrow at noon. */
	const MONDAY_AFTERNOON = "2026-12-07T14:48:00Z";
	const armText = async (host: ExtensionHost, params: JsonRecord): Promise<{ text: string; details: JsonRecord }> => {
		const result = await host.executeResult("schedule_wake", { message: "Check the team.", ...params });
		const match = /^Scheduled wake [a-z]+-[a-z]+: (.*)$/s.exec(result.content[0]!.text);
		assert.ok(match, `Expected "Scheduled wake <slug-slug>: ...". Got: ${result.content[0]!.text}`);
		return { text: match[1]!, details: result.details! };
	};
	const withHost = (timeZone: string, now: string, body: (host: ExtensionHost) => Promise<void>) => atLocalTime(timeZone, now, async () => {
		const host = new ExtensionHost();
		try {
			await body(host);
		} finally {
			await host.shutdown();
		}
	});

	test.each(["2026-12-08 12:00", "2026-12-08T12:00", "2026-12-08 12:00:00"])("a local time %s wakes at that wall time, with the reply delayMinutes gives", async (at) => {
		await withHost("Asia/Jerusalem", MONDAY_AFTERNOON, async (host) => {
			const { text, details } = await armText(host, { at });
			assert.equal(text, "It's Mon, Dec 7, 2026, 4:48pm GMT+2 now. This session will wake in 69120 seconds (19h and 12m) at Tue, Dec 8, 2026, 12:00pm GMT+2.");
			assert.equal(details.scheduledAt, "2026-12-08T10:00:00.000Z");
			const byDelay = await armText(host, { delayMinutes: 1152 });
			assert.equal(byDelay.text, text, "Expected one reply sentence for both inputs.");
			assert.deepEqual(host.session.entries.map((entry) => entry.data.wakeAt), ["2026-12-08T10:00:00.000Z", "2026-12-08T10:00:00.000Z"]);
		});
	});

	test.each([
		{ at: "2026-12-09T10:00+01:00", wakes: "Wed, Dec 9, 2026, 11:00am GMT+2", scheduledAt: "2026-12-09T09:00:00.000Z" },
		{ at: "2026-12-09T10:00:30-05:00", wakes: "Wed, Dec 9, 2026, 5:00pm GMT+2", scheduledAt: "2026-12-09T15:00:30.000Z" },
		{ at: "2026-12-09T10:00Z", wakes: "Wed, Dec 9, 2026, 12:00pm GMT+2", scheduledAt: "2026-12-09T10:00:00.000Z" },
	])("an ISO time with an offset, $at, wakes at that instant", async ({ at, wakes, scheduledAt }) => {
		await withHost("Asia/Jerusalem", MONDAY_AFTERNOON, async (host) => {
			const { text, details } = await armText(host, { at });
			assert.ok(text.endsWith(` at ${wakes}.`), `Expected the wake time ${wakes}. Got: ${text}`);
			assert.equal(details.scheduledAt, scheduledAt);
		});
	});

	const rejects = async (host: ExtensionHost, params: JsonRecord, error: RegExp) => {
		await assert.rejects(host.executeResult("schedule_wake", { message: "Check the team.", ...params }), error, `Expected ${JSON.stringify(params)} to fail.`);
		assert.deepEqual(host.session.entries, [], "A rejected call must not record a wake.");
	};

	test.each([{}, { at: "2026-12-08 12:00", delayMinutes: 30 }])("exactly one of at or delayMinutes: %j fails", async (params) => {
		await withHost("Asia/Jerusalem", MONDAY_AFTERNOON, async (host) => {
			await rejects(host, params, /^Error: Pass exactly one of at \(a date-time\) or delayMinutes \(minutes from now\) to schedule_wake\. No wake was scheduled\.$/);
		});
	});

	test.each(["tomorrow 12:00", "2026-12-08", "2026-12-08 9:00", "2026-12-08 12:00 +01:00", "2026-12-08T12:00+0100", "12/08/2026 12:00", ""])("a malformed at %j fails with an example", async (at) => {
		await withHost("Asia/Jerusalem", MONDAY_AFTERNOON, async (host) => {
			await rejects(host, { at }, /^Error: at must be a local date-time like "2026-12-08 12:00", or an ISO time with an offset like "2026-12-09T10:00\+01:00"\. Got ".*"\. No wake was scheduled\.$/);
		});
	});

	test.each(["2026-12-08T12:00+24:00", "2026-12-08T12:00-24:00", "2026-12-08T12:00+23:60", "2026-12-08T12:00+01:60", "2026-12-08T12:00+99:99"])("an out-of-range offset, %s, fails with the format error and leaves no wake behind", async (at) => {
		await withHost("Asia/Jerusalem", MONDAY_AFTERNOON, async (host) => {
			await rejects(host, { at }, /^Error: at must be a local date-time like "2026-12-08 12:00", or an ISO time with an offset like "2026-12-09T10:00\+01:00"\. Got ".*"\. No wake was scheduled\.$/);
			assert.deepEqual((await host.execute<{ reminders: unknown[] }>("list_wakes", {})).reminders, [], "Expected list_wakes to work and show no wake.");
		});
	});

	test.each(["2026-02-30 12:00", "2026-12-08 24:00", "2026-13-01 12:00", "2026-12-08T12:60+01:00"])("a date or time that is not on the calendar, %s, fails", async (at) => {
		await withHost("Asia/Jerusalem", MONDAY_AFTERNOON, async (host) => {
			await rejects(host, { at }, new RegExp(`^Error: at "${at.replace(/\+/g, "\\+")}" is not a real date and time\\. No wake was scheduled\\.$`));
		});
	});

	test.each(["2026-12-07 16:00", "2026-12-07 16:48", "2026-12-07T14:48Z", "2025-12-08 12:00"])("a time that is not in the future, %s, fails instead of firing now", async (at) => {
		await withHost("Asia/Jerusalem", MONDAY_AFTERNOON, async (host) => {
			await rejects(host, { at }, /, which is not in the future: it's Mon, Dec 7, 2026, 4:48pm GMT\+2 now\. No wake was scheduled\.$/);
		});
	});

	test("at accepts up to 35,791 minutes ahead, the delayMinutes ceiling, and no further", async () => {
		await withHost("Asia/Jerusalem", MONDAY_AFTERNOON, async (host) => {
			assert.match((await armText(host, { at: "2027-01-01 13:19" })).text, /will wake in 2147460 seconds \(596h and 31m\) at Fri, Jan 1, 2027, 1:19pm GMT\+2\.$/);
			host.session.entries.length = 0;
			await rejects(host, { at: "2027-01-01 13:20" }, /^Error: at "2027-01-01 13:20" is Fri, Jan 1, 2027, 1:20pm GMT\+2, more than 35791 minutes \(about 24\.8 days\) from now, the longest a wake can wait\. No wake was scheduled\.$/);
		});
	});

	test.each(["America/New_York", "Europe/Berlin"])("a local time the clocks skip in %s fails, naming why", async (timeZone) => {
		const skipped = timeZone === "America/New_York" ? "2026-03-08 02:30" : "2026-03-29 02:30";
		await withHost(timeZone, "2026-03-01T12:00:00Z", async (host) => {
			await rejects(host, { at: skipped }, new RegExp(`^Error: at "${skipped}" does not exist in ${timeZone}: the clocks jump forward past it\\. No wake was scheduled\\.$`));
		});
	});

	test.each([
		{ timeZone: "America/New_York", at: "2026-11-01 01:30", first: "2026-11-01T01:30-04:00", second: "2026-11-01T01:30-05:00", now: "2026-10-20T12:00:00Z" },
		{ timeZone: "Europe/Berlin", at: "2026-10-25T02:30", first: "2026-10-25T02:30+02:00", second: "2026-10-25T02:30+01:00", now: "2026-10-20T12:00:00Z" },
	])("a local time that happens twice in $timeZone fails, offering both offsets, and each offset arms", async ({ timeZone, at, first, second, now }) => {
		await withHost(timeZone, now, async (host) => {
			await rejects(host, { at }, new RegExp(`^Error: at "${at}" happens twice in ${timeZone}: the clocks go back over it\\. Pass "${first.replace(/\+/g, "\\+")}" for the first or "${second.replace(/\+/g, "\\+")}" for the second\\. No wake was scheduled\\.$`));
			const [early, late] = [await armText(host, { at: first }), await armText(host, { at: second })];
			assert.equal(Date.parse(late.details.scheduledAt as string) - Date.parse(early.details.scheduledAt as string), 3_600_000, "Expected the two offsets an hour apart.");
		});
	});

	test("a local time near a clock change but not on it resolves to its own offset", async () => {
		await withHost("America/New_York", "2026-03-07T12:00:00Z", async (host) => {
			assert.equal((await armText(host, { at: "2026-03-08 01:59" })).details.scheduledAt, "2026-03-08T06:59:00.000Z");
			assert.equal((await armText(host, { at: "2026-03-08 03:00" })).details.scheduledAt, "2026-03-08T07:00:00.000Z");
		});
	});

	test("an at call renders its time, pending and failed", async () => {
		await withHost("Asia/Jerusalem", MONDAY_AFTERNOON, async (host) => {
			const args = { at: "2026-12-08 12:00", message: "Check the team." };
			const call = host.tools.get("schedule_wake")!.renderCall!(args, { bold: (text) => text, fg: (_token, text) => text }, { executionStarted: true, isPartial: true }).render(300);
			assert.deepEqual(call, ["● Schedule Wake at 2026-12-08 12:00 · ~4 tokens"]);
			const failed = { ...args, at: "2026-12-07 16:00" };
			const error = await host.executeResult("schedule_wake", failed).then(() => undefined, (failure: Error) => failure);
			assert.ok(error, "Expected a past at to fail.");
			const lines = host.renderResult("schedule_wake", { content: [{ type: "text", text: error.message }] }, failed, { plain: true, isError: true, width: 400 });
			assert.deepEqual(lines, [`● Schedule Wake at 2026-12-07 16:00 · ~4 tokens · ${error.message}`]);
			const armed = host.renderResult("schedule_wake", await host.executeResult("schedule_wake", args), args, { plain: true });
			assert.match(armed[0]!, /Schedule Wake for Dec 8, 12:00pm/, "Expected the armed row to show its due time, as a delayMinutes row does.");
		});
	});
});

describe("reminder names", () => {
	const schedule = (host: ExtensionHost, delayMinutes = 30) => host.execute<{ slug: string }>("schedule_wake", { delayMinutes, message: "Check back." });

	test("does not reuse delivered or cancelled names", async () => {
		const host = new ExtensionHost();
		const random = spyOn(crypto, "randomInt").mockImplementation(() => 0);
		try {
			const delivered = await schedule(host, 0.001);
			await Bun.sleep(150);
			assert.equal(host.session.entries.at(-1)?.data.state, "delivered");
			random.mockImplementation(() => 1);
			const cancelled = await schedule(host);
			await host.execute("cancel_wakes", { reminders: [cancelled.slug] });
			assert.equal(host.session.entries.at(-1)?.data.state, "cancelled");
			random.mockImplementation(() => 0);
			const afterDelivery = await schedule(host);
			random.mockImplementation(() => 1);
			const afterCancellation = await schedule(host);
			const names = [delivered.slug, cancelled.slug, afterDelivery.slug, afterCancellation.slug];
			assert.equal(new Set(names).size, 4, `One name per reminder, including terminal reminders: ${names.join(", ")}`);
		} finally {
			random.mockRestore();
			await host.shutdown();
		}
	});

	test("restoring a session reserves its historical names", async () => {
		const original = new ExtensionHost();
		const random = spyOn(crypto, "randomInt").mockImplementation(() => 0);
		let restored: ExtensionHost | undefined;
		try {
			const old = await schedule(original);
			await original.execute("cancel_wakes", { reminders: [old.slug] });
			await original.shutdown();
			restored = new ExtensionHost(undefined, [], original.session);
			const next = await schedule(restored);
			assert.notEqual(next.slug, old.slug, "A restored terminal name must remain reserved");
			const result = await restored.execute("cancel_wakes", { reminders: [old.slug, next.slug] });
			assert.deepEqual((result.results as JsonRecord[]).map(({ id, result }) => [id, result]), [["reminder-1", "cancelled"], ["reminder-2", "cancelled"]]);
		} finally {
			random.mockRestore();
			await original.shutdown();
			await restored?.shutdown();
		}
	});

	test("uses the last bare name, then finds unused numbered names", async () => {
		const adjectives = "amber brisk calm clever dusty eager fuzzy gentle golden hollow jolly lively mellow misty nimble plucky quiet rapid rusty silver steady sunny swift witty".split(" ");
		const nouns = "badger beacon cedar comet falcon fern harbor heron lantern maple meadow otter pebble pine quail raven river robin sparrow spruce thistle tulip walrus willow".split(" ");
		const names = adjectives.flatMap((adjective) => nouns.map((noun) => `${adjective}-${noun}`));
		assert.equal(names.length, 576);
		const session: RecordedSession = { id: "exhausted", entries: names.slice(0, -1).map((slug, index) => ({
			type: "custom", customType: "pi-simple-team-reminder",
			data: { sessionId: "exhausted", id: `reminder-${index + 1}`, slug, message: "Already used.", armedAt: "2026-11-07T08:00:00.000Z", wakeAt: "2026-11-07T09:00:00.000Z", state: "delivered" },
		})) };
		const host = new ExtensionHost(undefined, [], session);
		const random = spyOn(crypto, "randomInt").mockImplementation(() => 0);
		try {
			assert.equal((await schedule(host)).slug, "witty-willow", "No suffix may appear while a bare name is unused");
			assert.equal((await schedule(host)).slug, "amber-badger-2");
			await host.execute("cancel_wakes", { reminders: ["amber-badger-2"] });
			assert.equal((await schedule(host)).slug, "amber-badger-3", "Cancellation must not free a numbered name");
		} finally {
			random.mockRestore();
			await host.shutdown();
		}
	});
});

describe("list_wakes and cancel_wakes", () => {
	const arm = async (host: ExtensionHost, delayMinutes: number, message: string): Promise<string> => {
		const armed = await host.executeResult("schedule_wake", { delayMinutes, message });
		return /^Scheduled wake ([a-z]+-[a-z]+):/.exec(armed.content[0]!.text)![1]!;
	};
	const payload = async (host: ExtensionHost, tool: string, params: Record<string, unknown> = {}) => JSON.parse((await host.executeResult(tool, params)).content[0]!.text);

	test("list_wakes shows each pending reminder's ID, slug, and absolute and relative times, and drops delivered ones", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-07T08:47:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const later = await arm(host, 30, "Check the team.");
				await arm(host, 0.002, "Soon.");
				await new Promise((resolve) => setTimeout(resolve, 200));
				assert.deepEqual(await payload(host, "list_wakes"), {
					now: "Nov 7, 2026, 10:47am GMT+2",
					reminders: [{ id: "reminder-1", slug: later, armedAt: "Nov 7, 2026, 10:47am GMT+2 (0s ago)", wakeAt: "Nov 7, 2026, 11:17am GMT+2 (in 30m)" }],
				});
			} finally {
				await host.shutdown();
			}
		});
	});

	test("cancels only named reminders or all: true, and reports cancelled, delivered and unknown", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-07T08:47:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const first = await arm(host, 30, "First.");
				const second = await arm(host, 45, "Second.");
				const delivered = await arm(host, 0.002, "Delivered.");
				const short = await arm(host, 0.003, "Cancelled before it fires.");
				await host.executeResult("cancel_wakes", { reminders: [short] });
				await new Promise((resolve) => setTimeout(resolve, 300));
				assert.deepEqual(host.messages.map((message) => message.content.split("\n\n").at(-1)), ["Delivered."], "A cancelled reminder never fires.");
				for (const params of [{}, { all: false }, { reminders: [first], all: true }]) {
					await assert.rejects(host.executeResult("cancel_wakes", params), /Nothing was cancelled/, `Expected ${JSON.stringify(params)} to cancel nothing.`);
				}
				assert.equal((await payload(host, "list_wakes")).reminders.length, 2, "A call without a list or all: true must not cancel everything.");
				assert.deepEqual((await payload(host, "cancel_wakes", { reminders: [first, "reminder-3", "no-such"] })).results, [
					{ reminder: first, id: "reminder-1", slug: first, result: "cancelled", message: "First.", wakeAt: "Nov 7, 2026, 11:17am GMT+2" },
					{ reminder: "reminder-3", id: "reminder-3", slug: delivered, result: "delivered" },
					{ reminder: "no-such", result: "unknown" },
				]);
				assert.deepEqual((await payload(host, "cancel_wakes", { all: true })).results, [
					{ id: "reminder-2", slug: second, result: "cancelled", message: "Second.", wakeAt: "Nov 7, 2026, 11:32am GMT+2" },
				]);
				assert.deepEqual((await payload(host, "list_wakes")).reminders, []);
			} finally {
				await host.shutdown();
			}
		});
	});
});

describe("reminder renderers", () => {
	const arm = async (host: ExtensionHost, delayMinutes: number, message: string): Promise<string> => {
		const armed = await host.executeResult("schedule_wake", { delayMinutes, message });
		return /^Scheduled wake ([a-z]+-[a-z]+):/.exec(armed.content[0]!.text)![1]!;
	};
	/** The approved #58 scenario: at 6:30pm GMT+2 on Nov 27, one reminder wakes at 6:45pm, one at Nov 28 9:00am, and one was already delivered. */
	const approvedScenario = async (host: ExtensionHost): Promise<{ today: string; tomorrow: string; delivered: string }> => {
		setSystemTime(new Date("2026-11-27T16:05:00Z"));
		const today = await arm(host, 40, "Check the checkout retry.");
		setSystemTime(new Date("2026-11-27T16:10:00Z"));
		const tomorrow = await arm(host, 890, "Re-run the webhook signature tests after the fixer pushes.");
		const delivered = await arm(host, 0.002, "Delivered.");
		await new Promise((resolve) => setTimeout(resolve, 200));
		setSystemTime(new Date("2026-11-27T16:30:00Z"));
		return { today, tomorrow, delivered };
	};
	const columnOf = (line: string, text: string): number => {
		const column = line.indexOf(text);
		assert.notEqual(column, -1, `Expected ${JSON.stringify(text)} in ${JSON.stringify(line)}.`);
		return column;
	};

	test("list_wakes renders one aligned row per pending reminder instead of raw JSON", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-27T16:00:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const { today, tomorrow } = await approvedScenario(host);
				const lines = host.renderResult("list_wakes", await host.executeResult("list_wakes", {}), {}, { plain: true, width: 130 });
				const output = lines.join("\n");

				assert.equal(lines.length, 3, `Expected a header and two rows. Got:\n${output}`);
				assert.equal(lines[0], "● List Wakes · 2 pending · now 6:30pm GMT+2");
				assert.match(lines[1]!, new RegExp(`^  │ ${today} +reminder-1  wakes 6:45pm +in 15m +armed 6:05pm, 25m ago$`), "A reminder due today shows its time without a date.");
				assert.match(lines[2]!, new RegExp(`^  │ ${tomorrow} +reminder-2  wakes Nov 28, 9:00am +in 14h and 30m +armed 6:10pm, 20m ago$`), "A reminder due another day shows its date.");
				for (const column of ["reminder-", "wakes ", "in 1"]) {
					assert.equal(columnOf(lines[1]!, column), columnOf(lines[2]!, column), `Expected the ${JSON.stringify(column)} column aligned:\n${output}`);
				}
				assert.equal(lines[1]!.length, lines[2]!.length, `Expected the armed column right-aligned:\n${output}`);
				assert.doesNotMatch(output, /[{}"]/, `Expected no raw result JSON:\n${output}`);
			} finally {
				await host.shutdown();
			}
		});
	});

	test("cancel_wakes renders each outcome with its count, and quotes a cancelled reminder's message", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-27T16:00:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const { tomorrow, delivered } = await approvedScenario(host);
				const args = { reminders: [tomorrow, delivered, "reminder-9"] };
				const result = await host.executeResult("cancel_wakes", args);
				const lines = host.renderResult("cancel_wakes", result, args, { plain: true, width: 130 });
				const output = lines.join("\n");

				assert.equal(lines.length, 5, `Expected a header, three outcome rows and one quoted message. Got:\n${output}`);
				assert.equal(lines[0], "● Cancel Wakes · 3 requested · 1 cancelled · 1 delivered · 1 unknown");
				assert.match(lines[1]!, new RegExp(`^  │ cancelled  ${tomorrow} +reminder-2  was due Nov 28, 9:00am$`));
				assert.equal(lines[2], "  │   ▌ Re-run the webhook signature tests after the fixer pushes.");
				assert.match(lines[3]!, new RegExp(`^  │ delivered  ${delivered} +reminder-3  already delivered, nothing to cancel$`));
				assert.match(lines[4]!, /^  │ unknown    reminder-9 +no wake with this ID or slug$/);
				assert.equal(columnOf(lines[1]!, "reminder-2"), columnOf(lines[3]!, "reminder-3"), `Expected the ID column aligned:\n${output}`);
				assert.equal(columnOf(lines[1]!, "was due"), columnOf(lines[4]!, "no wake"), `Expected the note column aligned:\n${output}`);

				const tagged = host.renderResult("cancel_wakes", result, args);
				assert.match(tagged[0]!, /«success:1 cancelled».*«muted:1 delivered».*«warning:1 unknown»/, "Each outcome count carries its outcome's color.");
				assert.match(tagged[4]!, /«warning:reminder-9 *»/, "An unknown identifier is marked as a warning.");
			} finally {
				await host.shutdown();
			}
		});
	});

	test("cancel_wakes draws each wake_when check outcome with its cause or note, and quotes its command", async () => {
		const host = new ExtensionHost();
		try {
			const check = (slug: string, id: string, result: string, extra: JsonRecord = {}) => ({ id, slug, command: `bash ${slug}.sh`, timeoutMinutes: 30, result, ...extra });
			const details = {
				results: [
					check("amber-heron", "check-1a2b3c4d", "stopped", { outcome: { checkId: "check-1a2b3c4d", cause: "cancel" } }),
					check("brisk-otter", "check-2b3c4d5e", "stop-requested"),
					check("calm-raven", "check-3c4d5e6f", "already-ended"),
					check("dusty-fern", "check-4d5e6f70", "supervisor-gone"),
				],
				checkOutcomes: ["check-1a2b3c4d:outcome"],
			};
			const result = { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
			const args = { all: true };
			assert.deepEqual(host.renderResult("cancel_wakes", result, args, { plain: true, width: 130 }), [
				"● Cancel Wakes · all pending · 1 stopped · 1 stop-requested · 1 already-ended · 1 supervisor-gone",
				"  │ stopped          amber-heron  check-1a2b3c4d  cause cancel",
				"  │   ▌ bash amber-heron.sh",
				"  │ stop-requested   brisk-otter  check-2b3c4d5e  still running, its outcome will wake you",
				"  │   ▌ bash brisk-otter.sh",
				"  │ already-ended    calm-raven   check-3c4d5e6f  already ended, nothing to stop",
				"  │   ▌ bash calm-raven.sh",
				"  │ supervisor-gone  dusty-fern   check-4d5e6f70  its supervisor exited without a result",
				"  │   ▌ bash dusty-fern.sh",
			]);
			const tagged = host.renderResult("cancel_wakes", result, args);
			assert.match(tagged[0]!, /«success:1 stopped».*«warning:1 stop-requested».*«muted:1 already-ended».*«warning:1 supervisor-gone»/, "Each check outcome count carries its outcome's color.");
			assert.doesNotMatch(tagged.join("\n"), /«undefined:/, "Every check outcome has a theme token.");
		} finally {
			await host.shutdown();
		}
	});

	test("list_wakes draws each wake_when check after the wakes, with its state, deadline, wakes and last heartbeat, and counts checks in the header", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-12-08T15:12:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const details = {
					now: "Dec 8, 2026, 5:12pm GMT+2",
					reminders: [{ id: "reminder-1", slug: "calm-otter", armedAt: "Dec 8, 2026, 5:10pm GMT+2 (2m ago)", wakeAt: "Dec 8, 2026, 5:35pm GMT+2 (in 23m)" }],
					checks: [
						{ id: "check-1a2b3c4d", slug: "amber-heron", command: "bash ci.sh", state: "running", armed: true, deadline: "2026-12-08T15:40:02.000Z", lastHeartbeat: "2026-12-08T15:11:58.000Z", wakes: [] },
						{ id: "check-2b3c4d5e", slug: "brisk-otter", command: "bash deploy.sh", state: "result", armed: true, deadline: "2026-12-07T10:00:00.000Z", lastHeartbeat: "2026-12-07T09:00:00.000Z", wakes: [{ kind: "outcome", status: "seen" }] },
						{ id: "check-3c4d5e6f", slug: "dusty-fern", command: "bash lost.sh", state: "lost", armed: false, lastHeartbeat: null, wakes: [{ kind: "outcome", status: "requested" }, { kind: "survivor", status: "unknown" }] },
					],
				};
				const result = { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
				const lines = host.renderResult("list_wakes", result, {}, { plain: true, width: 130 });
				const output = lines.join("\n");
				assert.equal(lines.length, 5, output);
				assert.equal(lines[0], "● List Wakes · 1 pending · 1 check running · 1 check ended · 1 check lost · now 5:12pm GMT+2");
				assert.match(lines[1]!, /^  │ calm-otter   reminder-1      wakes 5:35pm  in 23m +armed 5:10pm, 2m ago$/);
				assert.match(lines[2]!, /^  │ amber-heron  check-1a2b3c4d  running  until 5:40pm +heartbeat 5:11pm$/, "A running check shows its deadline and last heartbeat.");
				assert.match(lines[3]!, /^  │ brisk-otter  check-2b3c4d5e  ended    outcome seen +heartbeat Dec 7, 11:00am$/, "An ended check shows whether Pi saw its wake, and dates another day's heartbeat.");
				assert.match(lines[4]!, /^  │ dusty-fern   check-3c4d5e6f  lost     outcome requested, survivor unknown +no heartbeat$/);
				assert.equal(new Set(lines.slice(1).map((line) => line.length)).size, 1, `Expected the right column right-aligned:\n${output}`);
				const tagged = host.renderResult("list_wakes", result, {});
				assert.match(tagged[0]!, /«success:1 check running».*«muted:1 check ended».*«warning:1 check lost»/);
				assert.match(tagged[3]!, /«muted:ended  ».*«success:outcome seen»/);
				assert.match(tagged[4]!, /«warning:lost   ».*«muted:outcome requested».*«warning:survivor unknown»/);

				const narrow = host.renderResult("list_wakes", result, {}, { plain: true, width: 80 });
				assert.match(narrow[2]!, /^  │ amber-heron  check-1a2b3c4d  running  until 5:40pm$/, `A narrow list drops the heartbeat column before any check fact:\n${narrow.join("\n")}`);

				const checksOnly = { ...details, reminders: [] };
				const only = host.renderResult("list_wakes", { content: result.content, details: checksOnly }, {}, { plain: true, width: 130 });
				assert.equal(only[0], "● List Wakes · 0 pending · 1 check running · 1 check ended · 1 check lost · now 5:12pm GMT+2");
				assert.equal(only.length, 4, `Checks without wakes draw no "no pending wakes" row:\n${only.join("\n")}`);
			} finally {
				await host.shutdown();
			}
		});
	});

	test("empty results say so, and all: true counts what it cancelled", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-27T16:00:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const { today, tomorrow } = await approvedScenario(host);
				const all = { all: true };
				const cancelled = host.renderResult("cancel_wakes", await host.executeResult("cancel_wakes", all), all, { plain: true, width: 130 });
				assert.equal(cancelled[0], "● Cancel Wakes · all pending · 2 cancelled");
				assert.match(cancelled[1]!, new RegExp(`^  │ cancelled  ${today} +reminder-1  was due Nov 27, 6:45pm$`));
				assert.match(cancelled[3]!, new RegExp(`^  │ cancelled  ${tomorrow} +reminder-2  was due Nov 28, 9:00am$`));
				assert.equal(cancelled[4], "  │   ▌ Re-run the webhook signature tests after the fixer pushes.", "The last row's quote hangs behind the same rule.");

				const nothing = host.renderResult("cancel_wakes", await host.executeResult("cancel_wakes", all), all, { plain: true });
				assert.deepEqual(nothing, ["● Cancel Wakes · all pending", "  │ nothing to cancel"]);
				const empty = host.renderResult("list_wakes", await host.executeResult("list_wakes", {}), {}, { plain: true });
				assert.deepEqual(empty, ["● List Wakes · 0 pending · now 6:30pm GMT+2", "  │ no pending wakes"]);
			} finally {
				await host.shutdown();
			}
		});
	});

	test("a failed cancel shows the error beside the call instead of a result", async () => {
		const host = new ExtensionHost();
		try {
			const args = { reminders: ["reminder-1"], all: true };
			const error = await host.executeResult("cancel_wakes", args).then(() => undefined, (failure: Error) => failure);
			assert.ok(error, "Expected reminders together with all: true to fail.");
			const lines = host.renderResult("cancel_wakes", { content: [{ type: "text", text: error.message }] }, args, { plain: true, isError: true });
			assert.deepEqual(lines, [`● Cancel Wakes · 1 requested · ${error.message}`]);
		} finally {
			await host.shutdown();
		}
	});

	test("a narrow list drops the armed column before it clips any wake time, collapsed and expanded", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-27T16:00:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const { today, tomorrow } = await approvedScenario(host);
				const result = await host.executeResult("list_wakes", {});
				for (const expanded of [false, true]) {
					for (const width of [72, 85]) {
						const lines = host.renderResult("list_wakes", result, {}, { plain: true, width, expanded });
						const output = lines.join("\n");
						assert.match(lines[1]!, new RegExp(`^  │ ${today} +reminder-1  wakes 6:45pm +in 15m$`), `Expected the full wake facts without the armed time at ${width} columns (expanded: ${expanded}):\n${output}`);
						assert.match(lines[2]!, new RegExp(`^  │ ${tomorrow} +reminder-2  wakes Nov 28, 9:00am  in 14h and 30m$`), `Expected the full wake facts without the armed time at ${width} columns (expanded: ${expanded}):\n${output}`);
					}
				}
			} finally {
				await host.shutdown();
			}
		});
	});

	test("collapsed rows clip to a narrow width and preview a long message; expanded rows wrap all of it", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-27T16:00:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const message = ["Line one of the plan.", "Line two.", "Line three.", "Line four.", "Line five ends here."].join("\n");
				const slug = await arm(host, 30, message);
				await arm(host, 60, "Second.");
				const list = await host.executeResult("list_wakes", {});
				const args = { reminders: [slug] };
				const cancel = await host.executeResult("cancel_wakes", args);
				const width = 28;
				for (const expanded of [false, true]) {
					for (const [tool, result, toolArgs] of [["list_wakes", list, {}], ["cancel_wakes", cancel, args]] as const) {
						for (const line of host.renderResult(tool, result, toolArgs, { plain: true, width, expanded })) {
							assert.ok(visibleLength(line) <= width, `Expected ${tool} (expanded: ${expanded}) to fit ${width} columns. Got ${visibleLength(line)}: ${JSON.stringify(line)}`);
						}
					}
				}
				const collapsed = host.renderResult("cancel_wakes", cancel, args, { plain: true }).join("\n");
				assert.match(collapsed, /▌ Line three\.\n.*▌ … 2 more lines · ctrl\+o to expand$/, `Expected a three-line preview and an expand hint:\n${collapsed}`);
				const expanded = host.renderResult("cancel_wakes", cancel, args, { plain: true, width, expanded: true }).join("\n");
				for (const word of ["Line one of", "Line five ends"]) assert.ok(expanded.includes(word), `Expected the expanded message to keep ${JSON.stringify(word)}:\n${expanded}`);
			} finally {
				await host.shutdown();
			}
		});
	});
});

describe("durable reminders", () => {
	const arm = async (host: ExtensionHost, delayMinutes: number, message: string): Promise<string> => {
		const armed = await host.executeResult("schedule_wake", { delayMinutes, message });
		return /^Scheduled wake ([a-z]+-[a-z]+):/.exec(armed.content[0]!.text)![1]!;
	};
	const payload = async (host: ExtensionHost, tool: string, params: Record<string, unknown> = {}) => JSON.parse((await host.executeResult(tool, params)).content[0]!.text);
	/** Stops one Pi process of the session and starts the next on the same session record, as a /reload or restart does. */
	const restart = async (host: ExtensionHost): Promise<ExtensionHost> => {
		await host.shutdown();
		return new ExtensionHost(undefined, [], host.session);
	};
	const settle = (milliseconds = 50) => new Promise((resolve) => setTimeout(resolve, milliseconds));

	test("arming records the reminder in the session with its due time and message", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-07T08:47:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const slug = await arm(host, 30, "Check the team.");
				assert.deepEqual(host.session.entries, [{
					type: "custom",
					customType: "pi-simple-team-reminder",
					data: { sessionId: "session-1", id: "reminder-1", slug, message: "Check the team.", armedAt: "2026-11-07T08:47:00.000Z", wakeAt: "2026-11-07T09:17:00.000Z", state: "pending" },
				}]);
			} finally {
				await host.shutdown();
			}
		});
	});

	test("session_start re-arms pending reminders, and list_wakes and cancel_wakes read them", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-07T08:47:00Z", async () => {
			let host = new ExtensionHost();
			try {
				const kept = await arm(host, 30, "Kept.");
				const cancelled = await arm(host, 45, "Cancelled.");
				const soon = await arm(host, 0.002, "Fires after the restart.");
				await host.executeResult("cancel_wakes", { reminders: [cancelled] });
				host = await restart(host);
				assert.deepEqual((await payload(host, "list_wakes")).reminders.map((reminder: JsonRecord) => [reminder.id, reminder.slug, reminder.wakeAt]), [
					["reminder-3", soon, "Nov 7, 2026, 10:47am GMT+2 (in 0s)"],
					["reminder-1", kept, "Nov 7, 2026, 11:17am GMT+2 (in 30m)"],
				]);
				await settle(300);
				assert.deepEqual(host.messages.map((message) => message.content), [`Scheduled wake ${soon}: it's Nov 7, 2026, 10:47am GMT+2 now.\n\nFires after the restart.`], "A re-armed reminder that was not yet due fires on time and is not called late.");
				assert.match((await host.executeResult("schedule_wake", { delayMinutes: 5, message: "New." })).content[0]!.text, /^Scheduled wake/);
				assert.deepEqual((await payload(host, "cancel_wakes", { all: true })).results.map((result: JsonRecord) => [result.id, result.result]), [["reminder-1", "cancelled"], ["reminder-4", "cancelled"]], "IDs continue after the restored ones.");
			} finally {
				await host.shutdown();
			}
		});
	});

	test("a reminder that fell due while no process ran fires on start and says how late it is", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-07T08:47:00Z", async () => {
			let host = new ExtensionHost();
			try {
				const slug = await arm(host, 30, "Check the team.");
				await host.shutdown();
				setSystemTime(new Date("2026-11-07T10:52:00Z"));
				host = new ExtensionHost(undefined, [], host.session);
				await settle();
				assert.deepEqual(host.messages, [{
					customType: "pi-simple-team-reminder",
					content: `Scheduled wake ${slug}: it's Nov 7, 2026, 12:52pm GMT+2 now. It is 1h and 35m late: it was due at Nov 7, 2026, 11:17am GMT+2.\n\nCheck the team.`,
					display: false,
					options: { deliverAs: "followUp", triggerTurn: true },
				}]);
			} finally {
				await host.shutdown();
			}
		});
	});

	test("firing or cancelling marks the reminder done, so no later start delivers it again", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-07T08:47:00Z", async () => {
			let host = new ExtensionHost();
			try {
				await arm(host, 0.002, "Fired.");
				const cancelled = await arm(host, 30, "Cancelled.");
				await arm(host, 45, "Fired late.");
				await host.executeResult("cancel_wakes", { reminders: [cancelled] });
				await settle(300);
				assert.equal(host.messages.length, 1);
				await host.shutdown();
				setSystemTime(new Date("2026-11-07T10:52:00Z"));
				host = new ExtensionHost(undefined, [], host.session);
				await settle();
				assert.deepEqual(host.messages.map((message) => message.content!.split("\n\n").at(-1)), ["Fired late."], "Only the reminder that was still pending fires.");
				for (let start = 0; start < 2; start += 1) {
					host = await restart(host);
					await settle();
					assert.deepEqual(host.messages, [], "A delivered or cancelled reminder is never delivered again.");
					assert.deepEqual((await payload(host, "list_wakes")).reminders, []);
				}
				assert.deepEqual((await payload(host, "cancel_wakes", { reminders: ["reminder-1", "reminder-2", "reminder-3"] })).results.map((result: JsonRecord) => result.result), ["delivered", "cancelled", "delivered"]);
			} finally {
				await host.shutdown();
			}
		});
	});

	test("a second session_start on the same extension instance does not deliver a pending reminder twice", async () => {
		// Pi's RPC switch_session, fork, clone and new_session bind extensions twice, so session_start runs twice on one instance.
		const host = new ExtensionHost();
		try {
			await arm(host, 0.002, "Once.");
			for (const handler of host.sessionStartHandlers) await handler({ reason: "resume" }, host.context);
			await settle(300);
			assert.deepEqual(host.messages.map((message) => message.content!.split("\n\n").at(-1)), ["Once."]);
		} finally {
			await host.shutdown();
		}
	});

	test("a session forked from another does not re-arm the reminders it copied", async () => {
		const host = new ExtensionHost();
		try {
			await arm(host, 0.002, "Belongs to the original session.");
			await host.shutdown();
			const fork = new ExtensionHost(undefined, [], { id: "session-2", entries: [...host.session.entries] });
			try {
				await settle(300);
				assert.deepEqual(fork.messages, []);
				assert.deepEqual((await payload(fork, "list_wakes")).reminders, []);
			} finally {
				await fork.shutdown();
			}
		} finally {
			await host.shutdown();
		}
	});
});

describe("registration", () => {
	test("a plain Simple Team teammate gets all four wake tools", async () => {
		const saved = { child: process.env.PI_SIMPLE_TEAM_CHILD, manage: process.env.PI_SIMPLE_TEAM_CAN_MANAGE_OWN_TEAMS };
		process.env.PI_SIMPLE_TEAM_CHILD = "1";
		process.env.PI_SIMPLE_TEAM_CAN_MANAGE_OWN_TEAMS = "0";
		try {
			const host = new ExtensionHost();
			try {
				assert.deepEqual([...host.tools.keys()].sort(), ["cancel_wakes", "list_wakes", "schedule_wake", "wake_when"]);
			} finally {
				await host.shutdown();
			}
		} finally {
			for (const [name, value] of [["PI_SIMPLE_TEAM_CHILD", saved.child], ["PI_SIMPLE_TEAM_CAN_MANAGE_OWN_TEAMS", saved.manage]] as const) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});
});
