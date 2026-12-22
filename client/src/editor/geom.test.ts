// Run: bun test client/src/editor/geom.test.ts
import { expect, test } from "bun:test";
import { area2, convexParts, isConvexCcw, unionLoop } from "./geom";

test("a symmetric bow-tie reports that it crosses itself, not that it has no area", () => {
  const bowTie = [
    { x: 0, y: 0 },
    { x: 2, y: 2 },
    { x: 2, y: 0 },
    { x: 0, y: 2 },
  ];
  expect(() => convexParts(bowTie)).toThrow("The outline crosses itself");
});

test("an asymmetric bow-tie reports that it crosses itself", () => {
  const bowTie = [
    { x: 0, y: 0 },
    { x: 2, y: 2 },
    { x: 2, y: 0 },
    { x: 0, y: 3 },
  ];
  expect(() => convexParts(bowTie)).toThrow("The outline crosses itself");
});

test("a convex square is one part", () => {
  const square = [
    { x: 0, y: 0 },
    { x: 2, y: 0 },
    { x: 2, y: 2 },
    { x: 0, y: 2 },
  ];
  expect(convexParts(square)).toHaveLength(1);
});

test("a jagged outline splits into convex parts that cover it exactly, and they join back into one loop", () => {
  const star = Array.from({ length: 24 }, (_, i) => {
    const a = (i / 24) * Math.PI * 2;
    const r = i % 2 ? 2 : 5;
    return { x: r * Math.cos(a), y: r * Math.sin(a) };
  });
  const parts = convexParts(star);
  expect(parts.every(isConvexCcw)).toBe(true);
  expect(parts.reduce((sum, p) => sum + area2(p), 0)).toBeCloseTo(area2(star), 9);
  // Fewer than the 22 triangles of an ear clipping.
  expect(parts.length).toBeLessThan(22);
  expect(unionLoop(parts)).toHaveLength(24);
});
