"use client";

import { NativeLocationLayer, useNativeLocationEnabled } from "./native-location-workspace";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { Check, Loader2, Phone, Siren } from "@/components/icons";
import { Button } from "@/components/ui/button";

import {
  Dialog,
  DialogContent as UnscopedDialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent as UnscopedAlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  HelperText,
  FormLabel,
  RowDescription,
  StatusText,
} from "@/components/app-ui/typography";
import { cn } from "@/lib/utils";
import type { OneLocationRecipient } from "@/lib/one-location/types";
import type {
  EmergencyInfo,
  EmergencyNumberLookupStatus,
} from "@/lib/one-location/emergency-numbers";
import { ONE_LOCATION_SHARE_NOTE_MAX_LENGTH } from "@/lib/one-location/message-limits";
import { withLocationTypography } from "./location-typography";
import { SosHoldProgress } from "./sos-hold-progress";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { formatSosRecipientSummary } from "@/lib/one-location/sos-recipient-summary";

const AlertDialogContent = withLocationTypography(UnscopedAlertDialogContent);
const DialogContent = withLocationTypography(UnscopedDialogContent);

export function EmergencyCallLink({ emergency }: { emergency?: EmergencyInfo | null }) {
  const number = emergency?.number || "112";
  return (
    <div data-testid="sms-local-emergency-reference" className="flex flex-wrap items-center justify-center gap-2">
      <Button
        asChild
        size="standard"
        variant="outline"
        className="px-4 text-[color:var(--app-accent)]"
      >
        <a href={`tel:${number}`}>
          <Phone className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Dial {number}</span>
        </a>
      </Button>
      <HelperText as="p">
        {emergency?.countryName ? `Emergency services in ${emergency.countryName}` : "Check that 112 is your local emergency number."}
      </HelperText>
    </div>
  );
}

const HOLD_DURATION_MS = 2_000;
// Allow ordinary timer scheduling jitter, but never complete an old intent
// when a suspended WebView resumes after its confirmation window.
const HOLD_COMPLETION_GRACE_MS = 1_000;
export type SmsQuickMessage = "Need help now" | "I'm not safe";
/** Presets populate the same editable message that either send control uses. */
const QUICK_MESSAGES: readonly SmsQuickMessage[] = [
  "I'm not safe",
  "Need help now",
];

export type SosDispatchStatus = "sending" | "sent" | "email-only" | "failed" | "unconfirmed";

export type SosPanelProps = {
  recipients: OneLocationRecipient[];
  contactCount?: number;
  /** The authoritative SMS Circle roster is still being reconciled. */
  recipientsLoading?: boolean;
  active: boolean;
  dispatchStatus?: SosDispatchStatus;
  busy: boolean;
  sendBlocked?: boolean;
  requireTrustedInput?: boolean;
  /** Controlled draft message preserved across Edit -> Proceed to SMS navigation. */
  customMessage?: string;
  onCustomMessageChange?: (value: string) => void;
  /** True when location permission is blocked so the panel warns before hold. */
  locationBlocked?: boolean;
  /** True when account-level regular location sharing is turned off (emergency alert overrides). */
  accountSharingOff?: boolean;
  /** True when device location updates are paused locally. */
  deviceLocationPaused?: boolean;
  /** Secondary fallback when location is blocked and user still wants to alert. */
  onSendWithoutLocation?: (message: string) => Promise<void> | void;
  /** Explicit recipient names confirmed on dispatch. */
  sentRecipientNames?: string[];
  /**
   * Returning the handler's promise is load-bearing: the panel awaits it to
   * learn whether the trigger actually started work. `handleTriggerSos` bails
   * out early (no SMS contacts, blocked permission, an incident already live)
   * without ever entering its busy phase, and the panel needs to know so it can
   * release the fired latch instead of sitting on a dead progress ring.
   */
  onTrigger: (message?: string | null) => void | Promise<void>;
  onPrepareSend?: (signal: AbortSignal) => void;
  /**
   * Stop a live SMS session: revokes the location grants created by the
   * alert AND clears the incident, so "SENT · Live now" resets. Kept separate
   * from `onClose` (which only closes the screen without stopping sharing).
   */
  onStopSos: () => void | Promise<unknown>;
  /** True while the stop request is in flight. */
  stopBusy: boolean;
  onClose: () => void;
  onEditContacts: () => void;

  recipientLabel: (recipient: OneLocationRecipient) => string;
  isRecipientShareReady: (recipient: OneLocationRecipient) => boolean;
  emergency: EmergencyInfo | null;
  emergencyStatus: EmergencyNumberLookupStatus;
  onResolveEmergencyNumber: () => void;
};

