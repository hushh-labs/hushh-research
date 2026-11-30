"use client";

import { memo, useEffect, useState, type ReactNode } from "react";
import {
  Activity,
  AlertCircle,
  Brain,
  CheckCircle2,
  ChevronDown,
  Clock,
  Loader2,
  type LucideIcon,
} from "@/components/icons";

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Progress } from "@/components/ui/progress";
import { HelperText } from "@/components/app-ui/typography";
import { MaterialRipple } from "@/lib/morphy-ux/material-ripple";
import { StreamingCursor } from "@/lib/morphy-ux/streaming-cursor";
import { cn } from "@/lib/utils";

export const ADK_TRACE_ALWAYS_OPEN_STORAGE_KEY = "hussh:adk-trace-always-open" as const;

function readAdkTraceAlwaysOpen(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.localStorage?.getItem(ADK_TRACE_ALWAYS_OPEN_STORAGE_KEY);
    return raw === "true" || raw === "1";
  } catch {
    return false;
  }
}

function writeAdkTraceAlwaysOpen(next: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (next) {
      window.localStorage?.setItem(ADK_TRACE_ALWAYS_OPEN_STORAGE_KEY, "true");
    } else {
      window.localStorage?.removeItem(ADK_TRACE_ALWAYS_OPEN_STORAGE_KEY);
    }
  } catch {
    // Storage restrictions in private contexts must not affect rendering.
  }
}

/** `waiting` is paused on the person (e.g. a review), neither running nor done. */
export type AppStreamProgressStatus = "running" | "waiting" | "done" | "blocked" | "error";

export type AppStreamProgressItem = {
  id: string;
  label?: string;
  message: string;
  status?: AppStreamProgressStatus;
  /** Replaces the status icon (specialist summaries). */
  badge?: string;
  /** Shown beside the label while keeping the status icon. */
  tag?: string;
  /** Canonical server ADK tool name badge (never raw arguments or opaque ids). */
  toolBadge?: string;
  /** Optional decorative mark before the label (e.g. an official connector logo). */
  mark?: ReactNode;
  durationMs?: number;
};

type AppStreamEventListProps = {
  items: AppStreamProgressItem[];
  emptyLabel?: string;
  ariaLabel: string;
  className?: string;
};

function ProgressStatusIcon({ status }: { status: AppStreamProgressStatus }) {
  if (status === "done") return <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />;
  if (status === "blocked" || status === "error") {
    return <AlertCircle className="h-3.5 w-3.5 text-destructive" />;
  }
  if (status === "waiting") return <Clock className="h-3.5 w-3.5 text-accent-strong" />;
  return <Loader2 className="h-3.5 w-3.5 animate-spin text-accent-strong motion-reduce:animate-none" />;
}

export const AppStreamEventList = memo(function AppStreamEventList({
  items,
  emptyLabel,
  ariaLabel,
  className,
}: AppStreamEventListProps) {
  if (items.length === 0) {
    return emptyLabel ? (
      <div className={cn("ui-text-caption px-2.5 py-2", className)}>
        {emptyLabel}
      </div>
    ) : null;
  }

  return (
    <ol
      className={cn(
        "max-h-44 min-h-0 space-y-2 overflow-y-auto overscroll-contain pr-1",
        className
      )}
      data-slot="stream-event-list"
      aria-label={ariaLabel}
    >
      {items.map((item) => {
        const status = item.status ?? "running";
        return (
          <li key={item.id} className="ui-text-caption flex gap-2">
            {item.badge ? (
              <span className="mt-0.5 shrink-0 rounded-full bg-accent-surface px-2 py-0.5 font-semibold text-accent-strong">
                {item.badge}
              </span>
            ) : (
              <span className="mt-0.5 shrink-0" aria-hidden="true">
                <ProgressStatusIcon status={status} />
              </span>
            )}
            <div className="min-w-0" data-status={status}>
              {item.label || item.tag || item.toolBadge ? (
                <p className="flex flex-wrap items-center gap-x-1.5 font-medium text-foreground">
                  {item.mark ? <span className="inline-flex shrink-0" aria-hidden="true">{item.mark}</span> : null}
                  {item.label ? <span className="min-w-0 break-words">{item.label}</span> : null}
                  {item.toolBadge ? (
                    <span
                      data-adk-tool-badge={item.toolBadge}
                      className="rounded bg-foreground/[0.06] px-1.5 py-px font-mono text-[0.6875rem] font-normal text-muted-foreground dark:bg-white/[0.08]"
                    >
                      {item.toolBadge}
                    </span>
                  ) : null}
                  {item.tag ? (
                    <span className="rounded-full bg-accent-surface px-1.5 py-px text-[0.6875rem] font-semibold text-accent-strong">
                      {item.tag}
                    </span>
                  ) : null}
                  {typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && status !== "running" ? (
                    <span className="font-normal tabular-nums text-muted-foreground" data-operation-timing={status}>
                      {(Math.max(0, item.durationMs) / 1000).toFixed(1)}s
                    </span>
                  ) : null}
                </p>
              ) : null}
              <p className="break-words text-muted-foreground">{item.message}</p>
            </div>
          </li>
        );
      })}
    </ol>
  );
});

