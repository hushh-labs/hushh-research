"use client";

import { BrowserTabManager } from "@/components/computer-use/browser-tab-manager";
import { useInterfaceRevision } from "@/lib/capacitor/native-interface-revision";
import Link from "next/link";
import { memo, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";

import { RetainedSidePane } from "@/components/app-ui/retained-side-pane";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { humanizeToolBadge } from "@/components/app-ui/stream-progress-panel";
import headerStyles from "@/components/app-ui/profile-pane-header-controls.module.css";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { LiveMirrorPreview } from "@/components/profile/live-mirror-preview";
import { SettingsGroup } from "@/components/app-ui/settings-ui";
import { ChatAuxiliarySectionErrorBoundary } from "@/components/agent/chat-render-error-boundary";
import { useArmedAction } from "@/lib/ui/use-armed-action";
import { useFeedActionables, type FeedActionButton, type FeedActionable } from "@/lib/feed/use-feed-actionables";
import { normalizeInternalRouteHref, ROUTES } from "@/lib/navigation/routes";
import {
  AccountProfileIcon,
  Activity,
  AlertCircle,
  Brain,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Clock,
  ConnectedSystemsAgentIcon,
  ConsentAgentIcon,
  FinanceAgentIcon,
  FolderSearch,
  Globe,
  Loader2,
  LocationAgentIcon,
  Mail,
  MemoryAgentIcon,
  MessageCircle,
  ShieldCheck,
  UsersRound,
  WalletAgentIcon,
  X,
} from "@/components/icons";
import { useAuth } from "@/hooks/use-auth";
import { useOneDisplayName } from "@/lib/agent/use-one-display-name";
import { nativeDrawersPlatformEligible } from "@/lib/capacitor/native-drawers";
import { snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { NativeFeaturePage } from "@/components/app-ui/native-feature-page";
import { describeLiveActivity } from "@/lib/pkm/live-activity/live-activity-copy";
import {
  peekLiveActivity,
  subscribeLiveActivity,
} from "@/lib/pkm/live-activity/live-activity-journal";
import type { LiveActivityEvent } from "@/lib/pkm/live-activity/live-activity-types";
import {
  ACTION_LOG_CHUNK_SIZE,
  loadNextAgentActionLogPage,
  peekAgentActionRuns,
  subscribeAgentActionLog,
  type AgentActionBrand,
  type AgentActionRun,
  type AgentActionStatus,
  type AgentActionSubstep,
} from "@/lib/agent/agent-action-log-store";

import { useVault } from "@/lib/vault/vault-context";
import { OneAgentPresenceForOwner } from "@/components/dashboard/one-agent-presence";
import { OneNameDialog } from "./one-name-dialog";
import { OneTodoPreview } from "./one-todo-preview";

import styles from "./one-agent-profile-sheet.module.css";
import { OnePresenceAvatar, type OnePresenceState } from "./one-presence-avatar";
import { ConnectorBrandMark } from "./connector-brand-mark";
import { appHaptic } from "@/lib/capacitor/app-haptics";
import {
  SIDE_PANE_SHEET_OVERLAY_CLASSNAME,
  SIDE_PANE_SHEET_SURFACE_CLASSNAME,
  isCrossControlSidePaneGhostClick,
  isDuplicateSidePaneClick,
  isPrimarySidePanePointerDown,
  recordSidePanePointerToggle,
} from "@/components/app-ui/side-pane-surface";
import { cn } from "@/lib/utils";

export type OneSessionActionIcon =
  | "action"
  | "connectors"
  | "memory"
  | "consent"
  | "finance"
  | "wallet"
  | "location"
  | "profile"
  | "web";

export type OneSessionActionEntry = {
  id: string;
  label: string;
  message: string;
  status: "running" | "waiting" | "done" | "blocked" | "error";
  tag?: string;
  icon?: OneSessionActionIcon;
  createdAtMs: number;
  durationMs?: number;
};

type ActionVisualIconKey =
  | OneSessionActionIcon
  | "mail"
  | "calendar"
  | "files"
  | "messages"
  | "connections"
  | "goals"
  | "reasoning";

const ACTION_ICONS = {
  action: Activity,
  connectors: ConnectedSystemsAgentIcon,
  memory: MemoryAgentIcon,
  consent: ConsentAgentIcon,
  finance: FinanceAgentIcon,
  wallet: WalletAgentIcon,
  location: LocationAgentIcon,
  profile: AccountProfileIcon,
  web: Globe,
  mail: Mail,
  calendar: Calendar,
  files: FolderSearch,
  messages: MessageCircle,
  connections: UsersRound,
  goals: ClipboardList,
  reasoning: Brain,
} as const;

/** Signature subtle capability tints aligned with the hussh Phosphor icon palette. */
const ACTION_ICON_TONES: Readonly<Record<ActionVisualIconKey, string>> = {
  action: "bg-foreground/[0.05] text-foreground/75 dark:bg-white/[0.07] dark:text-foreground/80",
  connectors: "bg-cyan-500/10 text-cyan-700 dark:bg-cyan-400/12 dark:text-cyan-300",
  memory: "bg-indigo-500/10 text-indigo-700 dark:bg-indigo-400/12 dark:text-indigo-300",
  consent: "bg-orange-500/10 text-orange-700 dark:bg-orange-400/12 dark:text-orange-300",
  finance: "bg-emerald-500/10 text-emerald-700 dark:bg-emerald-400/12 dark:text-emerald-300",
  wallet: "bg-amber-500/10 text-amber-700 dark:bg-amber-400/12 dark:text-amber-300",
  location: "bg-blue-500/10 text-blue-700 dark:bg-blue-400/12 dark:text-blue-300",
  profile: "bg-slate-500/10 text-slate-700 dark:bg-slate-400/12 dark:text-slate-300",
  web: "bg-sky-500/10 text-sky-700 dark:bg-sky-400/12 dark:text-sky-300",
  mail: "bg-rose-500/10 text-rose-700 dark:bg-rose-400/12 dark:text-rose-300",
  calendar: "bg-sky-500/10 text-sky-700 dark:bg-sky-400/12 dark:text-sky-300",
  files: "bg-indigo-500/10 text-indigo-700 dark:bg-indigo-400/12 dark:text-indigo-300",
  messages: "bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]",
  connections: "bg-violet-500/10 text-violet-700 dark:bg-violet-400/12 dark:text-violet-300",
  goals: "bg-teal-500/10 text-teal-700 dark:bg-teal-400/12 dark:text-teal-300",
  reasoning: "bg-violet-500/10 text-violet-700 dark:bg-violet-400/12 dark:text-violet-300",
};

/** Journal events that represent agent/background execution rather than human UI navigation noise. */
const AGENT_ACTIVITY_JOURNAL_KINDS: ReadonlySet<LiveActivityEvent["kind"]> = new Set([
  "connector_synced",
  "connector_sync_failed",
  "memory_saved",
]);

function resolveJournalEventVisual(event: LiveActivityEvent): {
  brand?: AgentActionBrand;
  icon: ActionVisualIconKey;
  subtitle: string;
} {
  const subject = (event.subject ?? "").toLowerCase().replace(/-/g, "_");
  switch (event.kind) {
    case "connector_connected":
    case "connector_disconnected":
    case "connector_synced":
    case "connector_sync_failed":
      if (subject === "gmail") return { brand: "gmail", icon: "mail", subtitle: "Connector" };
      if (subject === "google_calendar") return { brand: "calendar", icon: "calendar", subtitle: "Connector" };
      if (subject === "google_drive") return { brand: "drive", icon: "files", subtitle: "Connector" };
      return { icon: "connectors", subtitle: "Connector" };
    case "location_sharing_started":
    case "location_sharing_stopped":
    case "place_saved":
    case "place_removed":
    case "checked_in":
      return { icon: "location", subtitle: "Location" };
    case "connection_request_sent":
    case "connection_accepted":
    case "connection_removed":
      return { icon: "connections", subtitle: "Connections" };
    case "consent_approved":
    case "consent_declined":
    case "consent_revoked":
      return { icon: "consent", subtitle: "Consent" };
    case "profile_updated":
      return { icon: "profile", subtitle: "Profile" };
    case "pwm_reviewed":
    case "memory_saved":
      return { icon: "memory", subtitle: "Personal memory" };
    case "wallet_card_added":
    case "wallet_card_removed":
      return { icon: "wallet", subtitle: "Wallet" };
    case "section_opened": {
      if (subject.includes("mail") || subject === "gmail" || subject === "email") {
        return { icon: "mail", subtitle: "Workspace" };
      }
      if (subject.includes("calendar")) return { icon: "calendar", subtitle: "Workspace" };
      if (subject.includes("file") || subject.includes("document") || subject.includes("drive")) {
        return { icon: "files", subtitle: "Workspace" };
      }
      if (subject.includes("finance") || subject.includes("kai") || subject.includes("portfolio")) {
        return { icon: "finance", subtitle: "Workspace" };
      }
      if (subject.includes("wallet")) return { icon: "wallet", subtitle: "Workspace" };
      if (subject.includes("message") || subject.includes("chat") || subject.includes("feed")) {
        return { icon: "messages", subtitle: "Workspace" };
      }
      if (subject.includes("connect") || subject.includes("circle") || subject.includes("people")) {
        return { icon: "connections", subtitle: "Workspace" };
      }
      if (subject.includes("consent")) return { icon: "consent", subtitle: "Workspace" };
      if (subject.includes("location") || subject.includes("map")) {
        return { icon: "location", subtitle: "Workspace" };
      }
      if (subject.includes("world_model") || subject.includes("memory") || subject.includes("pkm") || subject.includes("wiki")) {
        return { icon: "memory", subtitle: "Workspace" };
      }
      if (subject.includes("profile") || subject.includes("account")) {
        return { icon: "profile", subtitle: "Workspace" };
      }
      if (subject.includes("goal") || subject.includes("todo") || subject.includes("task")) {
        return { icon: "goals", subtitle: "Workspace" };
      }
      if (subject.includes("browser") || subject.includes("web")) {
        return { icon: "web", subtitle: "Workspace" };
      }
      return { icon: "action", subtitle: "Workspace" };
    }
    default:
      return { icon: "action", subtitle: "Activity" };
  }
}

function ActionLogIconWell({
  brand,
  icon = "action",
  status,
}: {
  brand?: AgentActionBrand;
  icon?: ActionVisualIconKey;
  status?: AgentActionStatus;
}) {
  const isRunning = status === "running" || status === "waiting";
  const isIssue = status === "error" || status === "blocked";
  const Icon = ACTION_ICONS[icon] ?? Activity;
  return (
    <span
      data-action-log-icon={brand ?? icon}
      className={cn(
        "inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-transparent",
        isRunning
          ? "border-[color:var(--app-accent)]/20 bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]"
          : isIssue
            ? "border-amber-500/20 bg-amber-500/12 text-amber-700 dark:text-amber-300"
            : brand
              ? "border-black/[0.06] bg-[color:var(--app-card-surface-default-solid)] dark:border-white/[0.08] dark:bg-white/[0.05]"
              : ACTION_ICON_TONES[icon],
      )}
    >
      {brand ? (
        <ConnectorBrandMark brand={brand} size="sm" />
      ) : (
        <Icon aria-hidden="true" className="size-4 shrink-0" />
      )}
    </span>
  );
}

const activityTimeFormat = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

function formatDurationOrTime(params: {
  status: AgentActionStatus;
  durationMs?: number;
  atMs: number;
}): string {
  if (params.status === "running") return "Running";
  if (params.status === "waiting") return "Waiting";
  if (typeof params.durationMs === "number" && params.durationMs > 0) {
    if (params.durationMs < 1_000) return `${Math.round(params.durationMs)}ms`;
    return `${(params.durationMs / 1_000).toFixed(1)}s`;
  }
  if (Number.isFinite(params.atMs) && params.atMs > 0) {
    return activityTimeFormat.format(params.atMs);
  }
  return "Done";
}

function startOfLocalDay(nowMs: number): number {
  const date = new Date(nowMs);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function dayBucketLabel(atMs: number, todayStart: number): "Today" | "Yesterday" | "Earlier" {
  if (atMs >= todayStart) return "Today";
  if (atMs >= todayStart - 24 * 60 * 60_000) return "Yesterday";
  return "Earlier";
}

function SubstepStatusDot({ status }: { status: AgentActionStatus }) {
  if (status === "running") {
    return <Loader2 className="size-3 shrink-0 animate-spin text-[color:var(--app-accent)] motion-reduce:animate-none" aria-hidden />;
  }
  if (status === "waiting") {
    return <Clock className="size-3 shrink-0 text-amber-500" aria-hidden />;
  }
  if (status === "error" || status === "blocked") {
    return <AlertCircle className="size-3 shrink-0 text-destructive" aria-hidden />;
  }
  return <CheckCircle2 className="size-3 shrink-0 text-emerald-600" aria-hidden />;
}

function ExpandableActionRunRow({ run }: { run: AgentActionRun }) {
  const [expanded, setExpanded] = useState(run.status === "running");
  const hasSubsteps = run.substeps.length > 0;
  const isRunning = run.status === "running" || run.status === "waiting";
  const visualIcon: ActionVisualIconKey =
    run.category === "browser"
      ? "web"
      : run.category === "memory"
        ? "memory"
        : run.category === "consent"
          ? "consent"
          : run.icon;

  const leading = <ActionLogIconWell brand={run.brand} icon={visualIcon} status={run.status} />;
  const metaLabel = formatDurationOrTime({
    status: run.status,
    durationMs: run.durationMs,
    atMs: run.updatedAtMs,
  });

  if (!hasSubsteps) {
    return (
      <div
        data-testid={`action-log-run-${run.id}`}
        className="flex min-h-[52px] w-full items-center gap-3 px-3.5 py-2.5 text-left"
      >
        {leading}
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13.5px] font-medium leading-[1.3] text-foreground">
            {run.title}
          </p>
          {run.subtitle ? (
            <p className="mt-0.5 truncate text-[12px] leading-[1.35] text-muted-foreground">
              {run.subtitle}
            </p>
          ) : null}
        </div>
        <span
          className={cn(
            "shrink-0 font-mono text-[11.5px] tabular-nums",
            isRunning ? "font-medium text-[color:var(--app-accent)]" : "text-muted-foreground",
          )}
        >
          {metaLabel}
        </span>
      </div>
    );
  }

  return (
    <div data-testid={`action-log-run-${run.id}`} className="flex flex-col">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
        className="flex min-h-[52px] w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors duration-[120ms] hover:bg-foreground/[0.025] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {leading}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[13.5px] font-medium leading-[1.3] text-foreground">
              {run.title}
            </span>
            {run.substeps.length > 1 ? (
              <span
                aria-label={`${run.substeps.length} substeps`}
                className="shrink-0 rounded-full bg-foreground/[0.06] px-1.5 py-px text-[10.5px] font-medium tabular-nums text-muted-foreground dark:bg-white/[0.08]"
              >
                {run.substeps.length}
              </span>
            ) : null}
          </div>
          {run.subtitle ? (
            <p className="mt-0.5 truncate text-[12px] leading-[1.35] text-muted-foreground">
              {run.subtitle}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <span
            className={cn(
              "font-mono text-[11.5px] tabular-nums",
              isRunning ? "font-medium text-[color:var(--app-accent)]" : "text-muted-foreground",
            )}
          >
            {metaLabel}
          </span>
          <ChevronDown
            aria-hidden
            className={cn(
              "size-3.5 text-muted-foreground/75 transition-transform duration-[140ms]",
              expanded && "rotate-180",
            )}
          />
        </div>
      </button>
      {expanded ? (
        <ol
          aria-label={`${run.title} substeps`}
          data-testid={`action-log-substeps-${run.id}`}
          className="mb-3 ml-[30px] mr-3.5 space-y-2 pl-4 pt-0.5"
        >
          {run.substeps.map((sub: AgentActionSubstep) => (
            <li key={sub.id} className="flex items-start justify-between gap-2 text-xs leading-snug">
              <div className="flex min-w-0 items-start gap-2">
                <span className="mt-0.5 shrink-0">
                  <SubstepStatusDot status={sub.status} />
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">{sub.label}</span>
                    {sub.toolBadge ? (
                      <span
                        data-adk-tool-badge={sub.toolBadge}
                        className="rounded-md bg-foreground/[0.05] px-1.5 py-px text-[10px] text-muted-foreground dark:bg-white/[0.07]"
                      >
                        {humanizeToolBadge(sub.toolBadge)}
                      </span>
                    ) : null}
                    {sub.tag ? (
                      <span className="rounded-full bg-accent-surface px-1.5 py-px text-[10px] font-medium text-accent-strong">
                        {sub.tag}
                      </span>
                    ) : null}
                  </div>
                  {sub.summary && sub.summary !== sub.label ? (
                    <p className="mt-0.5 break-words text-muted-foreground">{sub.summary}</p>
                  ) : null}
                </div>
              </div>
              <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground/80">
                {formatDurationOrTime({
                  status: sub.status,
                  durationMs: sub.durationMs,
                  atMs: sub.atMs,
                })}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}

type UnifiedActionTimelineRow =
  | { kind: "run"; id: string; atMs: number; run: AgentActionRun }
  | {
      kind: "journal";
      id: string;
      atMs: number;
      title: string;
      subtitle: string;
      brand?: AgentActionBrand;
      icon: ActionVisualIconKey;
    };

function OneActivityWorkspace({
  ownerId,
  active,
  isVaultUnlocked,
  sessionActions = [],
}: {
  ownerId: string;
  active: boolean;
  isVaultUnlocked: boolean;
  sessionActions?: readonly OneSessionActionEntry[];
}) {
  const [journalTick, setJournalTick] = useState(0);
  const [actionLogTick, setActionLogTick] = useState(0);
  const [visibleCount, setVisibleCount] = useState(ACTION_LOG_CHUNK_SIZE);
  const [loadingMore, setLoadingMore] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const initialHydratedRef = useRef(false);

  useEffect(() => {
    if (!active) return;
    const unsubJournal = subscribeLiveActivity(() => setJournalTick((value) => value + 1));
    const unsubActionLog = subscribeAgentActionLog(() => setActionLogTick((value) => value + 1));
    return () => {
      unsubJournal();
      unsubActionLog();
    };
  }, [active]);

  useEffect(() => {
    if (!active || !isVaultUnlocked || !ownerId || initialHydratedRef.current) return;
    initialHydratedRef.current = true;
    void loadNextAgentActionLogPage(ownerId, ACTION_LOG_CHUNK_SIZE);
  }, [active, isVaultUnlocked, ownerId]);

  const { runs: storedRuns, hasMoreEncryptedChunks } = useMemo(() => {
    void actionLogTick;
    if (!isVaultUnlocked || !ownerId) {
      return { runs: [] as readonly AgentActionRun[], hasMoreEncryptedChunks: false };
    }
    return peekAgentActionRuns(ownerId);
  }, [actionLogTick, isVaultUnlocked, ownerId]);

  const journalEvents = useMemo(() => {
    void journalTick;
    if (!isVaultUnlocked || !ownerId) return [];
    // Activity shows agent executions & automated sync/memory outcomes only;
    // passive human navigation (e.g. opening/closing workspaces) is excluded.
    return peekLiveActivity(ownerId, 200).filter((event) =>
      AGENT_ACTIVITY_JOURNAL_KINDS.has(event.kind),
    );
  }, [isVaultUnlocked, journalTick, ownerId]);

  const unifiedRows = useMemo<readonly UnifiedActionTimelineRow[]>(() => {
    const rows: UnifiedActionTimelineRow[] = [];
    const coveredStepIds = new Set<string>();

    for (const run of storedRuns) {
      rows.push({ kind: "run", id: `run:${run.id}`, atMs: run.updatedAtMs, run });
      for (const sub of run.substeps) coveredStepIds.add(sub.id);
    }

    // Fallback for any in-flight live calls or turns before the encrypted store records them.
    const unrecordedSessionSteps = sessionActions.filter(
      (step) => !coveredStepIds.has(step.id) && !coveredStepIds.has(step.id.replace(/^live-/, "")),
    );
    if (unrecordedSessionSteps.length > 0) {
      const liveRun: AgentActionRun = {
        v: 1,
        id: "live-session",
        streamId: "live",
        seq: 0,
        category: "chat",
        title:
          unrecordedSessionSteps.length === 1
            ? unrecordedSessionSteps[0]!.message || unrecordedSessionSteps[0]!.label
            : `Current session · ${unrecordedSessionSteps.length} steps`,
        subtitle:
          unrecordedSessionSteps.length === 1
            ? unrecordedSessionSteps[0]!.label
            : unrecordedSessionSteps[0]!.message,
        icon: unrecordedSessionSteps[0]!.icon ?? "action",
        status: unrecordedSessionSteps.some((s) => s.status === "running")
          ? "running"
          : unrecordedSessionSteps.some((s) => s.status === "waiting")
            ? "waiting"
            : "done",
        startedAtMs: unrecordedSessionSteps.at(-1)!.createdAtMs,
        updatedAtMs: unrecordedSessionSteps[0]!.createdAtMs,
        durationMs:
          unrecordedSessionSteps.length === 1
            ? unrecordedSessionSteps[0]!.durationMs
            : unrecordedSessionSteps.reduce(
                (sum, step) =>
                  sum + (typeof step.durationMs === "number" && step.durationMs > 0 ? step.durationMs : 0),
                0,
              ) || undefined,
        substeps:
          unrecordedSessionSteps.length > 1
            ? unrecordedSessionSteps.map((step) => ({
                id: step.id,
                label: step.label,
                summary: step.message || step.label,
                tag: step.tag,
                icon: step.icon ?? "action",
                status: step.status,
                durationMs: step.durationMs,
                atMs: step.createdAtMs,
              }))
            : [],
      };
      rows.push({ kind: "run", id: "run:live-session", atMs: liveRun.updatedAtMs, run: liveRun });
    }

    for (const event of journalEvents) {
      const line = describeLiveActivity(event);
      const title = event.count > 1 ? `${line} · ${event.count}×` : line;
      const visual = resolveJournalEventVisual(event);
      rows.push({
        kind: "journal",
        id: `journal:${event.id}`,
        atMs: event.lastAt,
        title,
        subtitle: visual.subtitle,
        brand: visual.brand,
        icon: visual.icon,
      });
    }

    rows.sort((a, b) => b.atMs - a.atMs);
    return rows;
  }, [journalEvents, sessionActions, storedRuns]);

  const visibleRows = unifiedRows.slice(0, visibleCount);
  const canLoadMore = visibleCount < unifiedRows.length || hasMoreEncryptedChunks;
  const hasLiveRun =
    sessionActions.some((step) => step.status === "running") ||
    storedRuns.some((run) => run.status === "running");

  const handleLoadMore = async () => {
    if (loadingMore || !canLoadMore) return;
    setLoadingMore(true);
    try {
      if (hasMoreEncryptedChunks && visibleCount + ACTION_LOG_CHUNK_SIZE >= storedRuns.length) {
        await loadNextAgentActionLogPage(ownerId, ACTION_LOG_CHUNK_SIZE);
      }
      setVisibleCount((current) => current + ACTION_LOG_CHUNK_SIZE);
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    if (!active || !canLoadMore || typeof IntersectionObserver === "undefined") return;
    const node = sentinelRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void loadNextAgentActionLogPage(ownerId, ACTION_LOG_CHUNK_SIZE).finally(() => {
            setVisibleCount((current) => current + ACTION_LOG_CHUNK_SIZE);
          });
        }
      },
      { rootMargin: "120px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [active, canLoadMore, ownerId]);

  const todayStart = startOfLocalDay(Date.now());
  const groupedByDay = useMemo(() => {
    const sections: Array<{ label: "Today" | "Yesterday" | "Earlier"; items: UnifiedActionTimelineRow[] }> = [];
    for (const row of visibleRows) {
      const bucket = dayBucketLabel(row.atMs, todayStart);
      const last = sections.at(-1);
      if (last && last.label === bucket) {
        last.items.push(row);
      } else {
        sections.push({ label: bucket, items: [row] });
      }
    }
    return sections;
  }, [todayStart, visibleRows]);

  return (
    <div className={styles.activity} data-testid="one-activity-workspace">
      <section className="flex flex-col gap-2.5" aria-label="Action logs" data-testid="one-activity-action-logs">
        <div className={styles.sectionHeading}>
          <div className="flex items-center gap-2">
            <h3 data-app-pane-section-label>Agent activity</h3>
            {hasLiveRun ? (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-[color:var(--app-accent-tint)] px-2 py-0.5 text-[11px] font-medium text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]">
                <span className="size-1.5 rounded-full bg-[color:var(--app-accent)] motion-safe:animate-pulse" aria-hidden />
                Live
              </span>
            ) : null}
          </div>
        </div>

        {groupedByDay.length > 0 ? (
          <div className="space-y-3">
            {groupedByDay.map((section) => (
              <div key={section.label} className="space-y-1.5">
                {groupedByDay.length > 1 || section.label !== "Today" ? (
                  <p className="px-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-muted-foreground/80">
                    {section.label}
                  </p>
                ) : null}
                <div className="divide-y divide-[color:var(--app-separator)]/65 overflow-hidden rounded-2xl border border-[color:var(--app-separator)]/80 bg-[color:var(--app-card-surface-default-solid)] dark:border-white/[0.09] dark:bg-[#0A0A0C]">
                  {section.items.map((row) =>
                    row.kind === "run" ? (
                      <ExpandableActionRunRow key={row.id} run={row.run} />
                    ) : (
                      <div
                        key={row.id}
                        className="flex min-h-[52px] w-full items-center gap-3 px-3.5 py-2.5 text-left"
                      >
                        <ActionLogIconWell brand={row.brand} icon={row.icon} />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[13.5px] font-medium leading-[1.3] text-foreground">
                            {row.title}
                          </p>
                          <p className="mt-0.5 truncate text-[12px] leading-[1.35] text-muted-foreground">
                            {row.subtitle}
                          </p>
                        </div>
                        <time
                          className="shrink-0 font-mono text-[11.5px] tabular-nums text-muted-foreground"
                          dateTime={new Date(row.atMs).toISOString()}
                        >
                          {activityTimeFormat.format(row.atMs)}
                        </time>
                      </div>
                    ),
                  )}
                </div>
              </div>
            ))}
            {canLoadMore ? (
              <div
                ref={sentinelRef}
                data-testid="action-log-lazy-sentinel"
                className="flex justify-center pt-1"
              >
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void handleLoadMore()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground disabled:opacity-50"
                >
                  {loadingMore ? (
                    <>
                      <Loader2 className="size-3 animate-spin" aria-hidden />
                      Loading earlier activity…
                    </>
                  ) : (
                    "Load earlier activity"
                  )}
                </button>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-separator)] bg-[color:var(--app-card-surface-default-solid)] px-4 py-5 text-center">
            <p className="text-[13.5px] font-medium text-foreground">
              No actions recorded in this session yet.
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Tool executions, browser sessions, and memory updates record here live.
            </p>
          </div>
        )}
      </section>
    </div>
  );
}

type OneAgentProfileProps = {
  closedScope?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  surfaceControl?: ReactNode;
  modelControl?: ReactNode;
  nativeReady?: boolean;
  presenceState?: OnePresenceState;
  sessionActions?: readonly OneSessionActionEntry[];
};

/** Rich One content uses the existing owned content plane, not a second
 * two-row menu. Native owns the header; the shared body owns Activity, Tasks, and Profile. */
function NativeOneAgentProfile({
  open,
  onOpenChange,
  surfaceControl,
  modelControl,
  nativeReady = false,
  presenceState = "connected",
  sessionActions,
}: OneAgentProfileProps) {
  const { user, userId } = useAuth();
  const profileName = useOneDisplayName(open && nativeReady);
  const context = JSON.stringify([userId, snapshotVaultSessionEpoch(), "one-profile"]);
  const todoBack = useRef<(() => boolean) | null>(null);
  const close = () => onOpenChange(false);
  return (
    <NativeFeaturePage
      pane
      open={open && nativeReady && !!user}
      title={profileName}
      owner={userId}
      context={context}
      backLabel="Back to Chat"
      closeLabel="Close One profile"
      bodyClassName={styles.nativeBody}
      onBack={() => {
        if (!todoBack.current?.()) close();
      }}
      onClose={close}
    >
      <OneProfileContent
        open={open && nativeReady}
        onOpenChange={onOpenChange}
        surfaceControl={surfaceControl}
        modelControl={modelControl}
        presenceState={presenceState}
        sessionActions={sessionActions}
        onTodoBackChange={(handler) => {
          todoBack.current = handler;
        }}
      />
    </NativeFeaturePage>
  );
}

export function OneAgentProfileSheet(props: OneAgentProfileProps) {
  useInterfaceRevision();
  return nativeDrawersPlatformEligible() ? (
    <NativeOneAgentProfile {...props} />
  ) : (
    <WebOneAgentProfile {...props} />
  );
}

const WebOneAgentProfile = memo(function WebOneAgentProfile({
  open,
  onOpenChange,
  triggerRef,
  surfaceControl,
  modelControl,
  presenceState = "connected",
  sessionActions,
}: OneAgentProfileProps) {
  const todoBack = useRef<(() => boolean) | null>(null);
  const closePointerActivationRef = useRef(0);
  const titleId = useId();
  const descriptionId = useId();
  return (
    <RetainedSidePane
      open={open}
      onOpenChange={onOpenChange}
      side="right"
      keepMounted
      ariaLabelledBy={titleId}
      ariaDescribedBy={descriptionId}
      overlayClassName={SIDE_PANE_SHEET_OVERLAY_CLASSNAME}
      className={cn(SIDE_PANE_SHEET_SURFACE_CLASSNAME, styles.sheet)}
      onEscapeKeyDown={(event) => {
        if (todoBack.current?.()) event.preventDefault();
      }}
      onCloseAutoFocus={(event) => {
        if (triggerRef?.current?.isConnected) {
          event.preventDefault();
          triggerRef.current.focus();
        }
      }}
    >
      <div
        className={cn(
          "app-side-pane-close profile-pane-close absolute z-10 flex size-11 items-center justify-center",
          headerStyles.closeSlot,
        )}
      >
        <ShellActionSurface
          type="button"
          aria-label="Close One profile"
          onPointerDown={(event) => {
            if (!isPrimarySidePanePointerDown(event)) return;
            event.preventDefault();
            event.stopPropagation();
            closePointerActivationRef.current = recordSidePanePointerToggle("right");
            appHaptic("light");
            onOpenChange(false);
          }}
          onClick={(event) => {
            if (
              isDuplicateSidePaneClick(event, closePointerActivationRef.current) ||
              isCrossControlSidePaneGhostClick(event, "right")
            ) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            appHaptic("light");
            onOpenChange(false);
          }}
          className={headerStyles.action}
          contentClassName={headerStyles.glyph}
          rippleClassName={headerStyles.ripple}
        >
          <X className="size-[22px]" aria-hidden />
        </ShellActionSurface>
      </div>
      <p id={descriptionId} data-slot="sheet-description" className="sr-only">
        One agent activity, tasks, and approvals.
      </p>
      <OneProfileContent
        open={open}
        onOpenChange={onOpenChange}
        surfaceControl={surfaceControl}
        modelControl={modelControl}
        presenceState={presenceState}
        sessionActions={sessionActions}
        sheet
        titleId={titleId}
        onTodoBackChange={(handler) => {
          todoBack.current = handler;
        }}
      />
    </RetainedSidePane>
  );
}, (previous, next) =>
  !previous.open && !next.open && next.closedScope !== undefined &&
  previous.closedScope === next.closedScope &&
  previous.triggerRef === next.triggerRef && previous.onOpenChange === next.onOpenChange
);

const ONE_PROFILE_TAB_ORDER = ["activity", "todo", "approvals"] as const;

function ApprovalButton({ action, locked, run }: {
  action: FeedActionButton;
  locked: boolean;
  run: () => void;
}) {
  const { activate, disarm, ariaLabel, label } = useArmedAction();
  useEffect(() => {
    if (locked || action.disabled) disarm();
  }, [locked, action.disabled, disarm]);

  return (
    <button
      type="button"
      disabled={action.disabled || locked}
      aria-label={action.confirm ? ariaLabel(action.label) : action.label}
      onClick={() => action.confirm ? activate(run) : run()}
      className={cn(
        "inline-flex min-h-11 min-w-11 max-w-full items-center justify-center rounded-full px-3 py-1 text-[12px] font-medium [overflow-wrap:anywhere] active:opacity-75 disabled:opacity-50",
        action.tone === "success" || action.tone === "primary"
          ? "bg-[color:var(--app-accent)] text-white"
          : action.tone === "danger"
            ? "bg-destructive/10 text-destructive"
            : "bg-[color:var(--app-neutral-fill)] text-foreground",
      )}
    >
      {action.confirm ? label(action.label) : action.label}
    </button>
  );
}

function ApprovalUnavailable() {
  return <p role="status" className="px-4 py-3 text-sm text-muted-foreground">This request couldn’t be displayed.</p>;
}

function ApprovalActionRow({
  item,
  onNavigate,
}: {
  item: FeedActionable;
  onNavigate: () => void;
}) {
  const [status, setStatus] = useState<"ready" | "busy" | "uncertain">("ready");
  const pending = useRef(false);
  const Icon = item.icon;
  const actions = item.phoneActions ?? item.actions;
  if (!Icon || typeof item.title !== "string" || !item.title.trim() ||
      typeof item.description !== "string" ||
      (item.sourceLabel != null && typeof item.sourceLabel !== "string") ||
      (item.href != null && (typeof item.href !== "string" || !normalizeInternalRouteHref(item.href))) ||
      !Array.isArray(actions) || actions.some(action =>
        typeof action?.key !== "string" || !action.key.trim() ||
        typeof action.label !== "string" || !action.label.trim() ||
        typeof action.run !== "function" ||
        (action.confirm !== undefined && typeof action.confirm !== "boolean") ||
        (action.disabled !== undefined && typeof action.disabled !== "boolean")
      )) return <ApprovalUnavailable />;
  const primaryActions = actions.slice(0, 2);
  const run = async (action: FeedActionButton) => {
    if (pending.current || status !== "ready" || action.disabled) return;
    pending.current = true;
    setStatus("busy");
    try {
      await action.run();
      pending.current = false;
      setStatus("ready");
    } catch {
      // A failed response cannot tell us whether the decision was applied.
      setStatus("uncertain");
    }
  };

  const canExpand = Boolean(item.description || item.href || primaryActions.length);
  const summary = (
    <>
      <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]">
        <Icon className="size-4 shrink-0" aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <span className="block text-[13.5px] font-medium leading-[1.3] text-foreground">
          {item.title}
        </span>
        {item.sourceLabel ? (
          <span className="mt-0.5 block text-[11px] font-medium text-muted-foreground">
            {item.sourceLabel}
          </span>
        ) : null}
      </span>
      {canExpand && <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
    </>
  );

  return (
    <Collapsible data-testid={`one-approval-row-${item.id}`} className="min-w-0 px-3">
      {canExpand ? (
        <CollapsibleTrigger className={styles.approvalSummary}>{summary}</CollapsibleTrigger>
      ) : (
        <div className={styles.approvalSummary}>{summary}</div>
      )}
      <CollapsibleContent className={styles.approvalDetails}>
        <div className="flex min-w-0 flex-col gap-3 pb-3">
          {item.description ? (
            <p className="text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
              {item.description}
            </p>
          ) : null}
          {item.href && primaryActions.length === 0 ? (
            <Link
              href={item.href}
              onClick={onNavigate}
              className="inline-flex min-h-11 min-w-11 items-center justify-center gap-0.5 rounded-full bg-[color:var(--app-neutral-fill)] px-3 text-xs font-medium"
            >
              Review
              <ChevronRight className="size-3.5" aria-hidden />
            </Link>
          ) : null}
          {status === "uncertain" ? (
            <p role="alert" className="text-sm text-muted-foreground">
              We couldn’t confirm the result. Reopen Approvals to check the request.
            </p>
          ) : primaryActions.length > 0 ? (
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {primaryActions.map((action) => (
                <ApprovalButton
                  key={action.key}
                  action={action}
                  locked={status === "busy"}
                  run={() => void run(action)}
                />
              ))}
            </div>
          ) : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function OneApprovalsWorkspace({
  active,
  onNavigate,
}: {
  active: boolean;
  onNavigate: () => void;
}) {
  const { actionables, loading, error, retry, inventoryIncomplete } = useFeedActionables({
    enabled: active,
    allPending: true,
  });
  const [retrying, setRetrying] = useState(false);
  const refresh = async () => {
    setRetrying(true);
    try {
      await retry();
    } catch {
      // The failed source still owns the warning. Never replay a decision.
    } finally {
      setRetrying(false);
    }
  };
  const pendingApprovals = useMemo(
    () =>
      actionables.filter(
        (entry) =>
          entry?.feedVisibility !== "routine" &&
          (!Array.isArray(entry?.actions) || entry.feedVisibility === "decision" ||
            entry.actions.length > 0 ||
            Boolean(entry.href)),
      ),
    [actionables],
  );

  return (
    <div className={styles.profile} data-testid="one-approvals-workspace">
      <section aria-label="Pending approvals" className="min-w-0">
        <SettingsGroup
          embedded
          separatorInset
          title={
            pendingApprovals.length > 0
              ? `Pending approvals (${pendingApprovals.length})`
              : "Pending approvals"
          }
          titleAction={
            <Link
              href={ROUTES.CONSENTS}
              onClick={onNavigate}
              className="ui-text-trailing-action inline-flex min-h-11 items-center rounded-md px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Access
            </Link>
          }
          testId="one-approvals-group"
        >
          {error ? (
            <div role="status" className="flex flex-wrap items-center justify-between gap-1 px-4 py-2 text-sm">
              <span>Some requests couldn’t be refreshed.</span>
              <button
                type="button"
                className="min-h-11 rounded-md px-2 font-medium text-[color:var(--app-accent-deep)] active:opacity-75 dark:text-[color:var(--app-accent-bright)]"
                disabled={loading || retrying}
                onClick={() => void refresh()}
              >
                Retry
              </button>
            </div>
          ) : inventoryIncomplete ? (
            <p role="status" className="px-4 py-3 text-sm text-muted-foreground">
              Open Access to check for other requests.
            </p>
          ) : null}
          {pendingApprovals.length > 0 ? (
            pendingApprovals.map((entry, index) =>
              typeof entry?.id !== "string" || !entry.id.trim() || !Array.isArray(entry.actions) ? (
                <ApprovalUnavailable key={index} />
              ) : (
                <ChatAuxiliarySectionErrorBoundary
                  key={entry.id}
                  section="approval"
                  resetKey={entry.sortAt}
                  fallback={<ApprovalUnavailable />}
                >
                  <ApprovalActionRow item={entry} onNavigate={onNavigate} />
                </ChatAuxiliarySectionErrorBoundary>
              ),
            )
          ) : loading ? (
            <div className="px-4 py-4 text-[13px] text-muted-foreground">
              Checking pending approvals…
            </div>
          ) : !error && !inventoryIncomplete ? (
            <div className="px-4 py-5 text-center">
              <p className="text-[13.5px] font-medium text-foreground">
                No approvals waiting.
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Background agent actions and access requests needing your sign-off appear here.
              </p>
            </div>
          ) : null}
        </SettingsGroup>
      </section>

      <LiveMirrorPreview onNavigate={onNavigate} />
    </div>
  );
}

/** One content model and hierarchy across renderers; Feed stays strictly on its
 * dedicated bottom-bar route while One's character pane hosts live Activity, Tasks, and Approvals. */
function OneProfileContent({
  open,
  onOpenChange,
  surfaceControl,
  modelControl,
  presenceState = "connected",
  sessionActions,
  sheet = false,
  titleId,
  onTodoBackChange,
}: OneAgentProfileProps & {
  sheet?: boolean;
  titleId?: string;
  onTodoBackChange?: (handler: (() => boolean) | null) => void;
}) {
  const { user, userId } = useAuth();
  const profileName = useOneDisplayName(open);
  const { vaultKey, vaultOwnerToken, isVaultUnlocked } = useVault();
  const [tab, setTab] = useState("activity");
  const [todoDetailOpen, setTodoDetailOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeTabIndex = Math.max(
    0,
    ONE_PROFILE_TAB_ORDER.indexOf(tab as (typeof ONE_PROFILE_TAB_ORDER)[number]),
  );
  const changeTab = (value: string) => {
    setTab(value);
    if (value !== "todo") setTodoDetailOpen(false);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };

  let activity: ReactNode = (
    <p className={styles.notice}>Sign in to view agent activity.</p>
  );
  if (open && tab === "activity" && user && userId) {
    activity = (
      <OneActivityWorkspace
        key={userId}
        ownerId={userId}
        active={open && tab === "activity"}
        isVaultUnlocked={isVaultUnlocked}
        sessionActions={sessionActions}
      />
    );
  }

  let todo: ReactNode = (
    <p className={styles.notice}>Sign in to view your to-do list.</p>
  );
  if (open && tab === "todo" && user && userId) {
    todo = (
      <div className={styles.todoPanel}>
        <OneTodoPreview
          key={userId}
          user={user}
          ownerId={userId}
          vaultKey={vaultKey}
          vaultOwnerToken={vaultOwnerToken}
          isVaultUnlocked={isVaultUnlocked}
          onDetailBackChange={onTodoBackChange}
          onDetailModeChange={setTodoDetailOpen}
        />
      </div>
    );
  }

  let approvals: ReactNode = (
    <p className={styles.notice}>Sign in to review pending approvals.</p>
  );
  if (open && tab === "approvals" && user && userId) {
    approvals = (
      <OneApprovalsWorkspace
        key={userId}
        active={open && tab === "approvals"}
        onNavigate={() => onOpenChange(false)}
      />
    );
  }

  return (
    <div
      className={styles.content}
      data-todo-detail={todoDetailOpen ? "true" : undefined}
    >
      <div className={cn(styles.hero, sheet && styles.heroWithClose)}>
        <div className={styles.heroIdentity}>
          <div className={styles.avatar}>
            <OnePresenceAvatar
              state={presenceState}
              presentation="profile"
              className={styles.artwork}
            />
          </div>
          <div className={styles.heroCopy}>
            <div className={styles.titleRow}>
              <h2
                id={sheet ? titleId : undefined}
                data-slot={sheet ? "sheet-title" : undefined}
                className={styles.title}
              >
                {profileName}
              </h2>
              <div className={styles.presenceSlot}>
                <OneAgentPresenceForOwner
                  userId={userId}
                  compact
                  working={presenceState === "working"}
                />
              </div>
            </div>
            {open && userId && isVaultUnlocked && vaultKey && vaultOwnerToken ? (
              <div className={styles.renameRow}>
                <OneNameDialog key={userId} userId={userId} vaultKey={vaultKey}
                  vaultOwnerToken={vaultOwnerToken} name={profileName} />
              </div>
            ) : null}
          </div>
        </div>
      </div>
      {surfaceControl || modelControl ? (
        <div className={cn(styles.modelControl, "flex flex-col gap-2.5")}>
          {surfaceControl}
          {modelControl}
        </div>
      ) : null}
      <Tabs value={tab} onValueChange={changeTab} className={styles.tabs}>
        <div className={styles.tabRail}>
          <TabsList className={styles.tabList} aria-label="One agent sections">
            <span
              aria-hidden="true"
              className={styles.tabIndicator}
              style={{ transform: `translate3d(${activeTabIndex * 100}%, 0, 0)` }}
            />
            <TabsTrigger
              value="activity"
              className={styles.tabTrigger}
              onPointerDown={(event) => {
                if (isPrimarySidePanePointerDown(event) && tab !== "activity") {
                  changeTab("activity");
                }
              }}
            >
              <Activity aria-hidden /> Activity
            </TabsTrigger>
            <TabsTrigger
              value="todo"
              className={styles.tabTrigger}
              onPointerDown={(event) => {
                if (isPrimarySidePanePointerDown(event) && tab !== "todo") {
                  changeTab("todo");
                }
              }}
            >
              <ClipboardList aria-hidden /> Tasks
            </TabsTrigger>
            <TabsTrigger
              value="approvals"
              data-approvals-tab=""
              className={styles.tabTrigger}
              onPointerDown={(event) => {
                if (isPrimarySidePanePointerDown(event) && tab !== "approvals") {
                  changeTab("approvals");
                }
              }}
            >
              <ShieldCheck aria-hidden /> Approvals
            </TabsTrigger>
          </TabsList>
        </div>
        <div ref={scrollRef} className={styles.scroll} data-one-profile-scroll>
          <TabsContent value="activity">
            {open && tab === "activity" && user && userId && isVaultUnlocked && vaultKey && vaultOwnerToken ? (
              <BrowserTabManager ownerId={userId} onOpenPreview={() => onOpenChange(false)} />
            ) : null}
            {activity}
          </TabsContent>
          <TabsContent value="todo">{todo}</TabsContent>
          <TabsContent value="approvals">{approvals}</TabsContent>
        </div>
      </Tabs>
    </div>
  );
}
