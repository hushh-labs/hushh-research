"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import { SurfaceCardContent, SurfaceInset } from "@/components/app-ui/surfaces";
import { CardTitle, MediumRowLabel, RowDescription } from "@/components/app-ui/typography";
import { ChevronDown } from "@/components/icons";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";
import { AnalysisSummaryView } from "@/components/finance/views/analysis-summary-view";
import { HistoryDebateReplay } from "@/components/finance/views/history-debate-replay";
import { HistoryDetailView } from "@/components/finance/views/history-detail-view";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useAuth } from "@/hooks/use-auth";
import { formatNativeCurrency } from "@/lib/finance/market-value-format";
import { prepareStockDebate } from "@/lib/finance/prepare-stock-debate";
import { useStockPreview } from "@/lib/finance/use-stock-preview";
import { Button } from "@hushh/morphy/ui/button";
import type { KaiStockPreviewResponse } from "@/lib/services/api-service";
import { DebateRunManagerService, type DebateRunTask } from "@/lib/services/debate-run-manager";
import { useVault } from "@/lib/vault/vault-context";
import { useLocalOnboardingActionHandler } from "@/lib/agent/local-onboarding-actions";
import { usePublishVoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";

const RESEARCH_STEPS: Record<string, string> = {
  start: "Starting research",
  round_start: "Research round underway",
  debate_round: "Debate round underway",
  agent_start: "A research specialist is working",
  agent_complete: "A research specialist finished.",
  insight_extracted: "Reviewing research findings",
};

function AnalysisDetailSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Collapsible className="rounded-xl bg-card">
      <CollapsibleTrigger className="group flex min-h-12 w-full items-center justify-between gap-3 rounded-[inherit] px-4 text-left text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        {title}
        <ChevronDown aria-hidden="true" className="size-4 shrink-0 group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="px-4 pb-4">{children}</CollapsibleContent>
    </Collapsible>
  );
}

