"use client";

import Link from "next/link";
import { useState } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { SWIPE_PANEL_GAP, SwipeViews } from "@hushh/morphy/ui/swipe-views";
import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { SegmentedTabs } from "@/components/profile/settings-ui";
import { ROUTES } from "@/lib/navigation/routes";
import { PrivatePreference } from "./private-preference";
import { SubscriptionRecords } from "./subscription-records";
import { ProductSearch } from "./product-search";
import type { ShoppingSession } from "./offer-preferences";

const sections = [
  { value: "catalog", label: "Shop" },
  { value: "sharing", label: "Sharing" },
];
type Section = "catalog" | "sharing";

export function ShoppingWorkspace({ session, initialView = "catalog" }: { session: ShoppingSession; initialView?: Section }) {
  const [view, setView] = useState<Section>(initialView);
  const select = (value: string) => setView(value === "sharing" ? "sharing" : "catalog");
  return <>
    <TopBarRouteExtension width="agent">
      <div data-top-chrome-collapse-consumer="" className="mx-auto w-full max-w-[calc(var(--app-shell-agent)-2*var(--page-inline-gutter-standard))]">
        <SegmentedTabs variant="agent-top" ariaLabel="Shopping sections" tabSetId="one-shopping" value={view} onValueChange={select} options={sections} />
      </div>
    </TopBarRouteExtension>
    <SwipeViews panelGap={SWIPE_PANEL_GAP} tabSetId="one-shopping" activeValue={view} options={sections} onSelectionChange={select} heightMode="active">
      <div className="space-y-4">
        <ProductSearch ownerId={session.userId} />
        <Button asChild variant="plain"><Link href={ROUTES.ONE_WALLET}>Open wallet</Link></Button>
      </div>
      <div className="space-y-4">
        <PrivatePreference session={session} active={view === "sharing"} />
        <SubscriptionRecords ownerId={session.userId} token={session.vaultOwnerToken} active={view === "sharing"} />
      </div>
    </SwipeViews>
  </>;
}
