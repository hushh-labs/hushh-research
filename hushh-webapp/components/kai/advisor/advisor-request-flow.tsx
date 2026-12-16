"use client";

import { useState, useRef } from "react";
import { KaiControlSurface } from "@/components/app-ui/kai-control-surface";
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
import type {
  AdvisorCandidate,
  AdvisorSnapshot,
} from "@/lib/advisor-review/contract";
import type { FinanceSource } from "@/lib/finance-sharing/contract";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import { AdvisorDiscovery } from "./advisor-discovery";
import { AdvisorSnapshotView } from "./advisor-snapshot";
import finance from "@/components/kai/shared/finance-workspace.module.css";
import styles from "./advisor-review.module.css";

export function AdvisorRequestFlow({
  context,
  source,
  onClose,
  onSent,
}: {
  context: FinanceShareContext;
  source: FinanceSource;
  onClose: () => void;
  onSent: (id: string) => void;
}) {
  const [advisor, setAdvisor] = useState<AdvisorCandidate | null>(null);
  const [snapshot, setSnapshot] = useState<AdvisorSnapshot | null>(null);
  const [introduction, setIntroduction] = useState("");
  const [includeHoldings, setIncludeHoldings] = useState(true);
  const [includeAllocation, setIncludeAllocation] = useState(true);
  const [includePerformance, setIncludePerformance] = useState(true);
  const [hideExactDollars, setHideExactDollars] = useState(false);
  const [accessDuration, setAccessDuration] = useState<"session" | "7d" | "30d">("7d");
  const [approved, setApproved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const pending = useRef<PreparedAdvisorReview | null>(null);
  const pathname = usePathname();
  const durationLabel =
    accessDuration === "session"
      ? "one review session"
      : accessDuration === "30d"
        ? "30 days"
        : "7 days";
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
        const selectedScopes = [
          includeHoldings ? "holdings & cost basis" : null,
          includeAllocation ? "asset & sector allocation" : null,
          includePerformance ? "performance summary" : null,
          hideExactDollars ? "hide exact dollar amounts (weights only)" : null,
        ].filter(Boolean);
        const scopeSuffix = `[Requested scope: ${selectedScopes.join(", ") || "introductory review only"} · Access: ${durationLabel}, revocable anytime]`;
        const trimmedIntro = introduction.trim();
        const combinedIntro = trimmedIntro
          ? `${trimmedIntro}\n\n${scopeSuffix}`.slice(0, 600)
          : scopeSuffix.slice(0, 600);
        pending.current = await AdvisorReviewService.prepare(
          context,
          advisor,
          snapshot,
          combinedIntro,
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
      {advisor && snapshot ? (
        <div className={styles.stack}>
          <div className="space-y-2 rounded-xl border border-border/70 bg-foreground/[0.02] p-3 text-sm">
            <h3 className="ui-text-section-label">Consent scope (nothing shared yet)</h3>
            <div className="space-y-1">
              <p className="font-medium text-foreground">What the advisor will see</p>
              <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                <li>Your selected portfolio review fields and investing preferences</li>
                <li>Access bounded to {durationLabel}, revocable at any time</li>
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
            <legend className="ui-text-section-label mb-1">Choose fields to share</legend>
            <label className="flex min-h-10 cursor-pointer items-center gap-2.5 text-sm">
              <input
                type="checkbox"
                checked={includeHoldings}
                onChange={(e) => setIncludeHoldings(e.target.checked)}
              />
              <span>Holdings &amp; cost basis</span>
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
                checked={includePerformance}
                onChange={(e) => setIncludePerformance(e.target.checked)}
              />
              <span>Performance summary</span>
            </label>
            <label className="flex min-h-10 cursor-pointer items-center gap-2.5 text-sm">
              <input
                type="checkbox"
                checked={hideExactDollars}
                onChange={(e) => setHideExactDollars(e.target.checked)}
              />
              <span>Hide exact dollar amounts (share percentages only)</span>
            </label>
          </fieldset>
          <fieldset className="space-y-1.5" disabled={busy || !!pending.current}>
            <legend className="ui-text-section-label mb-1">Access duration</legend>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  { id: "session", label: "Single review session" },
                  { id: "7d", label: "7 days" },
                  { id: "30d", label: "30 days" },
                ] as const
              ).map((option) => (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={accessDuration === option.id}
                  onClick={() => setAccessDuration(option.id)}
                  className={`min-h-10 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
                    accessDuration === option.id
                      ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent)]/12 text-foreground"
                      : "border-border/80 bg-transparent text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </fieldset>
          <details>
            <summary className="ui-text-button-label min-h-11 cursor-pointer py-3">Preview shared portfolio</summary>
            <AdvisorSnapshotView snapshot={snapshot} />
          </details>
          <label className={styles.field}>
            Add a note (optional)
            <Textarea
              maxLength={480}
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
            <span>I agree to connect and share this scoped snapshot for {durationLabel} (revocable anytime; fee confirmed before payment).</span>
          </label>
        </div>
      ) : (
        <AdvisorDiscovery
          context={context}
          onChoose={(person) => void choose(person)}
        />
      )}
    </KaiControlSurface>
  );
}
