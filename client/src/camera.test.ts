// The original's rules for whom the camera follows after a death or without a player of your own (camera.ts).

import { expect, test } from "bun:test";
import { computeCamera, findLocal, resetCamera, watchedId, type Camera } from "./camera";
import type { PlayerRec, Scene, ScoreRow } from "./frame";

const player = (id: number, x: number, y: number, flags = 0): PlayerRec => ({ id, x, y, flags, team: 1, size: 0.8 }) as PlayerRec;
const row = (id: number, alive: boolean, spawn?: [number, number]): ScoreRow =>
  ({ id, alive, spawnX: spawn?.[0] ?? NaN, spawnY: spawn?.[1] ?? NaN }) as ScoreRow;

/** A frame of a large arena, so the view follows whom it watches. */
function frame(tick: number, localId: number, players: PlayerRec[], scores: ScoreRow[], gameOver = -1): Scene {
  return { tick, localId, players, scores, gameOver, viewWidth: 20, viewAspect: 1.6, arenaW: 100, arenaH: 60, wraps: false } as Scene;
}

const look = (scene: Scene): Camera => computeCamera(scene, findLocal(scene));
const centre = (scene: Scene): [number, number] => {
  const cam = look(scene);
  return [cam.cx, cam.cy];
};

test("a spectator after a menu clip follows the first living player, not the clip's last spot", () => {
  resetCamera(false);
  expect(centre(frame(5, 3, [player(3, 20, 20)], [row(3, true)]))).toEqual([20, 20]);
  resetCamera(true);
  const scene = frame(100, -1, [player(4, 40, 30), player(5, 60, 30)], [row(2, false), row(4, true), row(5, true)]);
  expect(centre(scene)).toEqual([40, 30]);
});

test("joined while out: the view starts on the first living player, not on the own missing body", () => {
  resetCamera(true);
  expect(centre(frame(100, 1, [player(2, 60, 30)], [row(1, false), row(2, true)]))).toEqual([60, 30]);
  expect(watchedId()).toBe(2);
});

test("dead with a claimed spawn: the view holds the death point, then jumps to the spawn and the new body", () => {
  resetCamera(true);
  const other = player(2, 60, 30);
  look(frame(10, 1, [player(1, 30, 30), other], [row(1, true), row(2, true)]));
  expect(centre(frame(11, 1, [other], [row(1, false), row(2, true)]))).toEqual([30, 30]);
  expect(centre(frame(40, 1, [other], [row(1, false, [70, 40]), row(2, true)]))).toEqual([70, 40]);
  // the respawn comes 60 ticks after the death: still your own view, never the other player's
  expect(centre(frame(69, 1, [other], [row(1, false, [70, 40]), row(2, true)]))).toEqual([70, 40]);
  expect(centre(frame(70, 1, [player(1, 70, 40), other], [row(1, true), row(2, true)]))).toEqual([70, 40]);
  expect(watchedId()).toBe(1);
});

test("eliminated for 60 ticks: the view moves to the lowest-id player there is, unless the match is over", () => {
  resetCamera(true);
  const rows = [row(1, false), row(2, true), row(3, true)];
  const others = [player(2, 50, 20), player(3, 60, 30)];
  look(frame(10, 1, [player(1, 30, 30), ...others], rows));
  look(frame(11, 1, others, rows));
  expect(centre(frame(69, 1, others, rows))).toEqual([30, 30]);
  expect(centre(frame(70, 1, others, rows, 100))).toEqual([30, 30]);
  expect(centre(frame(71, 1, others, rows))).toEqual([50, 20]);
});

test("a ghost is followed like any player", () => {
  resetCamera(true);
  look(frame(10, 1, [player(1, 30, 30), player(2, 60, 30)], [row(1, true), row(2, true)]));
  const ghost = player(1, 35, 25, 2);
  look(frame(11, 1, [ghost, player(2, 60, 30)], [row(1, false), row(2, true)]));
  expect(centre(frame(200, 1, [ghost, player(2, 60, 30)], [row(1, false), row(2, true)]))).toEqual([35, 25]);
});

test("a player who leaves the arena does not take the view along: it stops at the edge, as in the original", () => {
  // the view is 20 x 12.5 in an arena of 100 x 60: its centre stays within [10, 90] x [6.25, 53.75]
  for (const [x, y, cx, cy] of [
    [95, 30, 90, 30],
    [101, 30, 90, 30],
    [130, 30, 90, 30],
    [-25, 30, 10, 30],
    [50, 85, 50, 53.75],
    [50, -25, 50, 6.25],
    [130, 85, 90, 53.75],
  ] as const) {
    resetCamera(true);
    const cam = look(frame(1, 1, [player(1, x, y)], [row(1, true)]));
    expect([cam.cx, cam.cy, cam.w]).toEqual([cx, cy, 20]);
  }
});

test("a view of everyone neither moves nor zooms out for a player outside the arena", () => {
  const everyone = (x: number): Camera => {
    resetCamera(false);
    return computeCamera(frame(1, -1, [player(1, 85, 30), player(2, x, 30)], [row(1, true), row(2, true)]));
  };
  const atEdge = everyone(100);
  const outside = everyone(160);
  expect([outside.cx, outside.cy, outside.w]).toEqual([atEdge.cx, atEdge.cy, atEdge.w]);
  expect(outside.cx + outside.w / 2).toBeLessThanOrEqual(100);
  expect(outside.away).toEqual([2]);
});

test("your own body takes the view back at once", () => {
  resetCamera(true);
  const rows = [row(1, false), row(2, true)];
  look(frame(10, 1, [player(2, 60, 30)], rows));
  expect(centre(frame(80, 1, [player(2, 60, 30)], rows))).toEqual([60, 30]);
  expect(centre(frame(81, 1, [player(1, 20, 20), player(2, 60, 30)], [row(1, true), row(2, true)]))).toEqual([20, 20]);
});
