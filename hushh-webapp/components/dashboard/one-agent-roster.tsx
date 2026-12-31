"use client";

import Link from "next/link";
import { memo, useEffect, useMemo, useState, type CSSProperties } from "react";

import {
  CaretRightIcon,
  GridIcon,
  ListIcon,
  SearchIcon,
} from "@/components/icons/ui";
import { OneRosterAgentIcon } from "@/components/icons/agents/one-roster-agent-icon";
import { AgentSectionIcon } from "@/components/app-ui/agent-section-icon";
import { SearchClearButton } from "@/components/app-ui/search-clear-button";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { PageTitle } from "@/components/app-ui/typography";
import { snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import {
  customCapabilityIcon,
  getOneSetupCapability,
  isOneCapabilityEnabled,
  ONE_CAPABILITIES,
  type OneCapabilityIcon,
  type OneCapabilityTone,
} from "@/lib/onboarding/one-capabilities";
import {
  getCapabilityStatusDisplay,
  isCapabilityOnboarded,
  type CapabilityStatusTone,
} from "@/lib/onboarding/capability-status-display";
import { getCapabilitySetupCopy } from "@/lib/onboarding/capability-setup-copy";
import { compareOneRosterDisplayOrder } from "@/lib/onboarding/roster-display-order";
import { buildOneSetupCapabilityRoute, ROUTES } from "@/lib/navigation/routes";
import { OneSetupCompletionHintService } from "@/lib/services/one-setup-completion-hint-service";
import { PreVaultUserStateService } from "@/lib/services/pre-vault-user-state-service";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { countGoalsActionsFromDomain } from "@/lib/goals/goals-action-count";
import { useConsentPendingSummaryCount } from "@/lib/consent/use-consent-pending-summary-count";
import { usePrivateMailSession } from "@/lib/mail/private-mail-session";
import {
  markdownMemoryToAgentContext,
  peekMarkdownMemory,
  subscribeMarkdownMemory,
} from "@/lib/pkm/markdown-memory";
import {
  hasQueuedLocationStop,
  subscribeLocationStopQueue,
} from "@/lib/location/pending-stops";
import type { OneLocationState } from "@/lib/one-location/types";
import type { KaiHomeInsightsV2, KaiHomeMover } from "@/lib/services/api-service";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import { readCachedIdentityVerificationStatus } from "@/lib/services/identity-verification-service";
import type { CapabilityStatus } from "@/lib/services/capability-setup-state-service";
import type { RiaHomeResponse } from "@/lib/services/ria-service";
import { TODO_LIST_PKM_DOMAIN } from "@/lib/services/todo-list-pkm-service";
import { cn } from "@/lib/utils";

export type OneAgentMode = {
  id: string;
  title: string;
  description: string;
  href: string;
  icon: OneCapabilityIcon;
  statusTone: CapabilityStatusTone;
  /**
   * Computed but not currently rendered -- greyscale-until-onboarded icons
   * were reverted (icons stay full color regardless of setup state) pending
   * further product direction. Kept so the icon treatment is a one-line
   * change to bring back, not a rebuild.
   */
  isOnboarded: boolean;
  primaryMetric: {
    value: string;
    label: string;
  };
  paletteIndex: number;
  tone: OneCapabilityTone;
  isExploreOnly: boolean;
};

export type AgentMetric = OneAgentMode["primaryMetric"];
type AgentRosterView = "grid" | "list";
type AgentMetricTone = "default" | "positive" | "accent" | "warning" | "muted";

/**
 * Counts distinct live outbound location recipients for this owner.
 * Excludes self-shares, expired grants, received grants, and locally queued stops
 * so the Dashboard Location tile never shows phantom or self shares.
 */
function countLiveOutboundLocationShares(
  location: OneLocationState | null | undefined,
  userId?: string | null,
): number {
  const grants = location?.ownerGrants ?? [];
  if (!grants.length) return 0;
  const nowMs = Date.now();
  const activeKeys = new Set<string>();
  grants.forEach((grant, index) => {
    if (grant.revokedAt || (userId && grant.ownerUserId !== userId)) return;
    if (!/^(active|shared|granted)$/i.test(String(grant.status).trim())) return;
    if (
      grant.ownerUserId &&
      grant.recipientUserId &&
      grant.ownerUserId === grant.recipientUserId
    ) {
      return;
    }
    if (userId && grant.recipientUserId && grant.recipientUserId === userId) {
      return;
    }
    if (grant.expiresAt) {
      const expiresMs = Date.parse(grant.expiresAt);
      if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) return;
    }
    if (userId && grant.id && hasQueuedLocationStop(userId, grant.id)) {
      return;
    }
    const dedupeKey =
      (grant.recipientUserId && grant.recipientUserId.trim()) ||
      (grant.id && grant.id.trim()) ||
      `grant-${index}`;
    activeKeys.add(dedupeKey);
  });
  return activeKeys.size;
}

/**
 * Returns true only when this person is actively sharing their location.
 * Received grants describe someone else's share and must not light up the
 * owner's roster entry as if the owner had an active outbound share.
 */
export function hasActiveLocationActivity(
  location: OneLocationState | null | undefined,
  userId?: string | null,
): boolean {
  return countLiveOutboundLocationShares(location, userId) > 0;
}

