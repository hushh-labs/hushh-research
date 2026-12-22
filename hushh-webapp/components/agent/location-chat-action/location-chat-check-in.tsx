"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { MainLocationContinuation, MainLocationProposal, MainLocationTarget } from "@/lib/agent/main-chat-location";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { resolveCircleRecipientSelection, sourceCircleIdForRecipient } from "@/lib/one-location/circle-recipient-selection";
import { executePrivateCheckIn } from "@/lib/one-location/command-private-check-in";
import { ONE_LOCATION_SHARE_NOTE_MAX_LENGTH } from "@/lib/one-location/message-limits";
import { isOneLocationNearbyCheckInAvailable } from "@/lib/one-location/nearby-check-in-availability";
import { LocationBus } from "@/lib/one-location/location-bus";
import { haversineMeters } from "@/lib/one-location/marker-interpolation";
import { loadSavedLocations, type SavedLocation } from "@/lib/one-location/saved-locations";
import { OneLocationService } from "@/lib/one-location/service";
import { isShareReadyRecipient } from "@/lib/one-location/share-recipient-selection";
import { isShareableLocationCircle, isSmsSystemCircle } from "@/lib/one-location/system-circles";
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
      if (selection.circle.systemKind === "trusted" && selection.circle.role === "owner") {
        // Owner's curated Trusted circle members authorize via direct connection provenance.
        audience.set(recipient.userId, { person: recipient });
        continue;
      }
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

