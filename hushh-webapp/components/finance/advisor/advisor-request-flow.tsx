"use client";

import { useState, useRef } from "react";
import { KaiControlSurface } from "@/components/app-ui/finance-control-surface";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { Textarea } from "@/components/ui/textarea";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { usePathname } from "next/navigation";
import {
  captureAdvisorSnapshot,
  snapshotInformation,
} from "@/lib/advisor-review/snapshot";
import {
  AdvisorReviewService,
  AdvisorReviewError,
  type PreparedAdvisorReview,
} from "@/lib/advisor-review/service";
import {
  advisorSnapshotSchema,
  type AdvisorCandidate,
  type AdvisorSnapshot,
} from "@/lib/advisor-review/contract";
import type { FinanceSource } from "@/lib/finance-sharing/contract";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import { AdvisorDiscovery } from "./advisor-discovery";
import type { AdvisorPersonaKind, AdvisorPortfolioSignals } from "@/lib/advisor-review/persona-ranking";
import { AdvisorSnapshotView } from "./advisor-snapshot";
import finance from "@/components/finance/shared/finance-workspace.module.css";
import styles from "./advisor-review.module.css";

export type AdvisorSnapshotSelection = {
  includeHoldings: boolean;
  includeCostBasis: boolean;
  includeAllocation: boolean;
  includeHistory: boolean;
};

/** Enforces the owner's selected snapshot sections before E2EE sealing and preview. */
export function applyAdvisorSnapshotSelection(
  snapshot: AdvisorSnapshot,
  selection: AdvisorSnapshotSelection,
): AdvisorSnapshot {
  const holdings = selection.includeHoldings
    ? snapshot.holdings.map((holding) =>
        selection.includeCostBasis ? holding : { ...holding, costBasis: null },
      )
    : [];
  const allocation = selection.includeAllocation ? snapshot.allocation : [];
  const history = selection.includeHistory ? snapshot.history : [];
  return advisorSnapshotSchema.parse({
    ...snapshot,
    holdings,
    allocation,
    history,
  });
}

