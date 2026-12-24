// Run: bun test client/src/editor/model.test.ts
import { expect, test } from "bun:test";
import { addBody, addJoint, addMarker, bodyGeo, bodyIdAt, circleShape, clipText, copyRefs, copyShapes, getList, insertCorner, jointPoint, jointRefusal, mergeBodies, moveRefs, moveSharedVertex, parseClip, patchEntity, pasteClipboard, pasteShapes, polyShapes, removeCorner, removeRefs, setCorner, setJointKind, setShapeStrokeColour, setShapeStrokeWidth, shapeLocal, withStroke } from "./model";
import { convexParts } from "./geom";
import { BODY, GRAPPLE, JOINT, MOTION_DYNAMIC, SHAPE, emptyDoc, flatPoints, list, num } from "./schema";

test("copy and paste bodies remaps body IDs, joints, and grapples with offset", () => {
  let doc = emptyDoc();
  const a = addBody(doc, [circleShape(2, 0xff0000)], { x: 0, y: 0 });
  doc = a.doc;
  const b = addBody(doc, [circleShape(2, 0x00ff00)], { x: 10, y: 0 });
  doc = b.doc;
  const idA = num(getList(doc, "body")[a.index]!, BODY.id, -1);
  const idB = num(getList(doc, "body")[b.index]!, BODY.id, -1);
  // Joint linking A and B (not explicitly selected — should copy automatically with both bodies).
  doc = addJoint(doc, { body: idA, p: { x: 1, y: 0 } }, { body: idB, p: { x: -1, y: 0 } }, 0).doc;
  // Grapple attached to body A.
  const gp = addMarker(doc, "grapple", 2, 3);
  doc = gp.doc;
  getList(doc, "grapple")[gp.index]![GRAPPLE.body] = idA;

  const clip = copyRefs(doc, [
    { kind: "body", i: a.index },
    { kind: "body", i: b.index },
    { kind: "grapple", i: gp.index },
  ], "a");
  expect(clip).not.toBeNull();
  const pasted = pasteClipboard(doc, clip!, 5, -3, true);
  const bodies = getList(pasted.doc, "body");
  expect(bodies.length).toBe(4);
  const newIdA = num(bodies[2]!, BODY.id, -1);
  const newIdB = num(bodies[3]!, BODY.id, -1);
  expect(newIdA).not.toBe(idA);
  expect(newIdB).not.toBe(idB);
  expect(newIdA).not.toBe(newIdB);
  expect(num(bodies[2]!, BODY.x, 0)).toBe(5);
  expect(num(bodies[2]!, BODY.y, 0)).toBe(-3);

  const joints = getList(pasted.doc, "joint");
  expect(joints.length).toBe(2);
  expect(num(joints[1]!, JOINT.bodyA, -1)).toBe(newIdA);
  expect(num(joints[1]!, JOINT.bodyB, -1)).toBe(newIdB);

  const grapples = getList(pasted.doc, "grapple");
  expect(grapples.length).toBe(2);
  expect(num(grapples[1]!, GRAPPLE.body, -1)).toBe(newIdA);
  expect(num(grapples[1]!, GRAPPLE.x, 0)).toBe(7);
  expect(num(grapples[1]!, GRAPPLE.y, 0)).toBe(0);
});

test("copy and paste shapes inside a body and outside as a new body", () => {
  const made = addBody(emptyDoc(), [circleShape(2, 0xff0000)], { x: 4, y: 6 });
  const clip = copyShapes(made.doc, made.index, [0]);
  expect(clip).not.toBeNull();

  const inBody = pasteShapes(made.doc, made.index, clip!, 2, 1);
  expect(inBody.shapes).toEqual([1]);
  const shapes = (getList(inBody.doc, "body")[made.index]![BODY.shapes] as Record<string, unknown>[]);
  expect(shapes.length).toBe(2);
  expect(shapes[1]![SHAPE.x]).toBe(2);
  expect(shapes[1]![SHAPE.y]).toBe(1);

  const asBody = pasteClipboard(made.doc, clip!, 3, 4, true);
  expect(getList(asBody.doc, "body").length).toBe(2);
  expect(asBody.refs).toEqual([{ kind: "body", i: 1 }]);
});