const AGENT_ROSTER_VIEW_STORAGE_KEY = "hushh:one-agent-roster-view";

/**
 * The roster only ever mounts client-side (its `/one` route renders a loader
 * until auth resolves, so it never server-renders with content). Reading the
 * persisted preference synchronously in the state initializer therefore has
 * no hydration-mismatch risk and lets the very first paint already be the
 * remembered view - eliminating a brief default-view flip on every return to
 * `/one`.
 */
function readPersistedRosterView(): AgentRosterView {
  if (typeof window === "undefined") return "grid";
  try {
    const persisted = window.localStorage.getItem(
      AGENT_ROSTER_VIEW_STORAGE_KEY,
    );
    return persisted === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

function requestMetric(count: number): AgentMetric {
  return { value: String(count), label: count === 1 ? "request" : "requests" };
}

function positiveNumber(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function formatWinnerPercent(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const percent = value;
  const digits = Math.abs(percent) >= 10 ? 1 : 2;
  return `${percent >= 0 ? "+" : ""}${percent.toFixed(digits)}%`;
}

function countCollection(value: unknown): number | null {
  if (Array.isArray(value)) return value.length;
  return positiveNumber(value);
}

function canonicalMarketPayload(userId: string): KaiHomeInsightsV2 | null {
  const cache = CacheService.getInstance();
  // The roster describes the overall market leader, not the newest arbitrary
  // symbol-scoped Finance response. A holdings/analysis cache can arrive after
  // the baseline and contain a different, partial universe; choosing by last
  // write made the `/one` KPI jump or show an unrelated percentage.
  return (
    cache.peek<KaiHomeInsightsV2>(
      CACHE_KEYS.KAI_MARKET_HOME_BASELINE(userId, 7),
    )?.data ??
    cache.peek<KaiHomeInsightsV2>(
      CACHE_KEYS.KAI_MARKET_HOME(userId, "default", 7),
    )?.data ??
    null
  );
}

function isPositiveMover(
  row: KaiHomeMover,
): row is KaiHomeMover & { change_pct: number } {
  return (
    typeof row?.symbol === "string" &&
    /^[A-Z][A-Z0-9.-]{0,9}$/i.test(row.symbol.trim()) &&
    typeof row.change_pct === "number" &&
    Number.isFinite(row.change_pct) &&
    row.change_pct > 0
  );
}

const savedMemoryCounts = new WeakMap<NonNullable<ReturnType<typeof peekMarkdownMemory>>, number>();

function locationAgeUnit(ageMs: number) {
  if (ageMs < 3_600_000) return { unit: 60_000, suffix: "m" };
  if (ageMs < 86_400_000) return { unit: 3_600_000, suffix: "h" };
  return { unit: 86_400_000, suffix: "d" };
}

/**
 * Read-only cache metrics for the One roster. These never trigger a fetch and
 * only expose existing, non-sensitive workspace summaries.
 */
export function resolveCachedAgentMetrics(
  userId: string | null | undefined,
  readsPaused = false,
): Record<string, AgentMetric> {
  if (!userId) return {};
  const cache = CacheService.getInstance();
  const metrics: Record<string, AgentMetric> = {};

  const owner = snapshotValidatedAuthSessionOwner();
  if (owner?.userId === userId && isOneCapabilityEnabled("identity-verification")) {
    const verification = readCachedIdentityVerificationStatus(owner)?.status;
    const label = verification === "verified" ? "Verified"
      : verification === "processing" ? "In review"
      : verification === "requires_input" ? "Continue verification"
      : "Verify identity";
    metrics["identity-verification"] = { value: "", label };
  }

  const market = canonicalMarketPayload(userId);
  const topMover = (market?.movers?.gainers ?? [])
    .filter(isPositiveMover)
    .sort(
      (left, right) => right.change_pct - left.change_pct,
    )[0];
  const moverSymbol = String(topMover?.symbol ?? "")
    .trim()
    .toUpperCase();
  if (moverSymbol) {
    metrics.finance = {
      value: moverSymbol,
      label: formatWinnerPercent(topMover?.change_pct) ?? "top mover",
    };
  }

  const riaHome = cache.peek<RiaHomeResponse>(
    CACHE_KEYS.RIA_HOME(userId),
  )?.data;
  const activeClients = positiveNumber(riaHome?.counts?.active_clients);
  if (activeClients !== null) {
    metrics.ria = {
      value: String(activeClients),
      label: activeClients === 1 ? "active client" : "active clients",
    };
  }

  const cachedMailAttention = positiveNumber(
    cache.peek<number>(`mail_attention_count_${userId}`)?.data,
  );
  if (cachedMailAttention !== null) {
    metrics.gmail = {
      value: String(cachedMailAttention),
      label: cachedMailAttention === 1 ? "action" : "actions",
    };
  }

  const pendingConsents = cache.peek<unknown[]>(
    CACHE_KEYS.PENDING_CONSENTS(userId),
  )?.data;
  if (Array.isArray(pendingConsents)) {
    metrics.consent = requestMetric(pendingConsents.length);
  }

  const location = !readsPaused && owner?.userId === userId
    ? cache.peek<OneLocationState>(CACHE_KEYS.ONE_LOCATION_STATE(userId))
    : null;
  if (location && Array.isArray(location.data?.ownerGrants) &&
      Number.isFinite(location.ageMs) && location.timestamp > 0 && location.timestamp <= Date.now()) {
    const count = countLiveOutboundLocationShares(location.data, userId);
    const { unit, suffix } = locationAgeUnit(location.ageMs);
    const age = Math.floor(location.ageMs / unit);
    metrics.location = {
      value: String(count),
      label: `${count === 1 ? "share" : "shares"} ${age || "<1"}${suffix} ago`,
    };
  }

  // Count the saved memories themselves. PKM metadata attribute totals span
  // every private domain, so they never matched what the owner had saved.
  const memory = peekMarkdownMemory(userId);
  if (memory) {
    let count = savedMemoryCounts.get(memory);
    if (count === undefined) {
      count = markdownMemoryToAgentContext(memory).totalAttributes;
      savedMemoryCounts.set(memory, count);
    }
    metrics.pkm = { value: String(count), label: "saved" };
  }

  const access = cache.peek<Record<string, unknown>>(
    CACHE_KEYS.DEVELOPER_ACCESS(userId),
  )?.data;
  const connectedSystems =
    countCollection(access?.connections) ??
    countCollection(access?.systems) ??
    countCollection(access?.items);
  if (connectedSystems !== null) {
    metrics["connected-systems"] = {
      value: String(connectedSystems),
      label: connectedSystems === 1 ? "connected" : "connected",
    };
  }

  const cachedGoalsDomain = cache.peek<Record<string, unknown>>(
    CACHE_KEYS.DOMAIN_DATA(userId, TODO_LIST_PKM_DOMAIN),
  )?.data;
  const cachedGoalsActions =
    countGoalsActionsFromDomain(cachedGoalsDomain) ??
    positiveNumber(cache.peek<number>(CACHE_KEYS.GOALS_ACTION_COUNT(userId))?.data);
  if (cachedGoalsActions !== null) {
    const normalized = Math.trunc(cachedGoalsActions);
    metrics.goals = {
      value: String(normalized),
      label: normalized === 1 ? "action" : "actions",
    };
  }

  return metrics;
}

function useCachedAgentMetrics(
  userId: string | null | undefined,
  readsPaused: boolean,
): Record<string, AgentMetric> {
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!userId) return;
    const unsubscribeMemory = subscribeMarkdownMemory(userId, () =>
      setRevision((current) => current + 1),
    );
    const unsubscribeCache = CacheService.getInstance().subscribe((event) => {
      const keys =
        event.type === "set"
          ? [event.key]
          : event.type === "invalidate" || event.type === "invalidate_user"
            ? event.keys
            : [];
      if (event.type === "clear" || keys.some((key) => key.includes(userId))) {
        setRevision((current) => current + 1);
      }
    });
    const unsubscribeStops = subscribeLocationStopQueue(() =>
      setRevision((current) => current + 1),
    );
    return () => {
      unsubscribeMemory();
      unsubscribeCache();
      unsubscribeStops();
    };
  }, [userId]);

  const metrics = resolveCachedAgentMetrics(userId, readsPaused);
  const label = metrics.location?.label;
  useEffect(() => {
    if (!userId || !label) return;
    const entry = CacheService.getInstance().peek(CACHE_KEYS.ONE_LOCATION_STATE(userId));
    if (!entry) return;
    const { unit } = locationAgeUnit(entry.ageMs);
    const next = entry.timestamp + (Math.floor(entry.ageMs / unit) + 1) * unit;
    const refresh = () => {
      if (!document.hidden && Date.now() >= next) setRevision((current) => current + 1);
    };
    const timer = setTimeout(refresh, next - Date.now());
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [userId, label, revision]);
  return metrics;
}

// AgentSectionIcon mounts the descriptor's component directly. Keep its type
// stable across metric updates so React can retain the existing SVG.
const RosterGlyph = memo(OneRosterAgentIcon);
const rosterIcons = new Map<string, OneCapabilityIcon>(
  ONE_CAPABILITIES.map(({ id, icon }) => [
    id,
    id === "goals"
      ? icon
      : customCapabilityIcon((props) => <RosterGlyph {...props} agentId={id} />),
  ]),
);

/**
 * Creating a vault finishes root setup, so for accounts on the chat journey it
 * says nothing about a feature. A new or reset account meets each one the first
 * time it is opened. Only a known "not-started" counts: a status still loading
 * must not send a connected person back to setup. Location introduces itself.
 */
function needsFirstSetup(capabilityId: string, status?: CapabilityStatus): boolean {
  return capabilityId !== "location" && status?.state === "not-started";
}

export function buildModes(
  statusById: Record<string, CapabilityStatus>,
  cachedMetrics: Record<string, AgentMetric>,
  setupDismissed: boolean,
  startsEachFeature: boolean,
): OneAgentMode[] {
  return ONE_CAPABILITIES.filter(
    (capability) =>
      capability.isVisibleOnRoster !== false &&
      isOneCapabilityEnabled(capability),
  ).map((capability, paletteIndex) => {
    const setupCapability = getOneSetupCapability(capability.id);
    const status = statusById[capability.id];
    const copy = setupCapability
      ? getCapabilitySetupCopy(capability.id)
      : undefined;
    const display =
      setupCapability && copy
        ? status
          ? getCapabilityStatusDisplay(status, {
              isExploreOnly: capability.isExploreOnly,
              actionLabel: copy.actionLabel,
              resumeActionLabel: copy.resumeActionLabel,
            })
          : { label: copy.actionLabel, tone: "action" as CapabilityStatusTone }
        : {
            label: capability.isExploreOnly ? "Explore" : "Open",
            tone: "action" as CapabilityStatusTone,
          };

    const isActionable =
      "isActionable" in display ? (display as any).isActionable : true;
    const opensSetup = Boolean(
      setupCapability &&
        (startsEachFeature ? needsFirstSetup(capability.id, status) : isActionable && !setupDismissed),
    );

    const primaryMetric =
      cachedMetrics[capability.id] ??
      (capability.id === "identity-verification"
        ? { value: "", label: "Verify identity" }
        : resolvePrimaryMetric({
            capabilityId: capability.id,
            status,
          }));

    return {
      id: capability.id,
      title: capability.title,
      description: capability.description,
      // Finished, skipped or already connected features open their workspace in
      // one tap. Accounts from before the chat journey also do so once their
      // root setup is dismissed; newer ones start each feature once.
      href: opensSetup
        ? capability.id === "finance"
          ? `${buildOneSetupCapabilityRoute(capability.id)}?from=${encodeURIComponent(ROUTES.ONE_HOME)}`
          : buildOneSetupCapabilityRoute(capability.id)
        : capability.href,
      icon: capability.icon,
      statusTone: display.tone,
      isOnboarded: isCapabilityOnboarded(status),
      primaryMetric,
      paletteIndex,
      tone: capability.tone,
      isExploreOnly: capability.isExploreOnly === true,
    };
  }).sort(compareOneRosterDisplayOrder);
}

/**
 * The roster's compact KPI is deliberately derived from an already-resolved
 * capability state. Cache-backed workspace summaries take precedence when
 * available; this fallback never invents product activity.
 */
function resolvePrimaryMetric({
  capabilityId,
  status,
}: {
  capabilityId: string;
  status?: CapabilityStatus;
}): OneAgentMode["primaryMetric"] {
  if (capabilityId === "location") return { value: "", label: "No data" };
  if (capabilityId === "consent") {
    if (!status || status.state === "unknown") {
      return { value: "--", label: "checking" };
    }
    return requestMetric(status.pendingCount);
  }

  if (!status || status.state === "unknown") {
    return { value: "--", label: "checking" };
  }

  if (status.pendingCount > 0) {
    return {
      value: String(status.pendingCount),
      label: status.pendingCount === 1 ? "review" : "reviews",
    };
  }

  if (capabilityId === "files" || capabilityId === "goals") {
    return { value: "0", label: "actions" };
  }

  // Connected Mail (in-progress OAuth without legacy onboarding finish) has 0
  // setup actions due; live attention/follow-up counts override via cachedMetrics.
  if (capabilityId === "gmail" && status.state === "in-progress") {
    return { value: "0", label: "actions" };
  }

  const actionsDue =
    status.state === "completed" || status.state === "skipped" ? 0 : 1;
  return {
    value: String(actionsDue),
    label: actionsDue === 1 ? "action" : "actions",
  };
}

function isZeroMetric(metric: AgentMetric): boolean {
  return Number(metric.value) === 0;
}

function resolveMetricTone(mode: OneAgentMode): AgentMetricTone {
  const metric = mode.primaryMetric;
  const isZero = isZeroMetric(metric);

  if (metric.value === "—") return "muted";

  if (mode.id === "finance") {
    return metric.label.endsWith("%") ? "default" : "muted";
  }

  if (mode.id === "location") {
    return "muted";
  }

  if (mode.id === "pkm") {
    return "default";
  }

  if (
    mode.id === "ria" ||
    mode.id === "gmail" ||
    mode.id === "email" ||
    mode.id === "consent" ||
    mode.id === "connected-systems" ||
    mode.id === "goals"
  ) {
    return isZero ? "muted" : "warning";
  }

  return mode.statusTone === "muted" ? "muted" : "default";
}

/**
 * The count itself is always primary text unless it is zero or unknown.
 *
 * A pending count used to paint its numeral orange (`warning` returned
 * #FF9500), so Advisor's "1 action" showed a gold 1 beside Calendar's and
 * Wallet's dark ones. Attention is carried by the number being non-zero and by
 * the row's own status, not by a one-off numeral colour, so `warning` now reads
 * like `default` and flips to the light token in dark mode.
 */
function metricValueClassName(tone: AgentMetricTone): string {
  if (tone === "positive") return "text-[#34C759]";
  if (tone === "accent") return "text-[color:var(--app-accent-deep)]";
  if (tone === "muted") return "text-[#8E8E93]";
  return "text-[#1D1D1F] dark:text-[#F5F5F7]";
}

function metricLabelClassName(tone: AgentMetricTone): string {
  if (tone === "positive") return "text-[#34C759]";
  if (tone === "accent") return "text-[color:var(--app-accent-deep)]";
  if (tone === "warning") return "text-[#8E8E93]";
  if (tone === "muted") return "text-[#8E8E93]";
  return "text-[#8E8E93]";
}

function AgentMetric({
  mode,
  compact = false,
  align = "right",
}: {
  mode: OneAgentMode;
  compact?: boolean;
  /**
   * `left`/`right` are the list-view alignments. `grid` is the dashboard card:
   * one centered line — value + label together at 12px — that never wraps or
   * clips.
   */
  align?: "right" | "left" | "grid";
}) {
  const isTopWinner =
    mode.id === "finance" && mode.primaryMetric.label.endsWith("%");
  const tone = resolveMetricTone(mode);
  const valueTone = isTopWinner ? "default" : tone;
  const labelTone = isTopWinner ? "positive" : tone;
  const isGrid = align === "grid";

  return (
    <span
      data-testid={isTopWinner ? "one-finance-top-winner-kpi" : undefined}
      className={cn(
        "inline-flex w-full min-w-0 items-baseline gap-1",
        isGrid
          ? "justify-center whitespace-nowrap text-center"
          : align === "left"
            ? "justify-start text-left"
            : "text-right",
        !isGrid &&
          (compact
            ? "max-w-full flex-wrap justify-center"
            : align === "left"
              ? "flex-wrap"
              : "justify-end whitespace-nowrap"),
      )}
    >
      <span
        data-ui-role="body-strong"
        data-profile-role="description"
        className={cn(
          "shrink-0 tabular-nums font-semibold tracking-normal text-one-action leading-4",
          metricValueClassName(valueTone),
        )}
      >
        {mode.primaryMetric.value}
      </span>
      <span
        data-ui-role="trailing-value"
        data-profile-role="description"
        className={cn(
          "min-w-0 font-normal tracking-normal text-one-caption leading-4",
          isGrid ? "break-words" : undefined,
          !isGrid &&
            (compact
              ? "whitespace-normal text-center [overflow-wrap:anywhere]"
              : "break-words"),
          metricLabelClassName(labelTone),
        )}
      >
        {mode.primaryMetric.label}
      </span>
    </span>
  );
}

function AgentGridItem({
  mode,
  onOpen,
  className,
}: {
  mode: OneAgentMode;
  onOpen?: (mode: OneAgentMode) => void;
  className?: string;
}) {
  return (
    <Link
      href={mode.href}
      prefetch={false}
      onClick={onOpen && ((event) => {
        event.preventDefault();
        onOpen(mode);
      })}
      data-no-route-transition={onOpen && "true"}
      data-profile-body-swipe=""
      aria-label={`Open ${mode.title}`}
      data-testid={`one-agent-tile-${mode.id}`}
      data-voice-control-id={mode.id === "identity-verification" ? "open_identity_verification_from_roster" : undefined}
      title={mode.description}
      className={cn(
        "group relative flex min-h-[82px] min-w-0 w-full flex-col items-center justify-start gap-1 overflow-hidden rounded-[14px] px-1 py-1.5 text-center sm:min-h-[96px] sm:gap-[7px] sm:px-1.5 sm:py-2",
        "transition-[background-color,opacity] duration-[120ms] ease-[var(--ease-out)]",
        "[@media(hover:hover)_and_(pointer:fine)]:hover:bg-[color:var(--app-neutral-fill)] active:bg-[color:var(--app-neutral-fill-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60 focus-visible:ring-inset motion-reduce:transition-none",
        className,
      )}
    >
      <AgentSectionIcon
        id={mode.id}
        icon={rosterIcons.get(mode.id) ?? mode.icon}
        tone={mode.tone}
        paletteIndex={mode.paletteIndex}
        // Greyscale-until-onboarded is reverted for now -- see isOnboarded's
        // own comment. Icons stay full color regardless of setup state.
        isActive
        size="roster-lg"
        treatment="profile"
        glyphContrast="default"
        className="relative z-10 transition-transform duration-[140ms] ease-[var(--ease-out)] motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:group-hover:-translate-y-[1px]"
      />
      <span className="relative z-10 flex w-full min-w-0 flex-col items-center gap-[1px] text-center sm:gap-[2px]">
        <span
          className="block w-full break-words text-center text-[13px] font-normal leading-[18px] tracking-normal text-foreground"
          data-ui-role="body-strong"
          data-profile-role="label"
        >
          {mode.title}
        </span>
        <AgentMetric mode={mode} align="grid" />
      </span>
      <MaterialRipple variant="blue" effect="fade" className="z-0" />
    </Link>
  );
}

function AgentListRow({ mode, last, onOpen }: {
  mode: OneAgentMode;
  last: boolean;
  onOpen?: (mode: OneAgentMode) => void;
}) {
  return (
    <Link
      href={mode.href}
      prefetch={false}
      onClick={onOpen && ((event) => {
        event.preventDefault();
        onOpen(mode);
      })}
      data-no-route-transition={onOpen && "true"}
      data-profile-body-swipe=""
      aria-label={`Open ${mode.title}`}
      title={mode.description}
      data-testid={`one-agent-list-row-${mode.id}`}
      data-voice-control-id={mode.id === "identity-verification" ? "open_identity_verification_from_roster" : undefined}
      className={cn(
        "group/agent-row relative grid min-h-[58px] w-full grid-cols-[40px_minmax(0,1fr)_minmax(84px,auto)_14px] items-center gap-x-3 overflow-hidden px-3.5 text-left outline-none",
        "transition-colors duration-[120ms] ease-[var(--ease-out)] motion-reduce:transition-none",
        "[@media(hover:hover)_and_(pointer:fine)]:hover:bg-[color:var(--app-neutral-fill)] active:bg-[color:var(--app-neutral-fill-strong)]",
        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
      )}
    >
      <span className="relative z-10 flex items-center justify-center">
        <AgentSectionIcon
          id={mode.id}
          icon={rosterIcons.get(mode.id) ?? mode.icon}
          tone={mode.tone}
          paletteIndex={mode.paletteIndex}
          isActive
          size="roster"
          treatment="profile"
          glyphContrast="default"
        />
      </span>
      <span className="relative z-10 flex min-w-0 flex-col justify-center">
        <span
          data-ui-role="row-label"
          data-profile-role="label"
          className="ui-text-row-label min-w-0 break-words"
        >
          {mode.title}
        </span>
        {/*
          List view is the compact scan: one label per row. The description
          stays available as the row's title attribute and in grid view.
        */}
      </span>
      <span className="relative z-10 flex min-w-0 max-w-[132px] justify-end">
        <AgentMetric mode={mode} />
      </span>
      <CaretRightIcon
        aria-hidden
        className="relative z-10 h-4 w-4 text-[color:var(--app-tertiary-label)] transition-transform duration-[120ms] ease-[var(--ease-out)] motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:group-hover/agent-row:translate-x-0.5"
      />
      {/* A `:last-child` rule on a group restyles the whole page whenever any
          element is added beside the tabs, so the list says which row is last. */}
      {last ? null : (
        <span
          aria-hidden
          className="pointer-events-none absolute bottom-0 left-16 right-4 h-px bg-[color:var(--app-separator)]"
        />
      )}
      <MaterialRipple variant="blue" effect="fade" className="z-0" />
    </Link>
  );
}

function AgentRosterViewToggle({
  value,
  onChange,
}: {
  value: AgentRosterView;
  onChange: (next: AgentRosterView) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Agent roster view"
      className="relative inline-flex h-8 shrink-0 items-center gap-0.5 rounded-full bg-black/[0.04] p-[3px] backdrop-blur-md border border-black/[0.06] dark:border-white/[0.08] dark:bg-white/[0.06] shadow-[inset_0_1px_2px_rgba(0,0,0,0.02)]"
    >
      <span
        aria-hidden
        className="pointer-events-none absolute left-[3px] top-[3px] h-[26px] w-7 rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.08),0_1px_2px_rgba(0,0,0,0.04)] transition-transform duration-[140ms] ease-[var(--ease-out)] motion-reduce:transition-none dark:bg-white/[0.16] dark:shadow-[0_1px_2px_rgba(0,0,0,0.25)]"
        style={{
          transform:
            value === "list"
              ? "translate3d(calc(100% + 2px), 0, 0)"
              : "translate3d(0, 0, 0)",
        }}
      />
      <ShellActionSurface
        aria-label="Show agent grid view"
        aria-pressed={value === "grid"}
        data-testid="one-agents-view-grid"
        onClick={() => onChange("grid")}
        className={cn(
          "h-[26px] w-7 rounded-full border-0 bg-transparent shadow-none transition-colors duration-[140ms] ease-[var(--ease-out)] motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:hover:bg-transparent dark:bg-transparent",
          value === "grid"
            ? "text-neutral-900 dark:text-white"
            : "text-muted-foreground/75 [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground",
        )}
      >
        <GridIcon className="h-3.5 w-3.5" aria-hidden />
      </ShellActionSurface>
      <ShellActionSurface
        aria-label="Show agent list view"
        aria-pressed={value === "list"}
        data-testid="one-agents-view-list"
        onClick={() => onChange("list")}
        className={cn(
          "h-[26px] w-7 rounded-full border-0 bg-transparent shadow-none transition-colors duration-[140ms] ease-[var(--ease-out)] motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:hover:bg-transparent dark:bg-transparent",
          value === "list"
            ? "text-neutral-900 dark:text-white"
            : "text-muted-foreground/75 [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground",
        )}
      >
        <ListIcon className="h-3.5 w-3.5" aria-hidden />
      </ShellActionSurface>
    </div>
  );
}

/** Search isn't pulling its weight yet at 9 agents -- off for now, easy to flip back on. */
const SHOW_AGENT_SEARCH = false;

export type OneAgentRosterProps = {
  capabilityStatusById: Record<string, CapabilityStatus>;
  userId?: string | null;
  messagesUnreadCount?: number | null;
  readsPaused?: boolean;
  mailAttentionCount?: number | null;
  goalsActionCount?: number | null;
  displayName?: string | null;
};

/** Grid or list, and what is shown of the agents. */
export function useAgentRosterView(modes: OneAgentMode[]) {
  const [view, setView] = useState<AgentRosterView>(readPersistedRosterView);
  const [animateViewChange, setAnimateViewChange] = useState(false);
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (!animateViewChange) return;
    const timeout = window.setTimeout(() => setAnimateViewChange(false), 320);
    return () => window.clearTimeout(timeout);
  }, [animateViewChange]);
  const visibleModes = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return modes;
    return modes.filter((mode) =>
      [
        mode.title,
        mode.description,
        mode.primaryMetric.value,
        mode.primaryMetric.label,
      ]
        .join(" ")
        .toLowerCase()
        .includes(normalized),
    );
  }, [modes, query]);

  const selectView = (next: AgentRosterView) => {
    if (next === view) return;
    setAnimateViewChange(true);
    setView(next);
    try {
      window.localStorage.setItem(AGENT_ROSTER_VIEW_STORAGE_KEY, next);
    } catch {
      // Storage can be disabled without blocking a local display change.
    }
  };

  return { modes, visibleModes, view, selectView, animateViewChange, query, setQuery };
}

