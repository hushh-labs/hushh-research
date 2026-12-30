"use client";

import Link from "next/link";
import { useEffect, useMemo } from "react";
import { ClipboardList, Loader2 } from "@/components/icons";

import { SectionHeader } from "@/components/app-ui/page-sections";
import { RIA_TONE_BADGE } from "@/lib/ria/ria-tone";
import { SettingsGroup, SettingsRow } from "@/components/profile/settings-ui";
import {
  MetricTile,
  RiaCompatibilityState,
  RiaPageShell,
} from "@/components/ria/ria-page-shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { forgetUnlockedDisplay, useUnlockedDisplay } from "@/lib/cache/use-sealed-display";
import { buildRiaClientWorkspaceRoute } from "@/lib/navigation/routes";
import { useRiaClientWorkspaceState } from "@/components/ria/use-ria-client-workspace-state";
import { usePublishVoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";

function formatStatusLabel(status?: string | null) {
  return String(status || "pending").replaceAll("_", " ");
}

function formatDate(value?: string | number | null) {
  if (!value) return "Unavailable";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unavailable";
  return date.toLocaleString();
}

function statusBadgeClass(status?: string | null) {
  switch (status) {
    case "approved":
    case "active":
      return RIA_TONE_BADGE.success;
    case "pending":
    case "request_pending":
      return RIA_TONE_BADGE.attention;
    default:
      return RIA_TONE_BADGE.neutral;
  }
}

export function RiaClientRequestDetail({
  clientId,
  requestId,
  forceTestProfile = false,
}: {
  clientId: string;
  requestId: string;
  forceTestProfile?: boolean;
}) {
  const {
    user,
    userId,
    denied,
    riaCapability,
    personaLoading,
    detail: liveDetail,
    loading: reading,
    detailError,
    iamUnavailable,
    isTestProfile,
  } = useRiaClientWorkspaceState({
    clientId,
    forceTestProfile,
  });

  // Read only, so the last answer may stand until the new one arrives. It ends when access does.
  const copyKey = `adviser-request:${clientId}`;
  const saved = useUnlockedDisplay(userId, isTestProfile ? null : copyKey, denied ? null : liveDetail);
  useEffect(() => {
    if (denied) forgetUnlockedDisplay(userId, copyKey);
  }, [copyKey, denied, userId]);
  const detail = denied ? null : saved;
  const loading = reading && !detail;

  const request = detail?.request_history.find((entry) => entry.request_id === requestId) || null;
  const voiceSurfaceMetadata = useMemo(
    () => ({
      screenId: "ria_client_request_detail",
      title: request?.scope_metadata?.label || "RIA Client Request Detail",
      purpose: "Read-only advisor request detail for a connected investor.",
      primaryEntity: request?.request_id || requestId,
      controls: [
        {
          id: "ria_client_request_detail_route",
          label: "Request detail",
          type: "route",
          actionId: "route.ria_client_request_detail",
        },
        {
          id: "ria_client_request_open_access_fallback",
          label: "Open access",
          type: "link",
          actionId: "ria.client_request.open_access_fallback",
        },
      ],
      visibleModules: ["Request summary", "Client access framing"],
      selectedEntity: request?.scope_metadata?.label || requestId,
      screenMetadata: {
        client_id: clientId,
        request_id: requestId,
        request_action: request?.action || null,
      },
    }),
    [clientId, request?.action, request?.request_id, request?.scope_metadata?.label, requestId]
  );
  usePublishVoiceSurfaceMetadata(voiceSurfaceMetadata);

  if (personaLoading && !detail) return null;

  if (riaCapability === "setup") {
    return (
      <RiaCompatibilityState standalone
        title="Complete Advisor onboarding"
        description="Finish onboarding before opening request detail routes."
        nativeTest={{
          routeId: "/ria/clients/[userId]/requests/[requestId]",
          marker: "native-route-ria-client-request-detail",
          authState: user ? "authenticated" : "pending",
          dataState: "unavailable-valid",
        }}
      />
    );
  }

  if (iamUnavailable) {
    return (
      <RiaCompatibilityState standalone
        title="Request detail is unavailable in this environment"
        description="IAM setup is required here."
        nativeTest={{
          routeId: "/ria/clients/[userId]/requests/[requestId]",
          marker: "native-route-ria-client-request-detail",
          authState: user ? "authenticated" : "pending",
          dataState: "unavailable-valid",
        }}
      />
    );
  }

  return (
    <RiaPageShell
      eyebrow="Request detail"
      title={request?.scope_metadata?.label || request?.scope || "Request"}
      description={
        detail?.investor_display_name
          ? `Access request history for ${detail.investor_display_name}`
          : "Advisor-facing request detail"
      }
      icon={ClipboardList}
      nativeTest={{
        routeId: "/ria/clients/[userId]/requests/[requestId]",
        marker: "native-route-ria-client-request-detail",
        authState: user ? "authenticated" : "pending",
        dataState: loading ? "loading" : detailError ? "error" : request ? "loaded" : "empty-valid",
        errorCode: detailError ? "ria_client_request_detail" : null,
      }}
    >
      {loading ? (
        <div className="rounded-[var(--app-card-radius-standard)] bg-[color:var(--app-card-surface-default-solid)] p-4 shadow-[var(--app-card-shadow-standard)]">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading request detail
          </div>
        </div>
      ) : null}

      {!loading && detailError ? (
        <div className="rounded-[var(--app-card-radius-standard)] bg-[color:var(--app-card-surface-default-solid)] p-4 shadow-[var(--app-card-shadow-standard)]">
          <p className="text-sm text-[color:var(--ria-danger-text)]">{detailError}</p>
        </div>
      ) : null}

      {!loading && !detailError && !request ? (
        <SettingsGroup
          embedded
          title="Request not available"
          description="This request is no longer available."
        >
          <SettingsRow
            title="Return to client access"
            description="Review active access."
            trailing={
              <Button asChild variant="link" size="sm" className="h-auto px-0">
                <Link
                  href={buildRiaClientWorkspaceRoute(clientId, {
                    tab: "access",
                    testProfile: isTestProfile,
                  })}
                  data-voice-control-id="ria_client_request_open_access_fallback"
                >
                  Open access
                </Link>
              </Button>
            }
          />
        </SettingsGroup>
      ) : null}

      {request ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <MetricTile label="Action" value={formatStatusLabel(request.action)} />
            <MetricTile label="Bundle" value={request.bundle_label || "Direct request"} />
            <MetricTile label="Issued" value={formatDate(request.issued_at)} />
            <MetricTile label="Expires" value={formatDate(request.expires_at)} />
          </div>

          <div className="grid gap-5 xl:grid-cols-[0.95fr_1.05fr]">
            <section className="space-y-3">
              <SectionHeader
                eyebrow="Request"
                title="Access request summary"
                description="Request context."
                icon={ClipboardList}
                accent="ria"
              />
              <SettingsGroup embedded>
                <SettingsRow
                  title="Status"
                  description={formatStatusLabel(request.action)}
                  trailing={
                    <Badge className={statusBadgeClass(request.action)}>
                      {formatStatusLabel(request.action)}
                    </Badge>
                  }
                />
                <SettingsRow
                  title="Scope"
                  description={request.scope_metadata?.description || request.scope || "Unavailable"}
                />
                <SettingsRow
                  title="Bundle"
                  description={request.bundle_label || "No bundle metadata"}
                />
                <SettingsRow
                  title="Request ID"
                  description={request.request_id || "Unavailable"}
                />
              </SettingsGroup>
            </section>

            <section className="space-y-3">
              <SectionHeader
                eyebrow="Coverage"
                title="Client access framing"
                description="Workspace access still applies."
                icon={ClipboardList}
                accent="ria"
              />
              <SettingsGroup embedded>
                <SettingsRow
                  title="Client"
                  description={detail?.investor_display_name || detail?.investor_email || clientId}
                />
                <SettingsRow
                  title="Relationship status"
                  description={formatStatusLabel(detail?.relationship_status)}
                />
                <SettingsRow
                  title="Approved scopes"
                  description={String(detail?.granted_scopes.length || 0)}
                />
                <SettingsRow
                  title="Approved accounts"
                  description={String(detail?.account_branches.filter((branch) => branch.status === "approved").length || 0)}
                />
              </SettingsGroup>
            </section>
          </div>
        </>
      ) : null}
    </RiaPageShell>
  );
}
