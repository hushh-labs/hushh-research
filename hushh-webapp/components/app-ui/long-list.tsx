"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export const LONG_LIST_PAGE = 20;

/**
 * Shows a long list in small pages. A refresh never takes back a page the
 * person already opened; only a new `resetKey` (another owner) starts again.
 */
export function useLongList(total: number, resetKey = "", pageSize = LONG_LIST_PAGE) {
  const [opened, setOpened] = useState({ resetKey, rows: pageSize });
  const rows = opened.resetKey === resetKey ? opened.rows : pageSize;
  const showMore = useCallback(() => {
    setOpened((current) => ({
      resetKey,
      rows: (current.resetKey === resetKey ? current.rows : pageSize) + pageSize,
    }));
  }, [resetKey, pageSize]);
  return { count: Math.min(rows, total), hasMore: rows < total, showMore };
}

function scrollParent(node: HTMLElement): HTMLElement | null {
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
}

/**
 * Place it straight after the rows. It opens the next page before the person
 * reaches the end, and stays a real button for keyboards and screen readers.
 * After an error it waits for the person instead of asking again by itself.
 */
export function LongListEnd({ shown, hasMore, onMore, loading = false, error = null }: {
  /** Rows on screen now. A change looks again, because one page may not fill the screen. */
  shown: number;
  hasMore: boolean;
  onMore: () => void;
  loading?: boolean;
  error?: string | null;
}) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = end.current;
    if (!node || !hasMore || loading || error || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      onMore();
    }, { root: scrollParent(node), rootMargin: "480px 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [shown, hasMore, loading, error, onMore]);

  if (!hasMore) return null;
  return (
    <div ref={end} className="flex min-h-11 flex-wrap items-center justify-center gap-x-3 px-4 text-sm text-muted-foreground" data-testid="long-list-end">
      {error ? <span role="status">{error}</span> : null}
      <button type="button" className="min-h-11 px-3 font-medium text-foreground disabled:text-muted-foreground" disabled={loading} onClick={onMore}>
        {loading ? "Loading more" : error ? "Try again" : "Show more"}
      </button>
    </div>
  );
}
