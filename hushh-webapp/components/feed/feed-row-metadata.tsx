import type { ReactNode } from "react";
import { formatFeedTimestamp } from "@/lib/feed/feed-timestamp";

/** A clear title, then one secondary line when it adds useful context. */
export function FeedRowMetadata({
  title,
  source,
  description,
  descriptionId,
  indicator,
}: {
  title: ReactNode;
  source?: string;
  description?: ReactNode;
  descriptionId?: string;
  indicator?: ReactNode;
}) {
  return (
    <span data-slot="feed-inline-copy" className="flex min-w-0 items-start gap-1.5 whitespace-normal">
      {indicator}
      <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
        {source ? <span data-slot="feed-source-label" className="mb-0.5 block text-xs font-medium text-[color:var(--app-secondary-label)]">{source}</span> : null}
        <span data-profile-role="name" className="block leading-snug">{title}</span>
        {description ? (
          <span
            id={descriptionId}
            data-slot="feed-event-description"
            data-profile-role="description"
            className="mt-0.5 block leading-snug text-[color:var(--app-secondary-label)]"
          >
            {description}
          </span>
        ) : null}
      </span>
    </span>
  );
}

export function FeedRowTimestamp({ timestamp }: { timestamp?: string | number | null }) {
  const label = timestamp != null ? formatFeedTimestamp(timestamp) : null;
  if (!label || timestamp == null) return null;
  return (
    <time
      data-slot="feed-event-time"
      data-profile-role="description"
      dateTime={new Date(timestamp).toISOString()}
      className="min-w-[56px] shrink-0 whitespace-nowrap text-right tabular-nums text-[color:var(--app-secondary-label)]"
    >
      {label}
    </time>
  );
}

/**
 * The end of a history row: its time, then a fixed slot for the unread dot and
 * the chevron. Side by side on wide screens; stacked on phones, where the
 * width belongs to the sentence.
 */
export function FeedRowTrailing({ timestamp, unread, children }: {
  timestamp?: string | number | null;
  unread: boolean;
  children?: ReactNode;
}) {
  return (
    <span data-slot="feed-row-trailing" className="flex shrink-0 flex-col items-end justify-center gap-1 sm:flex-row sm:items-center sm:gap-2">
      <FeedRowTimestamp timestamp={timestamp} />
      <span className="flex items-center gap-1.5">
        <span className="grid size-1.5 place-items-center">
          {unread ? <span data-slot="feed-unread-marker" data-state="unread" aria-hidden="true" className="size-1.5 rounded-full bg-[color:var(--app-accent)]" /> : null}
        </span>
        <span aria-hidden="true" className="grid size-[14px] place-items-center text-[color:var(--app-tertiary-label)]">{children}</span>
      </span>
    </span>
  );
}

/** A 36px lead between 14px padding and a 12px gap: every Feed row's text starts at 62px, 54px on the narrowest phones. */
export const FEED_ROW_GRID_CLASSNAME =
  "grid-cols-[36px_minmax(0,1fr)_auto] gap-x-3 px-3.5 py-2.5 max-[360px]:gap-x-2 max-[360px]:px-2.5";

/** The hairline starts with the text, and the last row in a group has none. */
export const FEED_ROW_SEPARATOR_CLASSNAME =
  "after:pointer-events-none after:z-[2] after:absolute after:bottom-0 after:left-[62px] after:right-3.5 after:h-px after:bg-[color:var(--app-separator)] after:content-[''] last:after:hidden max-[360px]:after:left-[54px]";

export const FEED_INLINE_ROW_CLASSNAME =
  "[--settings-row-px:14px] [--settings-row-py:10px] [--settings-row-gap:12px] max-[360px]:[--settings-row-px:10px] max-[360px]:[--settings-row-gap:8px] [&>button]:min-h-[64px] [&>a]:min-h-[64px] [&>div.grid]:min-h-[64px] group-data-[inset-separators=true]/settings-list:after:left-[62px] max-[360px]:group-data-[inset-separators=true]/settings-list:after:left-[54px]";