test("removing a body detaches grapples attached to it", () => {
  let doc = emptyDoc();
  const a = addBody(doc, [circleShape(2, 0xff0000)], { x: 0, y: 0 });
  doc = a.doc;
  const b = addBody(doc, [circleShape(2, 0x00ff00)], { x: 10, y: 0 });
  doc = b.doc;
  const idB = bodyIdAt(doc, b.index);
  const gp = addMarker(doc, "grapple", 3, 3);
  doc = patchEntity(gp.doc, { kind: "grapple", i: gp.index }, { [GRAPPLE.body]: idB });

  const kept = removeRefs(doc, [{ kind: "body", i: a.index }]);
  expect(num(getList(kept, "grapple")[0]!, GRAPPLE.body, -1)).toBe(idB);

  const cleared = removeRefs(doc, [{ kind: "body", i: b.index }]);
  expect(num(getList(cleared, "grapple")[0]!, GRAPPLE.body, -1)).toBe(-1);
  expect(getList(cleared, "body").length).toBe(1);
});

test("positions moved by a fractional offset are rounded to 3 decimals", () => {
  const doc = addBody(emptyDoc(), [circleShape(1, 0xff0000)], { x: 0, y: 0 }).doc;
  const moved = moveRefs(doc, [{ kind: "body", i: 0 }], 1.3470873786407767, 0.4004854368932039);
  const body = getList(moved, "body")[0]!;
  expect(num(body, BODY.x, 0)).toBe(1.347);
  expect(num(body, BODY.y, 0)).toBe(0.4);
});

test("joints between the ground and itself, or a body and itself, are refused", () => {
  const p = { x: 0, y: 0 };
  expect(jointRefusal(-1, -1)).toBe("A joint needs at least one body. The ground cannot join to itself.");
  expect(jointRefusal(4, 4)).toBe("A joint cannot join a body to itself.");
  expect(jointRefusal(-1, 4)).toBeNull();
  expect(jointRefusal(4, 5)).toBeNull();
  expect(() => addJoint(emptyDoc(), { body: -1, p }, { body: -1, p }, 0)).toThrow("A joint needs at least one body");
  expect(() => addJoint(emptyDoc(), { body: 4, p }, { body: 4, p }, 0)).toThrow("A joint cannot join a body to itself.");
  expect(getList(addJoint(emptyDoc(), { body: -1, p }, { body: 4, p }, 0).doc, "joint").length).toBe(1);
});

test("moving a shared corner moves it in every shape of the body that has it", () => {
  const sq1 = { [SHAPE.points]: [0, 0, 2, 0, 2, 2] };
  const sq2 = { [SHAPE.points]: [0, 0, 2, 2, 0, 2] };
  const other = { [SHAPE.points]: [5, 5, 6, 5, 6, 6] };
  const doc = addBody(emptyDoc(), [sq1, sq2, other], { x: 10, y: 0 }).doc;

  const moved = moveSharedVertex(doc, 0, { x: 12, y: 2 }, { x: 13, y: 3 });
  const shapes = getList(moved, "body")[0]![BODY.shapes] as Record<string, unknown>[];
  expect(flatPoints(shapes[0]!)).toEqual([0, 0, 2, 0, 3, 3]);
  expect(flatPoints(shapes[1]!)).toEqual([0, 0, 3, 3, 0, 2]);
  expect(shapes[2]).toBe(other);

  expect(moveSharedVertex(doc, 0, { x: 0, y: 0 }, { x: 1, y: 1 })).toBe(doc);
});

test("a shape's outline is written only when set, and is read back by the body geometry", () => {
  expect(SHAPE.outlineWidth in withStroke(circleShape(2, 0xff0000), { width: 0, colour: 0 })).toBe(false);
  const outlined = withStroke(circleShape(2, 0xff0000), { width: 3, colour: 0xff0000 });
  const doc = addBody(emptyDoc(), [outlined], { x: 0, y: 0 }).doc;
  const geo = bodyGeo(getList(doc, "body")[0]!);
  expect(geo.shapes[0]!.outline).toBe(3);
  expect(geo.shapes[0]!.outlineColour).toBe("#ff0000");
});

test("setting an outline edits only that shape, and width 0 removes the outline", () => {
  let doc = addBody(emptyDoc(), [circleShape(2, 0x00ff00), circleShape(1, 0x0000ff)], { x: 0, y: 0 }).doc;
  doc = setShapeStrokeWidth(doc, 0, 1, 2);
  doc = setShapeStrokeColour(doc, 0, 1, 0x123456);
  const shapes = list(getList(doc, "body")[0]!, BODY.shapes);
  expect(SHAPE.outlineWidth in shapes[0]!).toBe(false);
  expect(num(shapes[1]!, SHAPE.outlineWidth, 0)).toBe(2);
  expect(num(shapes[1]!, SHAPE.outlineColor, 0)).toBe(0x123456);
  doc = setShapeStrokeWidth(doc, 0, 1, 0);
  expect(num(list(getList(doc, "body")[0]!, BODY.shapes)[1]!, SHAPE.outlineWidth, 0)).toBe(0);
});

