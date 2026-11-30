"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Globe, Lock } from "@/components/icons";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useIsMobile } from "@/hooks/use-mobile";
import { compactActivityLabel } from "@/lib/agent/compact-activity-receipt";
import { createComputerUseCanvas } from "@/lib/computer-use/preview-canvas";
import { morphyToast } from "@/lib/morphy-ux/morphy";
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

function InlineBrowserThumbnail({
  controller,
  snapshot,
  onOpen,
}: {
  controller: ComputerUseTaskController;
  snapshot: ComputerUseSnapshot;
  onOpen: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const activeStreaming =
    snapshot.phase === "running"
    && snapshot.controlOwner === "agent"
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
      className="group relative flex w-full min-w-0 items-center gap-3 overflow-hidden rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-separator)] bg-foreground/[0.025] p-2.5 text-left transition-colors hover:bg-foreground/[0.05]"
    >
      <div className="relative flex aspect-video w-28 shrink-0 items-center justify-center overflow-hidden rounded-md border border-[color:var(--app-separator)] bg-muted">
        <canvas
          ref={canvasRef}
          width={snapshot.viewport?.width ?? 1280}
          height={snapshot.viewport?.height ?? 720}
          className={`h-full w-full object-cover ${hasFrame ? "opacity-100" : "opacity-0"}`}
          aria-hidden
        />
        {!hasFrame ? (
          <Globe className="size-4 text-muted-foreground" aria-hidden />
        ) : null}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium text-foreground">
          {domain ? `https://${domain}` : "Live browser session"}
        </p>
        <p className="truncate text-xs text-muted-foreground">
          {snapshot.code === "BROWSER_AGENT_HALTED"
            ? "Paused on current page. Click to inspect, take control, or resume."
            : "Click to open live browser workspace."}
        </p>
      </div>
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
  const splitPaneHost = useWorkspaceSplitPaneHost();
  const [open, setOpen] = useState(false);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const cardRef = useRef<HTMLElement>(null);
  const lastOpenSignalRef = useRef(openReviewSignal);
  const openedTaskRef = useRef<string | null>(null);
  const autoOpenedRef = useRef(false);
  const taskIdentity = JSON.stringify([ownerId, podId, incarnation, taskId, environment]);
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
    const scheduleReconnectIfActive = (session: AbortController) => {
      if (disposed || session.signal.aborted || document.hidden) return;
      void controller
        .refresh()
        .catch(() => undefined)
        .finally(() => {
          if (disposed || session.signal.aborted || document.hidden) return;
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
    if (
      !state.verified
      || !snapshot
      || snapshot.phase !== "needs_owner"
      || snapshot.code === "BROWSER_AGENT_HALTED"
      || snapshot.review?.purpose === "model_process"
      || snapshot.credentialRequest
    ) {
      return;
    }
    const promptKey = `${taskIdentity}:${snapshot.controlEpoch}:${snapshot.review?.id ?? snapshot.code ?? "owner"}`;
    if (openedTaskRef.current === promptKey) return;
    openedTaskRef.current = promptKey;
    setOpen(true);
  }, [snapshot, state.verified, taskIdentity]);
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
  const usable = state.verified && snapshot?.capability === "ready" && !isComputerUseTerminal(snapshot.phase);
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
    if (!autoOpen || autoOpenedRef.current || !canPreview) return;
    autoOpenedRef.current = true;
    setOpen(true);
  }, [autoOpen, canPreview]);
  const verifiedDomain = extractVerifiedDomain(snapshot);
  const canHaltInPlace =
    usable
    && snapshot?.phase === "running"
    && snapshot.controlOwner === "agent"
    && !snapshot.credentialEntryActive
    && snapshot.code !== "BROWSER_WAITING_FOR_WORKER"
    && snapshot.review?.purpose !== "model_process";
  const headerTitle =
    snapshot?.phase === "running"
      ? "Browser · Working"
      : snapshot?.code === "BROWSER_AGENT_HALTED" || snapshot?.controlOwner === "owner"
        ? "Browser · Paused"
        : snapshot?.phase === "needs_owner"
          ? "Browser · Waiting for you"
          : "Browser";
  const message = !state.verified && !state.pending ? "Couldn’t reach the browser. Check again to reconnect."
    : snapshot?.credentialEntryActive ? "Signing in privately. AI screen viewing is paused."
    : snapshot?.code === "BROWSER_CREDENTIAL_SUBMITTED" ? "Sign-in submitted. Checking the website…"
    : snapshot?.code === "BROWSER_MODEL_RATE_LIMITED" ? "Your AI is busy. Try this task again later."
    : snapshot?.code === "BROWSER_WAITING_FOR_WORKER" ? "Waiting for current background work to finish…"
    : snapshot?.code === "BROWSER_DOWNLOAD_READY" ? "Download ready to save."
    : snapshot?.code === "BROWSER_AGENT_HALTED" ? "Agent stopped on this page. Resume, take over, or close."
    : snapshot?.controlOwner === "owner" ? "You’re in control. Agent paused."
    : snapshot ? PHASE_COPY[snapshot.phase] : "Checking browser availability…";

  const control = useCallback((action: "takeover" | "halt" | "resume" | "cancel"): void => {
    const labels = {
      takeover: ["Pausing the agent…", "You’re in control."],
      halt: ["Stopping the agent…", "Agent stopped on current page."],
      resume: ["Resuming the agent…", "Agent resumed."],
      cancel: ["Closing the browser session…", "Browser task closed."],
    } as const;
    const operation = controller.control(action);
    morphyToast.promise(operation, {
      loading: labels[action][0], success: labels[action][1],
      error: "Couldn’t confirm that change. Check the browser before continuing.",
    });
    void operation.catch(() => {
      void controller.refresh().catch(() => undefined);
    });
  }, [controller]);

  const saveDownloadById = useCallback((downloadId: string): void => {
    void controller.saveDownload(downloadId).then(
      (saved) => {
        morphyToast.info("Saved to Files.");
        onDownloadSaved?.(saved);
      },
      () => morphyToast.error("Couldn’t verify the save. Check Files before trying again."),
    );
  }, [controller, onDownloadSaved]);

  function confirmReview(id: string): void {
    const operation = controller.review(id);
    morphyToast.promise(operation, {
      loading: "Confirming your choice…", success: "Choice confirmed.",
      error: "This request couldn’t be confirmed. Review the current request and try again.",
    });
    void operation.then(() => setReviewId(null)).catch(() => undefined);
  }

  const controls = useMemo(() => (
    <div className="flex flex-wrap items-center gap-2" aria-busy={state.pending}>
      {!state.verified ? (
        <ShellActionSurface
          variant="pill"
          className="min-h-11"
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
          className="min-h-11"
          disabled={state.pending}
          onClick={onLaunchBrowser}
        >
          Launch browser
        </ShellActionSurface>
      ) : (
        <>
          {snapshot?.controlOwner === "owner" ? (
            <ShellActionSurface variant="pill" className="min-h-11" disabled={!usable || state.pending || Boolean(snapshot?.review) || snapshot.goalCompleted} onClick={() => control("resume")}>
              {snapshot.goalCompleted ? "Task finished" : "Resume agent"}
            </ShellActionSurface>
          ) : (
            <ShellActionSurface variant="pill" className="min-h-11" disabled={!usable || state.pending || Boolean(snapshot?.credentialEntryActive) || snapshot?.code === "BROWSER_WAITING_FOR_WORKER" || snapshot?.review?.purpose === "model_process"} onClick={() => control("takeover")}>
              Take control
            </ShellActionSurface>
          )}
          {canHaltInPlace ? (
            <ShellActionSurface variant="pill" className="min-h-11" disabled={state.pending} onClick={() => control("halt")}>
              Stop
            </ShellActionSurface>
          ) : (
            <ShellActionSurface variant="pill" className="min-h-11" disabled={!usable} onClick={() => control("cancel")}>
              {snapshot?.controlOwner === "owner" ? "Close" : "Stop"}
            </ShellActionSurface>
          )}
          {usable && snapshot?.controlOwner === "owner" && !snapshot.publicResearchOnly && snapshot.rememberedSessionsAvailable
            && snapshot.approvedOrigins?.length ? (
              <ComputerUseSessions key={snapshot.controlEpoch} controller={controller} snapshot={snapshot} pending={state.pending} />
            ) : null}
        </>
      )}
    </div>
  ), [canHaltInPlace, control, controller, isTerminal, onLaunchBrowser, snapshot, state.pending, state.verified, usable]);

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

  const renderSplitPaneContent = useCallback(
    (showMobileHeaderClose: boolean) => (
      <WorkspaceSplitPaneSurface
        controller={controller}
        snapshot={snapshot}
        verified={state.verified}
        canPreview={canPreview}
        statusMessage={message}
        controls={controls}
        onClose={() => setOpen(false)}
        onOpenReview={snapshot?.review && snapshot.review.purpose !== "credential_fill" ? () => setReviewId(snapshot.review?.id ?? null) : undefined}
        onSaveDownload={saveDownloadById}
        downloadPending={state.pending}
        loginCaptureBanner={loginCaptureNode}
        showMobileHeaderClose={showMobileHeaderClose}
      />
    ),
    [canPreview, controller, controls, loginCaptureNode, message, saveDownloadById, snapshot, state.pending, state.verified],
  );

  useEffect(() => {
    if (!splitPaneHost) return;
    if (open && !mobile) {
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
  }, [mobile, open, renderSplitPaneContent, splitPaneHost, taskId]);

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
        <span className="truncate font-medium text-foreground">
          {verifiedDomain ? `Browser · ${verifiedDomain}` : "Browser"}
        </span>
        <span className="truncate" role="status">{receiptText}</span>
      </section>
    );
  }

  return (
    <section ref={cardRef} className="w-full min-w-0 space-y-3 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-separator)] p-4" aria-label="Browser task">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">{headerTitle}</h3>
          {verifiedDomain ? (
            <p className="truncate font-mono text-xs text-muted-foreground">{verifiedDomain}</p>
          ) : null}
          <p className="text-sm text-muted-foreground" role="status">{message}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
        {usable && snapshot?.controlOwner === "owner" && !open ? (
          <>
            <ShellActionSurface
              variant="pill"
              className="min-h-11"
              disabled={state.pending || Boolean(snapshot?.review) || snapshot.goalCompleted}
              onClick={() => control("resume")}
            >
              {snapshot.goalCompleted ? "Task finished" : "Resume agent"}
            </ShellActionSurface>
            <ShellActionSurface
              variant="pill"
              className="min-h-11"
              disabled={state.pending}
              onClick={() => control("cancel")}
            >
              Close
            </ShellActionSurface>
          </>
        ) : usable && !open ? (
          <ShellActionSurface
            variant="pill"
            className="min-h-11"
            disabled={state.pending}
            onClick={() => control(canHaltInPlace ? "halt" : "cancel")}
          >
            Stop
          </ShellActionSurface>
        ) : null}
        {!state.verified && !open ? (
          <ShellActionSurface variant="pill" className="min-h-11" disabled={state.pending}
            onClick={() => { void controller.refresh().catch(() => morphyToast.error("Browser is unavailable. Try again in a moment.")); }}>
            Check again
          </ShellActionSurface>
        ) : !state.verified ? null : isTerminal && onLaunchBrowser ? (
          <>
            <ShellActionSurface
              variant="pill"
              data-testid="browser-launch-new"
              className="min-h-11"
              disabled={state.pending}
              onClick={onLaunchBrowser}
            >
              Launch browser
            </ShellActionSurface>
            {onDismiss && !snapshot?.loginCapture ? (
              <ShellActionSurface
                variant="pill"
                data-testid="browser-dismiss-terminal"
                className="min-h-11"
                disabled={state.pending}
                onClick={onDismiss}
              >
                Dismiss
              </ShellActionSurface>
            ) : null}
          </>
        ) : (
          <ShellActionSurface variant="pill" className="min-h-11" disabled={!canPreview}
            onClick={() => setOpen(true)} aria-expanded={open}>
            Open browser
          </ShellActionSurface>
        )}
        </div>
      </div>
      {!open ? loginCaptureNode : null}
      {!open && canPreview && snapshot && (snapshot.phase === "running" || snapshot.controlOwner === "owner") ? (
        <InlineBrowserThumbnail controller={controller} snapshot={snapshot} onOpen={() => setOpen(true)} />
      ) : null}
      {usable && snapshot?.phase === "needs_owner" && snapshot.controlOwner !== "owner" ? (
        <div
          data-testid="browser-protected-entry-card"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-separator)] bg-foreground/[0.03] px-3 py-2.5 text-sm"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <Lock className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0">
              <p className="font-medium text-foreground">
                {verifiedDomain ? `Waiting on ${verifiedDomain}` : "Protected sign-in or confirmation"}
              </p>
              <p className="text-xs text-muted-foreground">
                Model screen viewing stays off while you take control.
              </p>
            </div>
          </div>
          {canPreview && !snapshot.credentialRequest ? (
            <ShellActionSurface
              variant="pill"
              className="min-h-10"
              disabled={state.pending}
              onClick={() => {
                setOpen(true);
                control("takeover");
              }}
            >
              Sign in privately
            </ShellActionSurface>
          ) : null}
          {snapshot.savedLoginsAvailable && snapshot.credentialRequest ? (
            <ComputerUseCredentials controller={controller} snapshot={snapshot} route={route} pending={state.pending} onTypeMyself={() => { setOpen(true); control("takeover"); }} />
          ) : null}
        </div>
      ) : null}
      {state.verified && snapshot?.phase === "completed" && snapshot.summary ? (
        <p className="whitespace-pre-wrap break-words text-sm">{snapshot.summary}</p>
      ) : null}
      {usable && snapshot?.downloads?.map(download => (
        <div key={download.id} className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 break-words text-sm">{download.name}</span>
          <ShellActionSurface variant="pill" className="min-h-11" disabled={state.pending}
            onClick={() => saveDownloadById(download.id)}>Save to Files</ShellActionSurface>
        </div>
      ))}
      {usable && snapshot?.review && snapshot.review.purpose !== "credential_fill" ? (
        <div className="flex flex-wrap items-center gap-2">
          {!open ? (
            <ShellActionSurface variant="pill" className="min-h-11" disabled={state.pending}
              onClick={() => setReviewId(snapshot.review?.id ?? null)}>Review request</ShellActionSurface>
          ) : null}
          <ComputerUseReview review={snapshot.review} pending={state.pending}
            open={reviewId === snapshot.review.id} onClose={() => setReviewId(null)} onConfirm={confirmReview} />
        </div>
      ) : null}
      {open && !mobile && !splitPaneHost ? (
        <aside className="flex min-h-0 flex-col gap-3" aria-label="Browser preview">
          {renderSplitPaneContent(false)}
        </aside>
      ) : null}
      {mobile ? (
        <Sheet open={open} onOpenChange={setOpen} modal>
          <SheetContent side="bottom" dragDismiss={false} contentDragDismiss={false}
            className="flex max-h-[90dvh] flex-col gap-3 overflow-hidden p-4">
            <SheetHeader className="p-0 pr-10 text-left">
              <SheetTitle>Browser</SheetTitle>
              <SheetDescription>{message}</SheetDescription>
            </SheetHeader>
            <div className="min-h-0 flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom,0px)]">
              {renderSplitPaneContent(true)}
            </div>
          </SheetContent>
        </Sheet>
      ) : null}
    </section>
  );
}
