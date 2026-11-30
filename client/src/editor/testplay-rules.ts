// Map checks for test play that need no UI, so they can be unit tested without a DOM.

import { isTeamMode } from "../protocol";
import { MAP, SETTINGS, SETTINGS_DEFAULTS, SPAWN, asObj, flag, list, num, type Obj } from "./schema";

/**
 * Why test play cannot run `doc` in `mode`, or null. Only maps the sim cannot play are refused:
 * - no arena: a player dies once below the arena's bottom edge (crates/sim player.rs post_step), so with no arena
 *   height every floor is out of bounds;
 * - no spawn the local player may use (crates/sim start.rs place_players): capture-point spawns never take players,
 *   and outside team modes only free-for-all spawns do. In team modes a team no spawn names may use every spawn.
 * Players sharing one spawn are placed on top of each other, as in a real match; that plays, so it is allowed.
 */
export function testPlayProblem(doc: Obj, mode: number): string | null {
  const settings = asObj(doc[MAP.settings] ?? {});
  const width = num(settings, SETTINGS.width, Number(SETTINGS_DEFAULTS[SETTINGS.width]));
  const height = num(settings, SETTINGS.height, Number(SETTINGS_DEFAULTS[SETTINGS.height]));
  if (width <= 0 || height <= 0) return "Set the arena width and height in Map settings: players die below the arena.";
  const open = list(doc, MAP.spawns)
    .map(asObj)
    .filter((s) => num(s, SPAWN.capSequence, -2) === -2);
  if (open.length === 0) return "Add a spawn to test play.";
  if (!isTeamMode(mode) && !open.some((s) => flag(s, SPAWN.teamFreeForAll, true))) return "Add a free-for-all spawn for this mode.";
  return null;
}
