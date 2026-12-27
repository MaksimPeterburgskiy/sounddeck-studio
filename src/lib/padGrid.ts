// Geometry for large boards, which only mount the pads near the viewport. Every
// row is the same height, so rows, pad positions and drop targets all follow
// from one measured layout.

export interface PadLayout {
  columns: number;
  columnWidth: number;
  columnGap: number;
  rowHeight: number;
  rowGap: number;
}

/** Inclusive range of grid rows. */
export interface PadRows {
  first: number;
  last: number;
}

/**
 * Largest board that mounts every pad. Smaller boards open fast enough and
 * scroll with less work when nothing has to mount on the way.
 */
export const FULL_GRID_PADS = 100;

/** Pads a larger board may mount once its spare rows are in. */
const MOUNTED_PADS = 200;

const OVERSCAN_ROWS = 2;

const rowStride = (layout: PadLayout) => layout.rowHeight + layout.rowGap;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

export function samePadLayout(a: PadLayout, b: PadLayout) {
  return a.columns === b.columns && a.columnWidth === b.columnWidth && a.columnGap === b.columnGap &&
    a.rowHeight === b.rowHeight && a.rowGap === b.rowGap;
}

export function padRowCount(layout: PadLayout, count: number) {
  return Math.ceil(count / layout.columns);
}

export function padPosition(layout: PadLayout, index: number) {
  return {
    x: (index % layout.columns) * (layout.columnWidth + layout.columnGap),
    y: Math.floor(index / layout.columns) * rowStride(layout)
  };
}

/**
 * Rows to mount for a viewport `top` px below the grid's top edge (negative
 * while the grid starts below the top of the viewport). `travel` is how far the
 * last scroll moved. Up to a screen of rows is added in that direction so a fast
 * fling doesn't outrun the pads. A jump of over four screens isn't a fling.
 */
export function visiblePadRows(layout: PadLayout, count: number, top: number, viewportHeight: number, travel = 0): PadRows {
  const ahead = Math.abs(travel) > 4 * viewportHeight ? 0 : clamp(travel, -viewportHeight, viewportHeight);
  const lastRow = Math.max(0, padRowCount(layout, count) - 1);
  const first = Math.floor((top + Math.min(0, ahead)) / rowStride(layout)) - OVERSCAN_ROWS;
  const last = Math.floor((top + viewportHeight + Math.max(0, ahead)) / rowStride(layout)) + OVERSCAN_ROWS;
  return { first: clamp(first, 0, lastRow), last: clamp(last, 0, lastRow) };
}

/**
 * How many rows beyond the needed ones to mount on each side while scrolling is
 * paused: up to a screen. The total, including rows that were scrolled past and
 * not dropped yet, stays within MOUNTED_PADS unless the needed rows exceed it.
 */
export function sparePadRows(layout: PadLayout, needed: PadRows, viewportHeight: number) {
  const screen = Math.ceil(viewportHeight / rowStride(layout));
  const room = Math.floor(MOUNTED_PADS / layout.columns) - (needed.last - needed.first + 1);
  return clamp(Math.floor(room / 4), 0, screen);
}

/**
 * Rows to have mounted after a scroll. Mounted rows stay until they are twice the
 * spare distance away, so scrolling back and forth doesn't mount them again.
 */
export function keepPadRows(mounted: PadRows, needed: PadRows, spare: number): PadRows {
  if (needed.first > mounted.last + 1 || needed.last < mounted.first - 1) return needed;
  return {
    first: Math.min(needed.first, Math.max(mounted.first, needed.first - 2 * spare)),
    last: Math.max(needed.last, Math.min(mounted.last, needed.last + 2 * spare))
  };
}

/** The mounted rows plus the next spare one, or null once all are mounted. */
export function addSparePadRow(mounted: PadRows, needed: PadRows, spare: number, rowCount: number, down: boolean): PadRows | null {
  const above = mounted.first > Math.max(0, needed.first - spare) ? { ...mounted, first: mounted.first - 1 } : null;
  const below = mounted.last < Math.min(rowCount - 1, needed.last + spare) ? { ...mounted, last: mounted.last + 1 } : null;
  return down ? below ?? above : above ?? below;
}

/** Pad indexes to mount, in board order: the given rows plus any pinned pads. */
export function mountedPads(layout: PadLayout, count: number, rows: PadRows, pinned: Iterable<number>) {
  // Switching to a shorter board can leave the rows past its end until the
  // browser clamps the scroll position. Show the board's last rows instead.
  const last = Math.min(rows.last, padRowCount(layout, count) - 1);
  const first = Math.max(0, Math.min(rows.first, last - (rows.last - rows.first)));
  const indexes = new Set<number>();
  for (const index of pinned) if (index >= 0 && index < count) indexes.add(index);
  const end = Math.min(count, (last + 1) * layout.columns);
  for (let index = first * layout.columns; index < end; index += 1) indexes.add(index);
  return [...indexes].sort((a, b) => a - b);
}

/**
 * Slot under a point relative to the grid. Cells reach to their far edge, so a
 * point in a gap belongs to the next cell, and points outside the grid resolve
 * to the nearest row and column. Anything past the last pad is the last slot.
 */
export function padIndexAt(layout: PadLayout, count: number, x: number, y: number) {
  const column = clamp(Math.ceil((x - layout.columnWidth) / (layout.columnWidth + layout.columnGap)), 0, layout.columns - 1);
  const row = Math.max(0, Math.ceil((y - layout.rowHeight) / rowStride(layout)));
  return clamp(row * layout.columns + column, 0, count - 1);
}

/** The first pad in the row at `top`, and how far that row is scrolled past. */
export function padAnchorAt(layout: PadLayout, top: number) {
  const row = Math.floor(top / rowStride(layout));
  return { index: row * layout.columns, offset: top - row * rowStride(layout) };
}

/** Where to scroll to keep an anchored pad in place under a new layout. */
export function padAnchorTop(layout: PadLayout, anchor: { index: number; offset: number }) {
  return padPosition(layout, anchor.index).y + Math.min(anchor.offset, rowStride(layout));
}
