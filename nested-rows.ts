import type { ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

type RenderContext = Parameters<NonNullable<ToolRenderers["renderResult"]>>[3];

/** A tool's renderers for a call nested in a Code Mode row: its usual look when expanded, only its header line when collapsed. `onResult` runs whenever a result is drawn. */
export function nestedRenderers({ renderShell, renderCall, renderResult }: ToolRenderers, onResult: (context: RenderContext) => void): ToolRenderers {
	const shown = (component: Component, expanded: boolean): Component => expanded ? component : {
		invalidate: () => component.invalidate(),
		render: (width) => component.render(width).slice(0, 1),
	};
	return {
		renderShell,
		renderCall: (args, theme, context) => shown(renderCall!(args, theme, context), context.expanded),
		renderResult: (result, options, theme, context) => {
			onResult(context);
			return shown(renderResult!(result, options, theme, context), options.expanded);
		},
	};
}
