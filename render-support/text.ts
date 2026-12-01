import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { stableRenderWidth } from "./ansi.ts";
import { glyphs } from "./glyphs.ts";
import { stackToolCalls } from "./settings.ts";
import type { ThemeLike } from "../render.ts";

export class TruncatedLines {
	private cachedLines?: string[];
	private cachedWidth?: number;
	private readonly lines: string[];

	constructor(text: string) {
		this.lines = text ? text.split(/\r?\n/) : [];
	}

	invalidate(): void {
		this.cachedLines = undefined;
		this.cachedWidth = undefined;
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const targetWidth = stableRenderWidth(width);
		const lines = this.lines.flatMap((line) => {
			const wrapped = wrapTextWithAnsi(line, targetWidth);
			return wrapped.length > 0 ? wrapped : [""];
		});
		this.cachedLines = lines;
		this.cachedWidth = width;
		return lines;
	}
}

export function makeTruncatedLines(text: string): TruncatedLines {
	return new TruncatedLines(text);
}

export function makeEmpty() {
	return {
		invalidate() {},
		render(): string[] {
			return [];
		},
	};
}

export function textContent(result: { content?: unknown } & object): string {
	const content = result.content as Array<{ type: string; text?: string }> | undefined;
	return content?.find((part) => part?.type === "text" && typeof part.text === "string")?.text ?? "";
}

export function renderPendingCall(call: string, theme: ThemeLike, context: { executionStarted?: boolean; isPartial?: boolean; cwd?: string }, cwd?: string): TruncatedLines | ReturnType<typeof makeEmpty> {
	if (!context?.executionStarted || !context?.isPartial || stackToolCalls(context?.cwd ?? cwd)) return makeEmpty();
	return makeTruncatedLines(`${theme.fg("warning", glyphs(context?.cwd ?? cwd).bullet)}${call}`);
}

export function plural(count: number, singular: string, pluralText = `${singular}s`): string {
	return `${count} ${count === 1 ? singular : pluralText}`;
}
