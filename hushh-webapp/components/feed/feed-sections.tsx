"use client";

import type { ReactNode } from "react";

import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { notificationsTabLabel, type FeedTab } from "@/lib/feed/for-you";
import { ROUTES } from "@/lib/navigation/routes";
import type { TopShellTabSet } from "@/lib/navigation/top-shell-tabs";

const FEED_TABS = ["for-you", "notifications"] as const satisfies readonly FeedTab[];

/**
 * Feed's two sections in the shared top-bar strip: For you (suggestions made
 * for the owner) and Notifications (requests, alerts and activity). Both
 * panels stay mounted so a switch keeps scroll position and loaded rows.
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
      </TopBarRouteExtension>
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
    </>
  );
}
