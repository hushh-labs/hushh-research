"use client";

import { useEffect, useMemo, useState } from "react";

import { ConnectorBrandTile } from "@/components/agent/connector-brand-mark";
import { Badge } from "@/components/ui/badge";
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/app-ui/surfaces";
import { Button } from "@/lib/morphy-ux/button";
import {
  humanizeA2uiCopy,
  humanizeA2uiStatusLabel,
} from "@/lib/a2ui/humanize-a2ui";
import type { A2uiActionItem, A2uiComponent, A2uiSurface } from "@/lib/a2ui/surface-store";
import { a2uiTableRows, readA2uiBinding, readA2uiString } from "@/lib/a2ui/surface-store";
import {
  resolveMorphySurfaceAccent,
  resolveMorphySurfaceTone,
  resolveSemanticRoleClasses,
  resolveSurfaceToneClass,
} from "@/lib/a2ui/theme";
import type { GoogleConnector } from "@/lib/one/connector-credential-seal";
import {
  PRIVATE_GOOGLE_CONNECTOR_CHANGED,
  PRIVATE_MAIL_GRANTS_CHANGED,
  privateGoogleAccounts,
  type PrivateGoogleAccount,
  type PrivateGoogleConnectorChangedDetail,
} from "@/lib/services/private-google-connections";
import { cn } from "@/lib/utils";

const GOOGLE_CONNECTORS = new Set<GoogleConnector>([
  "gmail",
  "calendar",
  "drive",
  "contacts",
]);

const DEFAULT_CONNECTOR_META = {
  displayName: "Custom Connections",
  purpose: "Connect external tools and services with your approval before any changes are made.",
  supportsMultiple: true,
};

const EVERYDAY_CONNECTOR_METADATA: Record<
  string,
  {
    displayName: string;
    purpose: string;
    supportsMultiple: boolean;
  }
> = {
  gmail: {
    displayName: "Gmail",
    purpose: "Find mail, summarize threads, and prepare drafts when you ask.",
    supportsMultiple: true,
  },
  calendar: {
    displayName: "Google Calendar",
    purpose: "Check your schedule, spot conflicts, and draft event invites for your approval.",
    supportsMultiple: true,
  },
  drive: {
    displayName: "Google Drive",
    purpose: "Search selected documents, summarize files, and prepare shares when you ask.",
    supportsMultiple: true,
  },
  contacts: {
    displayName: "Google Contacts",
    purpose: "Look up recipient names and addresses privately when preparing messages or invites.",
    supportsMultiple: true,
  },
  plaid: {
    displayName: "Bank & Investments",
    purpose: "Keep linked bank balances, cash flow, and investment holdings up to date privately.",
    supportsMultiple: true,
  },
  stripe: {
    displayName: "Payouts",
    purpose: "Receive payouts and manage settlement details for approved requests.",
    supportsMultiple: false,
  },
  location: {
    displayName: "Location",
    purpose: "Use your current area for nearby answers or trusted check-ins when you allow it.",
    supportsMultiple: false,
  },
  custom: {
    displayName: "Custom Connections",
    purpose: "Connect external tools and services with your approval before any changes are made.",
    supportsMultiple: true,
  },
};

type AccountRow = {
  key: string;
  identifier: string;
  detail: string;
  status: "connected" | "needs_reauth" | "other";
  isPrimary: boolean;
};

function extractSurfaceAccounts(surface: A2uiSurface): AccountRow[] {
  const rowsOut: AccountRow[] = [];
  for (const comp of surface.components.values()) {
    if (comp.component !== "DataTable") continue;
    const rawRows = Array.isArray(comp.rows)
      ? comp.rows
      : a2uiTableRows(readA2uiBinding(surface, comp.rows), comp.columns.length);
    if (!rawRows) continue;
    rawRows.forEach((r, idx) => {
      const identifier = String(r[0] ?? "").trim();
      if (!identifier) return;
      const rawStatus = String(r[1] ?? "Connected").trim();
      const lower = rawStatus.toLowerCase();
      const isPrimary = lower === "primary" || lower.includes("primary");
      const needsReauth =
        lower.includes("reauth") || lower.includes("reconnect") || lower.includes("expired");
      rowsOut.push({
        key: (humanizeA2uiCopy(identifier) ?? identifier).trim().toLowerCase() || `row-${idx}`,
        identifier: humanizeA2uiCopy(identifier) ?? identifier,
        detail: humanizeA2uiStatusLabel(rawStatus),
        status: needsReauth ? "needs_reauth" : "connected",
        isPrimary,
      });
    });
  }
  return rowsOut;
}

