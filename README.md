# Obsidian Sharpdown Plugin

**Still under development**.
Extends and enhances the markdown syntax.

## Features

1. Underline text using double underscores: `__underlined__`.
   Works in reading view and live preview.

Underlined text is wrapped in a single `underline` css class
that sets `text-decoration: underline` and inherits the font weight from its parent.

## Examples

```
This word is __underlined__ and this word is **bold**.
Example __of *italic* and **bold text** inside underlined text__.

__test underlined__

__test 4 underlined words__

__test **bold** inside underline__

__test *italic* inside underline__

*test **bold** inside italic*

*test __underline__ inside italic*

**test __underline__ inside bold**

***italic and bold***
___italic and underlined___

__*underlined italic*__
*__italic underlined__*

__**underlined bold**__
**__bold underlined__**
```

These stay as they are:

```
snake__case__word        intraword underscores are not formatting
__ crispy __             spaces on both sides, not formatting
\__escaped__             escaped underscore
`__code__`               code spans and code blocks
$a __b__ c$              math
[[Note|__alias__]]       wikilinks
[text](https://x.com/__a__/)   link destinations (the link text is still underlined)
```

## How it works

Obsidian renders both `__text__` and `**text**` as bold,
so the rendered output alone can't tell them apart.
The plugin therefore reads the markdown source and finds out which delimiter produced each bold span.
It follows the CommonMark emphasis rules (flanking delimiters, the rule of three, intraword underscores),
so the result matches how Obsidian parses the text.
It skips escaped characters, inline code, fenced and indented code blocks,
math, wikilinks, link destinations, inline HTML and `%%comments%%`.
Emphasis can span lines inside a paragraph
but never crosses a blank line, a heading, a list item or a table cell.

**Reading view.**
A post processor looks up the source of each section with `getSectionInfo`,
pairs every rendered `<strong>` with the delimiter that produced it
and replaces the ones created by `__` with `<span class="underline">`.
If the number of `<strong>` elements in the rendered section
doesn't match the number found in the source,
the section is left untouched instead of underlining the wrong text.
Spans created by the plugin are tracked internally,
so other `span.underline` elements on the page are never mistaken for them.

**Live preview.**
A CodeMirror extension scans the visible paragraphs (plus a margin)
and adds the `underline` class to every `__…__` span, markers included.
It re-scans only when the document or the viewport changes.
It is not applied in source mode.

## Limitations

1. Expect some discrepancies between the reading view and the live preview.
   The 2 modes work differently and matching the 2 together is tricky.
   However, these differences are more pronounced in edgy use cases.
2. **Nested `**` and `__` in live preview.**
   Obsidian still treats `__` as bold, so when `**` and `__` are nested
   (in either order) the inner `**` marks stay visible.
   This doesn't happen when mixing bold or underline with italic.
3. **Tables in live preview.**
   Text in a table cell shows as bold, not underlined.
4. **Footnotes in reading view.**
   Footnote text shows as bold, not underlined,
   because the footnote is rendered away from its source section
   and the plugin can't pair it with the source.
5. **Content from other plugins.**
   A section is skipped when other plugins add `<strong>` elements to it
   or when a literal `<strong>` tag doesn't line up with the source.
   Such sections keep their bold.
6. **Adjacent spans.**
   `__one____two__` renders as `one__two` underlined followed by a literal `__`.
   Put a space between the two spans.
7. **Class name.**
   `underline` is a short generic name.
   A theme or snippet that styles `.underline` can affect the underlined text.
8. There's no dedicated hotkey for inserting double underscores yet.

## Development

```
npm install
npm run dev     # watch build
npm run build   # type-check and production build
npm run lint
npm test        # unit tests for the markdown scanner (vitest)
```

The scanner lives in `src/scanner.ts` and has no dependency on Obsidian,
so it can be tested in isolation. When a note renders wrong,
add its text as a new case in `tests/scanner.test.ts`.

## About

Developed by [Saad Zahem](https://github.com/SaadZahem).

Contributions are welcome, [GitHub repo](https://github.com/SaadZahem/obsidian-sharpdown)
