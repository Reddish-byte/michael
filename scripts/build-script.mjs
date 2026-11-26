// Builds the handwritten "Michael" from Great Vibes glyph outlines, one SVG path per contour,
// so the hero can draw the letters stroke by stroke (iPhone "hello" style).
import fs from 'node:fs';
import opentype from 'opentype.js';

const buf = fs.readFileSync('node_modules/@fontsource/great-vibes/files/great-vibes-latin-400-normal.woff');
const font = opentype.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const SIZE = 200, WORD = process.argv[2] || 'Michael';
const r1 = (n) => (Math.round(n * 10) / 10).toString();
const scale = SIZE / font.unitsPerEm;
const glyphs = Array.from(WORD).map((c) => font.charToGlyph(c));
const contours = []; let x = 0, minY = Infinity, maxY = -Infinity;
glyphs.forEach((g, i) => {
  const p = g.getPath(0, SIZE, SIZE); let cur = [];
  const push = () => { if (cur.length) { contours.push(cur.join('')); cur = []; } };
  for (const c of p.commands) {
    const X = (v) => r1(v + x);
    if (c.type === 'M') { push(); cur.push(`M${X(c.x)} ${r1(c.y)}`); }
    else if (c.type === 'L') cur.push(`L${X(c.x)} ${r1(c.y)}`);
    else if (c.type === 'Q') cur.push(`Q${X(c.x1)} ${r1(c.y1)} ${X(c.x)} ${r1(c.y)}`);
    else if (c.type === 'C') cur.push(`C${X(c.x1)} ${r1(c.y1)} ${X(c.x2)} ${r1(c.y2)} ${X(c.x)} ${r1(c.y)}`);
    else if (c.type === 'Z') cur.push('Z');
    for (const k of ['y', 'y1', 'y2']) if (c[k] != null) { minY = Math.min(minY, c[k]); maxY = Math.max(maxY, c[k]); }
  }
  push();
  let adv = (g.advanceWidth ?? 0) * scale;
  if (glyphs[i + 1]) adv += (Number(font.getKerningValue(g, glyphs[i + 1])) || 0) * scale;
  x += adv;
});
const d = contours.join(' ');
if (/NaN|Infinity/.test(d)) throw new Error('non-finite');
// pad so ascenders/descenders and the glow never clip
const pad = 24; const out = { w: Math.ceil(x) + pad * 2, h: Math.ceil(maxY - minY) + pad * 2, ox: pad, oy: pad - minY, contours };
fs.writeFileSync('src/generated/script-name.json', JSON.stringify(out));
console.log('contours', contours.length, 'w', out.w, 'h', out.h, 'bytes', JSON.stringify(out).length);
