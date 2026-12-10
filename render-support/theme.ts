import { glyphs, glyphStyle, treeGlyph as configuredTreeGlyph } from "./glyphs.ts";
import type { ThemeLike } from "../render.ts";

export function fgToken(theme: ThemeLike, token: string, text: string, rejectTextFallback = false): string | undefined {
	try {
		const styled = theme?.fg?.(token, text);
		if (typeof styled !== "string" || styled === text) return undefined;
		if (rejectTextFallback && token !== "text") {
			try {
				const textStyled = theme?.fg?.("text", text);
				if (typeof textStyled === "string" && textStyled !== text && styled === textStyled) return undefined;
			} catch {
				// Ignore and accept the token styling.
			}
		}
		return styled;
	} catch {
		return undefined;
	}
}

export function toolRule(theme: ThemeLike, text: string): string {
	return fgToken(theme, "muted", text, true) ?? fgToken(theme, "dim", text, true) ?? text;
}

export type TreeBranch = "├" | "└" | "│";

/** The faint rule two columns in, in the note bar's column: what every child row sits behind. */
export function faintRule(theme: ThemeLike, cwd?: string): string {
	return `  ${theme.fg("borderMuted", glyphs(cwd).rule)} `;
}

/** A child row's prefix: the faint rule, or the tree in the ASCII style. */
export function treeConnector(theme: ThemeLike, branch: TreeBranch = "├", cwd?: string): string {
	return glyphStyle(cwd) === "ascii" ? toolRule(theme, configuredTreeGlyph(branch, cwd)) : faintRule(theme, cwd);
}

/** What continues under a child row: the faint rule, or in the ASCII style the tree's stem (blank after the last row). */
export function treeStem(theme: ThemeLike, branch: TreeBranch, cwd?: string): string {
	if (glyphStyle(cwd) !== "ascii") return faintRule(theme, cwd);
	return branch === "└" ? theme.fg("muted", "    ") : treeConnector(theme, "│", cwd);
}

export function toolLabel(theme: ThemeLike, label: string): string {
	return theme.fg("text", theme.bold(label));
}

export function toolMarker(theme: ThemeLike, text: string): string {
	return fgToken(theme, "toolBullet", text, true) ?? fgToken(theme, "accent", text, true) ?? theme.fg("accent", text);
}

export function stackPrefix(theme: ThemeLike, cwd?: string): string {
	return toolMarker(theme, glyphs(cwd).bullet);
}
