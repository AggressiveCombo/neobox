// Run: bun test client/src/editor/io.test.ts
import { expect, test } from "bun:test";
import { normalise, parseMap } from "./io";

test("a map with any map key is accepted and keeps its other keys", () => {
  const doc = normalise({ set: { 3: 40 }, extra: 1 });
  expect(doc.extra).toBe(1);
  expect(doc.set).toEqual({ 3: 40 });
  expect(normalise({ b: [] }).set).toEqual({});
});

test("JSON with no map keys is refused, as a file or as decoded text", () => {
  expect(() => normalise({ name: "hitbox", maps: [] })).toThrow("This is not a neobox map.");
  expect(() => parseMap("{}")).toThrow("This is not a neobox map.");
  expect(() => parseMap("[1]")).toThrow("The map is not a JSON object");
});
