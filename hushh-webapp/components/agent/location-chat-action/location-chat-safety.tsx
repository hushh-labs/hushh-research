"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LocationChatSend } from "./location-chat-send";
import { SmsContactsFlow } from "@/components/one-location/redesign/sms-contacts-flow";
import { EmergencyCallLink, SosPanel, type SosDispatchStatus } from "@/components/one-location/redesign/sos-panel";
import { Button } from "@/components/ui/button";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import type { LocationSafetyAction } from "@/lib/agent/main-chat-location-contract";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import {
  loadChatSosActiveReview, loadChatSosReview, sendChatSos, stopChatSos,
  type ChatSosDelivery, type ChatSosReview,
} from "@/lib/one-location/chat-sos";
import { resolveCircleRecipientSelection } from "@/lib/one-location/circle-recipient-selection";
import { readOneLocationControlState, updateOneLocationControlState } from "@/lib/one-location/location-control-state";
import { subscribeToOneLocationStateChanges } from "@/lib/one-location/one-location-state-events";
import { LocationBus } from "@/lib/one-location/location-bus";
import { OneLocationService } from "@/lib/one-location/service";
import { isSosShareReadyRecipient } from "@/lib/one-location/sos-trigger";
import { isForeignSmsSystemCircle } from "@/lib/one-location/system-circles";
import { ONE_LOCATION_SHARE_NOTE_MAX_LENGTH } from "@/lib/one-location/message-limits";
import type { OneLocationCircleSummary, OneLocationRecipient } from "@/lib/one-location/types";
import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import { LocationChatActionCard } from "./location-chat-action-card";
import { captureChatLocation, chatLocationPermissionIssue, detectBlockedChatLocationPermission, enableChatDeviceLocation, formatChatLocationPermissionBlock, LocationChatPermissionRecovery, useAutoResumeOnLocationPermissionGrant, type ChatLocationPermissionIssue } from "./location-chat-permission";
import { formatLocationClockTime, locationReviewDecision, locationTextPage, nextLocationTextPage, type LocationConversationReply, type LocationWaitingReview } from "@/lib/agent/main-chat-location-conversation";
import { locationYesNeedsTap } from "@/lib/agent/typed-confirmation";
import { useLocationConversationTurn, type LocationConversationProps } from "./use-location-conversation-turn";

const REVIEW_TIMEOUT_MS = 15_000;

function personName(person: OneLocationRecipient) {
  return person.displayName.trim() || "Emergency contact";
}

function deliveryStatus(result: ChatSosDelivery | null): SosDispatchStatus | undefined {
  if (!result) return undefined;
  if (result.delivery.some((row) => row.alerted === true)) {
    return "sent";
  }
  if (result.emailed) return "email-only";
  return result.delivery.some((row) => !row.failed) ? "unconfirmed" : "failed";
}

function deliveryFacts(result: ChatSosDelivery) {
  const confirmed = result.delivery.filter((row) => row.alerted === true).map((row) => row.displayName);
  const sharedWithoutPush = result.delivery
    .filter((row) => !row.failed && row.alerted === false)
    .map((row) => row.displayName);
  const failed = result.delivery.filter((row) => row.failed).map((row) => row.displayName);
  const unknown = result.delivery.filter((row) => !row.failed && row.alerted === null).map((row) => row.displayName);
  const liveGrantCount = result.incident?.grantIds?.length ?? 0;
  const startedMs = result.incident?.startedAt ? Date.parse(result.incident.startedAt) : NaN;
  const sentClock = formatLocationClockTime(
    (Number.isFinite(startedMs) ? new Date(startedMs) : new Date()).toISOString(),
  );
  return [
    ...(confirmed.length ? [{ label: "SMS alerts sent", value: confirmed.join(", ") }] : []),
    ...(sharedWithoutPush.length
      ? [{ label: "Live location shared (no push device)", value: sharedWithoutPush.join(", ") }]
      : []),
    ...(confirmed.length || sharedWithoutPush.length || liveGrantCount > 0
      ? [{ label: "Sent", value: sentClock }]
      : failed.length || unknown.length
        ? [{ label: "Attempted", value: sentClock }]
        : []),
    {
      label: "Live location",
      value: liveGrantCount > 0 ? "Active and sharing" : "Not started",
    },
    ...(failed.length ? [{ label: "SMS alerts not confirmed", value: failed.join(", ") }] : []),
    ...(unknown.length ? [{ label: "SMS delivery unknown", value: unknown.join(", ") }] : []),
    ...(result.skippedNotReady.length ? [{ label: "Contacts not ready", value: result.skippedNotReady.map(personName).join(", ") }] : []),
    ...(result.unavailableContactCount ? [{ label: "Unavailable contacts", value: String(result.unavailableContactCount) }] : []),
  ];
}

