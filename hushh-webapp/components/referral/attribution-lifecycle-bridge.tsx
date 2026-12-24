"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";

import { isAnalyticsExemptRoute } from "@/lib/navigation/routes";
import { captureInboundReferralAttribution } from "@/lib/referral/attribution-handoff";
import { useRedeemReferralAttribution } from "@/lib/referral/use-redeem-referral-attribution";

/**
 * Global referral and campaign attribution lifecycle owner.
 *
 * Mounted inside AuthProvider beside ObservabilityRouteObserver so:
 *  1. Referral codes forwarded from www.hussh.si (`/?ref=<slug>&utm_*`) or
 *     opaque handles carried across an in-app browser -> Safari/Chrome handoff
 *     (`/login?att=<id>`) are captured on any non-exempt entry route.
 *  2. Signed-in accounts bind both referral and first-touch campaign
 *     attribution server-side regardless of which route they land on after auth
 *     (`/`, `/phone`, `/one/setup`, `/one`, `/kai`).
 */
export function AttributionLifecycleBridge() {
  const pathname = usePathname() || "/";

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (isAnalyticsExemptRoute(pathname) || isAnalyticsExemptRoute(window.location.pathname)) {
      return;
    }
    // `/r/[slug]` owns its dedicated welcome/resolve UX.
    if (pathname.startsWith("/r/")) return;
    void captureInboundReferralAttribution(pathname, window.location.search || "");
  }, [pathname]);

  useRedeemReferralAttribution();
  return null;
}
