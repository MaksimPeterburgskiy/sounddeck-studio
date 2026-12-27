import { describe, expect, it } from "vitest";
import { mountedPads, padAnchorAt, padAnchorTop, padIndexAt, padPosition, padRowCount, visiblePadRows } from "./padGrid";

// Four 200 x 240 pads per row, 10px apart: columns every 210px, rows every 250px.
const layout = { columns: 4, columnWidth: 200, columnGap: 10, rowHeight: 240, rowGap: 10 };

describe("visiblePadRows", () => {
  it("covers the viewport with two spare rows on each side", () => {
    // 2500–3400px spans rows 10 to 13.
    expect(visiblePadRows(layout, 1000, 2500, 900)).toEqual({ first: 8, last: 15 });
  });

  it("looks ahead by the last scroll, up to a screen, but not after a jump", () => {
    expect(visiblePadRows(layout, 1000, 2500, 900, 500)).toEqual({ first: 8, last: 17 });
    expect(visiblePadRows(layout, 1000, 2500, 900, -500)).toEqual({ first: 6, last: 15 });
    expect(visiblePadRows(layout, 1000, 2500, 900, 1500)).toEqual({ first: 8, last: 19 });
    expect(visiblePadRows(layout, 1000, 2500, 900, 5000)).toEqual({ first: 8, last: 15 });
  });

  it("stays inside the board", () => {
    expect(visiblePadRows(layout, 1000, -300, 900)).toEqual({ first: 0, last: 4 });
    expect(visiblePadRows(layout, 1000, 62000, 900)).toEqual({ first: 246, last: 249 });
    expect(visiblePadRows(layout, 6, -300, 900)).toEqual({ first: 0, last: 1 });
  });
});

describe("mountedPads", () => {
  it("mounts complete rows and stops at the last pad of an incomplete one", () => {
    expect(mountedPads(layout, 1000, { first: 1, last: 2 }, [])).toEqual([4, 5, 6, 7, 8, 9, 10, 11]);
    expect(mountedPads(layout, 10, { first: 1, last: 2 }, [])).toEqual([4, 5, 6, 7, 8, 9]);
  });

  it("adds pinned pads in board order and ignores ones that don't exist", () => {
    expect(mountedPads(layout, 1000, { first: 2, last: 2 }, [999, 9, -1, 0, 1000])).toEqual([0, 8, 9, 10, 11, 999]);
  });

  it("shows the last rows when the board is shorter than the scroll position", () => {
    expect(mountedPads(layout, 22, { first: 100, last: 102 }, [])).toEqual(Array.from({ length: 10 }, (_, index) => index + 12));
  });

  it("mounts nothing for an empty board", () => {
    expect(mountedPads(layout, 0, { first: 0, last: 3 }, [0, -1])).toEqual([]);
  });
});

describe("padIndexAt", () => {
  it("finds the pad under each pad's centre, on screen or not", () => {
    for (const index of [0, 3, 4, 999, 3001]) {
      const { x, y } = padPosition(layout, index);
      expect(padIndexAt(layout, 5000, x + 100, y + 120)).toBe(index);
    }
  });

  it("gives gaps to the next cell", () => {
    expect(padIndexAt(layout, 1000, 200, 240)).toBe(0);
    expect(padIndexAt(layout, 1000, 205, 100)).toBe(1);
    expect(padIndexAt(layout, 1000, 100, 245)).toBe(4);
  });

  it("clamps points outside the grid", () => {
    expect(padIndexAt(layout, 1000, -500, -500)).toBe(0);
    expect(padIndexAt(layout, 1000, 5000, 300)).toBe(7);
    expect(padIndexAt(layout, 1000, 100, 1e6)).toBe(999);
  });

  it("uses the last slot for the empty cells of an incomplete row", () => {
    expect(padRowCount(layout, 10)).toBe(3);
    expect(padIndexAt(layout, 10, 730, 620)).toBe(9);
  });
});

describe("scroll anchoring", () => {
  it("keeps the top pad in view when the column count changes, and returns to the same place", () => {
    const narrow = { ...layout, columns: 3 };
    const anchor = padAnchorAt(layout, 2530);
    expect(anchor).toEqual({ index: 40, offset: 30 });
    // Pad 40 moves from row 10 to row 13.
    expect(padAnchorTop(narrow, anchor)).toBe(13 * 250 + 30);
    expect(padAnchorTop(layout, anchor)).toBe(2530);
  });
});
