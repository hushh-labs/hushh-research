"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { MainLocationProposal, MainLocationTarget } from "@/lib/agent/main-chat-location";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { resolveCircleRecipientSelection, sourceCircleIdForRecipient } from "@/lib/one-location/circle-recipient-selection";
import { executePrivateCheckIn } from "@/lib/one-location/command-private-check-in";
import { ONE_LOCATION_SHARE_NOTE_MAX_LENGTH } from "@/lib/one-location/message-limits";
import { isOneLocationNearbyCheckInAvailable } from "@/lib/one-location/nearby-check-in-availability";
import { OneLocationService } from "@/lib/one-location/service";
import { isShareReadyRecipient } from "@/lib/one-location/share-recipient-selection";
import type {
  OneLocationEncryptedEnvelope,
  OneLocationNearbyPlaceSuggestion,
  OneLocationRecipient,
  PlainLocationPoint,
} from "@/lib/one-location/types";
import { LocationChatActionCard } from "./location-chat-action-card";
import { LocationChatSend } from "./location-chat-send";
import { LocationChatSharePicker } from "./location-chat-share-picker";
import { captureChatLocation, chatLocationPermissionIssue, LocationChatPermissionRecovery, type ChatLocationPermissionIssue } from "./location-chat-permission";
import { locationReviewDecision, type LocationConversationReply } from "@/lib/agent/main-chat-location-conversation";
import {
  markLocationProposalSettled,
  readLocationProposalSettlement,
} from "@/lib/agent/location-chat-cache-store";

function normalizeName(value: string): string {
  return value.trim().toLocaleLowerCase().replace(/\s+/g, " ");
}

type Audience = { person: OneLocationRecipient; circleId?: string };
type Review = {
  operationId: string; point: PlainLocationPoint; audience: Audience[];
  hours: number; note: string; confirmedAt?: string;
};

