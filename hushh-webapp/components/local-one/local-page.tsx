// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { BOTTOM_NAVIGATION_ICONS } from "@/components/icons/bottom-navigation-icons";
import type { LocalPageName } from "@/lib/desktop/local-pages";

type Name = Exclude<LocalPageName, "chat">;

export const LOCAL_PAGE_TITLES: Record<Name, string> = {
  dashboard: "Dashboard",
  connect: "Connect",
  feed: "Feed",
};
const TEXTS: Record<Name, string> = {
  dashboard: "Mail, calendar, money and the rest of One, in one place.",
  connect: "The people you know on One, and what you share with them.",
  feed: "Requests and news from your people and connected apps.",
};

/** A page of One that needs an account. It says so, and asks the internet for nothing. */
export function LocalPage({ name }: { name: Name }) {
  const { icon: Icon } = BOTTOM_NAVIGATION_ICONS[name];
  return (
    <div className="grid min-h-0 flex-1 place-items-center overflow-y-auto px-6 py-10">
      <div className="max-w-sm space-y-3 text-center">
        <Icon aria-hidden className="mx-auto size-10 text-muted-foreground" />
        <h1 className="text-2xl font-semibold tracking-tight">{LOCAL_PAGE_TITLES[name]}</h1>
        <p className="text-[15px] leading-6 text-muted-foreground">{TEXTS[name]}</p>
        <p className="text-[15px] leading-6 text-muted-foreground">
          This page needs an account and the internet, so it doesn’t work in this app yet.
        </p>
      </div>
    </div>
  );
}
