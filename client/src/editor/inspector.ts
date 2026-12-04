// Side panel: the fields of the selected entity, or the map settings when
// nothing is selected. Every field change is one undoable commit. Fields are
// grouped under headings.

import { h } from "../ui/dom";
import { icon, type IconName } from "../ui/icons";
import {
  BODY,
  BODY_DEFAULTS,
  CAP,
  CAP_DEFAULTS,
  GRAPPLE,
  GRAPPLE_DEFAULTS,
  JOINT,
  JOINT_DEFAULTS,
  JOINT_KINDS,
  MAP,
  MOTOR_MODES,
  MOTION_DYNAMIC,
  MOTION_STATIC,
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
  colorHex,
  flag,
  flatPoints,
  hexColor,
  list,
  num,
  shapeColor,
  withField,
} from "./schema";
import { type Ref, getList, isCircle, kindLabel, patchEntity, patchShape, setShapeColor, setShapeOutline, setShapeStrokeColour, shapeOutline } from "./model";

type Value = number | boolean | string;
type Apply = (v: Value) => void;

interface Option {
  value: number | string;
  label: string;
}

interface Field {
  key: string;
  label: string;
  kind: "num" | "bool" | "select" | "colour";
  step?: number;
  min?: number;
  max?: number;
  /** Stored in radians, shown in degrees. */
  deg?: boolean;
  options?: readonly Option[];
  /** Note shown under the row while the value is 0. */
  zeroHint?: string;
  /** The sim ignores this field for the item (its value is kept): the row is disabled. */
  inert?: (o: Obj) => boolean;
  /** Title of an inert row. */
  inertNote?: string;
}

/** A heading and the fields under it. */
type Group = [string, Field[]];

const MOTION: Option[] = [
  { value: 0, label: "Static" },
  { value: 1, label: "Kinematic" },
  { value: 2, label: "Dynamic" },
];

const GROUPS: Option[] = ["a", "b", "c", "d"].map((value) => ({ value, label: value.toUpperCase() }));

const PASS: Option[] = [
  { value: 0, label: "Collides" },
  { value: 1, label: "Passes through" },
  { value: 2, label: "Red passes" },
  { value: 3, label: "Blue passes" },
];

const OBJECTIVES: Option[] = [
  { value: 0, label: "Not an objective" },
  { value: 1, label: "Shared" },
  { value: 2, label: "Red" },
  { value: 3, label: "Blue" },
];

const OBJECTIVE_TARGETS: Option[] = [
  { value: 0, label: "No" },
  { value: 2, label: "Red wins" },
  { value: 3, label: "Blue wins" },
];

/** Capture zones A to G, stored as 0 to 6. */
const ZONES: Option[] = ["A", "B", "C", "D", "E", "F", "G"].map((label, value) => ({ value, label }));

/** Turret bullet shapes, numbered as the sim numbers them. */
const BULLET_SHAPES: Option[] = [
  { value: 0, label: "Round" },
  { value: 1, label: "Rocket" },
  { value: 2, label: "Capsule" },
];

// Field.inert predicates: the sim ignores these fields for the item (see the inert notes).
const motionOf = (o: Obj): number => num(o, BODY.motion, MOTION_STATIC);
const jointKind = (o: Obj): number => num(o, JOINT.kind, 0);
const isStatic = (o: Obj): boolean => motionOf(o) === MOTION_STATIC;
const isNotDynamic = (o: Obj): boolean => motionOf(o) !== MOTION_DYNAMIC;
const noSpring = (o: Obj): boolean => jointKind(o) !== 0;
const noMotor = (o: Obj): boolean => jointKind(o) === 0;
const noLatch = (o: Obj): boolean => jointKind(o) !== 2 || num(o, JOINT.motorMode, 0) !== 3;
const NO_STATIC = "No effect on static bodies";
const NO_STATIC_OR_KINEMATIC = "No effect on static or kinematic bodies";
const NO_SPRING = "Only spring joints use this";
const NO_MOTOR = "Only pivot and slider joints use this";
const NO_LATCH = "Only slider joints in latch mode use this";

