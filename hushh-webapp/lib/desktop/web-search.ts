// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Off until the person picks one. Nothing is searched before that. */
export const WEB_SEARCH_SERVICES = ["wikipedia", "tavily", "brave"] as const;
export type WebSearchService = (typeof WEB_SEARCH_SERVICES)[number];

export const WEB_SEARCH_NAMES: Record<WebSearchService, string> = {
  wikipedia: "Wikipedia",
  tavily: "Tavily",
  brave: "Brave Search",
};

/** What the page sees. The keys themselves stay in the vault. */
export interface WebSearchChoice {
  service: WebSearchService | null;
  /** The services that have the person's key. */
  withKey: WebSearchService[];
}

/** One search as it left the computer, shown with the answer. */
export interface WebSearchRecord {
  service: WebSearchService;
  query: string;
  results: { title: string; url: string }[];
}
