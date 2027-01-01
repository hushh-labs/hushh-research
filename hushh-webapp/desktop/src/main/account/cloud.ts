// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { net } from "electron";
import type { Session } from "electron";

import { DEFAULT_LOCAL_APP_ORIGIN, mayLeaveWithoutAccount } from "../security-policy.mjs";
import type { Account } from "./account";

const KEPT_HERE = /^(cookie|host|origin|referer|connection|content-length|sec-.*|proxy-.*)$/i;
const NOT_FOR_PAGES = ["set-cookie", "content-encoding", "content-length", "transfer-encoding"];

/**
 * Sends a page's /api request on to One's website, which has the same routes as in a browser.
 * Without an account nothing leaves this computer: only a signed-in page has a bearer token.
 */
export async function answerApi(account: Account, request: Request): Promise<Response> {
  if (!account.userId && !request.headers.has("authorization"))
    return new Response(null, { status: 404 });
  const { pathname, search } = new URL(request.url);
  const headers = new Headers([...request.headers].filter(([name]) => !KEPT_HERE.test(name)));
  headers.set("origin", ONE_SITE);
  try {
    const answer = await net.fetch(`${ONE_SITE}${pathname}${search}`, {
      method: request.method,
      headers,
      body: request.body,
      duplex: "half",
      credentials: "omit",
      cache: "no-store",
      signal: request.signal,
    } as RequestInit);
    const kept = new Headers(answer.headers);
    NOT_FOR_PAGES.forEach((name) => kept.delete(name));
    return new Response(answer.body, { status: answer.status, headers: kept });
  } catch {
    return Response.error(); // The page sees what a browser shows it when it is offline.
  }
}

/**
 * What a page asks for directly: Google's sign-in service and the person's private agent. Both
 * know One by its website's address, so the app speaks for that address, and only for its own page.
 */
export function limitRequests(session: Session, account: Account) {
  const filter = { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] };
  // Requests of the app itself, such as a model download, have no page.
  const ofPage = (details: { webContentsId?: number }) => details.webContentsId !== undefined;

  session.webRequest.onBeforeRequest(filter, (details, answer) =>
    answer({ cancel: ofPage(details) && !account.userId && !mayLeaveWithoutAccount(details.url) }),
  );
  session.webRequest.onBeforeSendHeaders(filter, (details, answer) => {
    const { requestHeaders } = details;
    if (ofPage(details)) {
      requestHeaders.Referer = `${ONE_SITE}/`;
      if (requestHeaders.Origin) requestHeaders.Origin = ONE_SITE;
    }
    answer({ requestHeaders });
  });
  session.webRequest.onHeadersReceived(filter, (details, answer) => {
    const responseHeaders = details.responseHeaders ?? {};
    for (const [name, values] of Object.entries(responseHeaders)) {
      if (name.toLowerCase() === "access-control-allow-origin" && values.includes(ONE_SITE))
        responseHeaders[name] = [DEFAULT_LOCAL_APP_ORIGIN];
    }
    answer(ofPage(details) ? { responseHeaders } : {});
  });
}