async function loadAudience(token: string, ownerId: string, choices: MainLocationTarget[]): Promise<Audience[]> {
  const ids = new Set(choices.flatMap((choice) => choice.personUserId ? [choice.personUserId] : []));
  const circles = choices.flatMap((choice) => choice.circleId ? [choice.circleId] : []);
  const [connections, selections] = await Promise.all([
    ids.size ? OneLocationService.listRecipients(token) : Promise.resolve([]),
    Promise.all(circles.map(async (circleId) => resolveCircleRecipientSelection({
      circle: await OneLocationService.getCircle({ vaultOwnerToken: token, circleId }),
      currentUserId: ownerId,
    }))),
  ]);
  const direct = connections.filter((person) => ids.has(person.userId) && person.userId !== ownerId && isShareReadyRecipient(person));
  if (direct.length !== ids.size) throw new Error("A selected contact can no longer receive a private check-in.");
  const audience = new Map(direct.map((person) => [person.userId, { person }] as [string, Audience]));
  for (const selection of selections) {
    for (const { recipient } of selection.ready) {
      if (audience.has(recipient.userId)) continue;
      const circleId = sourceCircleIdForRecipient(selections, recipient.userId);
      if (circleId) audience.set(recipient.userId, { person: recipient, circleId });
    }
  }
  if (!audience.size) throw new Error("No one selected can receive a private check-in.");
  return [...audience.values()];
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

export function LocationChatCheckIn({ proposal, ownerId, token, capturePoint, sendHost, onBack, onChanged, onFinished, renderPoint, onConversationText, onConversationReply }: {
  proposal: MainLocationProposal;
  ownerId: string;
  token: string;
  vaultKey?: string | null;
  capturePoint: () => Promise<PlainLocationPoint>;
  sendHost?: HTMLElement | null;
  onBack: () => void;
  onChanged: () => void;
  onFinished?: (finished: boolean) => void;
  renderPoint: (point: PlainLocationPoint) => ReactNode;
  onConversationText?: (text: string) => void;
  onConversationReply?: (handler: LocationConversationReply | null) => void;
}) {
  if (proposal.action === "checkout_nearby") {
    return (
      <NearbyCheckout
        ownerId={ownerId}
        token={token}
        sendHost={sendHost}
        onBack={onBack}
        onChanged={onChanged}
        onFinished={onFinished}
        onConversationText={onConversationText}
        onConversationReply={onConversationReply}
      />
    );
  }
  if (proposal.action === "nearby_check_in") {
    return <NearbyReview token={token} onBack={onBack} onChanged={onChanged} onFinished={onFinished} onConversationText={onConversationText} />;
  }
  return <PrivateCheckIn proposal={proposal} ownerId={ownerId} token={token}
    capturePoint={capturePoint} onBack={onBack} onChanged={onChanged} onFinished={onFinished}
    renderPoint={renderPoint} onConversationText={onConversationText} onConversationReply={onConversationReply} />;
}

function NearbyCheckout({ ownerId, token, sendHost, onBack, onChanged, onFinished, onConversationText, onConversationReply }: {
  ownerId: string;
  token: string;
  sendHost?: HTMLElement | null;
  onBack: () => void;
  onChanged: () => void;
  onFinished?: (finished: boolean) => void;
  onConversationText?: (text: string) => void;
  onConversationReply?: (handler: LocationConversationReply | null) => void;
}) {
  const [phase, setPhase] = useState<"loading" | "active" | "none" | "error" | "checked-out" | "kept" | "switch-to-checkin">("loading");
  const [placeLabel, setPlaceLabel] = useState<string>("Nearby venue");
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [hasNearbyLive, setHasNearbyLive] = useState(false);
  const [activePrivateCheckInGrantIds, setActivePrivateCheckInGrantIds] = useState<string[]>([]);
  const [activePrivateCheckInNames, setActivePrivateCheckInNames] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [reloadSeq, setReloadSeq] = useState(0);
  const mountedRef = useRef(true);
  const onConversationTextRef = useRef(onConversationText);
  onConversationTextRef.current = onConversationText;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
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
        const livePrivateCheckIns = (stateRes?.ownerGrants ?? []).filter(
          (grant) =>
            grant.ownerUserId === ownerId &&
            grant.status === "active" &&
            grant.shareKind === "check_in" &&
            (!grant.expiresAt || Date.parse(grant.expiresAt) > nowMs),
        );
        if (!isNearbyLive && livePrivateCheckIns.length === 0 && nearbySettled.status === "rejected") {
          throw nearbySettled.reason;
        }
        setHasNearbyLive(isNearbyLive);
        setActivePrivateCheckInGrantIds(livePrivateCheckIns.map((g) => g.id));
        const privateNames = Array.from(
          new Set(livePrivateCheckIns.map((g) => g.recipientDisplayName?.trim() || "your connection")),
        );
        setActivePrivateCheckInNames(privateNames);

        if (isNearbyLive && presence) {
          const label = presence.placeLabel?.trim() || "your current venue";
          setPlaceLabel(label);
          setExpiresAt(presence.expiresAt ?? null);
          setPhase("active");
          const rem = formatRemainingTime(presence.expiresAt);
          const privateExtra = privateNames.length
            ? ` and an active private check-in with ${privateNames.join(", ")}`
            : "";
          onConversationTextRef.current?.(
            `You’re currently checked in at ${label}${rem ? ` (${rem})` : ""}${privateExtra}. Ending it stops your check-in right away.`,
          );
        } else if (livePrivateCheckIns.length > 0) {
          const firstGrant = livePrivateCheckIns[0]!;
          const label = `private check-in with ${privateNames.join(", ")}`;
          setPlaceLabel(label);
          setExpiresAt(firstGrant.expiresAt ?? null);
          setPhase("active");
          const rem = formatRemainingTime(firstGrant.expiresAt);
          onConversationTextRef.current?.(
            `You have an active private check-in with ${privateNames.join(", ")}${rem ? ` (${rem})` : ""}. Ending it stops sharing your check-in right away.`,
          );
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
    return () => { active = false; };
  }, [ownerId, reloadSeq, token]);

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
      for (const grantId of activePrivateCheckInGrantIds) {
        await OneLocationService.revokeGrant({ vaultOwnerToken: token, grantId });
      }
      if (!mountedRef.current) return;
      setPhase("checked-out");
      onChanged();
      const summary = hasNearbyLive
        ? activePrivateCheckInNames.length
          ? `Checked out of ${placeLabel} and ended your private check-in with ${activePrivateCheckInNames.join(", ")}.`
          : `Checked out of ${placeLabel}. Nobody can see your check-in now.`
        : `Ended your private check-in with ${activePrivateCheckInNames.join(", ")}. Nobody can see your check-in now.`;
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
    onConversationTextRef.current?.(`Kept your check-in at ${placeLabel}.`);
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
        token={token}
        onBack={onBack}
        onChanged={onChanged}
        onFinished={onFinished}
        onConversationText={onConversationText}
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
          title: "Checked out",
          status: `Checked out of ${placeLabel}. Nobody can see your check-in now.`,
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
          status: `You’re still checked in at ${placeLabel}.`,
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
  return (
    <LocationChatActionCard
      model={{
        phase: "review",
        title: `Check out of ${placeLabel}`,
        description: `You’re currently checked in at ${placeLabel}${remaining ? ` (${remaining})` : ""}. Ending it removes you from Nearby check-ins right away.`,
        confirmLabel: "Check out now",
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

function NearbyReview({ token, onBack, onChanged, onFinished, onConversationText }: {
  token: string;
  onBack: () => void;
  onChanged: () => void;
  onFinished?: (finished: boolean) => void;
  onConversationText?: (text: string) => void;
}) {
  const [places, setPlaces] = useState<OneLocationNearbyPlaceSuggestion[]>([]);
  const [point, setPoint] = useState<PlainLocationPoint | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [checkedInName, setCheckedInName] = useState<string | null>(null);
  const [existingExpiresAt, setExistingExpiresAt] = useState<string | null>(null);
  const [switchingVenue, setSwitchingVenue] = useState(false);
  const [checkedOut, setCheckedOut] = useState(false);
  const [ending, setEnding] = useState(false);
  const [error, setError] = useState<string>();
  const [permissionIssue, setPermissionIssue] = useState<ChatLocationPermissionIssue>(null);
  const cardHostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOneLocationNearbyCheckInAvailable()) return;
    let active = true;
    setDiscovering(true);
    setError(undefined);
    setPermissionIssue(null);
    void (async () => {
      try {
        const presencePromise =
          typeof OneLocationService.getNearbyPresence === "function"
            ? Promise.resolve(OneLocationService.getNearbyPresence({ vaultOwnerToken: token })).catch(() => null)
            : Promise.resolve(null);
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
        const { point: measured } = await captureChatLocation();
        if (!active) return;
        setPoint(measured);
        const nearby = await OneLocationService.nearbyPlaces({
          vaultOwnerToken: token,
          lat: measured.latitude,
          lng: measured.longitude,
          category: "all",
        });
        if (!active) return;
        setPlaces(nearby.slice(0, 6));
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
    return () => { active = false; };
  }, [switchingVenue, token]);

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

  const nearbyAvailable = isOneLocationNearbyCheckInAvailable();
  useEffect(() => {
    onFinished?.(Boolean(checkedInName && !switchingVenue) || !nearbyAvailable);
  }, [checkedInName, nearbyAvailable, onFinished, switchingVenue]);

  if (!nearbyAvailable) return <LocationChatActionCard model={{
    phase: "result", title: "Nearby check-in", status: "Nearby check-in is unavailable in this app.",
  }} />;

  if (checkedInName && !switchingVenue) {
    if (checkedOut) {
      return <LocationChatActionCard model={{
        phase: "result",
        title: "Check-in ended",
        status: "Check-in ended. Nobody can see it now.",
      }} />;
    }
    const remaining = formatRemainingTime(existingExpiresAt);
    return <LocationChatActionCard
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
        setEnding(true);
        setError(undefined);
        try {
          await OneLocationService.checkoutNearby({ vaultOwnerToken: token });
          setCheckedOut(true);
          onChanged();
          onConversationText?.("Check-in ended. Nobody can see it now.");
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : "Couldn’t end your check-in right now.");
        } finally {
          setEnding(false);
        }
      }}
    />;
  }

  return <div ref={cardHostRef} className="scroll-mb-56 pb-2">
    <LocationChatActionCard model={places.length ? {
      phase: "review",
      title: "Nearby check-in",
      description: "Choose a nearby place. People checked in nearby will see your name and photo for 1 hour.",
      choiceLabel: "Nearby venue",
      confirmLabel: "Check in here",
      dismissLabel: "Close",
      choices: places.map((place, idx) => ({
        id: String(idx),
        label: place.name || place.text,
        detail: [
          place.address,
          typeof place.distanceMeters === "number" ? `${Math.round(place.distanceMeters)}m away` : null,
        ].filter(Boolean).join(" · ") || undefined,
      })),
      error,
    } : {
      phase: "result",
      title: "Nearby check-in",
      description: discovering
        ? "Finding real nearby venues from your current position…"
        : "No nearby venues matched your current position. You can open Check-in to search manually.",
      actions: [{ id: "cancel", label: "Close" }],
      error,
    }} busy={submitting} onDismiss={places.length ? onBack : undefined} onRecover={(action) => { if (action === "cancel") onBack(); }} onConfirm={async ({ choiceId }, event) => {
      if (!event.nativeEvent.isTrusted || !point || submitting) return;
      const venue = places[Number(choiceId)];
      if (!venue?.placeId) return;
      setSubmitting(true);
      setError(undefined);
      try {
        await OneLocationService.checkInNearby({
          vaultOwnerToken: token,
          placeId: venue.placeId,
          point,
          durationMinutes: 60,
          consentAccepted: true,
          allowConnectionRequests: false,
        });
        const label = venue.name || venue.text;
        setCheckedInName(label);
        setExistingExpiresAt(new Date(Date.now() + 60 * 60_000).toISOString());
        setSwitchingVenue(false);
        onChanged();
        onConversationText?.(`Checked in at ${label}.`);
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "Couldn’t complete nearby check-in.");
      } finally {
        setSubmitting(false);
      }
    }} map={<Button asChild size="sm" variant="outline"><Link href={ROUTES.ONE_LOCATION_CHECK_IN} prefetch={false}>Open check-in</Link></Button>} />
    <LocationChatPermissionRecovery issue={permissionIssue} />
  </div>;
}