const BODY_GROUPS: Group[] = [
  [
    "Position",
    [
      { key: BODY.x, label: "X", kind: "num", step: 0.5 },
      { key: BODY.y, label: "Y", kind: "num", step: 0.5 },
      { key: BODY.angle, label: "Angle (deg)", kind: "num", step: 1, deg: true },
      { key: BODY.motion, label: "Motion", kind: "select", options: MOTION },
      { key: BODY.wrap, label: "Wrap", kind: "bool" },
    ],
  ],
  [
    "Start motion",
    [
      { key: BODY.velocityX, label: "Start velocity X", kind: "num", step: 0.5, inert: isStatic, inertNote: NO_STATIC },
      { key: BODY.velocityY, label: "Start velocity Y", kind: "num", step: 0.5, inert: isStatic, inertNote: NO_STATIC },
      { key: BODY.angularVelocity, label: "Start spin (rad/s)", kind: "num", step: 0.1, inert: isStatic, inertNote: NO_STATIC },
    ],
  ],
  [
    "Material",
    [
      { key: BODY.density, label: "Density", kind: "num", step: 0.1, min: 0, inert: isNotDynamic, inertNote: NO_STATIC_OR_KINEMATIC },
      { key: BODY.restitution, label: "Bounce", kind: "num", step: 0.05, min: 0 },
      { key: BODY.friction, label: "Friction", kind: "num", step: 0.05, min: 0 },
      { key: BODY.linearDamping, label: "Linear damping", kind: "num", step: 0.05, min: 0, inert: isNotDynamic, inertNote: NO_STATIC_OR_KINEMATIC },
      { key: BODY.angularDamping, label: "Angular damping", kind: "num", step: 0.05, min: 0, inert: isNotDynamic, inertNote: NO_STATIC_OR_KINEMATIC },
      { key: BODY.fixedRotation, label: "Fixed rotation", kind: "bool", inert: isNotDynamic, inertNote: NO_STATIC_OR_KINEMATIC },
    ],
  ],
  [
    "Forces",
    [
      { key: BODY.forceX, label: "Force X", kind: "num", step: 0.5, inert: isNotDynamic, inertNote: NO_STATIC_OR_KINEMATIC },
      { key: BODY.forceY, label: "Force Y", kind: "num", step: 0.5, inert: isNotDynamic, inertNote: NO_STATIC_OR_KINEMATIC },
      { key: BODY.torque, label: "Torque", kind: "num", step: 0.5, inert: isNotDynamic, inertNote: NO_STATIC_OR_KINEMATIC },
      { key: BODY.dynamicThreshold, label: "Dynamic threshold", kind: "num", step: 0.1, min: 0 },
      { key: BODY.removalThreshold, label: "Removal threshold", kind: "num", step: 0.1, min: 0 },
    ],
  ],
  [
    "Appearance",
    [
      { key: BODY.zIndex, label: "Z index", kind: "num", step: 1 },
      { key: BODY.parallax, label: "Parallax", kind: "num", step: 0.05 },
      { key: BODY.invisible, label: "Invisible", kind: "bool" },
      { key: BODY.scenery, label: "Scenery: whole body (no physics)", kind: "bool" },
      { key: BODY.lifetime, label: "Lifetime (ticks, -1 = forever)", kind: "num", step: 1 },
    ],
  ],
  [
    "Gameplay",
    [
      { key: BODY.killsPlayers, label: "Kills players", kind: "bool" },
      { key: BODY.damage, label: "Damage", kind: "num", step: 1, min: 0 },
      { key: BODY.freezePlayers, label: "Freeze players", kind: "bool" },
      { key: BODY.noJump, label: "No jump", kind: "bool" },
      { key: BODY.continuousCollision, label: "Bullet", kind: "bool", inert: isNotDynamic, inertNote: NO_STATIC_OR_KINEMATIC },
      { key: BODY.abilityImmune, label: "Immune to abilities", kind: "bool" },
      { key: BODY.checkpoint, label: "Race checkpoint (0 = none, highest = finish)", kind: "num", step: 1, min: 0 },
      { key: BODY.raceObject, label: "Race object", kind: "bool" },
    ],
  ],
  [
    "Objective",
    [
      { key: BODY.objective, label: "Objective", kind: "select", options: OBJECTIVES },
      { key: BODY.objectiveTarget, label: "Objective target", kind: "select", options: OBJECTIVE_TARGETS },
    ],
  ],
  [
    "Collisions",
    [
      { key: BODY.playerPass, label: "Players", kind: "select", options: PASS },
      { key: BODY.projectilePass, label: "Projectiles", kind: "select", options: PASS },
      { key: BODY.group, label: "Group", kind: "select", options: GROUPS },
      { key: BODY.collideA, label: "Collides with group A", kind: "bool" },
      { key: BODY.collideB, label: "Collides with group B", kind: "bool" },
      { key: BODY.collideC, label: "Collides with group C", kind: "bool" },
      { key: BODY.collideD, label: "Collides with group D", kind: "bool" },
    ],
  ],
  [
    "Pinning and zones",
    [
      { key: BODY.pinned, label: "Pinned", kind: "bool" },
      { key: BODY.pinX, label: "Pin X", kind: "num", step: 0.5 },
      { key: BODY.pinY, label: "Pin Y", kind: "num", step: 0.5 },
      { key: BODY.forceZone, label: "Force zone", kind: "bool" },
      { key: BODY.zoneX, label: "Zone X", kind: "num", step: 0.5 },
      { key: BODY.zoneY, label: "Zone Y", kind: "num", step: 0.5 },
    ],
  ],
];

const JOINT_GROUPS: Group[] = [
  [
    "Joint",
    [
      { key: JOINT.kind, label: "Kind", kind: "select", options: JOINT_KINDS },
      { key: JOINT.collideConnected, label: "Bodies collide", kind: "bool" },
      { key: JOINT.latched, label: "Latched", kind: "bool", inert: noLatch, inertNote: NO_LATCH },
      { key: JOINT.drawLine, label: "Show line in game", kind: "bool" },
    ],
  ],
  [
    "Spring",
    [
      { key: JOINT.frequency, label: "Frequency", kind: "num", step: 0.1, min: 0, inert: noSpring, inertNote: NO_SPRING },
      { key: JOINT.damping, label: "Damping", kind: "num", step: 0.05, min: 0, inert: noSpring, inertNote: NO_SPRING },
      { key: JOINT.length, label: "Length", kind: "num", step: 0.5, min: 0, inert: noSpring, inertNote: NO_SPRING },
    ],
  ],
  [
    "Motor",
    [
      { key: JOINT.motorSpeed, label: "Motor speed", kind: "num", step: 0.5, inert: noMotor, inertNote: NO_MOTOR },
      { key: JOINT.maxMotor, label: "Max motor force", kind: "num", step: 1, min: 0, inert: noMotor, inertNote: NO_MOTOR },
      { key: JOINT.motorMode, label: "Motor mode", kind: "select", options: MOTOR_MODES, inert: noMotor, inertNote: NO_MOTOR },
    ],
  ],
];

