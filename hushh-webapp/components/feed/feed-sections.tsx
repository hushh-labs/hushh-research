"use client";

import { useState, type ReactNode } from "react";

import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { FeedTopBarSlotContext } from "@/components/feed/feed-top-bar-slot";
import { notificationsTabLabel, type FeedTab } from "@/lib/feed/for-you";
import { ROUTES } from "@/lib/navigation/routes";
import type { TopShellTabSet } from "@/lib/navigation/top-shell-tabs";

const FEED_TABS = ["for-you", "notifications"] as const satisfies readonly FeedTab[];

/**
 * Feed's two sections in the shared top-bar strip: For you (suggestions made
 * for the owner) and Notifications (requests, alerts and activity). Both
 * panels stay mounted so a switch keeps scroll position and loaded rows. The
 * top bar holds one extension, so the tabs own it and Notifications' search
 * renders in a spot beneath them.
 */
export function FeedSections({
  tab,
  onTabChange,
  waiting,
  forYou,
  notifications,
}: {
  tab: FeedTab;
  onTabChange: (tab: FeedTab) => void;
  /** Requests waiting on the owner, shown on the Notifications tab. */
  waiting: number;
  forYou: ReactNode;
  notifications: ReactNode;
}) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const tabSet: TopShellTabSet = {
    id: "feed",
    label: "Feed",
    queryParam: null,
    activeValue: tab,
    tabs: [
      { value: "for-you", label: "For you", href: ROUTES.ONE_FEED },
      { value: "notifications", label: notificationsTabLabel(waiting), href: ROUTES.ONE_FEED },
    ],
  };
  return (
    <>
      <TopBarRouteExtension width="agent">
        <div data-top-chrome-collapse-consumer="">
          <TopShellTabs
            ariaLabel="Feed sections"
            tabSet={tabSet}
            onValueChange={(value) => {
              if ((FEED_TABS as readonly string[]).includes(value)) onTabChange(value as FeedTab);
            }}
          />
        </div>
        {tab === "notifications" ? <div ref={setSlot} className="pt-2" data-testid="feed-top-bar-section-slot" /> : null}
      </TopBarRouteExtension>
      <FeedTopBarSlotContext.Provider value={tab === "notifications" ? slot : null}>
        {FEED_TABS.map((value) => (
          <div
            key={value}
            id={`top-shell-feed-panel-${value}`}
            role="tabpanel"
            aria-labelledby={`top-shell-feed-tab-${value}`}
            hidden={tab !== value}
            data-testid={`feed-panel-${value}`}
          >
            {value === "for-you" ? forYou : notifications}
          </div>
        ))}
      </FeedTopBarSlotContext.Provider>
    </>
  );
}
