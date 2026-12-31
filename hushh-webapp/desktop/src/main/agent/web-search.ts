// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { WEB_SEARCH_SERVICES } from "../../../../lib/desktop/web-search";
import type { WebSearchChoice, WebSearchService } from "../../../../lib/desktop/web-search";
import type { Change, OpenVault } from "../vault/store";

const SETTING = "setting:web-search";
const RESULTS = 5;
const TEXT_MAX = 700;
const KEY_MAX = 200;
const WAIT_MS = 12_000;

export interface WebResult {
  title: string;
  url: string;
  text: string;
}

export type WebSearchErrorCode = "off" | "key_refused" | "limit_reached" | "offline" | "failed";

export class WebSearchError extends Error {
  constructor(readonly code: WebSearchErrorCode) {
    super(code);
  }
}

interface Setting {
  service: WebSearchService | null;
  keys: Partial<Record<WebSearchService, string>>;
}

interface Service {
  needsKey: boolean;
  request(query: string, key: string): [address: string, init?: RequestInit];
  read(answer: any): { title?: unknown; url?: unknown; text?: unknown }[];
}

const address = (base: string, query: Record<string, string | number>) =>
  `${base}?${new URLSearchParams(Object.entries(query).map(([name, value]) => [name, String(value)]))}`;

/** To add a service: its name in lib/desktop/web-search.ts, and how to ask it here. */
const SERVICES: Record<WebSearchService, Service> = {
  wikipedia: {
    needsKey: false,
    request: (query) => [
      address("https://en.wikipedia.org/w/api.php", {
        action: "query",
        format: "json",
        formatversion: 2,
        generator: "search",
        gsrsearch: query,
        gsrlimit: RESULTS,
        prop: "extracts|info",
        exintro: 1,
        explaintext: 1,
        exlimit: RESULTS,
        inprop: "url",
      }),
    ],
    read: ({ query }) =>
      (query?.pages ?? [])
        .sort((a: { index: number }, b: { index: number }) => a.index - b.index)
        .map((page: any) => ({ title: page.title, url: page.fullurl, text: page.extract })),
  },
  tavily: {
    needsKey: true,
    request: (query, key) => [
      "https://api.tavily.com/search",
      {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ query, max_results: RESULTS }),
      },
    ],
    read: ({ results }) =>
      (results ?? []).map(({ title, url, content }: any) => ({ title, url, text: content })),
  },
  brave: {
    needsKey: true,
    request: (query, key) => [
      address("https://api.search.brave.com/res/v1/web/search", {
        q: query,
        count: RESULTS,
        text_decorations: "false",
      }),
      { headers: { accept: "application/json", "x-subscription-token": key } },
    ],
    read: ({ web }) =>
      (web?.results ?? []).map(({ title, url, description, extra_snippets = [] }: any) => ({
        title,
        url,
        text: [description, ...extra_snippets].join(" "),
      })),
  },
};

const isService = (value: unknown): value is WebSearchService =>
  (WEB_SEARCH_SERVICES as readonly unknown[]).includes(value);

const readSetting = async (vault: OpenVault) =>
  (await vault.get<Setting>(SETTING)) ?? { service: null, keys: {} };

export async function readChoice(vault: OpenVault): Promise<WebSearchChoice> {
  const { service, keys } = await readSetting(vault);
  return { service, withKey: WEB_SEARCH_SERVICES.filter((name) => keys[name]) };
}

/** The change that turns search on, off or to another service. An empty key removes the saved one. */
export async function choose(vault: OpenVault, service: unknown, key?: unknown): Promise<Change> {
  if (service !== null && !isService(service)) throw new Error("ARGUMENT_INVALID");
  const { keys } = await readSetting(vault);
  const next = { ...keys };
  if (service && typeof key === "string") {
    const clean = key.trim();
    if (clean.length > KEY_MAX || !/^[\x21-\x7e]*$/.test(clean)) throw new Error("KEY_INVALID");
    if (clean) next[service] = clean;
    else delete next[service];
  }
  if (service && SERVICES[service].needsKey && !next[service]) throw new Error("KEY_MISSING");
  return { id: SETTING, kind: "setting", value: { service, keys: next } satisfies Setting };
}

/** Sends the query, and nothing else about the person or the chat, to the service they chose. */
export async function searchWeb(
  vault: OpenVault,
  query: string,
  request: typeof fetch,
  signal?: AbortSignal,
): Promise<{ service: WebSearchService; results: WebResult[] }> {
  const { service, keys } = await readSetting(vault);
  if (!service) throw new WebSearchError("off");
  const { request: ask, read } = SERVICES[service];
  const [url, init] = ask(query, keys[service] ?? "");
  const limit = AbortSignal.timeout(WAIT_MS);
  let answer: Response;
  try {
    answer = await request(url, {
      ...init,
      credentials: "omit",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
  } catch {
    signal?.throwIfAborted();
    throw new WebSearchError("offline");
  }
  if (!answer.ok) throw new WebSearchError(refusal(answer.status));
  let found: ReturnType<Service["read"]>;
  try {
    found = read(await answer.json());
  } catch {
    signal?.throwIfAborted();
    throw new WebSearchError("failed");
  }
  const results = found.filter(isResult).slice(0, RESULTS);
  return {
    service,
    results: results.map(({ title, url, text }) => ({
      title: plain(title).slice(0, 160),
      url,
      text: plain(text).slice(0, TEXT_MAX),
    })),
  };
}

/** Brave answers a wrong key with 422, Tavily a used-up plan with 432 or 433. */
function refusal(status: number): WebSearchErrorCode {
  if ([401, 403, 422].includes(status)) return "key_refused";
  return [402, 429, 432, 433].includes(status) ? "limit_reached" : "failed";
}

const plain = (text: string) => text.replace(/\s+/g, " ").trim();

const isResult = (result: { title?: unknown; url?: unknown; text?: unknown }): result is WebResult =>
  typeof result.title === "string" &&
  typeof result.text === "string" &&
  typeof result.url === "string" &&
  /^https?:\/\//.test(result.url);
