"use client";

import { useEffect, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";

import { NativeRouteMarker } from "@/components/app-ui/native-route-marker";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { OneDashboardPage } from "@/components/dashboard/one-dashboard-page";
import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { useAuth } from "@/lib/firebase/auth-context";
import { ROUTES } from "@/lib/navigation/routes";
import { useCapabilitySetupStates } from "@/lib/onboarding/use-capability-setup-states";
import { useDirectMessagesUnreadCount } from "@/lib/direct-messages/use-direct-messages-unread-count";
import { useGoalsActionCount } from "@/lib/goals/use-goals-action-count";

export default function OneHomePage() {
  const { userId } = useAuth();
  const session = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, getAuthSessionGeneration);
  const unlock = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultUnlockGeneration, snapshotVaultUnlockGeneration);

  return <DashboardSession key={`${userId}:${session}:${unlock}`} />;
}

function DashboardSession() {
  const router = useRouter();
  const { user, userId, loading, sessionVerificationRequired } = useAuth();
  const messagesUnreadCount = useDirectMessagesUnreadCount(
    loading || sessionVerificationRequired ? null : user,
    userId,
  );
  const goalsActionCount = useGoalsActionCount(
    loading || sessionVerificationRequired ? null : userId,
  );
  // Dashboard opts into lightweight cached RIA and OAuth connection enrichment
  // so connected Mail/Calendar and onboarded RIA never misreport as blocked
  // ("1 action") when already linked.
  const { byId } = useCapabilitySetupStates({ enrichRia: true, enrichOauth: true });

  useEffect(() => {
    if (!loading && !user) {
      router.replace(
        `${ROUTES.LOGIN}?redirect=${encodeURIComponent(ROUTES.ONE_HOME)}`,
      );
    }
  }, [loading, router, user]);

  if (!user || !userId) {
    return (
      <HushhLoader
        stage={loading || sessionVerificationRequired ? "session" : "redirect"}
        label="Opening One…"
        holdThroughNavigation={!loading && !sessionVerificationRequired}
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
        readsPaused={loading || sessionVerificationRequired}
        userId={userId}
        messagesUnreadCount={messagesUnreadCount}
        goalsActionCount={goalsActionCount}
      />
    </>
  );
}
