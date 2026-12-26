// The side panel's fields: labels, help sentences and grouping. Common settings come first and rare ones sit in
// folded groups. Fields the game ignores for an item are left out (`inert`), with a note saying how to get them back.
// What each field does follows crates/sim.

import type { Field, Group, Option } from "./fields";
import {
  BODY,
  CAP,
  JOINT,
  JOINT_KINDS,
  MARKER,
  MOTION_DYNAMIC,
  MOTION_KINEMATIC,
  MOTION_STATIC,
  MOTOR_MODES,
  type Obj,
  SETTINGS,
  SHAPE,
  SPAWN,
  TURRET,
  flag,
  num,
} from "./schema";
import { zoneLetter } from "../frame";

const MOTION: Option[] = [
  { value: MOTION_STATIC, label: "Static" },
  { value: MOTION_KINEMATIC, label: "Kinematic" },
  { value: MOTION_DYNAMIC, label: "Dynamic" },
];

const COLLISION_GROUPS: Option[] = ["a", "b", "c", "d"].map((value) => ({ value, label: value.toUpperCase() }));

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

/** Capture zones A to Z, stored as 0 to 25. */
const ZONES: Option[] = Array.from({ length: 26 }, (_, value) => ({ value, label: zoneLetter(value) }));

/** Turret bullet shapes, numbered as the sim numbers them. */
const BULLET_SHAPES: Option[] = [
  { value: 0, label: "Round" },
  { value: 1, label: "Rocket" },
  { value: 2, label: "Capsule" },
];

const TURRET_TEAMS: Option[] = [
  { value: 1, label: "Free for all" },
  { value: 2, label: "Red" },
  { value: 3, label: "Blue" },
];

const CAP_OWNERS: Option[] = [
  { value: -1, label: "None" },
  { value: 2, label: "Red" },
  { value: 3, label: "Blue" },
];

const SNAP_PRESETS: Option[] = [0, 0.1, 0.25, 0.5, 1, 2.5, 5].map((value) => ({ value, label: value === 0 ? "Off" : String(value) }));

// Field.inert predicates: the sim ignores these fields for the item.
const motionOf = (o: Obj): number => num(o, BODY.motion, MOTION_STATIC);
/** Scenery bodies get no physics body: nothing touches, pushes or breaks them. */
const isScenery = (o: Obj): boolean => flag(o, BODY.scenery, false);
/** Never dynamic: scenery, or not dynamic and no damage threshold that would make it so. */
const neverDynamic = (o: Obj): boolean => isScenery(o) || (motionOf(o) !== MOTION_DYNAMIC && num(o, BODY.dynamicThreshold, 0) <= 0);
/** Start velocity moves a body that is not static; kinematic scenery moves too. */
const neverMoves = (o: Obj): boolean => (isScenery(o) ? motionOf(o) !== MOTION_KINEMATIC : motionOf(o) === MOTION_STATIC);
const neverSpins = (o: Obj): boolean => isScenery(o) || motionOf(o) === MOTION_STATIC;
const neverGrabbed = (o: Obj): boolean => isScenery(o) || (motionOf(o) === MOTION_STATIC && num(o, BODY.dynamicThreshold, 0) <= 0);
const noPin = (o: Obj): boolean => isScenery(o) || !flag(o, BODY.pinned, false);
const noZone = (o: Obj): boolean => isScenery(o) || !flag(o, BODY.forceZone, false);

export const BODY_POSITION: Group = {
  title: "Position",
  icon: "move-up",
  fields: [
    { key: BODY.x, label: "X", kind: "num", step: 0.5, half: true, help: "X grows to the right." },
    { key: BODY.y, label: "Y", kind: "num", step: 0.5, half: true, help: "Y grows downward." },
    { key: BODY.angle, label: "Angle (deg)", kind: "num", step: 1, deg: true, help: "Turns it clockwise." },
    { key: BODY.motion, label: "Motion", kind: "select", options: MOTION, help: "Static stays put. Kinematic keeps its start velocity. Dynamic falls and gets pushed." },
  ],
};

