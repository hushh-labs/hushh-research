// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import type { ReactNode } from "react";

import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { PageTitle } from "@/components/app-ui/typography";
import { LocalConnect } from "@/components/local-one/local-connect";
import { LocalDashboard } from "@/components/local-one/local-dashboard";
import { LocalFeed } from "@/components/local-one/local-feed";
import { LocalFiles } from "@/components/local-one/local-files";
import type { PersonalDrafts } from "@/components/local-one/local-personal-files";
import type { LocalAgentBridge, LocalAttachment } from "@/lib/desktop/agent";
import type { LocalPageName } from "@/lib/desktop/local-pages";
import type { TopShellTabSet } from "@/lib/navigation/top-shell-tabs";

type Name = Exclude<LocalPageName, "chat">;

export const LOCAL_PAGE_TITLES: Record<Name, string> = {
  dashboard: "Dashboard",
  connect: "Connect",
  feed: "Feed",
  files: "Files",
};
const PAGES = { dashboard: LocalDashboard, connect: LocalConnect, feed: LocalFeed, files: LocalFiles };

export type FilesTab = "files" | "you";

export interface LocalPageProps {
  agent: LocalAgentBridge;
  /** Asks One in a new chat. */
  onAsk: (prompt: string) => void;
  /** Puts a file into a new chat, to ask about it. */
  onAttach: (file: LocalAttachment) => void;
  /** Opens the files, or what One knows about the person. */
  onFiles: (tab: FilesTab) => void;
  filesTab: FilesTab;
  onTasks: () => void;
  /** Changes to the personal files that are not saved yet. They outlive the page. */
  drafts: PersonalDrafts;
  onDrafts: (drafts: PersonalDrafts) => void;
}

/** A page of One beside the chat, laid out like the web's. It asks the internet for nothing. */
export function LocalPage({ name, ...props }: LocalPageProps & { name: Name }) {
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
