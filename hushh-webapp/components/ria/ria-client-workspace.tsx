"use client";

import Link from "next/link";
import { useSealedDisplay } from "@/lib/cache/use-sealed-display";
import { AdviserDisplay, useAdviserScope } from "@/components/ria/adviser-display";
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Loader2,
  Unplug,
} from "@/components/icons";

import { PopupTextEditorField } from "@/components/app-ui/command-fields";
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import {
  SettingsGroup,
  SettingsRow,
  SegmentedTabs,
} from "@/components/profile/settings-ui";
import {
  RiaCompatibilityState,
  RiaPageShell,
  RiaSurface,
} from "@/components/ria/ria-page-shell";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { buildRiaConsentManagerHref } from "@/lib/consent/consent-sheet-route";
import { morphyToast as toast } from "@hushh/morphy/ui/morphy";
import { Button } from "@hushh/morphy/ui/button";
import {
  buildRiaClientAccountRoute,
  buildRiaClientWorkspaceRoute,
  ROUTES,
} from "@/lib/navigation/routes";
import { RIA_TONE_BADGE } from "@/lib/ria/ria-tone";
import { ConsentCenterService } from "@/lib/services/consent-center-service";
import {
  RiaService,
  type RiaAccountBranch,
  type RiaAvailableScopeMetadata,
  type RiaClientDetail,
  type RiaRequestScopeTemplate,
} from "@/lib/services/ria-service";
import { useRiaClientWorkspaceState } from "@/components/ria/use-ria-client-workspace-state";
import { usePublishVoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";

type WorkspaceTab = "overview" | "access" | "kai" | "explorer";

const EMPTY_ACCOUNT_BRANCHES: RiaAccountBranch[] = [];

function formatStatusLabel(status?: string | null) {
  return String(status || "pending").replaceAll("_", " ");
}

function formatDate(value?: string | number | null) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString();
}

function statusBadgeClass(status?: string | null) {
  switch (status) {
    case "approved":
    case "active":
      return RIA_TONE_BADGE.success;
    case "request_pending":
    case "pending":
      return RIA_TONE_BADGE.attention;
    default:
      return RIA_TONE_BADGE.neutral;
  }
}

