"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Mic, Pause, SendHorizontal, Trash2 } from "@/components/icons";
import { base64ToBytes } from "@/lib/vault/base64";
import { CommandCapture } from "@/lib/voice/command-capture";
import { appInteractionCoordinator, type VoiceSessionLease } from "@/lib/interaction/interaction-intent-coordinator";
import { appendVoiceMessage, formatVoiceDuration, MAX_VOICE_MESSAGE_MS } from "@/lib/direct-messages/voice-message";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import styles from "./direct-messages-page.module.css";

const STARTUP_TIMEOUT_MS = 8_000;
const WAVEFORM_BAR_COUNT = 24;
const IDLE_WAVEFORM_LEVEL = 0.18;
const WAVEFORM_LEVEL_INTERVAL_MS = 90;
const INITIAL_WAVEFORM_BARS: readonly number[] = Array.from(
  { length: WAVEFORM_BAR_COUNT },
  () => IDLE_WAVEFORM_LEVEL,
);

export type VoicePermissionNotice = {
  message: string;
  retry: () => void;
  dismiss: () => void;
};

function isPermissionDeniedError(message: string): boolean {
  return /(permission|denied|blocked|notallowed|allow microphone|enable microphone)/i.test(message)
    && !message.includes("Microphone permission updated");
}

function formatPermissionGuidance(message: string): string {
  if (/settings/i.test(message)) return message;
  return "Microphone access is blocked. Allow the microphone in your browser or device settings, then try again.";
}

