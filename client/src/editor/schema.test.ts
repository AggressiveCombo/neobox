// Run: bun test client/src/editor/schema.test.ts
// The editor leaves a field out of a map when it equals the default, so its defaults must be the engine's. These round
// trips go through neobox.wasm, which `bash deploy/build.sh` puts in client/public.
import { expect, test } from "bun:test";
import type { NeoboxExports } from "../engine";
import { mapText, parseMap } from "./io";
import { addBody, addJoint, circleShape, getList, jointBody, patchEntity } from "./model";
import {
  BODY,
  BODY_DEFAULTS,
  CAP,
  CAP_DEFAULTS,
  GRAPPLE,
  GRAPPLE_DEFAULTS,
  JOINT,
  JOINT_DEFAULTS,
  MAP,
  type Obj,
  SETTINGS,
  SETTINGS_DEFAULTS,
  SHAPE,
  SHAPE_DEFAULTS,
  SPAWN,
  SPAWN_DEFAULTS,
  TURRET,
  TURRET_DEFAULTS,
  asObj,
  emptyDoc,
  list,
  num,
  withField,
} from "./schema";

const module = await WebAssembly.instantiate(await Bun.file(new URL("../../public/neobox.wasm", import.meta.url)).arrayBuffer());
const wasm = module.instance.exports as unknown as NeoboxExports;

function call(text: string, run: (ptr: number, len: number) => number): string {
  const data = new TextEncoder().encode(text);
  const ptr = wasm.nb_alloc(data.length);
  new Uint8Array(wasm.memory.buffer, ptr, data.length).set(data);
  const n = run(ptr, data.length);
  wasm.nb_free(ptr, data.length);
  if (n < 0) throw new Error(new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, wasm.nb_error_ptr(), wasm.nb_error_len())));
  return new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, wasm.nb_out_ptr(), n));
}

/** The map after saving it as a map code and opening it again, as the library does. */
const reopen = (doc: Obj): Obj => parseMap(call(call(mapText(doc), wasm.nb_map_encode), wasm.nb_map_decode));

const without = (o: Obj, keys: string[]): Obj => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

/** Bodies 0 and 1, each a circle. */
function twoBodies(): Obj {
  const first = addBody(emptyDoc(), [circleShape(1, 0xff0000)], { x: 4, y: 6 }).doc;
  return addBody(first, [circleShape(1, 0xff0000)], { x: 9, y: 6 }).doc;
}

test("a field written as the editor's default reads back as the engine's default", () => {
  const out = reopen({
    ...emptyDoc(),
    [MAP.bodies]: [{ ...BODY_DEFAULTS, [BODY.id]: 1, [BODY.shapes]: [{ ...SHAPE_DEFAULTS, [SHAPE.kind]: 1, [SHAPE.radius]: 1 }] }],
    [MAP.spawns]: [{ ...SPAWN_DEFAULTS, [SPAWN.x]: 1 }],
    [MAP.turrets]: [{ ...TURRET_DEFAULTS, [TURRET.x]: 1 }],
    [MAP.grapples]: [{ ...GRAPPLE_DEFAULTS, [GRAPPLE.x]: 1 }],
    [MAP.caps]: [{ ...CAP_DEFAULTS, [CAP.x]: 1 }],
    [MAP.settings]: { ...SETTINGS_DEFAULTS },
  });
  // The engine drops what equals its own default; what is left would be a default the two disagree on.
  const body = getList(out, "body")[0]!;
  // The Neobox keys are the editor's own (and the grab's): the engine keeps them as written.
  expect(without(body, [BODY.shapes, BODY.grab, BODY.editorName, BODY.editorLock])).toEqual({ [BODY.id]: 1 });
  expect(without(asObj(list(body, BODY.shapes)[0]), [SHAPE.points])).toEqual({ [SHAPE.kind]: 1, [SHAPE.radius]: 1 });
  expect(getList(out, "spawn")[0]).toEqual({ [SPAWN.x]: 1 });
  expect(getList(out, "turret")[0]).toEqual({ [TURRET.x]: 1 });
  expect(getList(out, "grapple")[0]).toEqual({ [GRAPPLE.x]: 1 });
  expect(getList(out, "cap")[0]).toEqual({ [CAP.x]: 1 });
  expect(out[MAP.settings]).toEqual({});
});

test("a joint the editor writes with only its bodies behaves as the editor shows it", () => {
  const out = getList(reopen({ ...twoBodies(), [MAP.joints]: [{ [JOINT.bodyA]: 0, [JOINT.bodyB]: 1 }] }), "joint")[0]!;
  expect({ ...JOINT_DEFAULTS, ...out }).toEqual({ ...JOINT_DEFAULTS, [JOINT.bodyA]: 0, [JOINT.bodyB]: 1 });
});

test("a joint set to the ground stays there, and one on body 0 stays on body 0", () => {
  const p = { x: 0, y: 0 };
  let doc = addJoint(twoBodies(), { body: 0, p }, { body: 1, p }, 1).doc;
  doc = addJoint(doc, { body: 0, p }, { body: 1, p }, 1).doc;
  doc = patchEntity(doc, { kind: "joint", i: 0 }, { [JOINT.bodyA]: -1 });
  const joints = getList(reopen(doc), "joint");
  expect(joints.map((j) => jointBody(j, "a"))).toEqual([-1, 0]);
});

test("every snap step survives a save, and a new map keeps half a unit", () => {
  const snapOf = (doc: Obj): number => num(asObj(doc[MAP.settings]), SETTINGS.snap, Number(SETTINGS_DEFAULTS[SETTINGS.snap]));
  for (const snap of [0, 0.25, 0.5, 1, 2.5]) {
    const doc = emptyDoc();
    doc[MAP.settings] = withField(asObj(doc[MAP.settings]), SETTINGS.snap, snap, SETTINGS_DEFAULTS);
    expect(snapOf(reopen(doc))).toBe(snap);
  }
  expect(snapOf(reopen(emptyDoc()))).toBe(0.5);
});

test("a negative bounce and the default bounce both survive a save", () => {
  const def = Number(BODY_DEFAULTS[BODY.restitution]);
  for (const bounce of [-0.6, def]) {
    const doc = patchEntity(twoBodies(), { kind: "body", i: 0 }, { [BODY.restitution]: bounce });
    expect(num(getList(reopen(doc), "body")[0]!, BODY.restitution, def)).toBe(bounce);
  }
});
