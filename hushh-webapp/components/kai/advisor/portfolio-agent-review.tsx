"use client";

import { useState } from "react";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import { PortfolioAnalysis } from "@/components/kai/views/portfolio-briefing";
import type { PortfolioReviewController } from "@/lib/finance-sharing/use-portfolio-review";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import type { KaiPreferences } from "@/lib/services/kai-profile-service";
import { PortfolioPersona } from "./portfolio-persona";
import styles from "./advisor-review.module.css";

export function PortfolioAgentReview({
  context,
  controller,
  onConnectAdvisor,
}: {
  context: FinanceShareContext;
  controller: PortfolioReviewController;
  onConnectAdvisor: () => void;
}) {
  const { state, input, review, refresh } = controller;
  const [recentPreferences, setRecentPreferences] = useState<{ digest: string; value: KaiPreferences } | null>(null);
  const preferences = recentPreferences && recentPreferences.digest === input?.digest
    ? recentPreferences.value
    : input?.preferences;
  const missing = input && [
    input.payload.horizon === null ? "withdrawal timing" : null,
    input.payload.loss_capacity === null ? "ability to absorb losses" : null,
  ].filter(Boolean).join(" and ");
  return (
    <section aria-label="Portfolio review" className="space-y-3">
      <h2 className="ui-text-section-label">Portfolio review</h2>
      <div className={styles.advisorRecommendationStack}>
        <SurfaceCard className={styles.recommendationReviewCard}>
          <SurfaceCardContent className={`${styles.reviewNextStep} space-y-1 px-4 py-3`}>
          {state.status === "unavailable" ? (
            <div className={styles.row}>
              <p role="status" className="ui-text-helper-text">The saved portfolio could not be read.</p>
              <button type="button" className={styles.quietAction} onClick={refresh}>Retry</button>
            </div>
          ) : review ? (
            <>
              <p className="ui-text-row-label-emphasized">{review.takeaway}</p>
              <details className="ui-text-row-description">
                <summary className="w-fit cursor-pointer">Why this matters</summary>
                <p>{review.reason}</p>
                {review.advisor_reason ? <p>{review.advisor_reason}</p> : null}
              </details>
            </>
          ) : state.status === "failed" ? (
            <div className={styles.row}>
              <p role="status" className="ui-text-helper-text">{state.error}</p>
              <button type="button" className={styles.quietAction} onClick={refresh}>Retry review</button>
            </div>
          ) : (
            <p role="status" className="ui-text-helper-text">
              {state.status === "reviewing" ? "Reviewing your saved portfolio…"
                : state.status === "unselected" ? "Select or save a portfolio to get a review."
                  : "Opening your saved review…"}
            </p>
          )}
          </SurfaceCardContent>
        </SurfaceCard>
      {review?.advisor_reason ? (
        <div className={styles.advisorRecommendation}>
          <p className={styles.advisorRecommendationLabel}>Advisor may help</p>
          <ShellActionSurface variant="pill" className={styles.advisorRecommendationAction} onClick={onConnectAdvisor} aria-haspopup="dialog">
            <span className={styles.advisorRecommendationPill}>Connect to advisor</span>
          </ShellActionSurface>
        </div>
      ) : null}
      </div>
      <PortfolioAnalysis model={input?.model} loading={state.status === "loading"} />
      {preferences || review ? (
        <SurfaceCard>
          <SurfaceCardContent className="space-y-2 px-4 py-2">
            {preferences ? (
              <PortfolioPersona context={context} preferences={preferences} onSaved={(value) => {
                if (input) setRecentPreferences({ digest: input.digest, value });
              }} />
            ) : null}
            {review ? (
              <div className={styles.row}>
                <h3 className="ui-text-section-label">Portfolio score</h3>
                {review.score !== null ? (
                  <p className="ui-text-row-description tabular-nums"><strong className="ui-text-row-label-emphasized">{review.score}</strong> / 100</p>
                ) : <p className="ui-text-helper-text">{missing ? `Add ${missing}` : "Unavailable"}</p>}
              </div>
            ) : null}
          </SurfaceCardContent>
        </SurfaceCard>
      ) : null}
    </section>
  );
}
