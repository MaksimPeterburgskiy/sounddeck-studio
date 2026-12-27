import { describe, expect, it } from "vitest";
import { blockIsRendered, groupRows } from "./rowBlocks";

it("keeps a sound in the same block when an earlier board grows, but updates its list position", () => {
  const later = { id: "later", items: ["playing", "next"] };
  const library = (count: number) => groupRows([{ id: "first", items: Array<string>(count).fill("clip") }, later]);
  const before = library(24);
  const after = library(54);

  expect(after.blocks.at(-1)).toEqual({ key: before.blocks.at(-1)!.key, start: 54, rows: later.items });
  expect(after.total).toBe(56);
});

const rendered = (count: number, near: number[], focused: number | null) =>
  Array.from({ length: count }, (_, block) => block).filter((block) => blockIsRendered(block, count, new Set(near), focused));

describe("blockIsRendered", () => {
  it("renders blocks near the viewport and both ends of the list", () => {
    expect(rendered(40, [12, 13], null)).toEqual([0, 12, 13, 39]);
  });

  it("keeps the focused block and its neighbours after they scroll away", () => {
    expect(rendered(40, [30, 31], 7)).toEqual([0, 6, 7, 8, 30, 31, 39]);
  });

  it("ignores blocks that no longer exist", () => {
    expect(rendered(2, [5], 6)).toEqual([0, 1]);
  });
});
