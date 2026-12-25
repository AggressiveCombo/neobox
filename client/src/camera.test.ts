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

test("leaving the arena and coming back: the view moves on from its edge without a jump and keeps the player in it", () => {
  const STEP = 0.1;
  // [start, direction] of a walk from the middle past each edge of the 100 x 60 arena, 25 units out, and back
  for (const [dx, dy, edge] of [[1, 0, 50], [-1, 0, 50], [0, 1, 30], [0, -1, 30]] as const) {
    resetCamera(true);
    const steps = Math.round((edge + 25) / STEP);
    let last: [number, number] | null = null;
    for (let i = 0; i <= 2 * steps; i++) {
      const out = (i <= steps ? i : 2 * steps - i) * STEP;
      const [x, y] = [50 + dx * out, 30 + dy * out];
      const cam = look(frame(i, 1, [player(1, x, y)], [row(1, true)]));
      if (last) expect(Math.hypot(cam.cx - last[0], cam.cy - last[1])).toBeLessThan(2 * STEP);
      last = [cam.cx, cam.cy];
      expect(Math.abs(x - cam.cx)).toBeLessThanOrEqual(cam.w / 2 + 1e-9);
      expect(Math.abs(y - cam.cy)).toBeLessThanOrEqual(cam.h / 2 + 1e-9);
      // inside the arena the view still ends at its edge
      if (out <= edge) {
        expect(cam.cx + cam.w / 2).toBeLessThanOrEqual(100 + 1e-9);
        expect(cam.cx - cam.w / 2).toBeGreaterThanOrEqual(-1e-9);
        expect(cam.cy + cam.h / 2).toBeLessThanOrEqual(60 + 1e-9);
        expect(cam.cy - cam.h / 2).toBeGreaterThanOrEqual(-1e-9);
      }
    }
  }
});

test("your own body takes the view back at once", () => {
  resetCamera(true);
  const rows = [row(1, false), row(2, true)];
  look(frame(10, 1, [player(2, 60, 30)], rows));
  expect(centre(frame(80, 1, [player(2, 60, 30)], rows))).toEqual([60, 30]);
  expect(centre(frame(81, 1, [player(1, 20, 20), player(2, 60, 30)], [row(1, true), row(2, true)]))).toEqual([20, 20]);
});
