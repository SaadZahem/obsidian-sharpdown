import { editorLivePreviewField, MarkdownPostProcessorContext, MarkdownView, Plugin } from "obsidian";
import { RangeSetBuilder } from "@codemirror/state";
import type { EditorState } from "@codemirror/state";
import {
	Decoration,
	DecorationSet,
	EditorView,
	ViewPlugin,
	ViewUpdate,
} from "@codemirror/view";
import { scanLines, stepLineFence, StrongSpan, Fence } from "./scanner";

/* -------------------------------------------------------------------------- */
/*  Constants                                                                  */
/* -------------------------------------------------------------------------- */

const DEBUG = false;

/** Class put on the <span> that replaces <strong> in reading view. */
const READING_UNDERLINE_CLASS = "sharpdown-underline";
/** Live-preview classes (see styles.css). */
const LP_UNDERLINE_CLASS = "cm-sharpdown-underline";
const LP_NOBOLD_CLASS = "cm-sharpdown-nobold";
/** How far (in lines) we look for paragraph boundaries around the viewport. */
const MAX_EXPAND_LINES = 500;
/** Rendered content that does not come from the section's own source text. */
const FOREIGN_SELECTOR = ".internal-embed, .markdown-embed, .dataview";

/* -------------------------------------------------------------------------- */
/*  Reading view                                                               */
/* -------------------------------------------------------------------------- */

let cachedText: string | null = null;
let cachedLines: string[] = [];

function getLines(text: string): string[] {
	if (text !== cachedText) {
		cachedText = text;
		cachedLines = text.split(/\r?\n/);
	}
	return cachedLines;
}

function insideForeign(node: Element, root: Element): boolean {
	for (let p = node.parentElement; p && p !== root; p = p.parentElement) {
		if (p.matches(FOREIGN_SELECTOR)) return true;
	}
	return false;
}

function collectStrongNodes(root: HTMLElement): HTMLElement[] {
	return Array.from(
		root.querySelectorAll<HTMLElement>(`strong, span.${READING_UNDERLINE_CLASS}`)
	).filter((n) => !insideForeign(n, root));
}

function readingPostProcessor(el: HTMLElement, ctx: MarkdownPostProcessorContext): void {
	if (!el.querySelector(`strong, .${READING_UNDERLINE_CLASS}`)) return;

	const info = ctx.getSectionInfo(el);
	if (!info) return;

	const lines = getLines(info.text).slice(info.lineStart, info.lineEnd + 1);
	const spans = scanLines(lines, 0, null);
	const nodes = collectStrongNodes(el);

	// If our reading of the source and the rendered DOM disagree for any
	// reason (other plugins, footnotes, exotic syntax ...) we leave the
	// section alone rather than underline the wrong text.
	if (spans.length !== nodes.length) {
		if (DEBUG) {
			console.debug("[double-underscore-underline] mismatch", spans.length, nodes.length, el);
		}
		return;
	}

	nodes.forEach((node, i) => {
		if (spans[i].kind !== "_" || node.tagName !== "STRONG") return;
		const u = document.createElement("span");
		u.className = READING_UNDERLINE_CLASS;
		while (node.firstChild) u.appendChild(node.firstChild);
		node.replaceWith(u);
	});
}

/* -------------------------------------------------------------------------- */
/*  Live preview                                                               */
/* -------------------------------------------------------------------------- */

type Range = [number, number];

function mergeRanges(ranges: Range[]): Range[] {
	const sorted = ranges.slice().sort((a, b) => a[0] - b[0]);
	const out: Range[] = [];
	for (const r of sorted) {
		const last = out[out.length - 1];
		if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
		else out.push([r[0], r[1]]);
	}
	return out;
}

function subtract(base: Range, cuts: Range[]): Range[] {
	let segs: Range[] = [base];
	for (const c of cuts) {
		const next: Range[] = [];
		for (const [a, b] of segs) {
			if (c[1] <= a || c[0] >= b) {
				next.push([a, b]);
				continue;
			}
			if (c[0] > a) next.push([a, c[0]]);
			if (c[1] < b) next.push([c[1], b]);
		}
		segs = next;
	}
	return segs;
}

interface DecoItem {
	from: number;
	to: number;
	deco: Decoration;
}

const underlineDeco = Decoration.mark({ class: LP_UNDERLINE_CLASS });
const noBoldDeco = Decoration.mark({ class: LP_NOBOLD_CLASS });

