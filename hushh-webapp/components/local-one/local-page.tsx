// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import type { ReactNode } from "react";

import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { PageTitle } from "@/components/app-ui/typography";
import { BOTTOM_NAVIGATION_ICONS } from "@/components/icons/bottom-navigation-icons";
import { LocalFeed } from "@/components/local-one/local-feed";
import { LocalFiles } from "@/components/local-one/local-files";
import type { PersonalDrafts } from "@/components/local-one/local-personal-files";
import type { LocalAgentBridge, LocalAttachment } from "@/lib/desktop/agent";
import type { TopShellTabSet } from "@/lib/navigation/top-shell-tabs";
import type { LocalPageName } from "@/lib/desktop/local-pages";

type Name = Exclude<LocalPageName, "chat">;

export const LOCAL_PAGE_TITLES: Record<Name, string> = {
  dashboard: "Dashboard",
  connect: "Connect",
  feed: "Feed",
  files: "Files",
};
const PAGES = { feed: LocalFeed, files: LocalFiles };
const TEXTS = {
  dashboard: "Mail, calendar, money and the rest of One, in one place.",
  connect: "The people you know on One, and what you share with them.",
};

export interface LocalPageProps {
  agent: LocalAgentBridge;
  /** Asks One in a new chat. */
  onAsk: (prompt: string) => void;
  /** Puts a file into a new chat, to ask about it. */
  onAttach: (file: LocalAttachment) => void;
  /** Changes to the personal files that are not saved yet. They outlive the page. */
  drafts: PersonalDrafts;
  onDrafts: (drafts: PersonalDrafts) => void;
}

/** A page of One beside the chat. It asks the internet for nothing. */
export function LocalPage({ name, ...props }: LocalPageProps & { name: Name }) {
  if (name === "dashboard" || name === "connect") return <NeedsAccount name={name} />;
  const Page = PAGES[name];
  return (
    <div key={name} className="min-h-0 flex-1 overflow-y-auto px-4 pb-10 pt-4 sm:px-6">
      <div className="mx-auto w-full max-w-[760px]">
        <Page {...props} />
      </div>
    </div>
  );
}

export function LocalPageHeader({
  title,
  tabs,
  onTab,
  children,
}: {
  title: string;
  tabs: TopShellTabSet;
  onTab: (tab: string) => void;
  children?: ReactNode;
}) {
  return (
    <header className="space-y-3 pb-5">
      <PageTitle>{title}</PageTitle>
      <TopShellTabs tabSet={tabs} onValueChange={onTab} />
      {children}
    </header>
  );
}

function NeedsAccount({ name }: { name: keyof typeof TEXTS }) {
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
