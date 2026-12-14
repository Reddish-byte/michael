/**
 * The Creston mark's geometry: the same maths as CrestonLoader (dot → C), shared with the membership icons so
 * Dot, Arc and Crest visibly come from the same mark. k = 0 is the solid dot, k = 1 the full C.
 */
export const CX = 50;
export const CY = 50;
export const GAP = (78 * Math.PI) / 180; // opening of the C, facing right
export const DOT = { r: 0.001, w: 26, rot: -140 };
export const C_SHAPE = { r: 26, w: 12, rot: 0 };

export const lerp = (a: number, b: number, k: number) => a + (b - a) * k;

export const arcPath = (r: number) => {
  const a0 = GAP / 2;
  const a1 = 2 * Math.PI - GAP / 2;
  const x0 = CX + r * Math.cos(a0), y0 = CY + r * Math.sin(a0);
  const x1 = CX + r * Math.cos(a1), y1 = CY + r * Math.sin(a1);
  return `M ${x0.toFixed(3)} ${y0.toFixed(3)} A ${r.toFixed(3)} ${r.toFixed(3)} 0 1 1 ${x1.toFixed(3)} ${y1.toFixed(3)}`;
};

/** The mark at morph position k (0 dot … 1 C): SVG path, stroke width and rotation. */
export const markAt = (k: number) => ({ d: arcPath(lerp(DOT.r, C_SHAPE.r, k)), width: lerp(DOT.w, C_SHAPE.w, k), rotate: lerp(DOT.rot, C_SHAPE.rot, k) });
