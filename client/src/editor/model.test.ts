// Run: bun test client/src/editor/model.test.ts
import { expect, test } from "bun:test";
import { addBody, addJoint, addMarker, bodyGeo, bodyIdAt, circleShape, copyRefs, copyShapes, getList, jointRefusal, moveRefs, moveSharedVertex, patchEntity, pasteClipboard, pasteShapes, removeRefs, setShapeStrokeColour, setShapeStrokeWidth, withStroke } from "./model";
import { BODY, GRAPPLE, JOINT, SHAPE, emptyDoc, flatPoints, list, num } from "./schema";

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
  ], 0);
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
