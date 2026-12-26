"use client";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function shouldRenderPaginatedListFooter(params: {
  page: number;
  limit: number;
  /** Null when the list's length is not known; only `hasMore` then says whether there is more. */
  total: number | null;
  hasMore: boolean;
}) {
  const safePage = Math.max(1, params.page || 1);
  const safeLimit = Math.max(1, params.limit || 1);
  if (params.total === null) return safePage > 1 || params.hasMore;
  const safeTotal = Math.max(0, params.total || 0);

  if (safeTotal === 0) return false;
  if (safePage === 1 && safeTotal <= safeLimit && !params.hasMore) return false;
  return true;
}

export function PaginatedListFooter({
  page,
  limit,
  total,
  hasMore,
  onPrevious,
  onNext,
  pending = false,
  buttonSize = "sm",
  className,
  range,
}: {
  page: number;
  limit: number;
  total: number | null;
  hasMore: boolean;
  onPrevious: () => void;
  onNext: () => void;
  pending?: boolean;
  buttonSize?: "sm" | "compact" | "action";
  className?: string;
  /** Says what is shown in place of the page number, such as "1 to 50 of 2,341". */
  range?: string;
}) {
  if (!shouldRenderPaginatedListFooter({ page, limit, total, hasMore })) {
    return null;
  }

  const safePage = Math.max(1, page || 1);
  const safeLimit = Math.max(1, limit || 1);
  const pageCount = Math.max(1, Math.ceil(Math.max(0, total || 0) / safeLimit));

  return (
    <nav
      aria-label="Pagination"
      className={cn(
        "flex items-center justify-between border-t border-border/60 px-4 py-3 text-sm text-muted-foreground",
        className
      )}
    >
      <span>
        {range ?? (total === null ? `Page ${safePage}` : `Page ${safePage} of ${pageCount}`)}
      </span>
      <div className="flex gap-2">
        <Button
          type="button"
          variant="ghost"
          size={buttonSize}
          disabled={pending || safePage <= 1}
          onClick={onPrevious}
          aria-label="Go to previous page"
        >
          Previous
        </Button>
        <Button
          type="button"
          variant="ghost"
          size={buttonSize}
          disabled={pending || !hasMore}
          onClick={onNext}
          aria-label="Go to next page"
        >
          Next
        </Button>
      </div>
    </nav>
  );
}
