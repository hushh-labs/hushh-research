"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Keyboard } from "@/components/icons";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { morphyToast } from "@/lib/morphy-ux/morphy";
import { isComputerUseActivelyStreaming, manualBrowserInputAllowed, type ManualBrowserInput } from "@/lib/computer-use/contracts";
import { computerUsePoint, createComputerUseCanvas } from "@/lib/computer-use/preview-canvas";
import type { ComputerUseTaskController } from "@/lib/computer-use/task-controller";
import {
  useAutoFitBrowserViewport,
  type BrowserDevicePreset,
} from "./computer-use-viewport";

/** Frames and credential entry stay in this component's canvas/DOM memory. */
export function ComputerUsePreview({
  controller,
  devicePreset = "auto",
  onTakeControl,
  takeControlDisabled = false,
}: {
  controller: ComputerUseTaskController;
  devicePreset?: BrowserDevicePreset;
  onTakeControl?: () => void;
  takeControlDisabled?: boolean;
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const canvas = useRef<HTMLCanvasElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const interactingRef = useRef(false);
  const focusPoint = useRef<{ x: number; y: number } | null>(null);
  const autoReconciledEpochRef = useRef<number>(-1);
  const [unavailable, setUnavailable] = useState(false);
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [visible, setVisible] = useState(true);
  const [painted, setPainted] = useState<{ epoch: number; width: number; height: number } | null>(null);
  const [hasPaintedOnce, setHasPaintedOnce] = useState(false);
  const [clickPulse, setClickPulse] = useState<{ id: number; x: number; y: number } | null>(null);
  const displayed = useRef<typeof painted>(null);
  const hasPaintedOnceRef = useRef(false);
  const pointerClient = useRef<{ x: number; y: number } | null>(null);
  const typingBuffer = useRef<{
    text: string;
    point: { x: number; y: number };
    timer: number | null;
  }>({ text: "", point: { x: 0, y: 0 }, timer: null });
  const owner = state.verified && !state.controlling && manualBrowserInputAllowed(state.snapshot);
  const viewport = state.snapshot?.viewport;
  const manual = owner && visible && !unavailable && painted !== null && painted.epoch === state.snapshot?.controlEpoch
    && (!viewport || (painted.width === viewport.width && painted.height === viewport.height));
  const { verified } = state;
  const phase = state.snapshot?.phase;
  const capability = state.snapshot?.capability;
  const controlEpoch = state.snapshot?.controlEpoch;
  const activeStreaming = isComputerUseActivelyStreaming(state.snapshot);
  const publicOnly = state.snapshot?.publicResearchOnly === true;
  const agentDriving = state.verified && state.snapshot?.phase === "running" && state.snapshot?.controlOwner === "agent";

  useAutoFitBrowserViewport({
    controller,
    surface,
    enabled: owner && !state.snapshot?.review,
    mode: devicePreset,
    interactingRef,
  });

  // Never leave the canvas frozen in `verified: false` after a transient input error:
  // perform one bounded silent status refresh so clicks recover automatically.
  useEffect(() => {
    if (verified) {
      autoReconciledEpochRef.current = -1;
      return;
    }
    const snap = state.snapshot;
    if (!snap || state.pending || state.controlling || !visible) return;
    if (autoReconciledEpochRef.current === snap.revision) return;
    autoReconciledEpochRef.current = snap.revision;
    void controller.refresh().catch(() => undefined);
  }, [controller, state.controlling, state.pending, state.snapshot, verified, visible]);

  useEffect(() => {
    const visibility = () => setVisible(!document.hidden);
    visibility();
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  }, []);

  useEffect(() => {
    hasPaintedOnceRef.current = false;
    setHasPaintedOnce(false);
  }, [controller]);

  useEffect(() => {
    if (!clickPulse) return;
    const timer = window.setTimeout(() => setClickPulse(null), 180);
    return () => window.clearTimeout(timer);
  }, [clickPulse]);

  useEffect(() => {
    const surface = canvas.current;
    const entry = keyboard.current;
    // Clear pixels strictly when hidden, unverified, credential-entry paused,
    // or terminal. Across controlEpoch / controlling flips (Take over / Resume)
    // AND paused `needs_owner` review states, preserve the last painted frame
    // so the user always sees the page/login wall without burning idle polling.
    const preservePausedFrame =
      Boolean(surface) &&
      visible &&
      !state.snapshot?.credentialEntryActive &&
      Boolean(phase) &&
      phase !== "unavailable" &&
      phase !== "cancelled" &&
      phase !== "outcome_uncertain" &&
      hasPaintedOnceRef.current &&
      (phase === "needs_owner" || !verified);
    if (!surface || !visible || !verified || !activeStreaming) {
      if (surface && !preservePausedFrame) {
        surface.getContext("2d")?.clearRect(0, 0, surface.width, surface.height);
      }
      displayed.current = null;
      setPainted(null);
      return;
    }
    if (state.controlling) {
      return;
    }
    const MAX_AUTO_RECONNECT_ATTEMPTS = 3;
    let autoReconnectAttempts = 0;
    let reconnectTimer: number | null = null;
    let activeAttempt: AbortController | null = null;
    let disposed = false;

    const renderer = createComputerUseCanvas(surface, (frame) => controller.acceptsFrame(frame), (frame) => {
      autoReconnectAttempts = 0;
      const previous = displayed.current;
      if (previous?.epoch === frame.controlEpoch && previous.width === frame.width && previous.height === frame.height) return;
      const ready = { epoch: frame.controlEpoch, width: frame.width, height: frame.height };
      displayed.current = ready;
      hasPaintedOnceRef.current = true;
      setHasPaintedOnce(true);
      setPainted(ready); // Readiness transition only, never one React update per frame.
    });
    const fail = (attempt: AbortController) => {
      if (disposed || attempt.signal.aborted) return;
      attempt.abort();
      if (autoReconnectAttempts < MAX_AUTO_RECONNECT_ATTEMPTS && !document.hidden) {
        autoReconnectAttempts += 1;
        const backoffMs = Math.min(4_000, 1_000 * 2 ** (autoReconnectAttempts - 1));
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          if (!disposed && !document.hidden) start();
        }, backoffMs);
        return;
      }
      renderer.clear();
      displayed.current = null;
      pointer.current = null;
      pointerClient.current = null;
      focusPoint.current = null;
      if (entry) entry.value = "";
      setUnavailable(true);
    };
    const start = () => {
      if (disposed || document.hidden) return;
      activeAttempt?.abort();
      const attempt = new AbortController();
      activeAttempt = attempt;
      setUnavailable(false);
      void controller.transport.watchFrames(controller.binding, attempt.signal, (frame) => {
        void renderer.paint(frame).catch(() => fail(attempt));
      }).catch(() => fail(attempt));
    };
    // A hidden preview must not hold remote compute awake. Returning uses fresh
    // admission/status rather than resuming an old stream implicitly.
    if (!document.hidden) start();
    return () => {
      disposed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      activeAttempt?.abort();
      // Preserve last painted pixels across seamless control handoffs; a branch
      // exit above (unverified / hidden / terminal) clears pixels explicitly.
      renderer.stop();
      pointer.current = null;
      pointerClient.current = null;
      if (entry) entry.value = "";
    };
  }, [controller, visible, verified, controlEpoch, capability, phase, activeStreaming, state.controlling, state.snapshot?.credentialEntryActive, reconnectNonce]);

  useEffect(() => {
    const surface = canvas.current;
    if (!surface || !manual) return;
    // Coalesce bursty trackpad wheel ticks into bounded 50ms deltas so normal
    // scrolling never overflows the 16-item input queue or trips reconnect toasts.
    let pendingDx = 0;
    let pendingDy = 0;
    let wheelTimer: number | null = null;
    const flushWheel = () => {
      wheelTimer = null;
      const dx = pendingDx;
      const dy = pendingDy;
      pendingDx = 0;
      pendingDy = 0;
      if (!dx && !dy) return;
      const current = controller.getSnapshot();
      if (
        displayed.current !== painted ||
        !current.verified ||
        current.controlling ||
        !manualBrowserInputAllowed(current.snapshot)
      ) {
        return;
      }
      const vertical = Math.abs(dy) >= Math.abs(dx);
      const delta = vertical ? dy : dx;
      void controller
        .input({
          operation: "scroll",
          direction: vertical
            ? delta > 0
              ? "down"
              : "up"
            : delta > 0
              ? "right"
              : "left",
          magnitude: Math.max(1, Math.min(2000, Math.round(Math.abs(delta)))),
        })
        .catch(() => {
          void controller.refresh().catch((refreshError: unknown) => {
            if (
              refreshError instanceof Error &&
              refreshError.message === "BROWSER_CONTROL_BUSY"
            ) {
              return;
            }
            morphyToast.error("Browser connection interrupted. Reconnect before continuing.");
          });
        });
    };
    const scroll = (event: WheelEvent) => {
      const current = controller.getSnapshot();
      if (
        displayed.current !== painted ||
        !current.verified ||
        current.controlling ||
        !manualBrowserInputAllowed(current.snapshot) ||
        (!event.deltaY && !event.deltaX)
      ) {
        return;
      }
      event.preventDefault();
      pendingDx += event.deltaX;
      pendingDy += event.deltaY;
      if (wheelTimer === null) {
        wheelTimer = window.setTimeout(flushWheel, 50);
      }
    };
    // The cancellation applies only to the remote canvas, never the app scroll root.
    surface.addEventListener("wheel", scroll, { passive: false });
    return () => {
      surface.removeEventListener("wheel", scroll);
      if (wheelTimer !== null) {
        window.clearTimeout(wheelTimer);
        wheelTimer = null;
      }
    };
  }, [controller, manual, painted]);

  function send(action: ManualBrowserInput): void {
    if (!manual || displayed.current !== painted) return;
    if (publicOnly && (action.operation === "type" || action.operation === "keys")) return;
    void controller.input(action).catch(() => {
      void controller.refresh().catch((refreshError: unknown) => {
        if (
          refreshError instanceof Error &&
          refreshError.message === "BROWSER_CONTROL_BUSY"
        ) {
          return;
        }
        morphyToast.error("Browser connection interrupted. Reconnect before continuing.");
      });
    });
  }

  function flushTypedChars(): void {
    const buf = typingBuffer.current;
    if (buf.timer !== null) {
      window.clearTimeout(buf.timer);
      buf.timer = null;
    }
    if (!buf.text) return;
    const text = buf.text;
    const point = buf.point;
    buf.text = "";
    interactingRef.current = pointer.current !== null;
    send({
      operation: "type",
      ...point,
      text,
      clear_before_typing: false,
      focus_existing: true,
    });
  }

  function enqueueTypedChar(ch: string, point: { x: number; y: number }): void {
    const buf = typingBuffer.current;
    interactingRef.current = true;
    buf.point = point;
    buf.text += ch;
    if (buf.timer !== null) {
      window.clearTimeout(buf.timer);
    }
    if (buf.text.length >= 24) {
      flushTypedChars();
      return;
    }
    buf.timer = window.setTimeout(flushTypedChars, 65);
  }

  useEffect(() => {
    const buf = typingBuffer.current;
    return () => {
      if (buf.timer !== null) {
        window.clearTimeout(buf.timer);
        buf.timer = null;
      }
      buf.text = "";
    };
  }, [controller, controlEpoch, manual]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-computer-use-preview>
      {publicOnly ? (
        <p className="border-b border-[color:var(--app-separator)] px-3 py-1.5 text-xs text-muted-foreground">
          Public browsing only. Sign-in isn’t enabled yet.
        </p>
      ) : null}
      <div
        ref={surface}
        className={`relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden bg-background ${
          agentDriving ? "ring-2 ring-inset ring-[color:var(--app-accent)]/60" : ""
        }`}
      >
        <canvas
          ref={canvas} width={viewport?.width ?? 1280} height={viewport?.height ?? 720}
          className={`block max-h-full max-w-full h-auto w-auto touch-none outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
            agentDriving ? "cursor-pointer" : manual ? "cursor-default" : "cursor-wait"
          }`}
          tabIndex={manual ? 0 : -1}
          aria-label={manual ? "Browser screen. Click or touch to control." : "Browser screen. Take control to interact."}
          onPointerDown={(event) => {
            if (typeof event.button === "number" && event.button !== 0) return;
            // Antigravity ergonomics: clicking directly on the live page while One is driving hands control over cleanly.
            if (agentDriving && onTakeControl && !takeControlDisabled) {
              onTakeControl();
              return;
            }
            if (!manual || displayed.current !== painted) return;
            event.currentTarget.focus({ preventScroll: true });
            const pt = computerUsePoint(event.currentTarget, event.clientX, event.clientY);
            pointer.current = pt;
            interactingRef.current = true;
            pointerClient.current = { x: event.clientX, y: event.clientY };
            event.currentTarget.setPointerCapture?.(event.pointerId);
            const surfaceBounds = surface.current?.getBoundingClientRect();
            if (surfaceBounds) {
              setClickPulse({
                id: Date.now(),
                x: event.clientX - surfaceBounds.left,
                y: event.clientY - surfaceBounds.top,
              });
            }
          }}
          onPointerUp={(event) => {
            if (!manual || displayed.current !== painted) {
              pointer.current = null;
              pointerClient.current = null;
              return;
            }
            const from = pointer.current;
            const fromClient = pointerClient.current;
            const to = computerUsePoint(event.currentTarget, event.clientX, event.clientY);
            pointer.current = null;
            interactingRef.current = typingBuffer.current.text.length > 0;
            pointerClient.current = null;
            event.currentTarget.releasePointerCapture?.(event.pointerId);
            if (!from || !to) return;
            flushTypedChars();
            focusPoint.current = to;
            // Measure drag/tap threshold in local CSS pixels (10px for touch,
            // 6px for mouse) so finger taps on a 390px phone never misclassify
            // as remote scroll swipes on a 1280px canvas.
            const cssDistance = fromClient
              ? Math.hypot(event.clientX - fromClient.x, event.clientY - fromClient.y)
              : Math.hypot(to.x - from.x, to.y - from.y);
            const dragThresholdPx = event.pointerType === "touch" ? 10 : 6;
            if (cssDistance > dragThresholdPx) {
              if (event.pointerType === "touch") {
                const vertical = Math.abs(to.y - from.y) >= Math.abs(to.x - from.x);
                const delta = vertical ? from.y - to.y : from.x - to.x;
                send({ operation: "scroll", direction: vertical ? (delta > 0 ? "down" : "up") : (delta > 0 ? "right" : "left"),
                  magnitude: Math.max(1, Math.min(2000, Math.round(Math.abs(delta)))) });
              } else send({ operation: "drag", ...from, destination_x: to.x, destination_y: to.y });
            } else send({ operation: "click", ...to });
          }}
          onPointerCancel={() => {
            pointer.current = null;
            interactingRef.current = typingBuffer.current.text.length > 0;
            pointerClient.current = null;
          }}
          onBlur={() => flushTypedChars()}
          onPaste={(event) => {
            if (!manual || publicOnly) return;
            const pasted = event.clipboardData?.getData("text/plain");
            if (!pasted) return;
            event.preventDefault();
            flushTypedChars();
            const point = focusPoint.current ?? { x: 0, y: 0 };
            send({
              operation: "type",
              ...point,
              text: pasted.slice(0, 2000),
              clear_before_typing: false,
              focus_existing: true,
            });
          }}
          onKeyDown={(event) => {
            if (!manual || publicOnly) return;
            if (event.nativeEvent.isComposing) return;
            if (["Control", "Meta", "Alt", "Shift"].includes(event.key)) return;
            const lowerKey = event.key.toLowerCase();
            // Let native onPaste deliver macOS Cmd+V / Ctrl+V clipboard text directly.
            if ((event.metaKey || event.ctrlKey) && !event.altKey && lowerKey === "v") {
              return;
            }
            if (event.key.length !== 1 || event.metaKey || event.ctrlKey || event.altKey) {
              event.preventDefault();
              flushTypedChars();
              // Translate common macOS Cmd editing shortcuts to Linux Control inside Chromium.
              const mapMetaToControl =
                event.metaKey &&
                !event.ctrlKey &&
                ["a", "c", "x", "z", "y", "f", "l", "r"].includes(lowerKey);
              const modifiers = [
                (event.ctrlKey || mapMetaToControl) && "Control",
                event.metaKey && !mapMetaToControl && "Meta",
                event.altKey && "Alt",
                event.shiftKey && "Shift",
              ].filter(Boolean) as string[];
              if (modifiers.length < 4) send({ operation: "keys", keys: [...modifiers, event.key] });
            } else {
              event.preventDefault();
              const point = focusPoint.current ?? { x: 0, y: 0 };
              enqueueTypedChar(event.key, point);
            }
          }}
        />
        {clickPulse ? (
          <span
            key={clickPulse.id}
            aria-hidden="true"
            style={{ transform: `translate3d(${clickPulse.x - 10}px, ${clickPulse.y - 10}px, 0)` }}
            className="pointer-events-none absolute top-0 left-0 size-5 rounded-full border-2 border-[color:var(--app-accent)] bg-[color:var(--app-accent)]/20 animate-ping"
          />
        ) : null}
        {!hasPaintedOnce && !painted && !unavailable && activeStreaming ? (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-muted/90 px-4 text-center text-xs text-muted-foreground" role="status">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-foreground/20 border-t-foreground/70" aria-hidden />
            <span>Starting private browser…</span>
          </div>
        ) : !hasPaintedOnce && !painted && !unavailable ? (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-muted/50 px-6 text-center" role="status">
            <p className="text-[13px] font-medium text-foreground">Browser ready</p>
            <p className="max-w-xs text-xs text-muted-foreground">
              Enter a website address above or tell One what to open in chat.
            </p>
          </div>
        ) : null}
        {agentDriving && onTakeControl ? (
          <div
            data-testid="browser-agent-driving-bar"
            className="absolute bottom-3 left-1/2 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-2 rounded-full border border-[color:var(--app-separator)] bg-background/92 px-3 py-1.5 text-xs shadow-md [backdrop-filter:blur(var(--app-surface-blur-budget,10px))]"
          >
            <span className="size-2 shrink-0 rounded-full bg-[color:var(--app-accent)] motion-safe:animate-pulse" aria-hidden />
            <span className="min-w-0 truncate font-medium text-foreground">
              One is browsing
              <span className="hidden sm:inline"> · Click anywhere to take over</span>
            </span>
            <button
              type="button"
              data-testid="browser-canvas-take-over"
              disabled={takeControlDisabled}
              onClick={onTakeControl}
              className="shrink-0 whitespace-nowrap rounded-full bg-foreground px-2.5 py-0.5 text-[11px] font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              Take over
            </button>
          </div>
        ) : null}
        {!verified && !state.pending && !unavailable && state.snapshot ? (
          <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full border border-[color:var(--app-separator)] bg-background/95 px-3 py-1.5 text-xs shadow-md backdrop-blur-md" role="status">
            <span className="text-muted-foreground">Connection paused</span>
            <button
              type="button"
              onClick={() => void controller.refresh().catch(() => undefined)}
              className="rounded-full bg-foreground px-2.5 py-0.5 text-[11px] font-medium text-background transition-opacity hover:opacity-90"
            >
              Reconnect
            </button>
          </div>
        ) : null}
        {unavailable ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background px-4 text-center text-sm text-muted-foreground" role="status">
            <p>Preview disconnected. Reconnect to resume live view.</p>
            <ShellActionSurface
              variant="pill"
              className="min-h-9"
              onClick={() => {
                setUnavailable(false);
                setReconnectNonce((n) => n + 1);
                void controller.refresh().catch(() => undefined);
              }}
            >
              Reconnect
            </ShellActionSurface>
          </div>
        ) : null}
      </div>
      {state.snapshot?.controlOwner === "owner" && !publicOnly ? (
        <div className="hidden flex-wrap items-center justify-end gap-2 border-t border-[color:var(--app-separator)] px-2.5 py-1.5 [@media(pointer:coarse)]:flex">
          <ShellActionSurface variant="pill" className="min-h-9 text-xs" disabled={!manual}
            onClick={() => send({ operation: "keys", keys: ["Tab"] })}>
            Next field
          </ShellActionSurface>
          <ShellActionSurface variant="pill" className="min-h-9 text-xs" disabled={!manual}
            onClick={() => {
              if (focusPoint.current) keyboard.current?.focus();
              else morphyToast.info("Select a field in the browser first.");
            }} aria-label="Open browser keyboard">
            <Keyboard className="size-3.5" aria-hidden />Keyboard
          </ShellActionSurface>
          <textarea ref={keyboard} aria-label="Type in browser" autoComplete="off" autoCorrect="off"
            autoCapitalize="none" spellCheck={false} disabled={!manual}
            className="absolute size-px overflow-hidden opacity-0"
            onChange={(event) => {
              if ((event.nativeEvent as InputEvent).isComposing) return;
              const text = event.currentTarget.value;
              event.currentTarget.value = "";
              if (text && text.length <= 4096) {
                const point = focusPoint.current ?? { x: 0, y: 0 };
                send({ operation: "type", ...point, text, clear_before_typing: false, focus_existing: true });
              }
            }}
            onCompositionEnd={(event) => {
              const text = event.currentTarget.value;
              event.currentTarget.value = "";
              if (text && text.length <= 4096) {
                const point = focusPoint.current ?? { x: 0, y: 0 };
                send({ operation: "type", ...point, text, clear_before_typing: false, focus_existing: true });
              }
            }}
            onKeyDown={(event) => {
              if (["Enter", "Backspace", "Delete", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Escape"].includes(event.key)) {
                event.preventDefault();
                send({ operation: "keys", keys: [event.key] });
              }
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
