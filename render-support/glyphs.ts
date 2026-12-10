import { resolve } from "node:path";
import { readVstackConfig } from "./settings.ts";

type GlyphStyle = "unicode" | "ascii";
const glyphStyleByDirectory = new Map<string, GlyphStyle>();

function asGlyphStyle(value: unknown): GlyphStyle | undefined {
	return value === "unicode" || value === "ascii" ? value : undefined;
}

export function glyphStyle(cwd = process.cwd()): GlyphStyle {
	const directory = resolve(cwd);
	const cached = glyphStyleByDirectory.get(directory);
	if (cached) return cached;
	const globalOverride = readVstackConfig(cwd).globalGlyphStyleOverride;
	const forced = asGlyphStyle(globalOverride);
	const local = forced ? {} : readVstackConfig(cwd);
	const style = forced ?? asGlyphStyle(local.glyphStyle) ?? asGlyphStyle(local.treeStyle) ?? "unicode";
	glyphStyleByDirectory.set(directory, style);
	return style;
}

export const GLYPHS = {
	unicode: {
		tree: { mid: "   ", last: "   ", stem: "   ", blank: "   " },
		bullet: "● ",
		emptyBullet: "○ ",
		dot: " · ",
		ok: "✓",
		cross: "✗",
		line: "─",
		ellipsis: "…",
		codeBar: "▌",
		rule: "│",
	},
	ascii: {
		tree: { mid: "|-- ", last: "`-- ", stem: "|  ", blank: "   " },
		bullet: "* ",
		emptyBullet: "o ",
		dot: " - ",
		ok: "+",
		cross: "x",
		line: "-",
		ellipsis: "...",
		codeBar: "|",
		rule: "|",
	},
} as const;

export function glyphs(cwd?: string): (typeof GLYPHS)[GlyphStyle] {
	return GLYPHS[glyphStyle(cwd)];
}

export function treeGlyph(branch: "├" | "└" | "│", cwd?: string): string {
	const tree = glyphs(cwd).tree;
	if (branch === "│") return tree.stem;
	return branch === "└" ? tree.last : tree.mid;
}
