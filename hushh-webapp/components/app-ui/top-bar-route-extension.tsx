"use client";

import {
  useId,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { useVoiceSurfaceActive } from "@/lib/finance/actions/voice-surface-activity";
import { cn } from "@/lib/utils";

export type TopBarRouteExtensionWidth =
  | "default"
  | "reading"
  | "agent"
  | "connect"
  | "wide";

export type TopShellFrameBreadcrumbWidth =
  | "content"
  | "profile"
  | "agent"
  | "mutuals";

const WIDTH_CLASS_BY_PRESET: Record<TopBarRouteExtensionWidth, string> = {
  default: "mx-auto w-full",
  reading: "mx-auto w-full max-w-[var(--app-shell-reading)]",
  agent: "mx-auto w-full max-w-[var(--app-shell-agent)]",
  connect: "mx-auto w-full max-w-[calc(var(--app-shell-agent)-2*var(--page-inline-gutter-standard))]",
  wide: "mx-auto w-full",
};

/**
 * Shared modular header width contract: binds TopAppBar's outer frame width to
 * the active TopBarRouteExtension preset and route measure so header titles,
 * back buttons, attached tabs, search inputs, and body cards share one exact
 * left/right column axis on every route and viewport.
 */
export function resolveTopShellFrameMaxWidth(params: {
  extensionWidth?: TopBarRouteExtensionWidth | null;
  breadcrumbWidth?: TopShellFrameBreadcrumbWidth | null;
  pathname?: string | null;
}): string {
  if (params.extensionWidth === "connect" || params.extensionWidth === "agent") {
    return "var(--app-shell-agent)";
  }
  if (params.extensionWidth === "reading") {
    return "var(--app-shell-reading)";
  }
  if (params.breadcrumbWidth === "agent") {
    return "var(--app-shell-agent)";
  }
  if (params.breadcrumbWidth === "profile") {
    return "var(--app-shell-reading)";
  }
  if (params.breadcrumbWidth === "mutuals") {
    return "70rem";
  }
  if (params.pathname === "/one") {
    return "var(--app-shell-reading)";
  }
  return "80rem";
}

const EXTENSION_HEIGHT_VAR = "--top-shell-extension-h";

type ExtensionOwnerEntry = {
  id: string;
  width: TopBarRouteExtensionWidth;
  /** Last measured height, kept by the owner so a return visit lays out once. */
  measured: { current: number };
};

let hostElement: HTMLDivElement | null = null;
let publishedHeightPx = 0;
let tabsOpen = false;
const ownerStack: ExtensionOwnerEntry[] = [];
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getHostSnapshot() {
  return hostElement;
}

function getActiveOwnerEntry(): ExtensionOwnerEntry | null {
  return ownerStack.length > 0 ? ownerStack[ownerStack.length - 1] ?? null : null;
}

function getActiveExtensionWidthSnapshot(): TopBarRouteExtensionWidth | null {
  return getActiveOwnerEntry()?.width ?? null;
}

function getServerSnapshot() {
  return null;
}

export function useActiveTopBarRouteExtensionWidth(): TopBarRouteExtensionWidth | null {
  return useSyncExternalStore(
    subscribe,
    getActiveExtensionWidthSnapshot,
    getServerSnapshot,
  );
}

function registerHost(element: HTMLDivElement | null) {
  if (hostElement === element) return;
  hostElement = element;
  if (!element) publishNoHeader();
  notify();
}

function claimOwner(
  ownerId: string,
  width: TopBarRouteExtensionWidth,
  measured: { current: number },
) {
  const existing = ownerStack.findIndex((entry) => entry.id === ownerId);
  if (existing !== -1) {
    const current = ownerStack[existing]!;
    if (existing === ownerStack.length - 1 && current.width === width) {
      return;
    }
    ownerStack.splice(existing, 1);
  }
  ownerStack.push({ id: ownerId, width, measured });
  // Written before anything measures the page, so the reveal lays out once.
  if (measured.current > 0 && hostElement) publishExtensionHeight(measured.current);
  notify();
}

function releaseOwner(ownerId: string) {
  const existing = ownerStack.findIndex((entry) => entry.id === ownerId);
  if (existing === -1) return;
  ownerStack.splice(existing, 1);
  notify();
}

/**
 * Gives the open tab the height of its header once a commit is done, which is
 * still before paint. Inside the commit that swaps tabs the answer is not known:
 * the tab that leaves is not marked hidden yet, and the one that opens has not
 * claimed its header. A 0 written to either restyles and lays out all of it,
 * and once more when the real height follows.
 */
export function settleOpenTabHeight() {
  if (typeof document === "undefined") return;
  queueMicrotask(() => {
    if (!holdOpenTabHeight()) holdExtensionHeight(document.documentElement);
  });
}

function publishNoHeader() {
  publishExtensionHeight(0, false);
  settleOpenTabHeight();
}

function holdOpenTabHeight() {
  const pane = document.querySelector<HTMLElement>("[data-retained-tab-pane]:not([hidden])");
  if (pane) holdExtensionHeight(pane);
  return pane;
}

function publishExtensionHeight(heightPx: number, toOpenTab = true) {
  if (typeof document === "undefined") return;
  const rounded = Math.max(0, Math.ceil(heightPx));
  const root = document.documentElement;
  const changed = publishedHeightPx !== rounded;
  publishedHeightPx = rounded;
  const owner = getActiveOwnerEntry();
  if (owner && rounded > 0) owner.measured.current = rounded;
  const shell = hostElement?.closest<HTMLElement>('[data-testid="app-top-shell-layout"]');
  if (shell) holdExtensionHeight(shell);
  const pane = toOpenTab ? holdOpenTabHeight() : null;
  if ((toOpenTab && !pane) || !tabsOpen) holdExtensionHeight(root);
  // Notices sit outside both, so they read the height themselves.
  if (changed) notify();
  if (rounded > 0) {
    if (root.dataset.topShellHasExtension !== "true") root.dataset.topShellHasExtension = "true";
  } else if (root.dataset.topShellHasExtension !== undefined) {
    delete root.dataset.topShellHasExtension;
  }
}

/**
 * Give an element its own copy of the header height. A write on `<html>`
 * restyles every screen, kept tab and closed pane, so while a tab is open only
 * the header and that tab hold it. Everything else is a page outside the tabs,
 * which reads `<html>`.
 */
function holdExtensionHeight(element: HTMLElement) {
  const value = String(publishedHeightPx) + "px";
  if (element.style.getPropertyValue(EXTENSION_HEIGHT_VAR) !== value) {
    element.style.setProperty(EXTENSION_HEIGHT_VAR, value);
  }
}

/** The tab deck reports whether a tab is open. Leaving the tabs hands `<html>` the current height. */
export function setTabsOpen(open: boolean) {
  tabsOpen = open;
  if (!open) holdExtensionHeight(document.documentElement);
}

/** Passes the header height to what floats above every screen, such as notices. */
export function TopBarExtensionScope({ children }: { children: ReactNode }) {
  const height = useSyncExternalStore(subscribe, () => publishedHeightPx, () => 0);
  return (
    <div className="contents" style={{ [EXTENSION_HEIGHT_VAR]: `${height}px` } as CSSProperties}>
      {children}
    </div>
  );
}

function remeasureHost(observedHeightPx?: number) {
  if (!hostElement || hostElement.childElementCount === 0) {
    publishNoHeader();
    return;
  }
  if (typeof observedHeightPx === "number" && Number.isFinite(observedHeightPx)) {
    publishExtensionHeight(observedHeightPx);
    return;
  }
  publishExtensionHeight(hostElement.getBoundingClientRect().height);
}

/**
 * Shared layout-level slot rendered directly beneath the top app bar header row
 * inside `AppTopShell`. Any route-declared tabs and/or search bar portal here so
 * the shell's single edge-to-edge progressive fade mask wraps the entire pinned
 * stack with zero vertical bleed gap between header, tabs, and search.
 */
export function TopBarRouteExtensionHost() {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);
  const activeOwner = useSyncExternalStore(
    subscribe,
    getActiveOwnerEntry,
    getServerSnapshot,
  );

  useLayoutEffect(() => {
    const node = hostRef.current;
    registerHost(node);
    if (!node) return () => registerHost(null);

    const measure = (entries?: ResizeObserverEntry[]) => {
      if (node.childElementCount === 0) {
        publishNoHeader();
        return;
      }
      const observedHeight = entries?.[0]?.borderBoxSize?.[0]?.blockSize
        ?? entries?.[0]?.contentRect?.height;
      remeasureHost(observedHeight);
    };

    measure();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver((entries) => measure(entries));
      observer.observe(node);
      observerRef.current = observer;
    }

    return () => {
      observer?.disconnect();
      observerRef.current = null;
      registerHost(null);
    };
  }, []);

  useLayoutEffect(() => {
    const node = hostRef.current;
    if (!node || !activeOwner) {
      publishNoHeader();
      return;
    }
    if (node.childElementCount === 0) {
      // Activity can reclaim the slot before its portal subscribes again. Replay
      // the owner change without clearing the height the pane already holds.
      notify();
      return;
    }
    // Observing again reports the real size after layout, without a forced read,
    // so a first visit is measured, and a remembered height corrected, before paint.
    if (observerRef.current) {
      observerRef.current.unobserve(node);
      observerRef.current.observe(node);
    } else {
      remeasureHost();
    }
  }, [activeOwner]);

  return (
    <div
      ref={hostRef}
      data-slot="top-bar-route-extension"
      data-testid="top-bar-route-extension"
      className="pointer-events-auto relative w-full shrink-0 empty:hidden"
    />
  );
}

