# Asterow brand

Asterow is the umbrella brand; Asterow Workbench is the terminal coding agent in this folder. Everything here is written by `scripts/make-brand.ts`, which stays on my own machine: generated files are published, the scripts that make them are not. Do not edit these files by hand: change the script and run it again.

| File | What it is |
| --- | --- |
| `asterow-mark.svg` | The mark on its own: one path, one fill, absolute M/L/C/Z only. This file is canonical; the terminal banner is drawn from it. |
| `asterow-lockup.svg` | The mark beside the "Asterow" wordmark, all paths in one ink, each letter its own path (`mark`, `wordmark`, `letter-A` and so on). |
| `asterow-lockup-reversed.svg` | The same lockup in lavender `#C3B2EF`, for dark surfaces. |
| `fonts/AsterowDisplay-Regular.ttf` | Asterow Display, the display face, as an installable TrueType font. |
| `fonts/AsterowDisplay-Regular.woff2` | The same font for the web. |
| `specimen.html` | The face and lockup on both surfaces, at 16, 24, 48 and 96 px. |

## Palette

| Name | Hex | Use |
| --- | --- | --- |
| Aubergine | `#4E3A70` | Signature ink |
| Parchment | `#F4EEE7` | Light surface |
| Plum | `#171421` | Dark surface |
| Lavender | `#C3B2EF` | Accent and ink on dark |
| Success | `#A8D9C2` | Success |
| Warning | `#F4CB85` | Warning |

## How it is built

- **Mark:** a forward-leaning arch with an open doorway cut out of the bottom, whose crown is sliced forward: a round back shoulder runs into one straight cut that rises to a sharp corner over the front leg. It is drawn y-up from a baseline: the shoulder has radius 30 around a centre 44 up, and stops 0.4 rad behind the top, where the cut leaves it on its tangent and runs to x = 38, the outer edge of the front leg; the doorway is 22 wide with its arch top at 52. Arcs are cubic Béziers of at most 90 degrees. The outline is then sheared by x' = x + 0.22y, flipped to SVG's y-down and given a 4-unit margin, all baked into the numbers.
- **Font:** each glyph is a set of centre-line strokes (lines, oval arcs, cubic Béziers) offset into outlines. Strokes swell slightly mid-stroke, narrow about 15% toward free ends, which get soft blunt caps, and horizontals run 12% lighter than verticals. Corners are mitred, and a sharp corner is clipped one half-width out. Overlapping contours are left to the nonzero fill rule. Three letters carry the mark's rise toward the front: the A's crossbar and the e's bar step up toward it, and the t's top is cut on a slant like the mark's crown (0.45 of a half-width each side). 105 glyphs: printable ASCII, no-break space, en and em dash, curly quotes, bullet, ellipsis and .notdef. 1000 units to the em, cap height 700, x-height 520, weight 500, simple pair kerning.
- **Files:** the TrueType tables and the WOFF2 container (Brotli from `node:zlib`, glyf and loca untransformed) are written by the script itself, with fixed dates so every build is identical.

On my machine, `bun scripts/make-brand.ts` run from `harness/` rebuilds them, and `bun scripts/make-brand.ts --check` exits 1 and names the file if anything here differs from what the script writes; for the WOFF2 it compares the decompressed tables, so a different Brotli build cannot fail it.

Every outline is constructed from geometry in `scripts/make-brand.ts`, which Claude Code wrote from my written description of the mark and the letters. No image or vector generation model was used, nothing was traced, and nothing was copied from an existing font.

## License

Apache-2.0, like the rest of the harness.