export const BODY_SURFACE: Group = {
  title: "Surface",
  icon: "hand",
  note: (items) => {
    if (items.every(isScenery)) return "Scenery is only drawn, so nothing touches it.";
    return items.every(neverGrabbed) ? "Static bodies cannot be grabbed." : null;
  },
  fields: [
    {
      key: BODY.restitution,
      label: "Bounce",
      kind: "num",
      step: 0.05,
      inert: isScenery,
      help: "The bouncier side wins. Below 0 takes bounce away instead, so -1 stops it.",
    },
    { key: BODY.friction, label: "Friction", kind: "num", step: 0.05, min: 0, inert: isScenery, help: "Grip. 0 is ice." },
    { key: BODY.killsPlayers, label: "Kills players", kind: "bool", inert: isScenery, help: "Touching it kills." },
    { key: BODY.grab, label: "Can be grabbed", kind: "bool", inert: neverGrabbed, help: "Players can hold on to it with grab." },
    { key: BODY.noJump, label: "No jump", kind: "bool", inert: isScenery, help: "Players cannot jump off it." },
    { key: BODY.scenery, label: "Scenery: whole body (no physics)", kind: "bool", help: "Drawn only: nothing touches it." },
  ],
};

/** The folded groups after the shapes. */
export const BODY_RARE: Group[] = [
  {
    title: "Physics",
    icon: "gauge",
    rare: true,
    note: (items) => {
      if (items.every(isScenery)) return "Scenery has no physics.";
      return items.every((o) => motionOf(o) === MOTION_DYNAMIC) ? null : "Set Motion to Dynamic for the rest of the physics settings.";
    },
    fields: [
      { key: BODY.density, label: "Density", kind: "num", step: 0.1, min: 0, inert: neverDynamic, help: "Heavier bodies push harder and are harder to push." },
      { key: BODY.fixedRotation, label: "Fixed rotation", kind: "bool", inert: neverDynamic, help: "It moves but never turns." },
      { key: BODY.linearDamping, label: "Linear damping", kind: "num", step: 0.05, min: 0, inert: neverDynamic, help: "How fast it slows down." },
      { key: BODY.angularDamping, label: "Angular damping", kind: "num", step: 0.05, min: 0, inert: neverDynamic, help: "How fast its spin dies down." },
      { key: BODY.velocityX, label: "Start velocity X", kind: "num", step: 0.5, inert: neverMoves, half: true, help: "Units a second." },
      { key: BODY.velocityY, label: "Start velocity Y", kind: "num", step: 0.5, inert: neverMoves, half: true },
      { key: BODY.angularVelocity, label: "Start spin (rad/s)", kind: "num", step: 0.1, inert: neverSpins, help: "Positive turns clockwise." },
      { key: BODY.forceX, label: "Force X", kind: "num", step: 0.5, inert: neverDynamic, half: true, help: "A constant push." },
      { key: BODY.forceY, label: "Force Y", kind: "num", step: 0.5, inert: neverDynamic, half: true },
      { key: BODY.torque, label: "Torque", kind: "num", step: 0.5, inert: neverDynamic, help: "A constant turning force." },
      {
        key: BODY.dynamicThreshold,
        label: "Dynamic threshold",
        kind: "num",
        step: 0.1,
        min: 0,
        inert: (o) => isScenery(o) || motionOf(o) === MOTION_DYNAMIC,
        help: "Turns dynamic after this much shot damage. 0 means never.",
      },
      { key: BODY.removalThreshold, label: "Removal threshold", kind: "num", step: 0.1, min: 0, inert: isScenery, help: "Disappears after this much shot damage. 0 means never." },
      { key: BODY.continuousCollision, label: "Bullet", kind: "bool", inert: neverDynamic, help: "Stops a fast body from passing through thin walls." },
      { key: BODY.wrap, label: "Wrap", kind: "bool", inert: isScenery, help: "Comes back on the other side when it leaves the arena." },
    ],
  },
  {
    title: "Looks",
    icon: "palette",
    rare: true,
    note: () => "Parallax is for scenery bodies.",
    fields: [
      { key: BODY.zIndex, label: "Z index", kind: "num", step: 1, help: "Higher numbers draw in front." },
      {
        key: BODY.parallax,
        label: "Parallax",
        kind: "num",
        step: 0.05,
        inert: (o) => !isScenery(o),
        help: "How much it follows the camera: 0 stays with the map, 1 stays fixed on screen.",
      },
      { key: BODY.invisible, label: "Invisible", kind: "bool", help: "Not drawn in the game, but still solid." },
      { key: BODY.lifetime, label: "Lifetime (ticks, -1 = forever)", kind: "num", step: 1, help: "30 ticks are one second." },
    ],
  },
  {
    title: "Game rules",
    icon: "swords",
    rare: true,
    note: () => "Scenery is only drawn, so nothing touches it.",
    fields: [
      { key: BODY.damage, label: "Damage", kind: "num", step: 1, min: 0, inert: isScenery, help: "Shot damage it starts with, counted towards the thresholds." },
      { key: BODY.freezePlayers, label: "Freeze players", kind: "bool", inert: isScenery, help: "Players who touch it freeze for a moment." },
      { key: BODY.abilityImmune, label: "Immune to abilities", kind: "bool", inert: isScenery, help: "Bat and push cannot move it." },
      {
        key: BODY.checkpoint,
        label: "Race checkpoint",
        kind: "num",
        step: 1,
        min: 0,
        inert: isScenery,
        help: "Players touch these in number order. 0 is none; the highest is the finish.",
      },
      { key: BODY.raceObject, label: "Race object", kind: "bool", inert: isScenery, help: "It has to pass the checkpoints too, like a ball in a race." },
      { key: BODY.objective, label: "Objective", kind: "select", options: OBJECTIVES, inert: isScenery, help: "A ball: a target it reaches wins the round." },
      { key: BODY.objectiveTarget, label: "Objective target", kind: "select", options: OBJECTIVE_TARGETS, inert: isScenery, help: "A goal for the chosen team." },
    ],
  },
  {
    title: "Collisions",
    icon: "layout-grid",
    rare: true,
    note: () => "Scenery touches nothing.",
    fields: [
      { key: BODY.playerPass, label: "Players", kind: "select", options: PASS, inert: isScenery, help: "Whether players bump into it." },
      { key: BODY.projectilePass, label: "Projectiles", kind: "select", options: PASS, inert: isScenery, help: "Whether shots hit it." },
      { key: BODY.group, label: "Group", kind: "select", options: COLLISION_GROUPS, inert: isScenery, help: "Which of the four collision groups it belongs to." },
      { key: BODY.collideA, label: "Collides with group A", kind: "bool", inert: isScenery, help: "Two bodies touch only when each collides with the other's group." },
      { key: BODY.collideB, label: "Collides with group B", kind: "bool", inert: isScenery },
      { key: BODY.collideC, label: "Collides with group C", kind: "bool", inert: isScenery },
      { key: BODY.collideD, label: "Collides with group D", kind: "bool", inert: isScenery },
    ],
  },
  {
    title: "Pinning and zones",
    icon: "anchor",
    rare: true,
    note: (items) => (items.every(isScenery) ? "Scenery touches nothing." : null),
    fields: [
      { key: BODY.pinned, label: "Pinned", kind: "bool", inert: isScenery, help: "Held at Pin X and Y, measured from the body's centre, and free to spin around it." },
      { key: BODY.pinX, label: "Pin X", kind: "num", step: 0.5, inert: noPin, half: true, help: "From the body's centre." },
      { key: BODY.pinY, label: "Pin Y", kind: "num", step: 0.5, inert: noPin, half: true },
      { key: BODY.forceZone, label: "Force zone", kind: "bool", inert: isScenery, help: "An area shots pass through. Zone X and Y push what is inside." },
      { key: BODY.zoneX, label: "Zone X", kind: "num", step: 0.5, inert: noZone, half: true, help: "The push inside the zone." },
      { key: BODY.zoneY, label: "Zone Y", kind: "num", step: 0.5, inert: noZone, half: true },
    ],
  },
];

