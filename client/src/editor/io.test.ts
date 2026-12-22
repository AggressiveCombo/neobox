// Run: bun test client/src/editor/io.test.ts
import { expect, test } from "bun:test";
import { fileName, normalise, parseMap } from "./io";

test("a map with any map key is accepted and keeps its other keys", () => {
  const doc = normalise({ set: { 3: 40 }, extra: 1 });
  expect(doc.extra).toBe(1);
  expect(doc.set).toEqual({ 3: 40 });
  expect(normalise({ b: [] }).set).toEqual({});
});

test("a body without an id is body 0, as the encoder leaves it out, and not the ground", () => {
  const doc = parseMap('{"b":[{"2":1},{"1":1},{"1":2}]}');
  expect((doc.b as { 1: number }[]).map((b) => b[1])).toEqual([0, 1, 2]);
});

test("a map title becomes a safe file name", () => {
  expect(fileName('a/b: "c"?')).toBe("a b c.json");
  expect(fileName("..")).toBe("neobox-map.json");
  expect(fileName(null)).toBe("neobox-map.json");
});

test("JSON with no map keys is refused, as a file or as decoded text", () => {
  expect(() => normalise({ name: "hitbox", maps: [] })).toThrow("This is not a neobox map.");
  expect(() => parseMap("{}")).toThrow("This is not a neobox map.");
  expect(() => parseMap("[1]")).toThrow("The map is not a JSON object");
});
