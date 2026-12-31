"use client";

import { useId, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { feedItemScope, feedScopeLabel } from "@/lib/feed/agent-scopes";
import { presentFeedItem } from "@/lib/feed/feed-item-renderers";
import type { FeedItem } from "@/lib/services/feed-service";
import { FeedRowLeading } from "./feed-row-leading";
import { FeedRowTrailing, FEED_ROW_GRID_CLASSNAME, FEED_ROW_SEPARATOR_CLASSNAME } from "./feed-row-metadata";

/**
 * The same event several times in one day, told once. Opening it lists each
 * time as its own row, which still opens and removes on its own.
 */
export function FeedRepeatRow({ items, unread, children }: { items: FeedItem[]; unread: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const latest = items[0]!;
  const view = presentFeedItem(latest);
  const scope = feedItemScope(latest);
  const source = feedScopeLabel(scope);
  const count = `${items.length} times`;
  return (
    <div data-testid="feed-repeat-row" className={cn("relative", FEED_ROW_SEPARATOR_CLASSNAME)}>
      <div data-feed-history-row="" className={cn("relative isolate grid min-h-[64px] w-full items-center", FEED_ROW_GRID_CLASSNAME)}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={listId}
          aria-label={`${unread ? "Unread: " : ""}${view.label}, ${count}. ${open ? "Hide" : "Show"} each time`}
          onClick={() => setOpen((value) => !value)}
          className="absolute inset-0 z-[1] cursor-pointer border-0 bg-transparent p-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent)] motion-reduce:transition-none [@media(hover:hover)]:hover:bg-[color:var(--app-neutral-fill)]"
        />
        <span className="pointer-events-none relative z-[2] [&_button]:pointer-events-auto">
          <FeedRowLeading person={view.person ?? view.avatar} icon={view.icon} symbol={view.symbol} scope={scope} />
        </span>
        <span data-slot="feed-inline-copy" className="pointer-events-none relative z-[2] min-w-0 break-words [overflow-wrap:anywhere]">
          <span data-slot="settings-row-title" data-profile-role="name" data-feed-unread={unread ? "true" : undefined} className="block leading-snug"><span className={unread ? "font-semibold" : undefined}>{view.label}</span></span>
          <span className="mt-0.5 block text-one-caption leading-snug text-[color:var(--app-secondary-label)]">
            <span data-slot="feed-source-label" className="font-medium">{source}</span>
            {view.description ? <> <span aria-hidden="true">·</span> <span data-slot="feed-event-description" data-profile-role="description">{view.description}</span></> : null}
            {" "}<span aria-hidden="true">·</span> <span data-slot="feed-repeat-count" data-profile-role="description" className="whitespace-nowrap tabular-nums">{count}</span>
          </span>
        </span>
        <span className="pointer-events-none relative z-[2]">
          <FeedRowTrailing timestamp={latest.created_at} unread={unread}>
            <svg viewBox="0 0 24 24" className={cn("size-[14px] transition-transform duration-200 motion-reduce:transition-none", open && "rotate-180")} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6" /></svg>
          </FeedRowTrailing>
        </span>
      </div>
      <div id={listId} role="group" aria-label={`${view.label}, each time`} hidden={!open} className="relative before:absolute before:left-[62px] before:right-3.5 before:top-0 before:h-px before:bg-[color:var(--app-separator)] before:content-[''] max-[360px]:before:left-[54px]">
        {open ? children : null}
      </div>
    </div>
  );
}
