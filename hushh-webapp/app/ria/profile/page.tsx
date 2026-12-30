"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useSealedDisplay } from "@/lib/cache/use-sealed-display";
import { AdviserDisplay, adviserReadDenied, useAdviserScope } from "@/components/ria/adviser-display";

import { InlineLoadingState } from "@/components/app-ui/inline-loading-state";
import { RiaProfileSection } from "@/components/ria/profile/ria-profile-section";
import { RiaPageShell } from "@/components/ria/ria-page-shell";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import {
  RiaService,
  type RiaOnboardingStatus,
} from "@/lib/services/ria-service";

/**
 * Canonical RIA profile management surface. The profile is deliberately owned
 * by the RIA workspace rather than duplicated under the general Profile hub.
 */
export default function RiaProfilePage() {
  const { userId } = useAuth();
  const scope = useAdviserScope();
  return <Profile key={`${userId}:${scope}`} />;
}

function Profile() {
  const { user, userId, loading: authLoading } = useAuth();
  const [status, setStatus] = useState<RiaOnboardingStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const [denied, setDenied] = useState(false);
  const rows = useMemo(() => {
    if (denied || status?.exists === false) return [];
    if (!status) return null;
    const name = status.individual_legal_name || status.display_name;
    const firm = status.advisory_firm_legal_name || status.broker_firm_legal_name;
    return [
      ...(name ? [{ title: "Advisor", subtitle: name }] : []),
      ...(firm ? [{ title: "Firm", subtitle: firm }] : []),
      ...(status.regulator ? [{ title: "Regulator", subtitle: status.regulator }] : []),
    ];
  }, [denied, status]);
  const display = useSealedDisplay(userId, "adviser-home", rows);
  const refreshStatus = useCallback(
    async (force = false) => {
      if (!user || !userId) {
        setStatus(null);
        setLoading(false);
        return null;
      }

      setLoading(true);
      try {
        const idToken = await user.getIdToken();
        const nextStatus = await RiaService.getOnboardingStatus(idToken, {
          userId,
          force,
        });
        setDenied(false);
        setStatus(nextStatus);
        setLoadError(false);
        return nextStatus;
      } catch (error) {
        if (adviserReadDenied(error)) {
          setDenied(true);
          setStatus(null);
        }
        // A failed status read left `status` null with no error surface and an
        // unhandled rejection. Say it failed and offer the retry instead.
        setLoadError(true);
        return null;
      } finally {
        setLoading(false);
      }
    },
    [user, userId],
  );

  useEffect(() => {
    if (authLoading) return;
    void refreshStatus();
  }, [authLoading, refreshStatus]);

  return (
    <RiaPageShell
      title="Advisor"
      titleRole="agent"
      nativeTest={{
        routeId: "ria-profile",
        marker: "ria-profile-page",
        authState: authLoading
          ? "pending"
          : user
            ? "authenticated"
            : "anonymous",
        dataState: authLoading || loading ? "loading" : loadError && !status ? "error" : "loaded",
        errorCode: loadError && !status ? "ria_profile_unavailable" : null,
      }}
    >
      {display?.length && (authLoading || loading || (!status && loadError)) ? (
        <AdviserDisplay rows={display} />
      ) : authLoading || loading ? (
        <InlineLoadingState label="Loading profile…" />
      ) : loadError && !status ? (
        <div className="space-y-4 rounded-[22px] border border-[color:var(--border)] bg-[color:var(--card)] p-5">
          <div>
            <p className="text-[16px] font-semibold">
              We couldn&apos;t load your profile
            </p>
            <p className="mt-1 text-one-caption text-muted-foreground">
              Check your connection and try again.
            </p>
          </div>
          <Button
            onClick={() => void refreshStatus(true)}
            data-testid="ria-profile-load-retry"
          >
            Try again
          </Button>
        </div>
      ) : (
        <RiaProfileSection
          status={status}
          loading={loading}
          onRefresh={refreshStatus}
        />
      )}
    </RiaPageShell>
  );
}