export function DirectMessageVoiceRecorder({ disabled, onRecorded, onRecordingChange, onPermissionNotice }: {
  disabled: boolean;
  onRecorded: (file: File) => void;
  onRecordingChange: (recording: boolean) => void;
  onPermissionNotice?: (notice: VoicePermissionNotice | null) => void;
}) {
  const [phase, setPhase] = useState<"idle" | "starting" | "recording" | "pausing" | "paused" | "finishing">("idle");
  const [elapsed, setElapsed] = useState(0);
  const [liveBars, setLiveBars] = useState<number[]>(() => [...INITIAL_WAVEFORM_BARS]);
  const [permissionMessage, setPermissionMessage] = useState<string | null>(null);
  const onPermissionNoticeRef = useRef(onPermissionNotice);
  onPermissionNoticeRef.current = onPermissionNotice;
  const active = useRef(true);
  const generation = useRef(0);
  const capture = useRef<CommandCapture | null>(null);
  const reusableCapture = useRef<CommandCapture | null>(null);
  const lease = useRef<VoiceSessionLease | null>(null);
  const busy = useRef(false);
  const finishing = useRef(false);
  const startedAt = useRef(0);
  const lastLevelAt = useRef(0);
  const recorded = useRef<Uint8Array | null>(null);
  const recordedDuration = useRef(0);
  const remainingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startup = useRef<{
    timer: ReturnType<typeof setTimeout>;
    cancel: () => void;
  } | null>(null);
  const onLimit = useRef<() => void>(() => undefined);
  const startRef = useRef<(resuming?: boolean) => Promise<void>>(async () => undefined);
  useEffect(() => { onRecordingChange(phase !== "idle"); }, [onRecordingChange, phase]);

  const clearPermissionNotice = useCallback(() => {
    setPermissionMessage(null);
    onPermissionNoticeRef.current?.(null);
  }, []);

  const cancel = useCallback(() => {
    generation.current += 1;
    const pendingStartup = startup.current;
    startup.current = null;
    if (pendingStartup) {
      clearTimeout(pendingStartup.timer);
      pendingStartup.cancel();
    }
    busy.current = false;
    finishing.current = false;
    if (remainingTimer.current) clearTimeout(remainingTimer.current);
    remainingTimer.current = null;
    recorded.current = null;
    recordedDuration.current = 0;
    void capture.current?.cancel();
    capture.current = null;
    lease.current?.release("recording_cancelled");
    lease.current = null;
    if (active.current) {
      clearPermissionNotice();
      onRecordingChange(false);
      setPhase("idle");
      setElapsed(0);
    }
  }, [clearPermissionNotice, onRecordingChange]);

  useEffect(() => {
    active.current = true;
    const onVisibility = () => { if (document.visibilityState !== "visible" || appInteractionCoordinator.getLifecycleSnapshot().state !== "active") cancel(); };
    document.addEventListener("visibilitychange", onVisibility);
    const unsubscribe = appInteractionCoordinator.subscribeLifecycle(onVisibility);
    return () => {
      active.current = false;
      cancel();
      onPermissionNoticeRef.current?.(null);
      document.removeEventListener("visibilitychange", onVisibility);
      unsubscribe();
    };
  }, [cancel]);

  useEffect(() => {
    if (disabled) {
      cancel();
      clearPermissionNotice();
    }
  }, [disabled, cancel, clearPermissionNotice]);
  useEffect(() => {
    if (phase === "idle") {
      lastLevelAt.current = 0;
      setLiveBars([...INITIAL_WAVEFORM_BARS]);
      return;
    }
    if (phase !== "recording") return;
    const timer = setInterval(() => setElapsed(Math.min(MAX_VOICE_MESSAGE_MS,
      recordedDuration.current + Date.now() - startedAt.current)), 1000);
    return () => {
      clearInterval(timer);
    };
  }, [phase]);

  const remember = (audioBase64: string) => {
    const bytes = base64ToBytes(audioBase64);
    const combined = appendVoiceMessage(recorded.current, bytes);
    recorded.current = combined.bytes;
    recordedDuration.current = combined.durationMs;
    return combined.bytes;
  };

  const fail = (error: unknown, current: number) => {
    if (!active.current || current !== generation.current) return;
    const recorder = capture.current;
    const message = error instanceof Error ? error.message : "The voice message could not be recorded.";
    if (recorded.current) {
      // A failed resumed segment must not erase audio already captured before a pause.
      generation.current += 1;
      if (remainingTimer.current) clearTimeout(remainingTimer.current);
      remainingTimer.current = null;
      void recorder?.cancel();
      capture.current = null;
      finishing.current = false;
      setElapsed(recordedDuration.current);
      setPhase("paused");
    } else cancel();
    if (message.includes("Microphone permission updated")) {
      clearPermissionNotice();
      reusableCapture.current = recorder;
      morphyToast.error(recorded.current
        ? "Microphone enabled. Tap resume to continue recording."
        : "Microphone enabled. Tap the mic again to record.");
    } else if (isPermissionDeniedError(message)) {
      const guidance = formatPermissionGuidance(message);
      setPermissionMessage(guidance);
      onPermissionNoticeRef.current?.({
        message: guidance,
        retry: () => { void startRef.current(Boolean(recorded.current)); },
        dismiss: clearPermissionNotice,
      });
      morphyToast.error(guidance);
    } else morphyToast.error(message);
  };

  const finish = async () => {
    if (!lease.current?.isCurrent() || finishing.current
      || (phase !== "recording" && phase !== "paused")
      || (phase === "recording" && !capture.current)
      || (phase === "paused" && capture.current)) return;
    finishing.current = true;
    const current = generation.current;
    const recorder = capture.current;
    if (remainingTimer.current) clearTimeout(remainingTimer.current);
    remainingTimer.current = null;
    setPhase("finishing");
    try {
      const recording = recorder ? await recorder.finish() : null;
      if (!active.current || current !== generation.current || !lease.current?.isCurrent()) return;
      const bytes = recording ? remember(recording.audioBase64) : recorded.current;
      if (!bytes) throw new Error("No audio was captured. Please record again.");
      const file = new File([new Uint8Array(bytes)], "Voice message.wav", { type: "audio/wav" });
      cancel();
      onRecorded(file);
    } catch (error) {
      fail(error, current);
    }
  };
  useEffect(() => { onLimit.current = () => void finish(); });
  useEffect(() => {
    if (phase !== "recording" || !recorded.current) return;
    const current = generation.current;
    // Register after the recording render has installed its finish handler.
    const remaining = MAX_VOICE_MESSAGE_MS - recordedDuration.current - (Date.now() - startedAt.current);
    const timer = setTimeout(() => {
      if (active.current && current === generation.current) onLimit.current();
    }, Math.max(0, remaining));
    remainingTimer.current = timer;
    return () => {
      clearTimeout(timer);
      if (remainingTimer.current === timer) remainingTimer.current = null;
    };
  }, [phase]);

  const pause = async () => {
    if (phase !== "recording" || !capture.current || !lease.current?.isCurrent() || finishing.current) return;
    finishing.current = true;
    const current = generation.current;
    const recorder = capture.current;
    if (remainingTimer.current) clearTimeout(remainingTimer.current);
    remainingTimer.current = null;
    setPhase("pausing");
    try {
      const recording = await recorder.finish();
      if (!active.current || current !== generation.current || !lease.current?.isCurrent()) return;
      remember(recording.audioBase64);
      generation.current += 1; // Retired segment callbacks cannot affect a resumed recording.
      capture.current = null;
      finishing.current = false;
      setElapsed(recordedDuration.current);
      setPhase("paused");
    } catch (error) {
      fail(error, current);
    }
  };

  const start = async (resuming = false) => {
    if (disabled || finishing.current || (resuming
      ? phase !== "paused" || capture.current || recordedDuration.current >= MAX_VOICE_MESSAGE_MS
      : busy.current)) return;
    if (resuming && !lease.current?.isCurrent()) return;
    clearPermissionNotice();
    busy.current = true;
    const current = ++generation.current;
    // Keep granted web permission across retries on browsers without the
    // Permissions API. A still-pending capture is never reused concurrently.
    const recorder = reusableCapture.current ?? new CommandCapture();
    reusableCapture.current = null;
    capture.current = recorder;
    if (!resuming) lease.current = appInteractionCoordinator.acquireVoiceLease({ owner: "direct-message-recording", onRevoked: cancel });
    onRecordingChange(true); setPhase("starting");
    let settleStartup!: (error: Error) => void;
    const deadline = new Promise<Error>(resolve => { settleStartup = resolve; });
    const pendingStartup = {
      timer: setTimeout(() => settleStartup(new Error(
        "The microphone took too long to start. Check microphone access and try again.",
      )), STARTUP_TIMEOUT_MS),
      cancel: () => settleStartup(new Error("Recording cancelled.")),
    };
    startup.current = pendingStartup;
    try {
      const startupError = await Promise.race([
        recorder.start(crypto.randomUUID(), () => {
          if (active.current && current === generation.current) onLimit.current();
        }, ({ level }) => {
          if (!active.current || current !== generation.current) return;
          if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
          const now = Date.now();
          if (now - lastLevelAt.current < WAVEFORM_LEVEL_INTERVAL_MS) return;
          lastLevelAt.current = now;
          const clamped = level <= 0.01 ? IDLE_WAVEFORM_LEVEL : Math.min(1, IDLE_WAVEFORM_LEVEL + level * (1 - IDLE_WAVEFORM_LEVEL));
          setLiveBars((prev) => {
            if (prev.every((value) => value === clamped)) return prev;
            return [...prev.slice(1), Number(clamped.toFixed(2))];
          });
        }, () => {
          if (!active.current || current !== generation.current) return;
          cancel();
          morphyToast.error("The microphone disconnected. Record your message again.");
        }),
        deadline,
      ]);
      if (startupError instanceof Error) throw startupError;
      if (!active.current || current !== generation.current || !lease.current?.isCurrent()) {
        return; // Cancellation already fenced this session; never cancel a newer retry.
      }
      reusableCapture.current = recorder;
      startedAt.current = Date.now(); setElapsed(recordedDuration.current); setPhase("recording");
    } catch (error) {
      fail(error, current);
    } finally {
      clearTimeout(pendingStartup.timer);
      if (startup.current === pendingStartup) startup.current = null;
    }
  };
  startRef.current = start;

  return phase === "idle" ? <>
    {permissionMessage && !onPermissionNotice ? (
      <span role="alert" className="mr-1 inline-flex items-center gap-1.5 text-xs text-destructive">
        <span>{permissionMessage}</span>
        <button type="button" className="font-medium text-foreground underline underline-offset-2 hover:opacity-80" onClick={() => void startRef.current(Boolean(recorded.current))}>
          Try again
        </button>
      </span>
    ) : null}
    <button type="button" className={styles.voiceButton}
      disabled={disabled} aria-label="Record voice message" onClick={() => void start()}>
      <Mic className="h-5 w-5" aria-hidden="true" />
    </button>
  </> : <div className={styles.recordingControls} role="group" aria-label="Voice recording">
    {permissionMessage && !onPermissionNotice ? (
      <span role="alert" className="mr-1 inline-flex items-center gap-1.5 text-xs text-destructive">
        <span>{permissionMessage}</span>
        <button type="button" className="font-medium text-foreground underline underline-offset-2 hover:opacity-80" onClick={() => void startRef.current(Boolean(recorded.current))}>
          Try again
        </button>
      </span>
    ) : null}
    <button type="button" className={styles.recordingDiscardButton} aria-label="Cancel recording" title={phase === "starting" ? "Cancel recording" : "Discard recording"} onClick={cancel}>
      <Trash2 className="h-5 w-5" aria-hidden="true" />
    </button>
    <div className={styles.recordingMeter}>
      <span className={styles.recordingStatus} role="status">
        <span className={styles.recordingDot} data-paused={phase === "paused" || undefined} aria-hidden="true" />
        {phase === "paused" ? (
          <>
            <span className={styles.recordingTimer}>{formatVoiceDuration(elapsed)}</span>
            <span className={styles.recordingPausedText}>
              {" · "}
              <span className={styles.recordingStatusLabel}>Paused</span>
            </span>
          </>
        ) : phase === "recording" ? (
          <span className={styles.recordingTimer}>{formatVoiceDuration(elapsed)}</span>
        ) : (
          <span className={styles.recordingStatusLabel}>
            {phase === "starting" ? "Starting" : phase === "finishing" ? "Finishing" : "Pausing"}
          </span>
        )}
      </span>
      <div className={styles.recordingWaveform} data-testid="voice-recording-waveform" aria-hidden="true">
        {liveBars.map((bar, idx) => (
          <span
            key={idx}
            className={styles.recordingWaveBar}
            style={{ transform: `scaleY(${bar})` }}
          />
        ))}
      </div>
    </div>
    <div className={styles.recordingActionGroup}>
      <button type="button" className={styles.recordingPauseButton} aria-label={phase === "paused" ? "Resume recording" : "Pause recording"}
        title={phase === "paused" ? "Resume" : "Pause"}
        disabled={phase !== "recording" && phase !== "paused" || phase === "paused" && elapsed >= MAX_VOICE_MESSAGE_MS}
        onClick={() => { if (phase === "paused") void start(true); else void pause(); }}>
        {phase === "paused" ? <Mic className="h-[19px] w-[19px]" aria-hidden="true" /> : <Pause className="h-[18px] w-[18px]" aria-hidden="true" />}
      </button>
      <button type="button" className={styles.recordingSendPill} aria-label="Send voice message" title="Send voice message" disabled={phase !== "recording" && phase !== "paused"} onClick={() => void finish()}>
        <SendHorizontal className="h-[19px] w-[19px]" aria-hidden="true" />
      </button>
    </div>
  </div>;
}
