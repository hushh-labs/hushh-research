"use client";

import type { ReactNode } from "react";
import { SettingsGroup } from "@/components/app-ui/settings-ui";
import { SectionLabel as AppSectionLabel } from "@/components/app-ui/typography";
import type { FeedRepeat } from "@/lib/feed/feed-repeat-grouping";
import type { FeedActionable } from "@/lib/feed/use-feed-actionables";
import { feedItemIdentity } from "@/lib/feed/feed-pagination";
import type { FeedItem } from "@/lib/services/feed-service";
import { FeedActionableRow } from "./feed-actionable-row";
import { FeedRepeatRow } from "./feed-repeat-row";
import { FeedRow } from "./feed-row";

/** Day / section divider that follows the shared readable label scale. */
export function FeedSectionLabel({ children }: { children: ReactNode }) {
  return (
    <AppSectionLabel
      as="h2"
      compact
      data-profile-role="group-label"
      className="px-1 pb-1.5 pt-5 text-[color:var(--app-section-label)]"
    >
      {children}
    </AppSectionLabel>
  );
}

/** Requests still waiting on the owner, above everything that already happened. */
export function FeedNeedsYou({ items }: { items: FeedActionable[] }) {
  if (!items.length) return null;
  return (
    <section aria-label="Needs you">
      <FeedSectionLabel>Needs you</FeedSectionLabel>
      <SettingsGroup separatorInset>
        {items.map((item) => <FeedActionableRow key={item.id} item={item} />)}
      </SettingsGroup>
    </section>
  );
}

export type FeedDay = { label: string; repeats: FeedRepeat[] };

export function FeedDays({ days, isUnread, onOpen, onRemove, onKeep, removingItemId }: {
  days: FeedDay[];
  isUnread: (item: FeedItem) => boolean;
  onOpen: (item: FeedItem) => void;
  onRemove: (item: FeedItem) => void | Promise<void>;
  onKeep: (item: FeedItem) => void;
  removingItemId: string | null;
}) {
  return days.map((day) => (
    <section key={day.label} aria-label={day.label}>
      <FeedSectionLabel>{day.label}</FeedSectionLabel>
      <SettingsGroup separatorInset>
        {day.repeats.map(({ key, items }) => {
          const nested = items.length > 1;
          const rows = items.map((item) => (
            <FeedRow
              key={feedItemIdentity(item)}
              item={item}
              openable
              nested={nested}
              unread={isUnread(item)}
              onOpen={onOpen}
              onRemove={onRemove}
              onKeep={onKeep}
              removing={removingItemId === item.id}
            />
          ));
          return nested
            ? <FeedRepeatRow key={key} items={items} unread={items.some(isUnread)}>{rows}</FeedRepeatRow>
            // The keyed row itself, so it keeps its DOM node (and the reading
            // position anchored to it) when newer rows arrive above.
            : rows[0];
        })}
      </SettingsGroup>
    </section>
  ));
}