test("a slider gets the original's track on the ground, and moving its body takes the track along", () => {
  let doc = addBody(emptyDoc(), [circleShape(1, 1)], { x: 3, y: 4 }).doc;
  const id = bodyIdAt(doc, 0);
  // Drawn from the body to the ground: the ground still ends up as body A.
  doc = addJoint(doc, { body: id, p: { x: 0, y: 0 } }, { body: -1, p: { x: 9, y: 9 } }, 1).doc;
  doc = setJointKind(doc, 0, 2);
  const j = getList(doc, "joint")[0]!;
  expect([j[JOINT.bodyA], j[JOINT.bodyB]]).toEqual([-1, id]);
  expect([jointPoint(doc, j, "a"), jointPoint(doc, j, "axis")]).toEqual([{ x: -5, y: 4 }, { x: 11, y: 4 }]);
  expect(num(getList(doc, "body")[0]!, BODY.motion, 0)).toBe(MOTION_DYNAMIC);
  const moved = moveRefs(doc, [{ kind: "body", i: 0 }], 2, -1);
  const mj = getList(moved, "joint")[0]!;
  expect([jointPoint(moved, mj, "a"), jointPoint(moved, mj, "axis"), jointPoint(moved, mj, "b")]).toEqual([{ x: -3, y: 3 }, { x: 13, y: 3 }, { x: 5, y: 3 }]);
});

