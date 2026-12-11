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

- **Mark:** a forward-leaning arch with an open doorway cut out of the bottom and a small angled step along the top. It is drawn y-up from a baseline: the back of the crown has radius 30, the front 36, the step sits 0.45 rad behind vertical and its riser spans 0.1 rad; the doorway is 24 wide with its arch top at 55; the arch springs at 56. Arcs are cubic Béziers of at most 90 degrees. The outline is then sheared by x' = x + 0.22y, flipped to SVG's y-down and given a 4-unit margin, all baked into the numbers.
- **Font:** each glyph is a set of centre-line strokes (lines, oval arcs, cubic Béziers) offset into outlines. Strokes swell slightly mid-stroke, narrow about 15% toward free ends, which get soft blunt caps, and horizontals run 12% lighter than verticals. Corners are mitred, and a sharp corner is clipped one half-width out. Overlapping contours are left to the nonzero fill rule. The capital A is the mark's arch with its crossbar stepping up toward the front. 105 glyphs: printable ASCII, no-break space, en and em dash, curly quotes, bullet, ellipsis and .notdef. 1000 units to the em, cap height 700, x-height 520, weight 500, simple pair kerning.
- **Files:** the TrueType tables and the WOFF2 container (Brotli from `node:zlib`, glyf and loca untransformed) are written by the script itself, with fixed dates so every build is identical.

Regenerate with `bun scripts/make-brand.ts` from `harness/`. `bun scripts/make-brand.ts --check` exits 1 and names the file if anything here differs from what the script writes; for the WOFF2 it compares the decompressed tables, so a different Brotli build cannot fail it.

Every outline is constructed from geometry in `scripts/make-brand.ts`, which Claude Code wrote from my written description of the mark and the letters. No image or vector generation model was used, nothing was traced, and nothing was copied from an existing font.

## License

Apache-2.0, like the rest of the harness.
