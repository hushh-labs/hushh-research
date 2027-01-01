"use client";

import { connectorNeedsReauthentication, googleVerificationAccounts } from "@/lib/connections/google-access-receipt";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { isChatCardAnswered, markChatCardAnswered, subscribeChatCardLedger } from "@/lib/agent/chat-card-ledger";
import { googleAccountAccessLabel } from "@/lib/agent/connector-access-copy";
import {
  getAuthSessionGeneration,
  snapshotValidatedAuthSessionPrincipal,
  subscribeAuthSessionGeneration,
} from "@/lib/auth/session-owner";
import { subscribeCalendarConnectionChanged } from "@/lib/calendar/use-calendar-connection-status";
import { snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { ConnectorBrandTile } from "@/components/agent/connector-brand-mark";
import { Badge } from "@/components/ui/badge";
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/app-ui/surfaces";
import { Button } from "@hushh/morphy/ui/button";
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
import { GMAIL_ACCESS_EXPLANATION } from "@/lib/profile/mail-flow";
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
  stripe_paying: {
    displayName: "Stripe Paying",
    purpose: "Connect a payment method to prepare bill and subscription payments. Nothing is charged before you tap confirm.",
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
  canManage?: boolean;
  hosted?: boolean;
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

function mapLiveGoogleAccounts(accounts: PrivateGoogleAccount[], pending: string[]): AccountRow[] {
  return accounts.map((acct, idx) => {
    return {
      key: acct.accountId,
      identifier: acct.email ?? `Account ${idx + 1}`,
      detail: googleAccountAccessLabel(acct),
      status: acct.status === "needs_reauth" || pending.includes(acct.accountId) ? "needs_reauth"
        : acct.status === "connected" && acct.capabilities.read ? "connected" : "other",
      canManage: acct.capabilities.manage === true,
      hosted: acct.custody === "hub",
      isPrimary: acct.isDefault,
    };
  });
}

type AccountCheck = {
  scope: { provider: GoogleConnector | null; status: string; generation: number | null; epoch: number; attempt: number };
  accounts: AccountRow[] | null;
  checkedAt: Date | null;
  grantChanged: boolean;
};

function useAccountCheck(provider: GoogleConnector | null, status: string) {
  const generation = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, getAuthSessionGeneration);
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, snapshotVaultSessionEpoch);
  const [attempt, setAttempt] = useState(0);
  const scope = useMemo(() => ({ provider, status, generation, epoch, attempt }), [provider, status, generation, epoch, attempt]);
  const [result, setResult] = useState<AccountCheck | null>(null);

  useEffect(() => {
    if (!provider) return;
    let active: AbortController | undefined;
    const check = async (grantChanged = false) => {
      active?.abort();
      const controller = new AbortController();
      active = controller;
      const { signal } = controller;
      setResult(null);
      // Gmail publishes both the provider and legacy mail notification in one turn.
      await Promise.resolve();
      if (signal.aborted) return;
      try {
        const accounts = await privateGoogleAccounts(provider, signal, { isCurrent: () => !signal.aborted });
        if (signal.aborted) return;
        const principal = snapshotValidatedAuthSessionPrincipal();
        if (principal && principal.generation !== scope.generation) return;
        if (snapshotVaultSessionEpoch() !== scope.epoch) return;
        const rows = mapLiveGoogleAccounts(accounts, googleVerificationAccounts(principal?.ownerId, provider, accounts));
        setResult({ scope, accounts: rows, checkedAt: new Date(), grantChanged });
        // A delivery snapshot can contain only the previously connected
        // primary. Only an owner-bound completion can request the extra read.
        if (provider === "calendar" &&
            (grantChanged || !rows.length || rows.some(row => row.status !== "connected" || !row.canManage))) {
          return { grantChanged };
        }
        return;
      } catch {
        if (signal.aborted) return;
        setResult({ scope, accounts: null, checkedAt: null, grantChanged: false });
        return { grantChanged };
      }
    };
    let inventory = check();
    // Delivery can trigger a read before Calendar verifies the completed connection.
    // Completion identifies the owner only. Recheck stale inventory once per
    // delivery and let the fresh account rows establish permissions.
    const retryCalendarRead = async (ownerId: string | null) => {
      if (!ownerId) return;
      const current = inventory;
      const stale = await current;
      if (!stale || current !== inventory || active?.signal.aborted) return;
      const principal = snapshotValidatedAuthSessionPrincipal();
      if (principal?.ownerId !== ownerId || principal.generation !== scope.generation ||
          snapshotVaultSessionEpoch() !== scope.epoch) return;
      inventory = check(stale.grantChanged).then(() => undefined);
    };
    const unsubscribe = provider === "calendar"
      ? subscribeCalendarConnectionChanged(retryCalendarRead)
      : undefined;
    const onGoogleChanged = (event: Event) => {
      const detail = (event as CustomEvent<PrivateGoogleConnectorChangedDetail | undefined>).detail;
      if (!detail?.connector || detail.connector === provider) inventory = check(detail?.reason === "changed");
    };
    const onMailChanged = (event: Event) => {
      if (provider === "gmail") inventory = check((event as CustomEvent).detail === "changed");
    };
    window.addEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED, onGoogleChanged);
    window.addEventListener(PRIVATE_MAIL_GRANTS_CHANGED, onMailChanged);
    return () => {
      active?.abort();
      unsubscribe?.();
      window.removeEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED, onGoogleChanged);
      window.removeEventListener(PRIVATE_MAIL_GRANTS_CHANGED, onMailChanged);
    };
  }, [scope, provider]);
  return { result: result?.scope === scope ? result : null, retry: () => setAttempt(n => n + 1) };
}

