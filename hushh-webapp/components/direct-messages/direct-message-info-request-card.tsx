"use client";
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * Live in-thread card for `[info-request:<bundleId>]` (#10600 Phase 1).
 *
 * The message stores only the opaque bundle ID. This card resolves live
 * authorization state from the authoritative Information Request / Consent
 * Center owner so approvals, declines, cancellations, and revocations reflect
 * immediately everywhere without duplicating shared data.
 */

import Link from "next/link";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import { VaultContext } from "@/lib/vault/vault-context";
import {
  PersonProfileService,
  type InformationRequestBundle,
} from "@/lib/services/person-profile-service";
import { ConsentCenterService } from "@/lib/services/consent-center-service";
import {
  CONSENT_STATE_CHANGED_EVENT,
  dispatchConsentStateChanged,
} from "@/lib/consent/consent-events";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { buildPersonProfileRoute, ROUTES } from "@/lib/navigation/routes";
import { Button } from "@/lib/morphy-ux/button";
import { StatusPill } from "@/lib/morphy-ux/ui/surface-primitives";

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
};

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
  const [view, setView] = useState<LiveInfoRequestView | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sequenceRef = useRef(0);

  const load = useCallback(async () => {
    if (!user || !userId) return;
    const seq = ++sequenceRef.current;
    setLoading(true);
    setError(null);
    try {
      if (senderIsViewer && vaultOwnerToken) {
        const bundle: InformationRequestBundle =
          await PersonProfileService.getInformationRequest({
            bundleId,
            vaultOwnerToken,
          });
        if (seq !== sequenceRef.current) return;
        const status = summarizeStatuses(
          bundle.items.map((item) => item.status),
          bundle.cancelled,
        );
        setView({
          purpose: bundle.purpose || null,
          labels: bundle.items.map((item) => item.label).filter(Boolean),
          status,
          canCancel: status === "pending" && !bundle.cancelled,
          canReview: false,
        });
        return;
      }

      // Recipient (or locked requester): check authoritative Consent Center state.
      const idToken = await user.getIdToken();
      if (seq !== sequenceRef.current) return;
      const [incoming, history] = await Promise.all([
        ConsentCenterService.getCenter({
          idToken,
          userId,
          actor: "investor",
          view: "incoming",
          force: true,
        }).catch(() => null),
        ConsentCenterService.getCenter({
          idToken,
          userId,
          actor: "investor",
          view: "history",
          force: true,
        }).catch(() => null),
      ]);
      if (seq !== sequenceRef.current) return;

      const allEntries = [
        ...(incoming?.incoming_requests ?? []),
        ...(incoming?.active_grants ?? []),
        ...(history?.history ?? []),
      ].filter(
        (entry) =>
          entry.bundle_id === bundleId || entry.request_id === bundleId,
      );

      if (allEntries.length > 0) {
        const statuses = allEntries.map((entry) => entry.status);
        const status = summarizeStatuses(statuses, false);
        const labels = allEntries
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
        setView({
          purpose: allEntries[0]?.reason ?? null,
          labels: Array.from(new Set(labels)),
          status,
          canCancel: false,
          canReview: !senderIsViewer && status === "pending",
        });
        return;
      }

      setView(null);
    } catch {
      if (seq === sequenceRef.current) {
        setError("Live status is temporarily unavailable.");
      }
    } finally {
      if (seq === sequenceRef.current) setLoading(false);
    }
  }, [bundleId, senderIsViewer, user, userId, vaultOwnerToken]);

  useEffect(() => {
    void load();
    if (typeof window === "undefined") return;
    const onChanged = () => void load();
    window.addEventListener(CONSENT_STATE_CHANGED_EVENT, onChanged);
    window.addEventListener("focus", onChanged);
    return () => {
      sequenceRef.current += 1;
      window.removeEventListener(CONSENT_STATE_CHANGED_EVENT, onChanged);
      window.removeEventListener("focus", onChanged);
    };
  }, [load]);

  const handleCancel = async () => {
    if (!vaultOwnerToken || !userId || busy) return;
    setBusy(true);
    setError(null);
    try {
      await PersonProfileService.cancelInformationRequest({
        bundleId,
        vaultOwnerToken,
      });
      CacheSyncService.onConsentMutated(userId);
      dispatchConsentStateChanged({
        action: "cancel",
        bundleId,
        personRef: peerPersonRef ?? undefined,
      });
      await load();
    } catch {
      setError("Could not cancel this request right now.");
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