export function LocationChatCheckIn({ proposal, ownerId, token, vaultKey, capturePoint, sendHost, onBack, onChanged, onFinished, onContinuationChange, renderPoint, onConversationText, onConversationReply }: {
  proposal: MainLocationProposal;
  ownerId: string;
  token: string;
  vaultKey?: string | null;
  capturePoint: () => Promise<PlainLocationPoint>;
  sendHost?: HTMLElement | null;
  onBack: () => void;
  onChanged: () => void;
  onFinished?: (finished: boolean) => void;
  onContinuationChange?: (continuation: MainLocationContinuation | null) => void;
  renderPoint: (point: PlainLocationPoint) => ReactNode;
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
  if (proposal.action === "nearby_check_in") {
    return <NearbyReview token={token} onBack={onBack} onChanged={onChanged} onFinished={onFinished} onConversationText={onConversationText} />;
  }
  return <PrivateCheckIn proposal={proposal} ownerId={ownerId} token={token} vaultKey={vaultKey}
    capturePoint={capturePoint} onBack={onBack} onChanged={onChanged} onFinished={onFinished}
    onContinuationChange={onContinuationChange}
    renderPoint={renderPoint} onConversationText={onConversationText} onConversationReply={onConversationReply} />;
}

function NearbyCheckout({ ownerId, token, proposalId, autoExecute, sendHost, onBack, onChanged, onFinished, onConversationText, onConversationReply }: {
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
  const autoExecutedRef = useRef(false);
  const onConversationTextRef = useRef(onConversationText);
  onConversationTextRef.current = onConversationText;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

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
        if (!isNearbyLive && livePrivateCheckIns.length === 0) {
          if (nearbySettled.status === "rejected") throw nearbySettled.reason;
          if (stateSettled.status === "rejected") throw stateSettled.reason;
        }
        setHasNearbyLive(isNearbyLive);
        setActivePrivateCheckInGrantIds(livePrivateCheckIns.map((g) => g.id));
        const privateNames = Array.from(
          new Set(livePrivateCheckIns.map((g) => g.recipientDisplayName?.trim() || "your connection")),
        );
        setActivePrivateCheckInNames(privateNames);

        if (isNearbyLive || livePrivateCheckIns.length > 0) {
          const resolvedPlaceLabel =
            isNearbyLive && presence
              ? presence.placeLabel?.trim() || "your current venue"
              : `private check-in with ${privateNames.join(", ")}`;
          setPlaceLabel(resolvedPlaceLabel);
          setExpiresAt(
            isNearbyLive && presence
              ? presence.expiresAt ?? null
              : livePrivateCheckIns[0]?.expiresAt ?? null,
          );
          if (autoExecute && !autoExecutedRef.current) {
            autoExecutedRef.current = true;
            if (isNearbyLive) {
              await OneLocationService.checkoutNearby({ vaultOwnerToken: token });
            }
            for (const grant of livePrivateCheckIns) {
              await OneLocationService.revokeGrant({ vaultOwnerToken: token, grantId: grant.id });
            }
            if (!active) return;
            const summary = isNearbyLive
              ? privateNames.length
                ? `Checked out of ${resolvedPlaceLabel} and ended your private check-in with ${privateNames.join(", ")}. Nobody can see your check-in now.`
                : `Checked out of ${resolvedPlaceLabel}. Nobody can see your check-in now.`
              : `Ended your private check-in with ${privateNames.join(", ")}. Nobody can see your check-in now.`;
            if (proposalId) {
              markLocationProposalSettled(ownerId, proposalId, { title: "Check-in ended", status: summary });
            }
            setPhase("checked-out");
            onChangedRef.current();
            onConversationTextRef.current?.(summary);
          } else if (isNearbyLive && presence) {
            setPhase("active");
            const rem = formatRemainingTime(presence.expiresAt);
            const privateExtra = privateNames.length
              ? ` and an active private check-in with ${privateNames.join(", ")}`
              : "";
            onConversationTextRef.current?.(
              `You’re currently checked in at ${resolvedPlaceLabel}${rem ? ` (${rem})` : ""}${privateExtra}. Ending it stops your check-in right away.`,
            );
          } else {
            const firstGrant = livePrivateCheckIns[0]!;
            setPhase("active");
            const rem = formatRemainingTime(firstGrant.expiresAt);
            onConversationTextRef.current?.(
              `You have an active private check-in with ${privateNames.join(", ")}${rem ? ` (${rem})` : ""}. Ending it stops sharing your check-in right away.`,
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
    return () => { active = false; };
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
          title: hasNearbyLive ? "Checked out" : "Check-in ended",
          status: hasNearbyLive
            ? `Checked out of ${placeLabel}. Nobody can see your check-in now.`
            : `Ended your ${placeLabel}. Nobody can see your check-in now.`,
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
            : `Kept your ${placeLabel} active.`,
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
  const reviewTitle = hasNearbyLive ? `Check out of ${placeLabel}` : `End ${placeLabel}`;
  const reviewDescription = hasNearbyLive
    ? `You’re currently checked in at ${placeLabel}${remaining ? ` (${remaining})` : ""}. Ending it removes you from Nearby check-ins right away.`
    : `You have an active ${placeLabel}${remaining ? ` (${remaining})` : ""}. Ending it stops sharing your check-in right away.`;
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

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Verifies whether a user-typed check-in place name (e.g. "Taj Hotel") plausibly
 * aligns with the device's reverse-geocoded GPS address before sending a check-in.
 * Generic labels like "Office" or "Home" pass unless matched against a distant saved place.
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

function evaluateCheckInPlaceMismatch(
  typedPlace: string,
  detectedAddress: string,
  hasGeocodedAddress: boolean,
  point: PlainLocationPoint,
  savedLocations: readonly SavedLocation[],
): boolean {
  const normalizedTyped = normalizeName(typedPlace);
  if (!normalizedTyped) return false;
  const matchingSaved = savedLocations.find((loc) => {
    const labelNorm = normalizeName(loc.label);
    if (labelNorm && labelNorm === normalizedTyped) return true;
    if (loc.category === "home" && normalizedTyped === "home") return true;
    if (loc.category === "work" && (normalizedTyped === "work" || normalizedTyped === "office")) return true;
    return false;
  });
  if (matchingSaved) {
    const distance = haversineMeters(
      { lat: matchingSaved.latitude, lng: matchingSaved.longitude },
      { lat: point.latitude, lng: point.longitude },
    );
    return distance > 300;
  }
  return Boolean(hasGeocodedAddress && !checkInPlaceMatchesAddress(typedPlace, detectedAddress));
}

function PrivateCheckIn({ proposal, ownerId, token, vaultKey, capturePoint, onBack, onChanged, onFinished, onContinuationChange, renderPoint, onConversationText, onConversationReply }: Parameters<typeof LocationChatCheckIn>[0]) {
  const initialNote = proposal.checkInMessage?.trim()
    || (proposal.checkInPlace?.trim() ? `Checked in at ${proposal.checkInPlace.trim()}` : "");
  const savedSettlement = readLocationProposalSettlement(ownerId, proposal.id);
  const hasSuggestedAudience = Boolean(
    proposal.people?.length || proposal.circles?.length || proposal.checkInPlace?.trim(),
  );
  const [cancelled, setCancelled] = useState(false);
  const [resolvingSuggested, setResolvingSuggested] = useState(hasSuggestedAudience && !savedSettlement);
  const [expandingAudience, setExpandingAudience] = useState(false);
  const [showManualPicker, setShowManualPicker] = useState(false);
  const [settledReceipt, setSettledReceipt] = useState<{
    recipients: string;
    place?: string;
    endsAt?: string;
    note?: string;
    directionsUrl?: string;
  } | null>(() => (savedSettlement ? { recipients: savedSettlement.status } : null));
  const [sentGrantIds, setSentGrantIds] = useState<string[]>([]);
  const [checkInEnded, setCheckInEnded] = useState(false);
  const [choices, setChoices] = useState<MainLocationTarget[]>([]);
  const [expandedRecipientNames, setExpandedRecipientNames] = useState<string[]>([]);
  const [emptyCircle, setEmptyCircle] = useState<{ id: string; name: string } | null>(null);
  const pickedFromManualPickerRef = useRef(false);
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
        void run(async (isCurrent) => {
          const capturedMs = Date.parse(pending.point.capturedAt);
          const freshPoint = Number.isFinite(capturedMs) && Date.now() - capturedMs <= 45_000
            ? pending.point
            : await capturePoint();
          if (!isCurrent()) return;
          await executeCheckInDelivery(freshPoint, pending.minutes, isCurrent);
        });
        return true;
      }
      return false;
    };
    onConversationReply(handle);
    return () => onConversationReply(null);
  });
  const [error, setError] = useState<string>();
  const [missingCircles, setMissingCircles] = useState<string[]>([]);
  const [contextualCircles, setContextualCircles] = useState<Array<{ id: string; name: string; isTrustedCircle?: boolean }>>([]);
  const [permissionIssue, setPermissionIssue] = useState<ChatLocationPermissionIssue>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const activeSession = useRef(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const envelopeCache = useRef(new Map<string, OneLocationEncryptedEnvelope>());
  const noteId = useId();
  useLayoutEffect(() => () => {
    activeSession.current += 1;
    envelopeCache.current.clear();
  }, [ownerId, token]);
  useEffect(() => () => { busyRef.current = false; }, []);
  useEffect(() => {
    if (resolvingSuggested) return;
    const el = containerRef.current;
    if (!el || typeof el.scrollIntoView !== "function") return;
    const frame = window.requestAnimationFrame(() => {
      try {
        el.scrollIntoView({ block: "end", behavior: "auto" });
      } catch {
        // Ignore non-browser environments.
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [resolvingSuggested, choices.length, emptyCircle, missingCircles.length, showManualPicker]);

  // Auto-resolve explicit suggested recipients or Circles (e.g. LOC-046, LOC-048, LOC-049)
  // so the owner gets a direct 1-tap check-in review card without manually re-picking.
  useEffect(() => {
    const wantedPeople = (proposal.people ?? []).map(normalizeName);
    const wantedCircles = (proposal.circles ?? []).map((c) => normalizeName(c.replace(/\s+circle$/i, "")));
    const hasPlaceDefault = Boolean(proposal.checkInPlace?.trim() && !wantedPeople.length && !wantedCircles.length);
    if (!wantedPeople.length && !wantedCircles.length && !hasPlaceDefault) {
      setResolvingSuggested(false);
      return;
    }
    let active = true;
    setResolvingSuggested(true);
    void (async () => {
      try {
        const [recipients, circles] = await Promise.all([
          wantedPeople.length ? OneLocationService.listRecipients(token) : Promise.resolve([]),
          wantedCircles.length || hasPlaceDefault ? OneLocationService.listCircles(token) : Promise.resolve([]),
        ]);
        if (!active) return;
        const shareableCircles = circles.filter((circle) => isShareableLocationCircle(circle));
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
        let matchedEmptyCircle: { id: string; name: string } | null = null;
        const unresolvedCircleNames: string[] = [];
        for (let idx = 0; idx < circleQueries.length; idx += 1) {
          const query = circleQueries[idx]!;
          const rawLabel = proposal.circles?.[idx]?.trim() || query;
          const isSmsAlias = ["sms", "emergency", "emergency contacts"].includes(query);
          const hit =
            (isSmsAlias
              ? shareableCircles.find((circle) => isSmsSystemCircle(circle) && circle.role === "owner")
              : undefined) ??
            shareableCircles.find((circle) => {
              const norm = normalizeName(circle.name.replace(/\s+circle$/i, ""));
              return norm === query;
            });
          if (!hit) {
            if (wantedCircles.length > 0) {
              unresolvedCircleNames.push(rawLabel);
            }
            continue;
          }
          if (typeof hit.memberCount === "number" && hit.memberCount <= 1) {
            matchedEmptyCircle = { id: hit.id, name: hit.name };
            continue;
          }
          matched.push({
            label: hit.name,
            circleId: hit.id,
            ...(hit.systemKind === "trusted" ? { isTrustedCircle: true } : {}),
          });
        }
        if (matched.length && active) {
          setEmptyCircle(null);
          setMissingCircles([]);
          setContextualCircles([]);
          setShowManualPicker(false);
          setChoices((prev) => (prev.length ? prev : matched));
        } else if (matchedEmptyCircle && !wantedPeople.length && active) {
          setEmptyCircle(matchedEmptyCircle);
          setMissingCircles([]);
          setContextualCircles([]);
          setShowManualPicker(false);
          onConversationText?.(
            `${matchedEmptyCircle.name} doesn’t have any other members yet. Add members to ${matchedEmptyCircle.name} in Circles, or choose someone else below.`,
          );
        } else if (unresolvedCircleNames.length > 0 && !wantedPeople.length && active) {
          setEmptyCircle(null);
          setMissingCircles(unresolvedCircleNames);
          setContextualCircles([]);
          setShowManualPicker(false);
          const nameList = unresolvedCircleNames.join(", ");
          onConversationText?.(
            `You don’t have a Circle named ${nameList}. Nothing was sent. Choose an existing Circle or connection below, or cancel.`,
          );
        } else if (hasPlaceDefault && active) {
          const relevant = shareableCircles
            .filter((circle) => typeof circle.memberCount !== "number" || circle.memberCount > 1)
            .sort((a, b) => {
              const aCustom = !a.systemKind ? 0 : a.systemKind === "trusted" ? 1 : 2;
              const bCustom = !b.systemKind ? 0 : b.systemKind === "trusted" ? 1 : 2;
              return aCustom - bCustom;
            })
            .slice(0, 3)
            .map((circle) => ({
              id: circle.id,
              name: circle.name,
              ...(circle.systemKind === "trusted" ? { isTrustedCircle: true } : {}),
            }));
          setContextualCircles(relevant);
          if (relevant.length > 0 && proposal.checkInPlace?.trim()) {
            onConversationText?.(
              `You have ${relevant[0]!.name} — inform them you reached ${proposal.checkInPlace.trim()}, or choose who gets your check-in below.`,
            );
          }
        }
      } catch {
        // Fall back gracefully to the manual picker if directory resolution fails.
      } finally {
        if (active) setResolvingSuggested(false);
      }
    })();
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerId, proposal.checkInPlace, proposal.circles, proposal.people, token]);

  // Resolve individual recipient names for Circle targets (Sheet Row 7).
  useEffect(() => {
    if (!choices.length) {
      setExpandedRecipientNames([]);
      setExpandingAudience(false);
      return;
    }
    let active = true;
    const hasCircleChoice = choices.some((choice) => Boolean(choice.circleId));
    if (hasCircleChoice) {
      setExpandingAudience(true);
      void loadAudience(token, ownerId, choices)
        .then((aud) => {
          if (!active) return;
          setExpandedRecipientNames(aud.map(({ person }) => person.displayName));
        })
        .catch(() => {
          if (active) setExpandedRecipientNames([]);
        })
        .finally(() => {
          if (active) setExpandingAudience(false);
        });
    } else {
      setExpandingAudience(false);
      setExpandedRecipientNames(choices.map((choice) => choice.label));
    }
    return () => { active = false; };
  }, [choices, ownerId, token]);

  // Mount-time GPS pin-vs-place pre-check (Sheet Row 21 / 29): runs immediately
  // whenever a check-in place is named (even before recipient/circle selection)
  // and compares against saved places + reverse-geocoded device GPS without
  // hard-failing on strict measurement freshness gates.
  const hasCheckInContext = Boolean(proposal.checkInPlace?.trim() || choices.length);
  useEffect(() => {
    const typedPlace = proposal.checkInPlace?.trim();
    if (!hasCheckInContext) {
      setPrecheckGps(null);
      return;
    }
    let active = true;
    const resolvePreviewPoint = async (): Promise<PlainLocationPoint | null> => {
      const recentSos =
        typeof OneLocationService.getRecentSosPosition === "function"
          ? OneLocationService.getRecentSosPosition(ownerId)
          : null;
      if (recentSos) return recentSos;
      const busSnap =
        typeof LocationBus.getState === "function" ? LocationBus.getState().snapshot : null;
      if (busSnap) {
        const snapMs = Date.parse(busSnap.capturedAt);
        if (Number.isFinite(snapMs) && Date.now() - snapMs <= 15 * 60_000) {
          return {
            latitude: busSnap.latitude,
            longitude: busSnap.longitude,
            accuracyM: busSnap.accuracyM ?? null,
            capturedAt: busSnap.capturedAt,
            sourcePlatform: busSnap.sourcePlatform ?? "web",
          };
        }
      }
      if (typeof OneLocationService.getPermissionState === "function") {
        const perm = await OneLocationService.getPermissionState().catch(() => null);
        if (!active || perm?.state !== "granted") return null;
      }
      if (typeof OneLocationService.captureCurrentPosition === "function") {
        const fastPt = await OneLocationService.captureCurrentPosition({
          maxAgeMs: 45_000,
          fastNetworkFallback: true,
        }).catch(() => null);
        if (fastPt) return fastPt;
      }
      return capturePoint().catch(() => null);
    };
    void (async () => {
      const pt = await resolvePreviewPoint();
      if (!active || !pt) return;
      const ptAgeMs = Date.now() - Date.parse(pt.capturedAt);
      if (
        Number.isFinite(ptAgeMs) &&
        ptAgeMs > 25_000 &&
        typeof OneLocationService.getPermissionState === "function" &&
        typeof OneLocationService.captureCurrentPosition === "function"
      ) {
        void OneLocationService.getPermissionState()
          .then((perm) => {
            if (!active || perm?.state !== "granted") return;
            return OneLocationService.captureCurrentPosition({
              maxAgeMs: 25_000,
              fastNetworkFallback: true,
            }).then((refreshed) => {
              if (!active || !refreshed) return;
              setPrecheckGps((prev) => (prev ? { ...prev, point: refreshed } : prev));
            });
          })
          .catch(() => undefined);
      }
      let detected = `${pt.latitude.toFixed(4)}, ${pt.longitude.toFixed(4)}`;
      let hasGeocodedAddress = false;
      const [geocoded, savedLocations] = await Promise.all([
        typeof OneLocationService.reverseGeocode === "function"
          ? OneLocationService.reverseGeocode({
              vaultOwnerToken: token,
              lat: pt.latitude,
              lng: pt.longitude,
            }).catch(() => null)
          : Promise.resolve(null),
        vaultKey
          ? loadSavedLocations({
              userId: ownerId,
              vaultKey,
              vaultOwnerToken: token,
            }).catch(() => [] as SavedLocation[])
          : Promise.resolve([] as SavedLocation[]),
      ]);
      if (!active) return;
      const addr = (geocoded?.formattedAddress || geocoded?.name || "").trim();
      if (addr) {
        detected = addr;
        hasGeocodedAddress = true;
      }
      const mismatch = typedPlace
        ? evaluateCheckInPlaceMismatch(typedPlace, detected, hasGeocodedAddress, pt, savedLocations)
        : false;
      setPrecheckGps({ detected, point: pt, mismatch });
      if (mismatch && typedPlace) {
        onConversationText?.(
          `Your device GPS is near ${detected}, which doesn’t look like “${typedPlace}”. Check-ins always pin your real device location. Review and tap Send check-in anyway or Cancel.`,
        );
      }
    })();
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasCheckInContext, ownerId, proposal.checkInPlace, token, vaultKey]);

  function clearReview() {
    envelopeCache.current.clear();
    setReview(undefined);
    setError(undefined);
    setPermissionIssue(null);
  }

  useBackLayer(ROUTES.HOME, choices.length ? 2 : 0, () => {
    if (busyRef.current) return true;
    if (review && !succeeded.length) clearReview();
    else if (!succeeded.length && pickedFromManualPickerRef.current) {
      pickedFromManualPickerRef.current = false;
      setChoices([]);
    } else if (!succeeded.length) {
      setCancelled(true);
      setChoices([]);
      onConversationText?.("Cancelled. No check-in was sent.");
      onBack();
    } else onBack();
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
    return null;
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
      const sentNames = sent.map(({ person }) => person.displayName);
      const names = sentNames.join(", ");
      const endsAtLabel = new Date(Date.now() + minutes * 60_000).toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
      });
      const placeBit = proposal.checkInPlace?.trim() ? ` at ${proposal.checkInPlace.trim()}` : "";
      const summaryMsg = `Check-in sent to ${names}${placeBit} (visible until ${endsAtLabel})${trimmedNote ? ` (“${trimmedNote}”)` : ""}. No continuous live tracking started.`;
      const directionsUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${point.latitude.toFixed(6)},${point.longitude.toFixed(6)}`)}&travelmode=driving`;
      setSettledReceipt({
        recipients: summaryMsg,
        place: proposal.checkInPlace?.trim() || undefined,
        endsAt: endsAtLabel,
        note: trimmedNote || undefined,
        directionsUrl,
      });
      void OneLocationService.getState(token)
        .then((freshState) => {
          const ids = (freshState.ownerGrants ?? [])
            .filter(
              (grant) =>
                grant.ownerUserId === ownerId &&
                grant.status === "active" &&
                grant.shareKind === "check_in" &&
                sent.some(({ person }) => person.userId === grant.recipientUserId),
            )
            .map((grant) => grant.id);
          if (ids.length) setSentGrantIds(ids);
        })
        .catch(() => undefined);
      markLocationProposalSettled(ownerId, proposal.id, { title: "Check-in sent", status: summaryMsg });
      onContinuationChange?.({
        step: "receipt",
        action: "check_in",
        people: sentNames,
        circles: [],
        durationHours: minutes / 60,
      });
      onConversationText?.(summaryMsg);
      clearReview();
    }
  }

  const recipientDisplayLabel = expandingAudience
    ? "Loading recipients…"
    : expandedRecipientNames.length
      ? expandedRecipientNames.join(", ")
      : choices.map((choice) => choice.label).join(", ");
  const directionsPreviewUrl = precheckGps?.point
    ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${precheckGps.point.latitude.toFixed(6)},${precheckGps.point.longitude.toFixed(6)}`)}&travelmode=driving`
    : null;
  const receiverPreview = (
    <div className="space-y-3">
      {precheckGps?.point ? renderPoint(precheckGps.point) : null}
      <div className="space-y-1.5 rounded-xl border border-border/60 bg-muted/35 p-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold text-foreground">What recipients will see</span>
          <span className="rounded-full bg-background/80 px-2 py-0.5 text-[11px] text-muted-foreground">
            Private · selected people only
          </span>
        </div>
        <p className="text-muted-foreground">
          <strong className="text-foreground">Recipients:</strong> {recipientDisplayLabel}
        </p>
        <p className="text-muted-foreground">
          <strong className="text-foreground">Pin:</strong>{" "}
          {precheckGps?.detected
            ? precheckGps.detected
            : "Your current device GPS pin will be attached when you tap Send check-in"}
        </p>
        {precheckGps?.mismatch && proposal.checkInPlace?.trim() ? (
          <div
            role="alert"
            className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-800 dark:text-amber-200"
          >
            Location mismatch: your current device GPS is near {precheckGps.detected}, which doesn’t look like “{proposal.checkInPlace.trim()}”. Check-ins always pin your real device location.
          </div>
        ) : null}
        {note.trim() ? (
          <p className="text-muted-foreground">
            <strong className="text-foreground">Message:</strong> {note.trim()}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-muted-foreground">
          <span>Visible for {draftMinutes} min · No continuous live tracking</span>
          {directionsPreviewUrl ? (
            <a
              href={directionsPreviewUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-primary underline"
            >
              Directions preview
            </a>
          ) : (
            <span>Directions link included</span>
          )}
        </div>
      </div>
      {noteField}
    </div>
  );

  return <div ref={containerRef} className="scroll-mb-64 pb-36">
    {resolvingSuggested && !choices.length && !emptyCircle && !missingCircles.length ? (
      <LocationChatActionCard
        model={{
          phase: "result",
          title: "Private check-in",
          status: "Checking recipients…",
        }}
        busy
      />
    ) : null}
    {missingCircles.length > 0 && !choices.length && !showManualPicker ? (
      <LocationChatActionCard
        model={{
          phase: "recovery",
          title: `Circle “${missingCircles.join(", ")}” doesn’t exist`,
          description: `You don’t have a Circle named ${missingCircles.join(", ")}. Nothing was sent. You can pick an existing Circle or connection instead.`,
          actions: [
            { id: "choose-other", label: "Pick an existing circle or connection", variant: "primary" },
            { id: "cancel", label: "Cancel" },
          ],
        }}
        onRecover={(action) => {
          if (action === "choose-other") {
            setShowManualPicker(true);
            return;
          }
          if (action === "cancel") {
            setCancelled(true);
            setMissingCircles([]);
            onConversationText?.("Cancelled. No check-in was sent.");
          }
        }}
      />
    ) : null}
    {contextualCircles.length > 0 && !choices.length && !emptyCircle && !missingCircles.length && !showManualPicker && !resolvingSuggested ? (
      <LocationChatActionCard
        model={{
          phase: "recovery",
          title: precheckGps?.mismatch && proposal.checkInPlace?.trim()
            ? `Check your check-in location (${proposal.checkInPlace.trim()})`
            : proposal.checkInPlace?.trim()
              ? `Check in at ${proposal.checkInPlace.trim()}`
              : "Private check-in",
          description: precheckGps?.mismatch && proposal.checkInPlace?.trim()
            ? `Heads up: your current device GPS is near ${precheckGps.detected}, which doesn’t look like “${proposal.checkInPlace.trim()}”. Check-ins always pin your real device location. Tap below if you still want to inform ${contextualCircles[0]!.name}, or pick someone else.`
            : `You have ${contextualCircles[0]!.name}. Tap below to inform them you reached ${proposal.checkInPlace?.trim() || "this place"}, or pick someone else.`,
          actions: [
            ...contextualCircles.map((circle, idx) => ({
              id: `circle:${circle.id}`,
              label: `Inform ${circle.name}`,
              variant: idx === 0 ? ("primary" as const) : ("secondary" as const),
            })),
            { id: "choose-other", label: "Choose someone else", variant: "secondary" },
            { id: "cancel", label: "Cancel" },
          ],
        }}
        onRecover={(action) => {
          if (action === "choose-other") {
            setShowManualPicker(true);
            return;
          }
          if (action === "cancel") {
            setCancelled(true);
            setContextualCircles([]);
            onConversationText?.("Cancelled. No check-in was sent.");
            return;
          }
          if (action.startsWith("circle:")) {
            const circleId = action.slice("circle:".length);
            const chosen = contextualCircles.find((item) => item.id === circleId);
            if (chosen) {
              setContextualCircles([]);
              setChoices([{ label: chosen.name, circleId: chosen.id, isTrustedCircle: chosen.isTrustedCircle }]);
            }
          }
        }}
      />
    ) : null}
    {emptyCircle && !choices.length ? (
      <LocationChatActionCard
        model={{
          phase: "recovery",
          title: `${emptyCircle.name} has no other members yet`,
          description: `Add members to ${emptyCircle.name} in Circles before checking in with this Circle, or choose someone else from your connections.`,
          actions: [
            {
              id: "add-members",
              label: "Add members",
              variant: "primary",
              href: `${ROUTES.ONE_LOCATION}?tab=people&action=circle&circleId=${encodeURIComponent(emptyCircle.id)}`,
            },
            { id: "choose-other", label: "Choose someone else", variant: "secondary" },
            { id: "cancel", label: "Cancel" },
          ],
        }}
        onRecover={(action) => {
          if (action === "choose-other") {
            setShowManualPicker(true);
            return;
          }
          if (action === "cancel") {
            setCancelled(true);
            setEmptyCircle(null);
            onConversationText?.("Cancelled. No check-in was sent.");
          }
        }}
      />
    ) : null}
    <div hidden={Boolean(choices.length) || resolvingSuggested || ((Boolean(emptyCircle) || missingCircles.length > 0 || contextualCircles.length > 0) && !showManualPicker)}>
      <LocationChatSharePicker checkIn token={token} ownerId={ownerId} busy={busy}
        suggestedPeople={proposal.people} suggestedCircles={proposal.circles}
        onBack={() => { setCancelled(true); onConversationText?.("Cancelled. No check-in was sent."); onBack(); }}
        onContinue={(_, targets) => {
          pickedFromManualPickerRef.current = true;
          setEmptyCircle(null);
          setShowManualPicker(false);
          setChoices(targets);
        }} />
    </div>
    {succeeded.length ? <LocationChatActionCard model={{
      phase: checkInEnded ? "result" : "active",
      title: checkInEnded ? "Check-in ended" : "Check-in sent",
      status: checkInEnded ? "Check-in ended. Nobody can see this check-in now." : undefined,
      canStop: Boolean(sentGrantIds.length && !checkInEnded),
      stopLabel: "End check-in",
      actions: !checkInEnded && settledReceipt?.directionsUrl
        ? [{ id: "directions", label: "Directions", href: settledReceipt.directionsUrl, variant: "secondary" }]
        : undefined,
      facts: [
        { label: "Recipients", value: succeeded.map(({ person }) => person.displayName).join(", ") },
        ...(proposal.checkInPlace?.trim() ? [{ label: "Place", value: proposal.checkInPlace.trim() }] : []),
        ...(settledReceipt?.endsAt ? [{ label: "Visible until", value: settledReceipt.endsAt }] : []),
        ...(settledReceipt?.note ? [{ label: "Message", value: settledReceipt.note }] : []),
      ],
      error: !review ? error : undefined,
    }} busy={busy} onStop={(event) => {
      if (!event.nativeEvent.isTrusted || !sentGrantIds.length) return;
      void run(async (isCurrent) => {
        for (const grantId of sentGrantIds) {
          await OneLocationService.revokeGrant({ vaultOwnerToken: token, grantId });
        }
        onChanged();
        if (!isCurrent()) return;
        setCheckInEnded(true);
        setSentGrantIds([]);
        onConversationText?.("Ended your private check-in. Nobody can see it now.");
      });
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
            { label: "Recipients", value: recipientDisplayLabel },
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
          void run(async (isCurrent) => {
            const capturedMs = Date.parse(pending.point.capturedAt);
            const freshPoint = Number.isFinite(capturedMs) && Date.now() - capturedMs <= 45_000
              ? pending.point
              : await capturePoint();
            if (!isCurrent()) return;
            await executeCheckInDelivery(freshPoint, pending.minutes, isCurrent);
          });
        }}
      />
    ) : null}
    {choices.length && !review && !placeMismatch && !succeeded.length ? <LocationChatActionCard model={{
      phase: "review",
      title: precheckGps?.mismatch ? "Check your check-in location" : "Private check-in",
      subject: {
        label: recipientDisplayLabel,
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
      duration: { kind: "duration", label: "Pin visible for", options: [...new Set([15, 30, 60, 120, draftMinutes])].sort((a, b) => a - b), minutes: draftMinutes },
    }} busy={busy || expandingAudience} map={receiverPreview} onDismiss={() => { setCancelled(true); setChoices([]); clearReview(); onConversationText?.("Cancelled. No check-in was sent."); onBack(); }} onConfirm={(input, event) => {
      if (!event.nativeEvent.isTrusted) return;
      const minutes = input.durationMinutes ?? draftMinutes;
      setDraftMinutes(minutes);
      void run(async (isCurrent) => {
        const precheckCapturedMs = precheckGps?.point ? Date.parse(precheckGps.point.capturedAt) : NaN;
        const precheckAgeMs = Number.isFinite(precheckCapturedMs) ? Date.now() - precheckCapturedMs : Infinity;
        let permissionGranted = true;
        if (precheckGps?.point && typeof OneLocationService.getPermissionState === "function") {
          const perm = await OneLocationService.getPermissionState().catch(() => null);
          if (!isCurrent()) return;
          if (perm && perm.state !== "granted") permissionGranted = false;
        }
        const canReusePrecheck = Boolean(
          precheckGps?.point &&
          permissionGranted &&
          precheckAgeMs >= 0 &&
          precheckAgeMs <= 2 * 60_000,
        );
        let point: PlainLocationPoint;
        if (canReusePrecheck) {
          point = precheckGps!.point;
        } else {
          try {
            point = await capturePoint();
          } catch (captureError) {
            const issue = chatLocationPermissionIssue(captureError);
            const isDeniedOrBlocked = issue === "denied" || issue === "services-off";
            if (
              !isDeniedOrBlocked &&
              permissionGranted &&
              precheckGps?.point &&
              precheckAgeMs >= 0 &&
              precheckAgeMs <= 5 * 60_000
            ) {
              point = precheckGps.point;
            } else {
              throw captureError;
            }
          }
        }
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
        const reviewAgeMs = Date.now() - Date.parse(review.point.capturedAt);
        if (!review.confirmedAt && (!Number.isFinite(reviewAgeMs) || reviewAgeMs > 55_000)) {
          clearReview();
          throw new Error("The preview expired. Capture your current location again.");
        }
        const needsRecapture = !Number.isFinite(reviewAgeMs) || reviewAgeMs > 45_000;
        const [, fresh] = await Promise.all([
          needsRecapture
            ? captureChatLocation()
            : typeof OneLocationService.getPermissionState === "function"
              ? OneLocationService.getPermissionState().then((perm) => {
                  if (perm?.state === "denied") throw new Error("Location permission was denied.");
                })
              : Promise.resolve(),
          loadAudience(token, ownerId, choices),
        ]);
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
