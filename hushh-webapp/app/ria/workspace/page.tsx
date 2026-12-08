"use client";

import { Suspense, useEffect, useMemo } from "react";
import { useRouter, useSearchParams } from "next/navigation";

import { AppPageShell } from "@/components/app-ui/app-page-shell";
import { useAuth } from "@/hooks/use-auth";
import { buildRiaClientWorkspaceRoute, ROUTES } from "@/lib/navigation/routes";
import { usePersonaState } from "@/lib/persona/persona-context";

type WorkspaceTab = "overview" | "access" | "kai" | "explorer";

const WORKSPACE_TABS = new Set<WorkspaceTab>(["overview", "access", "kai", "explorer"]);

function RiaWorkspaceCompatibilityRedirect() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user, loading } = useAuth();
  const { riaCapability, loading: personaLoading } = usePersonaState();

  const target = useMemo(() => {
    const clientId = (searchParams.get("clientId") || "").trim();
    const tab = (searchParams.get("tab") || "").trim();
    const testProfile = (searchParams.get("test_profile") || "").trim() === "1";

    if (!clientId) {
      return riaCapability === "setup" ? ROUTES.RIA_ONBOARDING : ROUTES.RIA_CLIENTS;
    }

    return buildRiaClientWorkspaceRoute(clientId, {
      tab: WORKSPACE_TABS.has(tab as WorkspaceTab) ? (tab as WorkspaceTab) : undefined,
      testProfile,
    });
  }, [riaCapability, searchParams]);

  useEffect(() => {
    if (personaLoading) return;
    router.replace(target);
  }, [personaLoading, router, target]);

  return (
    <AppPageShell
      as="main"
      width="agent"
      nativeTest={{
        routeId: "/ria/workspace",
        marker: "native-route-ria-workspace",
        authState: loading ? "pending" : user ? "authenticated" : "anonymous",
        dataState: "redirect-valid",
      }}
    />
  );
}

export default function RiaWorkspaceCompatibilityPage() {
  return (
    <Suspense fallback={null}>
      <RiaWorkspaceCompatibilityRedirect />
    </Suspense>
  );
}
