"use client";

import Link from "next/link";
import { memo } from "react";

import { AlertCircle, ChevronRight } from "@/components/icons";
import {
  formatAllowanceResetDate,
  formatApproxTokensRemaining,
  useOneUsageAllowance,
  type OneUsageAllowanceSnapshot,
} from "@/lib/agent/use-one-usage-allowance";
import { ROUTES } from "@/lib/navigation/routes";
import { cn } from "@/lib/utils";

export const DEFAULT_HIGH_DEMAND_MESSAGE =
  "One is experiencing high demand right now. Try again shortly, or connect your own AI key to continue uninterrupted.";

/** Calm, Light/Dark responsive banner for `ONE_HIGH_DEMAND` spillover pauses. */
export const OneHighDemandBanner = memo(function OneHighDemandBanner({
  message,
  upgradeHref = ROUTES.PROFILE_PREFERENCES_GEMINI,
  onNavigate,
  compact = false,
  className,
}: {
  message?: string | null;
  upgradeHref?: string;
  onNavigate?: () => void;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div
      role="status"
      data-testid="one-high-demand-banner"
      data-error-code="ONE_HIGH_DEMAND"
      className={cn(
        "rounded-[12px] border border-amber-500/25 bg-amber-500/[0.08] text-foreground dark:border-amber-400/25 dark:bg-amber-400/[0.09]",
        compact ? "px-2.5 py-2" : "px-3.5 py-2.5",
        className,
      )}
    >
      <div className="flex items-start gap-2">
        <AlertCircle
          aria-hidden="true"
          className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
        />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-[12px] font-medium leading-[1.35] text-foreground">
            High demand right now
          </p>
          <p className="text-[11.5px] leading-[1.4] text-muted-foreground">
            {message || DEFAULT_HIGH_DEMAND_MESSAGE}
          </p>
          <Link
            href={upgradeHref}
            onClick={onNavigate}
            className="inline-flex min-h-7 items-center gap-0.5 text-[11.5px] font-medium text-[color:var(--app-accent-deep)] transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-[color:var(--app-accent-bright)]"
          >
            Connect your own AI key
            <ChevronRight className="size-3" aria-hidden="true" />
          </Link>
        </div>
      </div>
    </div>
  );
});

/**
 * Single unified monthly allowance meter inside the mascot-clicked One pane.
 *
 * Covers both text chat and Live Voice together in ONE transparent percentage
 * bar so the person always knows how much monthly allowance remains, when it
 * resets, whether Live Voice is draining it quickly, and how to connect their
 * own AI key when exhausted or during high demand.
 */
