/** Rows in each block of a long list. */
const BLOCK_ROWS = 25;

export type RowGroup<T> = { id: string; items: T[] };
export type RowBlock<T> = { key: string; start: number; rows: T[] };

// Start each group in its own block. Appending to an earlier board must not
// move a focused sound to a different React parent and cancel its capture.
export function groupRows<T>(groups: RowGroup<T>[]) {
  const blocks: RowBlock<T>[] = [];
  let total = 0;
  for (const { id, items } of groups) {
    for (let offset = 0; offset < items.length; offset += BLOCK_ROWS) {
      blocks.push({ key: `${id}:${offset}`, start: total + offset, rows: items.slice(offset, offset + BLOCK_ROWS) });
    }
    total += items.length;
  }
  return { blocks, total };
}

/**
 * Whether a block's rows are rendered. Blocks near the viewport are, and so are
 * the ones keyboard focus can reach next: the focused block, its neighbours and
 * both ends of the list. That keeps focus and Tab order intact while scrolling.
 */
export function blockIsRendered(block: number, blockCount: number, near: ReadonlySet<number>, focused: number | null) {
  return near.has(block) || block === 0 || block === blockCount - 1 || (focused !== null && Math.abs(block - focused) <= 1);
}
