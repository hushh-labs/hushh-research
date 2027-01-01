"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";

import { LocationChatActionCard } from "@/components/agent/location-chat-action/location-chat-action-card";
import { captureChatLocation } from "@/components/agent/location-chat-action/location-chat-permission";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { dispatchFeedStateChanged } from "@/lib/feed/feed-events";
import {
  LocationAccountSettingsResource,
  locationSettingsErrorCode,
  pauseLocationUpdates,
  resumeLocationUpdates,
  updateLocationAccountSettings,
} from "@/lib/location/account-settings";
import { coarsenPoint } from "@/lib/location/coarsen";
import {
  checkGeofenceArrivalNow,
  dispatchLocationGeofencesChanged,
} from "@/lib/location/geofence-monitor";
import { indexRecipientsByUserId } from "@/lib/location/publisher";
import { formatCircleSkipReason } from "@/lib/one-location/circle-invite-contract";
import { encryptLocationForRecipient } from "@/lib/one-location/encryption";
import {
  readOneLocationControlState,
  subscribeOneLocationControlState,
  updateOneLocationControlState,
} from "@/lib/one-location/location-control-state";
import { isSmsTriggeredGrant } from "@/lib/one-location/notifications";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { OneLocationService } from "@/lib/one-location/service";
import { clearSosIncident } from "@/lib/one-location/sos-incident";
import { isSosShareReadyRecipient } from "@/lib/one-location/sos-trigger";
import type {
  EmergencyTestResponse,
  OneLocationAccessRequest,
  OneLocationActivityEvent,
  OneLocationCircleSummary,
  OneLocationEncryptedEnvelope,
  OneLocationGeofenceRule,
  OneLocationGrant,
  OneLocationPublicInvite,
  OneLocationRecipient,
} from "@/lib/one-location/types";
import {
  isLocationProposalDismissed,
  markLocationProposalDismissed,
  markLocationProposalSettled,
  readLocationProposalSettlement,
} from "@/lib/agent/location-chat-cache-store";
import {
  formatPersonDisplayCase,
  directoryMatchNote,
  directoryRequestTargets,
  resolveUnconnectedLocationPeople,
  directoryPersonLabel,
  uncheckedPeopleNote,
  sendChatConnectionRequest,
  type DirectoryPersonMatch,
} from "@/lib/agent/location-people-resolution";
import type { MainLocationProposal } from "@/lib/agent/main-chat-location-contract";
import { formatLocationClockTime } from "@/lib/agent/main-chat-location-conversation";
import { buildInviteToOneShare } from "@/lib/connect/invite-to-one";
import { shareLink } from "@/lib/share/share-link";

export function isE2eLocationAction(proposal: MainLocationProposal): boolean {
  if (proposal.action === "stop" && proposal.stopAll === true) return true;
  if (
    proposal.action === "manage_settings" &&
    (proposal.precision != null ||
      proposal.neverShareHistory === true ||
      proposal.sharingState === "off")
  ) {
    return true;
  }
  if (proposal.action === "manage_circles" && proposal.circleMemberOp != null) {
    return true;
  }
  if (
    proposal.action === "sms_contacts" &&
    Boolean(proposal.people?.length || proposal.circles?.length)
  ) {
    return true;
  }
  if (
    proposal.action === "manage_links" &&
    (proposal.stopAll === true || Boolean(proposal.taskLabel))
  ) {
    return true;
  }
  return (
    proposal.action === "withdraw_request" ||
    proposal.action === "pause_updates" ||
    proposal.action === "emergency_share" ||
    proposal.action === "sos_stop" ||
    proposal.action === "sos_test" ||
    proposal.action === "sharing_history" ||
    proposal.action === "forget_location_history" ||
    proposal.action === "set_geofence" ||
    proposal.action === "manage_geofences" ||
    proposal.action === "block_location_peer" ||
    proposal.action === "refer_location_share" ||
    proposal.action === "stop_viewing" ||
    proposal.action === "invite_to_one"
  );
}

type Props = {
  proposal: MainLocationProposal;
  ownerId: string;
  token: string;
  vaultKey?: string | null;
  allowReview: boolean;
  onConversationText?: (text: string) => void;
  onFinished?: (finished: boolean) => void;
  onStartSmsAlert?: (note?: string) => void;
};

function normalizeLabel(value: string): string {
  return value.trim().toLocaleLowerCase().replace(/\s+/g, " ");
}

function compactLabel(value: string): string {
  return normalizeLabel(value).replace(/[^a-z0-9]/g, "");
}

function mergeLocationRecipients(
  primary: OneLocationRecipient[] | undefined,
  secondary: OneLocationRecipient[] | undefined,
  ownerId: string,
): OneLocationRecipient[] {
  const byId = new Map<string, OneLocationRecipient>();
  for (const rec of [...(secondary ?? []), ...(primary ?? [])]) {
    if (!rec?.userId || rec.userId === ownerId) continue;
    const prev = byId.get(rec.userId);
    if (!prev) {
      byId.set(rec.userId, rec);
    } else {
      byId.set(rec.userId, {
        ...prev,
        ...rec,
        displayName: rec.displayName?.trim() || prev.displayName,
        canReceiveLocation: Boolean(rec.canReceiveLocation || prev.canReceiveLocation),
        keyId: rec.keyId || prev.keyId,
        publicKeyJwk: rec.publicKeyJwk || prev.publicKeyJwk,
        maskedPhone: rec.maskedPhone || prev.maskedPhone,
      });
    }
  }
  return Array.from(byId.values());
}

/** What tells this person apart. Never an internal id. */
function peerDetail(peer: OneLocationRecipient, peers: readonly OneLocationRecipient[]): string {
  const known = peer.maskedPhone || peer.profileHeadline;
  if (known) return known;
  const same = peers.filter((other) => normalizeLabel(other.displayName) === normalizeLabel(peer.displayName));
  return same.length > 1 ? `${same.indexOf(peer) + 1} of ${same.length}` : "";
}

function unclearPeopleNote(unclear: readonly { name: string; peers: readonly OneLocationRecipient[] }[]): string {
  const parts = unclear.map(({ name, peers }) => `${peers.length} people who match ${name}`);
  return `You’re connected with ${parts.join(" and ")}. Choose who you mean below.`;
}

