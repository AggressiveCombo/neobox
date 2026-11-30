import { describe, expect, test } from "bun:test";
import { History } from "./history";

describe("History.amend", () => {
  test("replaces the present of the last recorded change", () => {
    const h = new History(0);
    h.set(1);
    h.amend(2);
    h.amend(3);
    expect(h.present).toBe(3);
    expect(h.undo()).toBe(true);
    expect(h.present).toBe(0);
    expect(h.undo()).toBe(false);
  });

  test("drops the redo stack like any edit", () => {
    const h = new History(0);
    h.set(1);
    h.set(2);
    expect(h.undo()).toBe(true);
    expect(h.canRedo).toBe(true);
    h.amend(5);
    expect(h.canRedo).toBe(false);
    expect(h.undo()).toBe(true);
    expect(h.present).toBe(0);
  });
});
