import { MarkdownPostProcessorContext, MarkdownView, Plugin } from "obsidian";
import { RangeSetBuilder } from "@codemirror/state";
import {
	Decoration,
	DecorationSet,
	EditorView,
	ViewPlugin,
	ViewUpdate,
} from "@codemirror/view";

/* -------------------------------------------------------------------------- */
/*  Constants                                                                  */
/* -------------------------------------------------------------------------- */

const DEBUG = false;

/** Class put on the <span> that replaces <strong> in reading view. */
const READING_UNDERLINE_CLASS = "ulu-underline";
/** Live-preview / source-mode classes (see styles.css). */
const LP_UNDERLINE_CLASS = "cm-ulu-underline";
const LP_NOBOLD_CLASS = "cm-ulu-nobold";
/** How far (in lines) we look for paragraph boundaries around the viewport. */
const MAX_EXPAND_LINES = 500;
/** Rendered content that does not come from the section's own source text. */
const FOREIGN_SELECTOR = ".internal-embed, .markdown-embed, .dataview";

/* -------------------------------------------------------------------------- */
/*  Regexes                                                                    */
/* -------------------------------------------------------------------------- */

// Built through RegExp() so older TS targets don't complain about \p{}.
const PUNCT_RE = new RegExp("[\\p{P}\\p{S}]", "u");
const WS_RE = /\s/;
const ASCII_PUNCT_RE = /[!-\/:-@\[-`{-~]/;

const QUOTE_RE = /^(?:[ \t]*>[ \t]?)+/;
const LIST_RE = /^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+/;
const HEADING_RE = /^[ \t]{0,3}#{1,6}(?:[ \t]+|$)/;
const HR_RE = /^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const TABLE_DELIM_RE =
	/^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/y;
const HTML_TAG_RE = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/y;
const AUTOLINK_RE = /<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>/y;
const STRONG_TAG_RE = /^<strong[\s>\/]/i;

/* -------------------------------------------------------------------------- */
/*  Types                                                                      */
/* -------------------------------------------------------------------------- */

interface Fence {
	ch: string;
	len: number;
}

interface Piece {
	text: string;
	/** Offset of text[0] (document offset in live preview, arbitrary in reading view). */
	abs: number;
}

interface Delim {
	ch: string;
	/** Remaining (unconsumed) characters of the run are [lo, hi). */
	lo: number;
	hi: number;
	origLen: number;
	canOpen: boolean;
	canClose: boolean;
}

interface LocalStrong {
	kind: "_" | "*";
	open: number;
	close: number;
}

/**
 * One <strong> element the renderer will produce, in document order.
 * "_"  : produced by __ (we turn it into an underline)
 * "*"  : produced by **
 * "html": a literal <strong> tag in the source
 */
export interface StrongSpan {
	kind: "_" | "*" | "html";
	open: number;
	openEnd: number;
	close: number;
	closeEnd: number;
}

/* -------------------------------------------------------------------------- */
/*  Inline scanner (CommonMark emphasis algorithm)                             */
/* -------------------------------------------------------------------------- */

function processEmphasis(delims: Delim[], out: LocalStrong[]): void {
	const bottoms: Record<string, number> = {};

	for (let ci = 0; ci < delims.length; ) {
		const closer = delims[ci];
		if (!closer.canClose || closer.hi <= closer.lo) {
			ci++;
			continue;
		}

		const key = closer.ch + (closer.canOpen ? "1" : "0") + (closer.origLen % 3);
		const bottom = bottoms[key] ?? -1;

		let found = -1;
		for (let oi = ci - 1; oi > bottom; oi--) {
			const o = delims[oi];
			if (o.ch !== closer.ch || !o.canOpen || o.hi <= o.lo) continue;
			// "rule of 3"
			const oddMatch =
				(closer.canOpen || o.canClose) &&
				(o.origLen + closer.origLen) % 3 === 0 &&
				!(o.origLen % 3 === 0 && closer.origLen % 3 === 0);
			if (!oddMatch) {
				found = oi;
				break;
			}
		}

		if (found < 0) {
			bottoms[key] = ci - 1;
			ci++;
			continue;
		}

		const opener = delims[found];
		const use = opener.hi - opener.lo >= 2 && closer.hi - closer.lo >= 2 ? 2 : 1;
		if (use === 2) {
			out.push({
				kind: closer.ch as "_" | "*",
				open: opener.hi - 2, // markers are taken from the inner side
				close: closer.lo,
			});
		}
		opener.hi -= use;
		closer.lo += use;

		// everything between opener and closer can no longer match anything
		for (let m = found + 1; m < ci; m++) delims[m].hi = delims[m].lo;

		if (closer.hi <= closer.lo) ci++;
	}
}

function inlineScan(pieces: Piece[], out: StrongSpan[]): void {
	const s = pieces.map((p) => p.text).join("\n");
	const n = s.length;
	if (s.indexOf("_") < 0 && s.indexOf("*") < 0 && s.indexOf("<") < 0) return;

	const starts: number[] = [];
	let acc = 0;
	for (const p of pieces) {
		starts.push(acc);
		acc += p.text.length + 1;
	}
	const toAbs = (idx: number): number => {
		let i = starts.length - 1;
		while (i > 0 && starts[i] > idx) i--;
		return pieces[i].abs + (idx - starts[i]);
	};

	const delims: Delim[] = [];
	const htmlHits: { open: number; len: number }[] = [];

	let k = 0;
	while (k < n) {
		const c = s[k];

		// Backslash escapes
		if (c === "\\") {
			k += k + 1 < n && ASCII_PUNCT_RE.test(s[k + 1]) ? 2 : 1;
			continue;
		}

		// Inline code spans: a backtick run closes with a run of the same length
		if (c === "`") {
			let j = k;
			while (j < n && s[j] === "`") j++;
			const len = j - k;
			let close = -1;
			let p = j;
			while (p < n) {
				const q = s.indexOf("`", p);
				if (q < 0) break;
				let r = q;
				while (r < n && s[r] === "`") r++;
				if (r - q === len) {
					close = r;
					break;
				}
				p = r;
			}
			k = close >= 0 ? close : j;
			continue;
		}

		// Math: $$...$$ and $...$ (Obsidian rules for the inline form)
		if (c === "$") {
			if (s[k + 1] === "$") {
				const q = s.indexOf("$$", k + 2);
				k = q >= 0 ? q + 2 : k + 2;
				continue;
			}
			if (k + 1 < n && !WS_RE.test(s[k + 1])) {
				let q = k + 1;
				let close = -1;
				while ((q = s.indexOf("$", q)) >= 0) {
					const prev = s[q - 1];
					const next = s[q + 1] ?? "";
					if (prev !== "\\" && !WS_RE.test(prev) && !/[0-9]/.test(next)) {
						close = q;
						break;
					}
					q++;
				}
				if (close >= 0) {
					k = close + 1;
					continue;
				}
			}
			k++;
			continue;
		}

		// [[wikilinks]] / ![[embeds]]
		if (c === "[" && s[k + 1] === "[") {
			const q = s.indexOf("]]", k + 2);
			k = q >= 0 ? q + 2 : k + 1;
			continue;
		}

		// Link destinations: ](...)
		if (c === "]" && s[k + 1] === "(") {
			let depth = 1;
			let p = k + 2;
			while (p < n && depth > 0) {
				const ch = s[p];
				if (ch === "\\") p++;
				else if (ch === "(") depth++;
				else if (ch === ")") depth--;
				p++;
			}
			k = depth === 0 ? p : k + 1;
			continue;
		}

		// %%comments%%
		if (c === "%" && s[k + 1] === "%") {
			const q = s.indexOf("%%", k + 2);
			k = q >= 0 ? q + 2 : k + 2;
			continue;
		}

		// Inline HTML / autolinks / HTML comments
		if (c === "<") {
			let matched = 0;
			for (const re of [HTML_COMMENT_RE, AUTOLINK_RE, HTML_TAG_RE]) {
				re.lastIndex = k;
				const m = re.exec(s);
				if (m) {
					if (re === HTML_TAG_RE && STRONG_TAG_RE.test(m[0])) {
						htmlHits.push({ open: k, len: m[0].length });
					}
					matched = m[0].length;
					break;
				}
			}
			k += matched || 1;
			continue;
		}

		// Emphasis delimiter runs
		if (c === "*" || c === "_") {
			let j = k;
			while (j < n && s[j] === c) j++;
			const before = k > 0 ? s[k - 1] : " ";
			const after = j < n ? s[j] : " ";
			const beforeWS = WS_RE.test(before);
			const afterWS = WS_RE.test(after);
			const beforeP = PUNCT_RE.test(before);
			const afterP = PUNCT_RE.test(after);

			const leftFlanking = !afterWS && (!afterP || beforeWS || beforeP);
			const rightFlanking = !beforeWS && (!beforeP || afterWS || afterP);

			let canOpen: boolean;
			let canClose: boolean;
			if (c === "*") {
				canOpen = leftFlanking;
				canClose = rightFlanking;
			} else {
				// underscores may not open/close inside words
				canOpen = leftFlanking && (!rightFlanking || beforeP);
				canClose = rightFlanking && (!leftFlanking || afterP);
			}

			delims.push({ ch: c, lo: k, hi: j, origLen: j - k, canOpen, canClose });
			k = j;
			continue;
		}

		k++;
	}

	const local: LocalStrong[] = [];
	processEmphasis(delims, local);

	const found: StrongSpan[] = local.map((l) => {
		const open = toAbs(l.open);
		const close = toAbs(l.close);
		return { kind: l.kind, open, openEnd: open + 2, close, closeEnd: close + 2 };
	});
	for (const h of htmlHits) {
		const open = toAbs(h.open);
		found.push({ kind: "html", open, openEnd: open + h.len, close: -1, closeEnd: -1 });
	}
	found.sort((a, b) => a.open - b.open);
	for (const f of found) out.push(f);
}