/** The turret, then its bullet (sim keys 12 to 23). */
const TURRET_GROUPS: Group[] = [
  [
    "Turret",
    [
      {
        key: TURRET.team,
        label: "Team",
        kind: "select",
        options: [
          { value: 1, label: "Free for all" },
          { value: 2, label: "Red" },
          { value: 3, label: "Blue" },
        ],
      },
      { key: TURRET.health, label: "Health", kind: "num", step: 1, min: 1 },
      { key: TURRET.maxHealth, label: "Max health", kind: "num", step: 1, min: 1 },
      { key: TURRET.fireInterval, label: "Fire interval (ticks)", kind: "num", step: 1, min: 1 },
      { key: TURRET.range, label: "Range", kind: "num", step: 0.5, min: 0 },
    ],
  ],
  [
    "Bullet",
    [
      { key: TURRET.bulletVx, label: "Bullet speed", kind: "num", step: 0.5, min: 0, zeroHint: "A speed of 0 fires bullets that do not move." },
      { key: TURRET.bulletSize, label: "Bullet size", kind: "num", step: 0.1, min: 0 },
      { key: TURRET.bulletDensity, label: "Bullet density", kind: "num", step: 0.1, min: 0 },
      { key: TURRET.bulletFriction, label: "Bullet friction", kind: "num", step: 0.05, min: 0 },
      { key: TURRET.bulletRestitution, label: "Bullet bounce", kind: "num", step: 0.05, min: 0 },
      { key: TURRET.bulletLife, label: "Bullet life (ticks)", kind: "num", step: 1, min: 0 },
      { key: TURRET.bulletDamage, label: "Bullet damage", kind: "num", step: 1, min: 0 },
      { key: TURRET.bulletTurnRate, label: "Bullet turn rate", kind: "num", step: 0.1 },
      { key: TURRET.bulletExplodeRadius, label: "Explosion radius", kind: "num", step: 0.5, min: 0 },
      { key: TURRET.bulletBounces, label: "Bullets bounce", kind: "bool" },
      { key: TURRET.bulletShape, label: "Bullet shape", kind: "select", options: BULLET_SHAPES },
      { key: TURRET.bulletLinearDamping, label: "Bullet linear damping", kind: "num", step: 0.05, min: 0 },
    ],
  ],
];

const SPAWN_FIELDS: Field[] = [
  { key: SPAWN.priority, label: "Priority", kind: "num", step: 1 },
  { key: SPAWN.angle, label: "Angle (deg)", kind: "num", step: 1, deg: true },
  {
    key: SPAWN.capSequence,
    label: "Activated by capture zone",
    kind: "select",
    options: [{ value: -2, label: "Not activated" }, ...ZONES],
  },
  { key: SPAWN.teamFreeForAll, label: "Used outside team modes", kind: "bool" },
  { key: SPAWN.teamRed, label: "Used by red team", kind: "bool" },
  { key: SPAWN.teamBlue, label: "Used by blue team", kind: "bool" },
];

const GRAPPLE_FIELDS: Field[] = [{ key: GRAPPLE.range, label: "Range", kind: "num", step: 0.5, min: 0 }];

const CAP_FIELDS: Field[] = [
  { key: CAP.width, label: "Width", kind: "num", step: 0.5, min: 0 },
  { key: CAP.sequence, label: "Sequence", kind: "select", options: [{ value: -1, label: "None" }, ...ZONES] },
  {
    key: CAP.owner,
    label: "Owner",
    kind: "select",
    options: [
      { value: -1, label: "None" },
      { value: 2, label: "Red" },
      { value: 3, label: "Blue" },
    ],
  },
  { key: CAP.captureTime, label: "Capture time (ticks)", kind: "num", step: 1, min: 1 },
];

const MAP_GROUPS: Group[] = [
  [
    "Screen",
    [
      { key: SETTINGS.screenWidth, label: "Screen width", kind: "num", step: 1, min: 1, max: 100 },
      {
        key: SETTINGS.snap,
        label: "Snap",
        kind: "select",
        options: [
          { value: 0, label: "Off" },
          { value: 0.5, label: "0.5 units" },
          { value: 1, label: "1 unit" },
          { value: 2, label: "2 units" },
          { value: 5, label: "5 units" },
          { value: 10, label: "10 units" },
        ],
      },
      {
        key: SETTINGS.aspect,
        label: "View",
        kind: "select",
        options: [
          { value: "classic", label: "Classic 16:10" },
          { value: "wide", label: "Wide 16:9" },
        ],
      },
    ],
  ],
  [
    "Physics",
    [
      { key: SETTINGS.gravity, label: "Gravity", kind: "num", step: 1 },
      { key: SETTINGS.wrap, label: "Wrap players", kind: "bool" },
    ],
  ],
  [
    "Arena",
    [
      { key: SETTINGS.width, label: "Arena width", kind: "num", step: 1, min: 0 },
      { key: SETTINGS.height, label: "Arena height", kind: "num", step: 1, min: 0 },
    ],
  ],
  [
    "Background",
    [
      { key: SETTINGS.colorTop, label: "Background top colour", kind: "colour" },
      { key: SETTINGS.colorBottom, label: "Background bottom colour", kind: "colour" },
      { key: SETTINGS.bgImage, label: "Background image", kind: "num", step: 1, min: 0 },
      { key: SETTINGS.bgScale, label: "Background scale", kind: "num", step: 0.1, min: 0 },
      { key: SETTINGS.bgOffsetX, label: "Background offset X", kind: "num", step: 1 },
      { key: SETTINGS.bgOffsetY, label: "Background offset Y", kind: "num", step: 1 },
      { key: SETTINGS.parallax, label: "Background parallax", kind: "num", step: 0.05, min: 0 },
    ],
  ],
];

/** Shape keys that can be overridden per shape: shape key, label, body key it inherits from. */
const OVERRIDES: [string, string, string][] = [
  [SHAPE.density, "Density", BODY.density],
  [SHAPE.friction, "Friction", BODY.friction],
  [SHAPE.restitution, "Bounce", BODY.restitution],
];

/** Current value of a field, as the input shows it (degrees for angles). */
function readField(o: Obj, f: Field, defaults: Obj): Value {
  const d = defaults[f.key];
  if (f.kind === "bool") return flag(o, f.key, d === true);
  if (typeof d === "string") {
    const v = o[f.key];
    return typeof v === "string" ? v : d;
  }
  const v = num(o, f.key, typeof d === "number" ? d : 0);
  return f.deg ? wrapDeg((v * 180) / Math.PI) : v;
}

/** Stored form of an input value: degrees back to radians, floats rounded to shed float noise. */
function stored(f: Field, v: Value): Value {
  if (typeof v !== "number") return v;
  const x = f.deg ? (v * Math.PI) / 180 : v;
  return Math.round(x * 1e6) / 1e6;
}

/** Wraps degrees to [0, 360), rounded to shed float noise. */
function wrapDeg(d: number): number {
  const r = Math.round(d * 1e6) / 1e6;
  return ((r % 360) + 360) % 360;
}

