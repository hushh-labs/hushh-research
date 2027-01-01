// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { ExpectedReturn } from "../../../../lib/desktop/account";

/** Which page of One a browser visit comes back to, and the values its address must carry. */
export interface ReturnRule {
  back: string;
  match: Record<string, string>;
}

/** Providers whose addresses don't name their own way back, so One's page says it. */
const NAMED_BY_PAGE = new Set(["checkout.stripe.com", "connect.stripe.com", "verify.stripe.com"]);

const parseUrl = (address: unknown) =>
  typeof address === "string" && URL.canParse(address) ? new URL(address) : null;
const withoutSlash = (path: string) => path.replace(/\/$/, "");

/** The path to open in One, or null when this is not the return the rule waits for. */
export function acceptReturn(rule: ReturnRule, address: string): string | null {
  const url = URL.canParse(address, ONE_SITE) ? new URL(address, ONE_SITE) : null;
  if (url?.origin !== ONE_SITE || withoutSlash(url.pathname) !== rule.back) return null;
  const matches = Object.entries(rule.match).every(([name, value]) => {
    const found = url.searchParams.getAll(name);
    return found.length === 1 && found[0] === value;
  });
  return matches ? url.pathname + url.search : null;
}

/** A provider's sign-in address names its own way back, in redirect_uri and state. */
export function ruleFromSignIn(address: string): ReturnRule | null {
  const query = parseUrl(address)?.searchParams;
  const back = parseUrl(query?.get("redirect_uri"));
  const state = query?.get("state");
  if (back?.origin !== ONE_SITE || !state || back.search) return null;
  return { back: withoutSlash(back.pathname), match: { state } };
}

export function readExpectedReturn(value: unknown): ExpectedReturn | null {
  const { to, back, match, popup } = (value ?? {}) as Partial<ExpectedReturn>;
  const url = parseUrl(to);
  if (!url || url.protocol !== "https:" || !NAMED_BY_PAGE.has(url.hostname)) return null;
  if (url.port || url.username || url.password) return null;
  if (typeof back !== "string" || !/^\/[\w/-]+$/.test(back) || back.startsWith("//")) return null;
  if (!match || typeof match !== "object") return null;
  const pairs = Object.entries(match);
  const valid = pairs.every(
    ([name, text]) =>
      /^\w{1,64}$/.test(name) && typeof text === "string" && text && text.length <= 200,
  );
  if (!pairs.length || pairs.length > 8 || !valid) return null;
  return { to: url.href, back, match: Object.fromEntries(pairs), popup: popup === true };
}
