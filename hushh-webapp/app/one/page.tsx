"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

import { NativeRouteMarker } from "@/components/app-ui/native-route-marker";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { OneDashboardPage } from "@/components/dashboard/one-dashboard-page";
import { useAuth } from "@/lib/firebase/auth-context";
import { useIdentityVerificationStatus } from "@/hooks/use-identity-verification-status";
import { ROUTES } from "@/lib/navigation/routes";
import { useCapabilitySetupStates } from "@/lib/onboarding/use-capability-setup-states";
import { useDirectMessagesUnreadCount } from "@/lib/direct-messages/use-direct-messages-unread-count";

export default function OneHomePage() {
  const router = useRouter();
  const { user, userId, loading, sessionVerificationRequired } = useAuth();
  const messagesUnreadCount = useDirectMessagesUnreadCount(
    loading || sessionVerificationRequired ? null : user,
    userId,
  );
  // Dashboard stays coarse (no vault/oauth enrichment) to stay cheap, but opts
  // into `enrichRia` — a single cached getOnboardingStatus call — so the
  // "N of 6 ready" count matches the /one/setup hub. Without it, an onboarded
  // RIA counts on the hub but not here (the count read "1 of 6" vs "2 of 6").
  const { byId } = useCapabilitySetupStates({ enrichRia: true });
  const { status: identityVerificationStatus } = useIdentityVerificationStatus();

  useEffect(() => {
    if (!loading && !user) {
      router.replace(
        `${ROUTES.LOGIN}?redirect=${encodeURIComponent(ROUTES.ONE_HOME)}`,
      );
    }
  }, [loading, router, user]);

  if (loading || !user || !userId) {
    return (
      <HushhLoader
        stage={loading ? "session" : "redirect"}
        label="Opening One…"
        holdThroughNavigation={!loading}
      />
    );
  }

  return (
    <>
      <NativeRouteMarker
        routeId="/one"
        marker="native-route-one-home"
        authState="authenticated"
        dataState="loaded"
      />
      <OneDashboardPage
        capabilityStatusById={byId}
        userId={userId}
        messagesUnreadCount={messagesUnreadCount}
        identityVerificationStatus={identityVerificationStatus}
      />
    </>
  );
}
