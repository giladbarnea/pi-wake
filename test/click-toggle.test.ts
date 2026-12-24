import { beforeAll, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { CustomMessageComponent, initTheme, type ExtensionAPI, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import wake from "../index.ts";
import { facts } from "../wake-when-text.ts";

beforeAll(() => initTheme("dark"));

type CustomMessage = ConstructorParameters<typeof CustomMessageComponent>[0];

const WIDTH = 100;
const messageType = "pi-wake-check-message";

/** The wake message renderer a freshly loaded Pi Wake registers. */
function loadRenderer(): MessageRenderer {
	const renderers = new Map<string, MessageRenderer>();
	wake({
		on: () => undefined,
		registerToolRenderer: () => undefined,
		events: { on: () => () => undefined, emit: () => undefined },
		registerMessageRenderer: (customType: string, renderer: MessageRenderer) => renderers.set(customType, renderer),
	} as unknown as ExtensionAPI);
	return renderers.get(messageType)!;
}

/** A finished check's message as Pi rebuilds it from the session: a fresh object each time, with the same content. */
function wakeMessage(slug: string): CustomMessage {
	const checkId = `check-${slug}`;
	const outcome = {
		checkId, slug, command: "bash check-ci.sh", note: "CI finished?", armed: true, cause: "exit", waitValue: 0,
		decidedAt: "2026-12-08T15:31:12.000Z", outputTail: "shard 1\nshard 2\nshard 3\nshard 4\nshard 5\n",
	};
	return { role: "custom", customType: messageType, content: facts("outcome", outcome), display: true, details: { wakeId: `${checkId}:outcome`, checkId, kind: "outcome" }, timestamp: 0 };
}

/** The chat row Pi builds for a custom message, set to the global Ctrl+O state. */
function chatRow(renderer: MessageRenderer, message: CustomMessage, globalExpanded = false): CustomMessageComponent {
	const row = new CustomMessageComponent(message, renderer);
	row.setExpanded(globalExpanded);
	return row;
}

const text = (row: CustomMessageComponent): string => row.render(WIDTH).map(stripVTControlCharacters).join("\n");
function look(row: CustomMessageComponent): "collapsed" | "expanded" | "other" {
	const drawn = text(row);
	if (!drawn.includes("✓ Wake When")) return "other";
	return drawn.includes("2 earlier lines") ? "collapsed" : drawn.includes("bash check-ci.sh") && drawn.includes("shard 1") ? "expanded" : "other";
}

/** A mouse event on the row's note line: below Pi's spacer and the header. */
function mouse(row: CustomMessageComponent, type: TuiMouseEvent["type"], button: TuiMouseEvent["button"]) {
	const height = row.render(WIDTH).length;
	return row.handleMouse({ type, button, x: 6, y: 2, screenX: 6, screenY: 2, width: WIDTH, height, shift: false, alt: false, ctrl: false });
}

test("a left click expands only that finished check's message, and a second click collapses it", () => {
	const renderer = loadRenderer();
	const row = chatRow(renderer, wakeMessage("amber-heron"));
	const neighbour = chatRow(renderer, wakeMessage("calm-otter"));
	expect([look(row), look(neighbour)]).toEqual(["collapsed", "collapsed"]);
	expect(mouse(row, "click", "left")).toMatchObject({ handled: true });
	expect([look(row), look(neighbour)]).toEqual(["expanded", "collapsed"]);
	expect(mouse(row, "click", "left")).toMatchObject({ handled: true });
	expect(look(row)).toBe("collapsed");
});

test("other buttons and mouse events fall through", () => {
	const row = chatRow(loadRenderer(), wakeMessage("amber-heron"));
	expect(mouse(row, "click", "right")).toBeUndefined();
	expect(mouse(row, "press", "left")).toBeUndefined();
	expect(mouse(row, "wheel", "none")).toBeUndefined();
	expect(look(row)).toBe("collapsed");
});

test("Ctrl+O stays the master switch: it expands and collapses every message, clicked or not", () => {
	const renderer = loadRenderer();
	const rows = ["amber-heron", "calm-otter"].map((slug) => chatRow(renderer, wakeMessage(slug)));
	mouse(rows[0]!, "click", "left");
	for (const expanded of [true, false]) {
		for (const row of rows) row.setExpanded(expanded);
		const expected = expanded ? "expanded" : "collapsed";
		expect(rows.map(look)).toEqual([expected, expected]);
	}
});

test("a clicked message stays expanded when Pi rebuilds the chat, and a reloaded Pi Wake draws it collapsed and clickable again", () => {
	const renderer = loadRenderer();
	mouse(chatRow(renderer, wakeMessage("amber-heron")), "click", "left");
	expect(look(chatRow(renderer, wakeMessage("amber-heron")))).toBe("expanded");
	const reloaded = chatRow(loadRenderer(), wakeMessage("amber-heron"));
	expect(look(reloaded)).toBe("collapsed");
	mouse(reloaded, "click", "left");
	expect(look(reloaded)).toBe("expanded");
});

test("a reattach note, which hides nothing, looks the same before and after a click", () => {
	const row = chatRow(loadRenderer(), { role: "custom", customType: messageType, content: "Reattached the check amber-heron.", display: true, details: { kind: "reattach", checkIds: ["check-1"] }, timestamp: 0 });
	const before = text(row);
	expect(before).toContain("Wake When · reattached");
	mouse(row, "click", "left");
	expect(text(row)).toBe(before);
});