/** A typed number as it commits: angles wrap to [0, 360), other numbers clamp to the field's range. */
function committed(f: Field, n: number): number {
  if (f.deg) return wrapDeg(n);
  let x = n;
  if (f.min !== undefined) x = Math.max(f.min, x);
  if (f.max !== undefined) x = Math.min(f.max, x);
  return x;
}

/** A number as an input shows it, rounded to shed float noise. */
function displayNumber(v: number): string {
  return String(Math.round(v * 1e6) / 1e6);
}

function fieldRow(f: Field, value: Value, apply: Apply, mixed = false, inert = false): HTMLElement {
  // A commit writes one value to every item it edits, so a mixed field agrees afterwards. The panel is not rebuilt while focus stays inside it, so the row settles itself.
  let isMixed = mixed;
  let shown = Number(value);
  const name = h("span", f.kind === "bool" ? null : { class: "field-label" }, mixed ? `${f.label} (mixed)` : f.label);
  const title = inert ? f.inertNote : undefined;
  const settle = (): void => {
    if (!isMixed) return;
    isMixed = false;
    name.textContent = f.label;
  };
  if (f.kind === "bool") {
    const input = h("input", {
      type: "checkbox",
      role: "switch",
      checked: !mixed && value === true,
      disabled: inert,
      onchange: (e: Event) => {
        apply((e.target as HTMLInputElement).checked);
        input.indeterminate = false;
        settle();
      },
    });
    if (mixed) input.indeterminate = true;
    return h("label", { class: "check", title }, input, name);
  }
  if (f.kind === "select") {
    const sel = h(
      "select",
      {
        "aria-label": f.label,
        disabled: inert,
        onchange: (e: Event) => {
          const picked = (e.target as HTMLSelectElement).value;
          const opt = (f.options ?? []).find((o) => String(o.value) === picked);
          if (!opt) return;
          apply(opt.value);
          settle();
        },
      },
      ...(mixed ? [h("option", { value: "__mixed__", disabled: true }, "Mixed…")] : []),
      ...(f.options ?? []).map((o) => h("option", { value: String(o.value) }, o.label)),
    );
    sel.value = mixed ? "__mixed__" : String(value);
    return h("label", { class: "field", title }, name, sel);
  }
  if (f.kind === "colour") {
    const input = h("input", {
      type: "color",
      class: "editor-colour",
      value: colorHex(Number(value)),
      disabled: inert,
      onchange: (e: Event) => apply(hexColor((e.target as HTMLInputElement).value)),
    });
    return h("label", { class: "field", title }, name, input);
  }
  const input = h("input", {
    type: "number",
    step: f.step ?? "any",
    min: f.min,
    max: f.max,
    value: mixed ? "" : displayNumber(Number(value)),
    placeholder: mixed ? "Mixed" : undefined,
    inputmode: "decimal",
    disabled: inert,
    onchange: (e: Event) => {
      const el = e.target as HTMLInputElement;
      const n = Number(el.value);
      if (el.value.trim() === "" || !Number.isFinite(n)) {
        el.value = isMixed ? "" : displayNumber(shown);
        return;
      }
      const v = committed(f, n);
      apply(v);
      shown = v;
      el.value = displayNumber(v);
      settle();
    },
  });
  return h("label", { class: "field", title }, name, input);
}

/** A field's row, with its note under it while the value is 0. */
function fieldRows(f: Field, value: Value, apply: Apply, mixed = false, inert = false): HTMLElement[] {
  if (f.zeroHint === undefined) return [fieldRow(f, value, apply, mixed, inert)];
  const note = h("p", { class: "hint" }, f.zeroHint);
  note.style.display = !mixed && value === 0 ? "" : "none";
  const row = fieldRow(
    f,
    value,
    (v) => {
      apply(v);
      note.style.display = v === 0 ? "" : "none";
    },
    mixed,
    inert,
  );
  return [row, note];
}

/** Whether `f` has no effect on every item in `items`. */
function inertAll(f: Field, items: readonly Obj[]): boolean {
  const pred = f.inert;
  return pred !== undefined && items.length > 0 && items.every((o) => pred(o));
}

/** Shared value across `items` for field `f`, plus whether the items disagree. */
function readMultiField(items: readonly Obj[], f: Field, defaults: Obj): { value: Value; mixed: boolean } {
  const first = readField(items[0] ?? {}, f, defaults);
  for (let i = 1; i < items.length; i++) {
    if (readField(items[i]!, f, defaults) !== first) return { value: first, mixed: true };
  }
  return { value: first, mixed: false };
}

/** Field rows under their headings for multiple selected entities of the same kind. */
function multiFieldGroups(gs: readonly Group[], items: readonly Obj[], defaults: Obj, set: (f: Field, v: Value) => void): HTMLElement[] {
  return gs.map(([title, fs]) =>
    h(
      "section",
      { class: "inspector-group" },
      h("h3", null, icon(GROUP_ICONS[title] ?? "pencil-ruler", 20), title),
      ...fs.flatMap((f) => {
        const { value, mixed } = readMultiField(items, f, defaults);
        return fieldRows(f, value, (v) => set(f, v), mixed, inertAll(f, items));
      }),
    ),
  );
}

const KIND_ICONS: Record<string, IconName> = {
  body: "square",
  joint: "link-2",
  spawn: "flag",
  turret: "crosshair",
  grapple: "anchor",
  cap: "target",
};

const GROUP_ICONS: Record<string, IconName> = {
  Position: "move-up",
  "Start motion": "play",
  Material: "hand",
  Forces: "zap",
  Appearance: "palette",
  Gameplay: "swords",
  Objective: "target",
  Collisions: "layout-grid",
  "Pinning and zones": "anchor",
  Joint: "link-2",
  Spring: "repeat",
  Motor: "rotate-cw",
  Turret: "crosshair",
  Bullet: "send",
  Screen: "monitor",
  Physics: "gauge",
  Spawn: "flag",
  "Capture zone": "target",
  Grapple: "anchor",
};

