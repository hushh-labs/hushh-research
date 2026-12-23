"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import type { MainLocationContinuation, MainLocationProposal } from "@/lib/agent/main-chat-location";
import { ROUTES } from "@/lib/navigation/routes";
import { readLastKnownFix } from "@/lib/one-location/location-grant-memory";
import { isOneLocationNearbyCheckInAvailable } from "@/lib/one-location/nearby-check-in-availability";
import { OneLocationService } from "@/lib/one-location/service";
import type {
  OneLocationNearbyPlaceSuggestion,
  PlainLocationPoint,
} from "@/lib/one-location/types";
import { LocationChatActionCard } from "./location-chat-action-card";
import { LocationChatSend } from "./location-chat-send";
import {
  captureChatLocation,
  chatLocationPermissionIssue,
  LocationChatPermissionRecovery,
  type ChatLocationPermissionIssue,
} from "./location-chat-permission";
import {
  locationReviewDecision,
  type LocationConversationReply,
} from "@/lib/agent/main-chat-location-conversation";
import {
  markLocationProposalSettled,
  readLocationProposalSettlement,
} from "@/lib/agent/location-chat-cache-store";

const CHECK_IN_PLACE_STOP_WORDS = new Set([
  "the", "at", "in", "near", "my", "our", "a", "an", "of", "to", "on",
  "road", "rd", "street", "st", "lane", "ln", "ave", "avenue", "sector", "block",
  "hotel", "cafe", "coffee", "restaurant", "mall", "airport", "station", "office",
  "home", "work", "gym", "park", "hospital", "center", "centre", "club", "plaza",
  "building", "tower", "square", "market", "store", "shop", "house", "place",
]);

const NEARBY_DURATION_OPTIONS = [30, 60, 120] as const;
const FALLBACK_FIX_MAX_AGE_MS = 10 * 60_000;

function significantPlaceTokens(raw: string): string[] {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 3 && !CHECK_IN_PLACE_STOP_WORDS.has(token));
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Verifies whether a user-typed check-in place name (e.g. "Taj Hotel") plausibly
 * aligns with the device's reverse-geocoded GPS address or a nearby venue label.
 * Generic labels like "Office" or "Home" return true unless compared against a
 * specific named venue list.
 */
export function checkInPlaceMatchesAddress(
  typedPlace: string,
  detectedAddress: string,
): boolean {
  const detectedNorm = detectedAddress.normalize("NFKC").toLowerCase();
  if (!detectedNorm.trim()) return true;
  const typedTokens = significantPlaceTokens(typedPlace);
  if (!typedTokens.length) return true;
  return typedTokens.some((token) => new RegExp(`\\b${escapeRegex(token)}\\b`, "i").test(detectedNorm));
}

function matchesNearbyPlace(requestedPlace: string, place: OneLocationNearbyPlaceSuggestion): boolean {
  const query = requestedPlace.normalize("NFKC").trim().toLowerCase();
  if (!query) return false;
  const haystack = [place.name, place.text, place.address]
    .filter(Boolean)
    .join(" ")
    .normalize("NFKC")
    .toLowerCase();
  if (!haystack) return false;
  if (haystack.includes(query)) return true;
  const tokens = significantPlaceTokens(requestedPlace);
  if (!tokens.length) return false;
  return tokens.every((token) => new RegExp(`\\b${escapeRegex(token)}\\b`, "i").test(haystack));
}

function normalizeVenueReply(raw: string): string {
  return raw
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/^(?:check\s*in\s+(?:at\s+|to\s+)?|at\s+)/, "")
    .replace(/[.!?]+$/, "")
    .replace(/\s+/g, " ");
}

/**
 * Strict venue-name matcher for conversational check-in replies.
 * Matches only against the venue's name/title (never `place.address`) and
 * requires either an exact normalized name match or a multi-character whole-word
 * match containing at least one non-stopword token, so short/casual chat replies
 * like "hi", "road", or "pune" never accidentally publish a public check-in.
 */
