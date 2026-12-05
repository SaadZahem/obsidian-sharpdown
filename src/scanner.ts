
/* -------------------------------------------------------------------------- */
/*  Regexes                                                                    */
/* -------------------------------------------------------------------------- */

// Built through RegExp() so older TS targets don't complain about \p{}.
const PUNCT_RE = new RegExp("[\\p{P}\\p{S}]", "u");
const WS_RE = /\s/;
const ASCII_PUNCT_RE = /[!-/:-@[-`{-~]/;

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
const STRONG_TAG_RE = /^<strong[\s>/]/i;

/* -------------------------------------------------------------------------- */
/*  Types                                                                      */
/* -------------------------------------------------------------------------- */

export interface Fence {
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
		if (!closer) break;
		if (!closer.canClose || closer.hi <= closer.lo) {
			ci++;
			continue;
		}

		const key = closer.ch + (closer.canOpen ? "1" : "0") + (closer.origLen % 3);
		const bottom = bottoms[key] ?? -1;

		let found = -1;
		for (let oi = ci - 1; oi > bottom; oi--) {
			const o = delims[oi];
			if (!o || o.ch !== closer.ch || !o.canOpen || o.hi <= o.lo) continue;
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
		if (!opener) break;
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
		for (const d of delims.slice(found + 1, ci)) d.hi = d.lo;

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
		while (i > 0 && (starts[i] ?? 0) > idx) i--;
		return (pieces[i]?.abs ?? 0) + (idx - (starts[i] ?? 0));
	};

	const delims: Delim[] = [];
	const htmlHits: { open: number; len: number }[] = [];

	let k = 0;
	while (k < n) {
		const c = s[k];

		// Backslash escapes
		if (c === "\\") {
			k += k + 1 < n && ASCII_PUNCT_RE.test(s.charAt(k + 1)) ? 2 : 1;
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
			if (k + 1 < n && !WS_RE.test(s.charAt(k + 1))) {
				let q = k + 1;
				let close = -1;
				while ((q = s.indexOf("$", q)) >= 0) {
					const prev = s.charAt(q - 1);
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
			const before = k > 0 ? s.charAt(k - 1) : " ";
			const after = j < n ? s.charAt(j) : " ";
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
export function stepLineFence(fence: Fence | null, line: string): Fence | null {
	if (!fence && line.indexOf("`") < 0 && line.indexOf("~") < 0) return null;

	const q = QUOTE_RE.exec(line);
	let text = q ? line.slice(q[0].length) : line;

	if (fence) {
		const marker = FENCE_CLOSE_RE.exec(text)?.[1] ?? "";
		return marker.charAt(0) === fence.ch && marker.length >= fence.len ? null : fence;
	}

	const lm = LIST_RE.exec(text);
	if (lm) text = text.slice(lm[0].length);
	const m = FENCE_OPEN_RE.exec(text);
	if (!m) return null;
	const marker = m[1] ?? "";
	const info = m[2] ?? "";
	if (marker.startsWith("`") && info.includes("`")) return null; // that's an inline code span
	return { ch: marker.charAt(0), len: marker.length };
}

function markTableRows(lines: string[]): boolean[] {
	const rows = lines.map((l) => l.replace(QUOTE_RE, ""));
	const marks = new Array<boolean>(lines.length).fill(false);
	for (let i = 1; i < rows.length; i++) {
		const row = rows[i] ?? "";
		if ((rows[i - 1] ?? "").includes("|") && row.includes("|") && TABLE_DELIM_RE.test(row)) {
			marks[i - 1] = true;
			marks[i] = true;
			for (let j = i + 1; j < rows.length; j++) {
				const next = rows[j] ?? "";
				if (next.trim() === "" || !next.includes("|")) break;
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
		const line = lines[li] ?? "";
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
