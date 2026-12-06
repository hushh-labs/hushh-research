"use client";

import {
  useId,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { useVoiceSurfaceActive } from "@/lib/kai/actions/voice-surface-activity";
import { cn } from "@/lib/utils";

export type TopBarRouteExtensionWidth =
  | "default"
  | "reading"
  | "agent"
  | "connect"
  | "wallet"
  | "wide";

const WIDTH_CLASS_BY_PRESET: Record<TopBarRouteExtensionWidth, string> = {
  default: "mx-auto w-full",
  reading: "mx-auto w-full max-w-[54rem]",
  agent: "mx-auto w-full max-w-[var(--app-shell-agent)]",
  connect: "mx-auto w-full max-w-[calc(47.5rem-2*var(--page-inline-gutter-standard))]",
  wallet: "mx-auto w-full max-w-[1080px]",
  wide: "mx-auto w-full",
};

const EXTENSION_HEIGHT_VAR = "--top-shell-extension-h";

let hostElement: HTMLDivElement | null = null;
const ownerStack: string[] = [];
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

function getActiveOwnerSnapshot() {
  return ownerStack.length > 0 ? ownerStack[ownerStack.length - 1] ?? null : null;
}

function getServerSnapshot() {
  return null;
}

function registerHost(element: HTMLDivElement | null) {
  if (hostElement === element) return;
  hostElement = element;
  if (!element && typeof document !== "undefined") {
    publishExtensionHeight(0);
  }
  notify();
}

function claimOwner(ownerId: string) {
  const existing = ownerStack.indexOf(ownerId);
  if (existing !== -1) ownerStack.splice(existing, 1);
  ownerStack.push(ownerId);
  notify();
}

function releaseOwner(ownerId: string) {
  const existing = ownerStack.indexOf(ownerId);
  if (existing === -1) return;
  ownerStack.splice(existing, 1);
  notify();
}

function publishExtensionHeight(heightPx: number) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const rounded = Math.max(0, Math.ceil(heightPx));
  if (rounded > 0) {
    root.style.setProperty(EXTENSION_HEIGHT_VAR, `${rounded}px`);
    root.dataset.topShellHasExtension = "true";
  } else {
    root.style.setProperty(EXTENSION_HEIGHT_VAR, "0px");
    delete root.dataset.topShellHasExtension;
  }
}

function remeasureHost() {
  if (!hostElement || hostElement.childElementCount === 0) {
    publishExtensionHeight(0);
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
  const activeOwner = useSyncExternalStore(
    subscribe,
    getActiveOwnerSnapshot,
    getServerSnapshot,
  );

  useLayoutEffect(() => {
    const node = hostRef.current;
    registerHost(node);
    if (!node) return () => registerHost(null);

    const measure = () => {
      if (node.childElementCount === 0) {
        publishExtensionHeight(0);
        return;
      }
      publishExtensionHeight(node.getBoundingClientRect().height);
    };

    measure();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(node);
    }

    return () => {
      observer?.disconnect();
      publishExtensionHeight(0);
      registerHost(null);
    };
  }, []);

  useLayoutEffect(() => {
    const node = hostRef.current;
    if (!node || !activeOwner || node.childElementCount === 0) {
      publishExtensionHeight(0);
      return;
    }
    publishExtensionHeight(node.getBoundingClientRect().height);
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
  const surfaceActive = useVoiceSurfaceActive();
  const isActive = active && surfaceActive;
  const target = useSyncExternalStore(
    subscribe,
    getHostSnapshot,
    getServerSnapshot,
  );
  const activeOwner = useSyncExternalStore(
    subscribe,
    getActiveOwnerSnapshot,
    getServerSnapshot,
  );

  useLayoutEffect(() => {
    if (!isActive || !target) {
      releaseOwner(ownerId);
      return;
    }
    claimOwner(ownerId);
    remeasureHost();
    return () => {
      releaseOwner(ownerId);
      remeasureHost();
    };
  }, [isActive, ownerId, target]);

  useLayoutEffect(() => {
    if (isActive && target && activeOwner === ownerId) {
      remeasureHost();
    }
  });

  if (!target) {
    return <>{children}</>;
  }
  if (!isActive || activeOwner !== ownerId) {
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
