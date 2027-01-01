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
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useAuth } from "@/hooks/use-auth";
import { getAuthSessionGeneration, isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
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
import { Button } from "@hushh/morphy/ui/button";
import { StatusPill } from "@hushh/morphy/ui/surface-primitives";
import { parseRequestProgress } from "@/components/agent/consent/request-progress";
import { useDirectMessageSharedLedger } from "./direct-message-shared-ledger-context";

type ResolvedStatus =
  | "pending"
  | "granted"
  | "partially_granted"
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
  event: { label: string; at: string } | null;
  accessEndsAt: string | null;
};

function eventTime(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const millis = typeof value === "number" ? value : Date.parse(value);
  const date = new Date(millis);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function normalizedStatus(status: string): string {
  const value = String(status || "").toLowerCase();
  return ({ active: "granted", approved: "granted", declined: "denied", canceled: "cancelled" } as Record<string, string>)[value] ?? value;
}

function summarizeStatuses(statuses: string[], cancelled: boolean): ResolvedStatus {
  if (cancelled) return "cancelled";
  const normalized = statuses.map(normalizedStatus);
  if (!normalized.length || normalized.some(value =>
    !["pending", "granted", "partially_granted", "denied", "revoked", "cancelled", "expired"].includes(value))) return "mixed";
  const unique = new Set(normalized);
  if (unique.size === 1) {
    const only = normalized[0];
    if (only === "granted" || only === "approved" || only === "active") return "granted";
    if (only === "denied" || only === "declined") return "denied";
    if (only === "revoked") return "revoked";
    if (only === "cancelled" || only === "canceled") return "cancelled";
    if (only === "expired") return "expired";
    if (only === "pending" || only === "partially_granted") return only;
    return "mixed";
  }
  if (unique.has("pending")) return "pending";
  if (unique.has("granted") || unique.has("partially_granted")) return "partially_granted";
  if (unique.has("revoked")) return "revoked";
  if (unique.has("denied")) return "denied";
  if (unique.has("expired")) return "expired";
  return "mixed";
}

function statusBadge(status: ResolvedStatus): {
  label: string;
  tone: "neutral" | "ready" | "pending" | "live";
} {
  switch (status) {
    case "granted":
      return { label: "Shared", tone: "ready" };
    case "partially_granted":
      return { label: "Partly shared", tone: "ready" };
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
      return { label: "Unavailable", tone: "neutral" };
  }
}

function viewFromOwnerBundle(bundle: InformationRequestBundle): LiveInfoRequestView {
  const progress = parseRequestProgress(bundle.progress);
  const status = summarizeStatuses(
    bundle.items.map((item) => item.status),
    bundle.cancelled,
  );
  const currentProgress = progress?.outcome === status ? progress : null;
  const event = currentProgress ? {
    pending: { label: "Requested", at: currentProgress.requestedAt },
    granted: { label: "Decided", at: currentProgress.decidedAt },
    partially_granted: { label: "Decided", at: currentProgress.decidedAt },
    denied: { label: "Decided", at: currentProgress.decidedAt },
    revoked: { label: "Access ended", at: currentProgress.endedAt },
    cancelled: { label: "Cancelled", at: currentProgress.cancelledAt },
    expired: { label: "Access ended", at: currentProgress.endedAt },
    mixed: null,
  }[status] : null;
  const at = eventTime(event?.at);
  return {
    purpose: bundle.purpose || null,
    labels: bundle.items.map((item) => item.label).filter(Boolean),
    status,
    canCancel: status === "pending" && !bundle.cancelled,
    canReview: false,
    event: event && at ? { label: event.label, at } : null,
    accessEndsAt: status === "granted" || status === "partially_granted"
      ? eventTime(currentProgress?.accessEndsAt) : null,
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
  // Incoming and history are independent reads. A grouped field has no version
  // timestamp: disagreement cannot prove a current grant or a pending decision.
  const projections = new Map<string, string>();
  const currentEntries = new Map<string, ConsentCenterEntry>();
  const rememberEntry = (entry: ConsentCenterEntry) => {
    const key = entry.request_id ?? entry.id;
    const previous = currentEntries.get(key);
    const stamp = Date.parse(eventTime(entry.issued_at) ?? "") || 0;
    const previousStamp = Date.parse(eventTime(previous?.issued_at) ?? "") || 0;
    if (!previous || stamp > previousStamp) currentEntries.set(key, entry);
    else if (stamp === previousStamp && normalizedStatus(previous.status) !== normalizedStatus(entry.status)) {
      currentEntries.set(key, { ...entry, status: "unavailable" });
    }
  };
  for (const entry of matched) {
    if (entry.bundle_items?.length) {
      for (const item of entry.bundle_items) {
        const status = normalizedStatus(item.status);
        const previous = projections.get(item.request_id);
        projections.set(item.request_id, previous && previous !== status ? "unavailable" : status);
        if (item.entry) rememberEntry(item.entry);
      }
      if (entry.request_id && entry.action) rememberEntry(entry);
    } else rememberEntry(entry);
  }
  const fields = new Map(projections);
  for (const [id, entry] of currentEntries) {
    const value = normalizedStatus(entry.status);
    const projection = fields.get(id);
    fields.set(id, projection && projection !== value ? "unavailable" : value);
  }
  const status = matched.some(entry => entry.bundle_items?.length && entry.bundle_complete === false)
    ? "mixed" : summarizeStatuses(Array.from(fields.values()), false);
  const current = Array.from(currentEntries).flatMap(([id, entry]) =>
    fields.get(id) === normalizedStatus(entry.status) ? [entry] : []);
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
  const actions: Record<string, string> = {
    pending: "REQUESTED", granted: "CONSENT_GRANTED", partially_granted: "CONSENT_GRANTED",
    denied: "CONSENT_DENIED", revoked: "REVOKED", cancelled: "CANCELLED", expired: "TIMEOUT",
  };
  const times = current.filter(entry => String(entry.action).toUpperCase() === actions[status])
    .map(entry => eventTime(entry.issued_at)).filter((stamp): stamp is string => stamp !== null)
    .sort((left, right) => Date.parse(right) - Date.parse(left));
  const ends = current.filter(entry => String(entry.action).toUpperCase() === "CONSENT_GRANTED" &&
    normalizedStatus(entry.status) === "granted")
    .map(entry => eventTime(entry.expires_at)).filter((stamp): stamp is string => stamp !== null)
    .sort((left, right) => Date.parse(right) - Date.parse(left));
  const eventLabel = { pending: "Requested", granted: "Shared", partially_granted: "Shared",
    denied: "Declined", revoked: "Revoked", cancelled: "Cancelled", expired: "Expired", mixed: "" }[status];
  return {
    purpose: matched[0]?.reason ?? null,
    labels: Array.from(new Set(labels)),
    status,
    canCancel: false,
    canReview: !senderIsViewer && status === "pending",
    event: times[0] ? { label: eventLabel, at: times[0] } : null,
    accessEndsAt: status === "granted" || status === "partially_granted" ? ends[0] ?? null : null,
  };
}

export function DirectMessageInfoRequestCard({
  bundleId,
  senderIsViewer,
  peerPersonRef,
  onRequestAnother,
  onSearchTextChange,
}: {
  bundleId: string;
  senderIsViewer: boolean;
  peerPersonRef?: string | null;
  onRequestAnother?: () => void;
  onSearchTextChange?: (text: string | null) => void;
}) {
  const { user, userId } = useAuth();
  const vault = useContext(VaultContext);
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;
  const isVaultUnlocked = Boolean(vault?.isVaultUnlocked);
  const sharedLedger = useDirectMessageSharedLedger();

  const authGeneration = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null);
  const vaultEpoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const scope = useMemo(() => ({ user, userId, bundleId, senderIsViewer, vaultOwnerToken,
    isVaultUnlocked, authGeneration, vaultEpoch }),
  [user, userId, bundleId, senderIsViewer, vaultOwnerToken, isVaultUnlocked, authGeneration, vaultEpoch]);
  const scopeRef = useRef(scope); scopeRef.current = scope;
  const [read, setRead] = useState<{
    scope: typeof scope; view: LiveInfoRequestView | null; loading: boolean; error: string | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const sequenceRef = useRef(0);
  const ownerBundle = sharedLedger?.consent.getOwnerBundle;
  const invalidateOwnerBundle = sharedLedger?.consent.invalidateOwnerBundle;
  const ownerReadScopeRef = useRef(scope);
  const hasSharedLedger = Boolean(sharedLedger);
  const useOwnerEndpoint = Boolean(senderIsViewer && vaultOwnerToken && isVaultUnlocked);

  const isCurrentScope = useCallback(() => {
    const owner = snapshotValidatedAuthSessionOwner();
    return Boolean(userId && authGeneration !== null
      && owner?.userId === userId && owner.generation === authGeneration
      && isValidatedAuthSessionOwnerCurrent(owner)
      && scopeRef.current === scope && getAuthSessionGeneration() === authGeneration
      && snapshotVaultSessionEpoch() === vaultEpoch);
  }, [scope, userId, authGeneration, vaultEpoch]);

  const loadOwnerBundle = useCallback(async () => {
    if (!useOwnerEndpoint || !vaultOwnerToken || !isCurrentScope()) return;
    if (ownerReadScopeRef.current !== scope) {
      ownerReadScopeRef.current = scope;
      invalidateOwnerBundle?.(bundleId);
    }
    const seq = ++sequenceRef.current;
    setRead((previous) => ({ scope, view: previous?.scope === scope ? previous.view : null,
      loading: true, error: null }));
    setLocalError(null);
    try {
      const bundle = ownerBundle
        ? await ownerBundle(bundleId)
        : await PersonProfileService.getInformationRequest({ bundleId, vaultOwnerToken });
      if (seq !== sequenceRef.current || !isCurrentScope()) return;
      setRead({ scope, view: bundle ? viewFromOwnerBundle(bundle) : null, loading: false, error: null });
    } catch {
      if (seq === sequenceRef.current && isCurrentScope()) {
        setRead({ scope, view: null, loading: false, error: "Live status is temporarily unavailable." });
      }
    }
  }, [bundleId, invalidateOwnerBundle, isCurrentScope, ownerBundle, scope, useOwnerEndpoint, vaultOwnerToken]);

  const loadStandaloneConsent = useCallback(async (force = false) => {
    if (hasSharedLedger || useOwnerEndpoint || !user || !userId || !isCurrentScope()) return;
    const seq = ++sequenceRef.current;
    setRead((previous) => ({ scope, view: previous?.scope === scope ? previous.view : null,
      loading: true, error: null }));
    setLocalError(null);
    try {
      const idToken = await user.getIdToken();
      if (seq !== sequenceRef.current || !isCurrentScope()) return;
      const [incoming, history] = await Promise.all([
        ConsentCenterService.getCenter({ idToken, userId, actor: "investor", view: "incoming", force }).catch(() => null),
        ConsentCenterService.getCenter({ idToken, userId, actor: "investor", view: "history", force }).catch(() => null),
      ]);
      if (seq !== sequenceRef.current || !isCurrentScope()) return;
      const allEntries = [
        ...(incoming?.incoming_requests ?? []),
        ...(incoming?.active_grants ?? []),
        ...(history?.history ?? []),
      ];
      setRead({ scope, view: viewFromConsentEntries(allEntries, bundleId, senderIsViewer), loading: false,
        error: !incoming && !history ? "Live status is temporarily unavailable." : null });
    } catch {
      if (seq === sequenceRef.current && isCurrentScope()) {
        setRead({ scope, view: null, loading: false, error: "Live status is temporarily unavailable." });
      }
    }
  }, [bundleId, hasSharedLedger, isCurrentScope, scope, senderIsViewer, useOwnerEndpoint, user, userId]);

  // Owner-sent card: fetch owner bundle once per shared revision.
  const sharedConsentRevision = sharedLedger?.consent.revision ?? 0;
  useEffect(() => {
    if (!useOwnerEndpoint) {
      return;
    }
    void loadOwnerBundle();
    if (hasSharedLedger || typeof window === "undefined") {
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
  }, [loadOwnerBundle, sharedConsentRevision, hasSharedLedger, useOwnerEndpoint]);

  // Recipient / locked requester card: trigger shared cached Consent Center load.
  const ensureBundleLoaded = sharedLedger?.consent.ensureBundleLoaded;
  const ensureConsentLoaded = sharedLedger?.consent.ensureLoaded;
  useEffect(() => {
    if (useOwnerEndpoint || !isCurrentScope()) return;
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
    isCurrentScope,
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

  const admitted = isCurrentScope();
  const currentRead = admitted && read?.scope === scope ? read : null;
  const view = !admitted ? null : useOwnerEndpoint ? currentRead?.view ?? null : sharedLedger ? sharedView : currentRead?.view ?? null;
  const loading = admitted && (useOwnerEndpoint || !sharedLedger ? Boolean(currentRead?.loading) : sharedLedger.consent.loading);
  const readError = !admitted ? null : useOwnerEndpoint || !sharedLedger ? currentRead?.error : sharedLedger.consent.error;
  const error = admitted ? localError ?? readError : null;
  const locked = senderIsViewer && !isVaultUnlocked && !view;
  const settled = admitted && (useOwnerEndpoint || !sharedLedger
    ? Boolean(currentRead && !currentRead.loading)
    : sharedLedger.consent.loaded || Boolean(sharedLedger.consent.error));
  const unavailable = !locked && !view && !loading && settled;
  const [retrying, setRetrying] = useState(false);
  const retryRef = useRef(false);
  const cancelScope = useRef<typeof scope | null>(null);
  useEffect(() => {
    setLocalError(null); setBusy(false); setRetrying(false);
    retryRef.current = false; cancelScope.current = null;
  }, [scope]);
  const retry = async () => {
    if (retryRef.current || loading || locked || (!useOwnerEndpoint && !user) || !userId || !isCurrentScope()) return;
    retryRef.current = true;
    setRetrying(true);
    setLocalError(null);
    try {
      if (useOwnerEndpoint) {
        sharedLedger?.consent.invalidateOwnerBundle(bundleId);
        await loadOwnerBundle();
      } else if (sharedLedger) {
        await sharedLedger.consent.refresh();
      } else {
        await loadStandaloneConsent(true);
      }
    } catch {
      if (isCurrentScope()) setLocalError("Live status is temporarily unavailable.");
    } finally {
      if (isCurrentScope()) { retryRef.current = false; setRetrying(false); }
    }
  };

  const handleCancel = async () => {
    if (!vaultOwnerToken || !userId || !view?.canCancel ||
      cancelScope.current === scope || !isCurrentScope()) return;
    cancelScope.current = scope;
    setBusy(true);
    setLocalError(null);
    try {
      await PersonProfileService.cancelInformationRequest({
        bundleId,
        vaultOwnerToken,
      });
      if (!isCurrentScope()) return;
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
      if (isCurrentScope()) setLocalError("Could not cancel this request right now.");
    } finally {
      if (isCurrentScope()) { cancelScope.current = null; setBusy(false); }
    }
  };

  const badge = view ? statusBadge(view.status) : null;
  const searchableInfoText = view
    ? [view.purpose, ...view.labels].filter(Boolean).join(" ").trim() || null
    : null;
  useEffect(() => {
    if (!onSearchTextChange) return;
    onSearchTextChange(searchableInfoText);
    return () => {
      onSearchTextChange(null);
    };
  }, [onSearchTextChange, searchableInfoText]);
  const profileSharedHref = peerPersonRef
    ? `${buildPersonProfileRoute(peerPersonRef)}&section=shared`
    : `${ROUTES.CONSENTS}?tab=history`;
  const reviewHref = `${ROUTES.CONSENTS}?tab=requests`;

  return (
    <div
      data-testid={`dm-info-request-card-${bundleId}`}
      className="w-full max-w-[320px] min-w-0 space-y-2 rounded-[20px] border border-[#e4e6ec] bg-[#f5f6f9] p-4 text-left text-[color:var(--chat-text,var(--foreground))] dark:border-[color:var(--chat-line,var(--border))] dark:bg-[color:var(--chat-surface,var(--card))]"
    >
      <div className="flex items-center justify-between gap-2.5">
        <span className="text-[13px] font-semibold tracking-tight text-muted-foreground">
          {senderIsViewer ? "Information request sent" : "Information request"}
        </span>
        {badge ? (
          <StatusPill tone={badge.tone}>{badge.label}</StatusPill>
        ) : loading ? (
          <span role="status" className="text-[length:var(--one-type-caption-size,12px)] text-muted-foreground">Checking</span>
        ) : null}
      </div>

      {view?.purpose ? (
        <p className="text-[16px] font-semibold leading-[1.35] break-words text-foreground">{view.purpose}</p>
      ) : (
        <p className="text-[16px] font-semibold leading-[1.35] break-words text-foreground">
          {senderIsViewer
            ? "You sent an information request."
            : "Information was requested."}
        </p>
      )}

      {view?.labels.length ? (
        <p className="text-[13px] leading-[1.45] text-muted-foreground">
          {view.labels.slice(0, 3).join(" · ")}
          {view.labels.length > 3 ? ` +${view.labels.length - 3} more` : ""}
        </p>
      ) : null}

      {view?.event ? (
        <p className="text-[13px] leading-[1.45] text-muted-foreground">
          {view.event.label} <time dateTime={view.event.at}>
            {new Intl.DateTimeFormat(undefined, {
              year: "numeric", month: "short", day: "numeric",
              hour: "numeric", minute: "2-digit", timeZoneName: "short",
            }).format(new Date(view.event.at))}
          </time>
        </p>
      ) : null}

      {view?.accessEndsAt ? (
        <p className="text-[13px] leading-[1.45] text-muted-foreground">
          Access ends <time dateTime={view.accessEndsAt}>
            {new Intl.DateTimeFormat(undefined, {
              year: "numeric", month: "short", day: "numeric",
              hour: "numeric", minute: "2-digit", timeZoneName: "short",
            }).format(new Date(view.accessEndsAt))}
          </time>
        </p>
      ) : null}

      {senderIsViewer && !isVaultUnlocked && !view ? (
        <p className="text-[13px] leading-[1.45] text-muted-foreground">
          Unlock to see the latest request details.
        </p>
      ) : null}

      {unavailable && !error ? (
        <p role="status" className="text-[13px] leading-[1.45] text-muted-foreground">Live status is unavailable here.</p>
      ) : null}

      {!locked && error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {admitted ? (
      <div className="flex flex-wrap items-center gap-[9px] pt-2">
        {senderIsViewer && isVaultUnlocked && onRequestAnother && view &&
          ["cancelled", "denied", "expired", "revoked"].includes(view.status) ? (
          <Button type="button" variant="none" size="sm" disabled={busy}
            onClick={() => { if (isCurrentScope() && !busy) onRequestAnother(); }}
            className="min-h-[44px] flex-auto rounded-full border border-transparent bg-[linear-gradient(180deg,#0062d6,#0058c4_58%,#004eb0)] px-4 py-2 text-center text-[14px] font-semibold text-white hover:text-white [@media(hover:hover)_and_(pointer:fine)]:hover:text-white shadow-[0_8px_20px_rgba(0,98,214,0.28)] whitespace-normal">
            Request another
          </Button>
        ) : null}
        {!locked && (useOwnerEndpoint || user) && userId && (unavailable || view?.status === "mixed" || readError || retrying) ? (
          <Button type="button" variant="none" size="sm" disabled={loading || retrying}
            onClick={() => void retry()}
            className="min-h-[44px] flex-auto rounded-full bg-[#e8eaef] px-4 py-2 text-center text-[14px] font-semibold text-foreground whitespace-normal dark:bg-[color:var(--chat-surface-2,var(--muted))]">
            {loading || retrying ? <span role="status">Retrying</span> : "Try again"}
          </Button>
        ) : null}
        {view?.canReview ? (
          <Link
            href={reviewHref}
            className="inline-flex min-h-[44px] flex-auto items-center justify-center rounded-full border border-transparent bg-[linear-gradient(180deg,#0062d6,#0058c4_58%,#004eb0)] px-4 py-2 text-center text-[14px] font-semibold text-white shadow-[0_8px_20px_rgba(0,98,214,0.28)] whitespace-normal"
          >
            Review &amp; respond
          </Link>
        ) : view?.status === "granted" || view?.status === "partially_granted" ? (
          <Link
            href={profileSharedHref}
            className="inline-flex min-h-[44px] flex-auto items-center justify-center rounded-full border border-transparent bg-[linear-gradient(180deg,#0062d6,#0058c4_58%,#004eb0)] px-4 py-2 text-center text-[14px] font-semibold text-white shadow-[0_8px_20px_rgba(0,98,214,0.28)] whitespace-normal"
          >
            View shared access
          </Link>
        ) : !senderIsViewer && !view ? (
          <Link
            href={reviewHref}
            className="inline-flex min-h-[44px] flex-auto items-center justify-center rounded-full border border-transparent bg-[linear-gradient(180deg,#0062d6,#0058c4_58%,#004eb0)] px-4 py-2 text-center text-[14px] font-semibold text-white shadow-[0_8px_20px_rgba(0,98,214,0.28)] whitespace-normal"
          >
            View request
          </Link>
        ) : null}

        {view?.canCancel ? (
          <Button
            type="button"
            variant="none"
            size="sm"
            disabled={busy}
            onClick={() => void handleCancel()}
            className="min-h-[44px] flex-auto rounded-full bg-[#e8eaef] px-4 py-2 text-center text-[14px] font-semibold text-foreground hover:text-destructive whitespace-normal dark:bg-[color:var(--chat-surface-2,var(--muted))]"
          >
            {busy ? <span role="status">Cancelling</span> : "Cancel request"}
          </Button>
        ) : null}
      </div>
      ) : null}
    </div>
  );
}
