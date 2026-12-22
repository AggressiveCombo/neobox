import { describe, expect, test } from "bun:test";
import { allowedLook, CUSTOM, decodeCells, DEFAULT_LOOK, encodeCells, patternRects, sanitizeLook, shownLook, type Look } from "./looks";

const DRAWING = "0123456789abcdef0123456789abcdef";
const look = (patch: Partial<Look>): Look => ({ ...DEFAULT_LOOK, ...patch });

describe("drawings", () => {
  test("read row by row, two cells a hex digit, high bits first (as the server and admin page read them)", () => {
    const inks = decodeCells(`1b${"0".repeat(30)}`);
    expect([...inks.slice(0, 5)]).toEqual([0, 1, 2, 3, 0]);
    expect(encodeCells(decodeCells(DRAWING))).toBe(DRAWING);
  });

  test("are covered by rectangles that give every cell its ink exactly once", () => {
    const inks = decodeCells("5af00f5a3c3c9966ffff00001e87b4d2");
    const rects = patternRects(inks);
    const painted = new Uint8Array(64);
    const times = new Uint8Array(64);
    for (let i = 0; i < rects.length; i += 5) {
      for (let y = rects[i + 1]; y < rects[i + 3]; y++) {
        for (let x = rects[i]; x < rects[i + 2]; x++) {
          painted[y * 8 + x] = rects[i + 4];
          times[y * 8 + x]++;
        }
      }
    }
    expect([...painted]).toEqual([...inks]);
    expect(Math.max(...times)).toBe(1);
  });
});

describe("what others see (mirrors crates/net/src/look.rs)", () => {
  const wanted = look({ color2: 0xff0000, pattern: CUSTOM, cells: DRAWING, title: "grappler", banner: "lava" });

  test("guests keep the second colour and level 1 patterns only", () => {
    expect(allowedLook(look({ pattern: "halves", title: "newcomer", banner: "sky" }), 0)).toEqual(look({ pattern: "halves" }));
    expect(allowedLook(wanted, 0)).toEqual(look({ color2: 0xff0000 }));
  });

  test("locked items fall back until their level", () => {
    expect(allowedLook(wanted, 2)).toEqual(look({ color2: 0xff0000 }));
    expect(allowedLook(wanted, 10)).toEqual(look({ color2: 0xff0000, pattern: CUSTOM, cells: DRAWING, title: "grappler" }));
  });

  test("a removed or blocked drawing is not shown", () => {
    expect(allowedLook(wanted, 17, { blocked: false, removed: DRAWING }).cells).toBeNull();
    expect(allowedLook(wanted, 17, { blocked: true, removed: "" }).pattern).toBe("plain");
  });

  test("with drawings hidden, another player's drawing becomes their two colours", () => {
    expect(shownLook(wanted, false, false)).toEqual({ ...wanted, pattern: "halves", cells: null });
    expect(shownLook(wanted, true, false)).toBe(wanted);
    expect(shownLook(look({ pattern: "checker" }), false, false).pattern).toBe("checker");
  });

  test("stored looks with unknown ids or a broken drawing fall back to the default", () => {
    expect(sanitizeLook({ color2: -1, pattern: CUSTOM, cells: "xyz", title: "king", banner: 3 })).toEqual(DEFAULT_LOOK);
  });
});