function FinanceDebateResult({
  runId, userId, vaultOwnerToken, vaultKey, onFollowUpPrompt,
}: {
  runId: string;
  userId: string;
  vaultOwnerToken: string;
  vaultKey: string;
  onFollowUpPrompt?: (prompt: string) => void;
}) {
  const [task, setTask] = useState<DebateRunTask | null>(null);
  const [progress, setProgress] = useState("Starting research");
  const [detailOpen, setDetailOpen] = useState(false);
  const openAnalysisRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const unsubscribeState = DebateRunManagerService.subscribe(state => {
      setTask(state.tasks.find(item => item.runId === runId && item.userId === userId) ?? null);
    });
    const unsubscribeEvents = DebateRunManagerService.subscribeRunEvents(runId, envelope => {
      const label = RESEARCH_STEPS[envelope.event];
      if (typeof label === "string") setProgress(label);
    });
    return () => { unsubscribeState(); unsubscribeEvents(); };
  }, [runId, userId]);

  if (!task) return <p role="status">Loading debate</p>;
  if (task.status === "running") {
    return (
      <div className="space-y-2">
        <p role="status">
          {task.streamState === "paused" ? "Live updates paused."
            : task.streamState === "reconnecting" ? "Reconnecting to this debate" : progress}
        </p>
        {task.streamState === "paused" ? (
          <Button size="sm" onClick={() => void DebateRunManagerService.reconnectRun({
            runId, userId, vaultOwnerToken, vaultKey,
          })}>Reconnect</Button>
        ) : null}
      </div>
    );
  }
  if (task.status !== "completed") {
    return <p role="status">{task.status === "canceled" ? "Debate cancelled." : "Debate could not finish."}</p>;
  }

  const result = DebateRunManagerService.getResultForRun(runId, userId);
  return (
    <div className="space-y-2">
      {result ? (
        <>
          <AnalysisSummaryView entry={result} compact embedded showHeader={false} userId={userId} />
          <div className="flex flex-wrap items-center gap-2">
            <Button ref={openAnalysisRef} type="button" size="sm" aria-haspopup="dialog" onClick={() => setDetailOpen(true)}>
              Open analysis
            </Button>
            {onFollowUpPrompt ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="muted"
                  onClick={() => onFollowUpPrompt(`What is the latest news moving ${result.ticker}?`)}
                >
                  Latest news
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="muted"
                  onClick={() => onFollowUpPrompt(`How does ${result.ticker} fit into my current portfolio allocation and risk?`)}
                >
                  Portfolio fit
                </Button>
              </>
            ) : null}
          </div>
          <AdaptiveDetailSurface
            open={detailOpen}
            onOpenChange={setDetailOpen}
            onCloseAutoFocus={event => {
              event.preventDefault();
              openAnalysisRef.current?.focus();
            }}
            title={`${result.ticker} analysis`}
            mobilePresentation="sheet"
            surfaceClassName={financeStyles.detail}
          >
            {detailOpen ? (
              <div className="min-w-0 space-y-4">
                <AnalysisSummaryView entry={result} embedded showHeader={false} userId={userId} />
                <AnalysisDetailSection title="Full research breakdown">
                  <HistoryDebateReplay entry={result} />
                </AnalysisDetailSection>
                <AnalysisDetailSection title="Detailed record and sources">
                  <HistoryDetailView entry={result} embedded showHeader={false} userId={userId} />
                </AnalysisDetailSection>
              </div>
            ) : null}
          </AdaptiveDetailSurface>
        </>
      ) : (
        <p role="status" className="ui-text-row-description">Analysis details are unavailable.</p>
      )}
      {task.persistenceState === "saved" ? <p className="ui-text-row-description text-muted-foreground">Saved to Finance history.</p> : null}
      {task.persistenceState === "pending" ? <p role="status" className="ui-text-row-description text-muted-foreground">Saving to Finance history</p> : null}
      {task.persistenceState === "failed" ? (
        <div className="space-y-2">
          <p role="status">The result is ready. It could not be saved to Finance history.</p>
          <Button size="sm" onClick={() => void DebateRunManagerService.retryTaskPersistence(
            runId, { userId, vaultKey },
          )}>
            Retry saving
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function FinanceStockReview({ preview }: { preview: KaiStockPreviewResponse }) {
  const quote = preview.quote;
  const company = quote?.company_name?.trim();
  const source = preview.pick_sources?.find(item => item.id === preview.active_pick_source)?.label ||
    preview.list_match?.label;
  const hasPrice = quote?.price != null && quote.price > 0;
  const changePct = typeof quote?.change_pct === "number" && Number.isFinite(quote.change_pct) ? quote.change_pct : null;
  const tier = preview.list_match?.in_list && preview.list_match.tier ? preview.list_match.tier.trim().toUpperCase() : null;
  return (
    <SurfaceInset className="space-y-2 px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {company && company !== preview.symbol ? <MediumRowLabel as="p">{company}</MediumRowLabel> : <span />}
        {tier ? (
          <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary">
            Quality tier · {tier}
          </span>
        ) : null}
      </div>
      <dl className="grid grid-cols-2 gap-3">
        <div className="min-w-0">
          <RowDescription as="dt">Research source</RowDescription>
          <MediumRowLabel as="dd" className="break-words">{source || "Unavailable"}</MediumRowLabel>
        </div>
        <div className="min-w-0 text-right">
          <RowDescription as="dt">{hasPrice ? "Market quote" : "Market status"}</RowDescription>
          <MediumRowLabel as="dd" className="tabular-nums">
            {hasPrice ? formatNativeCurrency(quote.price!, quote.currency ?? "USD") : "Quote pending"}
            {changePct !== null ? (
              <span className={changePct >= 0 ? "ml-1.5 text-xs text-emerald-600 dark:text-emerald-400" : "ml-1.5 text-xs text-rose-600 dark:text-rose-400"}>
                {changePct >= 0 ? "+" : ""}{changePct.toFixed(2)}%
              </span>
            ) : null}
          </MediumRowLabel>
        </div>
      </dl>
    </SurfaceInset>
  );
}

export function FinanceStockPreviewCard({ ticker, allowStart = false, defaultOpen = false, onConfirm, onFollowUpPrompt }: {
  ticker: string;
  allowStart?: boolean;
  defaultOpen?: boolean;
  onConfirm?: (confirmation: string) => Promise<void>;
  onFollowUpPrompt?: (prompt: string) => void;
}) {
  const { userId } = useAuth();
  const { isVaultUnlocked, vaultOwnerToken, vaultKey } = useVault();
  const [manualToggle, setManualToggle] = useState<{ ticker: string; open: boolean } | null>(null);
  const open = manualToggle?.ticker === ticker ? manualToggle.open : Boolean(defaultOpen && allowStart);
  const [run, setRun] = useState<{ runId: string; userId: string; ticker: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [startAttempted, setStartAttempted] = useState(false);
  const [resumeOffered, setResumeOffered] = useState(false);
  const [notice, setNotice] = useState("");
  const operation = useRef<AbortController | null>(null);
  const pendingConfirmation = useRef<string | null>(null);
  const ownerToken = isVaultUnlocked && vaultKey ? vaultOwnerToken : null;
  const currentRun = run?.userId === userId && run.ticker === ticker ? run : null;
  const { preview, loading, error } = useStockPreview({
    userId,
    vaultOwnerToken: ownerToken,
    ticker: allowStart && open && !currentRun ? ticker : "",
    pickSource: "default",
  });
  const canConfirm = Boolean(allowStart && open && userId && ownerToken && vaultKey &&
    !currentRun && !pending && !startAttempted && preview?.symbol === ticker);
  const actionMetadata = useMemo(() => canConfirm ? {
    actions: [{ id: "analysis.confirm_preview", actionId: "analysis.confirm_preview", label: "Start analysis debate" }],
    controls: [{ id: "analysis_start_preview", actionId: "analysis.confirm_preview", label: "Start analysis debate", role: "button" }],
  } : null, [canConfirm]);
  usePublishVoiceSurfaceMetadata(actionMetadata, { role: "chrome" });
  useLocalOnboardingActionHandler("analysis.confirm_preview", async (_slots, context) => {
    if (!canConfirm || context?.signal?.aborted || !pendingConfirmation.current ||
        context?.humanConfirmationToken !== pendingConfirmation.current)
      return { status: "blocked", summary: "Confirm the current preview first." };
    pendingConfirmation.current = null;
    const started = await operate("start");
    return started ? { status: "succeeded", summary: "Analysis started." }
      : { status: "blocked", summary: "Analysis did not start. Check the card for details." };
  }, { enabled: canConfirm });

  useLayoutEffect(() => {
    setPending(false);
    setNotice("");
    return () => {
      operation.current?.abort();
      operation.current = null;
      pendingConfirmation.current = null;
    };
  }, [ticker, userId, ownerToken, vaultKey]);

  async function operate(mode: "start" | "resume") {
    if (!allowStart || !userId || !ownerToken || !vaultKey || operation.current || currentRun) return false;
    if (mode === "start" && (!allowStart || !open || startAttempted || preview?.symbol !== ticker)) return false;
    const controller = new AbortController();
    operation.current = controller;
    setPending(true);
    setNotice("");
    const credentials = { userId, vaultOwnerToken: ownerToken, vaultKey };
    const bindRun = (task: DebateRunTask) => {
      if (!controller.signal.aborted && task.userId === userId && task.ticker === ticker) {
        setRun({ runId: task.runId, userId, ticker });
      }
    };
    try {
      if (mode === "resume") {
        const existing = await DebateRunManagerService.resumeActiveRun({
          ...credentials, expectedTicker: ticker, signal: controller.signal, onRunFound: bindRun,
        });
        if (!controller.signal.aborted && !existing) setNotice(`No active ${ticker} debate.`);
        return Boolean(existing);
      }
      setStartAttempted(true);
      const pickSource = preview?.active_pick_source || "default";
      const { context, effectiveRiskProfile } = await prepareStockDebate(credentials);
      if (controller.signal.aborted) return false;
      const result = await DebateRunManagerService.ensureRun({
        ...credentials, ticker, pickSource, riskProfile: effectiveRiskProfile, userContext: context,
      });
      if (controller.signal.aborted) return false;
      if (result.kind === "blocked") {
        setResumeOffered(true);
        setNotice("A debate is already running. Choose Resume debate to check.");
        return false;
      }
      bindRun(result.task);
      return true;
    } catch {
      if (!controller.signal.aborted) {
        if (mode === "start") setResumeOffered(true);
        setNotice(
          mode === "start" ? "Could not confirm the start. Check for an active debate before trying again."
            : "Could not check for an active debate.",
        );
      }
      return false;
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setPending(false);
      }
    }
  }

  if (!allowStart && !currentRun) {
    return (
      <p className={`${ONE_CHAT_MUSE_CARD_CLASSNAME} p-3 text-sm`}>
        {ticker} stock analysis preview
      </p>
    );
  }

  return (
    <div className={ONE_CHAT_MUSE_CARD_CLASSNAME}>
      <details
        className="group"
        open={open}
        onToggle={(event) => {
          const nextOpen = event.currentTarget.open;
          if (nextOpen !== open) {
            setManualToggle({ ticker, open: nextOpen });
          }
        }}
      >
        <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 px-[var(--surface-card-content-px)] py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          <CardTitle as="span">{ticker} stock analysis</CardTitle>
          <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-muted-foreground group-open:rotate-180" />
        </summary>
        {open ? (
          <SurfaceCardContent className="space-y-3">
            {!userId || !ownerToken || !vaultKey ? (
              <p className="text-sm text-muted-foreground">Sign in and unlock your vault to view the analysis.</p>
            ) : currentRun ? (
              <FinanceDebateResult key={currentRun.runId} runId={currentRun.runId} userId={userId}
                vaultOwnerToken={ownerToken} vaultKey={vaultKey} onFollowUpPrompt={onFollowUpPrompt} />
            ) : (
              <>
                {loading ? <p role="status" className="ui-text-row-description">Loading stock preview</p> : null}
                {error ? <p role="status" className="ui-text-row-description">Could not load the preview. Close and reopen to retry.</p> : null}
                {preview ? <FinanceStockReview preview={preview} /> : null}
                <div className="flex flex-wrap items-center gap-2">
                  {!startAttempted ? (
                    <Button type="button" size="sm" data-voice-control-id="analysis_start_preview" disabled={!canConfirm || !onConfirm}
                      onClick={() => {
                        const confirmation = crypto.randomUUID();
                        pendingConfirmation.current = confirmation;
                        void onConfirm?.(confirmation).finally(() => {
                          if (pendingConfirmation.current === confirmation) pendingConfirmation.current = null;
                        });
                      }}>Start debate</Button>
                  ) : null}
                  {resumeOffered ? (
                    <Button type="button" size="sm" variant="plain"
                      disabled={pending} onClick={() => void operate("resume")}>
                      Resume debate
                    </Button>
                  ) : null}
                </div>
                {pending || notice ? <RowDescription as="p" role="status">{pending ? "Connecting to Finance" : notice}</RowDescription> : null}
              </>
            )}
          </SurfaceCardContent>
        ) : null}
      </details>
    </div>
  );
}