export function useOneAgentRosterModel({
  capabilityStatusById,
  userId,
  messagesUnreadCount = null,
  readsPaused = false,
  mailAttentionCount = null,
  goalsActionCount = null,
}: OneAgentRosterProps) {
  const cachedMetrics = useCachedAgentMetrics(userId, readsPaused);
  const pendingRequests = useConsentPendingSummaryCount({ enabled: Boolean(userId) && !readsPaused });
  const privateMail = usePrivateMailSession();
  const connectedPrivateMailboxes = useMemo(
    () =>
      privateMail?.private
        ? privateMail.accounts.filter(
            (account) => account.status === "connected" && account.capabilities.read,
          )
        : [],
    [privateMail],
  );
  const liveMailMetric = useMemo<AgentMetric | null>(() => {
    if (typeof mailAttentionCount === "number" && Number.isFinite(mailAttentionCount) && mailAttentionCount >= 0) {
      const normalized = Math.trunc(mailAttentionCount);
      return {
        value: String(normalized),
        label: normalized === 1 ? "action" : "actions",
      };
    }
    const checking = { value: "—", label: "checking" };
    // Which mailboxes are connected is still being read, so there is no number yet.
    if (privateMail?.owner && privateMail.resolving && ["completed", "in-progress"].includes(capabilityStatusById.gmail?.state ?? ""))
      return checking;
    if (!privateMail?.private || connectedPrivateMailboxes.length === 0) return null;
    // The mailboxes Mail shows. With none it can read, Mail asks for sign-in, or for another choice when the
    // chosen one was removed.
    const shownMailboxes = connectedPrivateMailboxes.filter((account) => privateMail.shown.includes(account.accountId));
    if (shownMailboxes.length === 0) return { value: "—", label: privateMail.reconnectMailbox ? "sign in" : "choose mailbox" };
    // The number is the one Mail shows on its own header. Follow-ups are already in hand and have their own
    // count there, so they are named, and only when nothing needs the owner.
    const openFollowups = privateMail.mailItems.filter(
      (item) =>
        item.mailFollowup &&
        item.status === "pending" &&
        shownMailboxes.some(
          (account) =>
            account.accountId === item.mailFollowup?.account &&
            account.credentialId === item.mailFollowup?.connection,
        ),
    ).length;
    // A sum without one of them would be too low, so there is no number until each has its own.
    const uncounted = shownMailboxes.filter((account) => privateMail.attentionCounts[account.accountId] === undefined);
    if (uncounted.length > 0) {
      const failed = privateMail.decisionsFailed || uncounted.some((account) => privateMail.readableLanes.some((lane) =>
        lane.mailbox.accountId === account.accountId && lane.error && !lane.brief));
      return failed ? { value: "—", label: "not checked" } : checking;
    }
    const overviewCount = shownMailboxes.reduce((sum, account) => sum + privateMail.attentionCounts[account.accountId]!, 0);
    if (overviewCount === 0 && openFollowups > 0) {
      return {
        value: String(openFollowups),
        label: openFollowups === 1 ? "follow-up" : "follow-ups",
      };
    }
    return { value: String(overviewCount), label: overviewCount === 1 ? "action" : "actions" };
  }, [capabilityStatusById.gmail?.state, connectedPrivateMailboxes, mailAttentionCount, privateMail]);
  const effectiveStatusById = useMemo(() => {
    if (connectedPrivateMailboxes.length === 0) return capabilityStatusById;
    const currentGmail = capabilityStatusById.gmail;
    if (currentGmail && !["blocked", "unknown", "not-started"].includes(currentGmail.state)) {
      return capabilityStatusById;
    }
    return {
      ...capabilityStatusById,
      gmail: {
        id: "gmail",
        state: "completed" as const,
        pendingCount: 0,
        prerequisite: null,
        requiresUnlock: false,
      },
    };
  }, [capabilityStatusById, connectedPrivateMailboxes.length]);
  const setupDismissed = Boolean(
    userId &&
      (OneSetupCompletionHintService.isResolved(userId) ||
        PreVaultUserStateService.getCachedBootstrapState(userId)
          ?.setupCompleted === true),
  );
  const startsEachFeature = Boolean(
    userId &&
      PreVaultUserStateService.getCachedBootstrapState(userId)?.oneChatOnboarding?.firstChat,
  );
  const liveGoalsMetric = useMemo<AgentMetric | null>(() => {
    if (
      typeof goalsActionCount === "number" &&
      Number.isFinite(goalsActionCount) &&
      goalsActionCount >= 0
    ) {
      const normalized = Math.trunc(goalsActionCount);
      return {
        value: String(normalized),
        label: normalized === 1 ? "action" : "actions",
      };
    }
    return null;
  }, [goalsActionCount]);
  const modes = buildModes(effectiveStatusById, {
    ...cachedMetrics,
    ...(pendingRequests !== null ? { consent: requestMetric(pendingRequests) } : {}),
    ...(liveMailMetric ? { gmail: liveMailMetric } : {}),
    ...(liveGoalsMetric ? { goals: liveGoalsMetric } : {}),
    messages: messagesUnreadCount === null
      ? { value: "—", label: "actions" }
      : { value: String(messagesUnreadCount), label: messagesUnreadCount === 1 ? "action" : "actions" },
  }, setupDismissed, startsEachFeature);
  return { ...useAgentRosterView(modes), userId };
}

