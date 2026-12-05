# /// script
# dependencies = ["fonttools", "uharfbuzz", "resvg-py"]
# ///
"""Draws every Hyperal logo: uv run make_logos.py (from this folder).

Nothing here is drawn by hand or by a model. The mark is Fraunces' capital H (Undercase Type, SIL OFL 1.1) on a
rounded square turned 45 degrees, after S-HYPER STUDIOS' diamond mark, in S-HYPER's own gradient. The name is set in
Fraunces, the small text in Mulish (Vernon Adams, SIL OFL 1.1), shyper.org's typeface. Text is outlined, so the SVGs
need no fonts. Writes hyperal-mark.svg, hyperal-mark-mono.svg (one colour), hyperal-wordmark.svg/.png and the main
models' logos, hyperal-spark-1.0.svg/.png and hyperal-titan-1.0.svg/.png.
"""
import math
import tempfile
import urllib.request
from pathlib import Path

import resvg_py
import uharfbuzz as hb
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen

HERE = Path(__file__).parent
FONTS = {  # google/fonts, pinned so the logos never change under us
    "fraunces": "https://raw.githubusercontent.com/google/fonts/4024282d9b0cffcdb8e3024560862746178d741f/ofl/fraunces/Fraunces%5BSOFT,WONK,opsz,wght%5D.ttf",
    "mulish": "https://raw.githubusercontent.com/google/fonts/8b0a1d0f5983c89bc2b93f1b5fb55f9e252744b5/ofl/mulish/Mulish%5Bwght%5D.ttf",
}
SOURCE = "<!-- Hyperal logo, made by brand/make_logos.py: Fraunces (Undercase Type) and Mulish (Vernon Adams), both SIL OFL 1.1, in S-HYPER STUDIOS' colours -->"
GRADIENT = '<linearGradient id="g" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="324"><stop offset="0" stop-color="#30bbff"/><stop offset=".5" stop-color="#3d84f0"/><stop offset="1" stop-color="#865cfc"/></linearGradient>'
NIGHT, GREY = "#04031a", "#9ba0a6"  # shyper.org's night sky (the PNGs' background) and its small-text grey
C = 162  # the mark sits in a 324-unit square
LOCKUPS = [
    {"file": "hyperal-wordmark"},
    {"file": "hyperal-spark-1.0", "model": "Spark 1.0", "color": "#3d84f0", "sub": "131B · everyday · vision"},
    {"file": "hyperal-titan-1.0", "model": "Titan 1.0", "color": "#865cfc", "sub": "135B · coding · agents"},
]


def load(url, var):
    path = Path(tempfile.gettempdir()) / url.rsplit("/", 1)[1].replace("%5B", "[").replace("%5D", "]")
    if not path.exists():
        urllib.request.urlretrieve(url, path)
    font = hb.Font(hb.Face(hb.Blob.from_file_path(str(path))))
    font.set_variations(var)
    return font


def shape(font, text):
    buf = hb.Buffer()
    buf.add_str(text)
    buf.guess_segment_properties()
    hb.shape(font, buf)
    return buf


def outline(font, text, size, x, y, track=0):
    """SVG path data for text with its baseline at (x, y), and where it ends."""
    buf, k, pen = shape(font, text), size / font.face.upem, SVGPathPen(None, ntos=lambda v: f"{v:.1f}".removesuffix(".0"))
    for info, pos in zip(buf.glyph_infos, buf.glyph_positions):
        font.draw_glyph_with_pen(info.codepoint, TransformPen(pen, (k, 0, 0, -k, x + pos.x_offset * k, y - pos.y_offset * k)))
        x += pos.x_advance * k + track
    return pen.getCommands(), x - track


def diamond(half=158.8, r=36):
    """A square with rounded corners turned 45 degrees about the mark's centre; half is centre to tip before rounding."""
    a, c, s = half / math.sqrt(2), math.cos(math.pi / 4), math.sin(math.pi / 4)
    pt = lambda x, y: f"{C + x * c - y * s:.2f} {C + x * s + y * c:.2f}"
    arc = lambda x, y: f"A{r} {r} 0 0 1 {pt(x, y)}"
    return (f"M{pt(-a + r, -a)}L{pt(a - r, -a)}{arc(a, -a + r)}L{pt(a, a - r)}{arc(a - r, a)}"
            f"L{pt(-a + r, a)}{arc(-a, a - r)}L{pt(-a, -a + r)}{arc(-a + r, -a)}Z")


fraunces = lambda wght: load(FONTS["fraunces"], {"wght": wght, "SOFT": 100, "WONK": 0, "opsz": 144})
heavy, name_font, model_font = fraunces(650), fraunces(600), fraunces(400)
mulish = load(FONTS["mulish"], {"wght": 500})

ext = heavy.get_glyph_extents(shape(heavy, "H").glyph_infos[0].codepoint)
k = 190 / heavy.face.upem
H, _ = outline(heavy, "H", 190, C - (ext.x_bearing + ext.width / 2) * k, C + ext.y_bearing * k / 2)
MARK = f'<path fill="url(#g)" d="{diamond()}"/><path fill="#ffffff" d="{H}"/>'


def svg(width, height, body, defs=GRADIENT, pad=0):
    w, h = width + 2 * pad, height + 2 * pad
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{-pad} {-pad} {w} {h}" width="{w}" height="{h}">{SOURCE}\n<defs>{defs}</defs>\n{body}\n</svg>\n'


def png(width, height, body, file):
    """Half size on the night sky, with a margin."""
    (HERE / file).write_bytes(bytes(resvg_py.svg_to_bytes(svg_string=svg(width, height, body, pad=96), background=NIGHT, zoom=0.5)))


(HERE / "hyperal-mark.svg").write_text(svg(324, 324, MARK))
mono = f'<mask id="h"><path fill="#ffffff" d="{diamond()}"/><path fill="#000000" d="{H}"/></mask>'
(HERE / "hyperal-mark-mono.svg").write_text(svg(324, 324, f'<path fill="currentColor" mask="url(#h)" d="{diamond()}"/>', mono))

for l in LOCKUPS:
    name, end = outline(name_font, "Hyperal", 200, 384, 226, -2)
    body = [MARK, f'<path fill="#ffffff" d="{name}"/>']
    if "model" in l:
        model, end = outline(model_font, l["model"], 200, end + 44, 226, -2)
        sub, sub_end = outline(mulish, l["sub"].upper(), 44, 390, 340, 6)
        body += [f'<path fill="{l["color"]}" d="{model}"/>', f'<path fill="{GREY}" d="{sub}"/>']
        end = max(end, sub_end)
    size = math.ceil(end + 24), 400 if "model" in l else 324
    (HERE / f"{l['file']}.svg").write_text(svg(*size, "\n".join(body)))
    png(*size, "\n".join(body), f"{l['file']}.png")

print("drew hyperal-mark(-mono).svg, the wordmark, and the Spark 1.0 and Titan 1.0 logos (svg + png)")
