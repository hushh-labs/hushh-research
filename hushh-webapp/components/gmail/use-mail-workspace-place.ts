"use client";

import { Capacitor } from "@capacitor/core";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { useBackLayer } from "@/lib/navigation/back-layers";
import { normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";
import { getAppScrollRoot, restoreAppScroll, scrollAppToTop } from "@/lib/navigation/use-scroll-reset";
import type { GmailWorkspace } from "./gmail-workspace-navigation";

/** How a place is left. Without any of these it is remembered where the page is now. */
export type LeaveMailPlace = {
  /** Where to come back to, when that is not where the page is now. */
  place?: number;
  /** The place being left keeps the scroll it already had. */
  keep?: boolean;
  /** Where the next place opens this once, instead of where it was left. */
  top?: number;
};

/** Says in the page's address what is on screen, so a reload or a copied link opens it. No history is added. */
export function changeMailAddress(change: (address: URLSearchParams) => void) {
  const url = new URL(window.location.href);
  if (normalizeStaticExportPathname(url.pathname) !== ROUTES.GMAIL) return;
  change(url.searchParams);
  if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url);
}

type PageHistory = { currentEntry: { index: number } | null; entries: () => { sameDocument: boolean }[] };

/**
 * After a reload the history before this place belongs to the page that is gone, so Back would leave Mail. The
 * Overview goes in between, as it was before the reload. Only where Back is caught before the address changes
 * (see web-history-back.ts): elsewhere it would open this place again.
 */
function keepBackInMail() {
  const history = (window as Window & { navigation?: PageHistory }).navigation;
  if (!history || Capacitor.isNativePlatform() || !/(?:Chrome|Chromium)\//.test(navigator.userAgent)) return;
  const before = history.entries()[(history.currentEntry?.index ?? 0) - 1];
  if (!before || before.sameDocument) return;
  const here = window.location.href;
  changeMailAddress((address) => address.delete("workspace"));
  if (window.location.href === here) return;
  window.history.pushState(window.history.state, "", here);
  // The app's own Back reads which entry it is on from this. Nothing is navigated.
  window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
}

/**
 * Where the owner is in Mail, and where they were. Each place keeps its own scroll. Back, on screen or from
 * the system, returns to the place whose button opened this one, or else to the Overview, and then leaves Mail.
 */
export function useMailWorkspacePlace(
  workspace: GmailWorkspace,
  setWorkspace: (workspace: GmailWorkspace) => void,
  enabled: boolean,
) {
  const [openedFrom, setOpenedFrom] = useState<GmailWorkspace | null>(null);

  const places = useRef<Partial<Record<GmailWorkspace, number>>>({});
  const arriving = useRef<number | undefined>(undefined);
  const go = useCallback((next: GmailWorkspace, { place, keep, top }: LeaveMailPlace = {}) => {
    // Read before the panels change: a shorter one would already have moved the page.
    if (enabled && !keep) places.current[workspace] = place ?? getAppScrollRoot()?.scrollTop ?? window.scrollY;
    arriving.current = top;
    setWorkspace(next);
  }, [enabled, setWorkspace, workspace]);
  /** A tab, the list menu, or Mail itself. */
  const select = useCallback((next: GmailWorkspace, leave?: LeaveMailPlace) => {
    setOpenedFrom(null);
    go(next, leave);
  }, [go]);
  /** A button on one place that opens another, at its top. */
  const open = useCallback((next: GmailWorkspace) => {
    setOpenedFrom(workspace);
    go(next, { top: 0 });
  }, [go, workspace]);

  const shown = useRef<GmailWorkspace | null>(null);
  useLayoutEffect(() => {
    const first = shown.current === null;
    if (!enabled || shown.current === workspace) return;
    shown.current = workspace;
    if (first) return;
    const place = arriving.current ?? places.current[workspace] ?? 0;
    arriving.current = undefined;
    if (place) return restoreAppScroll(place);
    scrollAppToTop();
    // Once more after the panels have changed height, which can move the page again.
    const frame = requestAnimationFrame(() => scrollAppToTop());
    return () => cancelAnimationFrame(frame);
  }, [enabled, workspace]);
  useEffect(() => {
    if (!enabled) return;
    changeMailAddress((address) => (workspace === "overview" ? address.delete("workspace") : address.set("workspace", workspace)));
    if (workspace !== "overview") keepBackInMail();
  }, [enabled, workspace]);

  useBackLayer(ROUTES.GMAIL, enabled && workspace !== "overview" ? 1 : 0, () => {
    setOpenedFrom(null);
    go(openedFrom && openedFrom !== workspace ? openedFrom : "overview");
    return true;
  });
  return { select, open };
}