/** Field rows under their headings. `item` is read through `defaults`; `set` gets each change. */
function fieldGroups(gs: readonly Group[], item: Obj, defaults: Obj, set: (f: Field, v: Value) => void): HTMLElement[] {
  return gs.map(([title, fs]) =>
    h(
      "section",
      { class: "inspector-group" },
      h("h3", null, icon(GROUP_ICONS[title] ?? "pencil-ruler", 20), title),
      ...fs.flatMap((f) => fieldRows(f, readField(item, f, defaults), (v) => set(f, v), false, inertAll(f, [item]))),
    ),
  );
}

/** A group section: its heading, then the rows. */
function section(title: string, rows: (Node | string | false | null | undefined)[]): HTMLElement {
  return h("section", { class: "inspector-group" }, h("h3", null, icon(GROUP_ICONS[title] ?? "pencil-ruler", 20), title), ...rows);
}

/** A map edit: takes the current map and returns the next one. */
export type Edit = (doc: Obj) => Obj;
/** Fields commit edits, not maps: an edit runs at commit time against the map then, so a commit after another edit keeps that edit. */
type Commit = (edit: Edit) => void;

export interface InspectorOpts {
  doc: Obj;
  sel: readonly Ref[];
  /** Apply `edit` to the current map as one undo step. It runs synchronously. */
  commit(edit: Edit): void;
  /** Delete the selected entities. */
  remove(): void;
  /** Merge the selected bodies, as the toolbar's Merge does. */
  merge(): void;
  /** Body being edited in place and its selected shapes, if any. */
  scope?: { index: number; shapes: readonly number[] } | null;
}

/** The inspector content for the current selection. */
export function renderInspector(o: InspectorOpts): HTMLElement {
  const { doc, sel } = o;
  if (o.scope) {
    const body = getList(doc, "body")[o.scope.index];
    if (body) return scopeInspector(doc, o.scope.index, body, o.scope.shapes, o.commit, o.remove);
  }
  if (sel.length === 0) return mapSettings(doc, o.commit);
  if (sel.length > 1) {
    return multiInspector(doc, sel, o.commit, o.merge, o.remove);
  }
  const ref = sel[0]!;
  const item = getList(doc, ref.kind)[ref.i];
  if (!item) return mapSettings(doc, o.commit);
  const apply = (patch: Obj): void => o.commit((d) => patchEntity(d, ref, patch));
  const setField = (f: Field, v: Value): void => apply({ [f.key]: stored(f, v) });
  const fields = (fs: Field[], defaults: Obj): HTMLElement[] => fs.flatMap((f) => fieldRows(f, readField(item, f, defaults), (v) => setField(f, v)));

  const children: (Node | string | false | null | undefined)[] = [
    // bodies go by their map id: the id joints and grapple points refer to
    h("h2", { class: "inspector-title" }, icon(KIND_ICONS[ref.kind] ?? "pencil-ruler", 20), ref.kind === "body" ? `Body ${num(item, BODY.id, ref.i)}` : `${kindLabel(ref.kind)} ${ref.i + 1}`),
  ];
  if (ref.kind === "body") {
    children.push(...fieldGroups(BODY_GROUPS, item, BODY_DEFAULTS, setField), shapesBlock(doc, ref.i, o.commit));
  } else if (ref.kind === "joint") {
    const connectField: Field = {
      key: JOINT.bodyA,
      label: "Connected to",
      kind: "select",
      options: [
        { value: -1, label: "Ground" },
        ...getList(doc, "body").map((b) => ({ value: num(b, BODY.id, -1), label: `Body ${num(b, BODY.id, -1)}` })),
      ],
    };
    // Hitbox starts a ground joint's anchor where the joint's own body (key 8) sits, and zeroes it otherwise.
    const connectTo = (id: number): void => {
      const own = getList(doc, "body").find((b) => num(b, BODY.id, -1) === num(item, JOINT.bodyB, -1));
      const at = id === -1 && own ? { x: num(own, BODY.x, 0), y: num(own, BODY.y, 0) } : { x: 0, y: 0 };
      apply({ [JOINT.bodyA]: id, [JOINT.anchorAX]: at.x, [JOINT.anchorAY]: at.y });
    };
    children.push(
      h("p", { class: "hint" }, `Joins ${anchorName(num(item, JOINT.bodyA, -1))} and ${anchorName(num(item, JOINT.bodyB, -1))}`),
      section("Connection", fieldRows(connectField, num(item, JOINT.bodyA, -1), (v) => connectTo(Number(v)))),
      ...fieldGroups(JOINT_GROUPS, item, JOINT_DEFAULTS, setField),
    );
  } else if (ref.kind === "spawn") {
    // A spawn with no team ticked is used only as a team fallback; say so in the inspector.
    const used = flag(item, SPAWN.teamFreeForAll, true) || flag(item, SPAWN.teamRed, false) || flag(item, SPAWN.teamBlue, false);
    children.push(
      ...(used ? [] : [h("p", { class: "hint" }, "No team is ticked. This spawn is used only in team modes, and only when a team has no spawn of its own.")]),
      section("Spawn", [
        ...fields(SPAWN_FIELDS, SPAWN_DEFAULTS),
      ]),
    );
  } else if (ref.kind === "turret") {
    children.push(...fieldGroups(TURRET_GROUPS, item, TURRET_DEFAULTS, setField));
  } else if (ref.kind === "grapple") {
    const attach: Field = {
      key: GRAPPLE.body,
      label: "Attached to",
      kind: "select",
      options: [
        { value: -1, label: "Nothing (static)" },
        ...getList(doc, "body").map((b) => ({ value: num(b, BODY.id, -1), label: `Body ${num(b, BODY.id, -1)}` })),
      ],
    };
    children.push(section("Grapple", fields([...GRAPPLE_FIELDS, attach], GRAPPLE_DEFAULTS)));
  } else {
    children.push(section("Capture zone", fields(CAP_FIELDS, CAP_DEFAULTS)));
  }
  children.push(h("button", { type: "button", class: "danger", onclick: o.remove }, icon("trash-2", 18), "Delete"));
  return h("div", { class: "inspector" }, ...children);
}

