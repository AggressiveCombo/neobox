// Run: bun test client/src/editor/transform.test.ts
import { expect, test } from "bun:test";
import { addBody, addJoint, addMarker, bodyGeo, bodyIdAt, circleShape, drawOrder, getList, jointPoint, patchEntity } from "./model";
import { alignRefs, distributeRefs, flipRefs, orderBodies, restackBodies, rotateRefs } from "./transform";
import { area2 } from "./geom";
import { BODY, JOINT, SPAWN, emptyDoc, num, type Obj } from "./schema";

/** An L of two convex pieces turned a quarter, so local and world mirroring differ. */
function turnedL(): Obj {
  const shapes = [
    { p: [0, 0, 4, 0, 4, 1, 0, 1], "7": 1 },
    { p: [0, 1, 1, 1, 1, 3, 0, 3], "7": 1 },
  ];
  const made = addBody(emptyDoc(), shapes, { x: 10, y: 5 }, Math.PI / 2);
  return patchEntity(made.doc, { kind: "body", i: 0 }, { [BODY.velocityX]: 3, [BODY.velocityY]: 1, [BODY.pinned]: true, [BODY.pinX]: 2, [BODY.pinY]: 0.5 });
}

const corners = (doc: Obj, i = 0): string[] =>
  bodyGeo(getList(doc, "body")[i]!)
    .shapes.flatMap((s) => s.pts.map((p) => `${p.x.toFixed(4)},${p.y.toFixed(4)}`))
    .sort();

test("flip mirrors a turned body's corners in the world and keeps each piece's winding", () => {
  const doc = turnedL();
  const flipped = flipRefs(doc, [{ kind: "body", i: 0 }], "horizontal", { x: 8, y: 0 });
  const mirrored = corners(doc)
    .map((c) => c.split(",").map(Number) as [number, number])
    .map(([x, y]) => `${(16 - x).toFixed(4)},${y.toFixed(4)}`)
    .sort();
  expect(corners(flipped)).toEqual(mirrored);
  const before = bodyGeo(getList(doc, "body")[0]!).shapes.map((s) => Math.sign(area2(s.pts)));
  const after = bodyGeo(getList(flipped, "body")[0]!).shapes.map((s) => Math.sign(area2(s.pts)));
  expect(after).toEqual(before);
  const b = getList(flipped, "body")[0]!;
  expect(num(b, BODY.velocityX, 0)).toBe(-3);
  expect(num(b, BODY.velocityY, 0)).toBe(1);
  expect(num(b, BODY.pinX, 0)).toBe(-2);
  // Twice is where it started.
  const back = flipRefs(flipped, [{ kind: "body", i: 0 }], "horizontal", { x: 8, y: 0 });
  expect(corners(back)).toEqual(corners(doc));
});

test("flip and swap teams turns a red spawn into a blue one", () => {
  let doc = addMarker(emptyDoc(), "spawn", 2, 0).doc;
  doc = patchEntity(doc, { kind: "spawn", i: 0 }, { [SPAWN.teamFreeForAll]: false, [SPAWN.teamRed]: true });
  const out = flipRefs(doc, [{ kind: "spawn", i: 0 }], "horizontal", { x: 5, y: 0 }, true);
  const s = getList(out, "spawn")[0]!;
  expect(num(s, "1", 0)).toBe(8);
  expect(s[SPAWN.teamRed]).toBeUndefined();
  expect(s[SPAWN.teamBlue]).toBe(true);
});

test("rotate turns corners around the pivot and takes a ground pivot's anchor along", () => {
  let doc = addBody(emptyDoc(), [{ p: [-1, -1, 1, -1, 1, 1, -1, 1] }], { x: 4, y: 0 }).doc;
  const id = bodyIdAt(doc, 0);
  doc = addJoint(doc, { body: id, p: { x: 1, y: 0 } }, { body: -1, p: { x: 5, y: 0 } }, 1).doc;
  // The ground is stored as body A, so the original makes the joint too.
  expect(getList(doc, "joint")[0]![JOINT.bodyA]).toBe(-1);
  const out = rotateRefs(doc, [{ kind: "body", i: 0 }], { x: 0, y: 0 }, Math.PI / 2);
  expect(corners(out)).toEqual(["-1.0000,3.0000", "-1.0000,5.0000", "1.0000,3.0000", "1.0000,5.0000"]);
  const j = getList(out, "joint")[0]!;
  const a = jointPoint(out, j, "a");
  const b = jointPoint(out, j, "b");
  expect([a.x, a.y, b.x, b.y].map((v) => Math.round(v * 1000) / 1000)).toEqual([0, 5, 0, 5]);
});

test("align moves a group as one thing, and distribute evens the gaps", () => {
  let doc = emptyDoc();
  for (const x of [0, 10, 13, 30]) doc = addBody(doc, [circleShape(1, 1)], { x, y: x }).doc;
  doc = patchEntity(doc, { kind: "body", i: 1 }, { [BODY.editorGroup]: 1 });
  doc = patchEntity(doc, { kind: "body", i: 2 }, { [BODY.editorGroup]: 1 });
  const refs = [0, 1, 2, 3].map((i) => ({ kind: "body" as const, i }));
  const left = alignRefs(doc, refs, "left");
  expect(getList(left, "body").map((b) => num(b, BODY.x, 0))).toEqual([0, 0, 3, 0]);
  const spread = distributeRefs(doc, refs, "horizontal");
  // Units span 2, 5 and 2 units from -1 to 31: two gaps of 11.5.
  expect(getList(spread, "body").map((b) => num(b, BODY.x, 0))).toEqual([0, 13.5, 16.5, 30]);
});

test("draw order commands give the game's order with ties broken by map id", () => {
  let doc = emptyDoc();
  for (const x of [0, 1, 20, 1.5]) doc = addBody(doc, [circleShape(2, 1)], { x, y: 0 }).doc;
  const order = (d: Obj): readonly number[] => drawOrder(getList(d, "body"));
  expect(order(doc)).toEqual([0, 1, 2, 3]);
  expect(order(orderBodies(doc, [0], "front"))).toEqual([1, 2, 3, 0]);
  expect(order(orderBodies(doc, [3], "back"))).toEqual([3, 0, 1, 2]);
  // One step forward passes the next body that overlaps, not one far away.
  expect(order(orderBodies(doc, [1], "forward"))).toEqual([0, 2, 3, 1]);
  expect(order(orderBodies(doc, [3], "backward"))).toEqual([0, 3, 1, 2]);
  // A middle place lifts the bodies above out of the way.
  const mid = restackBodies(doc, new Set([3]), 1);
  expect(order(mid)).toEqual([0, 3, 1, 2]);
  expect(restackBodies(doc, new Set([3]), 3)).toBe(doc);
});