export function SosPanel({
  recipients,
  contactCount,
  recipientsLoading = false,
  active,
  dispatchStatus,
  busy,
  sendBlocked = false,
  requireTrustedInput = false,
  customMessage: controlledCustomMessage,
  onCustomMessageChange,
  locationBlocked = false,
  accountSharingOff = false,
  deviceLocationPaused = false,
  onSendWithoutLocation,
  sentRecipientNames,
  onTrigger,
  onPrepareSend,
  onStopSos,
  stopBusy,
  onEditContacts,
  onClose,
  recipientLabel,
  emergency,
}: SosPanelProps) {
  const native = useNativeLocationEnabled();
  const [nativeSafetyRevision, setNativeSafetyRevision] = useState(0);
  const [nativeMessageEditing, setNativeMessageEditing] = useState(false);

  const [uncontrolledCustomMessage, setUncontrolledCustomMessage] = useState("");
  const customMessage = controlledCustomMessage ?? uncontrolledCustomMessage;
  const setCustomMessage = useCallback(
    (value: string) => {
      if (controlledCustomMessage === undefined) {
        setUncontrolledCustomMessage(value);
      }
      onCustomMessageChange?.(value);
    },
    [controlledCustomMessage, onCustomMessageChange],
  );
  const [awaitingTrigger, setAwaitingTrigger] = useState(false);
  const [sendingWithoutLocation, setSendingWithoutLocation] = useState(false);
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [recipientsDialogOpen, setRecipientsDialogOpen] = useState(false);
  useBackLayer(ROUTES.ONE_LOCATION, native && (nativeMessageEditing || stopConfirmOpen) ? 4 : 0, () => {
    if (stopConfirmOpen) { if (!stopBusy) setStopConfirmOpen(false); }
    else setNativeMessageEditing(false);
    return true;
  }, { action: "sos" });

  /**
   * The message that actually went out, held for as long as the alert is live.
   *
   * Without it the panel showed a live alert and an editable picker, and the
   * two had no relationship: whatever was selected looked like what had been
   * sent, and changing the selection changed nothing that anyone had received.
   * `null` while nothing is live; `""` when an alert was sent with no message.
   */
  const [sentMessage, setSentMessage] = useState<string | null>(null);

  const [progress, setProgress] = useState(0);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendPreparationRef = useRef<AbortController | null>(null);
  const frameRef = useRef<number | null>(null);
  const holdStartedAtRef = useRef<number | null>(null);
  const holdWallStartedAtRef = useRef<number | null>(null);
  const firedRef = useRef(false);
  const observedBusyRef = useRef(false);

  const customMessageLength = customMessage.length;
  const customMessageLimitExceeded =
    customMessageLength > ONE_LOCATION_SHARE_NOTE_MAX_LENGTH;
  // An empty field is valid. The payload of the alert is the location; the
  // message is an optional note on top of it, so "send with no message" must
  // stay reachable in the state someone is actually in when they need it.
  const selectedMessage = customMessage.trim() || null;
  const customMessageInvalid = customMessageLimitExceeded;
  const recipientCount = contactCount ?? recipients.length;
  const recipientNames = recipients
    .map((item) => recipientLabel(item).trim())
    .filter(Boolean);
  const formattedRecipientNames = formatSosRecipientSummary(recipientNames, recipientCount);
  const hasOverflowRecipients = recipientCount > 2 && recipientNames.length > 2;
  const inlineRecipientNames = recipientNames.slice(0, 2);
  const overflowRecipientCount = Math.max(0, recipientCount - inlineRecipientNames.length);
  const recipientSummaryNode = hasOverflowRecipients ? (
    <>
      <span>{inlineRecipientNames.join(", ")}, and </span>
      <button
        type="button"
        onClick={() => setRecipientsDialogOpen(true)}
        className="inline rounded-sm font-medium text-[color:var(--app-accent)] underline underline-offset-2 hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]"
      >
        {overflowRecipientCount} more
      </button>
    </>
  ) : (
    formattedRecipientNames || "your emergency contacts"
  );
  const confirmedNames = (sentRecipientNames ?? recipientNames)
    .map((name) => name.trim())
    .filter(Boolean);
  const formattedConfirmedNames = formatSosRecipientSummary(confirmedNames, sentRecipientNames?.length ?? recipientCount);
  const noContacts = recipientCount === 0;
  const isEmptySetup = !active && noContacts && !recipientsLoading;
  const hardDisabled = busy || awaitingTrigger || sendingWithoutLocation || active || customMessageInvalid;
  // A cached key projection is not send-time authority. The owning trigger
  // refreshes the exact Circle and reports actual delivery, even if this
  // screen first opened with pending or incomplete recipient metadata.
  const disabled = hardDisabled || noContacts || sendBlocked;
  const recipientCountLabel =
    recipientCount === 1 ? "1 contact" : `${recipientCount} contacts`;
  const sentStatusLabel = formattedConfirmedNames
    ? `Save My Soul alert sent to ${formattedConfirmedNames}.`
    : "Save My Soul alert sent";
  const emailSentStatusLabel = formattedConfirmedNames
    ? `Email alert sent to ${formattedConfirmedNames}.`
    : "Email alert sent";
  const activeStatus = dispatchStatus === "sending" ? "Sending alert…"
    : dispatchStatus === "failed" ? "Alert could not be sent"
    : dispatchStatus === "unconfirmed" ? "Delivery not confirmed"
    : dispatchStatus === "email-only" ? emailSentStatusLabel
    : dispatchStatus === "sent" ||
        (sentRecipientNames && sentRecipientNames.length > 0)
      ? sentStatusLabel
      : "Alert active";
  const stopConfirmDescription = formattedConfirmedNames
    ? `${formattedConfirmedNames} will stop receiving your live location.`
    : "End the live location sharing started by this alert.";
  const alertedSummary = dispatchStatus === "failed"
    ? "Call for help directly. Stop the pending alert before trying again."
    : dispatchStatus === "unconfirmed"
      ? "Call for help directly if you need it. You can still stop this alert."
      : dispatchStatus === "sending"
        ? "Checking delivery."
        : dispatchStatus === "sent" || dispatchStatus === "email-only"
          ? "Live location sharing is active."
          : "You can stop this alert.";
  const messageDescribedBy = customMessageLimitExceeded
    ? "sos-short-message-error sos-short-message-count"
    : "sos-short-message-count";

  // The alert ending is the only thing that releases the record and the lock.
  // Stopping is deliberately the single escape: an editable picker over a
  // live alert invites someone to believe they have changed a message that has
  // already been delivered.
  useEffect(() => {
    if (!active && !busy) setSentMessage(null);
    if (!active) setStopConfirmOpen(false);
  }, [active, busy]);

  const confirmStopSos = useCallback(() => {
    if (stopBusy) return;
    void Promise.resolve(onStopSos()).then(
      () => setStopConfirmOpen(false),
      () => {},
    );
  }, [onStopSos, stopBusy]);

  const clearHold = useCallback((resetProgress = true) => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    timeoutRef.current = null;
    frameRef.current = null;
    sendPreparationRef.current?.abort();
    sendPreparationRef.current = null;
    holdStartedAtRef.current = null;
    holdWallStartedAtRef.current = null;
    if (resetProgress && !firedRef.current) setProgress(0);
  }, []);

  const fireTrigger = useCallback(() => {
    if (firedRef.current || disabled || appInteractionCoordinator.getLifecycleSnapshot().state !== "active") return;
    firedRef.current = true;
    clearHold(false);
    setProgress(1);
    // Captured before the await so the record is of what was sent, not of
    // whatever the picker happens to hold when the request settles.
    setSentMessage(selectedMessage ?? "");
    const request = onTrigger(selectedMessage);
    // Preparation may stall before the owner ever reports busy.
    if (request) setAwaitingTrigger(true);
    void Promise.resolve(request).finally(() => {
      if (request) setAwaitingTrigger(false);
      if (observedBusyRef.current) return;
      firedRef.current = false;
      setProgress(0);
    });
  }, [clearHold, disabled, onTrigger, selectedMessage]);

  const completeHold = useCallback(() => {
    const startedAt = holdStartedAtRef.current;
    const wallStartedAt = holdWallStartedAtRef.current;
    const elapsed = startedAt === null ? NaN : performance.now() - startedAt;
    // Some mobile clocks pause during sleep. Wall time is an additional stale
    // intent veto; monotonic elapsed still owns completion of the two seconds.
    const wallElapsed = wallStartedAt === null ? NaN : Date.now() - wallStartedAt;
    const maximumAge = HOLD_DURATION_MS + HOLD_COMPLETION_GRACE_MS;
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > maximumAge ||
        !Number.isFinite(wallElapsed) || wallElapsed < 0 || wallElapsed > maximumAge) {
      clearHold();
      return;
    }
    fireTrigger();
  }, [clearHold, fireTrigger]);

  const updateProgress = useCallback(function tickProgress() {
    if (holdStartedAtRef.current === null || firedRef.current) return;
    const elapsed = performance.now() - holdStartedAtRef.current;
    setProgress(Math.min(elapsed / HOLD_DURATION_MS, 1));
    if (elapsed < HOLD_DURATION_MS) {
      frameRef.current = requestAnimationFrame(tickProgress);
    }
  }, []);

  const prepareSend = useCallback(() => {
    if (!onPrepareSend) return;
    const preparation = new AbortController();
    sendPreparationRef.current = preparation;
    onPrepareSend(preparation.signal);
  }, [onPrepareSend]);

  const startHold = useCallback(() => {
    if (disabled || holdStartedAtRef.current !== null || firedRef.current) return;
    holdStartedAtRef.current = performance.now();
    holdWallStartedAtRef.current = Date.now();
    setProgress(0);
    frameRef.current = requestAnimationFrame(updateProgress);
    timeoutRef.current = setTimeout(completeHold, HOLD_DURATION_MS);
    prepareSend();
  }, [completeHold, disabled, prepareSend, updateProgress]);

  const cancelHold = useCallback(() => clearHold(true), [clearHold]);

  const handleSendWithoutLocation = useCallback(async () => {
    if (disabled || sendingWithoutLocation) return;
    cancelHold();
    if (!onSendWithoutLocation) return;
    setSendingWithoutLocation(true);
    setSentMessage(selectedMessage ?? "");
    try {
      await onSendWithoutLocation(selectedMessage ?? "");
    } finally {
      setSendingWithoutLocation(false);
    }
  }, [cancelHold, disabled, onSendWithoutLocation, selectedMessage, sendingWithoutLocation]);

  useEffect(() => {
    const releaseLifecycle = appInteractionCoordinator.subscribeLifecycle(() => {
      if (appInteractionCoordinator.getLifecycleSnapshot().state !== "active") cancelHold();
    });
    const onWindowBlur = () => cancelHold();
    const onVisibility = () => {
      if (document.hidden) cancelHold();
    };
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      releaseLifecycle();
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      clearHold();
    };
  }, [cancelHold, clearHold]);

  useEffect(() => {
    if (busy) observedBusyRef.current = true;
    if (!busy && observedBusyRef.current && !active) {
      observedBusyRef.current = false;
      firedRef.current = false;
      setProgress(0);
    }
  }, [active, busy]);

  useEffect(() => {
    if (disabled) cancelHold();
  }, [cancelHold, disabled]);

  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button > 0 || (requireTrustedInput && !event.nativeEvent.isTrusted)) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    startHold();
  };

  // Pointer capture (set on pointerdown, above) is what lets the hold survive
  // the cursor drifting off the circular hitbox — pointerup/pointercancel are
  // routed to this button regardless of where the pointer physically ends up.
  // Some Chrome builds still fire `pointerleave` on boundary crossing even
  // while capture is held, which cancelled a perfectly good hold the instant a
  // mouse wobbled off the circle for a frame. Only treat leave as a real
  // release when capture was never established (e.g. an unsupported pointer
  // type), so the ring cannot be reset by anything short of an actual
  // pointerup/pointercancel/blur.
  const handlePointerLeave = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) return;
    cancelHold();
  };

  const handlePointerEnd = (event: PointerEvent<HTMLButtonElement>) => {
    cancelHold();
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleLostPointerCapture = () => {
    cancelHold();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) startHold();
    }
  };

  const handleKeyUp = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      cancelHold();
    }
  };

  const isHolding = progress > 0 && progress < 1 && !busy && !active;
  const remainingSeconds = Math.max(
    0.1,
    (HOLD_DURATION_MS - progress * HOLD_DURATION_MS) / 1000,
  ).toFixed(1);
  // The alert's own status line carries every state the ring can be in, so the
  // ring itself never has to grow a second label.
  const statusLabel = busy || awaitingTrigger || sendingWithoutLocation
    ? "Sending..."
    : active
      ? "Alert active"
      : isHolding
        ? `${remainingSeconds}s`
        : "Hold 2 seconds";

  const quickPill =
    "ui-text-compact-button-label press-scale flex h-11 flex-1 items-center justify-center rounded-xl border transition-colors";

  const locationInclusionDetail = locationBlocked
    ? "Location is off. Turn it on to include your location, or send without it."
    : deviceLocationPaused
      ? "Device location updates are paused. Sending an alert will try to include your location or send without updates."
      : accountSharingOff
        ? "Regular sharing is off, but an emergency alert overrides it and includes your live location."
        : "Your live location is included.";

  const pending = busy || (!active && awaitingTrigger) || stopBusy || sendingWithoutLocation || dispatchStatus === "sending";
  const closePanel = () => {
    cancelHold();
    setStopConfirmOpen(false);
    onClose();
  };
  const emergencyNumber = emergency?.number;
  const canCancel = pending || isHolding || dispatchStatus === "failed" || dispatchStatus === "unconfirmed";
  const emergencyDialRows = emergencyNumber
    ? [{ key: "call", label: `Dial ${emergencyNumber}`, detail: emergency?.countryName, run: () => window.location.assign(`tel:${emergencyNumber}`) }]
    : [];
  const nativeSections = active ? [
    { key: "active", rows: [{ key: "active", label: activeStatus, detail: alertedSummary }, ...(sentMessage !== null ? [{ key: "sent", label: "Message", detail: sentMessage || "No message" }] : []),
      { key: "stop", label: "Stop sharing", destructive: true, enabled: !stopBusy, pending: stopBusy, run: () => setStopConfirmOpen(true) }] },
    { key: "close", rows: [
      ...emergencyDialRows,
      { key: "close", label: pending ? "Cancel" : "Back", run: closePanel },
    ] },
  ] : [
    { key: "contacts", rows: [{ key: "contacts", label: formattedRecipientNames || recipientCountLabel, detail: recipientsLoading ? "Checking emergency contacts…" : noContacts ? "Add emergency contacts to your Save My Soul Circle to set up alerts." : locationInclusionDetail }, { key: "edit-contacts", label: "Edit emergency contacts", enabled: !busy, run: onEditContacts }] },
    ...(noContacts ? [{ key: "setup", rows: [
      ...emergencyDialRows,
      { key: "close", label: "Cancel", run: closePanel },
    ] }] : !nativeMessageEditing ? [{ key: "message", rows: [...QUICK_MESSAGES.map(message => ({ key: message, label: message, selected: customMessage === message, enabled: !hardDisabled, run: () => { cancelHold(); setNativeSafetyRevision(value => value + 1); setCustomMessage(message); } })),
      { key: "edit-message", label: customMessage ? "Edit message" : "Add a message", detail: customMessage || "Optional", enabled: !busy, run: () => setNativeMessageEditing(true) },
    ] }, { key: "activation", rows: [{ key: `sos-trigger:${nativeSafetyRevision}`, label: "Save My Soul", sosActivation: "hold" as const, enabled: !disabled, run: fireTrigger },
      ...(locationBlocked && onSendWithoutLocation ? [{ key: "send-without-location", label: "Send without location", enabled: !disabled && !sendingWithoutLocation, pending: sendingWithoutLocation, run: () => void handleSendWithoutLocation() }] : []),
      ...(customMessageInvalid ? [{ key: "message-error", label: "Message is too long", detail: `${customMessageLength} / ${ONE_LOCATION_SHARE_NOTE_MAX_LENGTH}` }] : []),
      ...emergencyDialRows,
      { key: "close", label: "Cancel", run: closePanel },
    ] }] : []),
  ];
  return (
    <NativeLocationLayer flow="sos" title="Save My Soul" viewKey={nativeMessageEditing ? "sos:message" : active ? "sos:active" : "sos:ready"} sections={nativeSections} textEditor={nativeMessageEditing && !active && !noContacts ? { key: "sos-message", label: "Optional message", placeholder: "What should they know?", maximum: ONE_LOCATION_SHARE_NOTE_MAX_LENGTH, value: customMessage, change: setCustomMessage, enabled: !customMessageInvalid, busy, submitLabel: "Done", submit: () => setNativeMessageEditing(false), cancel: () => setNativeMessageEditing(false) } : undefined} confirmation={stopConfirmOpen ? { title: "Stop Save My Soul alert?", description: stopConfirmDescription, confirm: { key: "stop-sos", label: "Stop sharing", destructive: true, enabled: !stopBusy, pending: stopBusy, run: confirmStopSos }, cancelLabel: stopBusy ? "Cancel waiting" : "Keep sharing", cancel: () => { if (stopBusy) closePanel(); else setStopConfirmOpen(false); } } : undefined}><section
      data-testid="sms-safety-screen"
      className="flex min-w-0 w-full flex-col pb-[calc(var(--app-scroll-bottom-pad,96px)+24px)] [overflow-wrap:anywhere]"
    >
      <header className="space-y-2">
        <h1 className={isEmptySetup ? "sr-only" : "ui-text-page-title"}>
          Save My Soul alert
        </h1>
        {recipientsLoading && noContacts ? (
          <HelperText as="p" className="text-[color:var(--sos-label)]">Checking emergency contacts…</HelperText>
        ) : noContacts ? null : (
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-0.5">
              <RowDescription data-testid="sos-recipient-summary" className="text-[color:var(--app-label)]">
                Your Save My Soul circle will receive an alert
              </RowDescription>
              {!locationBlocked && (deviceLocationPaused || accountSharingOff) ? (
                <HelperText as="p" className="text-[color:var(--sos-label)]">
                  {locationInclusionDetail}
                </HelperText>
              ) : null}
            </div>
            <button
              type="button"
              onClick={onEditContacts}
              aria-label="Edit emergency contacts"
              data-location-type-role="utility-action"
              className="ui-text-button-label -my-2 flex h-11 min-w-11 shrink-0 items-center justify-center rounded-full px-3 text-[color:var(--app-accent)] underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2"
            >
              Edit
            </button>
          </div>
        )}
      </header>

      {!active && recipientsLoading && noContacts ? (
        <div
          role="status"
          className="ui-text-status mt-6 flex min-h-24 items-center justify-center gap-2 rounded-[16px] bg-[color:var(--app-card-surface-default-solid)] text-[color:var(--app-secondary-label)]"
        >
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          Updating your Save My Soul Circle…
        </div>
      ) : !active && noContacts ? (
        <div
          className="flex flex-col items-center justify-center gap-5 px-4 py-14 text-center"
          data-testid="sms-empty-setup-guide"
        >
          <span className="flex h-14 w-14 items-center justify-center rounded-[18px] bg-[color:var(--app-destructive)]/10 text-[color:var(--app-destructive)]">
            <Siren className="h-7 w-7" aria-hidden="true" />
          </span>
          <div className="space-y-1">
            <p className="text-[15px] font-semibold text-[color:var(--app-label)]">
              No emergency contacts yet
            </p>
            <p className="text-[13px] text-[color:var(--app-secondary-label)]">
              Add people to your Save My Soul Circle to send alerts.
            </p>
          </div>
          <Button
            type="button"
            size="standard"
            onClick={onEditContacts}
            data-location-action-fit=""
            data-location-type-role="primary-action"
            className="w-auto px-6"
          >
            Add emergency contacts
          </Button>
        </div>
      ) : active ? (
        <div className="mt-6 space-y-6">
          <div className="flex flex-col items-center rounded-[20px] bg-[color:var(--app-card-surface-default-solid)] px-6 py-7 text-center">
            <span className="flex h-14 w-14 items-center justify-center rounded-full bg-[color:var(--app-destructive)]/10 text-[color:var(--app-destructive)]">
              {dispatchStatus === "sending" ? <Loader2 className="h-7 w-7 animate-spin" aria-hidden />
                : dispatchStatus === "failed" || dispatchStatus === "unconfirmed"
                  ? <span className="text-2xl" aria-hidden>!</span>
                  : <Check className="h-7 w-7" aria-hidden />}
            </span>
            <p
              data-testid="sos-status-label"
              role="status"
              className="ui-text-medium-row-label mt-4"
            >
              {activeStatus}
            </p>
            <RowDescription className="mt-1">
              {alertedSummary}
            </RowDescription>
            {sentMessage ? (
              <p
                data-testid="sos-sent-message"
                className="text-one-body mt-4 max-w-full text-[color:var(--app-secondary-label)]"
              >
                Message: &ldquo;{sentMessage}&rdquo;
              </p>
            ) : null}

          </div>

          <Button
            type="button"
            size="standard"
            variant="destructive"
            onClick={() => setStopConfirmOpen(true)}
            disabled={stopBusy}
            aria-label="Stop Save My Soul alert"
            data-testid="sos-cancel-alert"
            className="mx-auto flex max-w-full"
          >
            {stopBusy ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            ) : null}
            {stopBusy ? "Stopping..." : "Stop alert"}
          </Button>
        </div>
      ) : (
        <>
          <div className="mt-5 sm:mt-6">
            <FormLabel as="p">Choose or type a message</FormLabel>
          </div>

          <div className="mt-3 flex gap-2.5">
            {QUICK_MESSAGES.map((option) => {
              const selected = customMessage === option;
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={selected}
                  disabled={busy}
                  onClick={() => {
                    cancelHold();
                    setCustomMessage(option);
                  }}
                  className={cn(
                    quickPill,
                    selected
                      ? "border-[color:var(--app-destructive)]/40 bg-[color:var(--app-destructive)]/8 text-[color:var(--app-destructive)]"
                      : "border-transparent bg-[color:var(--sos-control-surface)] text-[color:var(--sos-control-text)] hover:bg-[color:var(--sos-control-surface-hover)] active:bg-[color:var(--sos-control-surface-active)]",
                  )}
                >
                  {option}
                </button>
              );
            })}
          </div>

          <div className="mt-4 sm:mt-5">
            <label htmlFor="sos-short-message" className="sr-only">
              Or write your own
            </label>
            <div
              className={cn(
                "mt-2 flex min-h-[56px] items-center rounded-[var(--app-input-radius)] border bg-[color:var(--sos-control-surface)] px-4 py-1.5",
                customMessageLimitExceeded
                  ? "border-[color:var(--app-destructive)]"
                  : "border-transparent focus-within:border-ring",
              )}
            >
              <input
                id="sos-short-message"
                type="text"
                aria-describedby={messageDescribedBy}
                aria-invalid={customMessageLimitExceeded}
                value={customMessage}
                disabled={busy}
                onChange={(event) => {
                  cancelHold();
                  setCustomMessage(event.target.value);
                }}
                placeholder="Type a message"
                className="ui-text-input-value h-11 min-w-0 flex-1 bg-transparent text-[color:var(--app-label)] outline-none placeholder:text-[color:var(--sos-placeholder)]"
              />
            </div>
            <div className="mt-1 flex min-h-5 items-baseline gap-3">
              {customMessageLimitExceeded ? (
                <HelperText
                  id="sos-short-message-error"
                  as="p"
                  role="alert"
                  className="text-[color:var(--sos-label)]"
                >
                  Message is too long
                </HelperText>
              ) : null}
              <HelperText
                as="div"
                id="sos-short-message-count"
                className={cn(
                  "ml-auto shrink-0 text-right",
                  customMessageLimitExceeded
                    ? "text-[color:var(--app-destructive)]"
                    : "text-[color:var(--sos-label)]",
                )}
              >
                {customMessageLength}/{ONE_LOCATION_SHARE_NOTE_MAX_LENGTH}
              </HelperText>
            </div>
          </div>

          {locationBlocked ? (
            <div
              role="alert"
              data-testid="sos-location-blocked-warning"
              className="mt-4 space-y-3 rounded-[16px] border border-[color:var(--app-destructive)]/30 bg-[color:var(--app-destructive)]/8 p-4"
            >
              <RowDescription className="text-[color:var(--app-label)]">
                Location is off. Turn it on to include your location, or send without it.
              </RowDescription>
              <Button
                type="button"
                size="standard"
                variant="secondary"
                disabled={disabled || sendingWithoutLocation}
                aria-busy={sendingWithoutLocation || undefined}
                data-testid="sos-send-without-location"
                onClick={() => void handleSendWithoutLocation()}
                className="w-full"
              >
                {sendingWithoutLocation ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : null}
                Send without location
              </Button>
            </div>
          ) : null}

          <div className="mt-5 flex flex-col items-center sm:mt-7">
            <div className="relative flex aspect-square w-[168px] items-center justify-center sm:w-[196px]">
              <SosHoldProgress variant="sms" progress={isHolding ? progress : 0} />

              <button
                type="button"
                disabled={disabled}
                aria-label={`Press and hold for two seconds to send Save My Soul alert${locationBlocked ? "" : " with your live location"} to ${formattedRecipientNames || recipientCountLabel}`}
                onPointerDown={handlePointerDown}
                onLostPointerCapture={handleLostPointerCapture}
                onPointerUp={handlePointerEnd}
                onPointerCancel={handlePointerEnd}
                onPointerLeave={handlePointerLeave}
                onKeyDown={(event) => {
                  if (!requireTrustedInput || event.nativeEvent.isTrusted) handleKeyDown(event);
                }}
                onKeyUp={handleKeyUp}
                onBlur={cancelHold}
                onContextMenu={(event) => event.preventDefault()}
                data-sos-core={busy ? "" : undefined}
                className={cn(
                  "relative z-10 flex h-[78%] w-[78%] touch-none select-none items-center justify-center rounded-full bg-[color:var(--app-destructive)] text-[color:var(--app-destructive-fg)] shadow-lg ring-1 ring-black/5 outline-none dark:ring-white/10",
                  "transition-transform duration-150 ease-[cubic-bezier(0.4,0,0.2,1)]",
                  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background",
                  isHolding && "scale-[0.96]",
                  disabled && "cursor-not-allowed opacity-65",
                )}
              >
                <span data-location-type-role="sms-display" className="px-3 text-center font-[family-name:var(--font-app-body)] text-[18px] font-semibold leading-6 tracking-normal">
                  Save My Soul
                </span>
              </button>
            </div>

            <StatusText
              as="p"
              role="status"
              data-testid="sos-status-label"
              className="mt-3 text-center text-[color:var(--sos-label)]"
            >
              {dispatchStatus === "failed" && !busy && !isHolding ? "Alert not sent · Hold to retry" : statusLabel}
            </StatusText>
            <HelperText as="p" className="mt-1 text-center text-[color:var(--sos-label)]">
              {locationBlocked ? (
                "Turn on location to include it with your alert."
              ) : deviceLocationPaused ? (
                <>
                  Alert {recipientSummaryNode} (location updates are paused; will try to include your location or send without updates).
                </>
              ) : (
                <>
                  Alert {recipientSummaryNode} with {selectedMessage ? "your message and live location" : "your live location"}.
                </>
              )}
            </HelperText>
          </div>
        </>
      )}

      <div className="mt-4 space-y-2 text-center">
        {emergencyNumber ? (
          <EmergencyCallLink emergency={emergency} />
        ) : (
          <HelperText as="p" data-testid="sms-local-emergency-guidance">
            In an emergency, call your local emergency number.
          </HelperText>
        )}
        {pending ? <HelperText as="p">Closing only stops waiting. Check alert status in Location.</HelperText> : null}
        {canCancel ? <Button type="button" variant="outline" onClick={closePanel}>Cancel</Button> : null}
      </div>

      <Dialog open={recipientsDialogOpen} onOpenChange={setRecipientsDialogOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Emergency contacts</DialogTitle>
            <DialogDescription>
              {recipientCount} {recipientCount === 1 ? "person" : "people"} in your Save My Soul Circle
            </DialogDescription>
          </DialogHeader>
          <ul className="max-h-64 divide-y divide-[color:var(--app-separator)] overflow-y-auto">
            {recipientNames.map((name, index) => (
              <li key={`${name}-${index}`} className="py-2.5 text-sm text-[color:var(--app-label)]">
                {name}
              </li>
            ))}
          </ul>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={stopConfirmOpen && !native}
        onOpenChange={(open) => {
          if (!stopBusy) setStopConfirmOpen(open);
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Stop Save My Soul alert and stop sharing location?
            </AlertDialogTitle>
            <AlertDialogDescription className={stopBusy ? undefined : "sr-only"}>
              {stopBusy ? "Stopping the alert is still pending. Check its status in Location if you leave." : stopConfirmDescription}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            {stopBusy ? (
              <Button type="button" variant="outline" onClick={closePanel}>Cancel waiting</Button>
            ) : (
              <AlertDialogCancel size="standard">Keep active</AlertDialogCancel>
            )}
            <AlertDialogAction
              size="standard"
              variant="destructive"
              disabled={stopBusy}
              onClick={(event) => {
                event.preventDefault();
                if (requireTrustedInput && !event.nativeEvent.isTrusted) return;
                confirmStopSos();
              }}
            >
              Stop alert
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section></NativeLocationLayer>
  );
}
