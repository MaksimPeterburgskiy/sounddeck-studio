import type React from "react";
import { useEffect, useRef, useState } from "react";
import { BLOCK_ROWS, blockIsRendered } from "./lib/rowBlocks";

/** Longest list that renders every row. */
const FULL_LIST_ROWS = 200;

/** Where a row sits in a list that only renders part of itself. */
type RowPosition = { index: number; total: number };

export function SettingsCard({ id, title, description, children }: { id?: string; title: string; description?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="settingsCard" id={id}>
      <header className="settingsCardHeader">
        <h2>{title}</h2>
        {description && <p>{description}</p>}
      </header>
      {children}
    </section>
  );
}

export function SettingsRow({ icon, tone, title, description, issue, children, disabled, position }: {
  icon?: React.ReactNode;
  tone?: "danger";
  title: React.ReactNode;
  description?: React.ReactNode;
  issue?: React.ReactNode;
  children: React.ReactNode;
  disabled?: boolean;
  position?: RowPosition;
}) {
  return (
    <div
      className={disabled ? "settingsRow disabled" : "settingsRow"}
      role={position && "listitem"}
      aria-posinset={position && position.index + 1}
      aria-setsize={position?.total}
    >
      {icon && <span className="settingsRowIcon" data-tone={tone}>{icon}</span>}
      <div className="settingsRowText">
        <strong>{title}</strong>
        {description && <small>{description}</small>}
        {issue && <span className="settingsRowIssue">{issue}</span>}
      </div>
      <div className="settingsRowControl">{children}</div>
    </div>
  );
}

/** Rows for a list that can be as long as the library. */
export function SettingsRowList<T>({ items, renderRow }: { items: T[]; renderRow: (item: T, position?: RowPosition) => React.ReactNode }) {
  // Decided once, so growing past the limit doesn't remount a row in use.
  const [inBlocks] = useState(items.length > FULL_LIST_ROWS);
  return inBlocks ? <RowBlocks items={items} renderRow={renderRow} /> : items.map((item) => renderRow(item));
}

// Only blocks near the viewport have rows. The others are empty boxes of about
// the same height, and the browser's scroll anchoring absorbs any difference.
function RowBlocks<T>({ items, renderRow }: { items: T[]; renderRow: (item: T, position: RowPosition) => React.ReactNode }) {
  const listRef = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState<ReadonlySet<number>>(new Set());
  const [focused, setFocused] = useState<number | null>(null);
  const [rowHeight, setRowHeight] = useState(69);
  const blockCount = Math.ceil(items.length / BLOCK_ROWS);

  useEffect(() => {
    const blocks = Array.from(listRef.current!.children);
    const visibility = new IntersectionObserver((entries) => setNear((current) => {
      const next = new Set(current);
      for (const { target, isIntersecting } of entries) {
        const block = blocks.indexOf(target);
        if (isIntersecting) next.add(block);
        else next.delete(block);
      }
      return next;
    }), { rootMargin: "100% 0px" });
    blocks.forEach((block) => visibility.observe(block));
    // The first block always has its rows. Narrow windows make them taller.
    const size = new ResizeObserver(([entry]) => setRowHeight(entry.contentRect.height / BLOCK_ROWS));
    if (blocks[0]) size.observe(blocks[0]);
    return () => {
      visibility.disconnect();
      size.disconnect();
    };
  }, [blockCount]);

  return (
    <div
      ref={listRef}
      role="list"
      style={{ "--row-height": `${rowHeight}px` } as React.CSSProperties}
      onFocus={(event) => setFocused(Array.from(event.currentTarget.children).findIndex((block) => block.contains(event.target)))}
    >
      {Array.from({ length: blockCount }, (_, block) => {
        const start = block * BLOCK_ROWS;
        const rows = items.slice(start, start + BLOCK_ROWS);
        return blockIsRendered(block, blockCount, near, focused)
          ? <div key={block} role="presentation">{rows.map((item, index) => renderRow(item, { index: start + index, total: items.length }))}</div>
          : <div key={block} role="presentation" className="settingsRowsPending" style={{ height: rows.length * rowHeight }} />;
      })}
    </div>
  );
}

export function SettingsNotice({ tone = "neutral", icon, title, children, action }: {
  tone?: "neutral" | "ready" | "warning";
  icon: React.ReactNode;
  title?: string;
  children: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="settingsNotice" data-tone={tone}>
      <span className="settingsNoticeIcon">{icon}</span>
      <div className="settingsNoticeText">
        {title && <strong>{title}</strong>}
        <span>{children}</span>
      </div>
      {action && <div className="settingsNoticeAction">{action}</div>}
    </div>
  );
}

export function Switch({ checked, disabled, label, title, onChange }: { checked: boolean; disabled?: boolean; label: string; title?: string; onChange: (checked: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={title}
      className="switch"
      data-state={checked ? "checked" : "unchecked"}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="switchThumb" />
    </button>
  );
}
