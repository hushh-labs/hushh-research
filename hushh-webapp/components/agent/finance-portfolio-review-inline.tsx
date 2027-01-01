"use client";

import { vaultUnlockPrompt } from "@/lib/vault/vault-copy";
import dynamic from "next/dynamic";
import { useEffect, useMemo, useState } from "react";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import { SurfaceCardContent } from "@/components/app-ui/surfaces";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { ChevronDown, Search } from "@/components/icons";
import { PortfolioAgentReview } from "@/components/finance/advisor/portfolio-agent-review";
import styles from "@/components/finance/advisor/advisor-review.module.css";
import type { DashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import { PortfolioAnalysis } from "@/components/finance/views/portfolio-briefing";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import type { AdvisorReview } from "@/lib/advisor-review/contract";
import { AdvisorReviewService } from "@/lib/advisor-review/service";
import type { FinanceSource } from "@/lib/finance-sharing/contract";
import { useFinanceShareContext } from "@/lib/finance-sharing/use-finance-share-context";
import { usePortfolioReview } from "@/lib/finance-sharing/use-portfolio-review";

const AdvisorRequestFlow = dynamic(() =>
  import("@/components/finance/advisor/advisor-request-flow").then(module => module.AdvisorRequestFlow),
);
const AdvisorWorkspace = dynamic(() =>
  import("@/components/finance/advisor/advisor-workspace").then(module => module.AdvisorWorkspace),
);

const requestPaymentLabel = (payment: NonNullable<AdvisorReview["payment"]>) =>
  payment.status === "paid" ? "Paid" : payment.status === "refunded" ? "Refunded" : "Partly refunded";

function requestPaymentSummary(row: AdvisorReview) {
  if (!row.payment) return "introduction and plan";
  const amount = `$${(row.payment.amountCents / 100).toFixed(2)}`;
  return row.payment.status === "paid" ? `plan paid ${amount}` : `plan ${requestPaymentLabel(row.payment).toLowerCase()}`;
}

type LocalAdvisorOverlay =
  | { kind: "request"; session: string }
  | { kind: "workspace"; id: string; session: string };

/**
 * Chat-local portfolio review and advisor-matching panel.
 * Keeps advisor overlay selection strictly in component state scoped to the
 * active vault session without reading or mutating `/` URL query parameters.
 */
export function FinancePortfolioReviewInline({
  source,
  model,
}: {
  source: FinanceSource;
  model: DashboardViewModel;
}) {
  const { capture, ready, session } = useFinanceShareContext();
  const [refreshTick, setRefreshTick] = useState(0);
  const [overlay, setOverlay] = useState<LocalAdvisorOverlay | null>(null);
  const { context, workspaceKey } = useMemo(
    () => ({
      context: ready ? capture() : null,
      workspaceKey: `${session}`,
    }),
    [capture, ready, session],
  );
  const activeOverlay = context && overlay?.session === workspaceKey ? overlay : null;
  const [historyState, setHistoryState] = useState<{
    context: typeof context;
    items: AdvisorReview[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const portfolioReview = usePortfolioReview(context, source);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (!document.hidden) {
        setRefreshTick((tick) => tick + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  const activeOverlayKey = activeOverlay
    ? activeOverlay.kind === "workspace"
      ? `workspace:${activeOverlay.id}`
      : "request"
    : "none";

  useEffect(() => {
    if (!context) return;
    let disposed = false;
    void AdvisorReviewService.history(context)
      .then((result) => {
        if (!disposed && context.isCurrent()) {
          setHistoryState({ context, items: result.items });
          setError(null);
        }
      })
      .catch((cause) => {
        if (!disposed && context.isCurrent()) {
          setError(cause instanceof Error ? cause.message : "Requests could not be checked.");
        }
      });
    return () => {
      disposed = true;
    };
  }, [context, activeOverlayKey, refreshTick]);

  const items =
    historyState?.context === context
      ? historyState.items.filter((row) => row.direction === "outgoing")
      : [];

  const openRequestFlow = () => {
    if (!context) return;
    setOverlay({ kind: "request", session: workspaceKey });
  };

  const openWorkspace = (id: string) => {
    if (!context) return;
    setOverlay({ kind: "workspace", id, session: workspaceKey });
  };

  const closeOverlay = () => {
    setOverlay(null);
  };

  const requestStatus = !context ? (
    <p className="ui-text-row-description" role="status">{vaultUnlockPrompt("to manage advisor requests.")}</p>
  ) : error ? (
    <p className="ui-text-row-description" role="alert">{error}</p>
  ) : !items.length ? (
    <p className="ui-text-row-description">
      {historyState?.context === context ? "No advisor requests yet." : "Checking requests"}
    </p>
  ) : null;

  return (
    <section className={styles.stack} aria-label="In-chat portfolio review">
      {context ? (
        <PortfolioAgentReview
          key={`review:${workspaceKey}`}
          context={context}
          initialModel={model}
          controller={portfolioReview}
          onConnectAdvisor={openRequestFlow}
        />
      ) : (
        <>
          <div className={ONE_CHAT_MUSE_CARD_CLASSNAME}>
            <SurfaceCardContent className="p-4">
              <h2 className="ui-text-section-label">Portfolio review</h2>
              <p className="ui-text-helper-text">{vaultUnlockPrompt("to view your portfolio review.")}</p>
            </SurfaceCardContent>
          </div>
          <PortfolioAnalysis />
        </>
      )}

      <div role="region" aria-label="Talk to an advisor" className={ONE_CHAT_MUSE_CARD_CLASSNAME}>
        <SurfaceCardContent className="px-4 py-1.5">
          <Collapsible>
            <div className="flex flex-wrap items-center justify-between gap-x-2">
              <CollapsibleTrigger className="group inline-flex min-h-11 items-center gap-1.5 ui-text-section-label">
                Advisor requests{items.length ? ` · ${items.length}` : ""}
                <ChevronDown aria-hidden className="size-3 transition-transform group-data-[state=open]:rotate-180" />
              </CollapsibleTrigger>
              <ShellActionSurface
                variant="pill"
                className="min-h-11 ui-text-compact-button-label"
                disabled={!context}
                onClick={openRequestFlow}
              >
                <Search aria-hidden="true" className="size-3.5" />
                Find an advisor
              </ShellActionSurface>
            </div>
            <CollapsibleContent className="pb-2">
              {requestStatus}
              {items.length ? (
                <SettingsGroup
                  embedded
                  separatorInset
                  shellClassName="bg-[color:var(--app-card-surface-compact)] shadow-none"
                >
                  {items.map((row) => (
                    <SettingsRow
                      key={row.id}
                      title={row.advisorName}
                      leading={<ConnectionPersonAvatar label={row.advisorName} size="compact" />}
                      description={
                        row.status === "accepted"
                          ? `Connected · ${requestPaymentSummary(row)}`
                          : <span className="capitalize">{row.status}</span>
                      }
                      trailing={
                        row.payment ? <Badge variant="secondary">{requestPaymentLabel(row.payment)}</Badge> : undefined
                      }
                      chevron

                      ariaLabel={`Open request with ${row.advisorName}`}
                      describeContent
                      onClick={() => openWorkspace(row.id)}
                    />
                  ))}
                </SettingsGroup>
              ) : null}
            </CollapsibleContent>
          </Collapsible>
        </SurfaceCardContent>
      </div>

      {context && activeOverlay?.kind === "request" ? (
        <AdvisorRequestFlow
          key={`request:${workspaceKey}`}
          context={context}
          source={source}
          onClose={closeOverlay}
          onSent={(id) => openWorkspace(id)}
        />
      ) : null}

      {context && activeOverlay?.kind === "workspace" ? (
        <AdvisorWorkspace
          key={`${activeOverlay.id}:${workspaceKey}`}
          id={activeOverlay.id}
          context={context}
          onClose={closeOverlay}
        />
      ) : null}
    </section>
  );
}
