"use client";

// Long lists (a workspace has a thousand people) without a thousand rows in
// the page.

import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from "react";

function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(p).overflowY)) return p;
  }
  return null;
}

/** Up to this many rows are simply rendered. */
const SHORT = 60;
/** Rows kept ready above and below what's visible. */
const SPARE = 12;

/**
 * Rows of one fixed height; only those in view are in the page, plus the
 * indexes in `keep` (keyboard navigation looks for the open and the unread
 * conversations there). Order in the page is the order of the list.
 */
export function VirtualRows<T>({
  items,
  rowHeight,
  keep = [],
  children,
}: {
  items: T[];
  rowHeight: number;
  keep?: number[];
  /** a row; needs a `key` */
  children: (item: T) => ReactElement;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [[first, last], setRange] = useState([0, SHORT]);
  const short = items.length <= SHORT;

  useLayoutEffect(() => {
    const el = box.current;
    const view = el && scrollParent(el);
    if (short || !el || !view) return;
    const update = () => {
      const above = view.getBoundingClientRect().top - el.getBoundingClientRect().top;
      // in steps, so that most scroll events change nothing
      const from = Math.floor(above / rowHeight / SPARE) * SPARE - SPARE;
      const to = Math.ceil((above + view.clientHeight) / rowHeight / SPARE) * SPARE + SPARE;
      setRange((r) => (r[0] === from && r[1] === to ? r : [from, to]));
    };
    update();
    view.addEventListener("scroll", update, { passive: true });
    // the window, or something above the list (a folded section), changed size
    const sizes = new ResizeObserver(update);
    sizes.observe(view);
    for (const child of view.children) sizes.observe(child);
    return () => {
      view.removeEventListener("scroll", update);
      sizes.disconnect();
    };
  }, [short, rowHeight]);

  if (short) return items.map((x) => children(x));
  const rows = new Set(keep.filter((i) => i >= 0 && i < items.length));
  for (let i = Math.max(0, first); i < Math.min(items.length, last); i++) rows.add(i);
  return (
    <div ref={box} className="relative shrink-0" style={{ height: items.length * rowHeight }}>
      {[...rows]
        .sort((a, b) => a - b)
        .map((i) => {
          const row = children(items[i]);
          return (
            <div key={row.key} className="absolute inset-x-0 flex flex-col" style={{ top: i * rowHeight, height: rowHeight }}>
              {row}
            </div>
          );
        })}
    </div>
  );
}

/**
 * The first rows of a list, more as you scroll near its end. Put `more` after
 * the rows.
 */
export function useGrowingList<T>(items: T[], step = SHORT): { shown: T[]; more: ReactNode } {
  const [count, setCount] = useState(step);
  const end = useRef<HTMLDivElement>(null);
  const rest = items.length > count;
  useEffect(() => {
    const el = end.current;
    if (!rest || !el) return;
    const near = new IntersectionObserver((seen) => seen.some((x) => x.isIntersecting) && setCount((n) => n + step), {
      root: scrollParent(el),
      rootMargin: "800px 0px",
    });
    near.observe(el);
    return () => near.disconnect();
  }, [rest, count, step]);
  return { shown: rest ? items.slice(0, count) : items, more: rest ? <div ref={end} aria-hidden className="h-px" /> : null };
}
