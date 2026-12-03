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
  const focusPoint = useRef<{ x: number; y: number } | null>(null);
  const autoReconciledEpochRef = useRef<number>(-1);
  const [unavailable, setUnavailable] = useState(false);
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [visible, setVisible] = useState(true);
  const [painted, setPainted] = useState<{ epoch: number; width: number; height: number } | null>(null);
  const [hasPaintedOnce, setHasPaintedOnce] = useState(false);
  const [clickPulse, setClickPulse] = useState<{ id: number; x: number; y: number } | null>(null);
  const displayed = useRef<typeof painted>(null);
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
    displayed.current = null;
    setPainted(null);
    if (!surface || !visible || !verified || state.controlling || !activeStreaming) return;
    const renderer = createComputerUseCanvas(surface, (frame) => controller.acceptsFrame(frame), (frame) => {
      const previous = displayed.current;
      if (previous?.epoch === frame.controlEpoch && previous.width === frame.width && previous.height === frame.height) return;
      const ready = { epoch: frame.controlEpoch, width: frame.width, height: frame.height };
      displayed.current = ready;
      setHasPaintedOnce(true);
      setPainted(ready); // Readiness transition only, never one React update per frame.
    });
    const session = new AbortController();
    const fail = () => {
      if (!session.signal.aborted) {
        renderer.clear();
        displayed.current = null;
        pointer.current = null;
        focusPoint.current = null;
        if (entry) entry.value = "";
        setUnavailable(true);
        session.abort();
      }
    };
    const start = () => {
      setUnavailable(false);
      void controller.transport.watchFrames(controller.binding, session.signal, (frame) => {
        void renderer.paint(frame).catch(fail);
      }).catch(fail);
    };
    // A hidden preview must not hold remote compute awake. Returning uses fresh
    // admission/status rather than resuming an old stream implicitly.
    if (!document.hidden) start();
    return () => {
      session.abort();
      renderer.close();
      displayed.current = null;
      pointer.current = null;
      focusPoint.current = null;
      if (entry) entry.value = "";
    };
  }, [controller, visible, verified, controlEpoch, capability, phase, activeStreaming, state.controlling, reconnectNonce]);

  useEffect(() => {
    const surface = canvas.current;
    if (!surface || !manual) return;
    const scroll = (event: WheelEvent) => {
      const current = controller.getSnapshot();
      if (displayed.current !== painted || !current.verified || current.controlling || !manualBrowserInputAllowed(current.snapshot)
        || (!event.deltaY && !event.deltaX)) return;
      event.preventDefault();
      const vertical = Math.abs(event.deltaY) >= Math.abs(event.deltaX);
      const delta = vertical ? event.deltaY : event.deltaX;
      void controller.input({ operation: "scroll", direction: vertical ? (delta > 0 ? "down" : "up") : (delta > 0 ? "right" : "left"),
        magnitude: Math.max(1, Math.min(2000, Math.round(Math.abs(delta)))) }).catch(() => {
        void controller.refresh().catch(() => {
          morphyToast.error("Browser connection interrupted. Reconnect before continuing.");
        });
      });
    };
    // The cancellation applies only to the remote canvas, never the app scroll root.
    surface.addEventListener("wheel", scroll, { passive: false });
    return () => surface.removeEventListener("wheel", scroll);
  }, [controller, manual, painted]);

  function send(action: ManualBrowserInput): void {
    if (!manual || displayed.current !== painted) return;
    if (publicOnly && (action.operation === "type" || action.operation === "keys")) return;
    void controller.input(action).catch(() => {
      void controller.refresh().catch(() => {
        morphyToast.error("Browser connection interrupted. Reconnect before continuing.");
      });
    });
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-computer-use-preview>
      {publicOnly ? (
        <p className="border-b border-[color:var(--app-separator)] px-3 py-1.5 text-xs text-muted-foreground">
          Public browsing only. Sign-in isn’t enabled yet.
        </p>
      ) : null}
      <div
        ref={surface}
        className={`relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden bg-muted/40 ${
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
            if (!manual || displayed.current !== painted) { pointer.current = null; return; }
            const from = pointer.current;
            const to = computerUsePoint(event.currentTarget, event.clientX, event.clientY);
            pointer.current = null;
            event.currentTarget.releasePointerCapture?.(event.pointerId);
            if (!from || !to) return;
            focusPoint.current = to;
            if (Math.hypot(to.x - from.x, to.y - from.y) > 8) {
              if (event.pointerType === "touch") {
                const vertical = Math.abs(to.y - from.y) >= Math.abs(to.x - from.x);
                const delta = vertical ? from.y - to.y : from.x - to.x;
                send({ operation: "scroll", direction: vertical ? (delta > 0 ? "down" : "up") : (delta > 0 ? "right" : "left"),
                  magnitude: Math.max(1, Math.min(2000, Math.round(Math.abs(delta)))) });
              } else send({ operation: "drag", ...from, destination_x: to.x, destination_y: to.y });
            } else send({ operation: "click", ...to });
          }}
          onPointerCancel={() => { pointer.current = null; }}
          onKeyDown={(event) => {
            if (!manual || publicOnly || event.key === "Tab") return;
            if (event.nativeEvent.isComposing) return;
            if (["Control", "Meta", "Alt", "Shift"].includes(event.key)) return;
            if (event.key.length !== 1 || event.metaKey || event.ctrlKey || event.altKey) {
              event.preventDefault();
              const modifiers = [event.ctrlKey && "Control", event.metaKey && "Meta", event.altKey && "Alt", event.shiftKey && "Shift"].filter(Boolean) as string[];
              if (modifiers.length < 4) send({ operation: "keys", keys: [...modifiers, event.key] });
            } else {
              event.preventDefault();
              const point = focusPoint.current ?? { x: 0, y: 0 };
              send({ operation: "type", ...point, text: event.key, clear_before_typing: false, focus_existing: true });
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
            className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full border border-[color:var(--app-separator)] bg-background/92 px-3 py-1.5 text-xs shadow-md backdrop-blur-md"
          >
            <span className="size-2 rounded-full bg-[color:var(--app-accent)] motion-safe:animate-pulse" aria-hidden />
            <span className="font-medium text-foreground">One is browsing · Click anywhere to take over</span>
            <button
              type="button"
              data-testid="browser-canvas-take-over"
              disabled={takeControlDisabled}
              onClick={onTakeControl}
              className="rounded-full bg-foreground px-2.5 py-0.5 text-[11px] font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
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
