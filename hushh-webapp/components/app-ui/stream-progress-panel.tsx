"use client";

import { memo, useRef, useState, type ReactNode } from "react";
import {
  Activity,
  Brain,
  ChevronDown,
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
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { StreamingCursor } from "@hushh/morphy/ui/streaming-cursor";
import { useAgentRimState } from "@/lib/agent/agent-edge-state";
import { cn } from "@/lib/utils";

/** `waiting` is paused on the person (e.g. a review), neither running nor done. */
export type AppStreamProgressStatus = "running" | "waiting" | "done" | "blocked" | "error";

export type AppStreamProgressItem = {
  id: string;
  label?: string;
  message: string;
  status?: AppStreamProgressStatus;
  /** Keep Activity expanded after turn completion for partial/interrupted batch summaries. */
  attentionOnDone?: boolean;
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
  /** Show compact single-line live focus when only 1 tool runs (Agent Chat). */
  collapseSingleLiveStep?: boolean;
  className?: string;
};

function ProgressStatusIcon({ status }: { status: AppStreamProgressStatus }) {
  if (status === "done") {
    return (
      <span
        aria-hidden="true"
        className="inline-block size-1.5 rounded-full bg-foreground/30 dark:bg-white/30"
      />
    );
  }
  if (status === "blocked" || status === "error") {
    return (
      <span
        aria-hidden="true"
        className="inline-block size-1.5 rounded-full bg-current text-destructive"
      />
    );
  }
  if (status === "waiting") {
    return (
      <span
        aria-hidden="true"
        className="inline-block size-1.5 rounded-full bg-[color:var(--app-accent)]"
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="inline-block size-1.5 rounded-full bg-[color:var(--app-accent)] motion-safe:animate-pulse"
    />
  );
}

type StreamPhaseGroup = Readonly<{
  key: string;
  label: string;
  mark?: ReactNode;
  badge?: string;
  status: AppStreamProgressStatus;
  totalDurationMs: number;
  items: readonly AppStreamProgressItem[];
}>;

const PHASE_VISIBLE_SUBSTEP_CAP = 6;

function aggregatePhaseStatus(items: readonly AppStreamProgressItem[]): AppStreamProgressStatus {
  if (items.some((item) => (item.status ?? "running") === "running")) return "running";
  if (items.some((item) => item.status === "waiting")) return "waiting";
  if (items.some((item) => item.status === "error")) return "error";
  if (items.some((item) => item.status === "blocked")) return "blocked";
  return "done";
}

/**
 * Antigravity phase grouping: collapses contiguous tool calls in the same domain
 * (e.g., 5 Gmail reads -> one expandable Gmail phase with nested substeps) while
 * keeping causal sequence across multi-domain chains (Gmail -> Calendar -> Gmail).
 */
export function groupStreamProgressItems(
  items: readonly AppStreamProgressItem[],
): readonly StreamPhaseGroup[] {
  const groups: Array<{
    key: string;
    label: string;
    mark?: ReactNode;
    badge?: string;
    items: AppStreamProgressItem[];
  }> = [];

  for (const item of items) {
    const label = (item.label ?? item.badge ?? "Steps").trim() || "Steps";
    const groupKey = `${item.badge ? "badge:" : "tool:"}${label.toLowerCase()}`;
    const last = groups.at(-1);
    if (last && last.key === groupKey) {
      last.items.push(item);
      if (!last.mark && item.mark) last.mark = item.mark;
    } else {
      groups.push({
        key: groupKey,
        label,
        mark: item.mark,
        badge: item.badge,
        items: [item],
      });
    }
  }

  return groups.map((group, index) => {
    const totalDurationMs = group.items.reduce(
      (sum, step) =>
        sum +
        (typeof step.durationMs === "number" && Number.isFinite(step.durationMs) && step.durationMs > 0
          ? step.durationMs
          : 0),
      0,
    );
    return {
      key: `${group.key}:${index}`,
      label: group.label,
      mark: group.mark,
      badge: group.badge,
      status: aggregatePhaseStatus(group.items),
      totalDurationMs,
      items: group.items,
    };
  });
}

const HUMAN_TOOL_BADGE_LABELS: Readonly<Record<string, string>> = {
  propose_calendar_event: "Calendar proposal",
  propose_calendar_reschedule: "Calendar reschedule",
  propose_calendar_cancellation: "Calendar cancellation",
  confirm_prepared_calendar_proposal: "Calendar confirmation",
  calendar_free_slots: "Free times",
  calendar_shared_free_slots: "Shared free times",
  calendar_availability: "Availability check",
  calendar_events: "Calendar events",
  read_my_day: "Your day",
  calendar_summary: "Schedule summary",
  calendar_calendars: "Calendars",
  calendar_event_detail: "Event details",
  calendar_invitations: "Invitations",
  open_calendar_invitation: "Invitation review",
  calendar_opening_detail: "Time option",
  calendar_insights: "Schedule insights",
  calendar_changes: "Calendar changes",
  calendar_meeting_notes: "Meeting notes",
  calendar_evidence_check: "Meeting check",
  gmail_search_mail: "Mail search",
  gmail_scan_receipts: "Receipt scan",
  gmail_read_thread: "Mail thread",
  gmail_read_attachment: "Mail attachment",
  gmail_list_needs_reply: "Needs reply",
  gmail_mailbox_insights: "Mailbox insights",
  gmail_manage_labels: "Mail labels",
  gmail_manage_drafts: "Mail draft",
  gmail_manage_settings: "Mail settings",
  open_gmail_email_draft: "Email draft",
  open_gmail_reply_draft: "Reply draft",
  open_gmail_forward_draft: "Forward draft",
  propose_gmail_mailbox_change: "Mailbox change",
  propose_gmail_todo: "Email follow-up",
  search_my_contacts: "Contacts search",
  list_my_connections: "Connections",
  start_browser_task: "Web task",
};

export function humanizeToolBadge(badge: string): string {
  if (Object.hasOwn(HUMAN_TOOL_BADGE_LABELS, badge)) {
    return HUMAN_TOOL_BADGE_LABELS[badge]!;
  }
  const words = badge
    .replace(/^(propose|open|list|get|read|run)_/, "")
    .split(/[._-]+/)
    .filter(Boolean);
  if (words.length === 0) return badge;
  return words
    .map((word, index) => (index === 0 ? word[0]!.toUpperCase() + word.slice(1) : word))
    .join(" ");
}

function StreamStepRow({
  item,
  compactLabel = false,
}: {
  item: AppStreamProgressItem;
  compactLabel?: boolean;
}) {
  const status = item.status ?? "running";
  return (
    <li className="flex items-baseline justify-between gap-3 py-[3px] text-one-caption">
      <div className="flex min-w-0 flex-1 items-baseline gap-2" data-status={status}>
        {item.badge ? (
          <span className="shrink-0 rounded-full bg-foreground/[0.06] px-1.5 py-px text-one-action font-medium text-muted-foreground dark:bg-white/[0.08]">
            {item.badge}
          </span>
        ) : (
          <span className="inline-flex h-4 w-2 shrink-0 items-center justify-center self-start translate-y-[1px]" aria-hidden="true">
            <ProgressStatusIcon status={status} />
          </span>
        )}
        <p className="min-w-0 flex-1 break-words text-muted-foreground/85">
          {!compactLabel && item.mark ? (
            <span className="mr-1.5 inline-flex align-[-2px] opacity-80" aria-hidden="true">{item.mark}</span>
          ) : null}
          {!compactLabel && item.label ? (
            <span className="mr-1.5 font-medium text-foreground/85">{item.label}</span>
          ) : null}
          <span>{item.message}</span>
          {item.tag ? (
            <span className="ml-1.5 inline-flex items-center gap-1 text-one-caption font-medium text-muted-foreground/70">
              <span aria-hidden="true">·</span>
              <span>{item.tag}</span>
            </span>
          ) : null}
          {item.toolBadge ? (
            <span
              data-adk-tool-badge={item.toolBadge}
              className="ml-1.5 text-one-caption font-normal text-muted-foreground/55"
            >
              {humanizeToolBadge(item.toolBadge)}
            </span>
          ) : null}
        </p>
      </div>
      {typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && status !== "running" ? (
        <span
          className="shrink-0 font-mono text-one-caption font-normal tabular-nums text-muted-foreground/45"
          data-operation-timing={status}
        >
          {(Math.max(0, item.durationMs) / 1000).toFixed(1)}s
        </span>
      ) : null}
    </li>
  );
}

function StreamPhaseGroupItem({ group }: { group: StreamPhaseGroup }) {
  const [open, setOpen] = useState(true);
  const [showAllSubsteps, setShowAllSubsteps] = useState(false);
  const pointerCommittedAtRef = useRef(0);
  const visibleItems =
    showAllSubsteps || group.items.length <= PHASE_VISIBLE_SUBSTEP_CAP
      ? group.items
      : group.items.slice(0, PHASE_VISIBLE_SUBSTEP_CAP);
  const hiddenCount = group.items.length - visibleItems.length;

  return (
    <li data-stream-phase-group={group.label} className="space-y-1">
      <button
        type="button"
        aria-expanded={open}
        onPointerDown={(event) => {
          if (event.button !== 0 || (event.pointerType && !event.isPrimary)) return;
          pointerCommittedAtRef.current =
            typeof performance !== "undefined" ? performance.now() : Date.now();
          setOpen((current) => !current);
        }}
        onClick={(event) => {
          const now = typeof performance !== "undefined" ? performance.now() : Date.now();
          if (
            event.detail > 0 &&
            pointerCommittedAtRef.current > 0 &&
            now - pointerCommittedAtRef.current < 450
          ) {
            return;
          }
          setOpen((current) => !current);
        }}
        className="group/phase relative flex w-full touch-manipulation items-center justify-between gap-2 overflow-hidden rounded-[8px] px-1.5 py-1 text-left text-one-caption font-medium text-foreground/90 transition-[color,background-color,opacity] duration-[120ms] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <span className="shrink-0" aria-hidden="true">
            <ProgressStatusIcon status={group.status} />
          </span>
          {group.mark ? (
            <span className="inline-flex shrink-0" aria-hidden="true">{group.mark}</span>
          ) : null}
          <span className="break-words">{group.label}</span>
          <span className="shrink-0 text-one-caption font-normal tabular-nums text-muted-foreground/75">
            · {group.items.length} steps
          </span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5">
          {group.totalDurationMs > 0 && group.status !== "running" ? (
            <span className="font-mono text-one-caption font-normal tabular-nums text-muted-foreground/60">
              {(group.totalDurationMs / 1000).toFixed(1)}s
            </span>
          ) : null}
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "h-3 w-3 shrink-0 text-muted-foreground/55 transition-transform duration-[140ms] ease-[var(--ease-out)] motion-reduce:transition-none",
              !open && "-rotate-90",
            )}
          />
        </span>
        <MaterialRipple variant="none" effect="glass" />
      </button>
      {open ? (
        <ol
          className="ml-1 space-y-0.5 border-l border-foreground/[0.08] pl-3 dark:border-white/[0.09]"
          aria-label={`${group.label} substeps`}
        >
          {visibleItems.map((item) => (
            <StreamStepRow key={item.id} item={item} compactLabel />
          ))}
          {hiddenCount > 0 ? (
            <li>
              <button
                type="button"
                onClick={() => setShowAllSubsteps(true)}
                className="relative touch-manipulation overflow-hidden rounded-[6px] px-1.5 py-0.5 text-one-action font-medium text-muted-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
              >
                Show {hiddenCount} more {hiddenCount === 1 ? "step" : "steps"}
                <MaterialRipple variant="none" effect="glass" />
              </button>
            </li>
          ) : null}
        </ol>
      ) : null}
    </li>
  );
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

  const groups = groupStreamProgressItems(items);
  // Avoid redundant double-nested disclosures on single-domain turns (e.g.
  // "Used 2 tools · Google Calendar" directly above another "Google Calendar · 2 steps").
  // Only render collapsible domain phases when a multi-domain chain has repeated steps.
  const usePhaseGroups = groups.length > 1 && groups.some((group) => group.items.length > 1);
  const singleSharedDomain = groups.length === 1 && items.length > 1;

  return (
    <ol
      className={cn(
        "max-h-[min(42dvh,28rem)] min-h-0 overflow-y-auto overscroll-contain pr-1",
        usePhaseGroups
          ? "space-y-1.5 pl-0.5"
          : "ml-1 space-y-0.5 border-l border-foreground/[0.09] pl-3 dark:border-white/[0.1]",
        className,
      )}
      data-slot="stream-event-list"
      aria-label={ariaLabel}
    >
      {usePhaseGroups
        ? groups.map((group) =>
            group.items.length === 1 ? (
              <StreamStepRow key={group.items[0]!.id} item={group.items[0]!} />
            ) : (
              <StreamPhaseGroupItem key={group.key} group={group} />
            ),
          )
        : items.map((item) => (
            <StreamStepRow key={item.id} item={item} compactLabel={singleSharedDomain} />
          ))}
    </ol>
  );
});

