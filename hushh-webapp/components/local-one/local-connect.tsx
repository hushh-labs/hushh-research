// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useState } from "react";

import { ConnectSearchField } from "@/app/connect/connect-search-field";
import { Search, Users } from "@/components/icons";
import { LocalPageHeader } from "@/components/local-one/local-page";
import { NeedsAccount } from "@/components/local-one/needs-account";
import { ROUTES } from "@/lib/navigation/routes";
import { connectUnifiedTabs } from "@/lib/navigation/top-shell-tabs";

const VIEWS = {
  connections: {
    search: "Search by name or mail",
    icon: Users,
    title: "Build your connections",
    text: "Share location, circles, and updates with people you trust.",
  },
  discover: {
    search: "Search by name or mail",
    icon: Search,
    title: "Find people",
    text: "Look for people on One and connect with them.",
  },
  circles: {
    search: "Search circles",
    icon: Users,
    title: "No circles yet",
    text: "Bring family, friends or a team together in one place.",
  },
};

/** The web's Connect before the first connection. People and circles need an account. */
export function LocalConnect() {
  const [tab, setTab] = useState("connections");
  const [query, setQuery] = useState("");
  const { search, icon: Icon, title, text } = VIEWS[tab as keyof typeof VIEWS];
  const wanted = query.trim();
  return (
    <>
      <LocalPageHeader
        title="Connect"
        tabs={connectUnifiedTabs(tab)}
        onTab={(next) => {
          setTab(next);
          setQuery("");
        }}
      >
        <ConnectSearchField label={search} placeholder={search} value={query} onChange={setQuery} />
      </LocalPageHeader>
      <NeedsAccount
        icon={<Icon className="size-7" />}
        href={ROUTES.CONNECT}
        title={wanted ? "Nobody to search yet" : title}
        text={wanted ? "People and circles show up here once you have an account." : text}
      />
    </>
  );
}
