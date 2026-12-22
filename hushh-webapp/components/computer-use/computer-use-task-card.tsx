"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Globe, Lock } from "@/components/icons";
import { AgentMarkdown } from "@/components/agent/agent-markdown";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useIsMobile } from "@/hooks/use-mobile";
import { compactActivityLabel } from "@/lib/agent/compact-activity-receipt";
import { createComputerUseCanvas } from "@/lib/computer-use/preview-canvas";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import {
  type ComputerUseBinding,
  type ComputerUsePhase,
  type ComputerUseSnapshot,
  type ComputerUseTransport,
  isComputerUseActivelyStreaming,
  isComputerUseTerminal,
} from "@/lib/computer-use/contracts";
import { ComputerUseTaskController } from "@/lib/computer-use/task-controller";
import { ComputerUseReview } from "./computer-use-review";
import { ComputerUseSessions } from "./computer-use-sessions";
import { ComputerUseCredentials } from "./computer-use-credentials";
import { ComputerUseLoginCapture } from "./computer-use-login-capture";
import {
  extractVerifiedDomain,
  useWorkspaceSplitPaneHost,
  WorkspaceSplitPaneSurface,
} from "./workspace-split-pane";
import { useBackLayer } from "@/lib/navigation/back-layers";

const PHASE_COPY: Record<ComputerUsePhase, string> = {
  unavailable: "Browser unavailable on Agent One.",
  running: "Working in the browser.",
  needs_owner: "Waiting for you.",
  outcome_uncertain: "An action may have completed. Review it before continuing.",
  completed: "Browser task complete.",
  cancelled: "Browser task closed.",
};

// Quiet Precision unified pill action sizing inside inline browser cards.
const COMPACT_BROWSER_ACTION_CLASS =
  "h-8 min-h-8 [@media(pointer:coarse)]:min-h-9 rounded-full px-3.5 text-[12.5px] font-semibold leading-none tracking-[-0.005em] sm:gap-1.5 sm:px-3.5 sm:text-[12.5px]";

