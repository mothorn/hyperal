// Draws every Hyperal logo from the mark (brand/mark.mjs) and the name set in Mulish, shyper.org's typeface:
//   hyperal-mark.svg, hyperal-mark-mono.svg (one colour), hyperal-wordmark.svg/.png,
//   hyperal-spark-1.0.svg/.png, hyperal-titan-1.0.svg/.png (the main duo's release logos)
// Run from this folder: node make_logos.mjs (needs @playwright/test and @fontsource-variable/mulish installed).
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { GRADIENT, NIGHT, SOURCE, shapes } from './mark.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const require = createRequire(`${here}../hyperal-in-browser/package.json`);
const { chromium } = require('@playwright/test');
const font = (await readFile(require.resolve('@fontsource-variable/mulish/files/mulish-latin-wght-normal.woff2'))).toString('base64');
const FACE = `@font-face{font-family:Mulish;font-weight:200 1000;src:url(data:font/woff2;base64,${font}) format("woff2")}`;

const mark = (stroke) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 324 324" width="324" height="324">${SOURCE}\n${stroke ? '' : `<defs>${GRADIENT}</defs>\n`}${shapes(stroke ? { stroke } : {})}\n</svg>\n`;
await writeFile(`${here}hyperal-mark.svg`, mark());
await writeFile(`${here}hyperal-mark-mono.svg`, mark('currentColor'));

// A lockup: the mark, "Hyperal" (and a model name in its colour), and an optional small line under it.
// Widths come from the browser's own text measurement, so each SVG is exactly as wide as its words.
const LOCKUPS = [
  { file: 'hyperal-wordmark' },
  { file: 'hyperal-spark-1.0', model: 'Spark 1.0', color: '#3d84f0', sub: '126B · everyday · vision' },
  { file: 'hyperal-titan-1.0', model: 'Titan 1.0', color: '#865cfc', sub: '222B · coding · agents' },
];
const lockup = (l, width, face = '') => {
  const h = l.sub ? 400 : 324;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${h}" width="${width}" height="${h}">${SOURCE}
<defs>${GRADIENT}${face ? `<style>${face}</style>` : ''}</defs>
${shapes()}
<text x="384" y="226" font-family="Mulish, sans-serif" font-weight="600" font-size="200" letter-spacing="-4" fill="#ffffff">Hyperal${l.model ? `<tspan dx="40" fill="${l.color}" font-weight="400">${l.model}</tspan>` : ''}</text>
${l.sub ? `<text x="390" y="340" font-family="Mulish, sans-serif" font-weight="500" font-size="44" letter-spacing="6" fill="#9ba0a6">${l.sub.toUpperCase()}</text>` : ''}
</svg>
`;
};
const browser = await chromium.launch({ channel: 'chromium' });
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const l of LOCKUPS) {
    await page.setContent(`<body style="margin:0;background:${NIGHT}">${lockup(l, 4000, FACE)}</body>`);
    await page.evaluate(() => document.fonts.ready);
    const right = await page.evaluate(() => Math.max(...[...document.querySelectorAll('text')].map((t) => t.getBBox().x + t.getBBox().width)));
    const width = Math.ceil(right + 60);
    await writeFile(`${here}${l.file}.svg`, lockup(l, width));
    await page.setContent(`<body style="margin:0;background:${NIGHT}"><div style="padding:48px;display:inline-block">${lockup(l, width, FACE).replace(/width="(\d+)" height="(\d+)"/, (_, w, h) => `width="${w / 2}" height="${h / 2}"`)}</div></body>`);
    await page.evaluate(() => document.fonts.ready);
    await page.locator('div').screenshot({ path: `${here}${l.file}.png` });
  }
} finally {
  await browser.close();
}
console.log('drew hyperal-mark(-mono).svg and the wordmark, Spark 1.0 and Titan 1.0 logos (svg + png)');