/* -------------------------------------------------------------------------- */
/*  Block-level scanner                                                        */
/* -------------------------------------------------------------------------- */

/** Advance fenced-code-block state across one line. */
function stepLineFence(fence: Fence | null, line: string): Fence | null {
	if (!fence && line.indexOf("`") < 0 && line.indexOf("~") < 0) return null;

	const q = QUOTE_RE.exec(line);
	let text = q ? line.slice(q[0].length) : line;

	if (fence) {
		const m = FENCE_CLOSE_RE.exec(text);
		return m && m[1][0] === fence.ch && m[1].length >= fence.len ? null : fence;
	}

	const lm = LIST_RE.exec(text);
	if (lm) text = text.slice(lm[0].length);
	const m = FENCE_OPEN_RE.exec(text);
	if (!m) return null;
	const ch = m[1][0];
	if (ch === "`" && m[2].includes("`")) return null; // that's an inline code span
	return { ch, len: m[1].length };
}

function markTableRows(lines: string[]): boolean[] {
	const rows = lines.map((l) => l.replace(QUOTE_RE, ""));
	const marks: boolean[] = new Array(lines.length).fill(false);
	for (let i = 1; i < rows.length; i++) {
		if (rows[i].includes("|") && rows[i - 1].includes("|") && TABLE_DELIM_RE.test(rows[i])) {
			marks[i - 1] = true;
			marks[i] = true;
			for (let j = i + 1; j < rows.length && rows[j].trim() !== "" && rows[j].includes("|"); j++) {
				marks[j] = true;
			}
		}
	}
	return marks;
}

