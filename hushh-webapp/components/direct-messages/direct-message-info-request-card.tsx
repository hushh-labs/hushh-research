"use client";
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * Live in-thread card for `[info-request:<bundleId>]` (#10600 Phase 1a).
 *
 * Consumes the thread/owner-scoped cached ledger provider so multiple cards in
 * one conversation share a single cached Consent Center read and react to
 * `CONSENT_STATE_CHANGED_EVENT` without per-card N+1 fetches or focus storms.
 */

import Link from "next/link";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import { VaultContext } from "@/lib/vault/vault-context";
import {
  PersonProfileService,
  type InformationRequestBundle,
} from "@/lib/services/person-profile-service";
import {
  ConsentCenterService,
  type ConsentCenterEntry,
} from "@/lib/services/consent-center-service";
import {
  CONSENT_STATE_CHANGED_EVENT,
  dispatchConsentStateChanged,
} from "@/lib/consent/consent-events";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { buildPersonProfileRoute, ROUTES } from "@/lib/navigation/routes";
import { Button } from "@/lib/morphy-ux/button";
import { StatusPill } from "@/lib/morphy-ux/ui/surface-primitives";
import { parseRequestProgress } from "@/components/agent/consent/request-progress";
import { useDirectMessageSharedLedger } from "./direct-message-shared-ledger-context";

type ResolvedStatus =
  | "pending"
  | "granted"
  | "denied"
  | "revoked"
  | "cancelled"
  | "expired"
  | "mixed";

type LiveInfoRequestView = {
  purpose: string | null;
  labels: string[];
  status: ResolvedStatus;
  canCancel: boolean;
  canReview: boolean;
  cancelledAt: string | null;
};

function eventTime(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const millis = typeof value === "number" ? value : Date.parse(value);
  const date = new Date(millis);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function summarizeStatuses(statuses: string[], cancelled: boolean): ResolvedStatus {
  if (cancelled) return "cancelled";
  const normalized = statuses.map((s) => String(s || "").toLowerCase());
  if (normalized.length === 0) return "pending";
  const unique = new Set(normalized);
  if (unique.size === 1) {
    const only = normalized[0];
    if (only === "granted" || only === "approved" || only === "active") return "granted";
    if (only === "denied" || only === "declined") return "denied";
    if (only === "revoked") return "revoked";
    if (only === "cancelled" || only === "canceled") return "cancelled";
    if (only === "expired") return "expired";
    return "pending";
  }
  if (unique.has("pending")) return "pending";
  if (unique.has("granted") || unique.has("approved")) return "granted";
  if (unique.has("revoked")) return "revoked";
  return "mixed";
}

function statusBadge(status: ResolvedStatus): {
  label: string;
  tone: "neutral" | "ready" | "pending" | "live";
} {
  switch (status) {
    case "granted":
      return { label: "Shared", tone: "ready" };
    case "pending":
      return { label: "Pending", tone: "pending" };
    case "revoked":
      return { label: "Revoked", tone: "neutral" };
    case "denied":
      return { label: "Declined", tone: "neutral" };
    case "cancelled":
      return { label: "Cancelled", tone: "neutral" };
    case "expired":
      return { label: "Expired", tone: "neutral" };
    default:
      return { label: "Updated", tone: "neutral" };
  }
}

function viewFromOwnerBundle(bundle: InformationRequestBundle): LiveInfoRequestView {
  const progress = parseRequestProgress(bundle.progress);
  const status = summarizeStatuses(
    bundle.items.map((item) => item.status),
    bundle.cancelled,
  );
  return {
    purpose: bundle.purpose || null,
    labels: bundle.items.map((item) => item.label).filter(Boolean),
    status,
    canCancel: status === "pending" && !bundle.cancelled,
    canReview: false,
    cancelledAt: status === "cancelled" && progress?.outcome === "cancelled"
      ? eventTime(progress.decidedAt) : null,
  };
}

function viewFromConsentEntries(
  entries: ConsentCenterEntry[],
  bundleId: string,
  senderIsViewer: boolean,
): LiveInfoRequestView | null {
  const matched = entries.filter(
    (entry) => entry.bundle_id === bundleId || entry.request_id === bundleId,
  );
  if (matched.length === 0) return null;
  const status = summarizeStatuses(
    matched.map((entry) => entry.status),
    false,
  );
  const labels = matched
    .flatMap((entry) =>
      entry.bundle_labels?.length
        ? entry.bundle_labels
        : entry.bundle_label
          ? [entry.bundle_label]
          : entry.scope_description
            ? [entry.scope_description]
            : [],
    )
    .filter(Boolean);
  const cancellations = matched
    .filter(entry => String(entry.action).toUpperCase() === "CANCELLED")
    .map(entry => eventTime(entry.issued_at))
    .filter((stamp): stamp is string => stamp !== null)
    .sort((left, right) => Date.parse(right) - Date.parse(left));
  return {
    purpose: matched[0]?.reason ?? null,
    labels: Array.from(new Set(labels)),
    status,
    canCancel: false,
    canReview: !senderIsViewer && status === "pending",
    cancelledAt: status === "cancelled" ? cancellations[0] ?? null : null,
  };
}

export function DirectMessageInfoRequestCard({
  bundleId,
  senderIsViewer,
  peerPersonRef,
}: {
  bundleId: string;
  senderIsViewer: boolean;
  peerPersonRef?: string | null;
}) {
  const { user, userId } = useAuth();
  const vault = useContext(VaultContext);
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;
  const isVaultUnlocked = Boolean(vault?.isVaultUnlocked);
  const sharedLedger = useDirectMessageSharedLedger();

  const [ownerView, setOwnerView] = useState<LiveInfoRequestView | null>(null);
  const [ownerLoading, setOwnerLoading] = useState(false);
  const [standaloneView, setStandaloneView] = useState<LiveInfoRequestView | null>(null);
  const [standaloneLoading, setStandaloneLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const sequenceRef = useRef(0);

  const useOwnerEndpoint = Boolean(senderIsViewer && vaultOwnerToken && isVaultUnlocked);

  const loadOwnerBundle = useCallback(async () => {
    if (!useOwnerEndpoint || !vaultOwnerToken) return;
    const seq = ++sequenceRef.current;
    setOwnerLoading(true);
    setLocalError(null);
    try {
      const bundle = sharedLedger
        ? await sharedLedger.consent.getOwnerBundle(bundleId)
        : await PersonProfileService.getInformationRequest({
            bundleId,
            vaultOwnerToken,
          });
      if (seq !== sequenceRef.current) return;
      setOwnerView(bundle ? viewFromOwnerBundle(bundle) : null);
    } catch {
      if (seq === sequenceRef.current) {
        setLocalError("Live status is temporarily unavailable.");
      }
    } finally {
      if (seq === sequenceRef.current) setOwnerLoading(false);
    }
  }, [bundleId, sharedLedger, useOwnerEndpoint, vaultOwnerToken]);

  const loadStandaloneConsent = useCallback(async () => {
    if (sharedLedger || useOwnerEndpoint || !user || !userId) return;
    const seq = ++sequenceRef.current;
    setStandaloneLoading(true);
    setLocalError(null);
    try {
      const idToken = await user.getIdToken();
      if (seq !== sequenceRef.current) return;
      const [incoming, history] = await Promise.all([
        ConsentCenterService.getCenter({
          idToken,
          userId,
          actor: "investor",
          view: "incoming",
        }).catch(() => null),
        ConsentCenterService.getCenter({
          idToken,
          userId,
          actor: "investor",
          view: "history",
        }).catch(() => null),
      ]);
      if (seq !== sequenceRef.current) return;
      const allEntries = [
        ...(incoming?.incoming_requests ?? []),
        ...(incoming?.active_grants ?? []),
        ...(history?.history ?? []),
      ];
      setStandaloneView(viewFromConsentEntries(allEntries, bundleId, senderIsViewer));
    } catch {
      if (seq === sequenceRef.current) {
        setLocalError("Live status is temporarily unavailable.");
      }
    } finally {
      if (seq === sequenceRef.current) setStandaloneLoading(false);
    }
  }, [bundleId, senderIsViewer, sharedLedger, useOwnerEndpoint, user, userId]);

  // Owner-sent card: fetch owner bundle once per shared revision.
  const sharedConsentRevision = sharedLedger?.consent.revision ?? 0;
  useEffect(() => {
    if (!useOwnerEndpoint) {
      setOwnerView(null);
      return;
    }
    void loadOwnerBundle();
    if (sharedLedger || typeof window === "undefined") {
      return () => {
        sequenceRef.current += 1;
      };
    }
    const onChanged = () => void loadOwnerBundle();
    window.addEventListener(CONSENT_STATE_CHANGED_EVENT, onChanged);
    return () => {
      sequenceRef.current += 1;
      window.removeEventListener(CONSENT_STATE_CHANGED_EVENT, onChanged);
    };
  }, [loadOwnerBundle, sharedConsentRevision, sharedLedger, useOwnerEndpoint]);

  // Recipient / locked requester card: trigger shared cached Consent Center load.
  const ensureBundleLoaded = sharedLedger?.consent.ensureBundleLoaded;
  const ensureConsentLoaded = sharedLedger?.consent.ensureLoaded;
  useEffect(() => {
    if (useOwnerEndpoint) return;
    if (ensureBundleLoaded) {
      void ensureBundleLoaded(bundleId);
      return;
    }
    if (ensureConsentLoaded) {
      void ensureConsentLoaded();
      return;
    }
    void loadStandaloneConsent();
    if (typeof window === "undefined") {
      return () => {
        sequenceRef.current += 1;
      };
    }
    const onChanged = () => void loadStandaloneConsent();
    window.addEventListener(CONSENT_STATE_CHANGED_EVENT, onChanged);
    return () => {
      sequenceRef.current += 1;
      window.removeEventListener(CONSENT_STATE_CHANGED_EVENT, onChanged);
    };
  }, [
    bundleId,
    ensureBundleLoaded,
    ensureConsentLoaded,
    loadStandaloneConsent,
    useOwnerEndpoint,
  ]);

  const sharedView = useMemo(
    () =>
      sharedLedger && !useOwnerEndpoint
        ? viewFromConsentEntries(
            sharedLedger.consent.entries,
            bundleId,
            senderIsViewer,
          )
        : null,
    [bundleId, senderIsViewer, sharedLedger, useOwnerEndpoint],
  );

  const view = useOwnerEndpoint
    ? ownerView
    : sharedLedger
      ? sharedView
      : standaloneView;
  const loading = useOwnerEndpoint
    ? ownerLoading
    : sharedLedger
      ? sharedLedger.consent.loading
      : standaloneLoading;
  const error =
    localError ??
    (!useOwnerEndpoint && sharedLedger ? sharedLedger.consent.error : null);

  const handleCancel = async () => {
    if (!vaultOwnerToken || !userId || busy) return;
    setBusy(true);
    setLocalError(null);
    try {
      await PersonProfileService.cancelInformationRequest({
        bundleId,
        vaultOwnerToken,
      });
      CacheSyncService.onConsentMutated(userId);
      sharedLedger?.consent.invalidateOwnerBundle(bundleId);
      dispatchConsentStateChanged({
        action: "cancel",
        bundleId,
        personRef: peerPersonRef ?? undefined,
      });
      if (!sharedLedger) {
        await loadOwnerBundle();
      }
    } catch {
      setLocalError("Could not cancel this request right now.");
    } finally {
      setBusy(false);
    }
  };

  const badge = view ? statusBadge(view.status) : null;
  const profileSharedHref = peerPersonRef
    ? `${buildPersonProfileRoute(peerPersonRef)}&section=shared`
    : `${ROUTES.CONSENTS}?tab=history`;
  const reviewHref = `${ROUTES.CONSENTS}?tab=requests`;

  return (
    <div
      data-testid={`dm-info-request-card-${bundleId}`}
      className="min-w-[220px] max-w-[320px] space-y-2 rounded-xl border border-border bg-card p-3 text-left text-foreground"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold tracking-tight text-muted-foreground">
          {senderIsViewer ? "Information request sent" : "Information request"}
        </span>
        {badge ? (
          <StatusPill tone={badge.tone}>{badge.label}</StatusPill>
        ) : loading ? (
          <span className="text-[11px] text-muted-foreground">Checking…</span>
        ) : null}
      </div>

      {view?.purpose ? (
        <p className="text-sm leading-snug text-foreground">{view.purpose}</p>
      ) : (
        <p className="text-sm leading-snug text-foreground">
          {senderIsViewer
            ? "You requested scoped information."
            : "Scoped information was requested."}
        </p>
      )}

      {view?.labels.length ? (
        <p className="text-xs text-muted-foreground">
          {view.labels.slice(0, 3).join(" · ")}
          {view.labels.length > 3 ? ` +${view.labels.length - 3} more` : ""}
        </p>
      ) : null}

      {view?.status === "cancelled" && view.cancelledAt ? (
        <p className="text-xs text-muted-foreground">
          Cancelled <time dateTime={view.cancelledAt}>
            {new Intl.DateTimeFormat(undefined, {
              year: "numeric", month: "short", day: "numeric",
              hour: "numeric", minute: "2-digit", timeZoneName: "short",
            }).format(new Date(view.cancelledAt))}
          </time>
        </p>
      ) : null}

      {senderIsViewer && !isVaultUnlocked && !view ? (
        <p className="text-xs text-muted-foreground">
          Unlock your vault to view live request details.
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        {view?.canReview ? (
          <Link
            href={reviewHref}
            className="inline-flex min-h-9 items-center rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground"
          >
            Review &amp; respond
          </Link>
        ) : view?.status === "granted" ? (
          <Link
            href={profileSharedHref}
            className="inline-flex min-h-9 items-center rounded-lg border border-border px-3 text-xs font-semibold text-foreground"
          >
            View shared access
          </Link>
        ) : !senderIsViewer && !view ? (
          <Link
            href={reviewHref}
            className="inline-flex min-h-9 items-center rounded-lg border border-border px-3 text-xs font-semibold text-foreground"
          >
            Open in Consent
          </Link>
        ) : null}

        {view?.canCancel ? (
          <Button
            type="button"
            variant="none"
            size="sm"
            disabled={busy}
            onClick={() => void handleCancel()}
            className="h-9 px-2.5 text-xs text-muted-foreground hover:text-destructive"
          >
            {busy ? "Cancelling…" : "Cancel request"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