const jointKind = (o: Obj): number => num(o, JOINT.kind, 0);
const noSpring = (o: Obj): boolean => jointKind(o) !== 0;
/** A pivot's motor only runs in "Always in one direction"; a slider's runs in every mode but off. */
const noMotorRunning = (o: Obj): boolean => {
  const mode = num(o, JOINT.motorMode, 0);
  if (jointKind(o) === 1) return mode !== 1;
  return jointKind(o) !== 2 || mode === 0;
};

/** The motor modes a joint of `kind` can use: a pivot has only off and on. */
export function motorModeField(kind: number): Field {
  return {
    key: JOINT.motorMode,
    label: "Motor mode",
    kind: "select",
    options:
      kind === 1
        ? [
            { value: 0, label: "Off" },
            { value: 1, label: "Always turning" },
          ]
        : MOTOR_MODES,
    inert: (o) => jointKind(o) === 0,
    help: kind === 1 ? "Turns the body around the pivot." : "Alternating turns back at each end. Touch activated starts when a player touches the body.",
  };
}

export const JOINT_OPTIONS: Group = {
  title: "Joint",
  icon: "link-2",
  fields: [
    // Changing the kind rewrites the ends too (model.ts setJointKind).
    { key: JOINT.kind, label: "Kind", kind: "select", options: JOINT_KINDS, help: "A spring stretches, a pivot turns around a point, a slider runs along a track." },
    { key: JOINT.collideConnected, label: "Bodies collide", kind: "bool", help: "The two joined parts can bump into each other." },
    { key: JOINT.drawLine, label: "Show line in game", kind: "bool", help: "Players see a line between the two ends." },
  ],
};

