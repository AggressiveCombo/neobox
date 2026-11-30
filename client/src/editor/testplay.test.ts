// Run: bun test client/src/editor/testplay.test.ts
import { expect, test } from "bun:test";
import { testPlayProblem } from "./testplay-rules";
import { MAP, SETTINGS, SPAWN, emptyDoc, type Obj } from "./schema";

const TEAM_MODE = 3;
const FFA_MODE = 6;
const NO_ARENA = "Set the arena width and height in Map settings: players die below the arena.";

function docWith(...spawns: Obj[]): Obj {
  return { [MAP.settings]: { [SETTINGS.width]: 40, [SETTINGS.height]: 25 }, [MAP.spawns]: spawns };
}

const red = { [SPAWN.teamRed]: true, [SPAWN.teamFreeForAll]: false };

test("a map with no arena is refused: every floor would be out of bounds", () => {
  expect(testPlayProblem({ [MAP.spawns]: [{}] }, FFA_MODE)).toBe(NO_ARENA);
  expect(testPlayProblem({ [MAP.settings]: { [SETTINGS.width]: 40, [SETTINGS.height]: 0 }, [MAP.spawns]: [{}] }, FFA_MODE)).toBe(NO_ARENA);
});

test("a new map has an arena, so it only needs a spawn", () => {
  expect(testPlayProblem(emptyDoc(), FFA_MODE)).toBe("Add a spawn to test play.");
  expect(testPlayProblem({ ...emptyDoc(), [MAP.spawns]: [{}] }, FFA_MODE)).toBeNull();
});

test("a map without spawns is refused in every mode", () => {
  expect(testPlayProblem(docWith(), FFA_MODE)).toBe("Add a spawn to test play.");
  expect(testPlayProblem(docWith(), TEAM_MODE)).toBe("Add a spawn to test play.");
});

test("one spawn serves both players: they share it, as in a real match", () => {
  expect(testPlayProblem(docWith({}), FFA_MODE)).toBeNull();
  expect(testPlayProblem(docWith({}), TEAM_MODE)).toBeNull();
});

test("a red-only spawn serves team modes: the unnamed blue team may use it", () => {
  expect(testPlayProblem(docWith(red), TEAM_MODE)).toBeNull();
});

test("capture-point spawns do not count for placement", () => {
  expect(testPlayProblem(docWith({ [SPAWN.capSequence]: 0 }), FFA_MODE)).toBe("Add a spawn to test play.");
});

test("team-only spawns are refused outside team modes", () => {
  expect(testPlayProblem(docWith(red), FFA_MODE)).toBe("Add a free-for-all spawn for this mode.");
});