export function isConnectorStatusSurface(surface: A2uiSurface): boolean {
  return surface.dataModel?.surfaceKind === "connector_status";
}

export function A2uiConnectorSurfaceCard({
  cardId = null,
  node,
  surface,
  pendingIntent,
  onTriggerAction,
  onCancelPendingAction,
}: {
  /** The server's own id for this card, so a finished connection is still known after a reload. */
  cardId?: string | null;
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
  const rawPurpose =
    typeof surface.dataModel?.purpose === "string"
      ? surface.dataModel.purpose.trim().toLowerCase()
      : "";
  const provider =
    rawProvider === "google_drive"
      ? "drive"
      : rawProvider === "stripe" && rawPurpose === "paying"
        ? "stripe_paying"
        : rawProvider;
  const meta = EVERYDAY_CONNECTOR_METADATA[provider] ?? DEFAULT_CONNECTOR_META;

  const isGoogle = GOOGLE_CONNECTORS.has(provider as GoogleConnector);
  const rawStatus =
    typeof surface.dataModel?.status === "string"
      ? surface.dataModel.status.trim().toLowerCase()
      : "connect_required";
  const backendNeedsReconnect = connectorNeedsReauthentication(rawStatus);

  const restricted = rawStatus === "owner_cloud_required" || rawStatus === "unsupported_custody";
  const { result, retry } = useAccountCheck(isGoogle && !restricted ? provider as GoogleConnector : null, rawStatus);
  const payloadAccounts = useMemo(() => isGoogle ? [] : extractSurfaceAccounts(surface), [isGoogle, surface]);
  const accounts = result?.accounts ?? payloadAccounts;
  const hasReauth = accounts.some(a => a.status === "needs_reauth");
  const hasReadGap = accounts.some(a => a.status === "other");
  const hostedAccount = accounts.some(a => a.hosted);
  const ownerId = snapshotValidatedAuthSessionPrincipal()?.ownerId ?? null;
  // A grant notice lasts only until the next check. The saved mark keeps this card
  // settled after a renewal or a reload, while the live accounts still decide.
  const answered = useSyncExternalStore(subscribeChatCardLedger,
    () => Boolean(cardId && isChatCardAnswered(ownerId, cardId)), () => false);
  const granted = Boolean(result?.grantChanged) || answered;
  // The grant list describes permissions. It cannot overturn a failed chat read.
  const effectiveStatus = (() => {
    if (!isGoogle) {
      if (hasReauth || backendNeedsReconnect) return "needs_reauth";
      return rawStatus === "connected" || accounts.some(a => a.status === "connected") ? "connected" : "connect_required";
    }
    if (restricted) return "restricted";
    if (!result) return "checking";
    if (!result.accounts) return "unavailable";
    if (provider === "calendar" && rawStatus === "unavailable") return "unverified";
    if (accounts.length === 0) return "connect_required";
    if (hasReauth || (backendNeedsReconnect && !granted)) return "needs_reauth";
    if (hasReadGap) return "unverified";
    if (provider === "calendar") {
      // The surface has no target account ID. Never infer a scheduling grant
      // for one account from another account's permissions.
      const permissionCard = rawStatus === "permission_required" || rawStatus === "read_only";
      if (permissionCard || rawStatus === "connected" || granted) {
        if (accounts.every(a => !a.canManage)) return "read_only";
        // Historical permission cards survive reloads. A new account check
        // establishes current access independently of any in-tab notification.
        if (permissionCard) return accounts.every(a => a.canManage) ? "connected" : "unverified";
      }
    }
    if (rawStatus !== "connected" && !granted) return "unverified";
    return "connected";
  })();
  const settledHere = Boolean(result?.grantChanged) && effectiveStatus === "connected";
  useEffect(() => {
    if (settledHere) markChatCardAnswered(ownerId, cardId);
  }, [cardId, ownerId, settledHere]);

  const isSigningIn = Boolean(
    pendingIntent &&
      (pendingIntent.startsWith("connector.connect:") ||
        pendingIntent.startsWith("connector.add_account:") ||
        pendingIntent.startsWith("connector.reconnect:") ||
        pendingIntent === "plaid.connect"),
  );

  const rawTitle = humanizeA2uiCopy(readA2uiString(surface, node.title));
  const displayTitle =
    isGoogle || effectiveStatus === "connected"
      ? meta.displayName
      : rawTitle && !rawTitle.toLowerCase().includes("custom mcp")
        ? rawTitle
        : `Connect ${meta.displayName}`;

  const brandHint = `${provider} ${rawTitle ?? ""} ${accounts.map((a) => a.identifier).join(" ")}`;

  const statusBadgeConfig = useMemo(() => {
    if (isSigningIn) {
      return {
        label: "Signing in",
        role: resolveSemanticRoleClasses("action"),
        dotClass: "bg-amber-500 animate-pulse",
      };
    }
    if (effectiveStatus === "checking" || effectiveStatus === "unavailable" ||
        effectiveStatus === "unverified" || effectiveStatus === "restricted") {
      return {
        label: { checking: "Checking", unavailable: "Check failed", unverified: "Access unverified", restricted: "Owner cloud required" }[effectiveStatus],
        role: resolveSemanticRoleClasses(effectiveStatus === "checking" ? "neutral" : "warning"),
        dotClass: "bg-muted-foreground/55",
      };
    }
    if (effectiveStatus === "read_only") {
      return {
        label: "Read only",
        role: resolveSemanticRoleClasses("neutral"),
        dotClass: "bg-muted-foreground/55",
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
    if (effectiveStatus === "checking") return [];
    if (effectiveStatus === "unavailable" && provider !== "calendar") return [];
    if (effectiveStatus === "restricted") return extracted;
    if (hostedAccount || effectiveStatus === "unavailable" ||
        effectiveStatus === "read_only" || effectiveStatus === "unverified" ||
        (isGoogle && effectiveStatus === "needs_reauth" && accounts.length > 1)) {
      // Only the account picker can reconnect a specific credential.
      return [{
        label: !hostedAccount && effectiveStatus === "needs_reauth" ? `Reconnect ${meta.displayName}` : "Review access",
        intent: `connector.open_hub:${provider}`,
        variant: "primary" as const,
      }];
    }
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
      // Someone who has not connected yet needs one thing: the connect button.
      // Manage and Refresh belong to the connector page, not this card.
      const connectActions = extracted.filter(
        (a) => a.intent.startsWith("connector.connect:") || a.intent === "plaid.connect",
      );
      if (connectActions.length > 0) return connectActions.slice(0, 1);
      return [
        {
          label: `Connect ${meta.displayName}`,
          intent: `connector.connect:${provider}`,
          variant: "primary" as const,
          semanticRole: "action" as const,
        },
      ];
    }
    return extracted;
  }, [accounts.length, hostedAccount, isGoogle, effectiveStatus, meta.displayName, meta.supportsMultiple, provider, surface]);

  // Nothing is linked yet: show one short line and one button.
  const firstConnect = effectiveStatus === "connect_required" && accounts.length === 0;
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
        "relative min-w-0 max-w-[32rem] overflow-hidden !rounded-[6px_18px_18px_18px] !border-0 !bg-[color:color-mix(in_oklab,var(--foreground)_6%,var(--background))] [--muted-foreground:color-mix(in_oklab,var(--foreground)_66%,var(--background))] [--app-section-label:var(--muted-foreground)] [--app-secondary-label:var(--muted-foreground)] !shadow-none",
        resolveSurfaceToneClass(node.surfaceTone),
      )}
    >
      <SurfaceCardHeader className="px-4 pt-3.5 pb-2.5">
        <div className="flex min-w-0 items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <ConnectorBrandTile
              provider={provider}
              hintText={brandHint}
              className="size-9 shrink-0 rounded-[0.55rem] bg-background"
            />
            <div className="min-w-0 space-y-0.5">
              <SurfaceCardTitle className="text-one-title font-semibold text-foreground">
                {displayTitle}
              </SurfaceCardTitle>
              <SurfaceCardDescription className="text-one-caption text-muted-foreground">
                {effectiveStatus === "unavailable" ? "One could not check your accounts. Try again."
                  : effectiveStatus === "read_only" ? "To schedule events, review Calendar access and allow changes."
                  : hostedAccount && effectiveStatus === "needs_reauth" ? "Review access to check which account needs attention."
                  : effectiveStatus === "unverified" ? "One could not verify access for this request."
                  : effectiveStatus === "restricted" ? "Review your deployment settings to use this connection."
                  : firstConnect && provider === "stripe_paying" ? meta.purpose
                  : firstConnect && provider === "gmail" ? GMAIL_ACCESS_EXPLANATION
                  : firstConnect ? `Connect ${meta.displayName} to continue.`
                  : meta.purpose}
              </SurfaceCardDescription>
            </div>
          </div>

          <Badge
            data-slot="a2ui-status-badge"
            role={effectiveStatus === "checking" ? "status" : undefined}
            variant="outline"
            className={cn(
              "mt-0.5 inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-one-action font-medium tabular-nums",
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

      <SurfaceCardContent className="min-w-0 space-y-3 px-4 pt-0 pb-3.5">
        {accounts.length > 0 ? (
          <div
            data-slot="a2ui-connector-accounts"
            className="divide-y divide-[color:var(--app-separator)]/45 overflow-hidden rounded-[6px] border border-foreground/[0.06] bg-background/80 dark:bg-background/40"
          >
            {accounts.map((acct) => {
              const initial = (acct.identifier[0] ?? "•").toUpperCase();
              const rowNeedsReauth =
                acct.status !== "connected" ||
                (effectiveStatus === "needs_reauth" && !hasReauth);
              const rowDetail =
                acct.status === "connected" && rowNeedsReauth
                  ? `${acct.isPrimary ? "Primary · " : ""}Reconnect needed`
                  : acct.detail;
              return (
                <div
                  key={acct.key}
                  className="flex min-w-0 items-center justify-between gap-3 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span
                      aria-hidden="true"
                      className="flex size-7 shrink-0 items-center justify-center rounded-full bg-foreground/[0.06] text-one-caption font-semibold text-foreground/85 dark:bg-white/[0.08]"
                    >
                      {initial}
                    </span>
                    <div className="min-w-0">
                      <p className="break-words text-one-label font-medium text-foreground">
                        {acct.identifier}
                      </p>
                      <p
                        className={cn(
                          "text-one-caption",
                          rowNeedsReauth
                            ? "font-medium text-amber-600 dark:text-amber-400"
                            : "text-muted-foreground",
                        )}
                      >
                        {effectiveStatus === "unverified" && acct.status === "connected" ? "Granted · " : null}
                        {rowDetail}
                      </p>
                    </div>
                  </div>

                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      rowNeedsReauth ? "bg-amber-500"
                        : effectiveStatus === "connected" ? "bg-emerald-500/90" : "bg-muted-foreground/55",
                    )}
                  />
                </div>
              );
            })}
          </div>
        ) : null}

        <div
          data-chat-latest-controls="true"
          className="flex flex-wrap items-center justify-between gap-2.5 pt-0.5"
        >
          {isSigningIn ? (
            <p className="text-one-caption text-muted-foreground/85">
              Finish approving sign-in in the browser window.
            </p>
          ) : null}

          {result?.checkedAt && !isSigningIn && !firstConnect ? (
            <time className="text-one-caption text-muted-foreground" dateTime={result.checkedAt.toISOString()}>
              Accounts checked {result.checkedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: true })}
            </time>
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
                  Signing in
                </Button>
              </>
            ) : (
              <>
                {effectiveStatus === "unavailable" ? (
                  <Button type="button" size="compact" disabled={Boolean(pendingIntent)} onClick={retry}>
                    Check again
                  </Button>
                ) : null}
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