export function AgentThinkingRim({ active, fault }: { active: boolean; fault: boolean }) {
  const state = useAgentRimState({ active, fault });
  if (!state) return null;
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 rounded-[inherit]"
      data-agent-state={state}
    >
      <span data-agent-edge="true">{state === "starting" && <span data-agent-edge-trail="true" />}</span>
    </span>
  );
}

export type AppStreamSectionProps = {
  title: string;
  rim?: ReactNode;
  /** Compact visible summary pill (e.g. "Used 3 tools · 1.2s") while preserving `title` for a11y. */
  summaryTitle?: string;
  /** Optional mark shown beside the compact live summary pill. */
  summaryMark?: ReactNode;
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
  /** Show compact single-line live focus when only 1 tool runs (Agent Chat). */
  collapseSingleLiveStep?: boolean;
  className?: string;
  bodyClassName?: string;
  appearance?: "surface" | "plain";
};

export function AppStreamSection({
  title,
  rim,
  summaryTitle,
  summaryMark,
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
  const isPlain = appearance === "plain";
  const hasRunningStep = !rim && items.some((item) => (item.status ?? "running") === "running");
  const trigger = (
    <CollapsibleTrigger asChild>
      <button
        type="button"
        className={cn(
          "group relative inline-flex max-w-full cursor-pointer touch-manipulation items-center gap-1.5 overflow-hidden text-left text-one-caption font-medium leading-4 text-muted-foreground/75 transition-[color,background-color,opacity] duration-[160ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--app-focus-ring)]",
          isPlain
            ? "min-h-7 [@media(pointer:coarse)]:min-h-11 rounded-[8px] bg-transparent px-2.5 py-1.5 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-foreground/[0.04] dark:[@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/[0.05]"
            : "w-full justify-between rounded-[12px] px-3 py-2",
          headerTrailing && !isPlain && "min-w-0 flex-1",
        )}
      >
        {isPlain ? rim : null}
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {isPlain ? (
            summaryMark ? (
              <span aria-hidden="true" className="inline-flex h-4 shrink-0 items-center justify-center leading-none">
                {summaryMark}
              </span>
            ) : hasRunningStep ? (
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full bg-[color:var(--app-accent)] motion-safe:animate-pulse"
              />
            ) : null
          ) : (
            <Icon className="h-3.5 w-3.5 shrink-0 opacity-65" aria-hidden="true" />
          )}
          <span className={cn("break-words tabular-nums", isPlain && hasRunningStep && "one-thinking-shimmer-text")}>
            {summaryTitle ? (
              <>
                <span className="sr-only">{title}</span>
                <span className="sr-only"> · </span>
                <span data-adk-summary-pill="true">{summaryTitle}</span>
              </>
            ) : (
              title
            )}
          </span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5">
          {typeof count === "number" && !summaryTitle ? (
            <span className="text-one-caption font-normal tabular-nums text-muted-foreground/55">
              {count}
            </span>
          ) : null}
          <ChevronDown
            className="h-3 w-3 -rotate-90 opacity-50 transition-[transform,opacity] duration-[170ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none group-hover:opacity-85 group-data-[state=open]:rotate-0"
            aria-hidden="true"
          />
        </span>
        <MaterialRipple variant="none" effect="glass" />
      </button>
    </CollapsibleTrigger>
  );

  return (
    <Collapsible open={open} defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
      <div
        className={cn(
          "group/trace",
          !isPlain && rim && "relative [&>[data-agent-state]]:-inset-px",
          appearance === "plain"
            ? "bg-transparent"
            : "rounded-[16px] border border-[color:var(--app-separator)]/80 bg-[color:var(--app-card-surface-default-solid)]/85 p-1 shadow-[0_2px_10px_-6px_rgba(15,23,42,0.08)] dark:border-white/[0.1] dark:bg-[color-mix(in_oklab,var(--background)_92%,white_8%)] dark:shadow-none",
          className,
        )}
      >
        {!isPlain ? rim : null}
        {headerTrailing ? (
          <div className="flex items-center justify-between gap-2">
            {trigger}
            {headerTrailing}
          </div>
        ) : (
          trigger
        )}
        <CollapsibleContent key={settledClosed ? "settled-closed" : "live"}>
          <div
            className={cn(
              appearance === "plain"
                ? "mt-1 pl-0.5"
                : "px-3 pb-2.5 pt-1",
              bodyClassName,
            )}
          >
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
  statusMessage?: ReactNode;
  progressItems?: AppStreamProgressItem[];
  activityAppearance?: AppStreamSectionProps["appearance"];
  /** Controlled by Profile > Appearance "Reasoning & tools". Settled attention details remain available. */
  showActivityTrace?: boolean;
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
  /** Pending status before response text. A custom element provides its own live region. */
  responsePendingLabel?: ReactNode;
  isStreaming?: boolean;
  isError?: boolean;
  opportunities?: ReactNode;
  footerNote?: ReactNode;
  /** Show compact single-line live focus when only 1 tool runs (Agent Chat). */
  collapseSingleLiveStep?: boolean;
  className?: string;
};

/** Shared progress meter for app-owned stream stages. Values are estimates unless the source says otherwise. */
export function AppStreamProgressMeter({ value, label, className, indicatorClassName }: { value: number; label?: string; className?: string; indicatorClassName?: string }) {
  return <Progress value={value} aria-label={label} className={className} indicatorClassName={indicatorClassName} />;
}

/** Avoid redundant "Gmail · Checking your mail." stutters when label and verb overlap. */
function formatConciseStepSummary(item: AppStreamProgressItem): string {
  const label = (item.label ?? "").trim();
  const message = item.message.trim();
  if (!label) return message;
  const labelLower = label.toLowerCase();
  const messageLower = message.toLowerCase();
  const aliases = labelLower === "gmail"
    ? ["gmail", "mail", "email", "inbox"]
    : labelLower === "google drive"
      ? ["drive", "file", "document"]
      : labelLower === "google calendar" || labelLower === "calendar"
        ? ["calendar", "schedule", "event", "meeting"]
        : labelLower === "private memory"
          ? ["memory"]
          : [labelLower];
  if (aliases.some((token) => messageLower.includes(token))) {
    return message;
  }
  return `${label} · ${message}`;
}

export function AppStreamPanel({
  title = "Response stream",
  progressValue = null,
  progressIndeterminate = false,
  statusMessage,
  progressItems = [],
  activityAppearance = "plain",
  showActivityTrace = true,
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
  collapseSingleLiveStep = false,
  className,
}: AppStreamPanelProps) {
  const hasResponseText = responseText.trim().length > 0;
  const hasResponse = Boolean(response) || hasResponseText;
  const showResponsePending = Boolean(
    responsePendingLabel && isStreaming && !hasResponse && !isError,
  );
  const showProgressMeter =
    progressIndeterminate || (typeof progressValue === "number" && Number.isFinite(progressValue));
  // Antigravity single-line focus: while 1 tool runs, stay on one crisp status
  // line without echoing the same step again in an expanded list underneath.
  // Auto-expand into the deduplicated timeline on multi-step chains (2+ steps)
  // or whenever a step needs attention, and collapse to one summary pill on done.
  const activityNeedsAttention = progressItems.some(
    (item) =>
      item.status === "error" ||
      item.attentionOnDone === true ||
      (showActivityTrace && item.status === "waiting"),
  );
  const showActivity = progressItems.length > 0 &&
    (showActivityTrace || (!isStreaming && activityNeedsAttention));
  const hasThinking = thinkingItems.length > 0 || Boolean(thinkingContent);
  const rim = (
    <AgentThinkingRim
      active={isStreaming}
      fault={
        isError ||
        (activityNeedsAttention && progressItems.some((item) => item.status === "error")) ||
        thinkingItems.some((item) => item.status === "error")
      }
    />
  );
  const activityOpen =
    (isStreaming && (!collapseSingleLiveStep || progressItems.length >= 2)) ||
    activityNeedsAttention;
  const activityBasis = `${isStreaming ? "live" : "done"}:${activityOpen ? "open" : "closed"}`;
  const autoThinkingOpen = isStreaming && !hasResponse;
  const [activityToggle, setActivityToggle] = useState<{ basis: string; open: boolean } | null>(null);
  const [thinkingToggle, setThinkingToggle] = useState<{ basis: boolean; open: boolean } | null>(null);
  const resolvedActivityOpen = activityToggle?.basis === activityBasis ? activityToggle.open : activityOpen;
  const resolvedThinkingOpen = thinkingToggle?.basis === autoThinkingOpen ? thinkingToggle.open : autoThinkingOpen;
  const totalToolDurationMs = progressItems.reduce(
    (sum, item) =>
      sum +
      (typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs > 0
        ? item.durationMs
        : 0),
    0,
  );
  const summaryDomains = (() => {
    const seen = new Set<string>();
    const names: string[] = [];
    for (const item of progressItems) {
      const label = (item.label ?? "").trim();
      if (!label) continue;
      const key = label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(label);
      if (names.length === 3) break;
    }
    return names;
  })();
  const liveFocusStep = isStreaming
    ? [...progressItems].reverse().find((item) => (item.status ?? "running") === "running" || item.status === "waiting")
      ?? progressItems.at(-1)
    : undefined;
  const liveFocusSummary =
    isStreaming && liveFocusStep
      ? progressItems.length >= 2 && resolvedActivityOpen
        ? `Working · ${progressItems.length} steps`
        : formatConciseStepSummary(liveFocusStep)
      : undefined;
  const finishedSummaryTitle =
    !isStreaming && progressItems.length > 0 && showActivityTrace
      ? `Checked ${progressItems.length} ${progressItems.length === 1 ? "source" : "sources"}${
          totalToolDurationMs > 0 ? ` · ${(totalToolDurationMs / 1000).toFixed(1)}s` : ""
        }${summaryDomains.length > 0 && progressItems.length >= 2 ? ` · ${summaryDomains.join(", ")}` : ""}`
      : undefined;

  return (
    <section
      // No card of its own. The answer is the same plain prose whether the
      // turn used tools or not, live or reopened. The caller selects Activity's
      // appearance. A tinted, shadowed card around the answer
      // read as a shaded box that disappeared after a reload.
      className={cn("w-full max-w-none", className)}
      aria-label={title}
    >
      <div className="space-y-1.5">
        {opportunities ? <div>{opportunities}</div> : null}

        {showProgressMeter || showActivity ? (
          <div className="space-y-1">
            {showProgressMeter ? (
              typeof progressValue === "number" && Number.isFinite(progressValue) ? (
                <AppStreamProgressMeter value={progressValue} />
              ) : (
                <div className="h-1.5 overflow-hidden rounded-full bg-secondary">
                  <div className="h-full w-1/3 animate-pulse rounded-full bg-primary/70" />
                </div>
              )
            ) : null}
            {showActivity ? (
              showActivityTrace ? (
                <AppStreamSection
                  title="Activity"
                  rim={hasThinking ? undefined : rim}
                  summaryTitle={finishedSummaryTitle ?? liveFocusSummary}
                  summaryMark={isStreaming && progressItems.length === 1 ? liveFocusStep?.mark : undefined}
                  appearance={activityAppearance}
                  items={progressItems}
                  count={progressItems.length}
                  open={resolvedActivityOpen}
                  settledClosed={!isStreaming && !resolvedActivityOpen}
                  onOpenChange={(next) => setActivityToggle({ basis: activityBasis, open: next })}
                />
              ) : (
                <div className="space-y-1">
                  {progressItems
                    .filter((item) => item.status === "error" || item.attentionOnDone === true)
                    .map((item) => (
                      <p
                        key={item.id}
                        role="status"
                        className="text-one-caption text-muted-foreground"
                      >
                        {item.message || item.label}
                      </p>
                    ))}
                </div>
              )
            ) : null}
          </div>
        ) : null}

        {hasThinking ? (
          <AppStreamSection
            // Auto-open while reasoning streams and no answer has begun; smoothly
            // collapse once the answer arrives so it never covers the response.
            title={thinkingTitle}
            rim={rim}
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

        {showResponsePending && typeof responsePendingLabel === "string" ? (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-2 py-0.5 text-one-body leading-5 text-muted-foreground"
          >
            <Loader2 className="h-3.5 w-3.5 shrink-0 self-center animate-spin text-accent-strong motion-reduce:animate-none" aria-hidden="true" />
            <span>{responsePendingLabel}</span>
          </div>
        ) : showResponsePending ? (
          <div className="relative flex w-fit max-w-full items-center rounded-full px-2.5 py-0.5">
            {!showActivity && !hasThinking ? rim : null}
            {responsePendingLabel}
          </div>
        ) : null}

        {hasResponse ? (
          <div
            data-slot="stream-response"
            className={cn(
              "text-one-body",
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

        {statusMessage ? (
          <HelperText className="text-one-caption tabular-nums">{statusMessage}</HelperText>
        ) : null}

        {structuredContent && structuredContentPlacement === "after" ? <div>{structuredContent}</div> : null}

        {footerNote ? (
          <p
            role="note"
            data-testid="agui-google-clearance-note"
            className="px-1 text-one-caption text-muted-foreground"
          >
            {footerNote}
          </p>
        ) : null}
      </div>
    </section>
  );
}
