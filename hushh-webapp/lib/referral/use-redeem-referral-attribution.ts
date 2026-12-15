"use client";

import { useEffect } from "react";

import { useAuth } from "@/hooks/use-auth";
import {
  clearPendingAttribution,
  readPendingAttribution,
} from "@/lib/referral/pending-attribution";
import { ReferralService } from "@/lib/services/referral-service";
import { ApiError } from "@/lib/services/api-client";
import { notifyReferralPresenceEligibilityChanged } from "@/lib/referral/presence-eligibility-events";

/**
 * Redeem a pending referral attribution once the person is signed in.
 *
 * This is the one place a referral relationship is created, and it runs on
 * entry to One rather than on the Referrals tab, because the person being
 * referred has no reason to ever open that tab.
 *
 * It is silent by design. Every outcome the server can return -- bound, already
 * referred, self-referral, expired, an account that predates the link -- is a
 * fact about attribution, not something the person did wrong, and none of them
 * should interrupt someone who is simply trying to use the app. The handle is
 * cleared after a definitive response. Transient failures retain the opaque
 * attribution until successful redemption or its existing local expiry.
 */
export function useRedeemReferralAttribution(): void {
  const { user, userId, loading } = useAuth();

  useEffect(() => {
    if (loading || !user) return;
    let cancelled = false;
    let pending = false;
    let blocked = false;
    const redeem = async () => {
      const attributionId = readPendingAttribution();
      if (cancelled || blocked || pending || !attributionId) return;
      pending = true;
      try {
        const idToken = await user.getIdToken();
        if (cancelled) return;
        const result = await ReferralService.bind({ idToken, attributionId });
        if (!cancelled && (result.status === "bound" || result.status === "already_referred")) {
          notifyReferralPresenceEligibilityChanged(userId ?? user.uid);
        }
        if (!cancelled && result.status !== "unavailable" && readPendingAttribution() === attributionId) clearPendingAttribution();
      } catch (error) {
        // Account cleanup is an admission refusal, not a connection failure.
        // Keep the opaque receipt for a later authenticated session, without
        // retrying a blocked account on each timer or network event.
        if (error instanceof ApiError && error.status === 423) blocked = true;
      }
      finally { pending = false; }
    };
    void redeem();
    const retry = () => { void redeem(); };
    window.addEventListener("online", retry);
    const timer = window.setInterval(retry, 30_000);
    return () => { cancelled = true; window.clearInterval(timer); window.removeEventListener("online", retry); };
  }, [loading, user, userId]);
}
