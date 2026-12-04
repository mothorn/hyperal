// The Hyperal mark: S-HYPER's human-made logo as published at shyper.org/assets/mark.svg (two nested diamonds, four
// links between them, four corner rings, cyan to blue to violet), redrawn as clean geometry. The one copy of its shape:
// brand/make_logos.mjs draws the logos from it.
export const SOURCE = '<!-- Hyperal mark by S-HYPER (shyper.org/assets/mark.svg), redrawn by brand/mark.mjs -->';
export const GRADIENT = '<linearGradient id="g" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="324"><stop offset="0" stop-color="#30bbff"/><stop offset=".5" stop-color="#3d84f0"/><stop offset="1" stop-color="#865cfc"/></linearGradient>';
export const NIGHT = '#04031a';  // shyper.org's night sky, the tile behind the mark

const C = 162;  // the mark sits in a 324-unit square
const OUTER = 152.5, INNER = 88, LINK = [107.8, 62.2], RING = { at: 126, r: 26.5 };

// The mark's shapes in its 324 grid. weight thickens the lines for small sizes; links: false leaves them out (16 px).
export function shapes({ weight = 1, links = true, stroke = 'url(#g)' } = {}) {
  const diamond = (r) => `M${C} ${C - r}L${C + r} ${C}L${C} ${C + r}L${C - r} ${C}Z`;
  const d = LINK.map((v) => v / Math.SQRT2);
  const corners = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
  const link = corners.map(([sx, sy]) => `M${C + sx * d[0]} ${C + sy * d[0]}L${C + sx * d[1]} ${C + sy * d[1]}`).join('');
  const rings = corners.map(([sx, sy]) => `<circle cx="${C + sx * RING.at}" cy="${C + sy * RING.at}" r="${RING.r}"/>`).join('');
  return `<g fill="none" stroke="${stroke}"><path stroke-width="${12 * weight}" d="${diamond(OUTER)}${diamond(INNER)}${links ? link : ''}"/><g stroke-width="${11 * weight}">${rings}</g></g>`;
}