export function LocationChatSafety({ sendHost, action, ownerId, token, allowReview, hidden, initialNote, onFinished, onConversationReply, onConversationText }: {
  sendHost?: HTMLElement | null;
  action: LocationSafetyAction;
  ownerId: string;
  token: string;
  allowReview: boolean;
  hidden?: boolean;
  initialNote?: string;
  onFinished?: (finished: boolean) => void;
} & LocationConversationProps) {
  const [editing, setEditing] = useState(action === "sms_contacts");
  const [closed, setClosed] = useState(false);
  const [review, setReview] = useState<ChatSosReview | null>(null);
  const [directory, setDirectory] = useState<{ recipients: OneLocationRecipient[]; circles: OneLocationCircleSummary[] }>();
  const [delivery, setDelivery] = useState<ChatSosDelivery | null>(null);
  const [checkingEmail, setCheckingEmail] = useState(false);
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();
  const [contactEdit, setContactEdit] = useState<{ id: string; name: string; remove: boolean; members?: string[]; names?: string[] }>();
  const [contactPrompt, setContactPrompt] = useState<string>();
  const [rosterPage, setRosterPage] = useState<number | null>(null);
  const [alertNote, setAlertNote] = useState(() => initialNote?.trim() ?? "");
  const [previewLocationLabel, setPreviewLocationLabel] = useState<string | null>(null);
  const [permissionIssue, setPermissionIssue] = useState<ChatLocationPermissionIssue>(null);
  const [deviceReady, setDeviceReady] = useState(false);
  const [permissionGranted, setPermissionGranted] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const busy = useRef<symbol | null>(null);
  const sendRevision = useRef(0);
  const readRevision = useRef(0);
  const session = useRef<{ ownerId: string; token: string; allowReview: boolean; closed: boolean } | null>(null);
  useLayoutEffect(() => {
    session.current = { ownerId, token, allowReview, closed };
    return () => { session.current = null; };
  }, [ownerId, token, allowReview, closed]);
  const sameSession = useCallback(() => session.current?.ownerId === ownerId && session.current.token === token, [ownerId, token]);
  const isCurrent = useCallback(() => sameSession() && Boolean(session.current?.allowReview && !session.current.closed), [sameSession]);

  const loadReview = useCallback(() => {
    if (!isCurrent() || busy.current) return;
    const read = ++readRevision.current;
    const current = () => isCurrent() && read === readRevision.current;
    const load = action === "sos_stop" ? loadChatSosActiveReview : loadChatSosReview;
    void load({ ownerId, token, isCurrent: current }).then((next) => {
      if (current()) setReview(next);
    }).catch((caught) => {
      if (current()) setError(message(caught));
    });
  }, [action, isCurrent, ownerId, token]);

  useEffect(() => {
    if (!allowReview || closed) return;
    loadReview();
    const unsubscribe = subscribeToOneLocationStateChanges((event) => {
      if (event.userId === ownerId) loadReview();
    });
    window.addEventListener("focus", loadReview);
    const cancelPendingReads = () => { ++readRevision.current; };
    return () => {
      cancelPendingReads();
      unsubscribe();
      window.removeEventListener("focus", loadReview);
    };
  }, [allowReview, closed, loadReview, ownerId, refreshKey]);

  // Bound only the read. A timeout must never replay a send or stop request.
  useEffect(() => {
    if (!allowReview || closed || review || error || action === "sms_contacts") return;
    const timer = window.setTimeout(() => {
      ++readRevision.current;
      setError("Checking your alert took too long. Try again or cancel.");
    }, REVIEW_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [action, allowReview, closed, error, refreshKey, review]);

  useEffect(() => {
    if (!editing || !allowReview || closed || directory) return;
    let current = true;
    void Promise.all([OneLocationService.listRecipients(token), OneLocationService.listCircles(token)]).then(([recipients, circles]) => {
      if (current && isCurrent()) setDirectory({ recipients: recipients.filter((person) => person.userId !== ownerId), circles: circles.filter(circle => !isForeignSmsSystemCircle(circle)) });
    }).catch((caught) => { if (current && isCurrent()) setError(message(caught)); });
    return () => { current = false; };
  }, [allowReview, closed, directory, editing, isCurrent, ownerId, refreshKey, token]);

  const roster = new Set(review?.contactUserIds);
  const ready = review?.recipients.filter(person => roster.has(person.userId) && isSosShareReadyRecipient(person)) ?? [];
  useEffect(() => {
    if (!allowReview || closed || editing || action !== "sos_review" || !review) return;
    const isActive = Boolean(review.activeGrants.length || review.incident?.grantIds.length);
    if (isActive || !ready.length || readOneLocationControlState(ownerId).paused) return;
    let active = true;
    // Silently warm up a fresh GPS fix ONLY when browser/OS permission is
    // already granted — never prompts on mount, and eliminates cold GPS
    // timeouts when the user taps Send SMS alert.
    void (async () => {
      if (typeof OneLocationService.getPermissionState !== "function") return;
      const perm = await OneLocationService.getPermissionState().catch(() => null);
      if (!active) return;
      const blocked = detectBlockedChatLocationPermission(perm);
      if (blocked) {
        setPermissionIssue(blocked);
        setPermissionGranted(false);
        return;
      }
      if (perm?.state !== "granted") return;
      setPermissionIssue(null);
      setPermissionGranted(true);
      if (typeof OneLocationService.captureCurrentPosition === "function") {
        void OneLocationService.captureCurrentPosition({
          maxAgeMs: 25_000,
          fastNetworkFallback: true,
        }).catch(() => undefined);
      }
    })();
    return () => {
      active = false;
    };
  }, [action, allowReview, closed, editing, ownerId, ready.length, review]);

  function close() {
    if (busy.current && editing) return;
    if (editing && action !== "sms_contacts") {
      setEditing(false);
      setError(undefined);
      loadReview();
    } else {
      ++readRevision.current;
      ++sendRevision.current;
      setError(undefined);
      if (busy.current || checkingEmail) {
        setStatus("Stopped waiting. Check the alert status in Location. Sharing may still be active.");
      }
      setClosed(true);
    }
  }
  useBackLayer(ROUTES.HOME, allowReview && !closed && !hidden ? 1 : 0, () => { close(); return true; });

  function retry() {
    setError(undefined);
    setRefreshKey((value) => value + 1);
  }

  async function run<T>(key: string, perform: (release: () => void) => Promise<T>): Promise<T | undefined> {
    if (!isCurrent() || busy.current) return undefined;
    const operation = Symbol(key);
    busy.current = operation;
    ++readRevision.current;
    setBusyKey(key);
    setError(undefined);
    setStatus(undefined);
    const release = () => {
      if (busy.current !== operation) return;
      busy.current = null;
      if (sameSession()) setBusyKey(null);
    };
    try {
      return await perform(release);
    } catch (caught) {
      if (isCurrent() && busy.current === operation) {
        const issue = chatLocationPermissionIssue(caught);
        setError(message(caught, permissionGranted && !issue));
        setPermissionIssue(issue);
        if (issue) {
          setDeviceReady(false);
          setPermissionGranted(false);
        }
      }
      return undefined;
    } finally {
      release();
    }
  }

  const loadMembers = useCallback(async (circleId: string) => {
    const circle = await OneLocationService.getCircle({ vaultOwnerToken: token, circleId });
    if (!isCurrent() || circle.systemKind === "trusted" || isForeignSmsSystemCircle(circle)) throw new Error("This Circle is unavailable.");
    return resolveCircleRecipientSelection({ circle, currentUserId: ownerId });
  }, [isCurrent, ownerId, token]);

  async function refreshRoster() {
    if (!isCurrent()) return;
    const updated = await loadChatSosReview({ ownerId, token, isCurrent });
    if (isCurrent()) setReview(updated);
  }

  async function changeContact(userId: string, removing: boolean) {
    return await run(`sms-contact:${userId}`, async () => {
      const contacts = await (removing ? OneLocationService.removeSmsContact : OneLocationService.addSmsContact)({
        vaultOwnerToken: token, recipientUserId: userId,
      });
      if (contacts.includes(userId) === removing) throw new Error("Your emergency contacts could not be updated.");
      CacheSyncService.onOneLocationStateMutated(ownerId, ["workspace"]);
      if (!isCurrent()) return false;
      setReview((current) => current ? { ...current, contactUserIds: contacts } : current);
      setStatus(removing ? "Emergency contact removed." : "Emergency contact added.");
      try { await refreshRoster(); } catch { setError("Emergency contacts were saved. Refresh to check the current list."); }
      return true;
    }) ?? false;
  }

  async function addCircleMembers(circleId: string, userIds: string[], requireSameMembers = false) {
    await run(`sms-circle:${circleId}`, async () => {
      const selection = await loadMembers(circleId);
      if (!isCurrent()) return;
      if (requireSameMembers) {
        const currentIds = selection.ready.filter(({ recipient }) => !review?.contactUserIds.includes(recipient.userId))
          .map(({ recipient }) => recipient.userId);
        if (currentIds.length !== userIds.length || currentIds.some(id => !userIds.includes(id))) {
          throw new Error("The Circle membership changed. Ask again to review the current members.");
        }
      }
      const targets = selection.ready.filter(({ recipient }) => userIds.includes(recipient.userId) &&
        !review?.contactUserIds.includes(recipient.userId));
      const results = await Promise.allSettled(targets.map(({ recipient }) => OneLocationService.addSmsContact({
        vaultOwnerToken: token, recipientUserId: recipient.userId,
      })));
      const added = targets.filter(({ recipient }, index) => {
        const result = results[index];
        return result?.status === "fulfilled" && result.value.includes(recipient.userId);
      }).length;
      if (added) CacheSyncService.onOneLocationStateMutated(ownerId, ["workspace"]);
      if (!isCurrent()) return;
      setStatus(`Added ${added} of ${targets.length} emergency contacts.`);
      await refreshRoster();
    });
  }

  async function send(note?: string | null, fromConversation = false) {
    if (!review || !ready.length || active || editing || busy.current || !(deviceReady || fromConversation) || readOneLocationControlState(ownerId).paused) return;
    const revision = ++sendRevision.current;
    const current = () => isCurrent() && revision === sendRevision.current;
    const result = await run("send", (release) => sendChatSos({ ownerId, token, review: { ...review, recipients: ready }, note, isCurrent: current,
      onPublished: (published) => {
        if (!current()) return;
        setReview({ ...review, incident: published.incident });
        setDelivery({ ...published, emailed: 0, withoutEmail: [] });
        setCheckingEmail(true);
        release();
      },
    }));
    if (!current()) return;
    setCheckingEmail(false);
    if (result) {
      setReview({ ...review, incident: result.incident });
      setDelivery(result);
    } else {
      loadReview();
    }
  }

  async function stop() {
    if (!review || busy.current) return;
    ++sendRevision.current;
    setCheckingEmail(false);
    const result = await run("stop", () => stopChatSos({ ownerId, token, review, isCurrent }));
    if (!isCurrent()) return;
    if (result) {
      const stillActive = new Set(result.unresolved);
      setReview({
        ...review,
        activeGrants: review.activeGrants.filter((grant) => stillActive.has(grant.id)),
        incident: review.incident && result.unresolved.length ? { ...review.incident, grantIds: result.unresolved } : null,
      });
      if (result.unresolved.length) setError(`Couldn’t stop sharing with ${result.unresolved.length} emergency contact(s). Try stopping the alert again.`);
      else {
        const stopClock = formatLocationClockTime(new Date().toISOString());
        setStatus(`SMS alert stopped (${stopClock}).`);
        setDelivery(null);
        setClosed(true);
      }
    } else {
      loadReview();
    }
  }

  const active = Boolean(review?.activeGrants.length || review?.incident?.grantIds.length);
  const finished = closed || (action === "sos_review" && Boolean(delivery)) ||
    (action === "sos_stop" && Boolean(review) && !active) ||
    (action === "sms_contacts" && Boolean(status));
  useEffect(() => {
    if (allowReview) onFinished?.(finished);
  }, [allowReview, finished, onFinished]);
  const paused = readOneLocationControlState(ownerId).paused;
  const recipients = ready.length > 5 ? `${ready.length} emergency contacts` : ready.map(personName).join(", ");
  const skipped = review ? review.contactUserIds.length - ready.length : 0;
  const contacts = [...new Map([...(directory?.recipients ?? []), ...(review?.recipients ?? [])]
    .map((person) => [person.userId, person])).values()];
  const rosterNames = contacts.filter(person => review?.contactUserIds.includes(person.userId)).map(personName);
  const visibleRoster = action === "sms_contacts" ? rosterNames : ready.map(personName);
  const rosterDetails = locationTextPage(visibleRoster, rosterPage ?? 0, name => name);
  const rosterSummary = rosterNames.length > 5 ? `You have ${rosterNames.length} emergency contacts.`
    : rosterNames.length ? `Your emergency contacts are ${rosterNames.join(", ")}.` : "You have no named emergency contacts.";
  const contactEditLabel = contactEdit?.remove ? "Remove contact" : "Add contact";
  const contactText = !directory || !review ? "Checking your emergency contacts" : contactEdit
    ? `${contactEdit.remove ? "Remove" : "Add"} ${contactEdit.name} ${contactEdit.remove ? "from" : "to"} your emergency contacts? Tap ${contactEditLabel} to confirm, or Cancel.`
    : contactPrompt || `${rosterSummary} Reply “add” or “remove” followed by a name.`;
  /** Adding a contact can be answered in the owner's own words, which One reads. */
  const contactWaiting: LocationWaitingReview | null = contactEdit && !contactEdit.remove && !busyKey &&
    !locationYesNeedsTap(ownerId, { action: "sms_contacts", smsContactOp: "add" })
    ? { actionId: "location.add_emergency_contact", names: contactEdit.names ?? [contactEdit.name] } : null;
  function reviewContactReply(reply: string, read?: "confirm" | "cancel"): ReturnType<LocationConversationReply> {
    if (!directory || !review || (read && !contactWaiting)) return false;
    const decision = read ?? (contactWaiting ? null : locationReviewDecision(reply));
    if (decision === "cancel") { setClosed(true); return true; }
    if (contactEdit && decision === "confirm") {
      if (locationYesNeedsTap(ownerId, { action: "sms_contacts", smsContactOp: contactEdit.remove ? "remove" : "add" })) {
        return { tap: contactEditLabel };
      }
      const edit = contactEdit;
      setContactEdit(undefined);
      if (edit.members) void addCircleMembers(edit.id, edit.members, true);
      else void changeContact(edit.id, edit.remove);
      return true;
    }
    const match = /^(add|remove)\s+(.+?)(?:\s+(?:to|from) my emergency contacts)?[.!]?$/i.exec(reply.trim());
    if (!match) return false;
    const normalize = (value: string) => value.normalize("NFKC").trim().toLowerCase();
    const name = normalize(match[2]!);
    const remove = normalize(match[1]!) === "remove";
    const people = contacts.filter(person => [personName(person), `${personName(person)} ${person.maskedPhone || ""}`]
      .some(label => normalize(label) === name));
    const circles = remove ? [] : directory.circles.filter(circle => circle.systemKind !== "trusted" &&
      [circle.name, `${circle.name} circle`].some(label => normalize(label) === name));
    // "add him" about the contact on the card is an answer to it, so One reads it.
    if (contactWaiting && (people.length + circles.length === 0 || (!remove && (people[0]?.userId ?? circles[0]?.id) === contactEdit?.id))) return false;
    setContactEdit(undefined);
    if (people.length + circles.length !== 1) {
      const labels = people.map(person => [personName(person), person.maskedPhone].filter(Boolean).join(" "));
      setContactPrompt(labels.length > 1 ? `Which contact? Reply with add or remove and the full label: ${labels.join(", ")}.`
        : "Please give the exact connection name or Circle name so I can identify the right emergency contact.");
      return true;
    }
    const person = people[0];
    if (person) {
      if (review.contactUserIds.includes(person.userId) !== remove || (!remove && !isSosShareReadyRecipient(person))) {
        setContactPrompt(`${personName(person)} ${remove ? "is not an emergency contact" : review.contactUserIds.includes(person.userId) ? "is already an emergency contact" : "is not ready to receive a live Location alert"}.`);
      } else {
        setContactEdit({ id: person.userId, name: personName(person), remove });
      }
    } else if (circles[0]) {
      const circle = circles[0];
      void run("review-circle", async () => {
        const selection = await loadMembers(circle.id);
        if (!isCurrent()) return;
        const members = selection.ready.map(row => row.recipient).filter(member => !review.contactUserIds.includes(member.userId));
        if (!members.length) { setContactPrompt("This Circle has no eligible new emergency contacts."); return; }
        setContactEdit({ id: circle.id, name: members.map(personName).join(", "), remove: false, members: members.map(member => member.userId), names: members.map(personName) });
      });
    }
    return true;
  }
  const autoResumeOnGrant = Boolean(
    allowReview &&
      !closed &&
      !editing &&
      (permissionIssue === "denied" || permissionIssue === "services-off"),
  );
  useAutoResumeOnLocationPermissionGrant({
    active: autoResumeOnGrant,
    onGranted: () => {
      if (!isCurrent()) return;
      setPermissionIssue(null);
      setPermissionGranted(true);
      setError(undefined);
      setDeviceReady(true);
      if (typeof OneLocationService.captureCurrentPosition === "function") {
        void OneLocationService.captureCurrentPosition({
          maxAgeMs: 25_000,
          fastNetworkFallback: true,
        }).catch(() => undefined);
      }
    },
  });

  useEffect(() => {
    if (action !== "sos_review" || !ready.length || !allowReview || active || delivery || closed) return;
    let mounted = true;
    const resolvePinLabel = async (point: { latitude: number; longitude: number }) => {
      let label = `${point.latitude.toFixed(4)}, ${point.longitude.toFixed(4)}`;
      if (typeof OneLocationService.reverseGeocode === "function") {
        const geo = await OneLocationService.reverseGeocode({
          vaultOwnerToken: token,
          lat: point.latitude,
          lng: point.longitude,
        }).catch(() => null);
        const geoLabel = (geo?.formattedAddress || geo?.name || "").trim();
        if (mounted && geoLabel) label = geoLabel;
      }
      if (mounted) setPreviewLocationLabel(label);
    };
    void (async () => {
      try {
        // Seed Current pin immediately from any same-session measured fix so
        // pre-confirm Save My Soul always displays the pin before tap (Row 14).
        const warmPoint =
          typeof LocationBus.getRecentMeasuredFix === "function"
            ? LocationBus.getRecentMeasuredFix(ownerId, 5 * 60_000)
            : null;
        if (warmPoint) {
          void resolvePinLabel(warmPoint);
        }
        if (typeof OneLocationService.getPermissionState !== "function") return;
        const perm = await OneLocationService.getPermissionState();
        if (!mounted || perm?.state !== "granted") return;
        if (typeof OneLocationService.captureCurrentPosition !== "function") return;
        const point = await OneLocationService.captureCurrentPosition({
          maxAgeMs: 60_000,
          fastNetworkFallback: true,
        });
        if (!mounted || !point) return;
        await resolvePinLabel(point);
      } catch {
        // Non-prompting preview only; never block alert review.
      }
    })();
    return () => {
      mounted = false;
    };
  }, [action, active, allowReview, closed, delivery, ownerId, permissionGranted, ready.length, token]);

  const text = status || (error
    ? permissionIssue === "denied" || permissionIssue === "services-off"
      ? formatChatLocationPermissionBlock(permissionIssue, { canAutoResume: false })
      : `${error}${action === "sos_review" && ready.length && !paused && !active ? " Tap Try again to retry." : ""}`
    : "") || (action === "sms_contacts" ? closed ? "Cancelled." : busyKey ? "Updating emergency contacts" : contactText : delivery ? [
    ...deliveryFacts(delivery).map(({ label, value }) => `${label}: ${value}.`),
    delivery.error,
    active ? "Tap Stop Save My Soul alert below when you are safe." : undefined,
  ].filter(Boolean).join(" ") : closed ? "Cancelled." : !review ? "Checking your Save My Soul (SMS) alert"
    : busyKey ? "Working on your Save My Soul (SMS) request"
      : action === "sos_stop" ? active ? "Stop your active Save My Soul (SMS) alert and its location shares? Tap Stop Save My Soul alert to confirm, or Cancel." : "You have no active Save My Soul (SMS) alert."
        : active ? "Your Save My Soul (SMS) alert is already active."
          : !ready.length ? "No emergency contacts are set up in your Save My Soul (SMS) Circle yet, so no alert will be sent. Add an emergency contact first, or dial 112 for immediate help."
            : paused ? "Location updates are paused. Resume them on this device? Your existing shares can start updating again. Tap Resume updates to confirm, or Cancel."
              : permissionIssue === "denied" || permissionIssue === "services-off"
                ? formatChatLocationPermissionBlock(permissionIssue, { canAutoResume: false })
                : alertNote.length > ONE_LOCATION_SHARE_NOTE_MAX_LENGTH ? `Your note is too long. Enter up to ${ONE_LOCATION_SHARE_NOTE_MAX_LENGTH} characters, or clear the note.`
                : `Send a Save My Soul (SMS) alert and share your live location with ${recipients}?${previewLocationLabel ? ` Current pin: ${previewLocationLabel}.` : ""}${skipped ? ` ${skipped} emergency contact(s) can’t receive this alert.` : ""}${alertNote ? ` Your note is “${alertNote}”.` : ""} Tap Send Save My Soul alert to confirm, or Cancel.`);
  const showRoster = visibleRoster.length > 5 && !status && !error && !closed && !busyKey && !delivery && !contactEdit && (action === "sms_contacts" || (action === "sos_review" && !active && !paused));
  const displayedText = showRoster ? `${text}\n${rosterPage === null ? "Type “names” to see the contacts." : rosterDetails.text}` : text;
  useLocationConversationTurn({ onConversationReply, onConversationText }, allowReview ? displayedText : null, (reply, _question, read) => {
    if (!isCurrent() || !review || busy.current || closed || status || delivery) return false;
    if (read && action !== "sms_contacts") return false;
    if (showRoster) {
      if (reply.trim().toLowerCase() === "names") { setRosterPage(0); return true; }
      const next = rosterPage === null ? null : nextLocationTextPage(reply, rosterDetails);
      if (next !== null) { setRosterPage(next); return true; }
    }
    if (action === "sms_contacts") {
      if (error) setError(undefined);
      return reviewContactReply(reply, read);
    }
    if (action === "sos_stop" ? !active : active || !ready.length) return false;
    const decision = locationReviewDecision(reply);
    if (decision === "cancel") { close(); return true; }
    if (action === "sos_review" && !paused) {
      if (/^["'“”]?remove\s+note["'“”]?[.!]*$/i.test(reply.trim())) {
        setError(undefined);
        setAlertNote("");
        return true;
      }
      const note = /^(?:["'“”]?note["'“”]?|message|with\s+(?:a\s+)?(?:note|message)(?:\s+of)?)\s*(?::|-|—)?\s*([\s\S]+)$/i.exec(reply.trim());
      if (note) {
        const cleaned = note[1]!.trim().replace(/^(["'“])([\s\S]+)(["'”])$/, "$2").trim();
        if (cleaned) {
          setError(undefined);
          setAlertNote(cleaned);
          return true;
        }
      }
      if (alertNote.length > ONE_LOCATION_SHARE_NOTE_MAX_LENGTH) return false;
    }
    if (decision !== "confirm") return false;
    // Sending, stopping and resuming all need a tap: a typed yes never touches an alert.
    if (action === "sos_review" && paused) return { tap: "Resume updates" };
    if (error) return { tap: "Try again" };
    return { tap: action === "sos_stop" ? "Stop Save My Soul alert" : "Send Save My Soul alert" };
  }, action === "sms_contacts" && !closed && !status && !delivery ? contactWaiting : null);
  if (onConversationText && !hidden && allowReview && !closed && action !== "sms_contacts" &&
      (!review || busyKey || (!active && !ready.length && action === "sos_review" && !delivery))) {
    const needsEmergencyContacts = Boolean(
      review && !busyKey && !active && !ready.length && action === "sos_review" && !delivery,
    );
    const controls = (
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {review && !busyKey ? <EmergencyCallLink /> : null}
        {needsEmergencyContacts ? (
          <Button
            type="button"
            onClick={() =>
              requestInternalAppNavigation({
                href: `${ROUTES.ONE_LOCATION}?action=sms-contacts`,
                source: "tap",
              })
            }
          >
            Add emergency contacts
          </Button>
        ) : null}
        {!review && error ? <Button type="button" onClick={retry}>Try again</Button> : null}
        <Button type="button" variant="outline" onClick={close}>Cancel</Button>
      </div>
    );
    return sendHost ? createPortal(controls, sendHost) : controls;
  }
  if (onConversationText) return <>
    <LocationChatPermissionRecovery issue={permissionIssue} />
    {!hidden && allowReview && action === "sos_review" && review && !editing && !closed && !active && paused && ready.length > 0 &&
      !delivery && !status
      ? <LocationChatSend
          host={sendHost}
          label="Resume updates"
          busy={Boolean(busyKey)}
          onSend={() => {
            setError(undefined);
            void run("device", async () => {
              await enableChatDeviceLocation(isCurrent);
              if (!isCurrent()) return;
              updateOneLocationControlState(ownerId, (control) => ({ ...control, paused: false }));
              setDeviceReady(true);
            });
          }}
          onCancel={close}
        /> : null}
    {!hidden && allowReview && action === "sos_review" && review && !editing && !closed && !active && !paused && ready.length > 0 &&
      !delivery && !status
      ? <LocationChatSend
          host={sendHost}
          label={error ? "Try again" : "Send Save My Soul alert"}
          busy={Boolean(busyKey)}
          disabled={alertNote.length > ONE_LOCATION_SHARE_NOTE_MAX_LENGTH}
          noteValue={alertNote}
          onNoteChange={(value) => { setError(undefined); setAlertNote(value); }}
          notePlaceholder="Optional note (e.g. I am not safe)"
          noteMaxLength={ONE_LOCATION_SHARE_NOTE_MAX_LENGTH}
          onSend={() => { setError(undefined); void send(alertNote || null, true); }}
          onCancel={close}
        /> : null}
    {!hidden && ((allowReview && action === "sos_stop") || (action === "sos_review" && Boolean(delivery))) && review && !closed && active && !status
      ? <LocationChatSend
          host={sendHost}
          label={error ? "Try again" : "Stop Save My Soul alert"}
          busy={Boolean(busyKey)}
          onSend={() => { setError(undefined); void stop(); }}
          onCancel={action === "sos_stop" ? close : undefined}
        /> : null}
    {!hidden && allowReview && action === "sms_contacts" && contactEdit && !closed && !status
      ? <LocationChatSend
          host={sendHost}
          label={contactEditLabel}
          busy={Boolean(busyKey)}
          onSend={() => {
            const edit = contactEdit;
            setContactEdit(undefined);
            if (edit.members) void addCircleMembers(edit.id, edit.members, true);
            else void changeContact(edit.id, edit.remove);
          }}
          onCancel={() => {
            setContactEdit(undefined);
            close();
          }}
        /> : null}
  </>;
  if (!allowReview || closed) return status || delivery ? <LocationChatActionCard model={{
    phase: "result", title: "SMS", status, facts: delivery ? deliveryFacts(delivery) : undefined,
  }} /> : null;
  if (!review && !editing) return <LocationChatActionCard model={{
    phase: "recovery", title: "SMS", description: error ?? "Checking for an SMS alert",
    actions: error ? [{ id: "retry", label: "Try again", variant: "primary" }, { id: "cancel", label: "Cancel" }] : [{ id: "cancel", label: "Cancel" }],
  }} onRecover={(id) => { if (id === "retry") retry(); else close(); }} />;
  if (action === "sos_stop" && !active) return <LocationChatActionCard model={{
    phase: "result", title: "SMS", status: "No active alert.",
  }} />;
  return <div className={`${ONE_CHAT_MUSE_CARD_CLASSNAME} space-y-3 p-3 sm:p-4`}>
    {action !== "sms_contacts" && review ? <div hidden={editing} className="space-y-3">
      {!active && ready.length ? <>
        <LocationChatActionCard model={{
          phase: "result", title: "Alert recipients",
          facts: [
            { label: "Live location and optional message", value: ready.map(personName).join(", ") },
            ...(previewLocationLabel ? [{ label: "Current pin", value: previewLocationLabel }] : []),
            ...(review.contactUserIds.length > ready.length ? [{
              label: "Contacts unable to receive this alert", value: String(review.contactUserIds.length - ready.length),
            }] : []),
          ],
        }} />
        {(!deviceReady || paused) ? <LocationChatActionCard model={{
          phase: "recovery", title: paused ? "Location updates are paused" : "Device location",
          description: paused ? "Resuming updates can restart other active location shares on this device." : "Check your device location before sending the alert.",
          actions: [{ id: "device", label: paused ? "Resume updates" : "Check device location", variant: "primary" }],
        }} busy={busyKey !== null} onRecover={(_, event) => {
          if (!event.nativeEvent.isTrusted) return;
          setPermissionIssue(null);
          void run("device", async () => {
            await captureChatLocation();
            if (!isCurrent()) return;
            if (paused) updateOneLocationControlState(ownerId, (current) => ({ ...current, paused: false }));
            setDeviceReady(true);
          });
        }} /> : null}
      </> : null}
      {!active && review.contactUserIds.length > 0 && !ready.length ? <p role="status" className="text-sm">No emergency contacts are ready to receive this alert.</p> : null}
      <LocationChatPermissionRecovery issue={permissionIssue} />
      <SosPanel
        recipients={ready} contactCount={review.contactUserIds.length}
        sentRecipientNames={delivery?.delivery.filter(row => row.alerted === true).map(row => row.displayName)}
        active={active} dispatchStatus={checkingEmail && deliveryStatus(delivery) !== "sent" ? "sending" : deliveryStatus(delivery)}
        busy={busyKey === "send"} sendBlocked={editing || busyKey !== null || !ready.length || !deviceReady || paused}
        requireTrustedInput stopBusy={busyKey === "stop"}
        onTrigger={send} onStopSos={() => { void stop(); }} onClose={close}
        onEditContacts={() => { if (!busy.current) setEditing(true); }}
        recipientLabel={personName} isRecipientShareReady={isSosShareReadyRecipient}
        emergency={null} emergencyStatus="idle" onResolveEmergencyNumber={() => undefined}
      />
      {delivery ? <LocationChatActionCard model={{
        phase: "result", title: "Alert delivery", facts: deliveryFacts(delivery),
        status: checkingEmail ? "Confirming delivery" : undefined,
        error: delivery.error || undefined,
      }} /> : null}
    </div> : null}
    {editing && directory && review ? <SmsContactsFlow
      embeddedInChat
      recipients={contacts} circles={directory.circles} selectedUserIds={review.contactUserIds} busyKey={busyKey}
      onAdd={(userId) => { void changeContact(userId, false); }}
      onAddCircleMembers={addCircleMembers} onLoadCircleMembers={loadMembers}
      onRemove={(userId) => changeContact(userId, true)}
      recipientLabel={personName}
      recipientSubtitle={(person) => person.maskedPhone || (isSosShareReadyRecipient(person) ? "Ready for SMS" : "Needs to open One")}
      isRecipientShareReady={isSosShareReadyRecipient}
    /> : null}
    {editing && (!directory || !review) && !error ? <p role="status">Loading emergency contacts</p> : null}
    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    {status ? <p role="status" className="text-sm text-muted-foreground">{status}</p> : null}
    <div className="flex flex-wrap justify-end gap-2">
      {error && editing ? <Button type="button" variant="outline" onClick={retry}>Refresh contacts</Button> : null}
      <Button type="button" variant="outline" onClick={close} disabled={editing && busyKey !== null}>{editing ? "Done" : busyKey === "device" ? "Cancel" : "Close"}</Button>
    </div>
  </div>;
}

function message(error: unknown, knownPermissionGranted = false) {
  if (!navigator.onLine) return "You’re offline. Reconnect and try again.";
  if (chatLocationPermissionIssue(error) === "denied") return "Location permission was denied.";
  if (error instanceof Error) {
    if (
      knownPermissionGranted &&
      /turn on location for your device\/browser/i.test(error.message)
    ) {
      return "Location is on, but your browser couldn’t get a fresh fix right now. Try again in a moment.";
    }
    return error.message;
  }
  return "Couldn’t complete this Location action. Try again.";
}
