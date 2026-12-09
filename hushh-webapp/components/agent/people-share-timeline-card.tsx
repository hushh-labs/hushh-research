"use client";
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * Main `One` Chat timeline bridge for People Messaging requests & shares
 * (#10600 Phase 1).
 *
 * Strictly a read-only derived projection from authoritative hub ledgers
 * (Consent Center + One Location). Never wakes a personal MicroVM passively,
 * never duplicates authorization state, and never ingests ordinary DM text.
 */

import Link from "next/link";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { AuthService } from "@/lib/services/auth-service";
import { useAuth } from "@/hooks/use-auth";
import { VaultContext } from "@/lib/vault/vault-context";
import { ConsentCenterService } from "@/lib/services/consent-center-service";
import { OneLocationService } from "@/lib/one-location/service";
import { CONSENT_STATE_CHANGED_EVENT } from "@/lib/consent/consent-events";
import { FEED_STATE_CHANGED_EVENT } from "@/lib/feed/feed-events";
import {
  projectConsentEntriesToPeopleTimeline,
  projectLocationGrantsToPeopleTimeline,
  type PeopleShareTimelineItem,
  type PeopleShareTimelineStatus,
} from "@/lib/agent/people-share-timeline";
import { StatusPill } from "@/lib/morphy-ux/ui/surface-primitives";

function pillTone(
  status: PeopleShareTimelineStatus,
): "neutral" | "ready" | "pending" | "live" {
  switch (status) {
    case "active":
      return "live";
    case "granted":
      return "ready";
    case "pending":
      return "pending";
    default:
      return "neutral";
  }
}

function statusLabel(status: PeopleShareTimelineStatus): string {
  switch (status) {
    case "active":
      return "Active";
    case "granted":
      return "Shared";
    case "pending":
      return "Pending";
    case "revoked":
      return "Revoked";
    case "declined":
      return "Declined";
    case "cancelled":
      return "Cancelled";
    case "expired":
      return "Expired";
  }
}

function formatShortTime(iso: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ms));
}

/**
 * Read-only derived projection of People share & request events for Main Chat.
 * Zero passive agent wake-ups: queries only Hub authorization ledgers.
 */
export function usePeopleShareTimeline(enabled: boolean): PeopleShareTimelineItem[] {
  const { userId } = useAuth();
  const vault = useContext(VaultContext);
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;
  const isVaultUnlocked = Boolean(vault?.isVaultUnlocked);
  const [items, setItems] = useState<PeopleShareTimelineItem[]>([]);
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    if (!enabled || !userId) {
      setItems([]);
      return;
    }
    const seq = ++seqRef.current;
    try {
      const idToken = await AuthService.getIdToken();
      if (!idToken || seq !== seqRef.current) return;

      const [outgoing, incoming, locationState] = await Promise.all([
        ConsentCenterService.listOutgoingRequests(idToken).catch(() => ({
          items: [],
        })),
        ConsentCenterService.getCenter({
          idToken,
          userId,
          actor: "investor",
          view: "incoming",
        }).catch(() => null),
        vaultOwnerToken && isVaultUnlocked
          ? OneLocationService.getState(vaultOwnerToken).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (seq !== seqRef.current) return;

      const projected: PeopleShareTimelineItem[] = [
        ...projectConsentEntriesToPeopleTimeline(outgoing.items, "outgoing", {
          limit: 8,
        }),
        ...projectConsentEntriesToPeopleTimeline(
          [
            ...(incoming?.incoming_requests ?? []),
            ...(incoming?.active_grants ?? []),
            ...(incoming?.history ?? []),
          ],
          "incoming",
          { limit: 8 },
        ),
        ...(locationState
          ? [
              ...projectLocationGrantsToPeopleTimeline(
                locationState.ownerGrants,
                "outgoing",
                { limit: 5 },
              ),
              ...projectLocationGrantsToPeopleTimeline(
                locationState.receivedGrants,
                "incoming",
                { limit: 5 },
              ),
            ]
          : []),
      ];

      setItems(projected);
    } catch {
      // Quietly stand down on transient offline loads; never surface noise in Main Chat.
    }
  }, [enabled, isVaultUnlocked, userId, vaultOwnerToken]);

  useEffect(() => {
    void load();
    if (!enabled || typeof window === "undefined") return;
    const onChanged = () => void load();
    window.addEventListener(CONSENT_STATE_CHANGED_EVENT, onChanged);
    window.addEventListener(FEED_STATE_CHANGED_EVENT, onChanged);
    window.addEventListener("focus", onChanged);
    return () => {
      seqRef.current += 1;
      window.removeEventListener(CONSENT_STATE_CHANGED_EVENT, onChanged);
      window.removeEventListener(FEED_STATE_CHANGED_EVENT, onChanged);
      window.removeEventListener("focus", onChanged);
    };
  }, [enabled, load]);

  return items;
}

export function PeopleShareTimelineCard({
  item,
}: {
  item: PeopleShareTimelineItem;
}) {
  const timeText = formatShortTime(item.createdAt);

  return (
    <article
      data-testid={`people-share-timeline-card-${item.resourceId}`}
      aria-label={item.title}
      className="my-2 rounded-2xl border border-border/70 bg-card/80 px-4 py-3 text-left shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-medium text-muted-foreground">
            People {item.kind === "location_share" ? "Location" : "Share"}
            {timeText ? ` · ${timeText}` : ""}
          </p>
          <h3 className="text-sm font-semibold text-foreground">{item.title}</h3>
        </div>
        <StatusPill tone={pillTone(item.status)}>
          {statusLabel(item.status)}
        </StatusPill>
      </div>

      {item.summary ? (
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {item.summary}
        </p>
      ) : null}

      <div className="mt-2.5 flex flex-wrap items-center gap-3 text-xs font-medium">
        <Link
          href={item.primaryHref}
          className="text-primary underline-offset-4 hover:underline"
        >
          {item.status === "pending" && item.direction === "incoming"
            ? "Review & respond"
            : item.kind === "location_share"
              ? "Open Location"
              : "View status"}
        </Link>
        <Link
          href={item.peopleHref}
          className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          Open in People
        </Link>
      </div>
    </article>
  );
}
