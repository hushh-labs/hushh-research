"use client";

import { useEffect } from "react";

import { useAuth } from "@/hooks/use-auth";
import {
  markCampaignAttributionBound,
  readPendingCampaignAttribution,
} from "@/lib/observability/growth";
import { captureInboundReferralAttribution } from "@/lib/referral/attribution-handoff";
import {
  clearPendingAttribution,
  readPendingAttribution,
} from "@/lib/referral/pending-attribution";
import { notifyReferralPresenceEligibilityChanged } from "@/lib/referral/presence-eligibility-events";
import { ReferralService } from "@/lib/services/referral-service";

const inFlightReferralBinds = new Map<string, Promise<string | null>>();
const inFlightCampaignBinds = new Map<string, Promise<void>>();

/**
 * Redeem pending referral and first-touch campaign attribution once the person
 * is signed in.
 *
 * This runs globally for signed-in routes (not only on the Referrals tab),
 * because a newly referred or campaign-acquired person has no reason to open
 * the Referrals tab during onboarding.
 *
 * It is silent by design. Every outcome the server can return -- bound, already
 * referred, self-referral, expired, an account that predates the link -- is a
 * fact about attribution, not something the person did wrong, and none of them
 * should interrupt someone who is simply trying to use the app. Pending handles
 * are cleared after a definitive server response. Transient failures retain
 * them until redemption succeeds or their 30-day local TTL expires.
 */
export function useRedeemReferralAttribution(): void {
  const { user, userId, loading } = useAuth();

  useEffect(() => {
    if (loading || !user) return;
    let cancelled = false;
    const ownerId = userId ?? user.uid;

    const redeemReferral = async (idToken: string): Promise<string | null> => {
      let attributionId = readPendingAttribution();
      if (!attributionId && typeof window !== "undefined") {
        const pathname = window.location.pathname || "/";
        if (!pathname.startsWith("/r/")) {
          attributionId = await captureInboundReferralAttribution(
            pathname,
            window.location.search || "",
          );
        }
      }
      if (cancelled || !attributionId) return null;

      const dedupeKey = `${ownerId}:${attributionId}`;
      const existing = inFlightReferralBinds.get(dedupeKey);
      if (existing) return existing;

      const work = (async () => {
        try {
          const result = await ReferralService.bind({ idToken, attributionId });
          if (result.status === "bound" || result.status === "already_referred") {
            notifyReferralPresenceEligibilityChanged(ownerId);
          }
          if (
            result.status !== "unavailable" &&
            readPendingAttribution() === attributionId
          ) {
            clearPendingAttribution();
          }
          return result.status === "bound" ? attributionId : null;
        } catch {
          // Preserve the attribution through transient network failures.
          return null;
        }
      })();

      inFlightReferralBinds.set(dedupeKey, work);
      try {
        return await work;
      } finally {
        if (inFlightReferralBinds.get(dedupeKey) === work) {
          inFlightReferralBinds.delete(dedupeKey);
        }
      }
    };

    const redeemCampaign = async (
      idToken: string,
      boundReferralId: string | null,
    ): Promise<void> => {
      const pendingCampaign = readPendingCampaignAttribution(ownerId);
      if (cancelled || !pendingCampaign) return;

      const existing = inFlightCampaignBinds.get(ownerId);
      if (existing) {
        await existing;
        return;
      }

      const work = (async () => {
        try {
          const result = await ReferralService.bindCampaignAttribution({
            idToken,
            utmSource: pendingCampaign.utmSource,
            utmMedium: pendingCampaign.utmMedium,
            utmCampaign: pendingCampaign.utmCampaign,
            utmContent: pendingCampaign.utmContent,
            utmTerm: pendingCampaign.utmTerm,
            referrerHost: pendingCampaign.referrerHost,
            landingRoute: pendingCampaign.landingPath,
            referralAttributionId: boundReferralId ?? undefined,
            firstSeenAt: pendingCampaign.capturedAt,
          });
          if (result.status !== "unavailable") {
            markCampaignAttributionBound(ownerId);
          }
        } catch {
          // Preserve campaign attribution through transient failures.
        }
      })();

      inFlightCampaignBinds.set(ownerId, work);
      try {
        await work;
      } finally {
        if (inFlightCampaignBinds.get(ownerId) === work) {
          inFlightCampaignBinds.delete(ownerId);
        }
      }
    };

    const redeem = async () => {
      if (cancelled) return;
      const hasReferralWork = Boolean(
        readPendingAttribution() ||
          (typeof window !== "undefined" &&
            !window.location.pathname.startsWith("/r/") &&
            (window.location.search.includes("ref=") ||
              window.location.search.includes("att="))),
      );
      const hasCampaignWork = Boolean(readPendingCampaignAttribution(ownerId));
      if (!hasReferralWork && !hasCampaignWork) return;

      try {
        const idToken = await user.getIdToken();
        if (cancelled) return;
        const boundReferralId = await redeemReferral(idToken);
        if (cancelled) return;
        await redeemCampaign(idToken, boundReferralId);
      } catch {
        // Preserve pending attribution through transient token or network errors.
      }
    };

    void redeem();
    const retry = () => {
      void redeem();
    };
    window.addEventListener("online", retry);
    const timer = window.setInterval(retry, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("online", retry);
    };
  }, [loading, user, userId]);
}