export interface TopBarRouteExtensionProps {
  children: ReactNode;
  /** Aligns attached controls to the route's authored reading/workspace width. */
  width?: TopBarRouteExtensionWidth;
  /** Explicit guard for sub-views; composes with retained `<Activity>` visibility. */
  active?: boolean;
  className?: string;
}

/**
 * Declarative per-route attachment that pins segmented tabs and/or search
 * directly beneath the shared top app bar inside its unified mask.
 *
 * When a route is backgrounded inside a React 19 `<Activity mode="hidden">`
 * retained tab slot, its slot is released so only the visible route occupies
 * the top bar. In standalone unit tests with no `AppTopShell` mounted, children
 * render inline in-flow without breaking existing harnesses.
 */
export function TopBarRouteExtension({
  children,
  width = "default",
  active = true,
  className,
}: TopBarRouteExtensionProps) {
  const ownerId = useId();
  const measuredRef = useRef(0);
  const surfaceActive = useVoiceSurfaceActive();
  const isActive = active && surfaceActive;
  const target = useSyncExternalStore(
    subscribe,
    getHostSnapshot,
    getServerSnapshot,
  );
  const activeOwner = useSyncExternalStore(
    subscribe,
    getActiveOwnerEntry,
    getServerSnapshot,
  );

  useLayoutEffect(() => {
    if (!isActive || !target) {
      releaseOwner(ownerId);
      return;
    }
    claimOwner(ownerId, width, measuredRef);
    return () => releaseOwner(ownerId);
  }, [isActive, ownerId, target, width]);

  // First: a tab that slides away to a screen with no top bar must not draw
  // its controls a second time inside the moving body.
  if (!isActive) return null;
  if (!target) {
    return <>{children}</>;
  }
  if (activeOwner?.id !== ownerId) {
    return null;
  }

  return createPortal(
    <div
      data-top-bar-extension-content="true"
      className={cn(
        WIDTH_CLASS_BY_PRESET[width],
        "pt-1 pb-2",
        className,
      )}
    >
      {children}
    </div>,
    target,
  );
}