function anchorName(id: number): string {
  return id < 0 ? "the ground" : `body ${id}`;
}

/** Bulk property editor when multiple top-level entities are selected. */
function multiInspector(doc: Obj, sel: readonly Ref[], commit: Commit, merge: () => void, remove: () => void): HTMLElement {
  const byKind = new Map<Ref["kind"], Ref[]>();
  for (const r of sel) {
    const arr = byKind.get(r.kind);
    if (arr) arr.push(r);
    else byKind.set(r.kind, [r]);
  }
  const singleKind = byKind.size === 1 ? sel[0]!.kind : null;
  const bodyRefs = byKind.get("body") ?? [];
  const bodies = bodyRefs.map((r) => r.i);

  const patchAll = (refs: readonly Ref[], patch: Obj): void =>
    commit((d) => refs.reduce((acc, r) => patchEntity(acc, r, patch), d));
  const setAllField = (refs: readonly Ref[]) => (f: Field, v: Value): void => patchAll(refs, { [f.key]: stored(f, v) });

  const children: (Node | string | false | null | undefined)[] = [
    h("h2", { class: "inspector-title" }, icon(singleKind ? (KIND_ICONS[singleKind] ?? "pencil-ruler") : "pencil-ruler", 20), `${sel.length} selected`),
    h(
      "p",
      { class: "hint" },
      singleKind
        ? "Edits below apply to all selected items in one step."
        : [...byKind.entries()].map(([k, rs]) => `${rs.length} ${kindLabel(k).toLowerCase()}${rs.length === 1 ? "" : "s"}`).join(", ") + ".",
    ),
  ];

  // Colour picker + merge action whenever multiple bodies are selected (or bodies are part of a mixed selection).
  if (bodies.length > 0) {
    const bodyObjs = bodies.map((bi) => getList(doc, "body")[bi]).filter((b): b is Obj => b !== undefined);
    const allColours: string[] = [];
    for (const b of bodyObjs) {
      for (const s of list(b, BODY.shapes)) allColours.push(shapeColor(asObj(s)));
    }
    const firstHex = allColours[0] ?? "#ffffff";
    const mixedCol = allColours.some((c) => c !== firstHex);
    const colourInput = h("input", {
      type: "color",
      class: "editor-colour",
      value: firstHex,
      "aria-label": "Shape colour for all selected bodies",
      onchange: (e: Event) => {
        const hex = hexColor((e.target as HTMLInputElement).value);
        commit((d) => {
          let next = d;
          for (const bi of bodies) {
            const b = getList(next, "body")[bi];
            if (!b) continue;
            const nShapes = list(b, BODY.shapes).length;
            for (let si = 0; si < nShapes; si++) next = setShapeColor(next, bi, si, hex);
          }
          return next;
        });
      },
    });
    children.push(
      h("label", { class: "field shape-row" }, h("span", { class: "field-label" }, mixedCol ? "Shape colour (mixed)" : "Shape colour"), colourInput),
    );
    if (singleKind === "body" && bodies.length > 1) {
      children.push(h("button", { type: "button", onclick: () => merge() }, icon("combine", 18), "Merge bodies"));
    }
    if (bodyObjs.length > 0) {
      if (singleKind !== "body") {
        children.push(h("p", { class: "hint" }, `Editing properties for ${bodyObjs.length} selected ${bodyObjs.length === 1 ? "body" : "bodies"}:`));
      }
      children.push(...multiFieldGroups(BODY_GROUPS, bodyObjs, BODY_DEFAULTS, setAllField(bodyRefs)));
    }
  } else if (singleKind === "joint") {
    const items = sel.map((r) => getList(doc, "joint")[r.i]).filter((x): x is Obj => x !== undefined);
    children.push(...multiFieldGroups(JOINT_GROUPS, items, JOINT_DEFAULTS, setAllField(sel)));
  } else if (singleKind === "spawn") {
    const items = sel.map((r) => getList(doc, "spawn")[r.i]).filter((x): x is Obj => x !== undefined);
    children.push(
      section("Spawn", [
        ...SPAWN_FIELDS.flatMap((f) => {
          const { value, mixed } = readMultiField(items, f, SPAWN_DEFAULTS);
          return fieldRows(f, value, (v) => setAllField(sel)(f, v), mixed);
        }),
      ]),
    );
  } else if (singleKind === "turret") {
    const items = sel.map((r) => getList(doc, "turret")[r.i]).filter((x): x is Obj => x !== undefined);
    children.push(...multiFieldGroups(TURRET_GROUPS, items, TURRET_DEFAULTS, setAllField(sel)));
  } else if (singleKind === "grapple") {
    const items = sel.map((r) => getList(doc, "grapple")[r.i]).filter((x): x is Obj => x !== undefined);
    const attach: Field = {
      key: GRAPPLE.body,
      label: "Attached to",
      kind: "select",
      options: [
        { value: -1, label: "Nothing (static)" },
        ...getList(doc, "body").map((b) => ({ value: num(b, BODY.id, -1), label: `Body ${num(b, BODY.id, -1)}` })),
      ],
    };
    children.push(
      section(
        "Grapple",
        [...GRAPPLE_FIELDS, attach].flatMap((f) => {
          const { value, mixed } = readMultiField(items, f, GRAPPLE_DEFAULTS);
          return fieldRows(f, value, (v) => setAllField(sel)(f, v), mixed);
        }),
      ),
    );
  } else if (singleKind === "cap") {
    const items = sel.map((r) => getList(doc, "cap")[r.i]).filter((x): x is Obj => x !== undefined);
    children.push(
      section(
        "Capture zone",
        CAP_FIELDS.flatMap((f) => {
          const { value, mixed } = readMultiField(items, f, CAP_DEFAULTS);
          return fieldRows(f, value, (v) => setAllField(sel)(f, v), mixed);
        }),
      ),
    );
  }

  children.push(h("button", { type: "button", class: "danger", onclick: remove }, icon("trash-2", 18), "Delete"));
  return h("div", { class: "inspector" }, ...children);
}

