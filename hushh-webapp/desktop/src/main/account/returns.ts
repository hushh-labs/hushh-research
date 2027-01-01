// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { BrowserWindow, dialog } from "electron";
import type { WebContents } from "electron";
import type http from "node:http";

import type { Desktop } from "../desktop";
import { DEFAULT_LOCAL_APP_ORIGIN, isSafeToOpenOutside } from "../security-policy.mjs";
import { openOutside } from "../window-rules";
import { siteHas } from "./ask-browser";
import { listenOnLoopback, respond, respondWithPage, sameText, secret } from "./loopback";
import type { Loopback } from "./loopback";
import { acceptReturn, readExpectedReturn, ruleFromSignIn } from "./return-rules";
import type { ReturnRule } from "./return-rules";
import { showWaiting } from "./waiting-popup";

const OPEN_PAGE = "/desktop/open";

export interface BrowserVisit extends ReturnRule {
  to: string;
  minutes?: number;
  /** Opens the return page itself if it is still there. Otherwise onReturn gets the path. */
  popup?: BrowserWindow;
  onReturn(path: string): void;
}
interface Waiting extends BrowserVisit {
  key: string;
  timer: NodeJS.Timeout;
}
export type Returns = ReturnType<typeof addReturns>;

/**
 * Google, Stripe and others continue in the system browser, and the answer comes back to the page
 * that asked. The browser first opens the website's /desktop/open, which remembers this one return
 * in a cookie and sends it to /go here. After the provider, the website's normal return page sees
 * the cookie and sends the browser to /return here.
 */
export function addReturns(desktop: Desktop) {
  const waiting = new Map<string, Waiting>();
  let listener: Promise<Loopback> | null = null;

  function end(visit: Waiting) {
    if (!waiting.delete(visit.key)) return;
    clearTimeout(visit.timer);
    if (waiting.size) return;
    void listener?.then(
      (open) => open.close(),
      () => {},
    );
    listener = null;
  }

  function handle(url: URL, response: http.ServerResponse) {
    const key = url.searchParams.get("key") ?? "";
    const visit = [...waiting.values()].find((candidate) => sameText(candidate.key, key));
    const refuse = (title: string) =>
      respondWithPage(response, 410, title, "Go back to One and try again.");

    if (url.pathname === "/go") {
      if (!visit) return refuse("This link has expired");
      return respond(response, 302, { location: visit.to });
    }
    if (url.pathname !== "/return") return respond(response, 404);
    const path = visit && acceptReturn(visit, url.searchParams.get("to") ?? "");
    if (!path) return refuse("One is not waiting for this");
    end(visit);
    respondWithPage(response, 200, "Go back to One", "You can close this tab.");
    desktop.show();
    if (!visit.popup || visit.popup.isDestroyed()) return visit.onReturn(path);
    void visit.popup.loadURL(DEFAULT_LOCAL_APP_ORIGIN + path).catch(() => {});
  }

  /** Ends a visit that can't go on. Its popup can be gone already, or wait for a newer visit. */
  function giveUp(visit: Waiting) {
    if (!waiting.has(visit.key)) return;
    end(visit);
    if (visit.popup && !visit.popup.isDestroyed()) visit.popup.close();
  }

  async function openInBrowser(visit: Waiting) {
    const found = await siteHas(OPEN_PAGE);
    if (!waiting.has(visit.key)) return;
    if (!found) {
      giveUp(visit);
      const message = "Connect this in your browser for now. It then shows up here too.";
      return void dialog.showMessageBox({ message, buttons: ["OK"] });
    }
    listener ??= listenOnLoopback(handle);
    const { port } = await listener;
    if (!waiting.has(visit.key)) return;
    const query = new URLSearchParams({
      back: visit.back,
      match: new URLSearchParams(visit.match).toString(),
      port: String(port),
      key: visit.key,
      minutes: String(visit.minutes ?? 15),
    });
    openOutside(`${ONE_SITE}${OPEN_PAGE}?${query}`);
  }

  /** Opens `to` in the browser and waits for its return. Gives back a way to stop waiting. */
  function openAndReturn(details: BrowserVisit) {
    const timer = setTimeout(() => end(visit), (details.minutes ?? 15) * 60_000);
    const visit: Waiting = { ...details, key: secret(), timer };
    waiting.set(visit.key, visit);
    openInBrowser(visit).catch(() => giveUp(visit));
    return () => end(visit);
  }

  const stopFor = new WeakMap<WebContents, () => void>();
  function openFor(page: WebContents, to: string, rule: ReturnRule) {
    const owner = BrowserWindow.fromWebContents(page);
    const popup = owner && owner !== desktop.window ? owner : undefined;
    stopFor.get(page)?.();
    const stop = openAndReturn({ ...rule, to, popup, onReturn: (path) => desktop.tell("account:return", path) });
    stopFor.set(page, stop);
    if (!popup) return;
    popup.once("closed", stop);
    showWaiting(page, to);
  }

  /** What One's page said about the address its popup leaves for next. */
  const expected = new Map<string, ReturnRule>();
  desktop.answer("account:expect-return", async (value) => {
    const next = readExpectedReturn(value);
    if (!next || !desktop.window) return false;
    if (next.popup) expected.set(next.to, next);
    else openFor(desktop.window.webContents, next.to, next);
    return true;
  });

  desktop.onQuit(() => [...waiting.values()].forEach(end));
  return {
    openAndReturn,
    /** Takes over a page that leaves for a provider. False when it is any other address. */
    leave(page: WebContents, to: string) {
      const rule = expected.get(to) ?? ruleFromSignIn(to);
      expected.delete(to);
      if (!rule || !isSafeToOpenOutside(to)) return false;
      openFor(page, to, rule);
      return true;
    },
  };
}