export function AdvisorRequestFlow({
  context,
  source,
  persona = null,
  portfolioSignals,
  onClose,
  onSent,
}: {
  context: FinanceShareContext;
  source: FinanceSource;
  persona?: AdvisorPersonaKind | string | null;
  portfolioSignals?: AdvisorPortfolioSignals;
  onClose: () => void;
  onSent: (id: string) => void;
}) {
  const [advisor, setAdvisor] = useState<AdvisorCandidate | null>(null);
  const [snapshot, setSnapshot] = useState<AdvisorSnapshot | null>(null);
  const [introduction, setIntroduction] = useState("");
  const [includeHoldings, setIncludeHoldings] = useState(false);
  const [includeCostBasis, setIncludeCostBasis] = useState(false);
  const [includeAllocation, setIncludeAllocation] = useState(false);
  const [includeHistory, setIncludeHistory] = useState(false);
  const [approved, setApproved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const pending = useRef<PreparedAdvisorReview | null>(null);
  const pathname = usePathname();
  const effectiveSnapshot = snapshot
    ? applyAdvisorSnapshotSelection(snapshot, {
        includeHoldings,
        includeCostBasis,
        includeAllocation,
        includeHistory,
      })
    : null;
  const returnToDiscovery = () => {
    setAdvisor(null);
    setSnapshot(null);
    setError(null);
  };
  useBackLayer(pathname, advisor ? 2 : 1, () => {
    if (!lock.current) {
      if (advisor && !pending.current) returnToDiscovery();
      else onClose();
    }
    return true;
  });
  const choose = async (person: AdvisorCandidate) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      const value = await captureAdvisorSnapshot(context, source);
      if (context.isCurrent()) {
        setAdvisor(person);
        setSnapshot(value);
        setIncludeHoldings(false);
        setIncludeCostBasis(false);
        setIncludeAllocation(false);
        setIncludeHistory(false);
        setApproved(false);
      }
    } catch (e) {
      if (context.isCurrent())
        setError(
          e instanceof Error
            ? e.message
            : "The snapshot could not be prepared.",
        );
    } finally {
      lock.current = false;
      if (context.isCurrent()) setBusy(false);
    }
  };
  const send = async () => {
    if (lock.current || !advisor || !snapshot || !approved) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      if (!pending.current) {
        const current = await captureAdvisorSnapshot(context, source);
        if (
          JSON.stringify(snapshotInformation(current)) !==
          JSON.stringify(snapshotInformation(snapshot))
        )
          throw new Error(
            "Your Finance source or preferences changed. Go back and review a fresh snapshot.",
          );
        const redactedSnapshot = applyAdvisorSnapshotSelection(snapshot, {
          includeHoldings,
          includeCostBasis,
          includeAllocation,
          includeHistory,
        });
        pending.current = await AdvisorReviewService.prepare(
          context,
          advisor,
          redactedSnapshot,
          introduction.trim(),
        );
      }
      const result = await AdvisorReviewService.send(context, pending.current);
      if (context.isCurrent()) onSent(result.id);
    } catch (e) {
      if (context.isCurrent()) {
        if (
          e instanceof AdvisorReviewError &&
          e.status >= 400 &&
          e.status < 500 &&
          ![408, 429].includes(e.status)
        ) {
          pending.current = null;
          setApproved(false);
        }
        setError(
          e instanceof Error
            ? e.message
            : "The request was not confirmed. Retry to check the same request.",
        );
      }
    } finally {
      lock.current = false;
      if (context.isCurrent()) setBusy(false);
    }
  };
  return (
    <KaiControlSurface
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={advisor ? "Review request" : "Find an advisor"}
      description={advisor?.name}
      presentation="sheet"
      surfaceClassName={`${finance.detail} ${styles.handshakeSheet} ${styles.handshakeTabbedSheet}`}
      footer={advisor && snapshot ? (
        <div className={styles.handshakeFooter}>
          <ShellActionSurface variant="pill" disabled={busy || !!pending.current} onClick={returnToDiscovery}>
            Back
          </ShellActionSurface>
          <ShellActionSurface
            variant="pill"
            rippleEffect="fill"
            wrapperClassName={styles.handshakeForward}
            className={styles.handshakePrimary}
            disabled={busy || !approved}
            onClick={() => void send()}
          >
            {pending.current ? "Retry same request" : "Send request"}
          </ShellActionSurface>
        </div>
      ) : undefined}
    >
      <div
        className={`${styles.handshakeProgress} mb-4`}
        role="progressbar"
        aria-label="Advisor request progress"
        aria-valuemin={0}
        aria-valuemax={2}
        aria-valuenow={advisor ? 2 : 1}
        aria-valuetext={advisor ? "Step 2 of 2: Review request" : "Step 1 of 2: Choose an advisor"}
      >
        <span data-reached />
        <span data-reached={advisor ? true : undefined} />
      </div>
      {error ? (
        <p role="alert" className={styles.notice}>
          {error}
        </p>
      ) : null}
      {busy ? (
        <p role="status">
          {pending.current
            ? "Checking the same request…"
            : "Preparing secure access…"}
        </p>
      ) : null}
      {advisor && effectiveSnapshot ? (
        <div className={styles.stack}>
          <div className="space-y-2 rounded-xl border border-border/70 bg-foreground/[0.02] p-3 text-sm">
            <h3 className="ui-text-section-label">Before you share (nothing shared yet)</h3>
            <div className="space-y-1">
              <p className="font-medium text-foreground">What the advisor will see</p>
              <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                <li>Portfolio total, cash balance, investing preferences, and the sections checked below</li>
                <li>Read-only access for 7 days, revocable at any time</li>
                <li>Advisor fee confirmed in writing before any payment</li>
              </ul>
            </div>
            <div className="space-y-1 pt-1">
              <p className="font-medium text-foreground">What stays private (never shared)</p>
              <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                <li>Email, messages, personal files, or calendar</li>
                <li>Location history, Wallet cards, or brokerage credentials</li>
                <li>Trade execution authority</li>
              </ul>
            </div>
          </div>
          <fieldset className="space-y-1.5" disabled={busy || !!pending.current}>
            <legend className="ui-text-section-label mb-1">Optional sections to include</legend>
            <label className="flex min-h-10 cursor-pointer items-center gap-2.5 text-sm">
              <input
                type="checkbox"
                checked={includeHoldings}
                onChange={(e) => setIncludeHoldings(e.target.checked)}
              />
              <span>Itemized holdings</span>
            </label>
            <label className="flex min-h-10 cursor-pointer items-center gap-2.5 pl-6 text-sm">
              <input
                type="checkbox"
                checked={includeHoldings && includeCostBasis}
                onChange={(e) => {
                  const checked = e.target.checked;
                  if (checked && !includeHoldings) {
                    setIncludeHoldings(true);
                  }
                  setIncludeCostBasis(checked);
                }}
              />
              <span>
                Cost basis per holding
                {!includeHoldings ? (
                  <span className="ml-1.5 text-xs text-muted-foreground">
                    (includes holdings list)
                  </span>
                ) : null}
              </span>
            </label>
            <label className="flex min-h-10 cursor-pointer items-center gap-2.5 text-sm">
              <input
                type="checkbox"
                checked={includeAllocation}
                onChange={(e) => setIncludeAllocation(e.target.checked)}
              />
              <span>Sector &amp; asset allocation</span>
            </label>
            <label className="flex min-h-10 cursor-pointer items-center gap-2.5 text-sm">
              <input
                type="checkbox"
                checked={includeHistory}
                onChange={(e) => setIncludeHistory(e.target.checked)}
              />
              <span>Historical balance observations</span>
            </label>
          </fieldset>
          <details>
            <summary className="ui-text-button-label min-h-11 cursor-pointer py-3">Preview shared portfolio</summary>
            <AdvisorSnapshotView snapshot={effectiveSnapshot} />
          </details>
          <label className={styles.field}>
            Add a note (optional)
            <Textarea
              maxLength={600}
              value={introduction}
              onChange={(e) => setIntroduction(e.target.value)}
              disabled={busy || !!pending.current}
            />
          </label>
          <label className="flex min-h-11 cursor-pointer items-center gap-3">
            <input
              type="checkbox"
              checked={approved}
              onChange={(e) => setApproved(e.target.checked)}
              disabled={busy || !!pending.current}
            />
            <span>I agree to connect and share this 7-day read-only portfolio snapshot (revocable anytime; fee confirmed before payment).</span>
          </label>
        </div>
      ) : (
        <AdvisorDiscovery
          context={context}
          persona={persona}
          portfolioSignals={portfolioSignals}
          onChoose={(person) => void choose(person)}
        />
      )}
    </KaiControlSurface>
  );
}