/** The inspector while editing inside a body: the selected shape's fields, or the body's shape list when none is selected. */
function scopeInspector(doc: Obj, bi: number, body: Obj, shapes: readonly number[], commit: Commit, remove: () => void): HTMLElement {
  if (shapes.length === 0) {
    return h(
      "div",
      { class: "inspector" },
      h("h2", { class: "inspector-title" }, icon("square", 20), `Body ${num(body, BODY.id, bi)}`),
      h("p", { class: "hint" }, "Click a shape to edit it."),
      shapesBlock(doc, bi, commit),
    );
  }
  const del = h("button", { type: "button", class: "danger", onclick: remove }, icon("trash-2", 18), "Delete");
  if (shapes.length > 1) {
    const allShapes = list(body, BODY.shapes);
    const picked = shapes.map((si) => asObj(allShapes[si] ?? {}));
    const allCircles = picked.every(isCircle);
    const allPolys = picked.every((s) => !isCircle(s));
    const colours = picked.map(shapeColor);
    const firstHex = colours[0] ?? "#ffffff";
    const mixedCol = colours.some((c) => c !== firstHex);
    const colour = h("input", {
      type: "color",
      class: "editor-colour",
      value: firstHex,
      "aria-label": "Colour for all selected shapes",
      onchange: (e: Event) => {
        const hex = hexColor((e.target as HTMLInputElement).value);
        commit((d) => shapes.reduce((acc, si) => setShapeColor(acc, bi, si, hex), d));
      },
    });
    const outlines = picked.map((s) => colorHex(num(s, SHAPE.outlineColor, 0)));
    const outlineMixed = outlines.some((c) => c !== outlines[0]);
    const outlineColour = h("input", {
      type: "color",
      class: "editor-colour",
      value: outlines[0] ?? "#ffffff",
      "aria-label": "Outline colour for the selected shapes",
      onchange: (e: Event) => {
        const hex = hexColor((e.target as HTMLInputElement).value);
        commit((d) => shapes.reduce((acc, si) => setShapeStrokeColour(acc, bi, si, hex), d));
      },
    });
    const fs: Field[] = [
      { key: SHAPE.x, label: "Offset X", kind: "num", step: 0.5 },
      { key: SHAPE.y, label: "Offset Y", kind: "num", step: 0.5 },
      ...(allCircles ? [{ key: SHAPE.radius, label: "Radius", kind: "num" as const, step: 0.5, min: 0 }] : []),
      ...(allPolys ? [{ key: SHAPE.closed, label: "Closed", kind: "bool" as const }] : []),
      { key: SHAPE.noPhysics, label: "Scenery: this shape only (no physics)", kind: "bool" },
      { key: SHAPE.zIndex, label: "Z index within body", kind: "num", step: 1 },
      { key: SHAPE.outlineWidth, label: "Outline width (0 = none)", kind: "num", step: 0.5, min: 0 },
    ];
    return h(
      "div",
      { class: "inspector" },
      h("h2", { class: "inspector-title" }, icon("pentagon", 20), `${shapes.length} shapes selected`),
      h("p", { class: "hint" }, "Edits below apply to all selected shapes in one step."),
      h("label", { class: "field shape-row" }, h("span", { class: "field-label" }, mixedCol ? "Colour (mixed)" : "Colour"), colour),
      h("label", { class: "field shape-row" }, h("span", { class: "field-label" }, outlineMixed ? "Outline colour (mixed)" : "Outline colour"), outlineColour),
      ...fs.map((f) => {
        const { value, mixed } = readMultiField(picked, f, SHAPE_DEFAULTS);
        return fieldRow(
          f,
          value,
          (v) => commit((d) => shapes.reduce((acc, si) => patchShape(acc, bi, si, { [f.key]: stored(f, v) }), d)),
          mixed,
        );
      }),
      del,
    );
  }
  const si = shapes[0]!;
  return h(
    "div",
    { class: "inspector" },
    h("h2", { class: "inspector-title" }, icon("pentagon", 20), `Shape ${si + 1} in body ${num(body, BODY.id, bi)}`),
    shapeBlock(bi, body, si, asObj(list(body, BODY.shapes)[si] ?? {}), commit),
    del,
  );
}

/** Editable rows for every shape of a body. A shape's rows are built when its disclosure first opens, so a selection with many shapes does not rebuild them all. A lone shape starts open. */
function shapesBlock(doc: Obj, bodyIdx: number, commit: Commit): HTMLElement {
  const body = getList(doc, "body")[bodyIdx] ?? {};
  const shapes = list(body, BODY.shapes);
  const lone = shapes.length === 1;
  return h(
    "section",
    { class: "inspector-group inspector-shapes" },
    h("h3", null, icon("pentagon", 20), `Shapes (${shapes.length})`),
    ...shapes.map((s, si) => {
      const shape = asObj(s);
      const details = h("details", { class: "inspector-shape-details", open: lone }, h("summary", null, `Shape ${si + 1}`));
      let built = false;
      const build = (): void => {
        if (built || !details.open) return;
        built = true;
        details.append(shapeBlock(bodyIdx, body, si, shape, commit));
      };
      details.addEventListener("toggle", build);
      build();
      return details;
    }),
  );
}