export const OneUsageAllowanceMeter = memo(function OneUsageAllowanceMeter({
  open,
  onNavigate,
  snapshot: injectedSnapshot,
}: {
  open: boolean;
  onNavigate?: () => void;
  /** Optional override for deterministic rendering and tests. */
  snapshot?: OneUsageAllowanceSnapshot | null;
}) {
  const { snapshot: liveSnapshot } = useOneUsageAllowance(
    open && injectedSnapshot === undefined,
  );
  const snapshot = injectedSnapshot !== undefined ? injectedSnapshot : liveSnapshot;

  // Honest by construction: render nothing until a real allowance snapshot exists.
  if (!snapshot) return null;

  const isOwnKey = snapshot.allowanceStatus === "own_key";
  const pct = Math.min(100, Math.max(0, snapshot.remainingPct));
  const pctDisplay = Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
  const ratio = Math.min(1, Math.max(0, pct / 100));
  const resetLabel = formatAllowanceResetDate(snapshot.resetAt);
  const tokensLabel = formatApproxTokensRemaining(snapshot.tokensRemainingApprox);
  const isExhausted = snapshot.exhausted || (!isOwnKey && pct <= 0);
  const isLow = !isOwnKey && !isExhausted && (pct <= 20 || snapshot.rapidVoiceDrain);

  const breakdownTooltip =
    snapshot.breakdown && !isOwnKey
      ? `Text ${snapshot.breakdown.textPctOfAllowance}% · Live Voice ${snapshot.breakdown.voicePctOfAllowance}% (${snapshot.breakdown.voiceMinutesUsed} min)`
      : undefined;

  const barToneClass = isOwnKey
    ? "bg-emerald-500 dark:bg-emerald-400"
    : isExhausted
      ? "bg-rose-500/80 dark:bg-rose-400/80"
      : isLow
        ? "bg-amber-500 dark:bg-amber-400"
        : "bg-[color:var(--app-accent)]";

  return (
    <section
      aria-label="Monthly One allowance"
      data-testid="one-usage-allowance-meter"
      data-allowance-status={snapshot.allowanceStatus}
      className="flex flex-col gap-2 rounded-[14px] border border-[color:var(--app-separator)]/80 bg-[color:var(--app-card-surface-default-solid)] px-3.5 py-2.5 dark:border-white/[0.09] dark:bg-white/[0.03]"
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[12px] font-medium text-foreground">
          {isOwnKey ? "Your own AI key" : "Monthly allowance"}
        </span>
        <span
          data-testid="one-usage-remaining-label"
          title={breakdownTooltip}
          className={cn(
            "text-[12px] font-semibold tabular-nums",
            isOwnKey
              ? "text-emerald-700 dark:text-emerald-300"
              : isExhausted
                ? "text-rose-600 dark:text-rose-400"
                : isLow
                  ? "text-amber-700 dark:text-amber-300"
                  : "text-foreground",
          )}
        >
          {isOwnKey ? "Connected" : `${pctDisplay} remaining`}
        </span>
      </div>

      {!isOwnKey ? (
        <div
          role="progressbar"
          aria-label="Monthly allowance remaining"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(pct)}
          aria-valuetext={`${pctDisplay} remaining${resetLabel ? `, ${resetLabel}` : ""}`}
          title={breakdownTooltip}
          className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08] dark:bg-white/[0.11]"
        >
          <div
            data-testid="one-usage-progress-fill"
            className={cn(
              "h-full w-full origin-left rounded-full transition-transform duration-300 ease-out motion-reduce:transition-none",
              barToneClass,
            )}
            style={{ transform: `scaleX(${ratio})` }}
          />
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px] leading-[1.35] text-muted-foreground">
        <span title={breakdownTooltip}>
          {isOwnKey
            ? "Text and Live Voice bill directly to your connected provider."
            : isExhausted
              ? "Text and Live Voice monthly allowance used"
              : tokensLabel
                ? `Text & Live Voice · ${tokensLabel}`
                : "Covers text chat and Live Voice"}
        </span>
        {!isOwnKey && resetLabel ? (
          <span
            data-testid="one-usage-reset-date"
            className="shrink-0 whitespace-nowrap tabular-nums"
          >
            {resetLabel}
          </span>
        ) : null}
      </div>

      {snapshot.rapidVoiceDrain && !isExhausted && !isOwnKey ? (
        <p
          role="status"
          data-testid="one-rapid-voice-drain-notice"
          className="rounded-[10px] border border-amber-500/20 bg-amber-500/[0.08] px-2.5 py-1.5 text-[11.5px] leading-[1.35] text-amber-900 dark:border-amber-400/20 dark:bg-amber-400/[0.10] dark:text-amber-200"
        >
          {snapshot.rapidVoiceDrainMessage ||
            "Live Voice is using your monthly allowance quickly. Switch to text anytime to stretch it further."}
        </p>
      ) : null}

      {snapshot.highDemandActive && !isOwnKey ? (
        <OneHighDemandBanner
          compact
          message={snapshot.highDemandMessage}
          upgradeHref={snapshot.upgradeHref}
          onNavigate={onNavigate}
        />
      ) : null}

      {isExhausted && !snapshot.highDemandActive ? (
        <div
          data-testid="one-usage-exhausted-cta"
          className="flex items-center justify-between gap-2 rounded-[10px] bg-foreground/[0.04] px-2.5 py-1.5 dark:bg-white/[0.06]"
        >
          <span className="text-[11.5px] text-muted-foreground">
            Keep going without waiting
          </span>
          <Link
            href={snapshot.upgradeHref}
            onClick={onNavigate}
            className="inline-flex min-h-7 shrink-0 items-center gap-0.5 text-[11.5px] font-semibold text-[color:var(--app-accent-deep)] transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-[color:var(--app-accent-bright)]"
          >
            Use your own AI key
            <ChevronRight className="size-3" aria-hidden="true" />
          </Link>
        </div>
      ) : null}
    </section>
  );
});