export const JOINT_SPRING: Group = {
  title: "Spring",
  icon: "repeat",
  fields: [
    { key: JOINT.frequency, label: "Frequency", kind: "num", step: 0.1, min: 0, inert: noSpring, help: "Higher makes a stiffer spring." },
    { key: JOINT.damping, label: "Damping", kind: "num", step: 0.05, min: 0, inert: noSpring, help: "How quickly the bouncing dies down." },
    { key: JOINT.length, label: "Length", kind: "num", step: 0.5, min: 0, inert: noSpring, help: "The distance the spring keeps." },
  ],
};

/** The motor group of joints of `kind` (mixed kinds pass the slider's modes). */
export function motorGroup(kind: number): Group {
  return {
    title: "Motor",
    icon: "rotate-cw",
    fields: [
      motorModeField(kind),
      {
        key: JOINT.motorSpeed,
        label: "Motor speed",
        kind: "num",
        step: 0.5,
        inert: noMotorRunning,
        help: kind === 1 ? "Turns per second in radians; negative turns the other way." : "Units a second along the track.",
      },
      { key: JOINT.maxMotor, label: "Max motor force", kind: "num", step: 1, min: 0, inert: noMotorRunning, help: "How hard the motor pushes. 0 moves nothing." },
      {
        key: JOINT.latched,
        label: "Latched",
        kind: "bool",
        inert: (o) => jointKind(o) !== 2 || num(o, JOINT.motorMode, 0) !== 3,
        help: "Holds still until a player touches the body.",
      },
    ],
  };
}

/** Where anchored markers stand (a capture zone's is its centre). */
const PLACE: Field[] = [
  { key: MARKER.x, label: "X", kind: "num", step: 0.5, half: true },
  { key: MARKER.y, label: "Y", kind: "num", step: 0.5, half: true, help: "Y grows downward." },
];