/** Numeric X/Y fields for each point of a polygon shape: the keyboard route to the vertex drag. Shape-relative, like the stored outline. */
function pointFields(bodyIdx: number, si: number, shape: Obj, commit: Commit): HTMLElement {
  const outline = shapeOutline(shape);
  const axis = (k: number, which: "x" | "y", value: number): HTMLElement => {
    let shown = value;
    const input = h("input", {
      type: "number",
      step: 0.5,
      value: String(Math.round(value * 1e6) / 1e6),
      "aria-label": `Point ${k + 1} ${which.toUpperCase()}`,
      onchange: (e: Event) => {
        const el = e.target as HTMLInputElement;
        const n = Number(el.value);
        if (el.value.trim() === "" || !Number.isFinite(n)) {
          el.value = displayNumber(shown);
          return;
        }
        try {
          commit((d) => {
            const pts = shapeOutline(shapeAt(d, bodyIdx, si));
            const q = pts[k]!;
            const moved = which === "x" ? { x: n, y: q.y } : { x: q.x, y: n };
            return setShapeOutline(d, bodyIdx, si, pts.map((p, i) => (i === k ? moved : p)));
          });
          shown = n;
        } catch {
          // Not a simple polygon: keep the stored outline and show it again.
          el.value = displayNumber(shown);
        }
      },
    });
    return h("label", { class: "field point-field" }, h("span", { class: "field-label" }, which.toUpperCase()), input);
  };
  return h(
    "details",
    { class: "inspector-points" },
    h("summary", null, `Points (${outline.length})`),
    ...outline.map((p, k) => h("div", { class: "point-row" }, h("span", { class: "field-label" }, `Point ${k + 1}`), axis(k, "x", p.x), axis(k, "y", p.y))),
  );
}

/** The stored shape `si` of body `bodyIdx` in `doc`, or an empty object. */
function shapeAt(doc: Obj, bodyIdx: number, si: number): Obj {
  return asObj(list(getList(doc, "body")[bodyIdx] ?? {}, BODY.shapes)[si] ?? {});
}

function shapeBlock(bodyIdx: number, body: Obj, si: number, shape: Obj, commit: Commit): HTMLElement {
  const set = (patch: Obj): void => commit((d) => patchShape(d, bodyIdx, si, patch));
  const circle = isCircle(shape);
  const fs: Field[] = [
    { key: SHAPE.x, label: "Offset X", kind: "num", step: 0.5 },
    { key: SHAPE.y, label: "Offset Y", kind: "num", step: 0.5 },
    circle ? { key: SHAPE.radius, label: "Radius", kind: "num", step: 0.5, min: 0 } : { key: SHAPE.closed, label: "Closed", kind: "bool" },
    { key: SHAPE.noPhysics, label: "Scenery: this shape only (no physics)", kind: "bool" },
    { key: SHAPE.zIndex, label: "Z index within body", kind: "num", step: 1 },
    { key: SHAPE.outlineWidth, label: "Outline width (0 = none)", kind: "num", step: 0.5, min: 0 },
  ];
  const colour = h("input", {
    type: "color",
    class: "editor-colour",
    value: shapeColor(shape),
    "aria-label": `Shape ${si + 1} colour`,
    onchange: (e: Event) => {
      const hex = hexColor((e.target as HTMLInputElement).value);
      commit((d) => setShapeColor(d, bodyIdx, si, hex));
    },
  });
  const outlineColour = h("input", {
    type: "color",
    class: "editor-colour",
    value: colorHex(num(shape, SHAPE.outlineColor, 0)),
    "aria-label": `Shape ${si + 1} outline colour`,
    onchange: (e: Event) => {
      const hex = hexColor((e.target as HTMLInputElement).value);
      commit((d) => setShapeStrokeColour(d, bodyIdx, si, hex));
    },
  });
  const overrides = OVERRIDES.map(([key, label, bodyKey]) => {
    const inherited = num(body, bodyKey, Number(BODY_DEFAULTS[bodyKey]));
    const own = key in shape;
    let shown = displayNumber(num(shape, key, inherited));
    const input = h("input", {
      type: "number",
      step: 0.1,
      min: 0,
      value: shown,
      disabled: !own,
      onchange: (e: Event) => {
        const el = e.target as HTMLInputElement;
        const n = Number(el.value);
        if (el.value.trim() === "" || !Number.isFinite(n)) {
          el.value = shown;
          return;
        }
        const v = Math.max(0, n);
        set({ [key]: v });
        shown = displayNumber(v);
        el.value = shown;
      },
    });
    return h(
      "label",
      { class: "check" },
      h("input", {
        type: "checkbox",
        role: "switch",
        checked: own,
        onchange: (e: Event) => {
          const on = (e.target as HTMLInputElement).checked;
          // The number follows the checkbox at once: the panel is not rebuilt while focus stays inside it.
          input.disabled = !on;
          if (!on) {
            shown = displayNumber(inherited);
            input.value = shown;
          }
          // The inherited value is read when the edit runs, like the other shape commits.
          commit((d) => patchShape(d, bodyIdx, si, { [key]: on ? num(getList(d, "body")[bodyIdx] ?? {}, bodyKey, Number(BODY_DEFAULTS[bodyKey])) : undefined }));
        },
      }),
      h("span", null, `Own ${label.toLowerCase()}`),
      input,
    );
  });
  const label = circle ? "Circle" : `Polygon, ${flatPoints(shape).length / 2} points`;
  return h(
    "div",
    { class: "inspector-shape" },
    h("p", { class: "field-label" }, `Shape ${si + 1}: ${label}`),
    h("label", { class: "field shape-row" }, h("span", { class: "field-label" }, "Colour"), colour),
    h("label", { class: "field shape-row" }, h("span", { class: "field-label" }, "Outline colour"), outlineColour),
    ...fs.map((f) => fieldRow(f, readField(shape, f, SHAPE_DEFAULTS), (v) => set({ [f.key]: stored(f, v) }))),
    ...(circle ? [] : [pointFields(bodyIdx, si, shape, commit)]),
    ...overrides,
  );
}

/** Map-wide settings, shown when nothing is selected. */
function mapSettings(doc: Obj, commit: Commit): HTMLElement {
  const set = asObj(doc[MAP.settings]);
  return h(
    "div",
    { class: "inspector" },
    h("h2", { class: "inspector-title" }, icon("map", 20), "Map"),
    h("p", { class: "hint" }, `${getList(doc, "body").length} bodies, ${getList(doc, "joint").length} joints`),
    ...fieldGroups(MAP_GROUPS, set, SETTINGS_DEFAULTS, (f, v) => commit((d) => ({ ...d, [MAP.settings]: withField(asObj(d[MAP.settings]), f.key, stored(f, v), SETTINGS_DEFAULTS) }))),
  );
}
