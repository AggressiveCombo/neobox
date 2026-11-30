// Run: bun test client/src/editor/geom.test.ts
import { expect, test } from "bun:test";
import { convexParts } from "./geom";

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
