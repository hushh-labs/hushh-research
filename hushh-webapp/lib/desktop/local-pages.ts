// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";

export type LocalPageName = "chat" | "dashboard" | "connect" | "feed" | "files";

export const LOCAL_PAGES: Record<LocalPageName, string> = {
  chat: ROUTES.HOME,
  dashboard: ROUTES.ONE_HOME,
  connect: ROUTES.CONNECT,
  feed: ROUTES.ONE_FEED,
  files: ROUTES.ONE_FILES,
};

/** The page an address opens without an account, or null for one that needs an account to exist. */
export function localPageOf(pathname: string | null): LocalPageName | null {
  const address = normalizeStaticExportPathname(pathname || ROUTES.HOME);
  const names = Object.keys(LOCAL_PAGES) as LocalPageName[];
  return names.find((name) => LOCAL_PAGES[name] === address) ?? null;
}

/** Changes the address only, so the open chat, its draft and the unlocked vault stay as they are. */
export function openLocalPage(name: LocalPageName) {
  if (localPageOf(window.location.pathname) !== name || window.location.search)
    window.history.pushState(null, "", LOCAL_PAGES[name]);
}

/** An agent on the Dashboard by its capability id, or null for all of them. */
export function openLocalAgent(id: string | null) {
  const query = id ? `?open=${encodeURIComponent(id)}` : "";
  window.history.pushState(null, "", `${LOCAL_PAGES.dashboard}${query}`);
}