export const SPAWN_GROUPS: Group[] = [
  {
    title: "Spawn",
    icon: "flag",
    fields: [
      ...PLACE,
      { key: SPAWN.angle, label: "Angle (deg)", kind: "num", step: 1, deg: true, help: "How the player is turned when it appears." },
      { key: SPAWN.teamFreeForAll, label: "Used outside team modes", kind: "bool", help: "Players without a team can appear here." },
      { key: SPAWN.teamRed, label: "Used by red team", kind: "bool", help: "Red players can appear here." },
      { key: SPAWN.teamBlue, label: "Used by blue team", kind: "bool", help: "Blue players can appear here." },
      { key: SPAWN.priority, label: "Priority", kind: "num", step: 1, help: "Higher spawns fill first; equal ones are picked at random." },
      {
        key: SPAWN.capSequence,
        label: "Activated by capture zone",
        kind: "select",
        options: [{ value: -2, label: "Not activated" }, ...ZONES],
        help: "A team respawns here while this is the furthest zone it holds.",
      },
    ],
  },
];

export const TURRET_GROUPS: Group[] = [
  {
    title: "Turret",
    icon: "crosshair",
    fields: [
      ...PLACE,
      { key: TURRET.team, label: "Team", kind: "select", options: TURRET_TEAMS, help: "A team turret spares its team; free for all shoots everyone." },
      { key: TURRET.health, label: "Health", kind: "num", step: 1, min: 1, half: true, help: "Shots wear it down; at 0 it is gone." },
      { key: TURRET.maxHealth, label: "Max health", kind: "num", step: 1, min: 1, half: true, help: "The health bar is measured against this." },
      { key: TURRET.range, label: "Range", kind: "num", step: 0.5, min: 0, help: "It shoots what it can see this close." },
      { key: TURRET.fireInterval, label: "Fire interval (ticks)", kind: "num", step: 1, min: 1, help: "Time between shots. 30 ticks are one second." },
      { key: TURRET.cooldown, label: "Start cooldown (ticks)", kind: "num", step: 1, min: 0, help: "It waits this long before its first shot." },
    ],
  },
  {
    title: "Bullet",
    icon: "send",
    fields: [
      { key: TURRET.bulletVx, label: "Bullet speed", kind: "num", step: 0.5, min: 0, help: "Units a second.", zeroHint: "A speed of 0 fires bullets that do not move." },
      { key: TURRET.bulletSize, label: "Bullet size", kind: "num", step: 0.1, min: 0, help: "How big the bullet is." },
      { key: TURRET.bulletDamage, label: "Bullet damage", kind: "num", step: 1, min: 0, help: "Health a hit takes away." },
    ],
  },
  {
    title: "More bullet settings",
    icon: "rocket",
    rare: true,
    fields: [
      { key: TURRET.bulletShape, label: "Bullet shape", kind: "select", options: BULLET_SHAPES, help: "How it looks and what it hits with." },
      { key: TURRET.bulletDensity, label: "Bullet density", kind: "num", step: 0.1, min: 0, help: "Heavier bullets push harder." },
      { key: TURRET.bulletFriction, label: "Bullet friction", kind: "num", step: 0.05, min: 0, help: "Grip when it touches something." },
      { key: TURRET.bulletRestitution, label: "Bullet bounce", kind: "num", step: 0.05, help: "How much it springs off what it touches." },
      { key: TURRET.bulletLinearDamping, label: "Bullet linear damping", kind: "num", step: 0.05, min: 0, help: "How fast it slows down." },
      { key: TURRET.bulletLife, label: "Bullet life (ticks)", kind: "num", step: 1, min: 0, help: "It disappears after this. 30 ticks are one second." },
      { key: TURRET.bulletTurnRate, label: "Bullet turn rate", kind: "num", step: 0.1, help: "Homing: how fast it turns towards targets. 0 flies straight." },
      { key: TURRET.bulletExplodeRadius, label: "Explosion radius", kind: "num", step: 0.5, min: 0, help: "0 does not explode." },
      { key: TURRET.bulletBounces, label: "Bullets bounce", kind: "bool", help: "They bounce off bodies instead of stopping at them." },
    ],
  },
];

