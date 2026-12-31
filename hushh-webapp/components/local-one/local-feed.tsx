// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useState } from "react";

import { PageTitle } from "@/components/app-ui/typography";
import { FeedForYouView } from "@/components/feed/feed-for-you-view";
import type { LocalPageProps } from "@/components/local-one/local-page";
import type { LocalFeed as Feed } from "@/lib/desktop/agent";

const nothing = () => {};

/** The web's Feed, with ideas made on this computer. */
export function LocalFeed({ agent, onAsk }: LocalPageProps) {
  const [feed, setFeed] = useState<Feed | "failed">();
  const read = useCallback(() => void agent.getFeed().then(setFeed, () => setFeed("failed")), [agent]);
  useEffect(() => {
    read();
    return agent.onNotice(read);
  }, [agent, read]);

  const ideas = feed && feed !== "failed" ? feed : null;
  return (
    <>
      <header className="pb-5">
        <PageTitle>Feed</PageTitle>
      </header>
      <FeedForYouView
        memory={!ideas ? "unknown" : ideas.status === "no_memory" ? "empty" : "has-memory"}
        loading={!feed}
        cards={[]}
        suggestions={ideas?.cards}
        picks={ideas}
        calendar="unknown"
        now={Date.now()}
        onAsk={onAsk}
        onHide={(id) => void agent.hideFeedCard(id.replace(/^pick:/, "")).then(read, read)}
        onOpenCalendar={nothing}
        onConnectCalendar={nothing}
      />
    </>
  );
}
