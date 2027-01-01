// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { BankConnection } from "../../../../lib/desktop/bank";
import { inlineScriptHashes } from "../inline-scripts";

export const LINK_PAGE = "hussh-app://bank.local/";
const DONE = `${LINK_PAGE}done#`;
const LINK_TOKEN = /^link-(sandbox|development|production)-[\w-]{8,200}$/;

const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Connect your bank</title>
<style>:root{color-scheme:light dark}body{font:15px/1.5 system-ui;display:grid;place-content:center;min-height:100vh;margin:0}</style>
<p>Opening Plaid</p>
<script>
const asked = new URLSearchParams(location.search);
const done = (result) => location.assign(${JSON.stringify(DONE)} + encodeURIComponent(JSON.stringify(result)));
const failed = (code, message, metadata = {}) => done({ exit: true, metadata, error: { code, message } });
const script = document.createElement("script");
script.src = "https://cdn.plaid.com/link/v2/stable/link-initialize.js";
script.onerror = () => failed("LINK_LOAD_FAILED", "Plaid could not load. Check your connection and try again.");
script.onload = () => {
  const back = asked.get("back");
  Plaid.create({
    token: asked.get("token"),
    ...(back ? { receivedRedirectUri: back } : {}),
    onSuccess: (publicToken, metadata) => done({ publicToken, metadata }),
    onExit: (error, metadata) => error
      ? failed(error.error_code, error.display_message || error.error_message, metadata)
      : done({ exit: true, metadata }),
  }).open();
};
document.head.append(script);
</script></html>`;

/** Plaid's own page needs its script, its frames and its servers. Nothing else is allowed. */
export const linkPage = () =>
  new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": [
        "default-src 'none'",
        `script-src ${inlineScriptHashes(html).join(" ")} https://cdn.plaid.com`,
        "style-src 'unsafe-inline'",
        "img-src data: https://*.plaid.com",
        "frame-src https://*.plaid.com",
        "connect-src https://*.plaid.com",
        "base-uri 'none'",
      ].join("; "),
    },
  });

export function linkPageAddress(token: string, back?: string) {
  return `${LINK_PAGE}?${new URLSearchParams({ token, ...(back ? { back } : {}) })}`;
}

export const isLinkToken = (value: unknown): value is string =>
  typeof value === "string" && LINK_TOKEN.test(value);

/** What Plaid said, or null when the address is not the end of a connection. */
export function readResult(address: string): BankConnection | null {
  if (!address.startsWith(DONE)) return null;
  try {
    return JSON.parse(decodeURIComponent(address.slice(DONE.length))) as BankConnection;
  } catch {
    return { exit: true, metadata: {}, error: { code: "LINK_FAILED", message: "Plaid stopped." } };
  }
}

/** A bank with its own sign-in returns to One's website. Plaid continues here with that address. */
export function isBankReturn(address: string) {
  if (!URL.canParse(address)) return false;
  const { protocol, pathname, searchParams } = new URL(address);
  return (
    protocol === "https:" &&
    /\/plaid\/oauth\/return\/?$/.test(pathname) &&
    searchParams.has("oauth_state_id")
  );
}
