import { describe, it, expect } from "vitest";
import { scanLines } from "../src/scanner";

const kinds = (src: string) =>
	scanLines(src.split("\n"), 0, null).map((s) => s.kind);

describe("which delimiter produced each <strong>", () => {
	it.each<[string, string[]]>([
		["__a__", ["_"]],
		["**a**", ["*"]],
		["__a **b** c__", ["_", "*"]],           // bold inside underline
		["**a __b__ c**", ["*", "_"]],           // underline inside bold
		["___x___", ["_"]],                      // italic + underline
		["snake__case__word", []],               // intraword: not emphasis
		["`__x__` __y__", ["_"]],                // code span ignored
		["```\n__x__\n```\n__y__", ["_"]],       // fenced code ignored
		["\\__x__", []],                         // escaped
		["[__a__](http://x/__b__)", ["_"]],      // link text yes, URL no
		["| __a** | **b__ |\n|---|---|\n| __c__ | d |", ["_"]], // cells are separate
		["- __a__\n- **b**", ["_", "*"]],
		["$a __b__ c$ __d__", ["_"]],            // inline math ignored
		["__a\nb__", ["_"]],                     // spans lines
		["<strong>x</strong> __y__", ["html", "_"]],
		["__a __b__ c__", ["_", "_"]],           // nested underline
	])("%j", (src, expected) => {
		expect(kinds(src)).toEqual(expected);
	});
});

describe("offsets (used by live preview)", () => {
	it("reports marker positions", () => {
		const [s] = scanLines(["__ab__"], 0, null);
		expect(s).toMatchObject({ open: 0, openEnd: 2, close: 4, closeEnd: 6 });
	});

	it("respects the base offset", () => {
		const [s] = scanLines(["x __a__"], 100, null);
		expect(s.open).toBe(102);
	});

	it("takes ___x___ markers from the inner side", () => {
		const [s] = scanLines(["___x___"], 0, null);
		expect(s).toMatchObject({ open: 1, close: 4 });
	});
});