function matchesExplicitVenueReply(reply: string, place: OneLocationNearbyPlaceSuggestion): boolean {
  const candidate = normalizeVenueReply(reply);
  if (!candidate) return false;
  const venueLabels = [place.name, place.text]
    .map((label) => label?.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ") ?? "")
    .filter(Boolean);
  if (!venueLabels.length) return false;
  if (venueLabels.some((label) => label === candidate)) return true;
  if (candidate.length < 4) return false;
  const replyWords = candidate.replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
  const significant = significantPlaceTokens(candidate);
  if (!replyWords.length || !significant.length) return false;
  return venueLabels.some((label) =>
    replyWords.every((word) => new RegExp(`\\b${escapeRegex(word)}\\b`, "i").test(label)),
  );
}

function resolveNearbyDurationMinutes(durationHours?: number | null): 30 | 60 | 120 {
  if (typeof durationHours !== "number" || !Number.isFinite(durationHours) || durationHours <= 0) {
    return 60;
  }
  if (durationHours <= 0.5) return 30;
  if (durationHours > 1.5) return 120;
  return 60;
}

function normalizeNearbyDurationMinutes(minutes?: number | null, fallback: 30 | 60 | 120 = 60): 30 | 60 | 120 {
  if (minutes === 30 || minutes === 60 || minutes === 120) return minutes;
  return fallback;
}

function formatNearbyDurationLabel(minutes: 30 | 60 | 120): string {
  if (minutes === 30) return "30 minutes";
  if (minutes === 120) return "2 hours";
  return "1 hour";
}

function formatRemainingTime(expiresAt?: string | null): string | null {
  if (!expiresAt) return null;
  const expMs = Date.parse(expiresAt);
  if (!Number.isFinite(expMs)) return null;
  const mins = Math.max(1, Math.ceil((expMs - Date.now()) / 60_000));
  if (mins < 60) return `${mins} min left`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${hrs}h ${rem}m left` : `${hrs} ${hrs === 1 ? "hour" : "hours"} left`;
}

export function LocationChatCheckIn({
  proposal,
  ownerId,
  token,
  sendHost,
  onBack,
  onChanged,
  onFinished,
  onConversationText,
  onConversationReply,
}: {
  proposal: MainLocationProposal;
  ownerId: string;
  token: string;
  vaultKey?: string | null;
  capturePoint?: () => Promise<PlainLocationPoint>;
  sendHost?: HTMLElement | null;
  onBack: () => void;
  onChanged: () => void;
  onFinished?: (finished: boolean) => void;
  onContinuationChange?: (continuation: MainLocationContinuation | null) => void;
  renderPoint?: (point: PlainLocationPoint) => ReactNode;
  onConversationText?: (text: string) => void;
  onConversationReply?: (handler: LocationConversationReply | null) => void;
}) {
  if (proposal.action === "checkout_nearby") {
    return (
      <NearbyCheckout
        ownerId={ownerId}
        token={token}
        proposalId={proposal.id}
        autoExecute={proposal.autoExecute === true}
        sendHost={sendHost}
        onBack={onBack}
        onChanged={onChanged}
        onFinished={onFinished}
        onConversationText={onConversationText}
        onConversationReply={onConversationReply}
      />
    );
  }
  return (
    <NearbyReview
      ownerId={ownerId}
      token={token}
      proposalId={proposal.id}
      requestedPlace={proposal.checkInPlace}
      requestedDurationHours={proposal.durationHours}
      onBack={onBack}
      onChanged={onChanged}
      onFinished={onFinished}
      onConversationText={onConversationText}
      onConversationReply={onConversationReply}
    />
  );
}

function NearbyCheckout({
  ownerId,
  token,
  proposalId,
  autoExecute,
  sendHost,
  onBack,
  onChanged,
  onFinished,
  onConversationText,
  onConversationReply,
}: {
  ownerId: string;
  token: string;
  proposalId?: string;
  autoExecute?: boolean;
  sendHost?: HTMLElement | null;
  onBack: () => void;
  onChanged: () => void;
  onFinished?: (finished: boolean) => void;
  onConversationText?: (text: string) => void;
  onConversationReply?: (handler: LocationConversationReply | null) => void;
}) {
  const [phase, setPhase] = useState<
    "loading" | "active" | "none" | "error" | "checked-out" | "kept" | "switch-to-checkin"
  >("loading");
  const [placeLabel, setPlaceLabel] = useState<string>("Nearby venue");
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [hasNearbyLive, setHasNearbyLive] = useState(false);
  const [activeLegacyCheckInGrantIds, setActiveLegacyCheckInGrantIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [reloadSeq, setReloadSeq] = useState(0);
  const mountedRef = useRef(true);
  const autoExecutedRef = useRef(false);
  const onConversationTextRef = useRef(onConversationText);
  onConversationTextRef.current = onConversationText;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    setPhase("loading");
    setError(undefined);
    void (async () => {
      try {
        const [nearbySettled, stateSettled] = await Promise.allSettled([
          OneLocationService.getNearbyPresence({ vaultOwnerToken: token }),
          OneLocationService.getState(token),
        ]);
        if (!active) return;
        const nearbyRes = nearbySettled.status === "fulfilled" ? nearbySettled.value : null;
        const stateRes = stateSettled.status === "fulfilled" ? stateSettled.value : null;
        const presence = nearbyRes?.presence;
        const nowMs = Date.now();
        const isNearbyLive = Boolean(
          presence &&
            presence.status === "active" &&
            (!presence.expiresAt || Date.parse(presence.expiresAt) > nowMs),
        );
        const liveLegacyCheckIns = (stateRes?.ownerGrants ?? []).filter(
          (grant) =>
            grant.ownerUserId === ownerId &&
            grant.status === "active" &&
            grant.shareKind === "check_in" &&
            (!grant.expiresAt || Date.parse(grant.expiresAt) > nowMs),
        );
        if (!isNearbyLive && liveLegacyCheckIns.length === 0) {
          if (nearbySettled.status === "rejected") throw nearbySettled.reason;
          if (stateSettled.status === "rejected") throw stateSettled.reason;
        }
        setHasNearbyLive(isNearbyLive);
        setActiveLegacyCheckInGrantIds(liveLegacyCheckIns.map((grant) => grant.id));

        if (isNearbyLive || liveLegacyCheckIns.length > 0) {
          const resolvedPlaceLabel =
            isNearbyLive && presence
              ? presence.placeLabel?.trim() || "your current venue"
              : "your active check-in";
          setPlaceLabel(resolvedPlaceLabel);
          setExpiresAt(
            isNearbyLive && presence
              ? presence.expiresAt ?? null
              : liveLegacyCheckIns[0]?.expiresAt ?? null,
          );
          if (autoExecute && !autoExecutedRef.current) {
            autoExecutedRef.current = true;
            if (isNearbyLive) {
              await OneLocationService.checkoutNearby({ vaultOwnerToken: token });
            }
            for (const grant of liveLegacyCheckIns) {
              await OneLocationService.revokeGrant({ vaultOwnerToken: token, grantId: grant.id });
            }
            if (!active) return;
            const summary = isNearbyLive
              ? `Checked out of ${resolvedPlaceLabel}. Nobody can see your check-in now.`
              : "Check-in ended. Nobody can see your check-in now.";
            if (proposalId) {
              markLocationProposalSettled(ownerId, proposalId, { title: "Check-in ended", status: summary });
            }
            setPhase("checked-out");
            onChangedRef.current();
            onConversationTextRef.current?.(summary);
          } else if (isNearbyLive && presence) {
            setPhase("active");
            const rem = formatRemainingTime(presence.expiresAt);
            onConversationTextRef.current?.(
              `You’re currently checked in at ${resolvedPlaceLabel}${rem ? ` (${rem})` : ""}. Ending it stops your check-in right away.`,
            );
          } else {
            const firstGrant = liveLegacyCheckIns[0]!;
            setPhase("active");
            const rem = formatRemainingTime(firstGrant.expiresAt);
            onConversationTextRef.current?.(
              `You have an active check-in${rem ? ` (${rem})` : ""}. Ending it stops your check-in right away.`,
            );
          }
        } else {
          setPhase("none");
          onConversationTextRef.current?.("You’re not checked in anywhere right now.");
        }
      } catch (caught) {
        if (!active) return;
        const msg = caught instanceof Error ? caught.message : "Couldn’t check your active check-in status right now.";
        setError(msg);
        setPhase("error");
        onConversationTextRef.current?.(msg);
      }
    })();
    return () => {
      active = false;
    };
  }, [autoExecute, ownerId, proposalId, reloadSeq, token]);

  useEffect(() => {
    onFinished?.(phase === "none" || phase === "checked-out" || phase === "kept");
  }, [onFinished, phase]);

  async function executeCheckout() {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (hasNearbyLive) {
        await OneLocationService.checkoutNearby({ vaultOwnerToken: token });
      }
      for (const grantId of activeLegacyCheckInGrantIds) {
        await OneLocationService.revokeGrant({ vaultOwnerToken: token, grantId });
      }
      if (!mountedRef.current) return;
      setPhase("checked-out");
      onChanged();
      const summary = hasNearbyLive
        ? `Checked out of ${placeLabel}. Nobody can see your check-in now.`
        : "Check-in ended. Nobody can see your check-in now.";
      if (proposalId) {
        markLocationProposalSettled(ownerId, proposalId, { title: "Check-in ended", status: summary });
      }
      onConversationTextRef.current?.(summary);
    } catch (caught) {
      if (!mountedRef.current) return;
      const msg = caught instanceof Error ? caught.message : "Couldn’t check out right now. Try again.";
      setError(msg);
      onConversationTextRef.current?.(msg);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  function keepCheckIn() {
    setPhase("kept");
    onConversationTextRef.current?.(
      hasNearbyLive ? `Kept your check-in at ${placeLabel}.` : "Kept your check-in active.",
    );
  }

  useLayoutEffect(() => {
    if (!onConversationReply || (phase !== "active" && phase !== "error") || busy) return;
    const handle: LocationConversationReply = (text) => {
      const cleaned = text.trim().toLowerCase().replace(/[.!]+$/, "");
      const decision = locationReviewDecision(text);
      if (phase === "error") {
        if (decision === "confirm" || /^(?:retry|try again)$/.test(cleaned)) {
          setReloadSeq((seq) => seq + 1);
          return true;
        }
        if (decision === "cancel") {
          onBack();
          return true;
        }
        return false;
      }
      if (decision === "confirm" || /^(?:check ?out|checkout|end(?: it| check-?in)?|leave)$/.test(cleaned)) {
        void executeCheckout();
        return true;
      }
      if (decision === "cancel" || /^(?:keep|stay|keep check-?in)$/.test(cleaned)) {
        keepCheckIn();
        return true;
      }
      return false;
    };
    onConversationReply(handle);
    return () => onConversationReply(null);
  });

  if (phase === "switch-to-checkin") {
    return (
      <NearbyReview
        ownerId={ownerId}
        token={token}
        proposalId={proposalId}
        onBack={onBack}
        onChanged={onChanged}
        onFinished={onFinished}
        onConversationText={onConversationText}
        onConversationReply={onConversationReply}
      />
    );
  }

  if (onConversationText) {
    if (phase === "loading") {
      return (
        <p role="status" className="text-sm text-muted-foreground">
          Checking whether you’re checked in anywhere…
        </p>
      );
    }
    if (phase === "checked-out" || phase === "kept") {
      return null;
    }
    if (phase === "error") {
      return (
        <LocationChatSend
          host={sendHost}
          label="Try again"
          busy={busy}
          onSend={() => setReloadSeq((seq) => seq + 1)}
          onCancel={onBack}
        />
      );
    }
    if (phase === "none") {
      if (!isOneLocationNearbyCheckInAvailable()) return null;
      const cta = (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="min-h-11 rounded-full px-4"
            onClick={() => setPhase("switch-to-checkin")}
          >
            Check in nearby
          </Button>
        </div>
      );
      return sendHost ? createPortal(cta, sendHost) : cta;
    }
    return (
      <LocationChatSend
        host={sendHost}
        label={error ? "Try again" : "Check out now"}
        busy={busy}
        onSend={() => {
          void executeCheckout();
        }}
        onCancel={keepCheckIn}
      />
    );
  }

  if (phase === "loading") {
    return (
      <LocationChatActionCard
        model={{
          phase: "result",
          title: "Check out",
          status: "Checking whether you’re checked in anywhere…",
        }}
        busy
      />
    );
  }

  if (phase === "checked-out") {
    return (
      <LocationChatActionCard
        model={{
          phase: "result",
          title: hasNearbyLive ? "Checked out" : "Check-in ended",
          status: hasNearbyLive
            ? `Checked out of ${placeLabel}. Nobody can see your check-in now.`
            : "Check-in ended. Nobody can see your check-in now.",
        }}
      />
    );
  }

  if (phase === "kept") {
    return (
      <LocationChatActionCard
        model={{
          phase: "result",
          title: "Check-in kept",
          status: hasNearbyLive
            ? `You’re still checked in at ${placeLabel}.`
            : "Kept your check-in active.",
        }}
      />
    );
  }

  if (phase === "error") {
    return (
      <LocationChatActionCard
        model={{
          phase: "recovery",
          title: "Couldn’t check your check-in",
          error: error ?? "Couldn’t check your active check-in status right now.",
          actions: [
            { id: "retry", label: "Try again", variant: "primary" },
            { id: "cancel", label: "Close" },
          ],
        }}
        onRecover={(actionId) => {
          if (actionId === "retry") setReloadSeq((seq) => seq + 1);
          if (actionId === "cancel") onBack();
        }}
      />
    );
  }

  if (phase === "none") {
    return (
      <LocationChatActionCard
        model={{
          phase: "result",
          title: "Not checked in",
          status: "You’re not checked in anywhere right now.",
          actions: isOneLocationNearbyCheckInAvailable()
            ? [{ id: "check-in-now", label: "Check in nearby", variant: "secondary" }]
            : undefined,
        }}
        onRecover={(actionId) => {
          if (actionId === "check-in-now") setPhase("switch-to-checkin");
        }}
      />
    );
  }

  const remaining = formatRemainingTime(expiresAt);
  const reviewTitle = hasNearbyLive ? `Check out of ${placeLabel}` : "End active check-in";
  const reviewDescription = hasNearbyLive
    ? `You’re currently checked in at ${placeLabel}${remaining ? ` (${remaining})` : ""}. Ending it removes you from Check in nearby right away.`
    : `You have an active check-in${remaining ? ` (${remaining})` : ""}. Ending it stops your check-in right away.`;
  return (
    <LocationChatActionCard
      model={{
        phase: "review",
        title: reviewTitle,
        description: reviewDescription,
        confirmLabel: hasNearbyLive ? "Check out now" : "End check-in",
        dismissLabel: "Keep check-in",
        endAt: expiresAt,
        error,
      }}
      busy={busy}
      onDismiss={keepCheckIn}
      onConfirm={(_, event) => {
        if (!event.nativeEvent.isTrusted) return;
        void executeCheckout();
      }}
    />
  );
}

function NearbyReview({
  ownerId,
  token,
  proposalId,
  requestedPlace,
  requestedDurationHours,
  onBack,
  onChanged,
  onFinished,
  onConversationText,
  onConversationReply,
}: {
  ownerId: string;
  token: string;
  proposalId?: string;
  requestedPlace?: string | null;
  requestedDurationHours?: number | null;
  onBack: () => void;
  onChanged: () => void;
  onFinished?: (finished: boolean) => void;
  onConversationText?: (text: string) => void;
  onConversationReply?: (handler: LocationConversationReply | null) => void;
}) {
  const defaultDurationMinutes = resolveNearbyDurationMinutes(requestedDurationHours);
  const defaultDurationLabel = formatNearbyDurationLabel(defaultDurationMinutes);
  const normalizedRequestedPlace = requestedPlace?.trim() || null;
  const [restoredSettlement] = useState(() =>
    proposalId ? readLocationProposalSettlement(ownerId, proposalId) : null,
  );

  const [places, setPlaces] = useState<OneLocationNearbyPlaceSuggestion[]>([]);
  const [point, setPoint] = useState<PlainLocationPoint | null>(null);
  const [placeContextNotice, setPlaceContextNotice] = useState<string | null>(null);
  const [discovering, setDiscovering] = useState(!restoredSettlement);
  const [submitting, setSubmitting] = useState(false);
  const [checkedInName, setCheckedInName] = useState<string | null>(null);
  const [existingExpiresAt, setExistingExpiresAt] = useState<string | null>(null);
  const [switchingVenue, setSwitchingVenue] = useState(false);
  const [checkedOut, setCheckedOut] = useState(false);
  const [ending, setEnding] = useState(false);
  const [error, setError] = useState<string>();
  const [permissionIssue, setPermissionIssue] = useState<ChatLocationPermissionIssue>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const cardHostRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const onConversationTextRef = useRef(onConversationText);
  onConversationTextRef.current = onConversationText;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (restoredSettlement || !isOneLocationNearbyCheckInAvailable()) return;
    let active = true;
    setDiscovering(true);
    setError(undefined);
    setPermissionIssue(null);
    setPlaceContextNotice(null);
    void (async () => {
      try {
        // Kick off presence check and live GPS fix in parallel to eliminate sequential round-trip lag.
        const presencePromise =
          typeof OneLocationService.getNearbyPresence === "function"
            ? Promise.resolve(OneLocationService.getNearbyPresence({ vaultOwnerToken: token })).catch(() => null)
            : Promise.resolve(null);
        const locationPromise = captureChatLocation().then(
          (result) => ({ ok: true as const, point: result.point }),
          (caught) => ({ ok: false as const, error: caught }),
        );

        const existing = await presencePromise;
        if (!active) return;
        const livePresence = existing?.presence;
        if (
          !switchingVenue &&
          livePresence &&
          livePresence.status === "active" &&
          (!livePresence.expiresAt || Date.parse(livePresence.expiresAt) > Date.now())
        ) {
          setCheckedInName(livePresence.placeLabel?.trim() || "Nearby venue");
          setExistingExpiresAt(livePresence.expiresAt ?? null);
          setDiscovering(false);
          return;
        }

        const locationOutcome = await locationPromise;
        if (!active) return;

        let measured: PlainLocationPoint | null = null;
        if (locationOutcome.ok) {
          measured = locationOutcome.point;
        } else {
          const issue = chatLocationPermissionIssue(locationOutcome.error);
          // For transient signal timeouts/unavailable errors (never permission denial),
          // reuse a recent last-known fix if available so Check-In stays snappy.
          if (issue !== "denied" && issue !== "services-off" && issue !== "restricted" && issue !== "unsupported") {
            const cached = await readLastKnownFix({
              userId: ownerId,
              maxAgeMs: FALLBACK_FIX_MAX_AGE_MS,
            }).catch(() => null);
            if (!active) return;
            if (cached) {
              measured = cached;
            }
          }
          if (!measured) throw locationOutcome.error;
        }

        setPoint(measured);
        const nearby = await OneLocationService.nearbyPlaces({
          vaultOwnerToken: token,
          lat: measured.latitude,
          lng: measured.longitude,
          category: "all",
        });
        if (!active) return;

        let orderedPlaces = nearby;
        let matchedRequested = false;
        if (normalizedRequestedPlace) {
          const matched: OneLocationNearbyPlaceSuggestion[] = [];
          const others: OneLocationNearbyPlaceSuggestion[] = [];
          for (const place of nearby) {
            if (matchesNearbyPlace(normalizedRequestedPlace, place)) {
              matched.push(place);
            } else {
              others.push(place);
            }
          }
          matchedRequested = matched.length > 0;
          orderedPlaces = [...matched, ...others];
        }

        const topPlaces = orderedPlaces.slice(0, 6);
        setPlaces(topPlaces);

        if (normalizedRequestedPlace && !matchedRequested) {
          const geocoded =
            typeof OneLocationService.reverseGeocode === "function"
              ? await Promise.resolve(
                  OneLocationService.reverseGeocode({
                    vaultOwnerToken: token,
                    lat: measured.latitude,
                    lng: measured.longitude,
                  }),
                ).catch(() => null)
              : null;
          if (!active) return;
          const areaLabel =
            geocoded?.formattedAddress?.trim() ||
            geocoded?.name?.trim() ||
            topPlaces[0]?.address?.trim() ||
            topPlaces[0]?.name?.trim() ||
            "";
          const isRemoteSpecificPlace =
            significantPlaceTokens(normalizedRequestedPlace).length > 0 &&
            (!areaLabel || !checkInPlaceMatchesAddress(normalizedRequestedPlace, areaLabel));
          const notice = isRemoteSpecificPlace
            ? areaLabel
              ? `Your current location is near ${areaLabel}. “${normalizedRequestedPlace}” isn’t within 500 m of you. Choose a real nearby place below to check in here for ${defaultDurationLabel}.`
              : `“${normalizedRequestedPlace}” isn’t within 500 m of your current location. Choose a real nearby place below to check in here for ${defaultDurationLabel}.`
            : `Check-ins use real places within 500 m of your current location${areaLabel ? ` (${areaLabel})` : ""}. Choose a nearby place below to check in for ${defaultDurationLabel}.`;
          setPlaceContextNotice(notice);
          onConversationTextRef.current?.(notice);
        }
      } catch (caught) {
        if (!active) return;
        const issue = chatLocationPermissionIssue(caught);
        setPermissionIssue(issue);
        setError(
          issue === "denied"
            ? "Location permission was denied."
            : caught instanceof Error
              ? caught.message
              : "Couldn’t load nearby venues right now.",
        );
      } finally {
        if (active) setDiscovering(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [defaultDurationLabel, normalizedRequestedPlace, ownerId, reloadSeq, restoredSettlement, switchingVenue, token]);

  useEffect(() => {
    if (!places.length) return;
    const host = cardHostRef.current;
    if (!host || typeof host.scrollIntoView !== "function") return;
    const frame = window.requestAnimationFrame(() => {
      try {
        host.scrollIntoView({ block: "nearest", behavior: "smooth" });
      } catch {
        // Ignore non-browser environments.
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [places.length]);

  const submitVenueCheckIn = useCallback(
    async (venue: OneLocationNearbyPlaceSuggestion, chosenMinutes: 30 | 60 | 120) => {
      if (!point || !venue.placeId || submitting) return;
      setSubmitting(true);
      setError(undefined);
      try {
        await OneLocationService.checkInNearby({
          vaultOwnerToken: token,
          placeId: venue.placeId,
          point,
          durationMinutes: chosenMinutes,
          consentAccepted: true,
          allowConnectionRequests: false,
        });
        if (!mountedRef.current) return;
        const label = venue.name || venue.text;
        const expiresIso = new Date(Date.now() + chosenMinutes * 60_000).toISOString();
        const summary = `Checked in at ${label} for ${formatNearbyDurationLabel(chosenMinutes)}.`;
        if (proposalId) {
          markLocationProposalSettled(ownerId, proposalId, {
            title: "Checked in nearby",
            status: summary,
          });
        }
        setCheckedInName(label);
        setExistingExpiresAt(expiresIso);
        setSwitchingVenue(false);
        onChangedRef.current();
        onConversationTextRef.current?.(summary);
      } catch (caught) {
        if (!mountedRef.current) return;
        setError(caught instanceof Error ? caught.message : "Couldn’t complete nearby check-in.");
      } finally {
        if (mountedRef.current) setSubmitting(false);
      }
    },
    [ownerId, point, proposalId, submitting, token],
  );

  const endActiveCheckIn = useCallback(async () => {
    if (ending) return;
    setEnding(true);
    setError(undefined);
    try {
      await OneLocationService.checkoutNearby({ vaultOwnerToken: token });
      if (!mountedRef.current) return;
      setCheckedOut(true);
      if (proposalId) {
        markLocationProposalSettled(ownerId, proposalId, {
          title: "Check-in ended",
          status: "Check-in ended. Nobody can see it now.",
        });
      }
      onChangedRef.current();
      onConversationTextRef.current?.("Check-in ended. Nobody can see it now.");
    } catch (caught) {
      if (!mountedRef.current) return;
      setError(caught instanceof Error ? caught.message : "Couldn’t end your check-in right now.");
    } finally {
      if (mountedRef.current) setEnding(false);
    }
  }, [ending, ownerId, proposalId, token]);

  const nearbyAvailable = isOneLocationNearbyCheckInAvailable();

  useLayoutEffect(() => {
    if (!onConversationReply || !nearbyAvailable || checkedOut || restoredSettlement || submitting || ending) {
      return;
    }
    const handle: LocationConversationReply = (text) => {
      const cleaned = text.trim().toLowerCase().replace(/[.!?]+$/, "");
      const decision = locationReviewDecision(text);

      if (checkedInName && !switchingVenue) {
        if (/^(?:check ?out|checkout|end(?: it| check-?in)?|leave)$/.test(cleaned)) {
          void endActiveCheckIn();
          return true;
        }
        if (/^(?:switch|change)(?: venue| place)?$/.test(cleaned)) {
          setSwitchingVenue(true);
          return true;
        }
        return false;
      }

      if (!places.length) {
        if (decision === "cancel" || /^(?:close|cancel)$/.test(cleaned)) {
          onBack();
          return true;
        }
        if (decision === "confirm" || /^(?:retry|try again)$/.test(cleaned)) {
          setReloadSeq((seq) => seq + 1);
          return true;
        }
        return false;
      }

      if (decision === "cancel" || /^(?:close|cancel|never ?mind)$/.test(cleaned)) {
        onBack();
        return true;
      }

      const ordinalMatch = cleaned.match(/^(?:#?\s*)?([1-6])(?:\s*(?:st|nd|rd|th))?$/);
      if (ordinalMatch) {
        const picked = places[Number(ordinalMatch[1]) - 1];
        if (picked) {
          void submitVenueCheckIn(picked, defaultDurationMinutes);
          return true;
        }
      }

      if (
        decision === "confirm" ||
        /^(?:check ?in(?: here)?|first(?: one)?|top(?: one)?|this one)$/.test(cleaned)
      ) {
        const top = places[0];
        if (top) {
          void submitVenueCheckIn(top, defaultDurationMinutes);
          return true;
        }
      }

      const matchingVenues = places.filter((place) => matchesExplicitVenueReply(text, place));
      if (matchingVenues.length === 1) {
        void submitVenueCheckIn(matchingVenues[0]!, defaultDurationMinutes);
        return true;
      }

      return false;
    };
    onConversationReply(handle);
    return () => onConversationReply(null);
  }, [
    checkedInName,
    checkedOut,
    defaultDurationMinutes,
    endActiveCheckIn,
    ending,
    nearbyAvailable,
    onBack,
    onConversationReply,
    places,
    restoredSettlement,
    submitVenueCheckIn,
    submitting,
    switchingVenue,
  ]);

  useEffect(() => {
    onFinished?.(Boolean(restoredSettlement || (checkedInName && !switchingVenue)) || !nearbyAvailable);
  }, [checkedInName, nearbyAvailable, onFinished, restoredSettlement, switchingVenue]);

  if (restoredSettlement) {
    return (
      <LocationChatActionCard
        model={{
          phase: "result",
          title: restoredSettlement.title ?? "Checked in nearby",
          status: restoredSettlement.status,
        }}
      />
    );
  }

  if (!nearbyAvailable) {
    return (
      <LocationChatActionCard
        model={{
          phase: "result",
          title: "Check in nearby",
          status: "Check in nearby is unavailable in this app.",
        }}
      />
    );
  }

  if (checkedInName && !switchingVenue) {
    if (checkedOut) {
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title: "Check-in ended",
            status: "Check-in ended. Nobody can see it now.",
          }}
        />
      );
    }
    const remaining = formatRemainingTime(existingExpiresAt);
    return (
      <LocationChatActionCard
        model={{
          phase: "active",
          title: "Checked in nearby",
          status: `Checked in at ${checkedInName}.${remaining ? ` ${remaining} ·` : ""} People checked in nearby see your name and photo.`,
          endAt: existingExpiresAt,
          actions: [
            { id: "end-check-in", label: "End check-in", variant: "secondary" },
            { id: "switch-venue", label: "Switch venue" },
          ],
          error,
        }}
        busy={ending}
        onRecover={async (actionId, event) => {
          if (actionId === "switch-venue") {
            setSwitchingVenue(true);
            return;
          }
          if (actionId !== "end-check-in" || !event.nativeEvent.isTrusted || ending) return;
          await endActiveCheckIn();
        }}
      />
    );
  }

  const defaultReviewDescription = `Choose a nearby place within 500 m. People checked in nearby will see your name and photo for ${defaultDurationLabel}.`;
  return (
    <div ref={cardHostRef} className="scroll-mb-56 pb-2">
      <LocationChatActionCard
        model={
          places.length
            ? {
                phase: "review",
                title: "Check in nearby",
                description: placeContextNotice ?? defaultReviewDescription,
                choiceLabel: "Nearby venue",
                choiceId: "0",
                duration: {
                  kind: "duration",
                  label: "Visible for",
                  minutes: defaultDurationMinutes,
                  options: NEARBY_DURATION_OPTIONS,
                },
                confirmLabel: "Check in here",
                dismissLabel: "Close",
                choices: places.map((place, idx) => ({
                  id: String(idx),
                  label: place.name || place.text,
                  detail:
                    [
                      place.address,
                      typeof place.distanceMeters === "number" ? `${Math.round(place.distanceMeters)}m away` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ") || undefined,
                })),
                error,
              }
            : {
                phase: "result",
                title: "Check in nearby",
                description: discovering
                  ? "Finding real nearby places from your current location…"
                  : placeContextNotice ??
                    "No nearby places matched your current location. You can retry or open Check-in to search nearby.",
                actions: discovering
                  ? [{ id: "cancel", label: "Close" }]
                  : [
                      { id: "retry", label: "Try again", variant: "primary" },
                      { id: "cancel", label: "Close" },
                    ],
                error,
              }
        }
        busy={submitting}
        onDismiss={places.length ? onBack : undefined}
        onRecover={(action) => {
          if (action === "retry") setReloadSeq((seq) => seq + 1);
          if (action === "cancel") onBack();
        }}
        onConfirm={async ({ choiceId, durationMinutes: selectedDuration }, event) => {
          if (!event.nativeEvent.isTrusted || !point || submitting) return;
          const venue = places[Number(choiceId ?? "0")];
          if (!venue?.placeId) return;
          const chosenDuration = normalizeNearbyDurationMinutes(selectedDuration, defaultDurationMinutes);
          await submitVenueCheckIn(venue, chosenDuration);
        }}
        map={
          <Button asChild size="sm" variant="outline">
            <Link href={ROUTES.ONE_LOCATION_CHECK_IN} prefetch={false}>
              Open check-in
            </Link>
          </Button>
        }
      />
      <LocationChatPermissionRecovery issue={permissionIssue} />
    </div>
  );
}
