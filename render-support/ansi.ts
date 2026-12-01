import { visibleWidth } from "@earendil-works/pi-tui";
import { rightMarginGuardEnabled } from "./settings.ts";

export function visibleLength(text: string): number {
	return visibleWidth(text);
}

export function padVisible(text: string, width: number): string {
	const missing = width - visibleLength(text);
	return missing > 0 ? `${text}${" ".repeat(missing)}` : text;
}

export function stableRenderWidth(width: number, cwd?: string): number {
	const safe = Math.max(1, Math.floor(width || 1));
	return rightMarginGuardEnabled(cwd) && safe > 1 ? safe - 1 : safe;
}
