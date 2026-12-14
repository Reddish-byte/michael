// Converts display headings into real glyph outlines (SVG path data) from Manrope ExtraBold.
// The runtime TraceHeading animates a luminous point along these exact contours.
import fs from 'node:fs';
import opentype from 'opentype.js';

const fontFile = 'node_modules/@fontsource/manrope/files/manrope-latin-800-normal.woff';
const buf = fs.readFileSync(fontFile);
const font = opentype.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));

// id -> [desktop lines, mobile lines]
const HEADINGS = {
  hero: [['MICHAEL'], ['MICHAEL']],
  tagline: [['Building beyond', 'the expected.'], ['Building', 'beyond the', 'expected.']],
  about: [['Engineering that', 'feels like design.'], ['Engineering', 'that feels', 'like design.']],
  build: [['What I build'], ['What I', 'build']],
  work: [['Selected work'], ['Selected', 'work']],
  trust: [['Built to', 'be trusted.'], ['Built to', 'be trusted.']],
  lab: [['The lab'], ['The lab']],
  reel: [['The reel'], ['The reel']],
  business: [['Built for', 'business.'], ['Built for', 'business.']],
  tech: [['Technology'], ['Technology']],
  contact: [['Let’s build', 'something.'], ['Let’s build', 'something.']],
  start: [['Start a', 'project.'], ['Start a', 'project.']],
  welcome: [['Welcome.'], ['Welcome.']],
  signin: [['Sign in.'], ['Sign in.']],
  begin: [['It begins', 'now.'], ['It begins', 'now.']],
  command: [['Command', 'centre.'], ['Command', 'centre.']],
  word_trace: [['Trace'], ['Trace']],
  word_light: [['Light'], ['Light']],
  word_depth: [['Depth'], ['Depth']],
  word_flow: [['Flow'], ['Flow']],
};

const SIZE = 200; // em size used for layout; the SVG scales from the viewBox
const TRACK = -0.025; // tight tracking, in em
const LEAD = 0.98;

// opentype's getPath(x, …) can emit NaN for some glyphs at non-zero x, so glyphs are built at x=0 and shifted here.
const r1 = (n) => (Math.round(n * 10) / 10).toString();
function shiftPath(path, dx) {
  const out = [];
  for (const c of path.commands) {
    const X = (v) => r1(v + dx);
    if (c.type === 'M' || c.type === 'L') out.push(`${c.type}${X(c.x)} ${r1(c.y)}`);
    else if (c.type === 'Q') out.push(`Q${X(c.x1)} ${r1(c.y1)} ${X(c.x)} ${r1(c.y)}`);
    else if (c.type === 'C') out.push(`C${X(c.x1)} ${r1(c.y1)} ${X(c.x2)} ${r1(c.y2)} ${X(c.x)} ${r1(c.y)}`);
    else if (c.type === 'Z') out.push('Z');
  }
  return out.join('');
}

// Manual glyph layout: advance + kerning + tracking, so every coordinate is finite and spacing is under our control.
function setLine(line, y) {
  const glyphs = font.stringToGlyphs(line); let x = 0; const d = [];
  const scale = SIZE / font.unitsPerEm;
  glyphs.forEach((g, i) => {
    d.push(shiftPath(g.getPath(0, y, SIZE), x));
    let adv = (g.advanceWidth ?? 0) * scale;
    if (glyphs[i + 1]) adv += (Number(font.getKerningValue(g, glyphs[i + 1])) || 0) * scale;
    if (g.name === 'space' || line[i] === ' ') adv += 0.09 * SIZE; // a touch of extra word space to offset tight tracking
    x += adv + TRACK * SIZE;
  });
  return { d: d.join(' '), w: x - TRACK * SIZE };
}

function layout(lines) {
  const parts = []; let maxW = 0;
  lines.forEach((line, i) => {
    const y = SIZE * 0.8 + i * SIZE * LEAD; const r = setLine(line, y);
    maxW = Math.max(maxW, r.w); parts.push(r.d);
  });
  if (/NaN|Infinity/.test(parts.join(' '))) throw new Error('Non-finite coordinate in glyph path for: ' + lines.join('|'));
  return { w: Math.ceil(maxW), h: Math.ceil(SIZE * LEAD * lines.length + SIZE * 0.22), ls: parts };
}

const out = {};
for (const [id, [desktop, mobile]] of Object.entries(HEADINGS)) out[id] = { d: layout(desktop), m: layout(mobile) };
fs.mkdirSync('src/generated', { recursive: true });
fs.writeFileSync('src/generated/trace-paths.json', JSON.stringify(out));
console.log('glyph sets:', Object.keys(out).length, 'bytes:', fs.statSync('src/generated/trace-paths.json').size);