function extractSurfaceActions(surface: A2uiSurface): A2uiActionItem[] {
  const actions: A2uiActionItem[] = [];
  for (const comp of surface.components.values()) {
    if (comp.component === "ActionRow" || comp.component === "ButtonGroupRow") {
      for (const action of comp.actions) {
        actions.push({
          ...action,
          label: humanizeA2uiCopy(action.label) ?? action.label,
        });
      }
    }
  }
  return actions;
}

function mapLiveGoogleAccounts(accounts: PrivateGoogleAccount[]): AccountRow[] {
  return accounts.map((acct, idx) => {
    const needsReauth = acct.status === "needs_reauth";
    const accessSummary = needsReauth
      ? "Reconnect needed"
      : acct.capabilities.manage
        ? "Reading & changes"
        : "Reading only";
    const detail = acct.isDefault && !needsReauth
      ? `Primary · ${accessSummary}`
      : accessSummary;
    const identifier = acct.email ?? `Connected account ${idx + 1}`;
    return {
      key: identifier.trim().toLowerCase() || acct.accountId || `acct-${idx}`,
      identifier,
      detail,
      status: needsReauth ? "needs_reauth" : "connected",
      isPrimary: acct.isDefault,
    };
  });
}

export function isConnectorStatusSurface(surface: A2uiSurface): boolean {
  return surface.dataModel?.surfaceKind === "connector_status";
}