export function OneAgentRoster(props: OneAgentRosterProps) {
  return <OneAgentRosterBody model={useOneAgentRosterModel(props)} />;
}

export function OneAgentRosterBody({ model, onOpen }: {
  model: ReturnType<typeof useAgentRosterView>;
  /** Opens an agent in place of following its link. */
  onOpen?: (mode: OneAgentMode) => void;
}) {
  const { modes, visibleModes, view, selectView, animateViewChange, query, setQuery } = model;

  return (
    <section
      aria-labelledby="one-agents-heading"
      data-testid="one-agents-section"
      // Opts this roster in to the One Agents 16/14/12 type scale (app/globals.css).
      data-profile-type-scale="one-agents"
      // No pb- here. The scroll root already reserves the bottom bars
      // (app/providers.tsx pads it by --app-scroll-bottom-pad, the measured
      // --app-bottom-shell-height), and .app-page-shell adds the 24px reading
      // gap on top. Reserving them a second time is the wide empty band under
      // the last agent on /one: roughly another 90-115px of scroll that no
      // content can ever occupy. See components/calendar/calendar-agent-page-layout.ts.
      className="mx-auto w-full max-w-[720px]"
    >
      <div className="mb-2 flex items-center justify-between gap-3 sm:mb-3">
        <PageTitle
          as="h1"
          id="one-agents-heading"
          data-profile-role="header"
          className="min-w-0 whitespace-nowrap"
          style={
            {
              "--profile-type-header-size": "1.25rem",
              "--profile-type-header-line": "1.3",
            } as CSSProperties
          }
        >
          Agents ({modes.length})
        </PageTitle>
        <div className="flex shrink-0 items-center gap-2">
          <AgentRosterViewToggle value={view} onChange={selectView} />
        </div>
      </div>
      {SHOW_AGENT_SEARCH ? (
        <label className="relative mb-3.5 block">
          <SearchIcon
            className="pointer-events-none absolute left-4 top-1/2 h-[17px] w-[17px] -translate-y-1/2 text-[#8E8E93]"
            aria-hidden="true"
          />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search agents"
            aria-label="Search agents"
            data-ui-role="input-text"
            data-testid="one-agents-search"
            className="h-11 w-full rounded-[14px] border border-[rgba(60,60,67,.12)] bg-white/95 py-[11px] pl-11 pr-12 text-[15px] font-normal leading-5 text-[#1D1D1F] outline-none placeholder:text-[#8E8E93] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent)]/60 dark:border-white/[0.1] dark:bg-[#0A0A0C] dark:text-[#F5F5F7]"
          />
          <SearchClearButton
            visible={query.length > 0}
            label="Clear agent search"
            onClear={() => setQuery("")}
            className="text-[#8E8E93] hover:bg-black/[0.06] hover:text-[#1D1D1F] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]"
          />
        </label>
      ) : null}
      <div
        key={view}
        data-testid="one-agents-view-content"
        className={cn(animateViewChange && "motion-step-enter")}
      >
        {view === "grid" ? (
          <div
            data-testid="one-agents-grid"
            className="overflow-hidden rounded-[20px] border border-[rgba(60,60,67,.10)] bg-white/95 p-2.5 shadow-[0_16px_42px_-28px_rgba(0,0,0,.12)] dark:border-white/[0.1] dark:bg-[#0A0A0C] dark:shadow-[0_12px_40px_-20px_rgba(0,0,0,0.85)] sm:p-[18px]"
          >
            <div
              data-agent-roster-layout="grouped-icon-grid"
              className="grid w-full grid-cols-[repeat(3,minmax(80px,1fr))] justify-center gap-x-1.5 gap-y-1.5 min-[430px]:grid-cols-[repeat(3,minmax(92px,1fr))] sm:gap-x-3 sm:gap-y-6"
            >
              {visibleModes.map((mode) => (
                <AgentGridItem key={mode.id} mode={mode} onOpen={onOpen} />
              ))}
            </div>
          </div>
        ) : (
          <div
            data-testid="one-agents-list"
            className="group/agent-list overflow-hidden rounded-[20px] border border-[rgba(60,60,67,.10)] bg-white/95 shadow-[0_16px_42px_-28px_rgba(0,0,0,.12)] dark:border-white/[0.1] dark:bg-[#0A0A0C] dark:shadow-[0_12px_40px_-20px_rgba(0,0,0,0.85)]"
          >
            {visibleModes.map((mode, index) => (
              <AgentListRow key={mode.id} mode={mode} onOpen={onOpen} last={index === visibleModes.length - 1} />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
