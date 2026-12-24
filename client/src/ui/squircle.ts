// A squircle outline as a clip-path: each corner follows |x|^n + |y|^n = 1, so the curve starts and ends without the kink a
// circular corner has where it meets the straight edge. A path, because `corner-shape` exists in Chromium only and
// clip-path's `round` is always circular.

/** 2 is a circle, higher is squarer. */
const EXPONENT = 4;
/** Points per corner: chords of about 5px on the menu's card, within a tenth of a px of the curve. */
const STEPS = 14;

/** One corner from its first edge to its second, as fractions of its box measured from the box's inner corner. */
const CURVE: readonly (readonly [number, number])[] = Array.from({ length: STEPS + 1 }, (_, i) => {
  const t = (i / STEPS) * (Math.PI / 2);
  return [Math.max(0, Math.cos(t)) ** (2 / EXPONENT), Math.sin(t) ** (2 / EXPONENT)] as const;
});

/**
 * The outline of a `w` by `h` px box with corners `right` px wide on its right side and `left` px on its left, ending `cut`
 * px short of its right edge.
 */
export function squircle(w: number, h: number, right: number, left = right, cut = 0): string {
  const r = Math.min(right, h / 2, w / 2);
  const l = Math.min(left, h / 2, w / 2);
  const x = w - cut;
  const pts: string[] = [];
  const add = (px: number, py: number): void => void pts.push(`${px.toFixed(2)} ${py.toFixed(2)}`);
  for (const [a, b] of CURVE) add(x - r + r * b, r - r * a);
  for (const [a, b] of CURVE) add(x - r + r * a, h - r + r * b);
  for (const [a, b] of CURVE) add(l - l * b, h - l + l * a);
  for (const [a, b] of CURVE) add(l - l * a, l - l * b);
  return `path("M${pts.join("L")}Z")`;
}