function formatDurationMinutes(hours: number): string {
  const mins = Math.round(hours * 60);
  if (mins < 60) return `${mins} minutes`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${h}h ${rem}m` : h === 1 ? "1 hour" : `${h} hours`;
}

function formatCircleMemberAddOutcome(params: {
  circleName: string;
  createdNew: boolean;
  peers: Array<{ userId: string; displayName: string }>;
  result: {
    added: string[];
    invited: string[];
    skipped: string[];
    skippedReasons: Record<string, string>;
  };
  unmatchedNames?: string[];
}): { title: string; message: string } {
  const { circleName, createdNew, peers, result, unmatchedNames = [] } = params;
  const nameById = new Map(peers.map((peer) => [peer.userId, peer.displayName]));
  const nameOf = (userId: string) => nameById.get(userId) || "Someone";
  const addedNames = result.added.map(nameOf);
  const invitedNames = result.invited.map(nameOf);
  const skippedDetails = [
    ...result.skipped.map(
      (userId) => `${nameOf(userId)} (${formatCircleSkipReason(result.skippedReasons[userId])})`,
    ),
    ...unmatchedNames.map((name) => `${name} (Not found in connections)`),
  ];

  if (createdNew) {
    if (addedNames.length > 0 && !invitedNames.length && !skippedDetails.length) {
      return {
        title: "Circle created",
        message: `Created ${circleName} Circle and added ${addedNames.join(", ")}.`,
      };
    }
    const parts: string[] = [];
    if (addedNames.length > 0) parts.push(`added ${addedNames.join(", ")}`);
    if (invitedNames.length > 0) {
      parts.push(`sent an invitation to ${invitedNames.join(", ")} (they join if they accept)`);
    }
    if (skippedDetails.length > 0) parts.push(`skipped ${skippedDetails.join(", ")}`);
    return {
      title: "Circle created",
      message: parts.length
        ? `Created ${circleName} Circle: ${parts.join("; ")}.`
        : `Created ${circleName} Circle.`,
    };
  }

  if (addedNames.length > 0 && !invitedNames.length && !skippedDetails.length) {
    return {
      title: "Added to Circle",
      message: `Added ${addedNames.join(", ")} to ${circleName}.`,
    };
  }
  if (!addedNames.length && invitedNames.length > 0 && !skippedDetails.length) {
    return {
      title: "Invitation sent",
      message: `Sent a Circle invitation to ${invitedNames.join(", ")} for ${circleName}. They join if they accept.`,
    };
  }
  if (!addedNames.length && !invitedNames.length && skippedDetails.length > 0) {
    return {
      title: "Could not add to Circle",
      message: `Could not add anyone to ${circleName}: ${skippedDetails.join(", ")}.`,
    };
  }
  const parts: string[] = [];
  if (addedNames.length > 0) parts.push(`Added ${addedNames.join(", ")} to ${circleName}`);
  if (invitedNames.length > 0) {
    parts.push(`Sent an invitation to ${invitedNames.join(", ")} (they join if they accept)`);
  }
  if (skippedDetails.length > 0) parts.push(`Skipped ${skippedDetails.join(", ")}`);
  return {
    title: addedNames.length > 0 ? "Added to Circle" : "Circle updated",
    message: parts.length ? `${parts.join(". ")}.` : `Updated ${circleName}.`,
  };
}

function LocationControlReview({
  proposal, token, ownerId, allowReview, onConversationText, onFinished, announce,
}: Props & { announce: () => void }) {
  const pause = proposal.action === "pause_updates";
  const hours = proposal.durationHours ?? 1;
  const title = pause ? "Pause location updates" : "Stop SMS alert";
  const [busy, setBusy] = useState(
    () => allowReview && proposal.action === "sms_contacts",
  );
  const [receipt, setReceipt] = useState<{ title?: string; text: string; until?: string }>();
  const [uncertain, setUncertain] = useState(false);
  const [activeSmsRecipientNames, setActiveSmsRecipientNames] = useState<string[]>([]);
  const onConversationTextRef = useRef(onConversationText);
  onConversationTextRef.current = onConversationText;
  const invalidPause = pause && (!Number.isFinite(hours) || hours < 0.25 || hours > 24 || proposal.durationMode === "until_stopped");
  const pausedHere = useRef(false);
  useLayoutEffect(() => {
    if (!receipt?.until || !pausedHere.current) return;
    // Once this pause ends elsewhere, a later device pause belongs to a different action.
    return subscribeOneLocationControlState(ownerId, state => {
      if (!state.paused) pausedHere.current = false;
    });
  }, [ownerId, receipt]);
  const authority = useRef<{ token: string } | null>(null);
  const changeRef = useRef<(resume: boolean) => Promise<void>>(async () => undefined);
  // Consume the reviewed action before dispatch. Only a verified pause can
  // offer a separate Resume, even while React is still rendering the receipt.
  const available = useRef<"confirm" | "resume" | null>("confirm");

  // Retire in-flight callbacks even if the same owner later reopens review.
  useLayoutEffect(() => {
    authority.current = allowReview ? { token } : null;
    return () => { authority.current = null; };
  }, [allowReview, token]);

  // Read-only active SOS check so users with no active Save My Soul alert are
  // informed directly instead of prompted with a destructive stop confirmation.
  // Fails safe (keeps review card) if state lookup fails or omits ownerGrants.
  useEffect(() => {
    if (pause || !allowReview || available.current !== "confirm") return;
    const review = authority.current;
    if (!review) return;
    let active = true;
    void (async () => {
      try {
        const state = await OneLocationService.getState(token);
        if (!active || authority.current !== review || available.current !== "confirm") return;
        if (!state || !Array.isArray(state.ownerGrants)) return;
        const nowMs = Date.now();
        const activeSos = state.ownerGrants.filter(
          (grant) =>
            grant.ownerUserId === ownerId &&
            grant.status === "active" &&
            (!grant.expiresAt || Date.parse(grant.expiresAt) > nowMs) &&
            isSmsTriggeredGrant(grant),
        );
        if (activeSos.length === 0) {
          available.current = null;
          const msg = "You have no active SMS alert right now.";
          setReceipt({ title: "SMS alert", text: msg });
          onConversationTextRef.current?.(msg);
        } else {
          const names = Array.from(
            new Set(
              activeSos
                .map((grant) => grant.recipientDisplayName?.trim())
                .filter((name): name is string => Boolean(name)),
            ),
          );
          if (names.length > 0) setActiveSmsRecipientNames(names);
        }
      } catch {
        // Fail-safe: keep Stop SMS alert review card available on status read error.
      }
    })();
    return () => {
      active = false;
    };
  }, [allowReview, ownerId, pause, token]);

  useEffect(() => {
    onFinished?.(!allowReview || invalidPause || uncertain || Boolean(receipt));
  }, [allowReview, invalidPause, onFinished, receipt, uncertain]);

  // Pausing hides the owner's updates, so asking for it is enough. Resuming still needs a tap.
  const pausesOnRequest = pause && proposal.autoExecute === true && allowReview && !invalidPause;
  useEffect(() => {
    if (pausesOnRequest && available.current === "confirm") void changeRef.current(false);
  }, [pausesOnRequest]);

  if (!allowReview) return null;
  if (uncertain) return <LocationChatActionCard model={{
    phase: "recovery", title: "Change unconfirmed",
    description: "Check Location for the current status.", actions: [],
  }} />;
  if (invalidPause) {
    return <LocationChatActionCard model={{ phase: "result", title, error: "Choose a pause between 15 minutes and 24 hours." }} />;
  }

  function canReview(event?: MouseEvent<HTMLButtonElement>) {
    return authority.current?.token === token && event?.nativeEvent.isTrusted &&
      !event.currentTarget.closest("[hidden]") && document.visibilityState !== "hidden";
  }

  async function apply(event: MouseEvent<HTMLButtonElement>, resume = false) {
    if (canReview(event)) await change(resume);
  }

  async function change(resume: boolean) {
    const review = authority.current;
    if (!review) return;
    if (available.current !== (resume ? "resume" : "confirm")) return;
    available.current = null;
    setBusy(true);
    try {
      if (pause) {
        const settings = resume ? await resumeLocationUpdates(token) : await pauseLocationUpdates(token, hours);
        if (authority.current !== review) return;
        const until = settings.paused_until ?? undefined;
        const confirmed = resume
          ? settings.is_paused === false && settings.paused_until === null
          : settings.is_paused === true && until && Date.parse(until) > Date.now();
        if (settings.user_id !== ownerId || !confirmed) {
          throw new Error("Location pause was not confirmed");
        }
        // An account-level Resume must not clear an independent device pause.
        if (!resume) pausedHere.current = !readOneLocationControlState(ownerId).paused;
        LocationAccountSettingsResource.write(ownerId, settings);
        if (pausedHere.current) {
          updateOneLocationControlState(ownerId, current => ({ ...current, paused: !resume }));
        }
        const stillPausedOnDevice = readOneLocationControlState(ownerId).paused;
        const text = resume
          ? stillPausedOnDevice
            ? "The timed pause ended. Updates are still paused on this device."
            : "Location updates resumed."
          : `Location updates paused for ${formatDurationMinutes(hours)}. Active shares remain intact.`;
        setReceipt({
          title: resume
            ? stillPausedOnDevice
              ? "Timed pause ended"
              : "Updates resumed"
            : undefined,
          text,
          until: resume ? undefined : until,
        });
        onConversationText?.(text);
        announce();
        if (!resume && authority.current === review) available.current = "resume";
      } else {
        const preState =
          typeof OneLocationStateResource.peek === "function"
            ? OneLocationStateResource.peek(ownerId)?.data ?? null
            : null;
        const nowMs = Date.now();
        const smsRecipientNames = Array.from(
          new Set(
            (preState?.ownerGrants ?? [])
              .filter(
                (grant) =>
                  grant.ownerUserId === ownerId &&
                  grant.status === "active" &&
                  isSmsTriggeredGrant(grant) &&
                  (!grant.expiresAt || Date.parse(grant.expiresAt) > nowMs),
              )
              .map((grant) => grant.recipientDisplayName?.trim())
              .filter((name): name is string => Boolean(name)),
          ),
        );
        const result = await OneLocationService.stopEmergencySos(token);
        if (authority.current !== review) return;
        const { revokedCount, revokedGrantIds, notifiedRecipients, notifiedRecipientNames } = result;
        if (result.status !== "sos_stopped" || !Array.isArray(revokedGrantIds) ||
            revokedGrantIds.length !== revokedCount || new Set(revokedGrantIds).size !== revokedCount ||
            revokedGrantIds.some(id => typeof id !== "string" || !id.trim()) ||
            !Number.isSafeInteger(notifiedRecipients) || notifiedRecipients < 0 || notifiedRecipients > revokedCount) {
          throw new Error("Emergency stop was not confirmed");
        }
        clearSosIncident();
        const safeClock = formatLocationClockTime(new Date().toISOString());
        const resolvedNotifiedNames = Array.from(
          new Set(
            [
              ...(Array.isArray(notifiedRecipientNames) ? notifiedRecipientNames : []),
              ...activeSmsRecipientNames,
              ...smsRecipientNames,
            ]
              .map((name) => name.trim())
              .filter(Boolean),
          ),
        );
        const notifiedLabel = resolvedNotifiedNames.length
          ? `${resolvedNotifiedNames.join(", ")} notified you are safe (${safeClock}).`
          : `Your SMS contacts notified you are safe (${safeClock}).`;
        const text = result.revokedCount > 0
          ? `SMS alert stopped (${result.revokedCount} active ${result.revokedCount === 1 ? "share" : "shares"} ended).${result.notifiedRecipients > 0 ? ` ${notifiedLabel}` : ""}`
          : "No active SMS alert was running.";
        setReceipt({ text });
        onConversationText?.(text);
        announce();
      }
    } catch {
      setUncertain(true);
    } finally {
      setBusy(false);
      if (authority.current !== review) setUncertain(true);
    }
  }

  changeRef.current = change;

  if (receipt) return <LocationChatActionCard
    model={{
      phase: "result", title: receipt.until ? "Location updates paused" : (receipt.title ?? "Location"),
      status: receipt.text, endAt: receipt.until,
      actions: receipt.until ? [{ id: "resume", label: "Resume now", variant: "primary" }] : undefined,
    }}
    busy={busy}
    onRecover={(id, event) => { if (id === "resume") void apply(event, true); }}
  />;

  return <LocationChatActionCard
    model={{
      phase: "review", title,
      description: pause
        ? `Pause updates for ${formatDurationMinutes(hours)}. Active shares stay in place. The account pause ends automatically.`
        : activeSmsRecipientNames.length > 0
          ? `End emergency location sharing and notify ${activeSmsRecipientNames.join(", ")} that you are safe.`
          : "End emergency location sharing and notify your SMS contacts that you are safe.",
      confirmLabel: pause ? "Pause updates" : "Stop SMS alert",
    }}
    busy={busy}
    onDismiss={(event?: MouseEvent<HTMLButtonElement>) => {
      if (available.current !== "confirm" || !canReview(event)) return;
      available.current = null;
      setReceipt({ text: "Cancelled." });
      onConversationText?.("Cancelled.");
    }}
    onConfirm={(_, event) => void apply(event)}
  />;
}

export function LocationChatE2eActions({
  proposal,
  ownerId,
  token,
  vaultKey,
  allowReview,
  onConversationText,
  onFinished,
  onStartSmsAlert,
}: Props) {
  const [busy, setBusy] = useState(
    () => allowReview && proposal.action === "sms_contacts",
  );
  const [error, setError] = useState<string>();
  const [ruleErrors, setRuleErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<string>();
  const [resultTitle, setResultTitle] = useState<string>();
  const [createdCircle, setCreatedCircle] = useState<{ id: string; name: string } | null>(null);
  const [smsContactIds, setSmsContactIds] = useState<string[]>([]);
  const [pendingOutgoingRequests, setPendingOutgoingRequests] = useState<OneLocationAccessRequest[]>([]);
  const [turnOffNeedsSosConfirm, setTurnOffNeedsSosConfirm] = useState(false);
  const [historyEvents, setHistoryEvents] = useState<OneLocationActivityEvent[]>([]);
  const [rules, setRules] = useState<OneLocationGeofenceRule[]>([]);
  const [matchedPeers, setMatchedPeers] = useState<OneLocationRecipient[]>([]);
  const [unmatchedPeople, setUnmatchedPeople] = useState<string[]>([]);
  const [directoryMatches, setDirectoryMatches] = useState<DirectoryPersonMatch[]>([]);
  const [uncheckedPeople, setUncheckedPeople] = useState<string[]>([]);
  const [notOnHusshPeople, setNotOnHusshPeople] = useState<string[]>([]);
  const [sendingConnectUserId, setSendingConnectUserId] = useState<string | null>(null);
  const [sentConnectUserIds, setSentConnectUserIds] = useState<string[]>([]);
  const [chosenMatchIds, setChosenMatchIds] = useState<string[]>([]);
  const directoryTargets = directoryRequestTargets(directoryMatches, chosenMatchIds);
  const [inviteCopiedNotice, setInviteCopiedNotice] = useState<string | null>(null);
  const [existingCircleMemberIds, setExistingCircleMemberIds] = useState<string[]>([]);
  const [candidatePeers, setCandidatePeers] = useState<OneLocationRecipient[]>([]);
  // Several connections share a spoken name: nothing runs until the owner picks one.
  const [unclearPeople, setUnclearPeople] = useState<{ name: string; peers: OneLocationRecipient[] }[]>([]);
  const [chosenPeerIds, setChosenPeerIds] = useState<string[]>([]);
  const [matchedCircle, setMatchedCircle] = useState<OneLocationCircleSummary | null>(null);
  const [activeLinks, setActiveLinks] = useState<OneLocationPublicInvite[]>([]);
  const [matchedIncomingGrant, setMatchedIncomingGrant] = useState<OneLocationGrant | null>(null);
  const [sosTestResult, setSosTestResult] = useState<EmergencyTestResponse | null>(null);
  const [resolvedPlace, setResolvedPlace] = useState<{
    placeLabel: string;
    placeKind: "public_place" | "saved_home";
    publicPlaceId?: string | null;
    publicLat?: number | null;
    publicLng?: number | null;
  } | null>(null);
  const savedSettlement = readLocationProposalSettlement(ownerId, proposal.id);
  const [settled, setSettled] = useState(() => Boolean(savedSettlement));
  const [activeSmsCountOnStopAll, setActiveSmsCountOnStopAll] = useState(0);
  const [stopAllRecipientNames, setStopAllRecipientNames] = useState<string[]>([]);
  const [stopAllSmsRecipientNames, setStopAllSmsRecipientNames] = useState<string[]>([]);
  const [stopAllNearbyPlace, setStopAllNearbyPlace] = useState<string | null>(null);
  const [stopAllLinkCount, setStopAllLinkCount] = useState(0);
  const [emergencyRecipientNames, setEmergencyRecipientNames] = useState<string[]>([]);
  const [emergencyPreviewPlace, setEmergencyPreviewPlace] = useState<string | null>(null);
  const [loadingLinks, setLoadingLinks] = useState(
    () => proposal.action === "manage_links" && allowReview && !savedSettlement,
  );
  const [linksRetryTick, setLinksRetryTick] = useState(0);
  const [emergencyStopped, setEmergencyStopped] = useState(false);
  const [dismissed, setDismissed] = useState(() =>
    !onConversationText && isLocationProposalDismissed(ownerId, proposal.id),
  );

  // Persist completed results across tab switches & remounts so settled cards never resurrect live buttons.
  useEffect(() => {
    const persisted = readLocationProposalSettlement(ownerId, proposal.id);
    if (persisted) {
      if (persisted.title) setResultTitle((prev) => prev ?? persisted.title);
      setStatus((prev) => prev ?? persisted.status);
      setSettled(true);
    }
  }, [proposal.id, ownerId]);

  useEffect(() => {
    if (settled && status) {
      markLocationProposalSettled(ownerId, proposal.id, { title: resultTitle, status });
    }
  }, [ownerId, proposal.id, resultTitle, settled, status]);

  const control = proposal.action === "pause_updates" || proposal.action === "sos_stop";
  const [checkingStopAll, setCheckingStopAll] = useState(() =>
    Boolean(
      proposal.action === "stop" &&
        proposal.stopAll &&
        allowReview &&
        !control &&
        !(!onConversationText && isLocationProposalDismissed(ownerId, proposal.id)),
    ),
  );
  const isReadOnlyAction =
    proposal.action === "sharing_history" ||
    proposal.action === "manage_geofences" ||
    proposal.action === "stop_viewing";

  useEffect(() => {
    if (!control) onFinished?.(Boolean(settled || dismissed || !allowReview || isReadOnlyAction));
  }, [allowReview, control, dismissed, isReadOnlyAction, onFinished, settled]);

  const dismiss = useCallback(() => {
    if (!onConversationText) {
      markLocationProposalDismissed(ownerId, proposal.id);
    }
    setDismissed(true);
    onConversationText?.("Cancelled.");
  }, [onConversationText, ownerId, proposal.id]);

  const announce = useCallback(() => {
    OneLocationStateResource.invalidate(ownerId);
    CacheSyncService.onOneLocationStateMutated(ownerId, ["workspace"]);
    dispatchFeedStateChanged("arrived");
  }, [ownerId]);

  const proposalRef = useRef(proposal);
  proposalRef.current = proposal;
  const onConversationTextRef = useRef(onConversationText);
  onConversationTextRef.current = onConversationText;

  const commitSettlement = useCallback(
    (
      msg: string,
      options?: {
        title?: string;
        proposalId?: string;
        notifyConversation?: boolean;
        notifyChanged?: boolean;
      },
    ) => {
      const targetId = options?.proposalId ?? proposalRef.current.id;
      markLocationProposalSettled(ownerId, targetId, {
        ...(options?.title ? { title: options.title } : {}),
        status: msg,
      });
      if (options?.title !== undefined) {
        setResultTitle(options.title);
      }
      setStatus(msg);
      setSettled(true);
      if (options?.notifyConversation !== false) {
        onConversationTextRef.current?.(msg);
      }
      if (options?.notifyChanged) {
        announce();
      }
    },
    [announce, ownerId],
  );
  const commitSettlementRef = useRef(commitSettlement);
  commitSettlementRef.current = commitSettlement;

  async function withdrawRequest(request: { id: string; ownerDisplayName?: string | null }) {
    await OneLocationService.withdrawRequest({ vaultOwnerToken: token, requestId: request.id });
    const msg = `Cancelled your location request to ${request.ownerDisplayName || proposal.people?.[0] || "this contact"}.`;
    commitSettlement(msg, { title: "Location request cancelled", notifyChanged: true });
  }
  const withdrawRequestRef = useRef(withdrawRequest);
  withdrawRequestRef.current = withdrawRequest;

  // Sharing less runs on the owner's own request. A running SMS alert still brings the card back.
  const saveSettingsRef = useRef<() => Promise<void>>(async () => undefined);
  const savedOnRequest = useRef(false);
  const savesOnRequest = proposal.action === "manage_settings" && proposal.autoExecute === true && allowReview && !settled;
  useEffect(() => {
    if (!savesOnRequest || savedOnRequest.current) return;
    savedOnRequest.current = true;
    void saveSettingsRef.current();
  }, [savesOnRequest]);
  const proposalEffectKey = JSON.stringify([
    proposal.id,
    proposal.action,
    proposal.stopAll ?? null,
    proposal.taskLabel ?? null,
    proposal.historyDays ?? null,
    proposal.circleMemberOp ?? null,
    proposal.newCircleName ?? null,
    proposal.smsContactOp ?? null,
    proposal.sourceOwner ?? null,
    proposal.geofencePlace ?? null,
    proposal.geofencePlaceKind ?? null,
    proposal.people ?? null,
    proposal.circles ?? null,
  ]);

  useEffect(() => {
    if (control) return;
    let active = true;
    const currentProposal = proposalRef.current;
    const emitConversationText = (text: string) => onConversationTextRef.current?.(text);
    async function runInitial() {
      setError(undefined);
      if (currentProposal.action === "stop" && currentProposal.stopAll) {
        if (
          !allowReview ||
          Boolean(readLocationProposalSettlement(ownerId, currentProposal.id)) ||
          (!onConversationTextRef.current && isLocationProposalDismissed(ownerId, currentProposal.id))
        ) {
          setCheckingStopAll(false);
          return;
        }
        setCheckingStopAll(true);
        let hasActiveShares = true;
        let statusVerified = false;
        let activeSmsCount = 0;
        let resolvedRecipientNames: string[] = [];
        let resolvedSmsNames: string[] = [];
        let resolvedNearbyPlace: string | null = null;
        let resolvedLinkCount = 0;
        try {
          const [stateSettled, nearbySettled] = await Promise.allSettled([
            OneLocationService.getState(token),
            typeof OneLocationService.getNearbyPresence === "function"
              ? OneLocationService.getNearbyPresence({ vaultOwnerToken: token })
              : Promise.resolve({ presence: null }),
          ]);
          if (!active) return;
          const nearbyPresence =
            nearbySettled.status === "fulfilled" ? nearbySettled.value?.presence : null;
          if (
            nearbyPresence &&
            nearbyPresence.status === "active" &&
            (!nearbyPresence.expiresAt || Date.parse(nearbyPresence.expiresAt) > Date.now())
          ) {
            resolvedNearbyPlace = nearbyPresence.placeLabel?.trim() || "Nearby check-in";
            setStopAllNearbyPlace(resolvedNearbyPlace);
          } else {
            setStopAllNearbyPlace(null);
          }
          if (stateSettled.status === "fulfilled" && stateSettled.value && Array.isArray(stateSettled.value.ownerGrants)) {
            statusVerified = true;
            const state = stateSettled.value;
            const nowMs = Date.now();
            const allLiveGrants = state.ownerGrants.filter(
              (grant) =>
                grant.ownerUserId === ownerId &&
                grant.status === "active" &&
                (!grant.expiresAt || Date.parse(grant.expiresAt) > nowMs),
            );
            const liveSmsGrants = allLiveGrants.filter((grant) => isSmsTriggeredGrant(grant));
            activeSmsCount = liveSmsGrants.length;
            setActiveSmsCountOnStopAll(activeSmsCount);
            resolvedRecipientNames = Array.from(
              new Set(
                allLiveGrants
                  .map((grant) => grant.recipientDisplayName?.trim())
                  .filter((name): name is string => Boolean(name)),
              ),
            );
            resolvedSmsNames = Array.from(
              new Set(
                liveSmsGrants
                  .map((grant) => grant.recipientDisplayName?.trim())
                  .filter((name): name is string => Boolean(name)),
              ),
            );
            setStopAllRecipientNames(resolvedRecipientNames);
            setStopAllSmsRecipientNames(resolvedSmsNames);
            const liveLinks = Array.isArray(state.publicInvites)
              ? state.publicInvites.filter(
                  (invite) =>
                    (!invite.ownerUserId || invite.ownerUserId === ownerId) &&
                    invite.status === "active",
                )
              : [];
            resolvedLinkCount = liveLinks.length;
            setStopAllLinkCount(resolvedLinkCount);
            if (allLiveGrants.length === 0 && liveLinks.length === 0 && !resolvedNearbyPlace) {
              hasActiveShares = false;
              const msg = "You’re not actively sharing your location, any Save My Soul alerts, check-ins, or public links right now.";
              commitSettlementRef.current(msg, { proposalId: currentProposal.id, title: "Location sharing" });
            }
          }
        } catch {
          // Fail-safe: keep Stop all review card available if status read fails.
        } finally {
          if (active) setCheckingStopAll(false);
        }
        if (active && hasActiveShares) {
          // Ending an SMS alert tells people you are safe, so a running one always needs a tap.
          // Never auto-execute unless server state explicitly verified zero active SMS alerts.
          if (currentProposal.autoExecute === true && statusVerified && activeSmsCount === 0) {
            setBusy(true);
            try {
              const result = await OneLocationService.revokeAllOwnerGrants({
                vaultOwnerToken: token,
                includeSos: false,
                includePublicLinks: true,
                includeNearbyCheckIn: true,
              });
              let endedNearbyPlace = result.checkedOutPlace?.trim() || null;
              if (!endedNearbyPlace && resolvedNearbyPlace && typeof OneLocationService.checkoutNearby === "function") {
                await OneLocationService.checkoutNearby({ vaultOwnerToken: token }).catch(() => undefined);
                endedNearbyPlace = resolvedNearbyPlace;
              }
              if (!active) return;
              const namedRecipients = Array.from(
                new Set(
                  [
                    ...(Array.isArray(result.revokedRecipientNames) ? result.revokedRecipientNames : []),
                    ...resolvedRecipientNames,
                  ]
                    .map((name) => name.trim())
                    .filter(Boolean),
                ),
              );
              const namedSms = Array.from(
                new Set(
                  [
                    ...(Array.isArray(result.revokedSosRecipientNames) ? result.revokedSosRecipientNames : []),
                    ...resolvedSmsNames,
                  ]
                    .map((name) => name.trim())
                    .filter(Boolean),
                ),
              );
              const total = result.revokedCount + result.revokedLinkIds.length + (endedNearbyPlace ? 1 : 0);
              const summaryParts: string[] = [];
              if (result.revokedCount > 0) {
                summaryParts.push(
                  namedRecipients.length > 0
                    ? `Stopped ${result.revokedCount} active ${result.revokedCount === 1 ? "share" : "shares"} with ${namedRecipients.join(", ")}`
                    : `Stopped ${result.revokedCount} active ${result.revokedCount === 1 ? "share" : "shares"}`,
                );
              }
              if (namedSms.length > 0 || activeSmsCount > 0) {
                summaryParts.push(
                  namedSms.length > 0
                    ? `ended your Save My Soul alert (${namedSms.join(", ")} notified you are safe)`
                    : "ended your Save My Soul alert",
                );
              }
              if (endedNearbyPlace) {
                summaryParts.push(`ended your nearby check-in at ${endedNearbyPlace}`);
              }
              if (result.revokedLinkIds.length > 0) {
                summaryParts.push(
                  `revoked ${result.revokedLinkIds.length} public ${result.revokedLinkIds.length === 1 ? "link" : "links"}`,
                );
              }
              const msg =
                total === 0
                  ? "No active location shares, Save My Soul alerts, check-ins, or public links were running."
                  : `${summaryParts.join("; ")}. Nothing is sharing your location now.`;
              commitSettlementRef.current(msg, {
                proposalId: currentProposal.id,
                title: "Sharing stopped",
                notifyChanged: true,
              });
            } catch (err) {
              if (active) setError(err instanceof Error ? err.message : "Could not stop location shares.");
            } finally {
              if (active) setBusy(false);
            }
            return;
          }
          const scopeBits: string[] = [];
          if (resolvedRecipientNames.length > 0) {
            scopeBits.push(`sharing with ${resolvedRecipientNames.join(", ")}`);
          } else {
            scopeBits.push("all active location shares and check-ins");
          }
          if (activeSmsCount > 0) {
            scopeBits.push(
              `${activeSmsCount} active Save My Soul ${activeSmsCount === 1 ? "alert" : "alerts"}${resolvedSmsNames.length ? ` (${resolvedSmsNames.join(", ")})` : ""}`,
            );
          }
          if (resolvedNearbyPlace) {
            scopeBits.push(`nearby check-in at ${resolvedNearbyPlace}`);
          }
          if (resolvedLinkCount > 0) {
            scopeBits.push(`${resolvedLinkCount} public ${resolvedLinkCount === 1 ? "link" : "links"}`);
          }
          emitConversationText(`Review stopping ${scopeBits.join(", ")} below.`);
        }
        return;
      }

      if (currentProposal.action === "emergency_share") {
        if (!allowReview || Boolean(readLocationProposalSettlement(ownerId, currentProposal.id))) return;
        emitConversationText("Review starting Save My Soul (SMS) alert below.");
        try {
          const [state, directoryRecipients] = await Promise.all([
            OneLocationService.getState(token).catch(() => null),
            typeof OneLocationService.listRecipients === "function"
              ? OneLocationService.listRecipients(token).catch(() => [] as OneLocationRecipient[])
              : Promise.resolve([] as OneLocationRecipient[]),
          ]);
          if (!active) return;
          if (state) {
            const merged = mergeLocationRecipients(directoryRecipients, state.recipients, ownerId);
            const byId = indexRecipientsByUserId(merged);
            const smsIds = Array.isArray(state.smsContactUserIds) ? state.smsContactUserIds : [];
            const smsNames = smsIds
              .map((uid) => byId.get(uid)?.displayName?.trim())
              .filter((name): name is string => Boolean(name));
            const fallbackNames = merged
              .filter((rec) => rec.canReceiveLocation)
              .map((rec) => rec.displayName?.trim())
              .filter((name): name is string => Boolean(name));
            const uniqueNames = Array.from(new Set(smsNames.length ? smsNames : fallbackNames));
            setEmergencyRecipientNames(uniqueNames);
          }
          if (typeof OneLocationService.getPermissionState === "function") {
            const perm = await OneLocationService.getPermissionState().catch(() => null);
            if (active && perm?.state === "granted" && typeof OneLocationService.captureCurrentPosition === "function") {
              const point = await OneLocationService.captureCurrentPosition({
                maxAgeMs: 60_000,
                fastNetworkFallback: true,
              }).catch(() => null);
              if (active && point) {
                let placeLabel = `${point.latitude.toFixed(4)}, ${point.longitude.toFixed(4)}`;
                if (typeof OneLocationService.reverseGeocode === "function") {
                  const geo = await OneLocationService.reverseGeocode({
                    vaultOwnerToken: token,
                    lat: point.latitude,
                    lng: point.longitude,
                  }).catch(() => null);
                  const geoLabel = (geo?.formattedAddress || geo?.name || "").trim();
                  if (active && geoLabel) placeLabel = geoLabel;
                }
                if (active) setEmergencyPreviewPlace(placeLabel);
              }
            }
          }
        } catch {
          // Best-effort pre-review preview only.
        }
        return;
      }

      if (currentProposal.action === "withdraw_request") {
        if (!allowReview || Boolean(readLocationProposalSettlement(ownerId, currentProposal.id))) return;
        setBusy(true);
        try {
          const state = await OneLocationService.getState(token);
          if (!active) return;
          const nowMs = Date.now();
          const outgoingPending = (state.requests ?? []).filter(
            (req) =>
              req.requesterUserId === ownerId &&
              req.status === "pending" &&
              (!req.expiresAt || Date.parse(req.expiresAt) > nowMs),
          );
          const wantedPeople = (currentProposal.people ?? []).map((name) => normalizeLabel(name)).filter(Boolean);
          const matched = wantedPeople.length
            ? outgoingPending.filter((req) => {
                const ownerName = normalizeLabel(req.ownerDisplayName ?? "");
                return wantedPeople.some(
                  (q) => ownerName === q || ownerName.startsWith(`${q} `) || ownerName.split(" ").includes(q),
                );
              })
            : outgoingPending;
          setPendingOutgoingRequests(matched);
          const [only] = matched;
          if (only && matched.length === 1 && currentProposal.autoExecute === true) {
            await withdrawRequestRef.current(only);
            return;
          }
          if (matched.length === 0) {
            const targetHint = currentProposal.people?.[0];
            const msg = targetHint
              ? `You have no pending outgoing location request to ${targetHint}.`
              : "You have no pending outgoing location requests to cancel.";
            commitSettlementRef.current(msg, { proposalId: currentProposal.id, title: "Location requests" });
          } else {
            emitConversationText("Review cancelling your outgoing location request below.");
          }
        } catch (err) {
          if (active) setError(err instanceof Error ? err.message : "Could not load your pending location requests.");
        } finally {
          if (active) setBusy(false);
        }
        return;
      }

      if (currentProposal.action === "stop_viewing") {
        if (allowReview && typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("hushh:location-stop-viewing", {
              detail: { ownerId, people: currentProposal.people ?? [] },
            }),
          );
        }
        const who = currentProposal.people?.[0] || "this contact";
        const msg = `Stopped viewing ${who}’s share here. Their sharing to you continues until it expires or they revoke it.`;
        commitSettlementRef.current(msg, {
          proposalId: currentProposal.id,
          notifyConversation: allowReview,
        });
        return;
      }

      if (currentProposal.action === "invite_to_one") {
        const names = (currentProposal.people ?? []).map(formatPersonDisplayCase).filter(Boolean);
        if (names.length > 0) {
          const tierRes = await resolveUnconnectedLocationPeople(ownerId, names);
          if (!active) return;
          setDirectoryMatches(tierRes.onHussh);
          setNotOnHusshPeople(tierRes.notOnHussh);
          const parts: string[] = [];
          if (tierRes.onHussh.length > 0) {
            parts.push(
              directoryMatchNote(tierRes.onHussh, " already — you can send a connection request right below."),
            );
          }
          if (tierRes.notOnHussh.length > 0) {
            parts.push(
              `Your One invite link for ${tierRes.notOnHussh.join(", ")} is ready below. Share it via message or email so they can join One and connect with you.`,
            );
          }
          if (tierRes.unchecked.length > 0) {
            parts.push(
              `${uncheckedPeopleNote(tierRes.unchecked)} Your One invite link is ready below if you need it.`,
            );
          }
          emitConversationText(
            parts.join(" ") ||
              "Your One invite link is ready below. Share it with anyone you want to invite so they can join One and connect with you.",
          );
        } else {
          emitConversationText(
            "Your One invite link is ready below. Share it with anyone you want to invite so they can join One and connect with you.",
          );
        }
        return;
      }

      if (currentProposal.action === "manage_links") {
        if (!allowReview || Boolean(readLocationProposalSettlement(ownerId, currentProposal.id))) {
          setBusy(false);
          setLoadingLinks(false);
          return;
        }
        setLoadingLinks(true);
        setBusy(true);
        try {
          const state = await OneLocationService.getState(token);
          if (!active) return;
          const liveLinks = (state.publicInvites ?? []).filter(
            (invite) =>
              (!invite.ownerUserId || invite.ownerUserId === ownerId) &&
              invite.status === "active",
          );
          setActiveLinks(liveLinks);
          if (liveLinks.length === 0) {
            const msg = "You have no active public location links right now.";
            commitSettlementRef.current(msg, { proposalId: currentProposal.id, title: "Public location links" });
          } else if (currentProposal.autoExecute === true && currentProposal.stopAll === true) {
            let revoked = 0;
            const revokedTitles: string[] = [];
            for (const link of liveLinks) {
              await OneLocationService.revokePublicInvite({
                vaultOwnerToken: token,
                inviteId: link.id,
              });
              revoked += 1;
              const label = link.linkLabel?.trim();
              const aud = link.intendedAudience?.trim();
              if (label && aud) revokedTitles.push(`“${label}” for ${aud}`);
              else if (label) revokedTitles.push(`“${label}”`);
            }
            if (!active) return;
            const titleBit = revokedTitles.length ? ` (${revokedTitles.join(", ")})` : "";
            const msg = `Revoked ${revoked} public location ${revoked === 1 ? "link" : "links"}${titleBit}. Your private shares remain active.`;
            commitSettlementRef.current(msg, {
              proposalId: currentProposal.id,
              title: revoked === 1 ? "Public link revoked" : "Public links revoked",
              notifyChanged: true,
            });
          } else {
            emitConversationText("Review revoking your public location link below.");
          }
        } catch (err) {
          if (active) {
            setError(err instanceof Error ? err.message : "Could not load active public links.");
          }
        } finally {
          if (active) {
            setBusy(false);
            setLoadingLinks(false);
          }
        }
        return;
      }

      if (currentProposal.action === "sharing_history") {
        setBusy(true);
        try {
          const days = currentProposal.historyDays ?? 7;
          const range = days <= 7 ? "7d" : "30d";
          const cutoffMs = Date.now() - days * 86_400_000;
          const activity = await OneLocationService.getActivity({
            vaultOwnerToken: token,
            range,
          });
          if (!active) return;
          const withinWindow = (activity.events ?? []).filter((evt) => {
            const ts = Date.parse(evt.occurredAt ?? "");
            return !Number.isFinite(ts) || ts >= cutoffMs;
          });
          setHistoryEvents(withinWindow.slice(0, 12));
          setSettled(true);
        } catch (err) {
          if (active) setError(err instanceof Error ? err.message : "Could not load location sharing history.");
        } finally {
          if (active) setBusy(false);
        }
        return;
      }

      if (currentProposal.action === "manage_geofences") {
        setBusy(true);
        try {
          const res = await OneLocationService.listGeofences({
            vaultOwnerToken: token,
            status: "armed",
          });
          if (!active) return;
          setRules(res.rules ?? []);
          setSettled(true);
        } catch (err) {
          if (active) setError(err instanceof Error ? err.message : "Could not load arrival rules.");
        } finally {
          if (active) setBusy(false);
        }
        return;
      }

      if (
        currentProposal.action === "set_geofence" ||
        currentProposal.action === "block_location_peer" ||
        currentProposal.action === "manage_circles" ||
        currentProposal.action === "sms_contacts" ||
        currentProposal.action === "refer_location_share"
      ) {
        if (!allowReview) return;
        setBusy(true);
        try {
          const needsCircles =
            currentProposal.action === "manage_circles" ||
            ((currentProposal.action === "set_geofence" || currentProposal.action === "sms_contacts") &&
              Boolean(currentProposal.circles?.length));
          const [state, directoryRecipients, circles] = await Promise.all([
            OneLocationService.getState(token),
            typeof OneLocationService.listRecipients === "function"
              ? OneLocationService.listRecipients(token).catch(() => [] as OneLocationRecipient[])
              : Promise.resolve([] as OneLocationRecipient[]),
            needsCircles
              ? OneLocationService.listCircles(token)
              : Promise.resolve([] as OneLocationCircleSummary[]),
          ]);
          if (!active) return;
          const allRecipients = mergeLocationRecipients(
            directoryRecipients,
            state.recipients,
            ownerId,
          );
          const rawPeople = (currentProposal.people ?? [])
            .map((name) => name.trim())
            .filter(Boolean);
          const orderedPeers: OneLocationRecipient[] = [];
          const allCandidates: OneLocationRecipient[] = [];
          const seenPeerIds = new Set<string>();
          const missingPeople: string[] = [];
          const seenMissing = new Set<string>();
          const seenCandidateIds = new Set<string>();
          const unclear: { name: string; peers: OneLocationRecipient[] }[] = [];
          for (const rawName of rawPeople) {
            const query = normalizeLabel(rawName);
            const compactQuery = compactLabel(rawName);
            let matches = allRecipients.filter((rec) => {
              const norm = normalizeLabel(rec.displayName ?? "");
              if (norm === query || norm.startsWith(`${query} `) || norm.split(" ").includes(query)) {
                return true;
              }
              if (compactQuery.length >= 3) {
                const compactNorm = compactLabel(rec.displayName ?? "");
                if (compactNorm === compactQuery || compactNorm.startsWith(compactQuery)) {
                  return true;
                }
              }
              return false;
            });
            // Safe prefix fallback (e.g. "Roopman" -> "ROOPMANN V") when
            // exact/whole-word/compact matching found nothing; multiple matches
            // surface disambiguation below rather than guessing.
            if (matches.length === 0 && query.length >= 3) {
              const prefixMatches = allRecipients.filter((rec) => {
                const words = normalizeLabel(rec.displayName ?? "").split(" ");
                return words.some((word) => word.startsWith(query));
              });
              if (prefixMatches.length > 0) {
                matches = prefixMatches;
              }
            }
            for (const candidate of matches) {
              if (!seenCandidateIds.has(candidate.userId)) {
                seenCandidateIds.add(candidate.userId);
                allCandidates.push(candidate);
              }
            }
            const exact = matches.filter((rec) => normalizeLabel(rec.displayName ?? "") === query);
            // The order of this list never decides who someone is.
            const chosen =
              exact.length === 1
                ? exact[0]
                : matches.length === 1
                  ? matches[0]
                  : matches.find((rec) => chosenPeerIds.includes(rec.userId));
            if (!chosen && matches.length > 1) {
              const peers = exact.length ? exact : matches;
              if (!unclear.some((one) => normalizeLabel(one.name) === query)) {
                unclear.push({ name: formatPersonDisplayCase(rawName), peers });
              }
            } else if (chosen) {
              if (!seenPeerIds.has(chosen.userId)) {
                seenPeerIds.add(chosen.userId);
                orderedPeers.push(chosen);
              }
            } else if (!seenMissing.has(query)) {
              seenMissing.add(query);
              missingPeople.push(rawName);
            }
          }
          setCandidatePeers(allCandidates);
          // Referring or blocking one person shows the same people as choices on its own card.
          const asksHere =
            rawPeople.length > 1 ||
            (currentProposal.action !== "refer_location_share" && currentProposal.action !== "block_location_peer");
          setUnclearPeople(asksHere ? unclear : []);
          if (asksHere && unclear.length) {
            emitConversationText(unclearPeopleNote(unclear));
            return;
          }

          if (
            (currentProposal.action === "set_geofence" || currentProposal.action === "sms_contacts") &&
            currentProposal.circles?.length
          ) {
            const recipientById = indexRecipientsByUserId(allRecipients);
            const wantedCircles = currentProposal.circles.map((c) =>
              normalizeLabel(c.replace(/\s+circle$/i, "")),
            );
            const matchingCircles = circles.filter((c) => {
              const cn = normalizeLabel(c.name.replace(/\s+circle$/i, ""));
              return wantedCircles.some((w) => w === cn || cn.includes(w) || w.includes(cn));
            });
            const details = await Promise.all(
              matchingCircles.map((circle) =>
                OneLocationService.getCircle({ vaultOwnerToken: token, circleId: circle.id }).catch(
                  () => null,
                ),
              ),
            );
            if (!active) return;
            for (const detail of details) {
              for (const member of detail?.members ?? []) {
                if (member.userId === ownerId || seenPeerIds.has(member.userId)) continue;
                const rec = recipientById.get(member.userId);
                if (rec) {
                  seenPeerIds.add(rec.userId);
                  orderedPeers.push(rec);
                }
              }
            }
          }

          setMatchedPeers(orderedPeers);
          setUnmatchedPeople(missingPeople);

          if (currentProposal.action === "refer_location_share") {
            const sourceQuery = normalizeLabel(currentProposal.sourceOwner ?? "");
            const nowMs = Date.now();
            const activeIncoming = (state.receivedGrants ?? []).filter(
              (grant) =>
                grant.recipientUserId === ownerId &&
                grant.status === "active" &&
                (!grant.expiresAt || Date.parse(grant.expiresAt) > nowMs),
            );
            const grantMatch =
              activeIncoming.find((grant) => {
                if (!sourceQuery) return false;
                const ownerName = normalizeLabel(grant.ownerDisplayName ?? "");
                return (
                  ownerName === sourceQuery ||
                  ownerName.startsWith(`${sourceQuery} `) ||
                  ownerName.split(" ").includes(sourceQuery)
                );
              }) ?? (activeIncoming.length === 1 && !sourceQuery ? activeIncoming[0]! : null);
            setMatchedIncomingGrant(grantMatch);
            emitConversationText("Review sending this location referral below.");
            return;
          }

          if (currentProposal.action === "sms_contacts") {
            setSmsContactIds(state.smsContactUserIds ?? []);
            const smsOp = currentProposal.smsContactOp ?? "priority";
            emitConversationText(
              smsOp === "add"
                ? "Review adding emergency contacts below."
                : smsOp === "remove"
                  ? "Review removing emergency contacts below."
                  : "Review your SMS alert contact priority below.",
            );
            return;
          }

          if (currentProposal.action === "manage_circles") {
            const wantedCircles = (currentProposal.circles ?? []).map((c) =>
              normalizeLabel(c.replace(/\s+circle$/i, "")),
            );
            // Exact normalized match only so a deleted or differently named Circle
            // (e.g. "Temp Test") never silently hijacks an unrelated Circle ("Test").
            // When the user both owns and has joined Circles with the same name
            // (e.g. "Trusted (owned by you)" and "Trusted (joined)"), always prefer
            // the Circle owned by the user so member mutations never hit 403 (Row 63).
            const isOwnedCircle = (c: OneLocationCircleSummary) => c.role === "owner" || !c.role;
            const exactMatches = circles.filter((c) => {
              const cn = normalizeLabel(c.name.replace(/\s+circle$/i, ""));
              return wantedCircles.some((w) => w === cn);
            });
            const exact =
              exactMatches.find((c) => c.role === "owner") ??
              exactMatches.find(isOwnedCircle) ??
              exactMatches[0];
            // Never silently fall back to an unrelated circle when the user explicitly named one.
            const fallback =
              exact ??
              (currentProposal.circleMemberOp === "create" || wantedCircles.length > 0
                ? null
                : circles.find((c) => isOwnedCircle(c) && c.systemKind !== "trusted" && c.kind === "family") ??
                  circles.find((c) => isOwnedCircle(c) && c.systemKind !== "trusted") ??
                  circles.find((c) => c.systemKind !== "trusted" && c.kind === "family") ??
                  circles.find((c) => c.systemKind !== "trusted") ??
                  null);
            setMatchedCircle(fallback);

            // Resolve existing member IDs so add/remove/create guards never offer broken actions (Rows 63 & 66).
            let memberIdSet = new Set<string>();
            if (fallback && typeof OneLocationService.getCircle === "function") {
              try {
                const detail = await OneLocationService.getCircle({
                  vaultOwnerToken: token,
                  circleId: fallback.id,
                });
                if (!active) return;
                const members = Array.isArray(detail?.members) ? detail.members : [];
                memberIdSet = new Set(
                  members
                    .filter((m) => Boolean(m.userId))
                    .map((m) => m.userId),
                );
                setExistingCircleMemberIds([...memberIdSet]);
              } catch {
                // Non-fatal: continue gracefully if detail fetch isn't mocked in a unit test.
              }
            }

            // Resolve unmatched names against Connect -> Find people (Tier 2) vs Invite to One (Tier 3).
            let tier2Matches: DirectoryPersonMatch[] = [];
            let tier3Names: string[] = [];
            let uncheckedNames: string[] = [];
            if (missingPeople.length > 0) {
              const tierRes = await resolveUnconnectedLocationPeople(ownerId, missingPeople);
              if (!active) return;
              tier2Matches = tierRes.onHussh;
              tier3Names = tierRes.notOnHussh;
              uncheckedNames = tierRes.unchecked;
              setDirectoryMatches(tier2Matches);
              setNotOnHusshPeople(tier3Names);
              setUncheckedPeople(uncheckedNames);
            }

            const op = currentProposal.circleMemberOp ?? "add";
            const alreadySettled = Boolean(readLocationProposalSettlement(ownerId, currentProposal.id));
            if (!allowReview || alreadySettled) return;

            // Row 63: Creating a circle that already exists (owned by this user, e.g. "Create a trusted circle with Neelesh").
            // If only a joined (non-owner) circle shares that name, allow creating the user's own circle instead of 403ing.
            const ownedFallback = fallback && isOwnedCircle(fallback) ? fallback : null;
            if (op === "create" && ownedFallback) {
              const peersNotYetInCircle = orderedPeers.filter((p) => !memberIdSet.has(p.userId));
              if (peersNotYetInCircle.length === 0 && missingPeople.length === 0) {
                const alreadyNames = orderedPeers.map((p) => p.displayName).join(", ");
                const msg = alreadyNames
                  ? `You already have a ${ownedFallback.name} circle, and ${alreadyNames} ${orderedPeers.length === 1 ? "is" : "are"} already in it.`
                  : `You already have a ${ownedFallback.name} circle (${ownedFallback.memberCount} ${ownedFallback.memberCount === 1 ? "member" : "members"}).`;
                commitSettlementRef.current(msg, { proposalId: currentProposal.id, title: ownedFallback.name });
                return;
              }
              if (currentProposal.autoExecute === true && peersNotYetInCircle.length > 0 && missingPeople.length === 0) {
                const membership = await OneLocationService.addNamedCircleMembers({
                  vaultOwnerToken: token,
                  circleId: ownedFallback.id,
                  inviteeUserIds: peersNotYetInCircle.map((p) => p.userId),
                });
                if (!active) return;
                const outcome = formatCircleMemberAddOutcome({
                  circleName: ownedFallback.name,
                  createdNew: false,
                  peers: peersNotYetInCircle,
                  result: membership,
                  unmatchedNames: [],
                });
                const msg = `You already have a ${ownedFallback.name} circle — ${outcome.message}`;
                commitSettlementRef.current(msg, {
                  proposalId: currentProposal.id,
                  title: outcome.title,
                  notifyChanged: true,
                });
                return;
              }
            }
            if (op !== "create" && fallback && !isOwnedCircle(fallback)) {
              const msg = `You’re a member of ${fallback.name}, not its owner, so only the Circle owner can update it.`;
              commitSettlementRef.current(msg, { proposalId: currentProposal.id, title: fallback.name });
              return;
            }

            // Row 66a: Adding people who are already members of this Circle.
            if (op === "add" && fallback && memberIdSet.size > 0) {
              const alreadyMembers = orderedPeers.filter((p) => memberIdSet.has(p.userId));
              const peersToAdd = orderedPeers.filter((p) => !memberIdSet.has(p.userId));
              if (peersToAdd.length === 0 && missingPeople.length === 0 && alreadyMembers.length > 0) {
                const names = alreadyMembers.map((p) => p.displayName).join(", ");
                const msg = `${names} ${alreadyMembers.length === 1 ? "is" : "are"} already in ${fallback.name}.`;
                commitSettlementRef.current(msg, { proposalId: currentProposal.id, title: fallback.name });
                return;
              }
              if (peersToAdd.length > 0) {
                setMatchedPeers(peersToAdd);
              }
              if (currentProposal.autoExecute === true && peersToAdd.length > 0 && missingPeople.length === 0) {
                const membership = await OneLocationService.addNamedCircleMembers({
                  vaultOwnerToken: token,
                  circleId: fallback.id,
                  inviteeUserIds: peersToAdd.map((p) => p.userId),
                });
                if (!active) return;
                const outcome = formatCircleMemberAddOutcome({
                  circleName: fallback.name,
                  createdNew: false,
                  peers: peersToAdd,
                  result: membership,
                  unmatchedNames: [],
                });
                const alreadyNote = alreadyMembers.length
                  ? ` (${alreadyMembers.map((p) => p.displayName).join(", ")} already in ${fallback.name}.)`
                  : "";
                const msg = `${outcome.message}${alreadyNote}`;
                commitSettlementRef.current(msg, {
                  proposalId: currentProposal.id,
                  title: outcome.title,
                  notifyChanged: true,
                });
                return;
              }
            }

            // Row 66b: Removing someone who isn't a member of this Circle (e.g. Vyomesh).
            if (op === "remove" && fallback) {
              const removable =
                memberIdSet.size > 0
                  ? orderedPeers.filter((p) => memberIdSet.has(p.userId))
                  : orderedPeers;
              if (removable.length === 0) {
                const rawNames = (currentProposal.people ?? []).map(formatPersonDisplayCase).filter(Boolean);
                const who = rawNames.join(", ") || "That person";
                const msg = `${who} ${rawNames.length <= 1 ? "isn’t" : "aren’t"} a member of ${fallback.name}.`;
                commitSettlementRef.current(msg, { proposalId: currentProposal.id, title: fallback.name });
                return;
              }
              if (currentProposal.autoExecute === true) {
                for (const peer of removable) {
                  await OneLocationService.removeNamedCircleMember({
                    vaultOwnerToken: token,
                    circleId: fallback.id,
                    memberUserId: peer.userId,
                  });
                }
                if (!active) return;
                const removedNames = removable.map((p) => p.displayName).join(", ");
                const msg = `${removedNames} removed from ${fallback.name}.`;
                commitSettlementRef.current(msg, {
                  proposalId: currentProposal.id,
                  title: "Removed from Circle",
                  notifyChanged: true,
                });
                return;
              }
            }

            // P6 / P16 / P18: Direct-in-words Create Circle and Rename Circle when unambiguous.
            if (currentProposal.autoExecute === true && op === "create" && !ownedFallback && missingPeople.length === 0) {
              const targetName =
                currentProposal.circles?.[0]?.trim() ||
                currentProposal.newCircleName?.trim() ||
                "New Circle";
              const created = await OneLocationService.createNamedCircle({
                vaultOwnerToken: token,
                name: targetName,
                kind: "other",
              });
              if (!active) return;
              if (orderedPeers.length > 0) {
                try {
                  const membership = await OneLocationService.addNamedCircleMembers({
                    vaultOwnerToken: token,
                    circleId: created.id,
                    inviteeUserIds: orderedPeers.map((p) => p.userId),
                  });
                  if (!active) return;
                  const outcome = formatCircleMemberAddOutcome({
                    circleName: created.name,
                    createdNew: true,
                    peers: orderedPeers,
                    result: membership,
                    unmatchedNames: [],
                  });
                  const totalMembers = 1 + membership.added.length;
                  const countSuffix = ` (${totalMembers} ${totalMembers === 1 ? "member" : "members"} including you${membership.invited.length ? `; ${membership.invited.length} pending invite` : ""}).`;
                  const msg = `${outcome.message.replace(/\.$/, "")}${countSuffix}`;
                  commitSettlementRef.current(msg, {
                    proposalId: currentProposal.id,
                    title: outcome.title,
                    notifyChanged: true,
                  });
                  return;
                } catch (addErr) {
                  if (!active) return;
                  setCreatedCircle({ id: created.id, name: created.name });
                  throw addErr;
                }
              }
              const msg = `Created ${created.name} Circle (1 member — only you so far).`;
              commitSettlementRef.current(msg, {
                proposalId: currentProposal.id,
                title: "Circle created",
                notifyChanged: true,
              });
              return;
            }

            if (
              currentProposal.autoExecute === true &&
              op === "rename" &&
              fallback &&
              currentProposal.newCircleName?.trim()
            ) {
              const nextName = currentProposal.newCircleName.trim();
              await OneLocationService.updateNamedCircle({
                vaultOwnerToken: token,
                circleId: fallback.id,
                name: nextName,
              });
              if (!active) return;
              const msg = `Renamed ${fallback.name} to ${nextName}. Existing shares continue unchanged.`;
              commitSettlementRef.current(msg, {
                proposalId: currentProposal.id,
                title: "Circle renamed",
                notifyChanged: true,
              });
              return;
            }

            if (op === "add" && orderedPeers.length === 0 && missingPeople.length > 0) {
              const found =
                tier2Matches.length > 0
                  ? `${directoryMatchNote(tier2Matches, " but not connected yet.")} Send a connection request below, and once they accept you can add them to ${fallback?.name || currentProposal.circles?.[0] || "your Circle"}.`
                  : tier3Names.length > 0 || uncheckedNames.length === 0
                    ? `I couldn’t find ${(tier3Names.length ? tier3Names : missingPeople.map(formatPersonDisplayCase)).join(", ")} in your connections or among people I can search. You can share an invite link below.`
                    : "";
              emitConversationText([found, uncheckedPeopleNote(uncheckedNames)].filter(Boolean).join(" "));
            }
            return;
          }

          if (currentProposal.action === "set_geofence") {
            const label = currentProposal.geofencePlace?.trim() || (currentProposal.geofencePlaceKind === "saved_home" ? "Home" : "");
            const isHome =
              currentProposal.geofencePlaceKind === "saved_home" ||
              normalizeLabel(label) === "home" ||
              normalizeLabel(label) === "my home";
            if (isHome) {
              setResolvedPlace({
                placeLabel: "Home",
                placeKind: "saved_home",
                publicPlaceId: null,
                publicLat: null,
                publicLng: null,
              });
            } else {
              let publicLat: number | null = null;
              let publicLng: number | null = null;
              let publicPlaceId: string | null = null;
              let displayLabel = label || "Destination";
              if (label) {
                let biasLat: number | undefined;
                let biasLng: number | undefined;
                try {
                  const { point } = await captureChatLocation();
                  biasLat = point.latitude;
                  biasLng = point.longitude;
                } catch {
                  // Place search works globally even without a current GPS bias.
                }
                try {
                  const suggestions = await OneLocationService.placesAutocomplete({
                    vaultOwnerToken: token,
                    input: label,
                    lat: biasLat,
                    lng: biasLng,
                  });
                  const topMatch = suggestions.find((item) => Boolean(item.placeId));
                  if (topMatch?.placeId) {
                    const details = await OneLocationService.placeDetails({
                      vaultOwnerToken: token,
                      placeId: topMatch.placeId,
                    });
                    if (
                      typeof details.latitude === "number" &&
                      Number.isFinite(details.latitude) &&
                      typeof details.longitude === "number" &&
                      Number.isFinite(details.longitude)
                    ) {
                      publicLat = details.latitude;
                      publicLng = details.longitude;
                      publicPlaceId = details.placeId ?? topMatch.placeId;
                      displayLabel = details.label || topMatch.name || topMatch.text || displayLabel;
                    }
                  }
                } catch {
                  // Fall through to strict name-matched nearby lookup below.
                }
                if (
                  (publicLat === null || publicLng === null) &&
                  typeof biasLat === "number" &&
                  typeof biasLng === "number"
                ) {
                  try {
                    const nearby = await OneLocationService.nearbyPlaces({
                      vaultOwnerToken: token,
                      lat: biasLat,
                      lng: biasLng,
                      category: "all",
                    });
                    const needle = normalizeLabel(label);
                    const exactNearby = nearby.find(
                      (place) =>
                        needle.length > 0 &&
                        normalizeLabel(place.name ?? place.text ?? "").includes(needle) &&
                        typeof place.latitude === "number" &&
                        typeof place.longitude === "number",
                    );
                    if (
                      exactNearby &&
                      typeof exactNearby.latitude === "number" &&
                      typeof exactNearby.longitude === "number"
                    ) {
                      publicLat = exactNearby.latitude;
                      publicLng = exactNearby.longitude;
                      publicPlaceId = exactNearby.placeId ?? null;
                      displayLabel = exactNearby.name || exactNearby.text || displayLabel;
                    }
                  } catch {
                    // Leave unresolved; never substitute an unrelated nearby place.
                  }
                }
              }
              if (!active) return;
              setResolvedPlace({
                placeLabel: displayLabel,
                placeKind: "public_place",
                publicPlaceId,
                publicLat,
                publicLng,
              });
            }
          }
        } catch (err) {
          if (active) setError(err instanceof Error ? err.message : "Could not prepare Location review.");
        } finally {
          if (active) setBusy(false);
        }
      }
    }
    void runInitial();
    return () => {
      active = false;
      setBusy(false);
      setLoadingLinks(false);
    };
  }, [allowReview, announce, chosenPeerIds, control, linksRetryTick, ownerId, proposalEffectKey, token]);

  if (control) {
    return <LocationControlReview
      key={JSON.stringify([ownerId, proposal.id, proposal.attemptId, proposal.action, proposal.durationHours, proposal.durationMode])}
      proposal={proposal} ownerId={ownerId} token={token} allowReview={allowReview}
      onConversationText={onConversationText} onFinished={onFinished} announce={announce}
    />;
  }

  const circleName = proposal.circles?.[0]?.trim();
  const closedCardTitle = proposal.action !== "manage_circles" ? "Location"
    : circleName ? `Circle “${circleName}”` : "Circle";

  if (dismissed) {
    if (onConversationText) return null;
    return (
      <LocationChatActionCard
        model={{ phase: "result", title: closedCardTitle, status: "Cancelled" }}
      />
    );
  }

  // Historical guard: never leave stale confirm buttons clickable in past chat turns.
  if (
    !allowReview &&
    !settled &&
    !isReadOnlyAction
  ) {
    if (onConversationText) return null;
    return (
      <LocationChatActionCard
        model={{
          phase: "result",
          title: closedCardTitle,
          status: status ?? "Proposed in an earlier turn.",
        }}
      />
    );
  }

  // US-022: Stop all shares (explicit confirmation required)
  if (proposal.action === "stop" && proposal.stopAll) {
    if (checkingStopAll) {
      if (onConversationText) return null;
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title: "Location sharing",
            status: "Checking active location shares",
          }}
          busy
        />
      );
    }
    if (settled) {
      if (onConversationText && !error) return null;
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title: resultTitle ?? "Sharing stopped",
            status: status ?? "Stopped all active location shares.",
            error,
          }}
          busy={busy}
        />
      );
    }
    const stopAllFacts = [
      ...(stopAllRecipientNames.length > 0
        ? [{ label: "People", value: stopAllRecipientNames.join(", ") }]
        : []),
      ...(activeSmsCountOnStopAll > 0
        ? [
            {
              label: "Save My Soul alert",
              value: stopAllSmsRecipientNames.length
                ? `Active (${stopAllSmsRecipientNames.join(", ")})`
                : `${activeSmsCountOnStopAll} active`,
            },
          ]
        : []),
      ...(stopAllNearbyPlace
        ? [{ label: "Nearby check-in", value: stopAllNearbyPlace }]
        : []),
      ...(stopAllLinkCount > 0
        ? [
            {
              label: "Public links",
              value: `${stopAllLinkCount} active`,
            },
          ]
        : []),
    ];
    return (
      <LocationChatActionCard
        model={{
          phase: "review",
          title: "Stop all location sharing",
          ...(stopAllFacts.length > 0 ? { facts: stopAllFacts } : {}),
          description:
            activeSmsCountOnStopAll > 0
              ? `Ends all active live location shares, check-ins, temporary public links, and ${activeSmsCountOnStopAll} active Save My Soul ${activeSmsCountOnStopAll === 1 ? "alert" : "alerts"} immediately.`
              : "Ends all active live location shares, check-ins, temporary public links, and any active Save My Soul alerts immediately.",
          confirmLabel: "Stop all shares",
          confirmTone: "destructive",
          error,
        }}
        busy={busy}
        onDismiss={dismiss}
        onConfirm={async (_, event) => {
          if (!allowReview || !event.nativeEvent.isTrusted) return;
          setBusy(true);
          setError(undefined);
          try {
            const result = await OneLocationService.revokeAllOwnerGrants({
              vaultOwnerToken: token,
              includeSos: true,
              includePublicLinks: true,
              includeNearbyCheckIn: true,
            });
            let endedNearbyPlace = result.checkedOutPlace?.trim() || null;
            if (!endedNearbyPlace && stopAllNearbyPlace && typeof OneLocationService.checkoutNearby === "function") {
              await OneLocationService.checkoutNearby({ vaultOwnerToken: token }).catch(() => undefined);
              endedNearbyPlace = stopAllNearbyPlace;
            }
            clearSosIncident();
            const namedRecipients = Array.from(
              new Set(
                [
                  ...(Array.isArray(result.revokedRecipientNames) ? result.revokedRecipientNames : []),
                  ...stopAllRecipientNames,
                ]
                  .map((name) => name.trim())
                  .filter(Boolean),
              ),
            );
            const namedSms = Array.from(
              new Set(
                [
                  ...(Array.isArray(result.revokedSosRecipientNames)
                    ? result.revokedSosRecipientNames
                    : []),
                  ...stopAllSmsRecipientNames,
                ]
                  .map((name) => name.trim())
                  .filter(Boolean),
              ),
            );
            const total =
              result.revokedCount + result.revokedLinkIds.length + (endedNearbyPlace ? 1 : 0);
            const summaryParts: string[] = [];
            if (result.revokedCount > 0) {
              summaryParts.push(
                namedRecipients.length > 0
                  ? `Stopped ${result.revokedCount} active ${result.revokedCount === 1 ? "share" : "shares"} with ${namedRecipients.join(", ")}`
                  : `Stopped ${result.revokedCount} active ${result.revokedCount === 1 ? "share" : "shares"}`,
              );
            }
            if (namedSms.length > 0 || activeSmsCountOnStopAll > 0) {
              summaryParts.push(
                namedSms.length > 0
                  ? `ended your Save My Soul alert (${namedSms.join(", ")} notified you are safe)`
                  : "ended your Save My Soul alert",
              );
            }
            if (endedNearbyPlace) {
              summaryParts.push(`ended your nearby check-in at ${endedNearbyPlace}`);
            }
            if (result.revokedLinkIds.length > 0) {
              summaryParts.push(
                `revoked ${result.revokedLinkIds.length} public ${result.revokedLinkIds.length === 1 ? "link" : "links"}`,
              );
            }
            const msg =
              total === 0
                ? "No active location shares, Save My Soul alerts, check-ins, or public links were running."
                : `${summaryParts.join("; ")}. Nothing is sharing your location now.`;
            commitSettlement(msg, { title: "Sharing stopped", notifyChanged: true });
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not stop location shares.");
          } finally {
            setBusy(false);
          }
        }}
      />
    );
  }

  // US-031: SMS emergency override requires explicit owner confirmation
  if (proposal.action === "emergency_share") {
    const durationHours = proposal.durationHours ?? 2.0;
    if (settled) {
      return (
        <LocationChatActionCard
          model={{
            phase: emergencyStopped ? "result" : "active",
            mode: emergencyStopped ? undefined : "live",
            title: "SMS alert active",
            status: status ?? "SMS alert is active.",
            error,
            canStop: allowReview && !emergencyStopped,
          }}
          busy={busy}
          onStop={async (event) => {
            if (!event.nativeEvent.isTrusted) return;
            setBusy(true);
            setError(undefined);
            try {
              const stopRes = await OneLocationService.stopEmergencySos(token);
              clearSosIncident();
              const stopTime = formatLocationClockTime(new Date().toISOString());
              const stopNames = Array.from(
                new Set(
                  [
                    ...(Array.isArray(stopRes?.notifiedRecipientNames)
                      ? stopRes.notifiedRecipientNames
                      : []),
                    ...emergencyRecipientNames,
                  ]
                    .map((name) => name.trim())
                    .filter(Boolean),
                ),
              );
              const stopMsg = stopNames.length
                ? `SMS alert stopped. ${stopNames.join(", ")} notified you are safe (${stopTime}).`
                : `SMS alert stopped. Your SMS contacts notified you are safe (${stopTime}).`;
              setEmergencyStopped(true);
              commitSettlement(stopMsg, { title: "SMS alert stopped", notifyChanged: true });
            } catch (err) {
              setError(err instanceof Error ? err.message : "Could not stop SMS alert.");
            } finally {
              setBusy(false);
            }
          }}
        />
      );
    }
    const recipientsLabel = emergencyRecipientNames.length
      ? emergencyRecipientNames.join(", ")
      : "Your saved SMS contacts";
    return (
      <LocationChatActionCard
        model={{
          phase: "review",
          mode: "live",
          title: "Start Save My Soul (SMS) alert",
          facts: [
            { label: "Recipients", value: recipientsLabel },
            {
              label: "Pin / Place",
              value: emergencyPreviewPlace ?? "Will capture your current device pin when confirmed",
            },
            { label: "Duration", value: formatDurationMinutes(durationHours) },
          ],
          description: emergencyRecipientNames.length
            ? `Immediately shares your precise live location with ${emergencyRecipientNames.join(", ")} for ${formatDurationMinutes(durationHours)}. Nothing is sent until you confirm.`
            : `Immediately shares your precise live location with your saved SMS contacts for ${formatDurationMinutes(durationHours)}. Nothing is sent until you confirm.`,
          confirmLabel: "Start SMS alert",
          confirmTone: "destructive",
          error,
        }}
        busy={busy}
        onDismiss={dismiss}
        onConfirm={async (_, event) => {
          if (!allowReview || !event.nativeEvent.isTrusted) return;
          setBusy(true);
          setError(undefined);
          try {
            const [{ point }, state, directoryRecipients] = await Promise.all([
              captureChatLocation(),
              OneLocationService.getState(token),
              typeof OneLocationService.listRecipients === "function"
                ? OneLocationService.listRecipients(token).catch(() => [] as OneLocationRecipient[])
                : Promise.resolve([] as OneLocationRecipient[]),
            ]);
            const precise = coarsenPoint(point, "precise", { sos: true });
            const mergedRecipients = mergeLocationRecipients(
              directoryRecipients,
              state.recipients,
              ownerId,
            );
            const byId = indexRecipientsByUserId(mergedRecipients);
            const built: Record<string, OneLocationEncryptedEnvelope> = {};
            const targetIds = [
              ...(state.smsContactUserIds ?? []),
              ...mergedRecipients.filter((r) => r.canReceiveLocation).map((r) => r.userId),
            ].slice(0, 25);
            const resolvedNames: string[] = [];
            await Promise.all(
              Array.from(new Set(targetIds)).map(async (uid) => {
                const rec = byId.get(uid);
                if (!rec?.keyId || !rec.publicKeyJwk) return;
                if (rec.displayName?.trim()) resolvedNames.push(rec.displayName.trim());
                const enc = await encryptLocationForRecipient({
                  point: precise,
                  recipientKeyId: rec.keyId,
                  recipientPublicKeyJwk: rec.publicKeyJwk,
                });
                built[uid] = {
                  ...enc,
                  publicationContext: "foreground_map_visible",
                  metadata: { precision: "precise" },
                };
              }),
            );
            if (resolvedNames.length > 0) {
              setEmergencyRecipientNames(Array.from(new Set(resolvedNames)));
            }
            const result = await OneLocationService.startEmergencyOverride({
              vaultOwnerToken: token,
              initialEnvelopes: built,
              durationHours,
            });
            announce();
            const sentClock = formatLocationClockTime(new Date().toISOString());
            const confirmedNames = Array.from(new Set(resolvedNames.length ? resolvedNames : emergencyRecipientNames));
            const msg = confirmedNames.length
              ? `SMS alert sent to ${confirmedNames.join(", ")} at ${sentClock}. Live location is active for ${formatDurationMinutes(result.durationHours)}.`
              : `SMS alert sent to ${result.recipientCount} SMS ${result.recipientCount === 1 ? "contact" : "contacts"} at ${sentClock}. Live location is active for ${formatDurationMinutes(result.durationHours)}.`;
            commitSettlement(msg, { title: "SMS alert active" });
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not get your location to start the SMS alert.");
          } finally {
            setBusy(false);
          }
        }}
      />
    );
  }

  // LOC-059: Dry-run SMS alert readiness test (no location sent, no alerts)
  if (proposal.action === "sos_test") {
    if (settled && sosTestResult) {
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title: "SMS dry-run test complete",
            status: sosTestResult.summary,
            facts: [
              { label: "Location sent", value: "No (dry run)" },
              { label: "Contacts alerted", value: "No (dry run)" },
              {
                label: "Verified recipients",
                value:
                  sosTestResult.orderedContacts.length > 0
                    ? sosTestResult.orderedContacts.join(", ")
                    : "None configured yet",
              },
              {
                label: "Account sharing",
                value: sosTestResult.sharingEnabled ? "Enabled" : "Off",
              },
            ],
          }}
        />
      );
    }
    return (
      <LocationChatActionCard
        model={{
          phase: "review",
          title: "Test SMS alert dry run",
          description:
            "Checks your emergency contact roster, sharing state, and device readiness without sending your location or alerting anyone.",
          confirmLabel: "Run SMS dry-run test",
          error,
        }}
        busy={busy}
        onDismiss={dismiss}
        onConfirm={async (_, event) => {
          if (!event.nativeEvent.isTrusted) return;
          setBusy(true);
          setError(undefined);
          try {
            const res = await OneLocationService.testEmergencySos(token);
            setSosTestResult(res);
            commitSettlement(res.summary, { title: "SMS test" });
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not run SMS test.");
          } finally {
            setBusy(false);
          }
        }}
      />
    );
  }

  // Cancel / withdraw an outgoing pending location request
  if (proposal.action === "withdraw_request") {
    if (settled) {
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title: resultTitle ?? "Location request cancelled",
            status: status ?? "Cancelled your outgoing location request.",
            error,
          }}
          busy={busy}
        />
      );
    }
    const needsChoice = pendingOutgoingRequests.length > 1;
    const targetReq = pendingOutgoingRequests[0];
    const targetName = targetReq?.ownerDisplayName || proposal.people?.[0] || "this contact";
    return (
      <LocationChatActionCard
        model={{
          phase: "review",
          title: "Cancel location request",
          ...(needsChoice
            ? {
                choiceLabel: "Select pending request to cancel",
                choices: pendingOutgoingRequests.map((req) => ({
                  id: req.id,
                  label: req.ownerDisplayName || "Connection",
                  detail: req.isExtension ? "Extra time requested" : "Location requested",
                })),
              }
            : {
                subject: { label: targetName },
              }),
          description: `Withdraws your pending location request to ${needsChoice ? "the selected contact" : targetName}.`,
          confirmLabel: "Cancel request",
          confirmTone: "destructive",
          error,
        }}
        busy={busy}
        onDismiss={dismiss}
        onConfirm={async ({ choiceId }, event) => {
          if (!allowReview || !event.nativeEvent.isTrusted) return;
          const chosen = needsChoice
            ? pendingOutgoingRequests.find((req) => req.id === choiceId)
            : targetReq;
          if (!chosen) {
            setError("Select which pending location request to cancel.");
            return;
          }
          setBusy(true);
          setError(undefined);
          try {
            await withdrawRequest(chosen);
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not cancel location request.");
          } finally {
            setBusy(false);
          }
        }}
      />
    );
  }

  // LOC-058 & SMS emergency contacts: Add / Remove emergency contacts OR Set priority order
  if (proposal.action === "sms_contacts") {
    const smsOp = proposal.smsContactOp ?? "priority";
    const smsSet = new Set(smsContactIds);
    const unmatchedLabels = unmatchedPeople.join(", ");

    if (smsOp === "add") {
      const readyToAdd = matchedPeers.filter(
        (peer) => !smsSet.has(peer.userId) && isSosShareReadyRecipient(peer),
      );
      const alreadyAdded = matchedPeers.filter((peer) => smsSet.has(peer.userId));
      const notReady = matchedPeers.filter(
        (peer) => !smsSet.has(peer.userId) && !isSosShareReadyRecipient(peer),
      );
      const subjectLabel =
        readyToAdd.map((p) => p.displayName).join(", ") ||
        matchedPeers.map((p) => p.displayName).join(", ") ||
        [...(proposal.people ?? []), ...(proposal.circles ?? [])].join(", ") ||
        "Emergency contact";

      const smsAlertAction =
        allowReview && onStartSmsAlert
          ? [{ id: "send-sms-alert", label: "Send SMS alert", variant: "primary" as const }]
          : undefined;

      if (settled) {
        return (
          <LocationChatActionCard
            model={{
              phase: "result",
              title: resultTitle ?? "Emergency contact added",
              status: status ?? `Added ${subjectLabel} to your SMS emergency contacts.`,
              actions: smsAlertAction,
            }}
            onRecover={(id) => {
              if (id === "send-sms-alert") onStartSmsAlert?.(proposal.checkInMessage);
            }}
          />
        );
      }

      if (!busy && matchedPeers.length > 0 && readyToAdd.length === 0) {
        const allAlreadyAdded = alreadyAdded.length === matchedPeers.length;
        const msg = allAlreadyAdded
          ? `${alreadyAdded.map((p) => p.displayName).join(", ")} ${alreadyAdded.length === 1 ? "is" : "are"} already in your SMS emergency contacts.`
          : `${notReady.map((p) => p.displayName).join(", ")} ${notReady.length === 1 ? "is" : "are"} not ready to receive encrypted SMS alerts yet.`;
        return (
          <LocationChatActionCard
            model={{
              phase: "result",
              title: "Emergency contacts",
              status: msg,
              actions: allAlreadyAdded ? smsAlertAction : undefined,
            }}
            onRecover={(id) => {
              if (id === "send-sms-alert") onStartSmsAlert?.(proposal.checkInMessage);
            }}
          />
        );
      }

      return (
        <LocationChatActionCard
          model={{
            phase: "review",
            title: "Add emergency contact",
            subject: { label: subjectLabel },
            facts: [
              ...(alreadyAdded.length
                ? [{ label: "Already added", value: alreadyAdded.map((p) => p.displayName).join(", ") }]
                : []),
              ...(notReady.length
                ? [{ label: "Not ready", value: notReady.map((p) => p.displayName).join(", ") }]
                : []),
              ...(unmatchedLabels ? [{ label: "Not found", value: unmatchedLabels }] : []),
            ],
            description:
              "Adds this contact to your SMS emergency list so they receive your live location if you ever trigger an alert. No alert is sent now.",
            confirmLabel: "Add emergency contact",
            error,
          }}
          busy={busy}
          onDismiss={dismiss}
          onConfirm={async (_, event) => {
            if (!event.nativeEvent.isTrusted) return;
            if (!readyToAdd.length) {
              setError("Couldn’t find an eligible connected contact to add as an emergency contact.");
              return;
            }
            setBusy(true);
            setError(undefined);
            try {
              const addedNames: string[] = [];
              let latestIds = smsContactIds;
              for (const peer of readyToAdd) {
                latestIds = await OneLocationService.addSmsContact({
                  vaultOwnerToken: token,
                  recipientUserId: peer.userId,
                });
                if (latestIds.includes(peer.userId)) {
                  addedNames.push(peer.displayName);
                }
              }
              setSmsContactIds(latestIds);
              const msg = addedNames.length
                ? `Added ${addedNames.join(", ")} to your SMS emergency contacts.`
                : "Could not add the selected emergency contact.";
              commitSettlement(msg, { title: "Emergency contact added", notifyChanged: true });
            } catch (err) {
              setError(err instanceof Error ? err.message : "Could not add emergency contact.");
            } finally {
              setBusy(false);
            }
          }}
        />
      );
    }

    if (smsOp === "remove") {
      const removable = matchedPeers.filter((peer) => smsSet.has(peer.userId));
      const notInList = matchedPeers.filter((peer) => !smsSet.has(peer.userId));
      const subjectLabel =
        removable.map((p) => p.displayName).join(", ") ||
        matchedPeers.map((p) => p.displayName).join(", ") ||
        (proposal.people ?? []).join(", ") ||
        "Emergency contact";

      if (settled) {
        return (
          <LocationChatActionCard
            model={{
              phase: "result",
              title: resultTitle ?? "Emergency contact removed",
              status: status ?? `Removed ${subjectLabel} from your SMS emergency contacts.`,
            }}
          />
        );
      }

      if (!busy && matchedPeers.length > 0 && removable.length === 0) {
        return (
          <LocationChatActionCard
            model={{
              phase: "result",
              title: "Emergency contacts",
              status: `${notInList.map((p) => p.displayName).join(", ")} ${notInList.length === 1 ? "is" : "are"} not in your SMS emergency contacts.`,
            }}
          />
        );
      }

      return (
        <LocationChatActionCard
          model={{
            phase: "review",
            title: "Remove emergency contact",
            subject: { label: subjectLabel },
            ...(unmatchedLabels ? { facts: [{ label: "Not found", value: unmatchedLabels }] } : {}),
            description:
              "Removes this person from your SMS emergency contact list. Your Hussh connection stays intact.",
            confirmLabel: "Remove emergency contact",
            confirmTone: "destructive",
            error,
          }}
          busy={busy}
          onDismiss={dismiss}
          onConfirm={async (_, event) => {
            if (!event.nativeEvent.isTrusted) return;
            if (!removable.length) {
              setError("That person is not currently in your SMS emergency contacts.");
              return;
            }
            setBusy(true);
            setError(undefined);
            try {
              const removedNames: string[] = [];
              let latestIds = smsContactIds;
              for (const peer of removable) {
                latestIds = await OneLocationService.removeSmsContact({
                  vaultOwnerToken: token,
                  recipientUserId: peer.userId,
                });
                if (!latestIds.includes(peer.userId)) {
                  removedNames.push(peer.displayName);
                }
              }
              setSmsContactIds(latestIds);
              const msg = removedNames.length
                ? `Removed ${removedNames.join(", ")} from your SMS emergency contacts.`
                : "Could not remove the selected emergency contact.";
              commitSettlement(msg, { title: "Emergency contact removed", notifyChanged: true });
            } catch (err) {
              setError(err instanceof Error ? err.message : "Could not remove emergency contact.");
            } finally {
              setBusy(false);
            }
          }}
        />
      );
    }

    const orderedNames =
      matchedPeers.map((p) => p.displayName).join(" → ") ||
      [...(proposal.people ?? []), ...(proposal.circles ?? [])].join(" → ") ||
      "Emergency contacts";
    if (settled) {
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title: "SMS priority updated",
            status: status ?? `SMS alert priority saved: ${orderedNames}.`,
          }}
        />
      );
    }
    return (
      <LocationChatActionCard
        model={{
          phase: "review",
          title: "Set SMS alert priority",
          facts: [{ label: "Alert order", value: orderedNames }],
          description:
            "Saves your preferred SMS emergency alert order without starting an alert now.",
          confirmLabel: "Save SMS priority",
          error,
        }}
        busy={busy}
        onDismiss={dismiss}
        onConfirm={async (_, event) => {
          if (!event.nativeEvent.isTrusted) return;
          if (!matchedPeers.length) {
            setError("Couldn’t match those contacts or Circle members in your Location connections.");
            return;
          }
          setBusy(true);
          setError(undefined);
          try {
            const { settings } = await updateLocationAccountSettings(token, {
              sosPriorityUserIds: matchedPeers.map((p) => p.userId),
            });
            LocationAccountSettingsResource.write(ownerId, settings);
            const msg = `SMS alert priority saved: ${matchedPeers.map((p) => p.displayName).join(" → ")}.`;
            commitSettlement(msg, { title: "SMS alert priority", notifyChanged: true });
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not save SMS priority.");
          } finally {
            setBusy(false);
          }
        }}
      />
    );
  }

  // LOC-063 & LOC-064: Focused public link revocation (never revokes private shares)
  if (proposal.action === "manage_links") {
    const revokeAll = proposal.stopAll === true;
    const taskNeedle = normalizeLabel(proposal.taskLabel ?? "");
    const matchedByLabel = taskNeedle
      ? activeLinks.filter((link) => {
          const hay = normalizeLabel(
            `${link.linkLabel ?? ""} ${link.intendedAudience ?? ""} ${link.ownerLabel ?? ""} ${link.id}`,
          );
          return hay.includes(taskNeedle);
        })
      : [];
    const targets = revokeAll
      ? activeLinks
      : matchedByLabel.length > 0
        ? matchedByLabel
        : activeLinks;
    const needsLinkChoice = !revokeAll && matchedByLabel.length === 0 && activeLinks.length > 1;
    if (settled) {
      if (onConversationText && activeLinks.length === 0 && !error) return null;
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title: revokeAll ? "Public links revoked" : "Public link revoked",
            status: status ?? "Public link access stopped. Your private shares remain active.",
          }}
        />
      );
    }
    if (loadingLinks) {
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title: "Public location links",
            status: "Checking your active public links",
          }}
          busy
        />
      );
    }
    if (error && activeLinks.length === 0) {
      return (
        <LocationChatActionCard
          model={{
            phase: "recovery",
            title: "Public location links",
            description: error,
            actions: [
              { id: "retry", label: "Try again", variant: "primary" },
              { id: "cancel", label: "Cancel" },
            ],
          }}
          onRecover={(actionId) => {
            if (actionId === "retry") setLinksRetryTick((value) => value + 1);
            else dismiss();
          }}
        />
      );
    }
    if (activeLinks.length === 0) {
      if (onConversationText) return null;
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title: "Public location links",
            status: "You have no active public location links right now.",
          }}
        />
      );
    }
    const formatLinkTitle = (link: OneLocationPublicInvite, idx: number) => {
      const base = link.linkLabel?.trim() || (link.ownerLabel ? `${link.ownerLabel} (Link ${idx + 1})` : `Active link ${idx + 1}`);
      return link.intendedAudience?.trim() ? `${base} (for ${link.intendedAudience.trim()})` : base;
    };
    return (
      <LocationChatActionCard
        model={{
          phase: "review",
          title: revokeAll
            ? `Revoke all public links (${activeLinks.length})`
            : proposal.taskLabel
              ? `Revoke public link (${proposal.taskLabel})`
              : "Revoke public location link",
          ...(needsLinkChoice
            ? {
                choiceLabel: "Select public link to revoke",
                choices: activeLinks.map((link, idx) => ({
                  id: link.id,
                  label: formatLinkTitle(link, idx),
                  detail: link.expiresAt ? `Expires ${formatLocationClockTime(link.expiresAt)}` : "Active",
                })),
              }
            : {
                facts: targets.slice(0, 5).map((link, idx) => ({
                  label: formatLinkTitle(link, idx),
                  value: link.expiresAt
                    ? `Expires ${formatLocationClockTime(link.expiresAt)}`
                    : "Active",
                })),
              }),
          description:
            "Revokes public link access immediately. Your private 1:1 and Circle shares will NOT be touched.",
          confirmLabel: revokeAll ? "Revoke all public links" : "Revoke public link",
          confirmTone: "destructive",
          error,
        }}
        busy={busy}
        onDismiss={dismiss}
        onConfirm={async ({ choiceId }, event) => {
          if (!event.nativeEvent.isTrusted) return;
          const selectedLinks = needsLinkChoice
            ? activeLinks.filter((link) => link.id === choiceId)
            : targets;
          if (!selectedLinks.length) {
            setError("Select which public link to revoke.");
            return;
          }
          setBusy(true);
          setError(undefined);
          try {
            let revoked = 0;
            for (const link of selectedLinks) {
              await OneLocationService.revokePublicInvite({
                vaultOwnerToken: token,
                inviteId: link.id,
              });
              revoked += 1;
            }
            const msg = `Revoked ${revoked} public location ${revoked === 1 ? "link" : "links"}. Your private shares remain active.`;
            commitSettlement(msg, {
              title: revokeAll ? "Public links revoked" : "Public link revoked",
              notifyChanged: true,
            });
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not revoke public link.");
          } finally {
            setBusy(false);
          }
        }}
      />
    );
  }

  // Several connections share a name: ask before any Circle, place or SMS contact changes.
  const unclearPerson = settled ? undefined : unclearPeople[0];
  if (unclearPerson) {
    return (
      <LocationChatActionCard
        model={{
          phase: "recovery",
          title: `Which ${unclearPerson.name}?`,
          description: `You’re connected with ${unclearPerson.peers.length} people who match ${unclearPerson.name}. Nothing changes until you choose.`,
          actions: [
            ...unclearPerson.peers.map((peer) => {
              const detail = peerDetail(peer, unclearPerson.peers);
              return {
                id: `choose:${peer.userId}`,
                label: detail ? `${peer.displayName} (${detail})` : peer.displayName,
                variant: "secondary" as const,
              };
            }),
            { id: "cancel", label: "Not now" },
          ],
          error,
        }}
        busy={busy}
        onRecover={(actionId) => {
          if (actionId === "cancel") {
            dismiss();
            return;
          }
          setUnclearPeople((prev) => prev.slice(1));
          setBusy(true);
          setChosenPeerIds((prev) => [...prev, actionId.slice("choose:".length)]);
        }}
      />
    );
  }

  // LOC-070: Refer an incoming location share to another contact (original owner still approves)
  if (proposal.action === "refer_location_share") {
    const ambiguousRefer = candidatePeers.length > 1 && (proposal.people?.length ?? 0) === 1;
    const targetPeer = matchedPeers[0];
    const sourceLabel = matchedIncomingGrant?.ownerDisplayName || proposal.sourceOwner || "the sharer";
    const personLabel = targetPeer?.displayName || proposal.people?.[0] || "Contact";
    if (settled) {
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title: "Referral sent",
            status:
              status ??
              `Referred ${sourceLabel}’s location share to ${personLabel}. ${sourceLabel} decides whether to approve sharing with them.`,
          }}
        />
      );
    }
    return (
      <LocationChatActionCard
        model={{
          phase: "review",
          title: "Refer location share",
          facts: [
            { label: "Sharer", value: sourceLabel },
            ...(!ambiguousRefer ? [{ label: "Refer to", value: personLabel }] : []),
          ],
          ...(ambiguousRefer
            ? {
                choiceLabel: "Choose contact to refer to",
                choices: candidatePeers.map((peer) => ({
                  id: peer.userId,
                  label: peer.displayName,
                  detail: peerDetail(peer, candidatePeers),
                })),
              }
            : {}),
          description: `${sourceLabel} will receive a request to decide whether to share their location with ${personLabel}. No location is forwarded without ${sourceLabel}’s approval.`,
          confirmLabel: "Send referral",
          error,
        }}
        busy={busy}
        onDismiss={dismiss}
        onConfirm={async ({ choiceId }, event) => {
          if (!event.nativeEvent.isTrusted) return;
          const chosenPeer = ambiguousRefer
            ? candidatePeers.find((peer) => peer.userId === choiceId)
            : targetPeer;
          if (!matchedIncomingGrant) {
            setError(`No active incoming location share from ${sourceLabel} was found.`);
            return;
          }
          if (!chosenPeer) {
            setError(`Could not find ${personLabel} in your Location connections.`);
            return;
          }
          setBusy(true);
          setError(undefined);
          try {
            await OneLocationService.referRecipient({
              vaultOwnerToken: token,
              grantId: matchedIncomingGrant.id,
              referredUserId: chosenPeer.userId,
            });
            const msg = `Referred ${sourceLabel}’s location share to ${chosenPeer.displayName}. ${sourceLabel} decides whether to approve.`;
            commitSettlement(msg, { title: "Location referral sent", notifyChanged: true });
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not send location referral.");
          } finally {
            setBusy(false);
          }
        }}
      />
    );
  }

  // LOC-072: Stop viewing someone else's share (does not revoke their outgoing share)
  if (proposal.action === "stop_viewing") {
    return (
      <LocationChatActionCard
        model={{
          phase: "result",
          title: "Stopped viewing location",
          status: status ?? "Stopped viewing this location share.",
        }}
      />
    );
  }

  // US-033: Sharing history audit card
  if (proposal.action === "sharing_history") {
    const days = proposal.historyDays ?? 7;
    return (
      <LocationChatActionCard
        model={{
          phase: "result",
          title: `Location sharing history (last ${days} days)`,
          status: busy
            ? "Loading sharing history"
            : historyEvents.length
              ? `${historyEvents.length} recent ${historyEvents.length === 1 ? "event" : "events"}`
              : "No location sharing activity in this period.",
          facts: historyEvents.slice(0, 6).map((evt) => ({
            label: new Date(evt.occurredAt).toLocaleDateString(),
            value: `${evt.title}${evt.detail ? ` — ${evt.detail}` : ""}`,
          })),
          error,
        }}
        busy={busy}
      />
    );
  }

  // US-027 / US-034: Manage armed arrival rules
  if (proposal.action === "manage_geofences") {
    if (!rules.length) {
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title: "Arrival rules",
            status: busy ? "Loading arrival rules" : "No armed arrival rules right now.",
            error,
          }}
          busy={busy}
        />
      );
    }
    return (
      <div className="space-y-2">
        {rules.map((rule) => (
          <LocationChatActionCard
            key={rule.id}
            model={{
              phase: "result",
              title:
                rule.triggerType === "stop_on_arrival"
                  ? `Stop sharing at ${rule.placeLabel}`
                  : rule.triggerType === "check_in_on_arrival"
                    ? `Check-in on arrival at ${rule.placeLabel}`
                    : rule.triggerType === "check_in_on_departure"
                      ? `Check-in on leaving ${rule.placeLabel}`
                      : `Share at ${rule.placeLabel}`,
              status:
                rule.triggerType === "stop_on_arrival"
                  ? "Armed · stops all active shares on arrival"
                  : rule.triggerType === "check_in_on_arrival"
                    ? `Armed · one-time arrival check-in to ${rule.recipientNames.join(", ") || "selected contacts"}`
                    : rule.triggerType === "check_in_on_departure"
                      ? `Armed · one-time departure check-in to ${rule.recipientNames.join(", ") || "selected contacts"}`
                      : `Armed · shares with ${rule.recipientNames.join(", ") || "selected contacts"}`,
              description:
                rule.placeKind === "saved_home"
                  ? "Home coordinates stay encrypted in your vault on this device."
                  : undefined,
              actions: allowReview
                ? [
                    {
                      id: "check_now",
                      label:
                        rule.triggerType === "check_in_on_departure"
                          ? "Check departure now"
                          : "Check arrival now",
                      variant: "primary",
                    },
                    { id: "cancel_rule", label: "Cancel rule" },
                  ]
                : undefined,
              error: ruleErrors[rule.id] ?? error,
            }}
            busy={busy}
            onRecover={async (actionId, event) => {
              if (!event.nativeEvent.isTrusted || !allowReview) return;
              setBusy(true);
              setError(undefined);
              setRuleErrors((prev) => {
                const next = { ...prev };
                delete next[rule.id];
                return next;
              });
              try {
                if (actionId === "cancel_rule") {
                  await OneLocationService.cancelGeofence({
                    vaultOwnerToken: token,
                    ruleId: rule.id,
                  });
                  dispatchLocationGeofencesChanged(ownerId);
                  setRules((prev) => prev.filter((item) => item.id !== rule.id));
                } else if (actionId === "check_now") {
                  const res = await checkGeofenceArrivalNow({
                    rule,
                    userId: ownerId,
                    vaultKey: vaultKey ?? null,
                    vaultOwnerToken: token,
                  });
                  if (res.triggered) {
                    dispatchLocationGeofencesChanged(ownerId);
                    setRules((prev) => prev.filter((item) => item.id !== rule.id));
                    setStatus(`Triggered arrival rule for ${rule.placeLabel}.`);
                  } else {
                    setRuleErrors((prev) => ({
                      ...prev,
                      [rule.id]:
                        res.distanceMeters != null
                          ? `You are about ${res.distanceMeters}m from ${rule.placeLabel} (triggers within ${rule.radiusMeters}m).`
                          : "Could not verify arrival coordinates yet.",
                    }));
                  }
                }
              } catch (err) {
                setRuleErrors((prev) => ({
                  ...prev,
                  [rule.id]: err instanceof Error ? err.message : "Could not update arrival rule.",
                }));
              } finally {
                setBusy(false);
              }
            }}
          />
        ))}
      </div>
    );
  }

  // US-027 / US-034 / LOC-047 / LOC-050 / LOC-052: Arm an arrival or departure rule
  if (proposal.action === "set_geofence") {
    const triggerType = proposal.geofenceTrigger ?? "share_on_arrival";
    const isDeparture = triggerType === "check_in_on_departure";
    const isCheckIn = triggerType === "check_in_on_arrival" || isDeparture;
    const needsRecipients = triggerType !== "stop_on_arrival";
    const placeLabel = resolvedPlace?.placeLabel || proposal.geofencePlace || "Destination";
    if (settled) {
      const armedRule = rules[0];
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title:
              triggerType === "stop_on_arrival"
                ? `Auto-stop armed for ${placeLabel}`
                : triggerType === "check_in_on_arrival"
                  ? `Arrival check-in armed for ${placeLabel}`
                  : isDeparture
                    ? `Departure check-in armed for ${placeLabel}`
                    : `Arrival share armed for ${placeLabel}`,
            status: status ?? (isDeparture ? "Departure rule armed." : "Arrival rule armed."),
            description:
              resolvedPlace?.placeKind === "saved_home"
                ? "Home coordinates stay encrypted on your device and are never stored on our servers."
                : "Checks automatically when you return to the app or move nearby.",
            actions: armedRule
              ? [
                  {
                    id: "check_now",
                    label: isDeparture ? "Check departure now" : "Check arrival now",
                    variant: "primary",
                  },
                  { id: "cancel_rule", label: "Cancel rule" },
                ]
              : undefined,
            error,
          }}
          busy={busy}
          onRecover={async (actionId, event) => {
            if (!event.nativeEvent.isTrusted || !armedRule) return;
            setBusy(true);
            setError(undefined);
            try {
              if (actionId === "cancel_rule") {
                await OneLocationService.cancelGeofence({
                  vaultOwnerToken: token,
                  ruleId: armedRule.id,
                });
                dispatchLocationGeofencesChanged(ownerId);
                setRules([]);
                setStatus("Rule cancelled.");
              } else if (actionId === "check_now") {
                const res = await checkGeofenceArrivalNow({
                  rule: armedRule,
                  userId: ownerId,
                  vaultKey: vaultKey ?? null,
                  vaultOwnerToken: token,
                });
                if (res.triggered) {
                  dispatchLocationGeofencesChanged(ownerId);
                  setRules([]);
                  setStatus(
                    isDeparture
                      ? `Left ${armedRule.placeLabel} — check-in sent.`
                      : `Arrived at ${armedRule.placeLabel} — rule executed.`,
                  );
                } else {
                  setError(
                    res.distanceMeters != null
                      ? isDeparture
                        ? `Still within ${res.distanceMeters}m of ${armedRule.placeLabel} (triggers after leaving ${armedRule.radiusMeters}m).`
                        : `About ${res.distanceMeters}m from ${armedRule.placeLabel} right now.`
                      : isDeparture
                        ? "Departure not yet detected."
                        : "Arrival not yet detected.",
                  );
                }
              }
            } catch (err) {
              setError(err instanceof Error ? err.message : "Could not check rule status.");
            } finally {
              setBusy(false);
            }
          }}
        />
      );
    }

    const facts = [
      { label: isDeparture ? "Place" : "Destination", value: placeLabel },
      ...(needsRecipients
        ? [
            {
              label: isCheckIn ? "Notify" : "Share with",
              value:
                matchedPeers.map((p) => p.displayName).join(", ") ||
                [...(proposal.people ?? []), ...(proposal.circles ?? [])].join(", ") ||
                "Select a connected contact",
            },
            ...(isCheckIn
              ? [
                  {
                    label: "Mode",
                    value: isDeparture
                      ? "One-time departure check-in · No live tracking"
                      : "One-time arrival check-in · No live tracking",
                  },
                  ...(proposal.checkInMessage
                    ? [{ label: "Message", value: proposal.checkInMessage }]
                    : []),
                ]
              : [
                  {
                    label: "Duration",
                    value: formatDurationMinutes(proposal.durationHours ?? 1),
                  },
                ]),
          ]
        : [{ label: "Action", value: "Stop all active shares on arrival" }]),
    ];

    return (
      <LocationChatActionCard
        model={{
          phase: "review",
          title:
            triggerType === "stop_on_arrival"
              ? `Auto-stop sharing at ${placeLabel}`
              : triggerType === "check_in_on_arrival"
                ? `Check in on arrival at ${placeLabel}`
                : isDeparture
                  ? `Check in when leaving ${placeLabel}`
                  : `Share location on arrival at ${placeLabel}`,
          facts,
          description:
            resolvedPlace?.placeKind === "saved_home"
              ? "Your saved Home coordinates stay encrypted in your vault and are never sent to the server."
              : isDeparture
                ? "Sends a one-time check-in automatically when you leave this place while this app is active or reopened."
                : "Triggers automatically when you arrive while this app is active or reopened.",
          confirmLabel: isDeparture
            ? "Arm departure rule"
            : isCheckIn
              ? "Arm arrival check-in"
              : "Arm arrival rule",
          error,
        }}
        busy={busy}
        onDismiss={dismiss}
        onConfirm={async (_, event) => {
          if (!event.nativeEvent.isTrusted) return;
          if (needsRecipients && matchedPeers.length === 0) {
            setError("No connected contact matched. Ask with the person’s or Circle’s exact name.");
            return;
          }
          const targetKind = resolvedPlace?.placeKind ?? "public_place";
          if (
            targetKind === "public_place" &&
            (resolvedPlace?.publicLat == null || resolvedPlace?.publicLng == null)
          ) {
            setError(
              `Couldn’t verify map coordinates for “${placeLabel}”. Try asking with a more specific place name or address.`,
            );
            return;
          }
          setBusy(true);
          setError(undefined);
          try {
            const { rule } = await OneLocationService.createGeofence({
              vaultOwnerToken: token,
              triggerType,
              placeKind: targetKind,
              placeLabel,
              publicPlaceId: resolvedPlace?.publicPlaceId,
              publicLat: resolvedPlace?.publicLat,
              publicLng: resolvedPlace?.publicLng,
              recipientUserIds: matchedPeers.map((p) => p.userId),
              recipientNames: matchedPeers.map((p) => p.displayName),
              shareDurationHours:
                triggerType === "share_on_arrival"
                  ? (proposal.durationHours ?? 1)
                  : isCheckIn
                    ? 0.25
                    : null,
              precision: proposal.precision ?? null,
              checkInMessage: proposal.checkInMessage ?? null,
            });
            dispatchLocationGeofencesChanged(ownerId);
            setRules([rule]);
            const msg = isDeparture
              ? `Departure check-in armed for ${rule.placeLabel}.`
              : isCheckIn
                ? `Arrival check-in armed for ${rule.placeLabel}.`
                : `Arrival rule armed for ${rule.placeLabel}.`;
            commitSettlement(msg, { title: "Location rule armed", notifyChanged: true });
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not arm location rule.");
          } finally {
            setBusy(false);
          }
        }}
      />
    );
  }

  // LOC-042: Forget location sharing history over the requested date window
  if (proposal.action === "forget_location_history") {
    const days = proposal.historyDays ?? 7;
    if (settled) {
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title: "Location history forgotten",
            status: status ?? `Cleared location sharing history from the last ${days} days.`,
          }}
        />
      );
    }
    return (
      <LocationChatActionCard
        model={{
          phase: "review",
          title: `Forget location history (last ${days} days)`,
          description:
            "Permanently clears expired and revoked location share records from this period while keeping any currently active live shares intact.",
          confirmLabel: "Forget history",
          confirmTone: "destructive",
          error,
        }}
        busy={busy}
        onDismiss={dismiss}
        onConfirm={async (_, event) => {
          if (!event.nativeEvent.isTrusted) return;
          setBusy(true);
          setError(undefined);
          try {
            const res = await OneLocationService.forgetSharingHistory({
              vaultOwnerToken: token,
              days,
            });
            announce();
            const total = res.forgottenGrantCount + res.forgottenEventCount;
            const msg =
              total > 0
                ? `Forgotten ${res.forgottenGrantCount} past ${res.forgottenGrantCount === 1 ? "share" : "shares"} and ${res.forgottenEventCount} audit ${res.forgottenEventCount === 1 ? "entry" : "entries"} from the last ${res.days} days.`
                : `No past location history found in the last ${res.days} days.`;
            commitSettlement(msg, { title: "Location history" });
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not forget location history.");
          } finally {
            setBusy(false);
          }
        }}
      />
    );
  }

  // LOC-040, LOC-044 & Account Turn-Off: Focused 1-tap settings review
  if (proposal.action === "manage_settings") {
    const turningOff = proposal.sharingState === "off";
    const targetPrecision =
      proposal.precision === "city" || proposal.precision === "approximate"
        ? "approximate"
        : proposal.precision === "precise"
          ? "precise"
          : undefined;
    const blockHistory = proposal.neverShareHistory === true;
    const title = turningOff
      ? "Turn off Location sharing"
      : blockHistory
        ? "Never share location history"
        : targetPrecision === "approximate"
          ? "Default to approximate location"
          : "Default to exact location";
    const description = turningOff
      ? turnOffNeedsSosConfirm
        ? "SMS alert is active. Turn off Location sharing and stop the emergency alert too?"
        : "Turns off Location sharing for your account and ends any active shares and public links. Recipients are notified."
      : blockHistory
        ? "Locks your Location privacy posture so location sharing history is never exported or shared with anyone."
        : targetPrecision === "approximate"
          ? "Sets your default Location sharing precision to Approximate only. Exact GPS will require an explicit override."
          : "Sets your default Location sharing precision to Exact.";
    const saveSettings = async () => {
      setBusy(true);
      setError(undefined);
      try {
        const { settings, transition } = await updateLocationAccountSettings(token, {
          ...(turningOff ? { sharingState: "off" as const, includeSos: turnOffNeedsSosConfirm } : {}),
          ...(targetPrecision ? { precision: targetPrecision } : {}),
          ...(blockHistory ? { neverShareLocationHistory: true } : {}),
        });
        LocationAccountSettingsResource.write(ownerId, settings);
        announce();
        const ended =
          (transition?.revoked_grant_ids.length ?? 0) +
          (transition?.revoked_link_ids.length ?? 0);
        const msg = turningOff
          ? ended
            ? `Location sharing is now off for your account (${ended} active ${ended === 1 ? "share or link" : "shares and links"} ended).`
            : "Location sharing is now off for your account."
          : blockHistory
            ? "Location history sharing is locked off."
            : targetPrecision === "approximate"
              ? "Default location sharing is now set to approximate only."
              : "Default location sharing is now set to exact.";
        commitSettlement(msg, { title: "Location settings" });
      } catch (err) {
        if (
          turningOff &&
          !turnOffNeedsSosConfirm &&
          locationSettingsErrorCode(err) === "LOCATION_SOS_ACTIVE"
        ) {
          setTurnOffNeedsSosConfirm(true);
          setError("SMS alert is currently active. Confirm again to turn off Location sharing and stop the emergency alert.");
        } else {
          setError(err instanceof Error ? err.message : "Could not save Location setting.");
        }
      } finally {
        setBusy(false);
      }
    };
    saveSettingsRef.current = saveSettings;
    if (settled) {
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title,
            status: status ?? "Location preference saved.",
          }}
        />
      );
    }
    return (
      <LocationChatActionCard
        model={{
          phase: "review",
          title,
          description,
          confirmLabel: turningOff
            ? turnOffNeedsSosConfirm
              ? "Turn off including SMS alert"
              : "Turn off location sharing"
            : "Save preference",
          confirmTone: turningOff ? "destructive" : "default",
          error,
        }}
        busy={busy}
        onDismiss={dismiss}
        onConfirm={(_, event) => {
          if (event.nativeEvent.isTrusted) void saveSettings();
        }}
      />
    );
  }

  // Row 68 / P20: In-chat Multi-Person Invite to One card (zero punting to Connections)
  if (proposal.action === "invite_to_one") {
    if (settled) {
      if (onConversationText && !error) return null;
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title: resultTitle ?? "Invite to One",
            status: status ?? inviteCopiedNotice ?? "Invite link ready to share.",
            error,
          }}
        />
      );
    }
    const inviteShare = buildInviteToOneShare();
    const invitedNames = (proposal.people ?? []).map(formatPersonDisplayCase).filter(Boolean);
    const tier3List = notOnHusshPeople.length ? notOnHusshPeople : invitedNames;
    const inviteActions = [
      ...directoryTargets.choose.map((m) => ({
        id: `choose:${m.userId}`,
        label: `I mean ${directoryPersonLabel(m)}`,
        variant: "secondary" as const,
      })),
      ...directoryTargets.connect
        .filter((m) => !sentConnectUserIds.includes(m.userId))
        .map((m) => ({
          id: `connect:${m.userId}`,
          label: sendingConnectUserId === m.userId ? "Sending request" : `Send connection request to ${directoryPersonLabel(m)}`,
          variant: "primary" as const,
        })),
      ...(inviteShare
        ? [
            {
              id: "copy-invite",
              label: inviteCopiedNotice ? "Invite link copied" : "Copy invite link",
              variant: directoryTargets.connect.some((m) => !sentConnectUserIds.includes(m.userId))
                ? ("secondary" as const)
                : ("primary" as const),
            },
            { id: "share-invite", label: "Share invite", variant: "secondary" as const },
          ]
        : []),
      { id: "done", label: "Done" },
    ];
    return (
      <LocationChatActionCard
        model={{
          phase: "recovery",
          title: tier3List.length ? `Invite ${tier3List.join(", ")} to One` : "Invite people to One",
          description:
            inviteCopiedNotice ||
            (inviteShare
              ? `Share this invite link with ${tier3List.length ? tier3List.join(", ") : "your friends"} (or multiple people at once) so they can join Hussh One, connect with you, and share location.`
              : "Share your Hussh One invite link so they can join and connect with you."),
          facts: [
            ...(tier3List.length ? [{ label: "Invitees", value: tier3List.join(", ") }] : []),
            ...(inviteShare?.url ? [{ label: "Invite link", value: inviteShare.url }] : []),
            ...directoryMatches.map((m) => ({
              label: directoryPersonLabel(m),
              value:
                sentConnectUserIds.includes(m.userId) || m.relationship === "pending_outgoing"
                  ? "Connection request sent"
                  : m.relationship === "connected"
                    ? "Already connected"
                    : "On Hussh (not connected yet)",
            })),
          ],
          actions: inviteActions,
          error,
        }}
        busy={busy || sendingConnectUserId !== null}
        onRecover={(actionId) => {
          if (actionId === "done") {
            const doneMsg = inviteCopiedNotice || "Invite link ready to share.";
            commitSettlement(doneMsg, { title: "One invite link" });
            return;
          }
          if (actionId.startsWith("choose:")) {
            setChosenMatchIds((prev) => [...prev, actionId.slice("choose:".length)]);
            return;
          }
          if (actionId.startsWith("connect:")) {
            const targetId = actionId.slice("connect:".length);
            const match = directoryMatches.find((m) => m.userId === targetId);
            if (!match) return;
            setSendingConnectUserId(targetId);
            setError(undefined);
            void sendChatConnectionRequest({ ownerId, addresseeUserId: targetId })
              .then(() => {
                setSentConnectUserIds((prev) => [...prev, targetId]);
                const msg = `Connection request sent to ${match.displayName}. Once they accept, you can share your location with them right away.`;
                setInviteCopiedNotice(msg);
                onConversationText?.(msg);
              })
              .catch((err) => {
                setError(err instanceof Error ? err.message : `Could not send connection request to ${match.displayName}.`);
              })
              .finally(() => setSendingConnectUserId(null));
            return;
          }
          if (actionId === "copy-invite" && inviteShare) {
            void navigator.clipboard
              ?.writeText(inviteShare.url)
              .then(() => {
                const msg = `Invite link copied (${inviteShare.url}). Send it to ${tier3List.length ? tier3List.join(", ") : "anyone you want to invite"}.`;
                setInviteCopiedNotice(msg);
                onConversationText?.(msg);
              })
              .catch(() => shareLink(inviteShare).catch(() => undefined));
            return;
          }
          if (actionId === "share-invite" && inviteShare) {
            void shareLink(inviteShare)
              .then(() => {
                const msg = `Invite link ready to share (${inviteShare.url}).`;
                setInviteCopiedNotice(msg);
                onConversationText?.(msg);
              })
              .catch((err) => setError(err instanceof Error ? err.message : "Could not share the invite link."));
          }
        }}
      />
    );
  }

  // LOC-037, LOC-038, LOC-084, LOC-086: Focused 1-tap Circle create / rename / delete / invite / remove confirmation
  if (proposal.action === "manage_circles") {
    const op = proposal.circleMemberOp ?? "add";
    const isCreate = op === "create";
    const isRename = op === "rename";
    const isDelete = op === "delete";
    const isRemove = op === "remove";
    const targetPeer = matchedPeers[0];
    const matchedPersonLabels = matchedPeers.map((p) => p.displayName).join(", ");
    const unmatchedLabels = unmatchedPeople.join(", ");
    const personLabels =
      matchedPersonLabels ||
      (unmatchedPeople.length === 0 ? (proposal.people ?? []).join(", ") : "");
    const unmatchedNotice = unmatchedLabels
      ? ` Could not find ${unmatchedLabels} in your Location connections, so they won't be added.`
      : "";
    const circleLabel = matchedCircle?.name || proposal.circles?.[0] || "Trusted Location Circle";
    const newCircleName = proposal.newCircleName?.trim() || proposal.circles?.[0]?.trim() || "";

    if (settled) {
      if (onConversationText && proposal.autoExecute === true && !error) return null;
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title:
              resultTitle ??
              (isCreate
                ? "Circle created"
                : isRename
                  ? "Circle renamed"
                  : isDelete
                    ? "Circle deleted"
                    : isRemove
                      ? "Removed from Circle"
                      : "Added to Circle"),
            status:
              status ??
              (isCreate
                ? `Created ${circleLabel}.`
                : isRename
                  ? `Renamed ${circleLabel} to ${newCircleName}.`
                  : isDelete
                    ? `Deleted ${circleLabel} Circle.`
                    : isRemove
                      ? `${personLabels || "Member"} removed from ${circleLabel}.`
                      : `Added ${personLabels || "contact"} to ${circleLabel}.`),
          }}
        />
      );
    }

    // Row 46 / B4-2b: Never render a broken enabled "Add to Circle" button when 0 connected peers matched.
    if (!isCreate && !isRename && !isDelete && !isRemove && matchedPeers.length === 0 && unmatchedPeople.length > 0 && !existingCircleMemberIds.some((id) => matchedPeers.some((p) => p.userId === id))) {
      const inviteShare = buildInviteToOneShare();
      const recoveryActions = [
        ...directoryTargets.choose.map((m) => ({
          id: `choose:${m.userId}`,
          label: `I mean ${directoryPersonLabel(m)}`,
          variant: "secondary" as const,
        })),
        ...directoryTargets.connect
          .filter((m) => !sentConnectUserIds.includes(m.userId))
          .map((m) => ({
            id: `connect:${m.userId}`,
            label: sendingConnectUserId === m.userId ? "Sending request" : `Send connection request to ${directoryPersonLabel(m)}`,
            variant: "primary" as const,
          })),
        ...(inviteShare && (notOnHusshPeople.length > 0 || (directoryMatches.length === 0 && uncheckedPeople.length === 0))
          ? [{ id: "copy-invite", label: inviteCopiedNotice ? "Invite link copied" : "Copy invite link", variant: "secondary" as const }]
          : []),
        { id: "cancel", label: "Not now" },
      ];
      return (
        <LocationChatActionCard
          model={{
            phase: "recovery",
            title: `Connect before adding to ${circleLabel}`,
            description:
              inviteCopiedNotice ||
              (directoryMatches.length > 0
                ? directoryTargets.choose.length
                  ? directoryMatchNote(directoryMatches, " but not connected yet.")
                  : `${directoryMatches.map(directoryPersonLabel).join(", ")} ${directoryMatches.length === 1 ? "is" : "are"} on Hussh but not connected yet. Send a connection request below — once they accept, you can add them to ${circleLabel}.`
                : uncheckedPeople.length > 0 && notOnHusshPeople.length === 0
                  ? uncheckedPeopleNote(uncheckedPeople)
                  : `${unmatchedPeople.map(formatPersonDisplayCase).join(", ")} ${unmatchedPeople.length === 1 ? "isn’t" : "aren’t"} in your connections yet. Share an invite link so they can join One first.`),
            facts: [
              ...directoryMatches.map((m) => ({
                label: directoryPersonLabel(m),
                value:
                  sentConnectUserIds.includes(m.userId) || m.relationship === "pending_outgoing"
                    ? "Connection request sent"
                    : "On Hussh (not connected yet)",
              })),
              ...(notOnHusshPeople.length
                ? [{ label: "Couldn’t find", value: notOnHusshPeople.join(", ") }]
                : []),
              ...(uncheckedPeople.length
                ? [{ label: "Couldn’t check just now", value: uncheckedPeople.join(", ") }]
                : []),
            ],
            actions: recoveryActions,
            error,
          }}
          busy={busy || sendingConnectUserId !== null}
          onRecover={(actionId) => {
            if (actionId === "cancel") {
              dismiss();
              return;
            }
            if (actionId.startsWith("choose:")) {
              setChosenMatchIds((prev) => [...prev, actionId.slice("choose:".length)]);
              return;
            }
            if (actionId.startsWith("connect:")) {
              const targetId = actionId.slice("connect:".length);
              const match = directoryMatches.find((m) => m.userId === targetId);
              if (!match) return;
              setSendingConnectUserId(targetId);
              setError(undefined);
              void sendChatConnectionRequest({ ownerId, addresseeUserId: targetId })
                .then(() => {
                  setSentConnectUserIds((prev) => [...prev, targetId]);
                  const msg = `Connection request sent to ${match.displayName}. Once they accept, you can add them to ${circleLabel}.`;
                  setInviteCopiedNotice(msg);
                  commitSettlement(msg, { title: "Connection request sent" });
                })
                .catch((err) => {
                  setError(err instanceof Error ? err.message : `Could not send connection request to ${match.displayName}.`);
                })
                .finally(() => setSendingConnectUserId(null));
              return;
            }
            if (actionId === "copy-invite" && inviteShare) {
              void navigator.clipboard
                ?.writeText(inviteShare.url)
                .then(() => {
                  const msg = `Invite link copied (${inviteShare.url}).`;
                  setInviteCopiedNotice(msg);
                  onConversationText?.(msg);
                })
                .catch(() => shareLink(inviteShare).catch(() => undefined));
            }
          }}
        />
      );
    }

    if (isCreate) {
      const existingOwnedCircle =
        matchedCircle && (matchedCircle.role === "owner" || !matchedCircle.role)
          ? matchedCircle
          : null;
      const targetName =
        createdCircle?.name ||
        existingOwnedCircle?.name ||
        proposal.circles?.[0]?.trim() ||
        newCircleName ||
        "New Circle";
      if (busy && !error && proposal.autoExecute === true) {
        return (
          <LocationChatActionCard
            model={{
              phase: "result",
              title: `Creating “${targetName}”`,
              status: personLabels
                ? `Creating ${targetName} and adding ${personLabels}`
                : `Creating ${targetName}`,
            }}
            busy
          />
        );
      }
      const showCreatedRetry = Boolean(createdCircle && (!busy || error));
      const inviteShare = unmatchedPeople.length > 0 ? buildInviteToOneShare() : null;
      const createRecoveryActions =
        unmatchedPeople.length > 0
          ? [
              ...directoryTargets.choose.map((m) => ({
                id: `choose:${m.userId}`,
                label: `I mean ${directoryPersonLabel(m)}`,
                variant: "secondary" as const,
              })),
              ...directoryTargets.connect
                .filter((m) => !sentConnectUserIds.includes(m.userId))
                .map((m) => ({
                  id: `connect:${m.userId}`,
                  label:
                    sendingConnectUserId === m.userId
                      ? "Sending request"
                      : `Send connection request to ${directoryPersonLabel(m)}`,
                  variant: "secondary" as const,
                })),
              ...(inviteShare &&
              (notOnHusshPeople.length > 0 ||
                (directoryMatches.length === 0 && uncheckedPeople.length === 0))
                ? [
                    {
                      id: "copy-invite",
                      label: inviteCopiedNotice ? "Invite link copied" : "Copy invite link",
                      variant: "secondary" as const,
                    },
                  ]
                : []),
            ]
          : [];
      const unmatchedFacts: { label: string; value: string }[] = [];
      if (unmatchedPeople.length > 0) {
        for (const m of directoryMatches) {
          unmatchedFacts.push({
            label: directoryPersonLabel(m),
            value:
              sentConnectUserIds.includes(m.userId) || m.relationship === "pending_outgoing"
                ? "Connection request sent"
                : "On Hussh (not connected yet)",
          });
        }
        if (notOnHusshPeople.length > 0) {
          unmatchedFacts.push({
            label: "Not found",
            value: notOnHusshPeople.join(", "),
          });
        }
        if (uncheckedPeople.length > 0) {
          unmatchedFacts.push({
            label: "Not found",
            value: uncheckedPeople.join(", "),
          });
        }
        if (unmatchedFacts.length === 0 && unmatchedLabels) {
          unmatchedFacts.push({ label: "Not found", value: unmatchedLabels });
        }
      }
      const createUnmatchedNote =
        unmatchedPeople.length === 0
          ? ""
          : inviteCopiedNotice
            ? ` ${inviteCopiedNotice}`
            : directoryMatches.length > 0
              ? directoryTargets.choose.length
                ? ` ${directoryMatchNote(directoryMatches, " but not connected yet.")}`
                : ` ${directoryMatches.map(directoryPersonLabel).join(", ")} ${directoryMatches.length === 1 ? "is" : "are"} on Hussh but not connected yet. Send a connection request below, and add them to ${targetName} once they accept.`
              : `${unmatchedNotice}${inviteShare ? " You can share an invite link below." : ""}`;
      return (
        <LocationChatActionCard
          model={{
            phase: "review",
            title: existingOwnedCircle
              ? `Add members to “${targetName}”`
              : showCreatedRetry
                ? `Add members to “${targetName}”`
                : `Create Circle “${targetName}”`,
            facts: [
              { label: "Circle name", value: targetName },
              ...(personLabels ? [{ label: "Add", value: personLabels }] : []),
              ...unmatchedFacts,
            ],
            description: existingOwnedCircle
              ? personLabels
                ? `You already have a ${targetName} circle. Add ${personLabels} without creating a duplicate Circle.${createUnmatchedNote}`
                : `You already have a ${targetName} circle.${createUnmatchedNote}`
              : showCreatedRetry
                ? `${targetName} was already created. Retry adding ${personLabels} without creating another Circle.${createUnmatchedNote}`
                : personLabels
                  ? `Creates ${targetName} and adds ${personLabels}.${createUnmatchedNote} No live location is shared automatically.`
                  : unmatchedLabels
                    ? `Creates a new Location Circle named ${targetName}.${createUnmatchedNote}`
                    : `Creates a new Location Circle named ${targetName}.`,
            confirmLabel: existingOwnedCircle
              ? `Add to ${targetName}`
              : showCreatedRetry
                ? "Retry adding members"
                : "Create Circle",
            ...(createRecoveryActions.length > 0 ? { actions: createRecoveryActions } : {}),
            error,
          }}
          busy={busy || sendingConnectUserId !== null}
          onDismiss={dismiss}
          onRecover={
            createRecoveryActions.length > 0
              ? (actionId) => {
                  if (actionId.startsWith("choose:")) {
                    setChosenMatchIds((prev) => [...prev, actionId.slice("choose:".length)]);
                    return;
                  }
                  if (actionId.startsWith("connect:")) {
                    const targetId = actionId.slice("connect:".length);
                    const match = directoryMatches.find((m) => m.userId === targetId);
                    if (!match) return;
                    setSendingConnectUserId(targetId);
                    setError(undefined);
                    void sendChatConnectionRequest({ ownerId, addresseeUserId: targetId })
                      .then(() => {
                        setSentConnectUserIds((prev) => [...prev, targetId]);
                        const msg = `Connection request sent to ${match.displayName}. Once they accept, you can add them to ${targetName}.`;
                        setInviteCopiedNotice(msg);
                        onConversationText?.(msg);
                      })
                      .catch((err) => {
                        setError(
                          err instanceof Error
                            ? err.message
                            : `Could not send connection request to ${match.displayName}.`,
                        );
                      })
                      .finally(() => setSendingConnectUserId(null));
                    return;
                  }
                  if (actionId === "copy-invite" && inviteShare) {
                    void navigator.clipboard
                      ?.writeText(inviteShare.url)
                      .then(() => {
                        const msg = `Invite link copied (${inviteShare.url}).`;
                        setInviteCopiedNotice(msg);
                        onConversationText?.(msg);
                      })
                      .catch(() => shareLink(inviteShare).catch(() => undefined));
                  }
                }
              : undefined
          }
          onConfirm={async (_, event) => {
            if (!event.nativeEvent.isTrusted) return;
            setBusy(true);
            setError(undefined);
            let activeCircle =
              createdCircle ??
              (existingOwnedCircle
                ? { id: existingOwnedCircle.id, name: existingOwnedCircle.name }
                : null);
            try {
              if (!activeCircle) {
                const created = await OneLocationService.createNamedCircle({
                  vaultOwnerToken: token,
                  name: targetName,
                  kind: "other",
                });
                activeCircle = { id: created.id, name: created.name };
                setCreatedCircle(activeCircle);
              }
              if (matchedPeers.length > 0) {
                const membership = await OneLocationService.addNamedCircleMembers({
                  vaultOwnerToken: token,
                  circleId: activeCircle.id,
                  inviteeUserIds: matchedPeers.map((p) => p.userId),
                });
                const outcome = formatCircleMemberAddOutcome({
                  circleName: activeCircle.name,
                  createdNew: true,
                  peers: matchedPeers,
                  result: membership,
                  unmatchedNames: unmatchedPeople,
                });
                commitSettlement(outcome.message, { title: outcome.title, notifyChanged: true });
              } else {
                const outcome = formatCircleMemberAddOutcome({
                  circleName: activeCircle.name,
                  createdNew: true,
                  peers: [],
                  result: { added: [], invited: [], skipped: [], skippedReasons: {} },
                  unmatchedNames: unmatchedPeople,
                });
                commitSettlement(outcome.message, { title: outcome.title, notifyChanged: true });
              }
            } catch (err) {
              const detail =
                err instanceof Error && err.message
                  ? err.message
                  : "Could not create Circle.";
              if (activeCircle) {
                announce();
                setError(
                  `Created ${activeCircle.name} Circle, but adding members failed: ${detail}`,
                );
              } else {
                setError(detail);
              }
            } finally {
              setBusy(false);
            }
          }}
        />
      );
    }

    if (isRename) {
      return (
        <LocationChatActionCard
          model={{
            phase: "review",
            title: `Rename ${circleLabel}`,
            facts: [
              { label: "Current name", value: circleLabel },
              { label: "New name", value: newCircleName || "Enter a new name" },
            ],
            description: "Renames this Circle without affecting any active or future location shares.",
            confirmLabel: "Rename Circle",
            error,
          }}
          busy={busy}
          onDismiss={dismiss}
          onConfirm={async (_, event) => {
            if (!event.nativeEvent.isTrusted) return;
            if (!matchedCircle) {
              setError(`Could not find Circle “${circleLabel}”.`);
              return;
            }
            if (!newCircleName) {
              setError("Please specify the new Circle name.");
              return;
            }
            setBusy(true);
            setError(undefined);
            try {
              await OneLocationService.updateNamedCircle({
                vaultOwnerToken: token,
                circleId: matchedCircle.id,
                name: newCircleName,
              });
              const msg = `Renamed ${matchedCircle.name} to ${newCircleName}. Existing shares continue unchanged.`;
              commitSettlement(msg, { title: "Circle renamed", notifyChanged: true });
            } catch (err) {
              setError(err instanceof Error ? err.message : "Could not rename Circle.");
            } finally {
              setBusy(false);
            }
          }}
        />
      );
    }

    if (isDelete) {
      return (
        <LocationChatActionCard
          model={{
            phase: "review",
            title: `Delete Circle “${circleLabel}”`,
            facts: [{ label: "Circle", value: circleLabel }],
            description:
              "Permanently deletes this Circle and stops any active location shares created through it. Your Hussh connections remain intact.",
            confirmLabel: "Delete Circle",
            confirmTone: "destructive",
            error,
          }}
          busy={busy}
          onDismiss={dismiss}
          onConfirm={async (_, event) => {
            if (!event.nativeEvent.isTrusted) return;
            if (!matchedCircle) {
              setError(`Could not find Circle “${circleLabel}”.`);
              return;
            }
            if (matchedCircle.systemKind === "trusted") {
              setError("Your default Trusted Circle cannot be deleted.");
              return;
            }
            setBusy(true);
            setError(undefined);
            try {
              await OneLocationService.deleteNamedCircle({
                vaultOwnerToken: token,
                circleId: matchedCircle.id,
              });
              const msg = `Deleted ${matchedCircle.name} Circle.`;
              commitSettlement(msg, { title: "Circle deleted", notifyChanged: true });
            } catch (err) {
              setError(err instanceof Error ? err.message : "Could not delete Circle.");
            } finally {
              setBusy(false);
            }
          }}
        />
      );
    }

    const personLabel = personLabels || targetPeer?.displayName || proposal.people?.[0] || "Contact";
    const addSubjectLabel = personLabels || personLabel;
    return (
      <LocationChatActionCard
        model={{
          phase: "review",
          title: isRemove ? `Remove from ${circleLabel}` : `Add to ${circleLabel}`,
          subject: { label: isRemove ? personLabel : addSubjectLabel },
          ...(!isRemove && unmatchedLabels
            ? { facts: [{ label: "Not found", value: unmatchedLabels }] }
            : null),
          description: isRemove
            ? `Removes ${personLabel} from ${circleLabel} and stops any active location shares with them.`
            : `Adds ${addSubjectLabel} to ${circleLabel}.${unmatchedNotice} This does not automatically start sharing your live location.`,
          confirmLabel: isRemove ? "Remove member" : "Add to Circle",
          confirmTone: isRemove ? "destructive" : "default",
          error,
        }}
        busy={busy}
        onDismiss={dismiss}
        onConfirm={async (_, event) => {
          if (!event.nativeEvent.isTrusted) return;
          const targetPeers = matchedPeers.length > 0 ? matchedPeers : targetPeer ? [targetPeer] : [];
          if (targetPeers.length === 0) {
            setError(
              `Could not find ${isRemove ? personLabel : (unmatchedLabels || addSubjectLabel)} in your Location connections.`,
            );
            return;
          }
          if (!matchedCircle) {
            setError(
              proposal.circles?.[0]
                ? `Could not find Circle “${proposal.circles[0]}”.`
                : "No Location Circle found yet. Create a Circle first in Location.",
            );
            return;
          }
          setBusy(true);
          setError(undefined);
          try {
            if (isRemove) {
              for (const peer of targetPeers) {
                await OneLocationService.removeNamedCircleMember({
                  vaultOwnerToken: token,
                  circleId: matchedCircle.id,
                  memberUserId: peer.userId,
                });
              }
              const removedNames = targetPeers.map((p) => p.displayName).join(", ");
              const msg = `${removedNames} removed from ${matchedCircle.name}.`;
              commitSettlement(msg, { title: "Removed from Circle", notifyChanged: true });
            } else {
              const membership = await OneLocationService.addNamedCircleMembers({
                vaultOwnerToken: token,
                circleId: matchedCircle.id,
                inviteeUserIds: targetPeers.map((peer) => peer.userId),
              });
              const outcome = formatCircleMemberAddOutcome({
                circleName: matchedCircle.name,
                createdNew: false,
                peers: targetPeers,
                result: membership,
                unmatchedNames: unmatchedPeople,
              });
              commitSettlement(outcome.message, { title: outcome.title, notifyChanged: true });
            }
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not update Circle membership.");
          } finally {
            setBusy(false);
          }
        }}
      />
    );
  }

  // US-037: Remove from trusted location sharing & block future location requests
  const ambiguousBlock = candidatePeers.length > 1 && (proposal.people?.length ?? 0) === 1;
  const targetPeer = matchedPeers[0];
  if (settled) {
    return (
      <LocationChatActionCard
        model={{
          phase: "result",
          title: "Location access blocked",
          status: status ?? "Removed from trusted location sharing.",
        }}
      />
    );
  }
  return (
    <LocationChatActionCard
      model={{
        phase: "review",
        title: "Remove from Location sharing",
        ...(!ambiguousBlock
          ? { subject: { label: targetPeer?.displayName || proposal.people?.[0] || "Contact" } }
          : {
              choiceLabel: "Choose exact contact to block",
              choices: candidatePeers.map((peer) => ({
                id: peer.userId,
                label: peer.displayName,
                detail: peerDetail(peer, candidatePeers),
              })),
            }),
        description:
          "Stops any active location shares, declines pending requests, and blocks future location requests from this person. Your other Hussh connections remain untouched.",
        confirmLabel: "Block location requests",
        confirmTone: "destructive",
        error,
      }}
      busy={busy}
      onDismiss={dismiss}
      onConfirm={async ({ choiceId }, event) => {
        if (!event.nativeEvent.isTrusted) return;
        const chosenPeer = ambiguousBlock
          ? candidatePeers.find((peer) => peer.userId === choiceId)
          : targetPeer;
        if (!chosenPeer) {
          setError("Could not find that contact in your Location connections.");
          return;
        }
        setBusy(true);
        setError(undefined);
        try {
          const res = await OneLocationService.blockLocationPeer({
            vaultOwnerToken: token,
            blockedUserId: chosenPeer.userId,
            reason: "removed_from_trusted_location_circle",
          });
          const msg = `${chosenPeer.displayName} can no longer request your location (${res.revokedGrantIds.length} active ${res.revokedGrantIds.length === 1 ? "share" : "shares"} stopped).`;
          commitSettlement(msg, { title: "Blocked", notifyChanged: true });
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not block location requests.");
        } finally {
          setBusy(false);
        }
      }}
    />
  );
}
