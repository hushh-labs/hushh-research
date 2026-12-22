"use client";

import type { useRouter } from "next/navigation";
import { PrefetchKind } from "next/dist/client/components/router-reducer/router-reducer-types";
import { isIOS } from "@/lib/capacitor/platform";

export const INTERNAL_APP_NAVIGATION_REQUEST_EVENT =
  "app-internal-navigation-requested";

export type InternalAppNavigationRequest = {
  href: string;
  replace?: boolean;
  scroll?: boolean;
  source?: "tap" | "back" | "voice" | "search" | "native_back" | "programmatic";
  transitionMode?: "full" | "contextual";
  feedback?: "selection" | "light";
};

// Native notification actions can arrive before React mounts the shared router
// listener on a terminated-app launch. Keep only the latest intent in memory;
// it contains route metadata, never credentials or decrypted information.
let pendingInternalNavigation: InternalAppNavigationRequest | null = null;

/** Packaged iOS warms static exported segment files directly while HushhPackagedRouteData
 * also serves <route>/index.txt for full RSC fetches; Android and web warm full Flight payloads. */
export function prefetchInternalRoute(router: Pick<ReturnType<typeof useRouter>, "prefetch">, href: string): void {
  if (isIOS()) {
    router.prefetch(href);
    return;
  }
  router.prefetch(href, { kind: PrefetchKind.FULL });
}

function canUseWindow(): boolean {
  return typeof window !== "undefined";
}

export function assignWindowLocation(nextUrl: string): void {
  if (!canUseWindow()) return;
  window.location.assign(nextUrl);
}

export function replaceWindowLocation(nextUrl: string): void {
  if (!canUseWindow()) return;
  window.location.replace(nextUrl);
}

export function reloadWindow(): void {
  if (!canUseWindow()) return;
  window.location.reload();
}

export function openExternalUrl(url: string): void {
  if (!canUseWindow()) return;
  window.open(url, "_blank", "noopener,noreferrer");
}

export function requestInternalAppNavigation(
  detail: InternalAppNavigationRequest,
): boolean {
  if (!canUseWindow()) return false;
  pendingInternalNavigation = detail;
  window.dispatchEvent(
    new CustomEvent<InternalAppNavigationRequest>(
      INTERNAL_APP_NAVIGATION_REQUEST_EVENT,
      { detail },
    ),
  );
  return true;
}

export function consumePendingInternalAppNavigation(): InternalAppNavigationRequest | null {
  const pending = pendingInternalNavigation;
  pendingInternalNavigation = null;
  return pending;
}

export function acknowledgeInternalAppNavigation(
  detail: InternalAppNavigationRequest,
): void {
  if (pendingInternalNavigation === detail) {
    pendingInternalNavigation = null;
  }
}