function collectDecorations(spans: StrongSpan[], items: DecoItem[]): void {
	const stars = spans.filter((s) => s.kind === "*");
	const underline: Range[] = [];
	const noBold: Range[] = [];

	for (const u of spans) {
		if (u.kind !== "_") continue;

		// underline the text between the markers
		if (u.openEnd < u.close) underline.push([u.openEnd, u.close]);

		// Cancel Obsidian's bold for this span (markers included), except where
		// the text is *also* inside a real ** strong: there bold must stay.
		const cuts: Range[] = stars
			.filter((st) => st.open < u.closeEnd && st.closeEnd > u.open)
			.map((st): Range => [st.open, st.closeEnd]);
		for (const seg of subtract([u.open, u.closeEnd], cuts)) noBold.push(seg);
	}

	for (const [from, to] of mergeRanges(underline)) {
		if (to > from) items.push({ from, to, deco: underlineDeco });
	}
	for (const [from, to] of mergeRanges(noBold)) {
		if (to > from) items.push({ from, to, deco: noBoldDeco });
	}
}

function buildDecorations(view: EditorView): DecorationSet {
	const doc = view.state.doc;

	// Visible ranges, widened to whole paragraphs (emphasis can span lines).
	const lineRanges: Range[] = [];
	for (const vr of view.visibleRanges) {
		let s = doc.lineAt(vr.from).number;
		let e = doc.lineAt(vr.to).number;
		const sMin = Math.max(1, s - MAX_EXPAND_LINES);
		const eMax = Math.min(doc.lines, e + MAX_EXPAND_LINES);
		while (s > sMin && doc.line(s - 1).text.trim() !== "") s--;
		while (e < eMax && doc.line(e + 1).text.trim() !== "") e++;
		lineRanges.push([s, e]);
	}
	lineRanges.sort((a, b) => a[0] - b[0]);
	const merged: Range[] = [];
	for (const r of lineRanges) {
		const last = merged[merged.length - 1];
		if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
		else merged.push([r[0], r[1]]);
	}

	const items: DecoItem[] = [];
	let fence: Fence | null = null;
	let ln = 1; // next line whose effect on the fence state is still unknown

	for (const [s, e] of merged) {
		while (ln < s) {
			fence = stepLineFence(fence, doc.line(ln).text);
			ln++;
		}
		const lines: string[] = [];
		for (let i = s; i <= e; i++) lines.push(doc.line(i).text);
		collectDecorations(scanLines(lines, doc.line(s).from, fence), items);
		while (ln <= e) {
			fence = stepLineFence(fence, doc.line(ln).text);
			ln++;
		}
	}

	items.sort((a, b) => a.from - b.from || a.to - b.to);
	const builder = new RangeSetBuilder<Decoration>();
	for (const it of items) builder.add(it.from, it.to, it.deco);
	return builder.finish();
}

function isLivePreview(state: EditorState): boolean {
	return state.field(editorLivePreviewField);
}

const underscoreUnderlineExtension = ViewPlugin.fromClass(
	class {
		decorations: DecorationSet;

		constructor(view: EditorView) {
			this.decorations = isLivePreview(view.state)
				? buildDecorations(view)
				: Decoration.none;
		}

		update(update: ViewUpdate) {
			const modeChanged =
				isLivePreview(update.startState) !== isLivePreview(update.state)

			if (update.docChanged || update.viewportChanged || modeChanged) {
				this.decorations = isLivePreview(update.state)
					? buildDecorations(update.view)
					: Decoration.none;
			}
		}
	},
	{ decorations: (v) => v.decorations }
);

/* -------------------------------------------------------------------------- */
/*  Plugin                                                                     */
/* -------------------------------------------------------------------------- */

export default class Sharpdown extends Plugin {
	async onload() {
		// Live preview
		this.registerEditorExtension(underscoreUnderlineExtension);

		// Reading view
		this.registerMarkdownPostProcessor(readingPostProcessor);

		this.app.workspace.onLayoutReady(() => this.rerenderReadingViews());
	}

	onunload() {
		window.setTimeout(() => this.rerenderReadingViews(), 0);
	}

	private rerenderReadingViews() {
		this.app.workspace.getLeavesOfType("markdown").forEach((leaf) => {
			const view = leaf.view;
			if (view instanceof MarkdownView) view.previewMode.rerender(true);
		});
	}
}