const CHECK_IN_PLACE_STOP_WORDS = new Set([
  "the", "at", "in", "near", "my", "our", "a", "an", "of", "to", "on",
  "road", "rd", "street", "st", "lane", "ln", "ave", "avenue", "sector", "block",
  "hotel", "cafe", "coffee", "restaurant", "mall", "airport", "station", "office",
  "home", "work", "gym", "park", "hospital", "center", "centre", "club", "plaza",
  "building", "tower", "square", "market", "store", "shop", "house", "place",
]);

function significantPlaceTokens(raw: string): string[] {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 3 && !CHECK_IN_PLACE_STOP_WORDS.has(token));
}

/**
 * Verifies whether a user-typed check-in place name (e.g. "Taj Hotel") plausibly
 * aligns with the device's reverse-geocoded GPS address before sending a check-in.
 * Generic labels like "Office" or "Home" always pass without warning.
 */
export function checkInPlaceMatchesAddress(
  typedPlace: string,
  detectedAddress: string,
): boolean {
  const detectedNorm = detectedAddress.normalize("NFKC").toLowerCase();
  if (!detectedNorm.trim()) return true;
  const typedTokens = significantPlaceTokens(typedPlace);
  if (!typedTokens.length) return true;
  return typedTokens.some((token) => detectedNorm.includes(token));
}