export function A2uiConnectorSurfaceCard({
  node,
  surface,
  pendingIntent,
  onTriggerAction,
  onCancelPendingAction,
}: {
  node: Extract<A2uiComponent, { component: "SurfaceCard" }>;
  surface: A2uiSurface;
  pendingIntent?: string | null;
  onTriggerAction: (intent: string) => void;
  onCancelPendingAction?: () => void;
}) {
  const rawProvider =
    typeof surface.dataModel?.provider === "string"
      ? surface.dataModel.provider.trim().toLowerCase()
      : "custom";
  const provider = rawProvider === "google_drive" ? "drive" : rawProvider;
  const meta = EVERYDAY_CONNECTOR_METADATA[provider] ?? DEFAULT_CONNECTOR_META;

  const isGoogle = GOOGLE_CONNECTORS.has(provider as GoogleConnector);
  const [liveAccounts, setLiveAccounts] = useState<AccountRow[] | null>(null);
  const [reconnectedLive, setReconnectedLive] = useState(false);

  useEffect(() => {
    if (!isGoogle) return;
    let cancelled = false;
    const controller = new AbortController();

    const loadAccounts = async () => {
      try {
        const fetched = await privateGoogleAccounts(
          provider as GoogleConnector,
          controller.signal,
        );
        if (!cancelled) {
          setLiveAccounts(mapLiveGoogleAccounts(fetched));
        }
      } catch {
        // Keep payload-derived snapshot if live pod query is unavailable
      }
    };

    void loadAccounts();

    const onGoogleChanged = (event: Event) => {
      const detail = (event as CustomEvent<PrivateGoogleConnectorChangedDetail | undefined>).detail;
      if (!detail || !detail.connector || detail.connector === provider) {
        setReconnectedLive(true);
        void loadAccounts();
      }
    };
    const onMailChanged = () => {
      if (provider === "gmail") {
        setReconnectedLive(true);
        void loadAccounts();
      }
    };

    window.addEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED, onGoogleChanged);
    window.addEventListener(PRIVATE_MAIL_GRANTS_CHANGED, onMailChanged);
    return () => {
      cancelled = true;
      controller.abort();
      window.removeEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED, onGoogleChanged);
      window.removeEventListener(PRIVATE_MAIL_GRANTS_CHANGED, onMailChanged);
    };
  }, [isGoogle, provider]);

  const payloadAccounts = useMemo(() => extractSurfaceAccounts(surface), [surface]);
  const accounts = liveAccounts !== null ? liveAccounts : payloadAccounts;

  const rawStatus =
    typeof surface.dataModel?.status === "string"
      ? surface.dataModel.status.trim().toLowerCase()
      : "connect_required";
  const backendNeedsReconnect =
    rawStatus === "reconnect_required" ||
    rawStatus === "needs_reauth" ||
    rawStatus === "reauth_required" ||
    rawStatus === "expired";

  const hasLiveConnected = accounts.some((a) => a.status === "connected");
  const hasLiveReauth = accounts.some((a) => a.status === "needs_reauth");
  const effectiveStatus: "connected" | "needs_reauth" | "connect_required" =
    hasLiveReauth || (backendNeedsReconnect && !reconnectedLive)
      ? "needs_reauth"
      : liveAccounts !== null
        ? accounts.length === 0
          ? "connect_required"
          : "connected"
        : rawStatus === "connected" || hasLiveConnected
          ? "connected"
          : "connect_required";

  const isSigningIn = Boolean(
    pendingIntent &&
      (pendingIntent.startsWith("connector.connect:") ||
        pendingIntent.startsWith("connector.add_account:") ||
        pendingIntent.startsWith("connector.reconnect:") ||
        pendingIntent === "plaid.connect"),
  );

  const rawTitle = humanizeA2uiCopy(readA2uiString(surface, node.title));
  const displayTitle =
    effectiveStatus === "connected"
      ? meta.displayName
      : rawTitle && !rawTitle.toLowerCase().includes("custom mcp")
        ? rawTitle
        : `Connect ${meta.displayName}`;

  const brandHint = `${provider} ${rawTitle ?? ""} ${accounts.map((a) => a.identifier).join(" ")}`;

  const statusBadgeConfig = useMemo(() => {
    if (isSigningIn) {
      return {
        label: "Signing in…",
        role: resolveSemanticRoleClasses("action"),
        dotClass: "bg-amber-500 animate-pulse",
      };
    }
    if (effectiveStatus === "connected") {
      const countLabel =
        accounts.length > 1 ? `${accounts.length} connected` : "Connected";
      return {
        label: countLabel,
        role: resolveSemanticRoleClasses("success"),
        dotClass: "bg-emerald-500",
      };
    }
    if (effectiveStatus === "needs_reauth") {
      return {
        label: "Reconnect needed",
        role: resolveSemanticRoleClasses("warning"),
        dotClass: "bg-amber-500",
      };
    }
    return {
      label: "Not connected",
      role: resolveSemanticRoleClasses("neutral"),
      dotClass: "bg-muted-foreground/55",
    };
  }, [accounts.length, effectiveStatus, isSigningIn]);

  const actions = useMemo(() => {
    const extracted = extractSurfaceActions(surface);
    if (effectiveStatus === "needs_reauth") {
      const hasReconnectAction = extracted.some((a) =>
        a.intent.startsWith("connector.reconnect:"),
      );
      if (hasReconnectAction) {
        return extracted;
      }
      return [
        ...(meta.supportsMultiple
          ? [
              {
                label: "Manage",
                intent: `connector.open_hub:${provider}`,
                variant: "outline" as const,
              },
            ]
          : []),
        {
          label: `Reconnect ${meta.displayName}`,
          intent: `connector.reconnect:${provider}`,
          variant: "primary" as const,
          semanticRole: "action" as const,
        },
      ];
    }
    // Ensure live transition from disconnected -> connected upgrades primary CTA cleanly to "Add another account"
    if (effectiveStatus === "connected" && meta.supportsMultiple) {
      const hasAddAction = extracted.some((a) => a.intent.startsWith("connector.add_account:"));
      if (!hasAddAction) {
        const addLabel =
          provider === "plaid"
            ? "Link another bank"
            : provider === "custom"
              ? "Add connection"
              : "Add another account";
        return [
          {
            label: "Manage",
            intent: `connector.open_hub:${provider}`,
            variant: "outline" as const,
          },
          {
            label: addLabel,
            intent: `connector.add_account:${provider}`,
            variant: "primary" as const,
            semanticRole: "action" as const,
          },
        ];
      }
    }
    if (effectiveStatus === "connect_required") {
      const hasConnectAction = extracted.some(
        (a) => a.intent.startsWith("connector.connect:") || a.intent === "plaid.connect",
      );
      if (!hasConnectAction) {
        return [
          {
            label: `Connect ${meta.displayName}`,
            intent: `connector.connect:${provider}`,
            variant: "primary" as const,
            semanticRole: "action" as const,
          },
        ];
      }
    }
    return extracted;
  }, [effectiveStatus, meta.displayName, meta.supportsMultiple, provider, surface]);

  const primaryActions = actions.filter((a) => a.variant === "primary" || actions.length === 1);
  const secondaryActions = actions.filter((a) => a.variant !== "primary" && actions.length > 1);

  return (
    <SurfaceCard
      tone={resolveMorphySurfaceTone(node.surfaceTone, node.semanticRole)}
      accent={resolveMorphySurfaceAccent(node.capabilityAccent)}
      data-a2ui-capability={node.capabilityAccent ?? "neutral"}
      data-a2ui-connector-card={provider}
      data-a2ui-connector-status={effectiveStatus}
      className={cn(
        "relative min-w-0 overflow-hidden",
        resolveSurfaceToneClass(node.surfaceTone),
      )}
    >
      <SurfaceCardHeader className="px-4 pt-4 pb-3 sm:px-5 sm:pt-4">
        <div className="flex min-w-0 items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <ConnectorBrandTile provider={provider} hintText={brandHint} />
            <div className="min-w-0 space-y-0.5">
              <SurfaceCardTitle className="text-[15.5px] font-semibold leading-[1.25] tracking-[-0.018em] text-foreground">
                {displayTitle}
              </SurfaceCardTitle>
              <SurfaceCardDescription className="text-[12.5px] leading-[1.38] text-muted-foreground">
                {meta.purpose}
              </SurfaceCardDescription>
            </div>
          </div>

          <Badge
            data-slot="a2ui-status-badge"
            variant="outline"
            className={cn(
              "mt-0.5 inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium tabular-nums",
              statusBadgeConfig.role.tile,
              statusBadgeConfig.role.border,
              statusBadgeConfig.role.glyph,
            )}
          >
            <span
              aria-hidden="true"
              className={cn("size-1.5 shrink-0 rounded-full", statusBadgeConfig.dotClass)}
            />
            {statusBadgeConfig.label}
          </Badge>
        </div>
      </SurfaceCardHeader>

      <SurfaceCardContent className="min-w-0 space-y-3.5 px-4 pt-0 pb-4 sm:px-5 sm:pb-4">
        {accounts.length > 0 ? (
          <div
            data-slot="a2ui-connector-accounts"
            className="divide-y divide-[color:var(--app-separator)]/45 overflow-hidden rounded-[12px] border border-[color:var(--app-card-border-standard)] bg-foreground/[0.02] dark:bg-white/[0.025]"
          >
            {accounts.map((acct) => {
              const initial = (acct.identifier[0] ?? "•").toUpperCase();
              return (
                <div
                  key={acct.key}
                  className="flex min-w-0 items-center justify-between gap-3 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span
                      aria-hidden="true"
                      className="flex size-7 shrink-0 items-center justify-center rounded-full bg-foreground/[0.06] text-[11.5px] font-semibold text-foreground/85 dark:bg-white/[0.08]"
                    >
                      {initial}
                    </span>
                    <div className="min-w-0">
                      <p className="truncate text-[13.5px] font-medium leading-[1.3] text-foreground">
                        {acct.identifier}
                      </p>
                      <p
                        className={cn(
                          "text-[11.5px] leading-[1.3]",
                          acct.status === "needs_reauth"
                            ? "font-medium text-amber-600 dark:text-amber-400"
                            : "text-muted-foreground",
                        )}
                      >
                        {acct.detail}
                      </p>
                    </div>
                  </div>

                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      acct.status === "needs_reauth" ? "bg-amber-500" : "bg-emerald-500/90",
                    )}
                  />
                </div>
              );
            })}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2.5 pt-0.5">
          {isSigningIn ? (
            <p className="text-[11.5px] leading-[1.35] text-muted-foreground/85">
              Finish approving sign-in in the browser window.
            </p>
          ) : null}

          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {isSigningIn ? (
              <>
                <Button
                  type="button"
                  size="compact"
                  variant="none"
                  effect="fade"
                  showRipple={false}
                  onClick={() => onCancelPendingAction?.()}
                  className="rounded-full border border-[color:var(--app-card-border-standard)] bg-transparent px-3.5 text-[12.5px] font-medium text-foreground hover:bg-foreground/[0.04]"
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="compact"
                  disabled
                  className="rounded-full px-4 text-[12.5px] font-semibold opacity-80"
                >
                  Signing in…
                </Button>
              </>
            ) : (
              <>
                {secondaryActions.map((action) => (
                  <Button
                    key={action.id ?? action.intent}
                    type="button"
                    size="compact"
                    variant="none"
                    effect="fade"
                    showRipple={false}
                    disabled={Boolean(action.disabled) || Boolean(pendingIntent)}
                    data-a2ui-intent={action.intent}
                    onClick={() => onTriggerAction(action.intent)}
                    className="rounded-full border border-[color:var(--app-card-border-standard)] bg-transparent px-3.5 text-[12.5px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.04] hover:text-foreground"
                  >
                    {action.label === "All connectors" ? "Manage" : action.label}
                  </Button>
                ))}
                {primaryActions.map((action) => (
                  <Button
                    key={action.id ?? action.intent}
                    type="button"
                    size="compact"
                    disabled={Boolean(action.disabled) || Boolean(pendingIntent)}
                    data-a2ui-intent={action.intent}
                    onClick={() => onTriggerAction(action.intent)}
                    className="rounded-full px-4 text-[12.5px] font-semibold shadow-xs"
                  >
                    {action.label}
                  </Button>
                ))}
              </>
            )}
          </div>
        </div>
      </SurfaceCardContent>
    </SurfaceCard>
  );
}
