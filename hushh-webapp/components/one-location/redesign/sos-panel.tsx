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
import { Check, Loader2 } from "@/components/icons";
import { Button } from "@/components/ui/button";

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
  PageSubtitle,
  RowDescription,
  RowLabel,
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

const AlertDialogContent = withLocationTypography(UnscopedAlertDialogContent);

const HOLD_DURATION_MS = 2_000;
// Allow ordinary timer scheduling jitter, but never complete an old intent
// when a suspended WebView resumes after its confirmation window.
const HOLD_COMPLETION_GRACE_MS = 1_000;
export type SmsQuickMessage = "Come get me" | "I'm not safe";
/** Presets populate the same editable message that either send control uses. */
const QUICK_MESSAGES: readonly SmsQuickMessage[] = [
  "I'm not safe",
  "Come get me",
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
  onStopSos: () => void;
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
  onTrigger,
  onPrepareSend,
  onStopSos,
  stopBusy,
  onEditContacts,
  onClose,
  emergency,
}: SosPanelProps) {
  const native = useNativeLocationEnabled();
  const [nativeSafetyRevision, setNativeSafetyRevision] = useState(0);
  const [nativeMessageEditing, setNativeMessageEditing] = useState(false);

  const [customMessage, setCustomMessage] = useState("");
  const [holdTarget, setHoldTarget] = useState<"sms" | "composer" | null>(null);
  const [tapCountdownActive, setTapCountdownActive] = useState(false);
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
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
  const holdTargetRef = useRef<"sms" | "composer" | null>(null);
  const countdownModeRef = useRef<"hold" | "tap" | null>(null);
  const tapCountdownRef = useRef(false);
  const suppressSendClickRef = useRef(false);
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
  const noContacts = recipientCount === 0;
  const hardDisabled = busy || active || customMessageInvalid;
  // A cached key projection is not send-time authority. The owning trigger
  // refreshes the exact Circle and reports actual delivery, even if this
  // screen first opened with pending or incomplete recipient metadata.
  const disabled = hardDisabled || noContacts || sendBlocked;
  const recipientCountLabel =
    recipientCount === 1 ? "1 contact" : `${recipientCount} contacts`;
  const activeStatus = dispatchStatus === "sending" ? "Sending alert…"
    : dispatchStatus === "failed" ? "Alert could not be sent"
    : dispatchStatus === "unconfirmed" ? "Delivery not confirmed"
    : dispatchStatus === "email-only" ? "Alert sent by email"
    : dispatchStatus === "sent" ? "SMS alert sent" : "Alert active";
  const alertedSummary = dispatchStatus === "failed"
    ? "Call for help directly. Stop the pending alert before trying again."
    : dispatchStatus === "unconfirmed"
      ? "Call for help directly if you need it. You can still stop this alert."
      : dispatchStatus === "sending"
        ? "Checking delivery."
        : dispatchStatus === "email-only" ? "In-app delivery could not be confirmed."
        : dispatchStatus === "sent" ? "Live location sharing is active" : "You can stop this alert.";
  const messageDescribedBy = customMessageLimitExceeded
    ? "sos-short-message-error sos-short-message-count"
    : "sos-short-message-count";

  // The alert ending is the only thing that releases the record and the lock.
  // Stopping is deliberately the single escape: an editable picker over a
  // live alert invites someone to believe they have changed a message that has
  // already been delivered.
  useEffect(() => {
    if (!active && !busy) setSentMessage(null);
  }, [active, busy]);

  const clearHold = useCallback((resetProgress = true) => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    timeoutRef.current = null;
    frameRef.current = null;
    sendPreparationRef.current?.abort();
    sendPreparationRef.current = null;
    holdStartedAtRef.current = null;
    holdWallStartedAtRef.current = null;
    holdTargetRef.current = null;
    countdownModeRef.current = null;
    tapCountdownRef.current = false;
    setHoldTarget(null);
    setTapCountdownActive(false);
    if (resetProgress && !firedRef.current) setProgress(0);
  }, []);

  /**
   * Single path into `onTrigger`, shared by the press-and-hold ring and the
   * send button in the message box.
   *
   * The `finally` is the fix for a panel that could latch permanently: when
   * `onTrigger` returned early it never set `busy`, so the reset effect below
   * (which only runs on a busy true -> false edge) never fired, `firedRef`
   * stayed true, and `progress` stayed at 1. The ring then showed a frozen
   * "0.0 s" with the radar pulse running forever and refused every later press.
   * If the trigger never entered its busy phase there is nothing to wait for,
   * so release the latch here.
   */
  const fireTrigger = useCallback(() => {
    if (firedRef.current || disabled || appInteractionCoordinator.getLifecycleSnapshot().state !== "active") return;
    firedRef.current = true;
    clearHold(false);
    setProgress(1);
    // Captured before the await so the record is of what was sent, not of
    // whatever the picker happens to hold when the request settles.
    setSentMessage(selectedMessage ?? "");
    void Promise.resolve(onTrigger(selectedMessage)).finally(() => {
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
      suppressSendClickRef.current = true;
      clearHold();
      return;
    }
    // A browser emits click after pointerup/Space keyup. A completed hold has
    // already sent, so that trailing click must not arm a second countdown.
    if (countdownModeRef.current === "hold" && holdTargetRef.current === "composer") {
      suppressSendClickRef.current = true;
      // Keep this until release/click, even when the finger stays down well
      // beyond two seconds. A new deliberate press clears it in startHold.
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

  const startHold = useCallback((target: "sms" | "composer") => {
    if (disabled || holdStartedAtRef.current !== null || firedRef.current || tapCountdownRef.current) return;
    suppressSendClickRef.current = false;
    holdStartedAtRef.current = performance.now();
    holdWallStartedAtRef.current = Date.now();
    holdTargetRef.current = target;
    countdownModeRef.current = "hold";
    setHoldTarget(target);
    setProgress(0);
    frameRef.current = requestAnimationFrame(updateProgress);
    timeoutRef.current = setTimeout(completeHold, HOLD_DURATION_MS);
    prepareSend();
  }, [completeHold, disabled, prepareSend, updateProgress]);

  const startTapCountdown = useCallback(() => {
    if (disabled || !customMessage.trim() || holdStartedAtRef.current !== null || firedRef.current) return;
    tapCountdownRef.current = true;
    countdownModeRef.current = "tap";
    holdTargetRef.current = "composer";
    holdStartedAtRef.current = performance.now();
    holdWallStartedAtRef.current = Date.now();
    setTapCountdownActive(true);
    setHoldTarget("composer");
    setProgress(0);
    frameRef.current = requestAnimationFrame(updateProgress);
    timeoutRef.current = setTimeout(completeHold, HOLD_DURATION_MS);
    prepareSend();
  }, [completeHold, customMessage, disabled, prepareSend, updateProgress]);

  const cancelHold = useCallback(() => clearHold(true), [clearHold]);
  const interruptPendingSend = useCallback(() => {
    if (countdownModeRef.current !== null) suppressSendClickRef.current = true;
    cancelHold();
  }, [cancelHold]);

  const handleSendClick = () => {
    if (suppressSendClickRef.current) {
      suppressSendClickRef.current = false;
      return;
    }
    if (tapCountdownRef.current) {
      cancelHold();
      return;
    }
    startTapCountdown();
  };

  useEffect(() => {
    const releaseLifecycle = appInteractionCoordinator.subscribeLifecycle(() => {
      if (appInteractionCoordinator.getLifecycleSnapshot().state !== "active") interruptPendingSend();
    });
    const onWindowBlur = () => interruptPendingSend();
    const onVisibility = () => {
      if (document.hidden) interruptPendingSend();
    };
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      releaseLifecycle();
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      clearHold();
    };
  }, [clearHold, interruptPendingSend]);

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

  const handlePointerDown = (
    event: PointerEvent<HTMLButtonElement>,
    target: "sms" | "composer",
  ) => {
    if (event.button > 0 || (requireTrustedInput && !event.nativeEvent.isTrusted)) return;
    if (tapCountdownRef.current) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    startHold(target);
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
    if (tapCountdownRef.current) return;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) return;
    cancelHold();
  };

  const handlePointerEnd = (event: PointerEvent<HTMLButtonElement>) => {
    // Releasing an unfinished hold cancels it. Only a short tap may arm the
    // separate countdown through the browser's following click event.
    if (countdownModeRef.current === "hold" && holdTargetRef.current === "composer" && holdStartedAtRef.current !== null &&
        (event.type === "pointercancel" || performance.now() - holdStartedAtRef.current >= 250)) {
      suppressSendClickRef.current = true;
    }
    // Clear the hold before releasing capture: a normal short tap must still
    // reach its click handler when release emits lostpointercapture.
    if (!tapCountdownRef.current) cancelHold();
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleLostPointerCapture = () => {
    if (countdownModeRef.current !== "hold") return;
    suppressSendClickRef.current = true;
    cancelHold();
  };

  const handleKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    target: "sms" | "composer",
  ) => {
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) startHold(target);
    }
  };

  const handleKeyUp = (event: KeyboardEvent<HTMLButtonElement>, target: "sms" | "composer") => {
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      if (target === "composer" && tapCountdownRef.current) {
        cancelHold();
        return;
      }
      const wasTap = target === "composer" && !suppressSendClickRef.current &&
        holdStartedAtRef.current !== null && performance.now() - holdStartedAtRef.current < 250;
      cancelHold();
      if (wasTap) startTapCountdown();
    }
  };

  const isHolding = progress > 0 && progress < 1 && !busy && !active;
  const smsIsHolding = holdTarget === "sms" && isHolding;
  const composerIsHolding = holdTarget === "composer" && isHolding;
  const remainingSeconds = Math.max(
    0.1,
    (HOLD_DURATION_MS - progress * HOLD_DURATION_MS) / 1000,
  ).toFixed(1);
  // The alert's own status line carries every state the ring can be in, so the
  // ring itself never has to grow a second label.
  const statusLabel = busy
    ? "Sending..."
    : active
      ? "Alert active"
      : smsIsHolding
        ? `${remainingSeconds}s`
        : "Hold 2 seconds";

  const quickPill =
    "ui-text-compact-button-label press-scale flex h-11 flex-1 items-center justify-center rounded-xl border transition-colors";

  const nativeSections = active ? [
    { key: "active", rows: [{ key: "active", label: "Save My Soul is active", detail: alertedSummary }, ...(sentMessage !== null ? [{ key: "sent", label: "Sent message", detail: sentMessage || "No message" }] : []),
      { key: "stop", label: "Stop sharing", destructive: true, enabled: !stopBusy, pending: stopBusy, run: () => setStopConfirmOpen(true) }] },
    { key: "close", rows: [{ key: "close", label: "Back", run: onClose }] },
  ] : [
    { key: "contacts", rows: [{ key: "contacts", label: recipientCountLabel, detail: recipientsLoading ? "Checking emergency contacts…" : noContacts ? "Add emergency contacts before sending an alert." : "Your emergency contacts receive your live location." }, { key: "edit-contacts", label: "Edit emergency contacts", enabled: !busy, run: onEditContacts }] },
    ...(!nativeMessageEditing ? [{ key: "message", rows: [...QUICK_MESSAGES.map(message => ({ key: message, label: message, selected: customMessage === message, enabled: !hardDisabled, run: () => { cancelHold(); setNativeSafetyRevision(value => value + 1); setCustomMessage(message); } })),
      { key: "edit-message", label: customMessage ? "Edit message" : "Add a message", detail: customMessage || "Optional", enabled: !busy, run: () => setNativeMessageEditing(true) },
    ] }, { key: "activation", rows: [{ key: `sos-trigger:${nativeSafetyRevision}`, label: selectedMessage ? "Send alert" : "Save My Soul", sosActivation: selectedMessage ? "countdown" as const : "hold" as const, enabled: !disabled, run: fireTrigger },
      ...(customMessageInvalid ? [{ key: "message-error", label: "Message is too long", detail: `${customMessageLength} / ${ONE_LOCATION_SHARE_NOTE_MAX_LENGTH}` }] : []),
      { key: "close", label: "Cancel", enabled: !busy, run: onClose },
    ] }] : []),
  ];
  return (
    <NativeLocationLayer flow="sos" title="Save My Soul" viewKey={nativeMessageEditing ? "sos:message" : active ? "sos:active" : "sos:ready"} sections={nativeSections} textEditor={nativeMessageEditing && !active ? { key: "sos-message", label: "Optional message", placeholder: "What should they know?", maximum: ONE_LOCATION_SHARE_NOTE_MAX_LENGTH, value: customMessage, change: setCustomMessage, enabled: !customMessageInvalid, busy, submitLabel: "Done", submit: () => setNativeMessageEditing(false), cancel: () => setNativeMessageEditing(false) } : undefined} confirmation={stopConfirmOpen ? { title: "Stop sharing?", description: "End the live location sharing started by this alert.", confirm: { key: "stop-sos", label: "Stop sharing", destructive: true, enabled: !stopBusy, pending: stopBusy, run: () => { setStopConfirmOpen(false); onStopSos(); } }, cancelLabel: "Keep sharing", cancel: () => setStopConfirmOpen(false) } : undefined}><section
      data-testid="sms-safety-screen"
      className="flex min-w-0 w-full flex-col pb-6"
    >
      <header className="space-y-2">
        <h1 className="ui-text-page-title">
          Save My Soul
        </h1>
        {recipientsLoading && noContacts ? (
          <PageSubtitle data-location-type-role="row-description">Checking emergency contacts…</PageSubtitle>
        ) : noContacts ? (
          <PageSubtitle data-location-type-role="row-description">
            Set up your emergency circle before you need it.
          </PageSubtitle>
        ) : (
          <div className="flex items-center gap-3">
            <PageSubtitle data-location-type-role="row-description" className="min-w-0 flex-1 truncate">
              {recipientCountLabel} · Live location
            </PageSubtitle>
            <button
              type="button"
              onClick={onEditContacts}
              aria-label="Edit emergency contacts"
              data-location-type-role="utility-action"
              className="ui-text-button-label -my-3 flex h-11 min-w-11 items-center justify-center rounded-full px-3 text-[color:var(--app-accent)] underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2"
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
          Updating your SMS Circle…
        </div>
      ) : !active && noContacts ? (
        <div className="mt-6 space-y-5" data-testid="sms-empty-setup-guide">
          <div className="space-y-4 rounded-[20px] bg-[color:var(--app-card-surface-default-solid)] p-5">
            <RowLabel as="h2">How Save My Soul works</RowLabel>
            <ol className="space-y-3">
              <li className="flex items-start gap-3">
                <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-destructive)]/12 text-[12px] font-semibold text-[color:var(--app-destructive)]">
                  1
                </span>
                <div className="min-w-0 space-y-0.5">
                  <RowLabel as="p">Choose trusted emergency contacts</RowLabel>
                  <RowDescription>
                    Add people to your SMS Circle so they receive your live location during an alert.
                  </RowDescription>
                </div>
              </li>
              <li className="flex items-start gap-3">
                <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-destructive)]/12 text-[12px] font-semibold text-[color:var(--app-destructive)]">
                  2
                </span>
                <div className="min-w-0 space-y-0.5">
                  <RowLabel as="p">Hold 2 seconds to alert</RowLabel>
                  <RowDescription>
                    Deliberate confirmation prevents accidental triggers and starts precise live sharing right away.
                  </RowDescription>
                </div>
              </li>
              <li className="flex items-start gap-3">
                <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-destructive)]/12 text-[12px] font-semibold text-[color:var(--app-destructive)]">
                  3
                </span>
                <div className="min-w-0 space-y-0.5">
                  <RowLabel as="p">Stop anytime once you are safe</RowLabel>
                  <RowDescription>
                    End the alert with one confirmation to stop live sharing and let your SMS Circle know.
                  </RowDescription>
                </div>
              </li>
            </ol>
            {emergency?.number ? (
              <HelperText
                as="p"
                data-testid="sms-local-emergency-reference"
                className="border-t border-[color:var(--app-separator)] pt-3 text-[color:var(--sos-label)]"
              >
                Local emergency number
                {emergency.countryName ? ` (${emergency.countryName})` : ""}:{" "}
                <span className="font-semibold text-[color:var(--app-label)]">
                  {emergency.number}
                </span>
                . Dial emergency services directly in an immediate emergency.
              </HelperText>
            ) : null}
          </div>
          <Button
            type="button"
            size="prominent"
            onClick={onEditContacts}
            data-location-action-fit=""
            data-location-type-role="primary-action"
            className="h-auto min-h-[52px] w-full px-5 py-3"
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
              <RowLabel
                as="p"
                data-testid="sos-sent-message"
                className="mt-4 max-w-full rounded-[14px] bg-[color:var(--sos-control-surface)] px-4 py-3"
              >
                {sentMessage}
              </RowLabel>
            ) : null}

          </div>

          <Button
            type="button"
            size="standard"
            variant="destructive"
            onClick={() => setStopConfirmOpen(true)}
            disabled={stopBusy}
            aria-label="Stop SMS alert"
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
                "mt-2 flex min-h-[56px] items-center gap-2 rounded-[var(--app-input-radius)] border bg-[color:var(--sos-control-surface)] p-1.5 pl-4",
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
              <button
                type="button"
                data-testid="sos-send-custom-message"
                disabled={disabled || !customMessage.trim()}
                aria-label={tapCountdownActive
                  ? "Cancel pending Save My Soul alert"
                  : "Send message: tap for a two-second countdown or hold for two seconds"}
                aria-describedby={
                  customMessageLimitExceeded
                    ? "sos-short-message-error"
                    : tapCountdownActive ? "sos-send-hint" : undefined
                }
                onClick={(event) => {
                  if (!requireTrustedInput || event.nativeEvent.isTrusted) handleSendClick();
                }}
                onPointerDown={(event) => handlePointerDown(event, "composer")}
                onPointerUp={handlePointerEnd}
                onPointerCancel={handlePointerEnd}
                onLostPointerCapture={handleLostPointerCapture}
                onPointerLeave={handlePointerLeave}
                onKeyDown={(event) => {
                  if (!requireTrustedInput || event.nativeEvent.isTrusted) handleKeyDown(event, "composer");
                }}
                onKeyUp={(event) => {
                  if (!requireTrustedInput || event.nativeEvent.isTrusted) handleKeyUp(event, "composer");
                }}
                onBlur={interruptPendingSend}
                onContextMenu={(event) => event.preventDefault()}
                className="ui-text-compact-button-label relative flex h-11 min-w-[72px] touch-none select-none items-center justify-center overflow-hidden rounded-[calc(var(--app-input-radius)-6px)] bg-[color:var(--app-destructive)] px-3 text-[color:var(--app-destructive-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:bg-[color:var(--sos-control-surface-hover)] disabled:text-[color:var(--sos-label)]"
              >
                <SosHoldProgress variant="composer" progress={composerIsHolding ? progress : 0} />
                {tapCountdownActive
                  ? "Cancel"
                  : holdTarget === "composer" && isHolding
                    ? `${remainingSeconds}s`
                    : "Send · 2s"}
              </button>
            </div>
            <div className="mt-1 flex min-h-5 items-baseline gap-3">
              {customMessageLimitExceeded ? (
                <HelperText
                  id="sos-short-message-error"
                  as="p"
                  role="alert"
                  className="text-[color:var(--app-destructive)]"
                >
                  Message is too long
                </HelperText>
              ) : tapCountdownActive ? (
                <HelperText id="sos-send-hint" as="p" className="text-[color:var(--sos-label)]">
                  Sending in {remainingSeconds}s · Tap Cancel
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

          <div className="mt-5 flex flex-col items-center sm:mt-7">
            <div className="relative flex aspect-square w-[196px] items-center justify-center max-[359px]:w-[176px] sm:w-[204px]">
              <SosHoldProgress variant="sms" progress={smsIsHolding ? progress : 0} />

              <button
                type="button"
                disabled={disabled}
                aria-label={`Press and hold for two seconds to send Save My Soul SMS alert with your live location to ${recipientCountLabel}`}
                onPointerDown={(event) => handlePointerDown(event, "sms")}
                onLostPointerCapture={handleLostPointerCapture}
                onPointerUp={handlePointerEnd}
                onPointerCancel={handlePointerEnd}
                onPointerLeave={handlePointerLeave}
                onKeyDown={(event) => {
                  if (!requireTrustedInput || event.nativeEvent.isTrusted) handleKeyDown(event, "sms");
                }}
                onKeyUp={(event) => handleKeyUp(event, "sms")}
                onBlur={interruptPendingSend}
                onContextMenu={(event) => event.preventDefault()}
                data-sos-core={busy ? "" : undefined}
                className={cn(
                  "relative z-10 flex h-[78%] w-[78%] touch-none select-none items-center justify-center rounded-full bg-[color:var(--app-destructive)] text-[color:var(--app-destructive-fg)] outline-none",
                  "transition-transform duration-150 ease-[cubic-bezier(0.4,0,0.2,1)]",
                  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background",
                  smsIsHolding && "scale-[0.96]",
                  disabled && "cursor-not-allowed opacity-65",
                )}
              >
                <span data-location-type-role="sms-display" className="font-[family-name:var(--font-app-body)] text-[42px] font-semibold leading-none tracking-normal">
                  SMS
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
              Alert your SMS Circle with {selectedMessage ? "your message and live location" : "live location"}
            </HelperText>
          </div>
        </>
      )}

      <AlertDialog open={stopConfirmOpen && !native} onOpenChange={setStopConfirmOpen}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>Stop SMS alert?</AlertDialogTitle>
            <AlertDialogDescription>
              Your emergency contacts will stop receiving your live location.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="standard" disabled={stopBusy}>
              Keep active
            </AlertDialogCancel>
            <AlertDialogAction
              size="standard"
              variant="destructive"
              disabled={stopBusy}
              onClick={(event) => {
                event.preventDefault();
                if (requireTrustedInput && !event.nativeEvent.isTrusted) return;
                onStopSos();
                setStopConfirmOpen(false);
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