function branchBadgeClass(status: RiaAccountBranch["status"]) {
  switch (status) {
    case "approved":
      return RIA_TONE_BADGE.success;
    case "pending":
      return RIA_TONE_BADGE.attention;
    default:
      return RIA_TONE_BADGE.neutral;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asPercent(value: unknown) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return null;
  if (numeric <= 1) return `${Math.round(numeric * 100)}%`;
  return `${Math.round(numeric)}%`;
}

function scalarSummaryRows(financial: Record<string, unknown>) {
  const allocation = asRecord(financial.asset_allocation_pct);
  const keys = [
    ["Risk profile", financial.risk_profile],
    [
      "Holdings",
      financial.holdings_count ||
        financial.investable_positions_count ||
        financial.item_count ||
        financial.attribute_count,
    ],
    ["Accounts", financial.account_count],
    ["Cash", asPercent(allocation.cash)],
    ["Equities", asPercent(allocation.equities)],
    ["Bonds", asPercent(allocation.bonds)],
  ] as const;
  return keys.filter(([, value]) => value !== null && value !== undefined && String(value).trim() !== "");
}

// DS gold -> ink -> neutral ramp (replaces the sky/amber/emerald/slate mix).
const ALLOCATION_COLORS: Record<string, string> = {
  equities: "var(--ria-gold)",
  bonds: "#0d132b",
  cash: "#8a8f9a",
  other: "#d6d8de",
};

function AllocationBar({ allocation }: { allocation: Record<string, unknown> }) {
  const segments = ["equities", "bonds", "cash", "other"]
    .map((key) => ({ key, value: Number(allocation[key]) || 0 }))
    .filter((segment) => segment.value > 0);
  if (segments.length === 0) return null;
  return (
    <div className="space-y-2">
      <div className="flex h-3 w-full overflow-hidden rounded-full">
        {segments.map((segment) => (
          <div
            key={segment.key}
            className="h-full transition-opacity duration-150"
            style={{
              width: `${Math.round(segment.value * 100)}%`,
              backgroundColor: ALLOCATION_COLORS[segment.key] || ALLOCATION_COLORS.other,
            }}
          />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {segments.map((segment) => (
          <span key={segment.key} className="inline-flex items-center gap-1.5">
            <span
              className="inline-block h-2 w-2 rounded-full"
              style={{ backgroundColor: ALLOCATION_COLORS[segment.key] || ALLOCATION_COLORS.other }}
            />
            <span className="capitalize">{segment.key}</span>
            <span className="font-medium text-foreground">{Math.round(segment.value * 100)}%</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function defaultScopesForTemplate(
  detail: RiaClientDetail,
  template: RiaRequestScopeTemplate | null
) {
  if (!template) return [];
  const available = new Set(
    detail.available_scope_metadata
      .filter((scope) => scope.available !== false)
      .map((scope) => scope.scope)
  );
  return template.scopes
    .map((scope) => scope.scope)
    .filter((scope) => available.has(scope));
}

function visibleScopesForTemplate(
  detail: RiaClientDetail,
  template: RiaRequestScopeTemplate | null
): RiaAvailableScopeMetadata[] {
  if (!template) return [];
  const availableByScope = new Map(
    detail.available_scope_metadata.map((scope) => [scope.scope, scope])
  );
  return template.scopes
    .map((scope) => availableByScope.get(scope.scope) || null)
    .filter((scope): scope is RiaAvailableScopeMetadata => Boolean(scope));
}

function defaultAccountIdsForTemplate(
  detail: RiaClientDetail,
  template: RiaRequestScopeTemplate | null
) {
  if (!template?.requires_account_selection) return [];
  const branchIds = detail.account_branches.map((branch) => branch.branch_id);
  if (detail.kai_specialized_bundle?.selected_account_ids?.length) {
    return detail.kai_specialized_bundle.selected_account_ids.filter((branchId) =>
      branchIds.includes(branchId)
    );
  }
  return branchIds;
}

function explorerDomainSummary(domainKey: string, summary: unknown) {
  const record = asRecord(summary);
  if (domainKey === "financial") {
    return [
      `Holdings ${String(record.holdings_count || record.attribute_count || 0)}`,
      record.risk_profile ? `Risk ${String(record.risk_profile)}` : null,
      record.account_count ? `Accounts ${String(record.account_count)}` : null,
    ]
      .filter(Boolean)
      .join(" • ");
  }
  const keys = Object.keys(record);
  return keys.length > 0 ? `${keys.length} summary fields indexed` : "Summary unavailable";
}

function formatDomainLabel(value: string) {
  return value
    .split(/[._-]/g)
    .filter(Boolean)
    .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1))
    .join(" ");
}

function portfolioViewHelper(status?: string | null) {
  if (status === "active") {
    return "The shared portfolio and information views are ready.";
  }
  if (status === "partial") {
    return "Some access is approved, but more account coverage is still pending.";
  }
  if (status === "pending") {
    return "The client still needs to review this access request.";
  }
  return "Access has not been approved yet.";
}

function requestTemplateLabel(template: RiaRequestScopeTemplate) {
  const value = String(template.template_name || "").trim();
  if (!value) return "Client information";
  // Kept after the label itself stopped saying "Kai": the server now sends
  // "Portfolio + data" directly, but grants issued before that change still
  // carry the old template_name in the database, and this is the only thing
  // standing between a stored row and the word "Kai" reaching an advisor.
  if (/kai/i.test(value)) return "Portfolio + data";
  return value;
}

type WorkspaceProps = {
  clientId: string;
  initialTab?: WorkspaceTab;
  forceTestProfile?: boolean;
};

export function RiaClientWorkspace(props: WorkspaceProps) {
  const scope = useAdviserScope();
  return <ClientWorkspace key={`${scope}:${props.clientId}:${!!props.forceTestProfile}`} {...props} />;
}

function ClientWorkspace({
  clientId,
  initialTab = "overview",
  forceTestProfile = false,
}: WorkspaceProps) {
  const router = useRouter();
  const {
    user,
    userId,
    denied,
    riaCapability,
    personaLoading,
    isTestProfile,
    detail,
    workspace,
    loading,
    detailError,
    iamUnavailable,
    refreshWorkspace,
  } = useRiaClientWorkspaceState({
    clientId,
    forceTestProfile,
  });

  const rows = useMemo(() => {
    if (denied || iamUnavailable || (!personaLoading && riaCapability === "setup")) return [];
    if (!detail || detail.investor_user_id !== clientId || personaLoading) return null;
    return [{
      title: detail.investor_display_name || "Investor",
      subtitle: detail.investor_email || detail.investor_secondary_label || detail.investor_headline,
    }];
  }, [clientId, denied, detail, iamUnavailable, personaLoading, riaCapability]);
  const display = useSealedDisplay(userId, clientId && !isTestProfile ? `adviser-client:${clientId}` : null, rows);

  const [activeTab, setActiveTab] = useState<WorkspaceTab>(initialTab);
  const [requestingAccess, setRequestingAccess] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  const [selectedScopes, setSelectedScopes] = useState<string[]>([]);
  const [selectedAccountIds, setSelectedAccountIds] = useState<string[]>([]);
  const [requestReason, setRequestReason] = useState("");

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  const activeTemplate =
    detail?.requestable_scope_templates.find((template) => template.template_id === selectedTemplateId) ||
    detail?.requestable_scope_templates[0] ||
    null;
  const availableScopeOptions = useMemo(
    () => (detail ? visibleScopesForTemplate(detail, activeTemplate) : []),
    [activeTemplate, detail]
  );
  const consentManagerHref = buildRiaConsentManagerHref("pending", {
    from: buildRiaClientWorkspaceRoute(clientId, {
      tab: activeTab,
      testProfile: isTestProfile,
    }),
  });

  useEffect(() => {
    if (!detail) return;
    const defaultTemplate =
      detail.requestable_scope_templates.find((template) => template.template_id === selectedTemplateId) ||
      detail.requestable_scope_templates[0] ||
      null;
    setSelectedTemplateId(defaultTemplate?.template_id || "");
    setSelectedScopes(defaultScopesForTemplate(detail, defaultTemplate));
    setSelectedAccountIds(defaultAccountIdsForTemplate(detail, defaultTemplate));
  }, [detail, selectedTemplateId]);

  async function handleDisconnect() {
    if (!user || !detail || isTestProfile) return;
    try {
      setDisconnecting(true);
      const idToken = await user.getIdToken();
      await ConsentCenterService.disconnectRelationship({
        idToken,
        investor_user_id: detail.investor_user_id,
      });
      toast.success("Relationship disconnected");
      router.push(ROUTES.RIA_CLIENTS);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to disconnect relationship");
    } finally {
      setDisconnecting(false);
    }
  }

  async function handleRequestAccess() {
    if (!user || !detail || !activeTemplate || isTestProfile) return;
    if (selectedScopes.length === 0) {
      toast.error("Select at least one access area to request.");
      return;
    }
    if (activeTemplate.requires_account_selection && selectedAccountIds.length === 0) {
      toast.error("Select at least one account for this request.");
      return;
    }

    try {
      setRequestingAccess(true);
      const idToken = await user.getIdToken();
      await RiaService.createRequestBundle(idToken, {
        subject_user_id: detail.investor_user_id,
        scope_template_id: activeTemplate.template_id,
        selected_scopes: selectedScopes,
        selected_account_ids: activeTemplate.requires_account_selection ? selectedAccountIds : [],
        reason: requestReason.trim() || undefined,
      });
      toast.success("Request sent. The client can review it in Access.");
      setRequestReason("");
      await refreshWorkspace();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to send access request");
    } finally {
      setRequestingAccess(false);
    }
  }

  const activeBundle = detail?.kai_specialized_bundle || workspace?.kai_specialized_bundle || null;
  const activeAccountBranches =
    detail?.account_branches || workspace?.account_branches || EMPTY_ACCOUNT_BRANCHES;
  const financialSummary = asRecord(asRecord(workspace?.domain_summaries || detail?.domain_summaries).financial);
  const summaryRows = scalarSummaryRows(financialSummary);
  const approvedAccountCount = activeAccountBranches.filter((branch) => branch.status === "approved").length;
  const voiceSurfaceMetadata = useMemo(
    () => ({
      screenId: "ria_client_workspace",
      title: "RIA Client Workspace",
      purpose: "Advisor workspace for one connected investor.",
      primaryEntity: detail?.investor_display_name || detail?.investor_email || clientId,
      sections: [
        {
          id: "ria_client_workspace_tabs",
          title: "Workspace tabs",
        },
        {
          id: "ria_client_workspace_actions",
          title: "Client actions",
        },
      ],
      controls: [
        {
          id: "ria_client_workspace_tab_overview",
          label: "Overview",
          type: "tab",
          state: activeTab === "overview" ? "active" : "available",
          actionId: "ria.client_workspace.open_overview_tab",
        },
        {
          id: "ria_client_workspace_tab_access",
          label: "Sharing",
          type: "tab",
          state: activeTab === "access" ? "active" : "available",
          actionId: "ria.client_workspace.open_access_tab",
        },
        {
          id: "ria_client_workspace_tab_kai",
          label: "Portfolio",
          type: "tab",
          state: activeTab === "kai" ? "active" : "available",
          actionId: "ria.client_workspace.open_portfolio_tab",
        },
        {
          id: "ria_client_workspace_tab_explorer",
          label: "Information",
          type: "tab",
          state: activeTab === "explorer" ? "active" : "available",
          actionId: "ria.client_workspace.open_explorer_tab",
        },
        {
          id: "ria_client_workspace_send_request",
          label: "Send request",
          type: "button",
          state: activeTab === "access" && !isTestProfile ? "available" : "hidden",
          actionId: "ria.client_workspace.request_access",
        },
        {
          id: "ria_client_workspace_open_access_manager",
          label: "Open access",
          type: "link",
          state: activeTab === "access" ? "available" : "hidden",
          actionId: "ria.client_workspace.open_access_manager",
        },
        {
          id: "ria_client_workspace_disconnect",
          label: "Disconnect",
          type: "button",
          state: detail && !detail.is_self_relationship && !isTestProfile ? "available" : "hidden",
          actionId: "ria.client_workspace.disconnect_relationship",
        },
        ...activeAccountBranches.slice(0, 8).map((branch, index) => ({
          id: `ria_client_workspace_account_row_${index + 1}`,
          label: branch.name || branch.official_name || branch.account_id || "Account",
          type: "button",
          actionId: "ria.client_workspace.open_account_detail",
          description: branch.status || null,
        })),
      ],
      activeTab,
      visibleModules: ["Workspace tabs", "Client summary", "Access", "Portfolio", "Information"],
      selectedEntity: detail?.investor_display_name || detail?.investor_email || clientId,
      selectedObjects: activeAccountBranches
        .slice(0, 8)
        .map((branch) => branch.name || branch.official_name || branch.account_id)
        .filter((value): value is string => Boolean(value)),
      busyOperations: [
        ...(requestingAccess ? ["ria_client_requesting_access"] : []),
        ...(disconnecting ? ["ria_client_disconnecting"] : []),
      ],
      screenMetadata: {
        client_id: clientId,
        active_tab: activeTab,
        account_branch_count: activeAccountBranches.length,
        approved_account_count: approvedAccountCount,
        is_test_profile: isTestProfile,
        relationship_status: detail?.relationship_status || null,
      },
    }),
    [
      activeAccountBranches,
      activeTab,
      approvedAccountCount,
      clientId,
      detail,
      disconnecting,
      isTestProfile,
      requestingAccess,
    ]
  );
  usePublishVoiceSurfaceMetadata(detail && !denied && !personaLoading ? voiceSurfaceMetadata : null);

  const grantedScopes = detail?.granted_scopes ?? [];
  const approvedAccountBranches = useMemo(
    () => activeAccountBranches.filter((branch) => branch.status === "approved"),
    [activeAccountBranches],
  );
  const availableDomains = workspace?.available_domains ?? [];
  const tabResetKey = `${clientId}:${activeTab}`;
  const overviewAccountsList = useLongList(activeAccountBranches.length, `${tabResetKey}:overview-accounts`);
  const currentSharingList = useLongList(
    grantedScopes.length + activeAccountBranches.length,
    `${tabResetKey}:current-sharing`,
  );
  const scopeOptionsList = useLongList(
    availableScopeOptions.length,
    `${tabResetKey}:scopes:${activeTemplate?.template_id ?? ""}`,
  );
  const requestAccountsList = useLongList(
    activeAccountBranches.length,
    `${tabResetKey}:request-accounts:${activeTemplate?.template_id ?? ""}`,
  );
  const approvedAccountsList = useLongList(
    approvedAccountBranches.length,
    `${tabResetKey}:approved-accounts`,
  );
  const domainsList = useLongList(availableDomains.length, `${tabResetKey}:domains`);
  const explorerAccountsList = useLongList(
    activeAccountBranches.length,
    `${tabResetKey}:explorer-accounts`,
  );
  const visibleGrantedScopes = grantedScopes.slice(0, currentSharingList.count);
  const visibleSharingBranches = activeAccountBranches.slice(
    0,
    Math.max(0, currentSharingList.count - grantedScopes.length),
  );

  if (!rows && display?.length) {
    return (
      <RiaPageShell width="expanded" eyebrow="Client" title="Investor workspace">
        <AdviserDisplay rows={display} />
      </RiaPageShell>
    );
  }

  if (personaLoading) {
    return null;
  }

  if (riaCapability === "setup") {
    return (
      <RiaCompatibilityState standalone
        title="Complete Advisor onboarding"
        description="Finish onboarding before opening dedicated client workspaces."
        nativeTest={{
          routeId: "/ria/clients/[userId]",
          marker: "native-route-ria-client-workspace",
          authState: user ? "authenticated" : "pending",
          dataState: "unavailable-valid",
        }}
      />
    );
  }

  return (
    <RiaPageShell
      width="expanded"
      eyebrow="Client"
      title={detail?.investor_display_name || "Investor workspace"}
      description={
        detail?.investor_email ||
        detail?.investor_secondary_label ||
        detail?.investor_headline ||
        "Client summary, portfolio, and key information stay together here."
      }
      nativeTest={{
        routeId: "/ria/clients/[userId]",
        marker: "native-route-ria-client-workspace",
        authState: user ? "authenticated" : "pending",
        dataState: loading
          ? "loading"
          : iamUnavailable
            ? "unavailable-valid"
            : detailError
              ? "error"
              : workspace || detail
                ? "loaded"
                : "empty-valid",
        errorCode: detailError ? "ria_client_workspace" : null,
      }}
      actions={
        detail && !detail.is_self_relationship && !isTestProfile ? (
          <Button type="button"
            variant="none"
            effect="fade"
            size="sm"
            data-voice-control-id="ria_client_workspace_disconnect"
            onClick={() => void handleDisconnect()}
            disabled={disconnecting}
          >
            {disconnecting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Unplug className="mr-2 h-4 w-4" />}
            Disconnect
          </Button>
        ) : null
      }
    >
      {iamUnavailable ? (
        <RiaCompatibilityState
          title="Client workspace is unavailable in this environment"
          description="IAM setup is required here."
        />
      ) : null}

      {loading ? (
        <RiaSurface className="p-4">
          <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Loading client workspace
          </div>
        </RiaSurface>
      ) : null}

      {detailError && !iamUnavailable ? (
        <RiaSurface tone="critical" className="p-4">
          <p className="text-sm text-[color:var(--ria-danger-text)]">{detailError}</p>
        </RiaSurface>
      ) : null}

      {detail ? (
        <>
          <SegmentedTabs
            value={activeTab}
            onValueChange={(value) => {
              const nextTab = value as WorkspaceTab;
              setActiveTab(nextTab);
              router.replace(
                buildRiaClientWorkspaceRoute(clientId, {
                  tab: nextTab,
                  testProfile: isTestProfile,
                }),
                {
                  scroll: false,
                }
              );
            }}
            options={[
              { value: "overview", label: "Overview" },
              { value: "access", label: "Sharing" },
              { value: "kai", label: "Portfolio" },
              { value: "explorer", label: "Information" },
            ]}
          />

          {activeTab === "overview" ? (
            <div className="grid gap-4 xl:grid-cols-[0.92fr_1.08fr]">
              <RiaSurface className="space-y-3 p-4 sm:p-5">
                <div className="space-y-1">
                  <p className="text-sm font-semibold tracking-tight text-foreground">At a glance</p>
                  <p className="text-sm leading-6 text-muted-foreground">
                    The current relationship state and what is ready right now.
                  </p>
                </div>
                <SettingsGroup embedded>
                  <SettingsRow title="Relationship" description={formatStatusLabel(detail.relationship_status)} />
                  <SettingsRow title="Portfolio" description={portfolioViewHelper(activeBundle?.status)} />
                  <SettingsRow
                    title="Accounts ready"
                    description={
                      approvedAccountCount > 0
                        ? `${approvedAccountCount} account${approvedAccountCount === 1 ? "" : "s"} ready to view`
                        : "No accounts are ready yet"
                    }
                  />
                  <SettingsRow
                    title="Next step"
                    description={detail.next_action || "Everything is ready for the next review."}
                  />
                </SettingsGroup>
              </RiaSurface>

              <RiaSurface className="space-y-3 p-4 sm:p-5">
                <div className="space-y-1">
                  <p className="text-sm font-semibold tracking-tight text-foreground">Accounts</p>
                  <p className="text-sm leading-6 text-muted-foreground">
                    Open an account to view the client summary for that account.
                  </p>
                </div>
                <SettingsGroup embedded>
                  {activeAccountBranches.length === 0 ? (
                    <div className="px-4 py-4 text-sm text-muted-foreground">
                      No linked accounts discovered yet.
                    </div>
                  ) : (
                    activeAccountBranches.slice(0, overviewAccountsList.count).map((branch) => (
                      <SettingsRow
                        key={branch.branch_id}
                        title={`${branch.name}${branch.mask ? ` ••${branch.mask}` : ""}`}
                        description={
                          [branch.institution_name, branch.type, branch.subtype]
                            .filter(Boolean)
                            .join(" • ") || "Linked account"
                        }
                        trailing={
                          <Badge className={statusBadgeClass(branch.status)}>
                            {formatStatusLabel(branch.status)}
                          </Badge>
                        }
                        onClick={() =>
                          router.push(
                            buildRiaClientAccountRoute(clientId, branch.branch_id, {
                              testProfile: isTestProfile,
                            })
                          )
                        }
                        chevron
                      />
                    ))
                  )}
                </SettingsGroup>
                <LongListEnd
                  shown={overviewAccountsList.count}
                  hasMore={overviewAccountsList.hasMore}
                  onMore={overviewAccountsList.showMore}
                />
              </RiaSurface>
            </div>
          ) : null}

          {activeTab === "access" ? (
            <div className="grid gap-4 xl:grid-cols-[0.95fr_1.05fr]">
              <RiaSurface className="space-y-3 p-4 sm:p-5" data-testid="ria-client-workspace-access">
                <div className="space-y-1">
                  <p className="text-sm font-semibold tracking-tight text-foreground">Current sharing</p>
                  <p className="text-sm leading-6 text-muted-foreground">
                    What the client already shares with you today.
                  </p>
                </div>
                <SettingsGroup embedded>
                  {grantedScopes.length === 0 ? (
                    <div className="px-4 py-4 text-sm text-muted-foreground">No active sharing yet.</div>
                  ) : (
                    visibleGrantedScopes.map((scope) => (
                      <SettingsRow
                        key={scope.scope}
                        title={scope.label}
                        description={
                          formatDate(scope.issued_at)
                            ? `Shared ${formatDate(scope.issued_at)}`
                            : "Available now"
                        }
                        trailing={
                          <span className="text-xs text-muted-foreground">
                            {formatDate(scope.expires_at) || "No expiry"}
                          </span>
                        }
                      />
                    ))
                  )}
                  {visibleSharingBranches.map((branch) => (
                    <SettingsRow
                      key={branch.branch_id}
                      title={`${branch.name}${branch.mask ? ` ••${branch.mask}` : ""}`}
                      description={
                        [branch.institution_name, branch.type, branch.subtype]
                          .filter(Boolean)
                          .join(" • ") || "Linked account"
                      }
                      trailing={
                        <Badge className={branchBadgeClass(branch.status)}>
                          {formatStatusLabel(branch.status)}
                        </Badge>
                      }
                      onClick={() =>
                        router.push(
                          buildRiaClientAccountRoute(clientId, branch.branch_id, {
                            testProfile: isTestProfile,
                          })
                        )
                      }
                      chevron
                    />
                  ))}
                </SettingsGroup>
                <LongListEnd
                  shown={currentSharingList.count}
                  hasMore={currentSharingList.hasMore}
                  onMore={currentSharingList.showMore}
                />
              </RiaSurface>

              <RiaSurface className="space-y-4 p-4 sm:p-5">
                <div className="space-y-1">
                  <p className="text-sm font-semibold tracking-tight text-foreground">Request more</p>
                  <p className="text-sm leading-6 text-muted-foreground">Choose what you need, then send it to the client for approval.</p>
                </div>
                {detail.requestable_scope_templates.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    Requests are not ready for this client yet.
                  </p>
                ) : (
                  <>
                    <div className="flex flex-wrap gap-2">
                      {detail.requestable_scope_templates.map((template) => (
                        <Button type="button"
                          key={template.template_id}
                          variant={selectedTemplateId === template.template_id ? "blue-gradient" : "none"}
                          effect={selectedTemplateId === template.template_id ? "fill" : "fade"}
                          size="sm"
                          onClick={() => {
                            setSelectedTemplateId(template.template_id);
                            setSelectedScopes(defaultScopesForTemplate(detail, template));
                            setSelectedAccountIds(defaultAccountIdsForTemplate(detail, template));
                          }}
                        >
                          {requestTemplateLabel(template)}
                        </Button>
                      ))}
                    </div>

                    {availableScopeOptions.length > 0 ? (
                      <div className="space-y-2.5">
                        {availableScopeOptions.slice(0, scopeOptionsList.count).map((scope, index) => {
                          const checked = selectedScopes.includes(scope.scope);
                          const scopeInputId = `ria-client-scope-${index}`;
                          return (
                            <label htmlFor={scopeInputId}
                              key={scope.scope}
                              className="flex cursor-pointer items-start gap-3 rounded-[16px] border border-border/60 bg-background/70 px-4 py-3 transition-colors hover:bg-foreground/[0.02]"
                            >
                              <Checkbox id={scopeInputId}
                                checked={checked}
                                onCheckedChange={(next) => {
                                  const shouldCheck = Boolean(next);
                                  setSelectedScopes((current) =>
                                    shouldCheck
                                      ? [...new Set([...current, scope.scope])]
                                      : current.filter((value) => value !== scope.scope)
                                  );
                                }}
                                className="mt-1"
                              />
                              <div className="min-w-0 space-y-1 break-words">
                                <p className="text-sm font-medium text-foreground">{scope.label}</p>
                                <p className="text-xs leading-5 text-muted-foreground">{scope.description}</p>
                              </div>
                            </label>
                          );
                        })}
                        <LongListEnd
                          shown={scopeOptionsList.count}
                          hasMore={scopeOptionsList.hasMore}
                          onMore={scopeOptionsList.showMore}
                        />
                      </div>
                    ) : null}

                    {activeTemplate?.requires_account_selection ? (
                      <>
                        <SettingsGroup embedded title="Choose accounts">
                          {activeAccountBranches.length === 0 ? (
                            <div className="px-4 py-4 text-sm text-muted-foreground">
                              No linked accounts are available for account-level approval yet.
                            </div>
                          ) : (
                            activeAccountBranches.slice(0, requestAccountsList.count).map((branch, index) => {
                              const checked = selectedAccountIds.includes(branch.branch_id);
                              const accountInputId = `ria-client-account-${index}`;
                              return (
                                <label htmlFor={accountInputId}
                                  key={branch.branch_id}
                                  className="flex cursor-pointer items-start gap-3 px-4 py-3 transition-colors hover:bg-foreground/[0.02]"
                                >
                                  <Checkbox id={accountInputId}
                                    checked={checked}
                                    onCheckedChange={(next) => {
                                      const shouldCheck = Boolean(next);
                                      setSelectedAccountIds((current) =>
                                        shouldCheck
                                          ? [...new Set([...current, branch.branch_id])]
                                          : current.filter((value) => value !== branch.branch_id)
                                      );
                                    }}
                                    className="mt-1"
                                  />
                                  <div className="min-w-0 space-y-1 break-words">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <p className="min-w-0 text-sm font-medium text-foreground">
                                        {branch.name}
                                        {branch.mask ? ` ••${branch.mask}` : ""}
                                      </p>
                                      <Badge className={branchBadgeClass(branch.status)}>
                                        {formatStatusLabel(branch.status)}
                                      </Badge>
                                    </div>
                                    <p className="text-xs text-muted-foreground">
                                      {[branch.institution_name, branch.type, branch.subtype]
                                        .filter(Boolean)
                                        .join(" • ") || "Linked account"}
                                    </p>
                                  </div>
                                </label>
                              );
                            })
                          )}
                        </SettingsGroup>
                        <LongListEnd
                          shown={requestAccountsList.count}
                          hasMore={requestAccountsList.hasMore}
                          onMore={requestAccountsList.showMore}
                        />
                      </>
                    ) : null}

                    <PopupTextEditorField
                      title="Add a note"
                      description="Optional note the client will see with the request."
                      value={requestReason}
                      placeholder="Optional note for the client"
                      previewPlaceholder="Add an optional note for the client"
                      onSave={setRequestReason}
                      triggerClassName="min-h-[96px]"
                    />

                    <div className="flex flex-wrap gap-2">
                      <Button type="button"
                        variant="blue-gradient"
                        effect="fill"
                        data-voice-control-id="ria_client_workspace_send_request"
                        onClick={() => void handleRequestAccess()}
                        disabled={requestingAccess || availableScopeOptions.length === 0 || isTestProfile}
                      >
                        {requestingAccess ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                        Send request
                      </Button>
                      <Button type="button" asChild variant="none" effect="fade">
                        <Link
                          href={consentManagerHref}
                          data-voice-control-id="ria_client_workspace_open_access_manager"
                        >
                          Open access
                        </Link>
                      </Button>
                    </div>
                  </>
                )}
              </RiaSurface>
            </div>
          ) : null}

          {activeTab === "kai" ? (
            <div className="space-y-4" data-testid="ria-client-workspace-kai">
              {!workspace?.workspace_ready ? (
                <RiaSurface className="p-4 sm:p-5">
                  <p className="text-sm font-medium text-foreground">Portfolio is locked</p>
                  <p className="mt-1 text-sm leading-6 text-muted-foreground">
                    Approval is still pending, or the portfolio summary is still getting ready.
                  </p>
                </RiaSurface>
              ) : (
                <RiaSurface className="space-y-4 p-4 sm:p-5">
                  <div className="space-y-1">
                    <p className="text-sm font-semibold tracking-tight text-foreground">Portfolio</p>
                    <p className="text-sm leading-6 text-muted-foreground">
                      A simple read that mirrors the client view.
                    </p>
                  </div>

                  {Object.keys(asRecord(financialSummary.asset_allocation_pct)).length > 0 ? (
                    <AllocationBar allocation={asRecord(financialSummary.asset_allocation_pct)} />
                  ) : null}

                  {summaryRows.length > 0 ? (
                    <div className="grid gap-3 sm:grid-cols-2">
                      {summaryRows.map(([label, value]) => (
                        <div
                          key={label}
                          className="rounded-[var(--radius-md)] bg-[color:var(--app-card-surface-compact)] p-4 shadow-[var(--app-card-shadow-standard)]"
                        >
                          <p className="text-xs uppercase tracking-[0.16em] text-muted-foreground">{label}</p>
                          <p className="mt-2 text-one-title font-semibold text-foreground">{String(value)}</p>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-sm leading-6 text-muted-foreground">
                      The portfolio summary is not ready yet.
                    </p>
                  )}

                  <SettingsGroup embedded title="Visible accounts">
                    {approvedAccountBranches
                      .slice(0, approvedAccountsList.count)
                      .map((branch) => (
                        <SettingsRow
                          key={branch.branch_id}
                          title={`${branch.name}${branch.mask ? ` ••${branch.mask}` : ""}`}
                          description={
                            [branch.institution_name, branch.type, branch.subtype]
                              .filter(Boolean)
                              .join(" • ") || "Linked account"
                          }
                        />
                      ))}
                  </SettingsGroup>
                  <LongListEnd
                    shown={approvedAccountsList.count}
                    hasMore={approvedAccountsList.hasMore}
                    onMore={approvedAccountsList.showMore}
                  />
                </RiaSurface>
              )}
            </div>
          ) : null}

          {activeTab === "explorer" ? (
            <div className="space-y-4" data-testid="ria-client-workspace-explorer">
              {!workspace?.workspace_ready ? (
                <RiaSurface className="p-4 sm:p-5">
                  <p className="text-sm font-medium text-foreground">Information is locked</p>
                  <p className="mt-1 text-sm leading-6 text-muted-foreground">
                    Approval is still pending, or the client's information is still getting ready.
                  </p>
                </RiaSurface>
              ) : (
                <div className="grid gap-5 xl:grid-cols-[0.95fr_1.05fr]">
                  <RiaSurface className="space-y-3 p-4 sm:p-5">
                    <div className="space-y-1">
                      <p className="text-sm font-semibold tracking-tight text-foreground">Available information</p>
                      <p className="text-sm leading-6 text-muted-foreground">
                        The information groups that are ready to explore.
                      </p>
                    </div>
                    <SettingsGroup embedded>
                      {availableDomains.length === 0 ? (
                        <div className="px-4 py-4 text-sm text-muted-foreground">
                          No indexed domains are ready yet.
                        </div>
                      ) : (
                        availableDomains.slice(0, domainsList.count).map((domain) => (
                          <SettingsRow
                            key={domain}
                            title={formatDomainLabel(domain)}
                            description={explorerDomainSummary(domain, workspace.domain_summaries?.[domain])}
                            trailing={<span className="text-xs text-muted-foreground">{workspace.total_attributes}</span>}
                          />
                        ))
                      )}
                    </SettingsGroup>
                    <LongListEnd
                      shown={domainsList.count}
                      hasMore={domainsList.hasMore}
                      onMore={domainsList.showMore}
                    />
                  </RiaSurface>

                  <RiaSurface className="space-y-3 p-4 sm:p-5">
                    <div className="space-y-1">
                      <p className="text-sm font-semibold tracking-tight text-foreground">Accounts</p>
                      <p className="text-sm leading-6 text-muted-foreground">
                        Open an account for a cleaner detail view.
                      </p>
                    </div>
                    <SettingsGroup embedded>
                      {activeAccountBranches.length === 0 ? (
                        <div className="px-4 py-4 text-sm text-muted-foreground">
                          No linked accounts discovered yet.
                        </div>
                      ) : (
                        activeAccountBranches.slice(0, explorerAccountsList.count).map((branch) => (
                          <SettingsRow
                            key={branch.branch_id}
                            title={`${branch.name}${branch.mask ? ` ••${branch.mask}` : ""}`}
                            description={
                              [branch.institution_name, branch.type, branch.subtype]
                                .filter(Boolean)
                                .join(" • ") || "Linked account"
                            }
                            trailing={
                              <Badge className={branchBadgeClass(branch.status)}>
                                {formatStatusLabel(branch.status)}
                              </Badge>
                            }
                            onClick={() =>
                              router.push(
                                buildRiaClientAccountRoute(clientId, branch.branch_id, {
                                  testProfile: isTestProfile,
                                })
                              )
                            }
                            chevron
                          />
                        ))
                      )}
                    </SettingsGroup>
                    <LongListEnd
                      shown={explorerAccountsList.count}
                      hasMore={explorerAccountsList.hasMore}
                      onMore={explorerAccountsList.showMore}
                    />
                  </RiaSurface>
                </div>
              )}
            </div>
          ) : null}
        </>
      ) : null}
    </RiaPageShell>
  );
}