test("a corner is inserted into both pieces that share the edge, and removed from the outline as a whole", () => {
  // An L split in two pieces that share the edge (0,1)-(1,1).
  const outline = [{ x: 0, y: 0 }, { x: 3, y: 0 }, { x: 3, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 3 }, { x: 0, y: 3 }];
  const shapes = polyShapes(convexParts(outline), { x: 0, y: 0 }, 1);
  expect(shapes.length).toBe(2);
  let doc = addBody(emptyDoc(), shapes, { x: 0, y: 0 }).doc;
  const body = () => getList(doc, "body")[0]!;
  const count = () => list(body(), BODY.shapes).map((s) => flatPoints(s).length / 2);
  const before = count();
  // Halve the shared edge, found in the first piece.
  const pts = shapeLocal(list(body(), BODY.shapes)[0]!);
  const other = new Set(shapeLocal(list(body(), BODY.shapes)[1]!).map((p) => `${p.x},${p.y}`));
  const k = pts.findIndex((p, i) => other.has(`${p.x},${p.y}`) && other.has(`${pts[(i + 1) % pts.length]!.x},${pts[(i + 1) % pts.length]!.y}`));
  const a = pts[k]!;
  const b = pts[(k + 1) % pts.length]!;
  doc = insertCorner(doc, 0, 0, k, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  expect(count()).toEqual(before.map((n) => n + 1));
  // Removing an outer corner resplits the outline that is left.
  const corner = shapeLocal(list(body(), BODY.shapes)[0]!).findIndex((p) => p.x === 3 && p.y === 0);
  const made = removeCorner(doc, 0, 0, corner);
  const left = bodyGeo(getList(made.doc, "body")[0]!).shapes.flatMap((s) => s.pts);
  expect(left.some((p) => p.x === 3 && p.y === 0)).toBe(false);
  expect(left.some((p) => p.x === 1 && p.y === 3)).toBe(true);
  expect(() => removeCorner(addBody(emptyDoc(), [{ p: [0, 0, 1, 0, 0, 1] }], { x: 0, y: 0 }).doc, 0, 0, 0)).toThrow("at least 3 corners");
});

test("typing a new place for a corner of a split outline moves it in every piece, without a gap", () => {
  const outline = [{ x: 0, y: 0 }, { x: 3, y: 0 }, { x: 3, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 3 }, { x: 0, y: 3 }];
  const doc = addBody(emptyDoc(), polyShapes(convexParts(outline), { x: 0, y: 0 }, 1), { x: 0, y: 0 }).doc;
  const k = shapeLocal(list(getList(doc, "body")[0]!, BODY.shapes)[0]!).findIndex((p) => p.x === 1 && p.y === 1);
  const corners = bodyGeo(getList(setCorner(doc, 0, 0, k, { x: 0.8, y: 0.8 }), "body")[0]!).shapes.flatMap((s) => s.pts);
  expect(corners.some((p) => p.x === 1 && p.y === 1)).toBe(false);
  expect(corners.filter((p) => p.x === 0.8 && p.y === 0.8).length).toBeGreaterThan(1);
});

test("a shape drawn concave keeps its seams out of the outline", () => {
  const outline = [{ x: 0, y: 0 }, { x: 3, y: 0 }, { x: 3, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 3 }, { x: 0, y: 3 }];
  const doc = addBody(emptyDoc(), polyShapes(convexParts(outline), { x: 0, y: 0 }, 1), { x: 0, y: 0 }).doc;
  const geo = bodyGeo(getList(doc, "body")[0]!);
  const stroked = geo.shapes.flatMap((s) => s.pts.filter((_, i) => !s.inner?.[i]));
  // Every edge of the L is stroked once, and the shared one not at all.
  expect(stroked.length).toBe(geo.shapes.reduce((n, s) => n + s.pts.length, 0) - 2);
});

test("only the editor's own clipboard text is read back", () => {
  const doc = addBody(emptyDoc(), [circleShape(1, 1)], { x: 2, y: 3 }).doc;
  const clip = copyRefs(doc, [{ kind: "body", i: 0 }], "tab:1")!;
  expect(parseClip(clipText(clip))).toEqual(clip);
  expect(parseClip("hello")).toBeNull();
  expect(parseClip("neobox-clip:{\"mode\":\"entities\",\"bodies\":1}")).toBeNull();
  expect(parseClip("neobox-clip:not json")).toBeNull();
});

test("pasting a joint whose second body was deleted puts the ground first, where the game makes a joint", () => {
  let doc = addBody(emptyDoc(), [circleShape(1, 1)], { x: 0, y: 0 }).doc;
  doc = addBody(doc, [circleShape(1, 1)], { x: 6, y: 0 }).doc;
  const [a, b] = [bodyIdAt(doc, 0), bodyIdAt(doc, 1)];
  doc = addJoint(doc, { body: a, p: { x: 1, y: 0 } }, { body: b, p: { x: 0, y: 0 } }, 1).doc;
  const clip = copyRefs(doc, [{ kind: "body", i: 0 }, { kind: "body", i: 1 }], "a")!;
  if (clip.mode !== "entities") throw new Error("entity clip expected");
  // Only the joint, pasted after body B is gone.
  const left = removeRefs(doc, [{ kind: "body", i: 1 }]);
  const pasted = pasteClipboard(left, { ...clip, bodies: [] }, 0, 0, true).doc;
  const j = getList(pasted, "joint")[0]!;
  expect([j[JOINT.bodyA], j[JOINT.bodyB]]).toEqual([-1, a]);
  expect(jointPoint(pasted, j, "b")).toEqual({ x: 1, y: 0 });
  // With both bodies gone there is nothing to hold.
  expect(getList(pasteClipboard(removeRefs(left, [{ kind: "body", i: 0 }]), { ...clip, bodies: [] }, 0, 0, true).doc, "joint")).toEqual([]);
});

test("merging keeps the body selected first, wherever it is in the list", () => {
  let doc = addBody(emptyDoc(), [circleShape(1, 1)], { x: 0, y: 0 }).doc;
  doc = addBody(doc, [circleShape(2, 2)], { x: 10, y: 0 }).doc;
  doc = patchEntity(doc, { kind: "body", i: 1 }, { [BODY.motion]: MOTION_DYNAMIC });
  const second = bodyIdAt(doc, 1);
  const made = mergeBodies(doc, [1, 0]);
  const body = getList(made.doc, "body")[made.index]!;
  expect([getList(made.doc, "body").length, body[BODY.id], body[BODY.motion], list(body, BODY.shapes).length]).toEqual([1, second, MOTION_DYNAMIC, 2]);
});

test("a ground joint pasted from another map keeps the ground end on the ground", () => {
  let doc = addBody(emptyDoc(), [circleShape(1, 1)], { x: 0, y: 0 }).doc;
  doc = addJoint(doc, { body: -1, p: { x: 0, y: -3 } }, { body: bodyIdAt(doc, 0), p: { x: 0, y: 0 } }, 1).doc;
  const clip = copyRefs(doc, [{ kind: "body", i: 0 }], "a")!;
  const pasted = pasteClipboard(emptyDoc(), clip, 2, 0, false).doc;
  const j = getList(pasted, "joint")[0]!;
  expect(j[JOINT.bodyA]).toBe(-1);
  expect(jointPoint(pasted, j, "a")).toEqual({ x: 2, y: -3 });
});