function PrivateCheckIn({ proposal, ownerId, token, capturePoint, onBack, onChanged, onFinished, renderPoint, onConversationText, onConversationReply }: Omit<Parameters<typeof LocationChatCheckIn>[0], "vaultKey">) {
  const initialNote = proposal.checkInMessage?.trim()
    || (proposal.checkInPlace?.trim() ? `Checked in at ${proposal.checkInPlace.trim()}` : "");
  const savedSettlement = readLocationProposalSettlement(ownerId, proposal.id);
  const [cancelled, setCancelled] = useState(false);
  const [settledReceipt, setSettledReceipt] = useState<{
    recipients: string;
    place?: string;
    endsAt?: string;
    note?: string;
  } | null>(() => (savedSettlement ? { recipients: savedSettlement.status } : null));
  const [choices, setChoices] = useState<MainLocationTarget[]>([]);
  const [expandedRecipientNames, setExpandedRecipientNames] = useState<string[]>([]);
  const [emptyCircleName, setEmptyCircleName] = useState<string | null>(null);
  const [precheckGps, setPrecheckGps] = useState<{
    detected: string;
    point: PlainLocationPoint;
    mismatch: boolean;
  } | null>(null);
  const [review, setReview] = useState<Review>();
  const [placeMismatch, setPlaceMismatch] = useState<{
    typed: string;
    detected: string;
    point: PlainLocationPoint;
    minutes: number;
  } | null>(null);
  const [draftMinutes, setDraftMinutes] = useState(proposal.durationHours ? Math.round(proposal.durationHours * 60) : 15);
  const [note, setNote] = useState(initialNote);
  const [succeeded, setSucceeded] = useState<Audience[]>([]);
  useEffect(() => {
    onFinished?.(Boolean((succeeded.length && !review) || cancelled || settledReceipt));
  }, [cancelled, onFinished, review, settledReceipt, succeeded.length]);
  useLayoutEffect(() => {
    if (!onConversationReply || cancelled || settledReceipt || (succeeded.length && !review)) return;
    const handle: LocationConversationReply = (reply) => {
      const decision = locationReviewDecision(reply);
      if (decision === "cancel") {
        setCancelled(true);
        setPlaceMismatch(null);
        setChoices([]);
        setReview(undefined);
        // Defer conversation text to a microtask so AgentChatWorkspace appends the
        // reply slot first and replaces "Checking Location…" in place cleanly.
        queueMicrotask(() => onConversationText?.("Cancelled. No check-in was sent."));
        return true;
      }
      if (placeMismatch && decision === "confirm") {
        const pending = placeMismatch;
        setPlaceMismatch(null);
        void run((isCurrent) => executeCheckInDelivery(pending.point, pending.minutes, isCurrent));
        return true;
      }
      return false;
    };
    onConversationReply(handle);
    return () => onConversationReply(null);
  });
  const [error, setError] = useState<string>();
  const [permissionIssue, setPermissionIssue] = useState<ChatLocationPermissionIssue>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const activeSession = useRef(0);
  const envelopeCache = useRef(new Map<string, OneLocationEncryptedEnvelope>());
  const noteId = useId();
  useLayoutEffect(() => () => {
    activeSession.current += 1;
    envelopeCache.current.clear();
  }, [ownerId, token]);
  useEffect(() => () => { busyRef.current = false; }, []);

  // Auto-resolve explicit suggested recipients or Circles (e.g. LOC-046, LOC-048, LOC-049)
  // so the owner gets a direct 1-tap check-in review card without manually re-picking.
  useEffect(() => {
    const wantedPeople = (proposal.people ?? []).map(normalizeName);
    const wantedCircles = (proposal.circles ?? []).map((c) => normalizeName(c.replace(/\s+circle$/i, "")));
    const hasPlaceDefault = Boolean(proposal.checkInPlace?.trim() && !wantedPeople.length && !wantedCircles.length);
    if (!wantedPeople.length && !wantedCircles.length && !hasPlaceDefault) return;
    let active = true;
    void (async () => {
      try {
        const [recipients, circles] = await Promise.all([
          wantedPeople.length ? OneLocationService.listRecipients(token) : Promise.resolve([]),
          wantedCircles.length || hasPlaceDefault ? OneLocationService.listCircles(token) : Promise.resolve([]),
        ]);
        if (!active) return;
        const matched: MainLocationTarget[] = [];
        for (const query of wantedPeople) {
          const hit = recipients.find((person) => {
            if (person.userId === ownerId || !isShareReadyRecipient(person)) return false;
            const norm = normalizeName(person.displayName);
            return norm === query || norm.startsWith(`${query} `) || norm.split(" ").includes(query);
          });
          if (hit) matched.push({ label: hit.displayName, personUserId: hit.userId });
        }
        const circleQueries = wantedCircles.length ? wantedCircles : hasPlaceDefault ? ["family"] : [];
        let matchedEmptyCircle: string | null = null;
        for (const query of circleQueries) {
          const hit = circles.find((circle) => {
            const norm = normalizeName(circle.name.replace(/\s+circle$/i, ""));
            return norm === query;
          });
          if (!hit) continue;
          if (typeof hit.memberCount === "number" && hit.memberCount <= 1) {
            matchedEmptyCircle = hit.name;
            continue;
          }
          matched.push({ label: hit.name, circleId: hit.id });
        }
        if (matched.length && active) {
          setEmptyCircleName(null);
          setChoices((prev) => (prev.length ? prev : matched));
        } else if (matchedEmptyCircle && !wantedPeople.length && active) {
          setEmptyCircleName(matchedEmptyCircle);
          onConversationText?.(
            `${matchedEmptyCircle} doesn’t have any other members yet. Add members to ${matchedEmptyCircle} in Circles, or pick a connection below.`,
          );
        }
      } catch {
        // Fall back gracefully to the manual picker if directory resolution fails.
      }
    })();
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerId, proposal.checkInPlace, proposal.circles, proposal.people, token]);

  // Resolve individual recipient names for Circle targets (Sheet Row 7) and run a
  // lightweight mount-time GPS pin-vs-place pre-check (Sheet Row 21 / 29) before tap.
  useEffect(() => {
    if (!choices.length) {
      setExpandedRecipientNames([]);
      setPrecheckGps(null);
      return;
    }
    let active = true;
    const hasCircleChoice = choices.some((choice) => Boolean(choice.circleId));
    if (hasCircleChoice) {
      void loadAudience(token, ownerId, choices)
        .then((aud) => {
          if (!active) return;
          setExpandedRecipientNames(aud.map(({ person }) => person.displayName));
        })
        .catch(() => {
          if (active) setExpandedRecipientNames([]);
        });
    } else {
      setExpandedRecipientNames(choices.map((choice) => choice.label));
    }
    const typedPlace = proposal.checkInPlace?.trim();
    if (
      typedPlace &&
      typeof OneLocationService.reverseGeocode === "function" &&
      typeof OneLocationService.getPermissionState === "function"
    ) {
      void OneLocationService.getPermissionState()
        .then(async (perm) => {
          if (!active || perm?.state !== "granted") return;
          const pt = await capturePoint().catch(() => null);
          if (!active || !pt) return;
          const geocoded = await OneLocationService.reverseGeocode({
            vaultOwnerToken: token,
            lat: pt.latitude,
            lng: pt.longitude,
          }).catch(() => null);
          if (!active) return;
          const detected = (geocoded?.formattedAddress || geocoded?.name || "").trim();
          if (!detected) return;
          const mismatch = !checkInPlaceMatchesAddress(typedPlace, detected);
          setPrecheckGps({ detected, point: pt, mismatch });
        })
        .catch(() => undefined);
    }
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [choices, ownerId, proposal.checkInPlace, token]);

  function clearReview() {
    envelopeCache.current.clear();
    setReview(undefined);
    setError(undefined);
    setPermissionIssue(null);
  }

  useBackLayer(ROUTES.HOME, choices.length ? 2 : 0, () => {
    if (busyRef.current) return true;
    if (review && !succeeded.length) clearReview();
    else if (!succeeded.length) setChoices([]);
    else onBack();
    return true;
  });

  async function run(task: (isCurrent: () => boolean) => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(undefined);
    setPermissionIssue(null);
    const version = activeSession.current;
    const isCurrent = () => version === activeSession.current;
    try { await task(isCurrent); }
    catch (caught) {
      if (!isCurrent()) return;
      const issue = chatLocationPermissionIssue(caught);
      setPermissionIssue(issue);
      setError(issue === "denied" ? "Location permission was denied." :
        caught instanceof Error ? caught.message : "Couldn’t complete this check-in.");
    } finally {
      busyRef.current = false;
      if (isCurrent()) setBusy(false);
    }
  }

  const noteField = <div className="space-y-1">
    <label className="text-sm font-medium" htmlFor={noteId}>Optional check-in message</label>
    <Textarea id={noteId} value={note} maxLength={ONE_LOCATION_SHARE_NOTE_MAX_LENGTH}
      onChange={(event) => setNote(event.target.value)} disabled={busy} />
  </div>;

  if (cancelled) {
    if (onConversationText) return null;
    return (
      <LocationChatActionCard
        model={{ phase: "result", title: "Private check-in", status: "Cancelled. No check-in was sent." }}
      />
    );
  }
  if (settledReceipt && !succeeded.length && !review) {
    return (
      <LocationChatActionCard
        model={{
          phase: "result",
          title: "Check-in sent",
          status: settledReceipt.recipients,
        }}
      />
    );
  }

  async function executeCheckInDelivery(
    point: PlainLocationPoint,
    minutes: number,
    isCurrent: () => boolean,
  ) {
    const audience = await loadAudience(token, ownerId, choices);
    if (!isCurrent()) return;
    const operationId = crypto.randomUUID();
    const confirmedAt = new Date().toISOString();
    const trimmedNote = note.trim();
    const sent: Audience[] = [];
    const remaining: Audience[] = [];
    let reason: string | undefined;
    const circleIds = new Set(audience.map((entry) => entry.circleId));
    for (const circleId of circleIds) {
      if (!isCurrent()) break;
      const group = audience.filter((entry) => entry.circleId === circleId);
      try {
        const result = await executePrivateCheckIn({
          ownerId, token, envelopeCache: envelopeCache.current, isCurrent,
          recipients: group.map(({ person }) => person),
          request: {
            recipientIds: group.map(({ person }) => person.userId),
            durationHours: String(minutes / 60),
            point,
            message: trimmedNote,
            clientOperationId: operationId,
            confirmedAt,
            sourceCircleId: circleId,
          },
        });
        sent.push(...group.filter(({ person }) => result.succeededRecipientIds.includes(person.userId)));
        remaining.push(...group.filter(({ person }) => result.failedRecipientIds.includes(person.userId)));
      } catch (caught) {
        remaining.push(...group);
        if (caught instanceof Error) reason ??= caught.message;
      }
    }
    if (sent.length) onChanged();
    if (!isCurrent()) return;
    setSucceeded((previous) => [...previous, ...sent]);
    if (remaining.length) {
      setReview({ operationId, point, audience: remaining, hours: minutes / 60, note: trimmedNote, confirmedAt });
      const names = remaining.map(({ person }) => person.displayName).join(", ");
      setError(`The check-in could not be confirmed for ${names}.${reason ? ` ${reason}` : ""}`);
    } else {
      const names = sent.map(({ person }) => person.displayName).join(", ");
      const endsAtLabel = new Date(Date.now() + minutes * 60_000).toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
      });
      const placeBit = proposal.checkInPlace?.trim() ? ` at ${proposal.checkInPlace.trim()}` : "";
      const summaryMsg = `Check-in sent to ${names}${placeBit} (visible until ${endsAtLabel})${trimmedNote ? ` (“${trimmedNote}”)` : ""}. No continuous live tracking started.`;
      setSettledReceipt({
        recipients: summaryMsg,
        place: proposal.checkInPlace?.trim() || undefined,
        endsAt: endsAtLabel,
        note: trimmedNote || undefined,
      });
      markLocationProposalSettled(ownerId, proposal.id, { title: "Check-in sent", status: summaryMsg });
      onConversationText?.(summaryMsg);
      clearReview();
    }
  }

  return <div className="pb-24">
    {emptyCircleName && !choices.length ? (
      <LocationChatActionCard
        model={{
          phase: "recovery",
          title: `${emptyCircleName} has no other members yet`,
          description: `Add members to ${emptyCircleName} in Circles before checking in with this Circle, or choose someone from your connections below.`,
          actions: [
            { id: "add-members", label: "Add members", variant: "primary", href: ROUTES.ONE_LOCATION },
            { id: "cancel", label: "Cancel" },
          ],
        }}
        onRecover={(action) => {
          if (action === "cancel") {
            setCancelled(true);
            setEmptyCircleName(null);
            onConversationText?.("Cancelled. No check-in was sent.");
          }
        }}
      />
    ) : null}
    <div hidden={Boolean(choices.length)}>
      <LocationChatSharePicker checkIn token={token} ownerId={ownerId} busy={busy}
        suggestedPeople={proposal.people} suggestedCircles={proposal.circles}
        onBack={() => { setCancelled(true); onConversationText?.("Cancelled. No check-in was sent."); onBack(); }}
        onContinue={(_, targets) => { setEmptyCircleName(null); setChoices(targets); }} />
    </div>
    {succeeded.length ? <LocationChatActionCard model={{
      phase: "result", title: "Check-in sent",
      facts: [
        { label: "Recipients", value: succeeded.map(({ person }) => person.displayName).join(", ") },
        ...(proposal.checkInPlace?.trim() ? [{ label: "Place", value: proposal.checkInPlace.trim() }] : []),
        ...(settledReceipt?.endsAt ? [{ label: "Ends", value: settledReceipt.endsAt }] : []),
        ...(settledReceipt?.note ? [{ label: "Message", value: settledReceipt.note }] : []),
      ],
      error: !review ? error : undefined,
    }} /> : null}
    {placeMismatch && !review && !succeeded.length ? (
      <LocationChatActionCard
        model={{
          phase: "review",
          title: "Check your check-in location",
          description: `Your device GPS is near ${placeMismatch.detected}, which doesn’t look like “${placeMismatch.typed}”. Check-ins always pin your real device location. Send anyway or cancel.`,
          facts: [
            { label: "Detected GPS", value: placeMismatch.detected },
            { label: "Typed place", value: placeMismatch.typed },
            { label: "Recipients", value: choices.map((choice) => choice.label).join(", ") },
          ],
          confirmLabel: "Send check-in anyway",
          dismissLabel: "Cancel",
          error,
        }}
        busy={busy}
        onDismiss={() => {
          setPlaceMismatch(null);
          setCancelled(true);
          setChoices([]);
          clearReview();
          onConversationText?.("Cancelled. No check-in was sent.");
        }}
        onConfirm={(_, event) => {
          if (!event.nativeEvent.isTrusted) return;
          const pending = placeMismatch;
          setPlaceMismatch(null);
          void run((isCurrent) => executeCheckInDelivery(pending.point, pending.minutes, isCurrent));
        }}
      />
    ) : null}
    {choices.length && !review && !placeMismatch && !succeeded.length ? <LocationChatActionCard model={{
      phase: "review",
      title: precheckGps?.mismatch ? "Check your check-in location" : "Private check-in",
      subject: {
        label: expandedRecipientNames.length
          ? expandedRecipientNames.join(", ")
          : choices.map((choice) => choice.label).join(", "),
      },
      description: precheckGps?.mismatch && proposal.checkInPlace?.trim()
        ? `Your device GPS is near ${precheckGps.detected}, which doesn’t look like “${proposal.checkInPlace.trim()}”. Check-ins always pin your real device location. Tap Send check-in anyway or Cancel.`
        : "Shares your check-in pin, directions, and note with these people for the chosen duration (no continuous live tracking).",
      facts: [
        ...(expandedRecipientNames.length
          ? [{ label: "Recipients", value: expandedRecipientNames.join(", ") }]
          : []),
        ...(proposal.checkInPlace?.trim()
          ? [{ label: "Place", value: proposal.checkInPlace.trim() }]
          : []),
        ...(precheckGps?.detected
          ? [{ label: "Detected GPS", value: precheckGps.detected }]
          : []),
      ],
      confirmLabel: precheckGps?.mismatch ? "Send check-in anyway" : "Send check-in",
      dismissLabel: "Cancel",
      error,
      duration: { kind: "duration", options: [...new Set([15, 30, 60, 120, draftMinutes])].sort((a, b) => a - b), minutes: draftMinutes },
    }} busy={busy} map={noteField} onDismiss={() => { setCancelled(true); setChoices([]); clearReview(); onConversationText?.("Cancelled. No check-in was sent."); }} onConfirm={(input, event) => {
      if (!event.nativeEvent.isTrusted) return;
      const minutes = input.durationMinutes ?? draftMinutes;
      setDraftMinutes(minutes);
      void run(async (isCurrent) => {
        const point = precheckGps?.mismatch && precheckGps.point ? precheckGps.point : await capturePoint();
        if (!isCurrent()) return;
        const typedPlace = proposal.checkInPlace?.trim();
        if (!precheckGps?.mismatch && typedPlace && typeof OneLocationService.reverseGeocode === "function") {
          const geocoded = await OneLocationService.reverseGeocode({
            vaultOwnerToken: token,
            lat: point.latitude,
            lng: point.longitude,
          }).catch(() => null);
          if (!isCurrent()) return;
          const detected = (geocoded?.formattedAddress || geocoded?.name || "").trim();
          if (detected && !checkInPlaceMatchesAddress(typedPlace, detected)) {
            setPlaceMismatch({ typed: typedPlace, detected, point, minutes });
            onConversationText?.(
              `Your device GPS is near ${detected}, which doesn’t look like “${typedPlace}”. Tap Send check-in anyway to use your real device pin, or Cancel.`,
            );
            return;
          }
        }
        await executeCheckInDelivery(point, minutes, isCurrent);
      });
    }} /> : null}
    {review ? <LocationChatActionCard model={{
      phase: "review", title: "Review private check-in", confirmLabel: review.confirmedAt ? "Retry check-in" : "Send check-in",
      dismissLabel: review.confirmedAt ? "Close" : "Edit",
      facts: [
        { label: "Recipients", value: review.audience.map(({ person }) => person.displayName).join(", ") },
        { label: "Duration", value: `${Math.round(review.hours * 60)} minutes` },
        ...(review.note ? [{ label: "Message", value: review.note }] : []),
      ], error,
    }} busy={busy} map={renderPoint(review.point)} onDismiss={review.confirmedAt ? onBack : clearReview} onConfirm={(_, event) => {
      if (!event.nativeEvent.isTrusted) return;
      void run(async (isCurrent) => {
        const confirmedAt = review.confirmedAt ?? new Date().toISOString();
        if (!review.confirmedAt && Date.now() - Date.parse(review.point.capturedAt) > 55_000) {
          clearReview();
          throw new Error("The preview expired. Capture your current location again.");
        }
        const [, fresh] = await Promise.all([captureChatLocation(), loadAudience(token, ownerId, choices)]);
        if (!isCurrent()) return;
        const freshById = new Map(fresh.map((entry) => [entry.person.userId, entry]));
        if (review.audience.some(({ person, circleId }) => {
          const current = freshById.get(person.userId);
          return current?.person.keyId !== person.keyId || current?.circleId !== circleId;
        })) {
          clearReview();
          throw new Error("The recipients changed. Review the check-in again.");
        }
        const remaining: Audience[] = [];
        const sent: Audience[] = [];
        let reason: string | undefined;
        const circleIds = new Set(review.audience.map((entry) => entry.circleId));
        for (const circleId of circleIds) {
          if (!isCurrent()) break;
          const group = review.audience.filter((entry) => entry.circleId === circleId);
          try {
            const result = await executePrivateCheckIn({ ownerId, token, envelopeCache: envelopeCache.current, isCurrent,
              recipients: group.map(({ person }) => person),
              request: { recipientIds: group.map(({ person }) => person.userId), durationHours: String(review.hours),
                point: review.point, message: review.note, clientOperationId: review.operationId, confirmedAt, sourceCircleId: circleId },
            });
            sent.push(...group.filter(({ person }) => result.succeededRecipientIds.includes(person.userId)));
            remaining.push(...group.filter(({ person }) => result.failedRecipientIds.includes(person.userId)));
          } catch (caught) {
            remaining.push(...group);
            if (caught instanceof Error) reason ??= caught.message;
          }
        }
        if (sent.length) onChanged();
        if (!isCurrent()) return;
        setSucceeded((previous) => [...previous, ...sent]);
        if (remaining.length) {
          setReview({ ...review, audience: remaining, confirmedAt });
          const names = remaining.map(({ person }) => person.displayName).join(", ");
          setError(`The check-in could not be confirmed for ${names}.${reason ? ` ${reason}` : ""}`);
        } else {
          clearReview();
        }
      });
    }} /> : null}
    <LocationChatPermissionRecovery issue={permissionIssue} />
  </div>;
}