/**
 * Finds every <strong> that markdown will generate in the given lines, in
 * document order, and says which delimiter (** or __) produced it.
 * Offsets assume the lines are joined by "\n" and the first starts at baseOffset.
 */
export function scanLines(
	lines: string[],
	baseOffset: number,
	startFence: Fence | null
): StrongSpan[] {
	const out: StrongSpan[] = [];
	const tableRows = markTableRows(lines);

	let pieces: Piece[] = [];
	const flush = () => {
		if (pieces.length) {
			inlineScan(pieces, out);
			pieces = [];
		}
	};

	let fence = startFence;
	let offset = baseOffset;
	let inList = false;
	let prevBlank = true;
	let inIndentedCode = false;

	for (let li = 0; li < lines.length; li++) {
		const line = lines[li];
		const lineStart = offset;
		offset += line.length + 1;

		// fenced code
		const wasFenced = fence;
		fence = stepLineFence(fence, line);
		if (wasFenced || fence) {
			flush();
			prevBlank = false;
			inIndentedCode = false;
			continue;
		}

		const q = QUOTE_RE.exec(line);
		let col = q ? q[0].length : 0;
		let rest = line.slice(col);

		// blank line = paragraph break
		if (rest.trim() === "") {
			flush();
			prevBlank = true;
			continue;
		}

		// indented code block
		if (!inList && /^(?: {4}|\t)/.test(rest) && (prevBlank || inIndentedCode)) {
			flush();
			inIndentedCode = true;
			prevBlank = false;
			continue;
		}
		inIndentedCode = false;
		prevBlank = false;

		// thematic break (***, ___, ---)
		if (HR_RE.test(rest)) {
			flush();
			continue;
		}

		// table row: every cell is its own inline context
		if (tableRows[li]) {
			flush();
			let start = 0;
			for (let k = 0; k <= rest.length; k++) {
				if (k === rest.length || (rest[k] === "|" && rest[k - 1] !== "\\")) {
					if (k > start) {
						pieces.push({ text: rest.slice(start, k), abs: lineStart + col + start });
					}
					flush();
					start = k + 1;
				}
			}
			continue;
		}

		// heading: its own block
		const hm = HEADING_RE.exec(rest);
		if (hm) {
			flush();
			pieces.push({
				text: rest.slice(hm[0].length),
				abs: lineStart + col + hm[0].length,
			});
			flush();
			continue;
		}

		// list item: starts a new inline context
		const lm = LIST_RE.exec(rest);
		if (lm) {
			flush();
			inList = true;
			col += lm[0].length;
			rest = rest.slice(lm[0].length);
		} else if (inList && !/^[ \t]/.test(rest)) {
			inList = false;
		}

		if (rest.length) pieces.push({ text: rest, abs: lineStart + col });
	}
	flush();
	return out;
}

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
/*  Live preview / source mode                                                 */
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

const underscoreUnderlineExtension = ViewPlugin.fromClass(
	class {
		decorations: DecorationSet;

		constructor(view: EditorView) {
			this.decorations = buildDecorations(view);
		}

		update(update: ViewUpdate) {
			if (update.docChanged || update.viewportChanged) {
				this.decorations = buildDecorations(update.view);
			}
		}
	},
	{ decorations: (v) => v.decorations }
);

/* -------------------------------------------------------------------------- */
/*  Plugin                                                                     */
/* -------------------------------------------------------------------------- */

export default class DoubleUnderscoreUnderlinePlugin extends Plugin {
	async onload() {
		// Live preview (also applied in source mode so both look the same)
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
