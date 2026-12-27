/** Rows in each block of a long list. */
export const BLOCK_ROWS = 25;

/**
 * Whether a block's rows are rendered. Blocks near the viewport are, and so are
 * the ones keyboard focus can reach next: the focused block, its neighbours and
 * both ends of the list. That keeps focus and Tab order intact while scrolling.
 */
export function blockIsRendered(block: number, blockCount: number, near: ReadonlySet<number>, focused: number | null) {
  return near.has(block) || block === 0 || block === blockCount - 1 || (focused !== null && Math.abs(block - focused) <= 1);
}