export const CAP_GROUPS: Group[] = [
  {
    title: "Capture zone",
    icon: "target",
    fields: [
      ...PLACE,
      { key: CAP.width, label: "Width", kind: "num", step: 0.5, min: 0, help: "How wide the plate is, in map units." },
      {
        key: CAP.sequence,
        label: "Sequence",
        kind: "select",
        options: [{ value: -1, label: "None" }, ...ZONES],
        help: "Red takes zones from A onwards, blue from the last letter back. None can be taken any time. For a course both teams run the same way, use Race checkpoint on platforms.",
      },
      { key: CAP.owner, label: "Owner", kind: "select", options: CAP_OWNERS, help: "The team that holds it at the start." },
      { key: CAP.captureTime, label: "Capture time (ticks)", kind: "num", step: 1, min: 1, help: "For one player; more players are faster. 30 ticks are one second." },
    ],
  },
];

/** Grapple points have no effect in the game; maps that have them keep them. */
export const GRAPPLE_GROUPS: Group[] = [{ title: "Grapple", icon: "anchor", fields: PLACE }];

export const MAP_GROUPS: Group[] = [
  {
    title: "View and grid",
    icon: "monitor",
    fields: [
      { key: SETTINGS.screenWidth, label: "Screen width", kind: "num", step: 1, min: 1, max: 100, help: "How many map units the game shows across." },
      { key: SETTINGS.snap, label: "Snap", kind: "num", step: 0.25, min: 0, presets: SNAP_PRESETS, help: "The grid step for drawing and moving. 0 turns it off." },
      {
        key: SETTINGS.aspect,
        label: "View",
        kind: "select",
        help: "The shape of the picture players see.",
        options: [
          { value: "classic", label: "Classic 16:10" },
          { value: "wide", label: "Wide 16:9" },
        ],
      },
    ],
  },
  {
    title: "Arena",
    icon: "frame",
    fields: [
      { key: SETTINGS.width, label: "Arena width", kind: "num", step: 1, min: 0, help: "The width of the play area, in map units." },
      { key: SETTINGS.height, label: "Arena height", kind: "num", step: 1, min: 0, help: "Players who fall below the arena are out." },
    ],
  },
  {
    title: "Physics",
    icon: "gauge",
    fields: [
      { key: SETTINGS.gravity, label: "Gravity", kind: "num", step: 1, help: "15 is usual; a negative value pulls upwards." },
      { key: SETTINGS.wrap, label: "Wrap players", kind: "bool", help: "Players who leave one side come back on the other." },
    ],
  },
  {
    title: "Background",
    icon: "palette",
    fields: [
      { key: SETTINGS.colorTop, label: "Background top colour", kind: "colour" },
      { key: SETTINGS.colorBottom, label: "Background bottom colour", kind: "colour" },
      {
        key: SETTINGS.parallax,
        label: "Background parallax",
        kind: "num",
        step: 0.05,
        min: 0,
        max: 1,
        help: "0 paints the gradient over the arena; 1 keeps it still on screen.",
      },
    ],
  },
];

/** Shape fields shown up front; `circle` shapes have a radius. */
export function shapeFields(circle: boolean): Field[] {
  return [
    ...(circle ? [{ key: SHAPE.radius, label: "Radius", kind: "num" as const, step: 0.5, min: 0, help: "Half the circle's width." }] : []),
    { key: SHAPE.outlineWidth, label: "Outline width (0 = none)", kind: "num", step: 0.5, min: 0, help: "How thick the line around it is." },
    { key: SHAPE.noPhysics, label: "Scenery: this shape only (no physics)", kind: "bool", help: "Drawn only: nothing touches it." },
  ];
}

export const SHAPE_MORE: Field[] = [
  { key: SHAPE.x, label: "Offset X", kind: "num", step: 0.5, half: true, help: "From the body's centre." },
  { key: SHAPE.y, label: "Offset Y", kind: "num", step: 0.5, half: true, help: "Y grows downward." },
  { key: SHAPE.zIndex, label: "Z index within body", kind: "num", step: 1, help: "Higher shapes draw in front of the body's others." },
];
