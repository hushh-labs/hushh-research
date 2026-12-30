"use client";

import { useState, type ReactNode } from "react";
import { SwipeViews } from "@hushh/morphy/ui/swipe-views";

import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { FeedTopBarSlotContext } from "@/components/feed/feed-top-bar-slot";
import { notificationsTabLabel, type FeedTab } from "@/lib/feed/for-you";
import { ROUTES } from "@/lib/navigation/routes";
import type { TopShellTabSet } from "@/lib/navigation/top-shell-tabs";

const FEED_TABS = [
  { value: "for-you", label: "For you" },
  { value: "notifications", label: "Notifications" },
] as const satisfies readonly { value: FeedTab; label: string }[];

/**
 * Feed's two sections in the shared top-bar strip: For you (suggestions made
 * for the owner) and Notifications (requests, alerts and activity), swiped like
 * every other set of tabs. A row that has its own swipe keeps it. Both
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
      <TopBarRouteExtension width="agent" className="pb-0">
        <div data-top-chrome-collapse-consumer="">
          <TopShellTabs
            ariaLabel="Feed sections"
            tabSet={tabSet}
            onValueChange={(value) => onTabChange(value as FeedTab)}
          />
        </div>
        {tab === "notifications" ? <div ref={setSlot} className="pt-1" data-testid="feed-top-bar-section-slot" /> : null}
      </TopBarRouteExtension>
      <FeedTopBarSlotContext.Provider value={tab === "notifications" ? slot : null}>
        <div data-top-extension-tight="true" className="min-w-0">
          <SwipeViews tabSetId="feed" options={FEED_TABS} activeValue={tab} onSelectionChange={(value) => onTabChange(value as FeedTab)}
            panelInset="page" viewportMinHeight="fill" heightMode="active" holdHeightDuringTransition={false}>
            <div data-testid="feed-panel-for-you">{forYou}</div>
            <div data-testid="feed-panel-notifications">{notifications}</div>
          </SwipeViews>
        </div>
      </FeedTopBarSlotContext.Provider>
    </>
  );
}