function InlineBrowserThumbnail({
  controller,
  snapshot,
  interactiveReady,
  onOpen,
}: {
  controller: ComputerUseTaskController;
  snapshot: ComputerUseSnapshot;
  interactiveReady: boolean;
  onOpen: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const activeStreaming =
    (snapshot.phase === "running" || snapshot.controlOwner === "owner")
    && !snapshot.credentialEntryActive
    && Boolean(controller.transport.watchEvents);

  useEffect(() => {
    const surface = canvasRef.current;
    if (!surface || !activeStreaming || document.hidden) return;
    const renderer = createComputerUseCanvas(
      surface,
      (frame) => controller.acceptsFrame(frame),
      () => setHasFrame(true),
    );
    const session = new AbortController();
    void controller.transport
      .watchFrames(controller.binding, session.signal, (frame) => {
        void renderer.paint(frame).catch(() => undefined);
      })
      .catch(() => undefined);
    return () => {
      session.abort();
      renderer.close();
    };
  }, [activeStreaming, controller, snapshot.controlEpoch]);

  const domain = extractVerifiedDomain(snapshot);
  return (
    <button
      type="button"
      data-testid="browser-inline-thumbnail"
      onClick={onOpen}
      aria-label="Open browser preview"
      className="group relative flex w-full min-w-0 items-center gap-3 overflow-hidden rounded-[12px] bg-foreground/[0.035] p-2.5 text-left transition-colors duration-[120ms] [@media(hover:hover)]:hover:bg-foreground/[0.06] dark:bg-white/[0.045]"
    >
      <div className="relative flex aspect-video w-16 shrink-0 items-center justify-center overflow-hidden rounded border border-[color:var(--app-separator)]/80 bg-muted">
        <canvas
          ref={canvasRef}
          width={snapshot.viewport?.width ?? 1280}
          height={snapshot.viewport?.height ?? 720}
          className={`h-full w-full object-cover ${hasFrame ? "opacity-100" : "opacity-0"}`}
          aria-hidden
        />
        {!hasFrame ? (
          <Globe className="size-3.5 text-muted-foreground" aria-hidden />
        ) : null}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate font-mono text-[11.5px] font-medium leading-tight text-foreground">
          {domain ? `https://${domain}` : "Live browser session"}
        </p>
        <p className="mt-0.5 truncate text-[11px] leading-tight text-muted-foreground">
          {!interactiveReady && snapshot.code === "BROWSER_AGENT_HALTED"
            ? "Paused on current page. Click to inspect or resume."
            : "Click to expand live browser."}
        </p>
      </div>
      <span className="shrink-0 text-[11px] font-medium text-muted-foreground transition-colors group-hover:text-foreground">
        Expand
      </span>
    </button>
  );
}

/** Mount in One's task area with the current admitted pod transport. */
export function ComputerUseTaskCard({
  binding,
  transport,
  route = "/",
  openReviewSignal = 0,
  autoOpen = false,
  autoOpenSignal = 0,
  interactiveSession = false,
  onDownloadSaved,
  onTerminalSnapshot,
  onSnapshotChange,
  onLaunchBrowser,
  onDismiss,
}: {
  binding: ComputerUseBinding;
  transport: ComputerUseTransport;
  route?: string;
  openReviewSignal?: number;
  autoOpen?: boolean;
  autoOpenSignal?: number;
  interactiveSession?: boolean;
  onDownloadSaved?: (receipt: {
    fileId: string;
    name: string;
    bytes: number;
    sha256: string;
  }) => void;
  onTerminalSnapshot?: (snapshot: ComputerUseSnapshot) => void;
  onSnapshotChange?: (snapshot: ComputerUseSnapshot) => void;
  onLaunchBrowser?: () => void;
  onDismiss?: () => void;
}) {
  const { ownerId, podId, incarnation, taskId, environment } = binding;
  const controller = useMemo(() => new ComputerUseTaskController({ ownerId, podId, incarnation, taskId, environment }, transport),
    [ownerId, podId, incarnation, taskId, environment, transport]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const mobile = useIsMobile();
  const [narrowSplit, setNarrowSplit] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(max-width: 1023px)");
    const update = () => setNarrowSplit(mql.matches);
    update();
    mql.addEventListener?.("change", update);
    return () => mql.removeEventListener?.("change", update);
  }, []);
  const overlayBrowser = mobile || narrowSplit;
  const splitPaneHost = useWorkspaceSplitPaneHost();
  const [open, setOpen] = useState(false);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const cardRef = useRef<HTMLElement>(null);
  const lastOpenSignalRef = useRef(openReviewSignal);
  const autoOpenedRef = useRef(false);
  const lastAutoOpenSignalRef = useRef(0);
  const genericReviewOpen = Boolean(reviewId && state.snapshot?.review?.id === reviewId && state.snapshot.review.purpose !== "credential_fill");
  useBackLayer(route, genericReviewOpen ? 4 : open ? 3 : 0, () => {
    if (genericReviewOpen) setReviewId(null);
    else if (open) setOpen(false);
    else return false;
    return true;
  });

  useEffect(() => {
    controller.connect();
    let activeStream: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    const stopStream = () => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      activeStream?.abort();
      activeStream = null;
    };
    // A rejected event aborts its reader but still needs an authoritative
    // status read. Hiding, replacing or disposing the card retires the reader.
    const scheduleReconnectIfActive = (session: AbortController) => {
      if (disposed || activeStream !== session || document.hidden) return;
      void controller
        .refresh()
        .catch(() => undefined)
        .finally(() => {
          if (disposed || activeStream !== session || document.hidden) return;
          const latest = controller.getSnapshot().snapshot;
          if (!latest || !isComputerUseTerminal(latest.phase)) {
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              if (!disposed && !document.hidden) startStream();
            }, 1000);
          }
        });
    };
    const startStream = () => {
      stopStream();
      if (disposed || document.hidden) return;
      const watchEvents = controller.transport.watchEvents;
      if (watchEvents) {
        const session = new AbortController();
        activeStream = session;
        void watchEvents(controller.binding, session.signal, (incoming) => {
          if (session.signal.aborted || disposed || activeStream !== session) return;
          try {
            controller.applyEvent(incoming);
          } catch {
            session.abort();
          }
        }).then(
          () => scheduleReconnectIfActive(session),
          () => scheduleReconnectIfActive(session),
        );
        return;
      }
      void controller.refresh().catch(() => undefined);
    };
    startStream();
    const visibility = () => {
      if (document.hidden) {
        stopStream();
        return;
      }
      const current = controller.getSnapshot();
      if (
        !current.pending
        && (!current.verified
          || isComputerUseActivelyStreaming(current.snapshot)
          || current.snapshot?.phase === "needs_owner"
          || (current.snapshot?.credentialEntryActive && current.snapshot.phase === "running"))
      ) {
        startStream();
      }
    };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      disposed = true;
      stopStream();
      document.removeEventListener("visibilitychange", visibility);
      controller.dispose();
    };
  }, [controller]);

  const snapshot = state.snapshot;
  useEffect(() => {
    if (state.verified && snapshot) onSnapshotChange?.(snapshot);
  }, [onSnapshotChange, snapshot, state.verified]);
  useEffect(() => {
    if (state.verified && snapshot && isComputerUseTerminal(snapshot.phase)) {
      onTerminalSnapshot?.(snapshot);
    }
  }, [onTerminalSnapshot, snapshot, state.verified]);
  useEffect(() => {
    if (openReviewSignal === lastOpenSignalRef.current) return;
    lastOpenSignalRef.current = openReviewSignal;
    if (openReviewSignal <= 0) return;
    if (snapshot?.credentialRequest) {
      cardRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
      return;
    }
    if (snapshot?.review) setReviewId(snapshot.review.id);
    else setOpen(true);
  }, [openReviewSignal, snapshot]);
  const usable = state.verified === true && snapshot?.capability === "ready" && !isComputerUseTerminal(snapshot.phase);
  const isTerminal = Boolean(state.verified && snapshot && isComputerUseTerminal(snapshot.phase));
  const canPreview =
    usable
    && !snapshot?.credentialEntryActive
    && snapshot?.code !== "BROWSER_WAITING_FOR_WORKER"
    && snapshot?.review?.purpose !== "model_process"
    && Boolean(
      snapshot?.approvedOrigins?.length
      || snapshot?.review?.destination
      || snapshot?.review?.origins?.length
      || !snapshot?.review,
    );
  useEffect(() => {
    if (!canPreview || snapshot?.review) return;
    return splitPaneHost?.registerBrowser({ controller, setOpen });
  }, [canPreview, controller, snapshot?.review, splitPaneHost]);
  useEffect(() => {
    if (!canPreview) return;
    if (autoOpenSignal > 0 && autoOpenSignal !== lastAutoOpenSignalRef.current) {
      lastAutoOpenSignalRef.current = autoOpenSignal;
      autoOpenedRef.current = true;
      setOpen(true);
      return;
    }
    if (!autoOpen || autoOpenedRef.current) return;
    autoOpenedRef.current = true;
    setOpen(true);
  }, [autoOpen, autoOpenSignal, canPreview]);
  const verifiedDomain = extractVerifiedDomain(snapshot);
  const canHaltInPlace =
    usable
    && snapshot?.phase === "running"
    && snapshot.controlOwner === "agent"
    && !snapshot.credentialEntryActive
    && snapshot.code !== "BROWSER_WAITING_FOR_WORKER"
    && snapshot.review?.purpose !== "model_process";
  const [sawAgentControl, setSawAgentControl] = useState(false);
  useEffect(() => {
    if (snapshot?.controlOwner === "agent") {
      setSawAgentControl(true);
    }
  }, [snapshot?.controlOwner]);
  const agentStandby = Boolean(
    usable &&
      snapshot?.controlOwner === "agent" &&
      snapshot.code === "BROWSER_AGENT_STANDBY" &&
      !snapshot.downloads?.length &&
      !snapshot.review,
  );
  const interactiveReady = Boolean(
    usable &&
      snapshot?.controlOwner === "owner" &&
      !snapshot.downloads?.length &&
      !snapshot.review &&
      (snapshot.goalCompleted ||
        interactiveSession ||
        (!sawAgentControl && snapshot.code !== "BROWSER_AGENT_HALTED")),
  );
  const isTimedOut =
    snapshot?.code === "BROWSER_IDLE_CLOSED" ||
    snapshot?.code === "BROWSER_AUTHORIZATION_EXPIRED";
  const headerTitle =
    snapshot?.phase === "running"
      ? "Browser · Working"
      : snapshot?.phase === "completed"
        ? "Browser · Completed"
        : snapshot?.phase === "outcome_uncertain"
          ? "Browser · Needs review"
          : snapshot?.phase === "unavailable"
            ? isTimedOut
              ? "Browser · Timed out"
              : "Browser · Stopped"
            : agentStandby
              ? "Browser · Ready for One"
              : interactiveReady
                ? "Browser · Ready"
                : snapshot?.code === "BROWSER_AGENT_HALTED" || snapshot?.controlOwner === "owner"
                  ? "Browser · Paused"
                  : snapshot?.phase === "needs_owner"
                    ? "Browser · Waiting for you"
                    : "Browser";
  const stopReasonCopy =
    snapshot?.code === "BROWSER_NATIVE_ACTION_UNSUPPORTED"
      ? snapshot.phase === "needs_owner"
        ? "Agent paused after an unsupported browser action. You are in control on this page, or release control to retry."
        : "The browser model requested an unsupported action. Start a fresh task or take control manually."
      : snapshot?.code === "BROWSER_COORDINATES_INVALID" || snapshot?.code === "BROWSER_ACTION_INVALID" || snapshot?.code === "BROWSER_WAIT_LIMIT"
        ? snapshot.phase === "needs_owner"
          ? "Agent paused after an invalid browser step. You are in control on this page, or release control to retry."
          : "The browser model requested invalid action parameters. Start a fresh task or take control manually."
        : snapshot?.code === "BROWSER_MODEL_RESULT_MISSING"
          ? snapshot.phase === "needs_owner"
            ? "Agent paused without a final summary. Inspect the page here or release control to continue."
            : "The browser finished browsing without returning a final summary. Open a new session or ask One to check again."
          : snapshot?.code === "BROWSER_CONTINUATION_LIMIT" || snapshot?.code === "BROWSER_STEP_LIMIT"
            ? snapshot.phase === "needs_owner"
              ? "Reached this task’s step limit. Continue manually here or start a fresh task."
              : "Reached this task’s step limit. Start a new task to continue."
            : snapshot?.code === "BROWSER_CONTINUATION_REQUIRED"
              ? "Paused at its step allowance. Release control to let it keep going, or finish here."
            : snapshot?.code === "BROWSER_NO_PROGRESS"
              ? "Stopped because it kept seeing the same page without getting further."
            : snapshot?.code === "BROWSER_TIME_LIMIT"
              ? "Reached the 15-minute limit for one browser task. Start a new task to continue."
            : snapshot?.code === "BROWSER_AUTHORIZATION_EXPIRED" || snapshot?.code === "BROWSER_IDLE_CLOSED"
              ? "This session timed out. Continue where you left off."
              : snapshot?.code === "BROWSER_SCREEN_PROCESSING_REFUSED" || snapshot?.code === "BROWSER_DESTINATION_REFUSED"
                ? "That destination was blocked by your browser access boundary. Approve the site or start a fresh task."
                : null;
  const message = state.verified === false && !state.pending ? "Couldn’t reach the browser. Check again to reconnect."
    : !state.verified ? "Checking browser availability…"
    : snapshot?.credentialEntryActive ? "Signing in. One pauses while you sign in."
    : snapshot?.code === "BROWSER_CREDENTIAL_SUBMITTED" ? "Sign-in submitted. Checking the website…"
    : snapshot?.code === "BROWSER_MODEL_RATE_LIMITED" ? "Your AI is busy. Try this task again later."
    : snapshot?.code === "BROWSER_WAITING_FOR_WORKER" ? "Waiting for current background work to finish…"
    : snapshot?.code === "BROWSER_DOWNLOAD_READY" ? "Download ready to save."
    : agentStandby ? "Finished. The browser is open and ready for your next request."
    : snapshot?.phase === "needs_owner" && stopReasonCopy ? stopReasonCopy
    : interactiveReady ? "Browser ready. Browse directly here or tell One what to do in chat."
    : snapshot?.code === "BROWSER_AGENT_HALTED" ? "Paused on this page. Sign in, reply in chat to guide One, or resume."
    : snapshot?.controlOwner === "owner" ? "You’re in control. Agent paused."
    : isTimedOut && stopReasonCopy ? stopReasonCopy
    : snapshot?.phase === "unavailable" && snapshot.capability === "ready"
      ? (snapshot.summary || stopReasonCopy || "This browser session stopped unexpectedly. Launch browser to start a fresh one.")
    : snapshot ? PHASE_COPY[snapshot.phase] : "Checking browser availability…";

  const control = useCallback((action: "takeover" | "halt" | "resume" | "cancel"): void => {
    void controller.control(action).catch(() => {
      morphyToast.error("Couldn’t confirm that change. Check the browser before continuing.");
      void controller.refresh().catch(() => undefined);
    });
  }, [controller]);

  const saveDownloadById = useCallback((downloadId: string): void => {
    void controller.saveDownload(downloadId).then(
      (saved) => {
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("hussh:pod-files-updated", { detail: { source: "browser_download" } }),
          );
        }
        onDownloadSaved?.(saved);
      },
      () => morphyToast.error("Couldn’t verify the save. Check Files before trying again."),
    );
  }, [controller, onDownloadSaved]);

  function confirmReview(id: string): void {
    void controller.review(id).then(
      () => setReviewId(null),
      () => morphyToast.error("This request couldn’t be confirmed. Review the current request and try again."),
    );
  }

  const sessionsSlot = useMemo(
    () =>
      usable &&
      snapshot?.controlOwner === "owner" &&
      !snapshot.publicResearchOnly &&
      snapshot.rememberedSessionsAvailable &&
      snapshot.approvedOrigins?.length ? (
        <ComputerUseSessions
          key={snapshot.controlEpoch}
          controller={controller}
          snapshot={snapshot}
          pending={state.pending}
        />
      ) : null,
    [controller, snapshot, state.pending, usable],
  );

  const controls = useMemo(() => (
    <div className="flex flex-wrap items-center gap-1" aria-busy={state.pending}>
      {state.verified === null ? null : !state.verified ? (
        <ShellActionSurface
          variant="pill"
          className={COMPACT_BROWSER_ACTION_CLASS}
          contentClassName="gap-1.5 sm:gap-1.5"
          disabled={state.pending}
          onClick={() => {
            void controller
              .refresh()
              .catch(() => morphyToast.error("Browser is unavailable. Try again in a moment."));
          }}
        >
          Check again
        </ShellActionSurface>
      ) : isTerminal && onLaunchBrowser ? (
        <ShellActionSurface
          variant="pill"
          className={COMPACT_BROWSER_ACTION_CLASS}
          contentClassName="gap-1.5 sm:gap-1.5"
          disabled={state.pending}
          onClick={onLaunchBrowser}
        >
          {isTimedOut ? "Continue session" : "Launch browser"}
        </ShellActionSurface>
      ) : isTimedOut ? (
        <ShellActionSurface
          variant="pill"
          className={COMPACT_BROWSER_ACTION_CLASS}
          contentClassName="gap-1.5 sm:gap-1.5"
          disabled={state.pending}
          onClick={() => {
            void controller
              .refresh()
              .catch(() => morphyToast.error("Browser is unavailable. Try again in a moment."));
          }}
        >
          Continue session
        </ShellActionSurface>
      ) : (
        <>
          {snapshot?.controlOwner === "owner" ? (
            interactiveReady ? null : (
              <ShellActionSurface
                variant="pill"
                className={COMPACT_BROWSER_ACTION_CLASS}
                contentClassName="gap-1.5 sm:gap-1.5"
                disabled={!usable || state.pending || Boolean(snapshot?.review) || snapshot.goalCompleted}
                onClick={() => control("resume")}
              >
                {snapshot.goalCompleted ? "Task finished" : "Resume agent"}
              </ShellActionSurface>
            )
          ) : (
            <ShellActionSurface
              variant="pill"
              className={COMPACT_BROWSER_ACTION_CLASS}
              contentClassName="gap-1.5 sm:gap-1.5"
              disabled={
                !usable ||
                state.pending ||
                Boolean(snapshot?.credentialEntryActive) ||
                snapshot?.code === "BROWSER_WAITING_FOR_WORKER" ||
                snapshot?.review?.purpose === "model_process"
              }
              onClick={() => control("takeover")}
            >
              Take control
            </ShellActionSurface>
          )}
          {canHaltInPlace ? (
            <ShellActionSurface
              variant="pill"
              className={COMPACT_BROWSER_ACTION_CLASS}
              contentClassName="gap-1.5 sm:gap-1.5"
              disabled={state.pending}
              onClick={() => control("halt")}
            >
              Stop
            </ShellActionSurface>
          ) : snapshot?.controlOwner !== "owner" && usable ? (
            <ShellActionSurface
              variant="pill"
              className={COMPACT_BROWSER_ACTION_CLASS}
              contentClassName="gap-1.5 sm:gap-1.5"
              disabled={!usable}
              onClick={() => control("cancel")}
            >
              Stop
            </ShellActionSurface>
          ) : null}
        </>
      )}
    </div>
  ), [canHaltInPlace, control, controller, interactiveReady, isTerminal, isTimedOut, onLaunchBrowser, snapshot, state.pending, state.verified, usable]);

  const loginCaptureNode = useMemo(
    () =>
      snapshot?.loginCapture ? (
        <ComputerUseLoginCapture
          controller={controller}
          snapshot={snapshot}
          pending={state.pending}
        />
      ) : null,
    [controller, snapshot, state.pending],
  );

  const takeControlDisabled =
    !usable ||
    state.pending ||
    Boolean(snapshot?.credentialEntryActive) ||
    snapshot?.code === "BROWSER_WAITING_FOR_WORKER" ||
    snapshot?.review?.purpose === "model_process";

  const renderSplitPaneContent = useCallback(
    (showMobileHeaderClose: boolean) => (
      <WorkspaceSplitPaneSurface
        controller={controller}
        snapshot={snapshot}
        verified={state.verified === true}
        canPreview={canPreview}
        statusMessage={message}
        controls={controls}
        onClose={() => setOpen(false)}
        onEndSession={usable ? () => control("cancel") : undefined}
        endSessionDisabled={!usable || state.pending}
        onTakeControl={usable && snapshot?.controlOwner !== "owner" ? () => control("takeover") : undefined}
        takeControlDisabled={takeControlDisabled}
        onOpenReview={snapshot?.review && snapshot.review.purpose !== "credential_fill" ? () => setReviewId(snapshot.review?.id ?? null) : undefined}
        onSaveDownload={saveDownloadById}
        downloadPending={state.pending}
        loginCaptureBanner={loginCaptureNode}
        sessionsSlot={sessionsSlot}
        showMobileHeaderClose={showMobileHeaderClose}
      />
    ),
    [canPreview, control, controller, controls, loginCaptureNode, message, saveDownloadById, sessionsSlot, snapshot, state.pending, state.verified, takeControlDisabled, usable],
  );

  useEffect(() => {
    if (!splitPaneHost) return;
    if (open && !overlayBrowser) {
      splitPaneHost.setPane({
        id: taskId,
        render: () => renderSplitPaneContent(false),
      });
    } else {
      splitPaneHost.clearPane(taskId);
    }
    return () => {
      splitPaneHost.clearPane(taskId);
    };
  }, [overlayBrowser, open, renderSplitPaneContent, splitPaneHost, taskId]);

  if (state.verified && snapshot?.phase === "cancelled") {
    const receiptText = snapshot.activityReceipt
      ? compactActivityLabel(snapshot.activityReceipt)
      : PHASE_COPY.cancelled;
    return (
      <section
        data-testid="browser-compact-receipt"
        className="flex w-full min-w-0 items-center justify-between gap-2 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-separator)] bg-foreground/[0.02] px-3.5 py-2 text-xs text-muted-foreground"
        aria-label="Browser task"
      >
        <span className="sr-only">{receiptText} </span>
        <span className="inline-flex min-w-0 items-center gap-1.5 truncate font-medium text-foreground">
          <Globe className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate">{verifiedDomain ?? "Browser"}</span>
        </span>
        <span className="truncate" role="status">{receiptText.replace(/^Browser task /i, "").replace(/\.$/, "")}</span>
      </section>
    );
  }

  if (open && !overlayBrowser && Boolean(splitPaneHost) && !isTerminal) {
      const activeDot =
      snapshot?.phase === "running"
        ? "bg-[color:var(--app-accent)] motion-safe:animate-pulse"
        : snapshot?.controlOwner === "owner"
          ? "bg-emerald-500"
          : agentStandby
            ? "bg-[color:var(--app-accent)]"
            : snapshot?.phase === "needs_owner"
              ? "bg-amber-500"
              : "bg-muted-foreground/50";
    return (
      <section
        ref={cardRef}
        data-testid="browser-inline-active-chip"
        className="w-full min-w-0 space-y-2"
        aria-label="Browser task"
      >
        <div className="flex w-full min-w-0 items-center justify-between gap-2.5 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-separator)] bg-foreground/[0.025] px-3 py-2 text-xs">
          <div className="flex min-w-0 items-center gap-2">
            <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${activeDot}`} />
            <span className="truncate font-medium text-foreground">
              {verifiedDomain ? `Browser · ${verifiedDomain}` : headerTitle}
            </span>
            <span className="hidden shrink-0 text-muted-foreground sm:inline" role="status">
              In split view
            </span>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="shrink-0 rounded-full px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
          >
            Hide
          </button>
        </div>
        {usable && snapshot?.phase === "needs_owner" && snapshot.controlOwner !== "owner" && snapshot.savedLoginsAvailable && snapshot.credentialRequest ? (
          <ComputerUseCredentials
            controller={controller}
            snapshot={snapshot}
            route={route}
            pending={state.pending}
            onTypeMyself={() => {
              setOpen(true);
              control("takeover");
            }}
          />
        ) : null}
        {usable && snapshot?.downloads?.map((download) => (
          <div key={download.id} className="flex min-w-0 flex-wrap items-center gap-2 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-separator)] px-3 py-2">
            <span className="min-w-0 flex-1 break-words text-xs">{download.name}</span>
            <ShellActionSurface variant="pill" className={COMPACT_BROWSER_ACTION_CLASS} contentClassName="gap-1.5 sm:gap-1.5" disabled={state.pending}
              onClick={() => saveDownloadById(download.id)}>Save to Files</ShellActionSurface>
          </div>
        ))}
        {usable && snapshot?.review && snapshot.review.purpose !== "credential_fill" ? (
          <ComputerUseReview
            review={snapshot.review}
            pending={state.pending}
            open={reviewId === snapshot.review.id}
            onClose={() => setReviewId(null)}
            onConfirm={confirmReview}
          />
        ) : null}
      </section>
    );
  }

  const showCompletedInlineSummary = Boolean(
    state.verified &&
      snapshot &&
      (snapshot.phase === "completed" || snapshot.phase === "needs_owner" || interactiveReady) &&
      snapshot.summary,
  );
  const statusSubline =
    snapshot?.phase === "completed"
      ? showCompletedInlineSummary
        ? null
        : "Finished"
      : message;
  const globeTone =
    snapshot?.phase === "running" || agentStandby
      ? "text-[color:var(--app-accent)]"
      : snapshot?.controlOwner === "owner"
        ? "text-emerald-500"
        : snapshot?.phase === "needs_owner"
          ? "text-amber-500"
          : "text-muted-foreground";

  return (
    <section
      ref={cardRef}
      data-testid="browser-background-chip"
      className="w-full min-w-0 space-y-2.5 rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-separator)]/70 bg-[color:var(--app-card-surface-default-solid)] p-4 shadow-[0_1px_2px_rgba(20,20,22,0.035),0_10px_28px_-16px_rgba(20,20,22,0.08)] dark:border-white/[0.08] dark:shadow-none"
      aria-label="Browser task"
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="min-w-[170px] flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="relative inline-flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
              <Globe className={`size-4 shrink-0 ${globeTone}`} />
              {snapshot?.phase === "running" ? (
                <span className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-[color:var(--app-accent)] motion-safe:animate-pulse" />
              ) : null}
            </span>
            <span
              data-testid="browser-chip-title"
              className="shrink-0 whitespace-nowrap text-[13px] font-semibold leading-[1.35] tracking-[-0.01em] text-foreground"
            >
              {headerTitle}
            </span>
            {verifiedDomain ? (
              <span className="min-w-0 truncate rounded-full bg-foreground/[0.045] px-2 py-0.5 font-mono text-[11px] leading-tight text-muted-foreground dark:bg-white/[0.06]">
                {verifiedDomain}
              </span>
            ) : null}
          </div>
          {statusSubline ? (
            <p className="mt-1 text-[12px] leading-[1.4] text-muted-foreground" role="status">
              {statusSubline}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {usable && snapshot?.controlOwner === "owner" && !open ? (
          <>
            <ShellActionSurface
              variant="pill"
              className={COMPACT_BROWSER_ACTION_CLASS}
              contentClassName="gap-1.5 sm:gap-1.5"
              disabled={state.pending || Boolean(snapshot?.review) || Boolean(snapshot?.downloads?.length)}
              title={
                snapshot?.downloads?.length
                  ? "Save or close the pending download before handing control back to One."
                  : snapshot.goalCompleted
                    ? "Hand the browser back to One and continue in chat"
                    : "Hand control back to One"
              }
              onClick={() => {
                const handBack =
                  typeof controller.releaseControl === "function"
                    ? controller.releaseControl()
                    : controller.control("resume");
                void handBack
                  .then(() => {
                    if (snapshot.goalCompleted && typeof window !== "undefined") {
                      window.dispatchEvent(new CustomEvent("hussh:focus-chat-composer"));
                    }
                  })
                  .catch(() => {
                    morphyToast.error("Couldn’t confirm handing control back. Check the browser before continuing.");
                    void controller.refresh().catch(() => undefined);
                  });
              }}
            >
              {snapshot.goalCompleted ? "Give control to One" : "Resume agent"}
            </ShellActionSurface>
            <ShellActionSurface
              variant="pill"
              className={COMPACT_BROWSER_ACTION_CLASS}
              contentClassName="gap-1.5 sm:gap-1.5"
              disabled={state.pending}
              onClick={() => control("cancel")}
            >
              Close
            </ShellActionSurface>
          </>
        ) : agentStandby && !open ? (
          <>
            <ShellActionSurface
              variant="pill"
              className={COMPACT_BROWSER_ACTION_CLASS}
              contentClassName="gap-1.5 sm:gap-1.5"
              disabled={takeControlDisabled}
              onClick={() => control("takeover")}
            >
              Take control
            </ShellActionSurface>
            <ShellActionSurface
              variant="pill"
              className={COMPACT_BROWSER_ACTION_CLASS}
              contentClassName="gap-1.5 sm:gap-1.5"
              disabled={state.pending}
              onClick={() => control("cancel")}
            >
              Close
            </ShellActionSurface>
          </>
        ) : usable && !open ? (
          <ShellActionSurface
            variant="pill"
            className={COMPACT_BROWSER_ACTION_CLASS}
            contentClassName="gap-1.5 sm:gap-1.5"
            disabled={state.pending}
            onClick={() => control(canHaltInPlace ? "halt" : "cancel")}
          >
            Stop
          </ShellActionSurface>
        ) : null}
        {state.verified === false && !open ? (
          <ShellActionSurface variant="pill" className={COMPACT_BROWSER_ACTION_CLASS} contentClassName="gap-1.5 sm:gap-1.5" disabled={state.pending}
            onClick={() => { void controller.refresh().catch(() => morphyToast.error("Browser is unavailable. Try again in a moment.")); }}>
            Check again
          </ShellActionSurface>
        ) : !state.verified ? null : isTerminal && onLaunchBrowser ? (
          <>
            <ShellActionSurface
              variant="pill"
              data-testid="browser-launch-new"
              className={COMPACT_BROWSER_ACTION_CLASS}
              contentClassName="gap-1.5 sm:gap-1.5"
              disabled={state.pending}
              onClick={onLaunchBrowser}
            >
              {isTimedOut ? "Continue session" : "Launch browser"}
            </ShellActionSurface>
            {onDismiss && !snapshot?.loginCapture ? (
              <ShellActionSurface
                variant="pill"
                data-testid="browser-dismiss-terminal"
                className={COMPACT_BROWSER_ACTION_CLASS}
                contentClassName="gap-1.5 sm:gap-1.5"
                disabled={state.pending}
                onClick={onDismiss}
              >
                Dismiss
              </ShellActionSurface>
            ) : null}
          </>
        ) : isTimedOut ? (
          <ShellActionSurface
            variant="pill"
            data-testid="browser-continue-session"
            className={COMPACT_BROWSER_ACTION_CLASS}
            contentClassName="gap-1.5 sm:gap-1.5"
            disabled={state.pending}
            onClick={() => {
              void controller
                .refresh()
                .catch(() => morphyToast.error("Browser is unavailable. Try again in a moment."));
            }}
          >
            Continue session
          </ShellActionSurface>
        ) : (
          <ShellActionSurface variant="pill" className={COMPACT_BROWSER_ACTION_CLASS} contentClassName="gap-1.5 sm:gap-1.5" disabled={!canPreview}
            onClick={() => setOpen(true)} aria-expanded={open}>
            Open browser
          </ShellActionSurface>
        )}
        </div>
      </div>
      {!open ? loginCaptureNode : null}
      {!open && canPreview && snapshot && (snapshot.phase === "running" || snapshot.controlOwner === "owner" || agentStandby) ? (
        <InlineBrowserThumbnail
          controller={controller}
          snapshot={snapshot}
          interactiveReady={interactiveReady}
          onOpen={() => setOpen(true)}
        />
      ) : null}
      {usable && snapshot?.phase === "needs_owner" && snapshot.controlOwner !== "owner" && !agentStandby ? (
        <div
          data-testid="browser-protected-entry-card"
          className="flex flex-wrap items-center justify-between gap-2.5 border-t border-[color:var(--app-separator)]/65 pt-2.5 text-xs"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <Lock className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0">
              <p className="text-[12.5px] font-medium leading-tight text-foreground">
                {verifiedDomain ? `Waiting on ${verifiedDomain}` : "Sign in to continue"}
              </p>
              <p className="mt-0.5 text-[11.5px] leading-snug text-muted-foreground">
                One pauses while you sign in.
              </p>
            </div>
          </div>
          {canPreview && !snapshot.credentialRequest ? (
            <ShellActionSurface
              variant="pill"
              className={COMPACT_BROWSER_ACTION_CLASS}
              contentClassName="gap-1.5 sm:gap-1.5"
              disabled={state.pending}
              onClick={() => {
                setOpen(true);
                control("takeover");
              }}
            >
              Sign in
            </ShellActionSurface>
          ) : null}
          {snapshot.savedLoginsAvailable && snapshot.credentialRequest ? (
            <ComputerUseCredentials controller={controller} snapshot={snapshot} route={route} pending={state.pending} onTypeMyself={() => { setOpen(true); control("takeover"); }} />
          ) : null}
        </div>
      ) : null}
      {showCompletedInlineSummary && snapshot?.summary ? (
        <div
          data-testid="browser-task-summary"
          className="border-t border-[color:var(--app-separator)]/60 pt-2.5 text-[13px] leading-[1.5] text-foreground/88"
        >
          <AgentMarkdown text={snapshot.summary} className="text-[13px] leading-[1.5]" />
        </div>
      ) : null}
      {usable && snapshot?.downloads?.map(download => (
        <div key={download.id} className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 break-words text-xs">{download.name}</span>
          <ShellActionSurface variant="pill" className={COMPACT_BROWSER_ACTION_CLASS} contentClassName="gap-1.5 sm:gap-1.5" disabled={state.pending}
            onClick={() => saveDownloadById(download.id)}>Save to Files</ShellActionSurface>
        </div>
      ))}
      {usable && snapshot?.review && snapshot.review.purpose !== "credential_fill" ? (
        <div className="flex flex-wrap items-center gap-2">
          {!open ? (
            <ShellActionSurface variant="pill" className={COMPACT_BROWSER_ACTION_CLASS} contentClassName="gap-1.5 sm:gap-1.5" disabled={state.pending}
              onClick={() => setReviewId(snapshot.review?.id ?? null)}>Review request</ShellActionSurface>
          ) : null}
          <ComputerUseReview review={snapshot.review} pending={state.pending}
            open={reviewId === snapshot.review.id} onClose={() => setReviewId(null)} onConfirm={confirmReview} />
        </div>
      ) : null}
      {open && !overlayBrowser && !splitPaneHost ? (
        <aside className="flex min-h-0 flex-col gap-3" aria-label="Browser preview">
          {renderSplitPaneContent(false)}
        </aside>
      ) : null}
      {overlayBrowser ? (
        <Sheet open={open} onOpenChange={setOpen} modal>
          <SheetContent
            side="bottom"
            showCloseButton={false}
            dragDismiss={false}
            contentDragDismiss={false}
            onEscapeKeyDown={(event) => {
              if (document.documentElement.dataset.workspaceFullscreen === "true") {
                event.preventDefault();
                window.dispatchEvent(new CustomEvent("hussh:exit-workspace-fullscreen"));
              }
            }}
            className="flex h-[96dvh] max-h-[96dvh] flex-col gap-0 overflow-hidden p-0"
          >
            <SheetHeader className="sr-only">
              <SheetTitle>Browser</SheetTitle>
              <SheetDescription>{message}</SheetDescription>
            </SheetHeader>
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden pb-[env(safe-area-inset-bottom,0px)]">
              {renderSplitPaneContent(true)}
            </div>
          </SheetContent>
        </Sheet>
      ) : null}
    </section>
  );
}