export type AppStreamSectionProps = {
  title: string;
  /** Compact visible summary pill (e.g. "Used 3 tools · 1.2s") while preserving `title` for a11y. */
  summaryTitle?: string;
  /** Optional sibling action beside the collapsible trigger (e.g. "Always expand" pin). */
  headerTrailing?: ReactNode;
  items: AppStreamProgressItem[];
  content?: ReactNode;
  icon?: LucideIcon;
  count?: number;
  defaultOpen?: boolean;
  open?: boolean;
  settledClosed?: boolean;
  onOpenChange?: (open: boolean) => void;
  emptyLabel?: string;
  className?: string;
  bodyClassName?: string;
  appearance?: "surface" | "plain";
};

export function AppStreamSection({
  title,
  summaryTitle,
  headerTrailing,
  items,
  icon: Icon = Activity,
  count,
  defaultOpen = true,
  open,
  settledClosed = false,
  onOpenChange,
  emptyLabel,
  className,
  bodyClassName,
  content,
  appearance = "surface",
}: AppStreamSectionProps) {
  const trigger = (
    <CollapsibleTrigger asChild>
      <button
        type="button"
        className={cn(
          "ui-text-section-label group relative flex items-center justify-between gap-3 rounded-[inherit] px-[6px] py-2 text-left transition-[color,opacity] duration-[120ms] ease-[var(--ease-out)] motion-reduce:transition-none active:enabled:opacity-80 [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70",
          headerTrailing ? "min-w-0 flex-1" : "w-full",
          appearance === "plain" && "min-h-11",
        )}
      >
        <span className="inline-flex min-w-0 items-center gap-2">
          <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">
            {summaryTitle ? (
              <>
                <span className="sr-only">{title} · </span>
                <span data-adk-summary-pill="true">{summaryTitle}</span>
              </>
            ) : (
              title
            )}
          </span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-2">
          {typeof count === "number" && !summaryTitle ? (
            <span className="rounded-full bg-accent-surface px-2 py-0.5 text-[12px] font-semibold leading-4 text-accent-strong">
              {count}
            </span>
          ) : null}
          <ChevronDown
            className="h-3.5 w-3.5 transition-transform duration-[140ms] ease-[var(--ease-out)] motion-reduce:transition-none group-data-[state=open]:rotate-180"
            aria-hidden="true"
          />
        </span>
        <MaterialRipple variant="none" effect="glass" />
      </button>
    </CollapsibleTrigger>
  );

  return (
    <Collapsible open={open} defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
      <div className={cn("rounded-[16px]", appearance === "plain" ? "bg-transparent" : "bg-foreground/[0.035] dark:bg-white/[0.045]", className)}>
        {headerTrailing ? (
          <div className="flex items-center gap-1 pr-1">
            {trigger}
            {headerTrailing}
          </div>
        ) : (
          trigger
        )}
        <CollapsibleContent key={settledClosed ? "settled-closed" : "live"}>
          <div className={cn("px-3 pb-3 pt-1", bodyClassName)}>
            {content ?? (
              <AppStreamEventList
                items={items}
                emptyLabel={emptyLabel}
                ariaLabel={`${title} events`}
              />
            )}
          </div>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}

export type AppStreamPanelProps = {
  title?: string;
  progressValue?: number | null;
  progressIndeterminate?: boolean;
  statusMessage?: string;
  progressItems?: AppStreamProgressItem[];
  activityAppearance?: AppStreamSectionProps["appearance"];
  thinkingItems?: AppStreamProgressItem[];
  thinkingContent?: ReactNode;
  thinkingTitle?: string;
  evidenceItems?: AppStreamProgressItem[];
  evidenceTitle?: string;
  /** Presentation override for the nested reasoning section. */
  thinkingClassName?: string;
  structuredContent?: ReactNode;
  /**
   * Where cards sit relative to the answer. "before" (the default) suits a card
   * the answer then summarizes; "after" suits a lead-in the card completes
   * ("Here's what I'd request:" then the ask), so text reads before the card.
   */
  structuredContentPlacement?: "before" | "after";
  response?: ReactNode;
  responseText?: string;
  /** App-owned state shown while the model has not emitted response text yet. */
  responsePendingLabel?: ReactNode;
  isStreaming?: boolean;
  isError?: boolean;
  opportunities?: ReactNode;
  footerNote?: ReactNode;
  className?: string;
};

/** Shared progress meter for app-owned stream stages. Values are estimates unless the source says otherwise. */
export function AppStreamProgressMeter({ value, label, className, indicatorClassName }: { value: number; label?: string; className?: string; indicatorClassName?: string }) {
  return <Progress value={value} aria-label={label} className={className} indicatorClassName={indicatorClassName} />;
}

export function AppStreamPanel({
  title = "Response stream",
  progressValue = null,
  progressIndeterminate = false,
  statusMessage,
  progressItems = [],
  activityAppearance = "plain",
  thinkingItems = [],
  thinkingContent,
  thinkingTitle = "Reasoning",
  evidenceItems = [],
  evidenceTitle = "Consulted specialists",
  thinkingClassName,
  structuredContent,
  structuredContentPlacement = "before",
  response,
  responseText = "",
  responsePendingLabel,
  isStreaming = false,
  isError = false,
  opportunities,
  footerNote,
  className,
}: AppStreamPanelProps) {
  const hasResponseText = responseText.trim().length > 0;
  const hasResponse = Boolean(response) || hasResponseText;
  const showResponsePending = Boolean(
    responsePendingLabel && isStreaming && !hasResponse && !isError,
  );
  const showProgressMeter =
    progressIndeterminate || (typeof progressValue === "number" && Number.isFinite(progressValue));
  // Activity is open while the turn runs. A finished turn keeps it one tap
  // away, collapsed, unless a step still waits on the person or failed. A
  // restored turn mounts finished, so it reads exactly like the live one did
  // after it completed.
  const [alwaysOpen, setAlwaysOpen] = useState<boolean>(() => readAdkTraceAlwaysOpen());
  useEffect(() => {
    const syncPreference = () => setAlwaysOpen(readAdkTraceAlwaysOpen());
    window.addEventListener("storage", syncPreference);
    window.addEventListener("hussh:adk-trace-always-open-change", syncPreference);
    return () => {
      window.removeEventListener("storage", syncPreference);
      window.removeEventListener("hussh:adk-trace-always-open-change", syncPreference);
    };
  }, []);
  const activityNeedsAttention = progressItems.some((item) =>
    item.status === "waiting" || item.status === "blocked" || item.status === "error");
  const activityOpen = isStreaming || activityNeedsAttention || alwaysOpen;
  const autoThinkingOpen = isStreaming && !hasResponse;
  const [activityToggle, setActivityToggle] = useState<{ basis: boolean; open: boolean } | null>(null);
  const [thinkingToggle, setThinkingToggle] = useState<{ basis: boolean; open: boolean } | null>(null);
  const resolvedActivityOpen = activityToggle?.basis === activityOpen ? activityToggle.open : activityOpen;
  const resolvedThinkingOpen = thinkingToggle?.basis === autoThinkingOpen ? thinkingToggle.open : autoThinkingOpen;
  const totalToolDurationMs = progressItems.reduce(
    (sum, item) =>
      sum +
      (typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs > 0
        ? item.durationMs
        : 0),
    0,
  );
  const finishedSummaryTitle =
    !isStreaming && progressItems.length > 0
      ? `Used ${progressItems.length} ${progressItems.length === 1 ? "tool" : "tools"}${
          totalToolDurationMs > 0 ? ` · ${(totalToolDurationMs / 1000).toFixed(1)}s` : ""
        }`
      : undefined;
  const handleAlwaysOpenToggle = () => {
    const next = !alwaysOpen;
    writeAdkTraceAlwaysOpen(next);
    setAlwaysOpen(next);
    setActivityToggle(null);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("hussh:adk-trace-always-open-change"));
    }
  };

  return (
    <section
      // No card of its own. The answer is the same plain prose whether the
      // turn used tools or not, live or reopened. The caller selects Activity's
      // appearance. A tinted, shadowed card around the answer
      // read as a shaded box that disappeared after a reload.
      className={cn("w-full max-w-none", className)}
      aria-label={title}
    >
      <div className="space-y-3">
        {opportunities ? <div>{opportunities}</div> : null}

        {showProgressMeter || statusMessage || progressItems.length > 0 ? (
          <div className="space-y-2">
            {showProgressMeter ? (
              typeof progressValue === "number" && Number.isFinite(progressValue) ? (
                <AppStreamProgressMeter value={progressValue} />
              ) : (
                <div className="h-2 overflow-hidden rounded-full bg-secondary">
                  <div className="h-full w-1/3 animate-pulse rounded-full bg-primary/70" />
                </div>
              )
            ) : null}
            {statusMessage ? (
              <HelperText>{statusMessage}</HelperText>
            ) : null}
            {progressItems.length > 0 ? (
              <AppStreamSection
                title="Activity"
                summaryTitle={finishedSummaryTitle}
                headerTrailing={
                  <button
                    type="button"
                    aria-pressed={alwaysOpen}
                    aria-label="Always expand tool trace"
                    data-adk-always-expand={alwaysOpen ? "true" : "false"}
                    onClick={handleAlwaysOpenToggle}
                    className={cn(
                      "relative shrink-0 rounded-full px-2 py-1 text-[11px] font-medium transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70",
                      alwaysOpen
                        ? "bg-accent-surface text-accent-strong"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    Always expand
                    <MaterialRipple variant="none" effect="glass" />
                  </button>
                }
                appearance={activityAppearance}
                items={progressItems}
                count={progressItems.length}
                open={resolvedActivityOpen}
                settledClosed={!isStreaming && !resolvedActivityOpen}
                onOpenChange={(next) => setActivityToggle({ basis: activityOpen, open: next })}
              />
            ) : null}
          </div>
        ) : null}

        {thinkingItems.length > 0 || thinkingContent ? (
          <AppStreamSection
            // Auto-open while reasoning streams and no answer has begun; smoothly
            // collapse once the answer arrives so it never covers the response.
            title={thinkingTitle}
            // Its own glyph. Both sections defaulted to the Activity icon, so a
            // turn that reasoned rendered two stacked collapsibles with the same
            // icon, the same chevron and the same shell -- which reads as the
            // app having said the same thing twice rather than as two different
            // kinds of detail.
            icon={Brain}
            items={thinkingItems}
            count={thinkingContent ? undefined : thinkingItems.length}
            open={resolvedThinkingOpen}
            settledClosed={!isStreaming && !resolvedThinkingOpen}
            onOpenChange={(next) => setThinkingToggle({ basis: autoThinkingOpen, open: next })}
            bodyClassName={thinkingContent ? "px-3 py-2.5" : undefined}
            className={thinkingClassName}
            content={thinkingContent}
          />
        ) : null}

        {evidenceItems.length > 0 ? (
          <AppStreamSection
            title={evidenceTitle}
            items={evidenceItems}
            count={evidenceItems.length}
            defaultOpen={false}
            bodyClassName="px-3 py-2.5"
          />
        ) : null}

        {structuredContent && structuredContentPlacement === "before" ? <div>{structuredContent}</div> : null}

        {showResponsePending ? (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-2 px-1 text-sm leading-6 text-muted-foreground"
          >
            {typeof responsePendingLabel === "string" ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin text-accent-strong motion-reduce:animate-none" aria-hidden="true" />
                <span>{responsePendingLabel}</span>
              </>
            ) : (
              responsePendingLabel
            )}
          </div>
        ) : null}

        {hasResponse ? (
          <div
            data-slot="stream-response"
            className={cn(
              "px-1 text-sm leading-6",
              isError && "text-destructive"
            )}
            aria-live={isStreaming ? "polite" : undefined}
          >
            {response ?? (
              <p className="whitespace-pre-wrap break-words">
                {responseText}
                {isStreaming ? (
                  <StreamingCursor
                    isStreaming
                    color={isError ? "error" : "primary"}
                    size="md"
                    className="ml-1"
                  />
                ) : null}
              </p>
            )}
          </div>
        ) : null}

        {structuredContent && structuredContentPlacement === "after" ? <div>{structuredContent}</div> : null}

        {footerNote ? (
          <p
            role="note"
            data-testid="agui-google-clearance-note"
            className="px-1 text-xs leading-5 text-muted-foreground"
          >
            {footerNote}
          </p>
        ) : null}
      </div>
    </section>
  );
}
