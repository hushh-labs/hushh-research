"use client";

import { answerListsMail } from "@/lib/agent/mail-rows";
import { chatStructuredExperienceItems, latestMailQuickActionId, onePerPersonSharedCard } from "@/lib/agent/structured-experience-order";
export { onePerPersonSharedCard } from "@/lib/agent/structured-experience-order";

import { memo, useEffect, useMemo, useState, type ReactNode } from "react";

import {
  type A2uiAgentBridgeInstance,
  type A2uiSurfaceActionHandler,
} from "@/components/a2ui/a2ui-surface-view";
import {
  AppStreamPanel,
  type AppStreamProgressItem,
} from "@/components/app-ui/stream-progress-panel";
import { OneThinkingIndicator, type OneTurnPendingPhase } from "@/components/agent/one-thinking-indicator";
import {
  AgentStructuredExperienceView,
  AgentTurnSurface,
  isLiveBrowserTaskSurface,
  type InformationRequestSubmissionReceipt,
} from "@/components/agent/agent-structured-experience";
import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import { isVisibleConnectorReadReceipt } from "@/components/agent/connector-read-receipt";
import type {
  AgentStructuredExperience,
  AgentStructuredExperienceWithPresentation,
} from "@/lib/agent/agui-structured-experiences";
import {
  driveBatchProgressPercent,
  type DriveBatchProgress,
  type DriveCompilationUiState,
} from "@/lib/agent/drive-batch-progress";
import { driveOwnerCompileKey, type DriveOwnerCompileWindow } from "@/lib/agent/connector-read-receipt";
import type { AgentChatToolEvent, AgentSource } from "@/lib/services/agent-chat-client";
import type { A2uiSurfaces } from "@/lib/a2ui/surface-store";
import type { WorkspaceConnectorProvider } from "@/lib/agent/connector-read-receipt";
import { ConnectorBrandMark, connectorBrandFor, type ConnectorBrand } from "@/components/agent/connector-brand-mark";
import { Activity, AccountProfileIcon, ConnectedSystemsAgentIcon, ConsentAgentIcon, FinanceAgentIcon, Globe, LocationAgentIcon, MemoryAgentIcon, WalletAgentIcon } from "@/components/icons";

const ACTIVITY_ICONS = {
  action: Activity,
  connectors: ConnectedSystemsAgentIcon,
  memory: MemoryAgentIcon,
  consent: ConsentAgentIcon,
  finance: FinanceAgentIcon,
  wallet: WalletAgentIcon,
  location: LocationAgentIcon,
  profile: AccountProfileIcon,
  web: Globe,
} as const;
export type AgentActivityIcon = keyof typeof ACTIVITY_ICONS;

// Presentation only: exact app-owned identities, never a label, URL or a
// provider-authored description. This table grants no action authority.
const TOOL_ACTIVITY_ICONS: Readonly<Record<string, AgentActivityIcon>> = {
  read_my_day: "action",
  inspect_private_connectors: "connectors",
  probe_private_connector: "connectors",
  discover_workspace_tools: "connectors",
  read_workspace_tool: "connectors",
  manage_connector: "connectors",
  ask_connected_systems_agent: "connectors",
  ask_memory_agent: "memory",
  read_my_pkm_domain_summary: "memory",
  add_to_pkm: "memory",
  search_wiki: "memory",
  read_wiki_page: "memory",
  trace_claim: "memory",
  optimize_personal_memory: "memory",
  files: "memory",
  search_files: "memory",
  read_file: "memory",
  write_file: "memory",
  create_folder: "memory",
  organize_file: "memory",
  propose_file_schedule: "memory",
  ask_consent_agent: "consent",
  discover_person_information: "consent",
  propose_information_request: "consent",
  propose_document_request: "consent",
  list_active_grants: "consent",
  list_pending_information_requests: "consent",
  list_my_outgoing_information_requests: "consent",
  list_information_shared_with_me: "consent",
  finance: "finance",
  sync_plaid_connector: "finance",
  read_plaid_mirror: "finance",
  read_plaid_financial_posture: "finance",
  read_portfolio_context: "finance",
  read_portfolio_snapshot: "finance",
  run_portfolio_optimizer: "finance",
  get_weekly_money_flywheel: "finance",
  get_market_quotes: "finance",
  get_market_movers: "finance",
  get_ticker_news: "finance",
  get_cached_stock_verdict: "finance",
  run_stock_debate: "finance",
  import_portfolio_artifact: "finance",
  get_advisor_setup_status: "finance",
  search_verified_advisors: "finance",
  prepare_advisor_review_brief: "finance",
  read_advisor_brochure_fees: "finance",
  propose_advisor_enquiry_or_booking: "finance",
  show_market_gainers: "finance",
  show_portfolio_card: "finance",
  show_portfolio_upload: "finance",
  show_stock_preview: "finance",
  show_save_login_card: "wallet",
  show_share_login_card: "wallet",
  read_my_portfolio_context: "finance",
  read_my_account_context: "finance",
  wallet: "wallet",
  ask_location_agent: "location",
  propose_location_action: "location",
  get_my_location: "location",
  list_my_location_circles: "location",
  get_location_circle_members: "location",
  list_my_location_shares: "location",
  list_location_shared_with_me: "location",
  list_pending_location_requests: "location",
  list_my_outgoing_location_requests: "location",
  read_my_profile_status: "profile",
  list_my_connections: "profile",
  list_pending_connection_requests: "profile",
  search_my_contacts: "profile",
  google_search: "web",
  start_browser_task: "web",
};

export function agentActivityIconForTool(toolName: unknown): AgentActivityIcon {
  if (typeof toolName !== "string") return "action";
  if (/^mcp_[0-9a-f]{40}$/.test(toolName)) return "connectors";
  return Object.hasOwn(TOOL_ACTIVITY_ICONS, toolName) ? TOOL_ACTIVITY_ICONS[toolName]! : "action";
}

/** Shared by the Activity row and the current-action header. */
export function AgentActivityMark({ brand, icon = "action" }: {
  brand?: ConnectorBrand | null; icon?: AgentActivityIcon;
}) {
  if (brand) return <ConnectorBrandMark brand={brand} size="sm" />;
  const Icon = ACTIVITY_ICONS[icon];
  return <Icon aria-hidden="true" data-agent-activity-icon={icon} className="size-3.5 shrink-0" />;
}

export type AgentVisibleStreamStatus = "running" | "waiting" | "done" | "blocked" | "error";

export type AgentVisibleStreamEvent = {
  id: string;
  label: string;
  message: string;
  status: AgentVisibleStreamStatus;
  /** App-authored, e.g. "Read" or "Needs review". Never provider text. */
  tag?: string;
  /** Canonical server ADK tool name badge (never opaque hashes or internal ids). */
  toolBadge?: string;
  /** First-party product whose official mark labels this step. */
  brand?: ConnectorBrand;
  icon?: AgentActivityIcon;
  /** Opaque owner connector id on a restored step, resolved to the owner's name from the vault. */
  connectorId?: string;
  createdAtMs: number;
  durationMs?: number;
  batchProgress?: DriveBatchProgress;
  /** A readiness check that runs on most turns; see isInformativeActivityEvent. */
  routine?: true;
};

/** Only app-owned tool identities map to a product mark; provider text never does. */
export function connectorBrandForTool(toolName: unknown, provider?: unknown): ConnectorBrand | null {
  if (
    toolName === "discover_workspace_tools" ||
    toolName === "read_workspace_tool" ||
    toolName === "manage_connector"
  ) {
    return connectorBrandFor(provider);
  }
  if (typeof toolName !== "string") return null;
  if (GMAIL_TOOLS.has(toolName)) return "gmail";
  if (DRIVE_TOOLS.has(toolName)) return "drive";
  if (CALENDAR_TOOLS.has(toolName)) return "calendar";
  return null;
}

const GMAIL_TOOLS: ReadonlySet<string> = new Set([
  "ask_email_agent",
  "gmail_search_mail",
  "gmail_scan_receipts",
  "gmail_read_thread",
  "gmail_read_attachment",
  "gmail_list_needs_reply",
  "gmail_mailbox_insights",
  "gmail_manage_labels",
  "gmail_manage_drafts",
  "gmail_manage_settings",
  "open_gmail_email_draft",
  "open_gmail_information_request_reply",
  "open_gmail_reply_draft",
  "open_gmail_forward_draft",
  "propose_gmail_mailbox_change",
  "propose_gmail_todo",
]);
const DRIVE_TOOLS: ReadonlySet<string> = new Set([
  "ask_documents_agent",
  "read_google_drive",
  "discover_google_drive_tools",
  "inspect_selected_drive_files",
  "read_selected_drive_search_result",
  "propose_drive_share",
  "propose_drive_bulk_share",
  "propose_drive_file_share",
  "propose_drive_file_trash",
  "create_drive_file",
  "copy_drive_file",
  "move_drive_file",
  "comment_on_drive_file",
]);
const CALENDAR_TOOLS: ReadonlySet<string> = new Set([
  "calendar_invitations",
  "open_calendar_invitation",
  "calendar_summary",
  "calendar_insights",
  "calendar_changes",
  "calendar_meeting_notes",
  "calendar_evidence_check",
  "calendar_events",
  "calendar_calendars",
  "calendar_event_detail",
  "calendar_availability",
  "calendar_free_slots",
  "calendar_shared_free_slots",
  "calendar_opening_detail",
  "propose_calendar_event",
  "propose_calendar_reschedule",
  "propose_calendar_cancellation",
  "confirm_prepared_calendar_proposal",
]);

const HIDDEN_BADGE_TOOLS: ReadonlySet<string> = new Set([
  "adk_request_confirmation",
  "suggest_follow_ups",
  "offer_file_download",
  "react_to_message",
  "connected_tool",
]);

/** Return canonical server ADK tool badge name, excluding opaque hashes and client action ids. */
export function canonicalAdkToolBadge(toolName: unknown): string | undefined {
  if (typeof toolName !== "string") return undefined;
  if (HIDDEN_BADGE_TOOLS.has(toolName)) return undefined;
  if (/^mcp_[0-9a-f]{40}$/.test(toolName)) return undefined;
  if (toolName.startsWith("hussh_action_") || toolName.includes(".")) return undefined;
  if (
    GMAIL_TOOLS.has(toolName) ||
    DRIVE_TOOLS.has(toolName) ||
    CALENDAR_TOOLS.has(toolName) ||
    Object.hasOwn(TOOL_ACTIVITY_ICONS, toolName) ||
    ROUTINE_READINESS_TOOLS.has(toolName) ||
    /^(open|run|propose|list|start|continue)_app_(screen|action|actions|goal)$/.test(toolName) ||
    toolName === "open_screen" ||
    toolName === "propose_goal_plan" ||
    toolName === "review_saved_goal_workspace" ||
    toolName === "propose_style_settings" ||
    toolName === "list_available_models" ||
    toolName === "set_preferred_model" ||
    toolName === "start_browser_task" ||
    toolName === "list_skills" ||
    toolName === "load_skill" ||
    toolName === "load_skill_resource"
  ) {
    return toolName;
  }
  return undefined;
}

export const PRIVATE_MEMORY_PREPARATION_EVENT_ID = "private-memory-preparation";

/**
 * Readiness checks that run on nearly every turn. A row saying "Connector access
 * checked." on every answer tells the person nothing, so these tools are routine.
 */
const ROUTINE_READINESS_TOOLS: ReadonlySet<string> = new Set([
  "activate_capability_pack",
  "discover_workspace_tools",
  "get_current_time",
  "report_no_app_action",
  "resolve_onboarding_goal",
]);

export function isRoutineReadinessTool(toolName: unknown): boolean {
  return typeof toolName === "string" && ROUTINE_READINESS_TOOLS.has(toolName);
}

/** A routine step this slow is worth explaining, so it renders like any other. */
export const ROUTINE_STEP_SLOW_MS = 3_000;

/**
 * Activity shows only steps that carry information for the person: tool and
 * connector calls, reviews, anything that failed, blocked or waits on them, and
 * anything unusually slow. A routine readiness check (private memory ready,
 * connector access checked) that succeeded quickly does not render. Live and
 * restored turns both pass through this one rule.
 */
export function isInformativeActivityEvent(
  event: AgentVisibleStreamEvent,
  nowMs: number,
): boolean {
  const routine = event.routine === true || event.id === PRIVATE_MEMORY_PREPARATION_EVENT_ID;
  if (!routine) return true;
  if (event.status === "running") return nowMs - event.createdAtMs >= ROUTINE_STEP_SLOW_MS;
  if (event.status !== "done") return true;
  return typeof event.durationMs === "number" && event.durationMs >= ROUTINE_STEP_SLOW_MS;
}

export type AgentTurnStreamPanelProps = {
  allowFinancePreviewStart?: boolean;
  conversationId?: string | null;
  onConfirmFinanceAnalysis?: (confirmation: string) => Promise<void>;
  streamEvents: AgentVisibleStreamEvent[];
  responseText: string;
  isStreaming: boolean;
  textSettled?: boolean;
  isError?: boolean;
  pendingPhase?: OneTurnPendingPhase;
  pendingLabel?: string | null;
  pendingTrailingAction?: ReactNode;
  opportunities?: ReactNode;
  response?: ReactNode;
  className?: string;
  sources?: AgentSource[];
  structuredExperience?: AgentStructuredExperience | null;
  structuredExperiences?: Array<{
    id: string;
    experience: AgentStructuredExperienceWithPresentation;
  }>;
  /** Turn-local surfaces from an admitted stream. Keep these out of saved history. */
  nativeSurfaces?: A2uiSurfaces;
  /** Optional interactive action handler for Morphy-One A2UI surfaces. */
  onA2uiSurfaceAction?: A2uiSurfaceActionHandler;
  /** Optional follow-up prompt handler for A2UI FollowUpChips. */
  onA2uiFollowUpPrompt?: (prompt: string) => void;
  /** Optional Semantic Agent Bridge observer per mounted A2UI surface. */
  onA2uiBridgeReady?: (surfaceId: string, bridge: A2uiAgentBridgeInstance) => void;
  /** The live assistant message that may offer owner-controlled Finance actions. */
  nativeFinanceActionMessageId?: string;
  allowNativePortfolioRead?: boolean;
  activeConnectorActionId?: string | null;
  onOpenConnections?: (provider: WorkspaceConnectorProvider, trigger: HTMLButtonElement) => void;
  onInformationRequestSubmitted?: (activityId: string, receipt: InformationRequestSubmissionReceipt) => Promise<void>;
  onCompileDriveNotes?: (query: string, window: DriveOwnerCompileWindow) => void;
  onDownloadDriveNotes?: () => void;
  driveCompilation?: DriveCompilationUiState;
  onMailQuickAction?: (prompt: string) => void;
  /** Controlled by Profile > Appearance "Reasoning & tools" toggle. */
  showAgentTrace?: boolean;
};

const MAX_VISIBLE_SOURCES = 8;

const SOURCE_SUMMARIES: Record<string, { badge: string; message: string }> = {
  agent_email: { badge: "Specialist", message: "Mail assistant consulted." },
  agent_location: { badge: "Specialist", message: "Location assistant consulted." },
  agent_connected_systems: { badge: "Specialist", message: "Connections assistant consulted." },
  agent_connections: { badge: "Specialist", message: "Connections assistant consulted." },
  agent_nav: { badge: "Specialist", message: "Consent assistant consulted." },
  agent_personal_information: { badge: "Specialist", message: "Memory assistant consulted." },
  agent_kai: { badge: "Specialist", message: "Finance specialist consulted." },
  web: { badge: "Web", message: "Public web research consulted." },
};

function cleanVisibleText(value: string | null | undefined, fallback: string): string {
  const cleaned = (value ?? "").replace(/\s+/g, " ").trim();
  return cleaned || fallback;
}

function normalizeToolLabel(toolEvent: AgentChatToolEvent): string {
  return cleanVisibleText(toolEvent.label, "Action");
}

/**
 * A parked browser directive is a continuation of the server tool call that
 * produced it. The transport gives that continuation a synthetic call id, but
 * also carries the originating directive id. Use the origin as the visible
 * activity identity so one invocation evolves from start → waiting → result
 * instead of rendering a second progress row.
 */
function visibleToolEventId(toolEvent: AgentChatToolEvent, nowMs: number): string {
  const originId = cleanVisibleText(toolEvent.directiveId, "");
  if (originId) return originId;
  return cleanVisibleText(
    toolEvent.callId,
    `${normalizeToolLabel(toolEvent)}-${nowMs}`,
  );
}

function normalizeSpecialistSources(sources: AgentSource[]): AppStreamProgressItem[] {
  const seen = new Set<string>();
  const visible: AppStreamProgressItem[] = [];

  for (const source of sources) {
    const label = cleanVisibleText(source.label, "");
    if (!label) continue;
    const sourceKey = cleanVisibleText(source.agentId, label).toLowerCase();
    if (seen.has(sourceKey)) continue;
    seen.add(sourceKey);
    const summary = SOURCE_SUMMARIES[sourceKey] ?? {
      badge: "Specialist",
      message: "A specialist was consulted for this answer.",
    };
    visible.push({
      id: `specialist-${sourceKey}`,
      label,
      message: summary.message,
      status: "done",
      badge: summary.badge,
    });
    if (visible.length === MAX_VISIBLE_SOURCES) break;
  }

  return visible;
}

export function agentToolEventToVisibleStreamEvent(
  phase: "start" | "waiting" | "result",
  toolEvent: AgentChatToolEvent,
  nowMs = Date.now()
): AgentVisibleStreamEvent {
  const status: AgentVisibleStreamStatus =
    toolEvent.execution === "blocked" || toolEvent.status === "blocked"
      ? "blocked"
      : toolEvent.status === "error"
        ? "error"
        : toolEvent.status === "waiting"
          ? "waiting"
          : phase === "result"
            ? "done"
            : "running";
  const fallback =
    phase === "start"
      ? "Preparing the next step."
      : phase === "waiting"
        ? "Working on that."
        : status === "blocked"
          ? "That step needs attention."
          : "Step complete.";
  const rawToolName = toolEvent.adkTrace?.tool ?? toolEvent.raw?.toolName;
  const brand = connectorBrandForTool(
    rawToolName,
    toolEvent.adkTrace?.provider ?? toolEvent.raw?.provider ?? toolEvent.slots?.provider,
  );
  const toolBadge = canonicalAdkToolBadge(rawToolName);
  return {
    id: visibleToolEventId(toolEvent, nowMs),
    label: normalizeToolLabel(toolEvent),
    message: cleanVisibleText(toolEvent.message, fallback),
    status,
    ...(toolEvent.tag ? { tag: toolEvent.tag } : {}),
    ...(toolBadge ? { toolBadge } : {}),
    ...(brand ? { brand } : {}),
    icon: agentActivityIconForTool(rawToolName),
    ...(isRoutineReadinessTool(rawToolName) ? { routine: true as const } : {}),
    createdAtMs: nowMs,
  };
}

function unreadableNote(count: number): string {
  return count > 0
    ? ` ${count} ${count === 1 ? "file" : "files"} could not be read or processed.`
    : "";
}

export function driveBatchProgressToVisibleStreamEvent(
  progress: DriveBatchProgress,
  eventId?: string,
  nowMs = Date.now(),
): AgentVisibleStreamEvent {
  const message = (() => {
    switch (progress.phase) {
      case "searching":
        return "Finding matching Drive files.";
      case "fetching":
        return progress.total === 0
          ? "Reading matching Drive files."
          : `Checked ${progress.completed} of ${progress.total} files.${unreadableNote(progress.failed)}`;
      case "summarizing":
        return `Summarized ${progress.completed} of ${progress.total} readable files.${unreadableNote(progress.failed)}`;
      case "finalizing":
        return "Putting the checked notes into a Markdown file.";
      case "complete":
        return `Document batch complete.${unreadableNote(progress.failed)}`;
      case "partial":
        return `Document batch finished with some files unavailable.${unreadableNote(progress.failed)}`;
      case "error":
        return `Document batch stopped before completion.${unreadableNote(progress.failed)}`;
    }
  })();
  return {
    id: `drive-batch-progress:${eventId || "current"}`,
    label: "Google Drive",
    message,
    status: progress.phase === "error"
      ? "error"
      : progress.phase === "partial"
        ? "blocked"
        : progress.phase === "complete"
          ? "done"
          : "running",
    createdAtMs: nowMs,
    batchProgress: progress,
  };
}

/** Cards One introduces with a sentence: text first, then the card. */
export const CONSENT_ASK_EXPERIENCE_TYPES: ReadonlySet<string> = new Set([
  "one.person_selection.v1",
  "one.scope_discovery.v1",
  "one.information_request_review.v1",
  "one.document_request_review.v1",
  "one.drive_share_review.v1",
  "one.drive_bulk_share_review.v1",
  "one.open_ended_ask.v1",
  "one.open_ended_action.v1",
  // One's one-line reply reads first, then the secure card it points to (C6).
  "one.shared_with_me_card.v1",
  // Connector setup cards (Plaid, Stripe, Google Workspace) follow One's intro sentence ("in the card below").
  "one.workspace_connector_setup.v1",
  // Vault login cards: One's line ("fill in the card below") reads first.
  "one.vault_login_save.v1",
  "one.vault_login_share.v1",
]);

function isVisibleStructuredExperience(experience: AgentStructuredExperience): boolean {
  if (experience.type === "one.connector_read.v1") {
    return isVisibleConnectorReadReceipt(experience);
  }
  return true;
}

function DeferredStructuredCardsLoading({ count }: { count: number }) {
  const label = count > 1 ? "Preparing interactive views" : "Preparing interactive view";
  return (
    <div
      aria-busy="true"
      data-testid="agent-deferred-card-loading"
      className={`${ONE_CHAT_MUSE_CARD_CLASSNAME} mt-1 px-4 py-3`}
    >
      <div className="flex items-center gap-2 text-one-caption font-medium text-foreground">
        <span
          aria-hidden="true"
          className="inline-block size-1.5 rounded-full bg-[color:var(--app-accent)] motion-safe:animate-pulse"
        />
        <span>{label}</span>
      </div>
      <div aria-hidden="true" className="mt-2.5 space-y-2">
        <div className="h-3 w-2/5 rounded-full bg-foreground/[0.08] motion-safe:animate-pulse dark:bg-white/[0.1]" />
        <div className="h-3 w-4/5 rounded-full bg-foreground/[0.06] motion-safe:animate-pulse dark:bg-white/[0.08]" />
      </div>
    </div>
  );
}

/** Isolated 1Hz elapsed-work timer leaf so root Markdown and A2UI trees never re-render on timer ticks. */
const StreamingElapsedLabel = memo(function StreamingElapsedLabel({
  startedAtMs,
}: {
  startedAtMs: number;
}) {
  const [seconds, setSeconds] = useState(() =>
    Math.floor(Math.max(0, performance.now() - startedAtMs) / 1000),
  );
  useEffect(() => {
    const sync = () => {
      setSeconds(Math.floor(Math.max(0, performance.now() - startedAtMs) / 1000));
    };
    sync();
    const timer = window.setInterval(sync, 1000);
    return () => window.clearInterval(timer);
  }, [startedAtMs]);
  return <>Working for {seconds}s</>;
});

export function AgentTurnStreamPanel({
  allowFinancePreviewStart,
  conversationId,
  onConfirmFinanceAnalysis,
  streamEvents = [],
  responseText,
  isStreaming,
  textSettled = false,
  isError = false,
  pendingPhase = "thinking",
  pendingLabel = null,
  pendingTrailingAction,
  opportunities,
  response,
  className,
  sources = [],
  structuredExperience = null,
  structuredExperiences = [],
  nativeSurfaces,
  onA2uiSurfaceAction,
  onA2uiFollowUpPrompt,
  onA2uiBridgeReady,
  nativeFinanceActionMessageId,
  allowNativePortfolioRead = false,
  activeConnectorActionId,
  onOpenConnections,
  onInformationRequestSubmitted,
  onCompileDriveNotes,
  onDownloadDriveNotes,
  driveCompilation,
  onMailQuickAction,
  showAgentTrace = true,
}: AgentTurnStreamPanelProps) {
  const [streamStartedAtMs, setStreamStartedAtMs] = useState<number | null>(() =>
    isStreaming ? performance.now() : null,
  );
  useEffect(() => {
    setStreamStartedAtMs((current) => {
      if (isStreaming) return current ?? performance.now();
      return null;
    });
  }, [isStreaming]);
  // Only tick a wall-clock check when a routine readiness step is actively
  // running and has not yet crossed ROUTINE_STEP_SLOW_MS — never re-render the
  // full streaming Markdown/A2UI tree once per second otherwise.
  const [clockMs, setClockMs] = useState(() => Date.now());
  const pendingRoutineDeadlineMs = useMemo(() => {
    if (!isStreaming) return null;
    let earliest: number | null = null;
    for (const event of streamEvents) {
      const routine = event.routine === true || event.id === PRIVATE_MEMORY_PREPARATION_EVENT_ID;
      if (!routine || event.status !== "running") continue;
      const deadline = event.createdAtMs + ROUTINE_STEP_SLOW_MS;
      if (deadline > clockMs && (earliest === null || deadline < earliest)) {
        earliest = deadline;
      }
    }
    return earliest;
  }, [isStreaming, streamEvents, clockMs]);
  useEffect(() => {
    if (pendingRoutineDeadlineMs === null) return;
    const delay = Math.max(50, pendingRoutineDeadlineMs - Date.now());
    const timer = window.setTimeout(() => setClockMs(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [pendingRoutineDeadlineMs]);
  const visibleEvents = useMemo(
    () => streamEvents.filter((event) => isInformativeActivityEvent(event, clockMs)),
    [streamEvents, clockMs],
  );
  const progressItems = useMemo<AppStreamProgressItem[]>(
    () =>
      visibleEvents.map((event) => ({
        id: event.id,
        label: event.label,
        message: event.message,
        status: event.status,
        ...(event.batchProgress && event.status === "blocked" ? { attentionOnDone: true } : {}),
        tag: event.tag,
        toolBadge: event.toolBadge,
        mark: <AgentActivityMark brand={event.brand} icon={event.icon ?? (event.id === PRIVATE_MEMORY_PREPARATION_EVENT_ID ? "memory" : "action")} />,
        durationMs: event.durationMs,
      })),
    [visibleEvents]
  );
  const specialistItems = useMemo(
    () => normalizeSpecialistSources(sources),
    [sources],
  );
  const combinedProgressItems = useMemo<AppStreamProgressItem[]>(
    () => (specialistItems.length === 0 ? progressItems : [...progressItems, ...specialistItems]),
    [progressItems, specialistItems],
  );
  const currentBatchProgress = [...streamEvents].reverse().find((event) =>
    event.status === "running" && event.batchProgress,
  )?.batchProgress;
  // The owner starts a compilation from a completed chat turn. Keep its meter
  // active while the separate authenticated Drive stream is running.
  const hasResponseText = responseText.trim().length > 0;
  const showBatchProgress = isStreaming
    ? showAgentTrace || hasResponseText
    : driveCompilation?.status === "running";
  const experienceItems = useMemo(
    () =>
      onePerPersonSharedCard(chatStructuredExperienceItems({ structuredExperiences, structuredExperience }))
        .filter(({ experience }) => !answerListsMail(experience, responseText, isStreaming)),
    [structuredExperience, structuredExperiences, responseText, isStreaming],
  );

  const liveMailActionId = latestMailQuickActionId(experienceItems);

  // Deduplicate live nativeSurfaces against structuredExperiences (by surfaceId and
  // by surfaceKind+provider signature) so auto-projected + explicit A2UI cards never double-mount.
  const normalizeProvider = (raw: unknown): string => {
    if (typeof raw !== "string") return "";
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === "google_calendar") return "calendar";
    if (trimmed === "google_mail") return "gmail";
    if (trimmed === "google_drive") return "drive";
    if (trimmed === "google_contacts") return "contacts";
    return trimmed;
  };
  const experienceSurfaceIds = new Set<string>();
  const experienceSurfaceSignatures = new Set<string>();
  const seenConnectorSetupProviders = new Set<string>();
  for (const { experience } of experienceItems) {
    if (experience.type === "one.workspace_connector_setup.v1") {
      const prov = normalizeProvider(experience.provider);
      if (prov) {
        seenConnectorSetupProviders.add(prov);
        experienceSurfaceSignatures.add(`connector_status:${prov}:::`);
      }
    }
    if (experience.type === "one.a2ui_surface.v1") {
      experienceSurfaceIds.add(experience.surfaceId);
      const kind = typeof experience.surface.dataModel?.surfaceKind === "string"
        ? experience.surface.dataModel.surfaceKind
        : "";
      const prov = normalizeProvider(experience.surface.dataModel?.provider);
      const ticker = typeof experience.surface.dataModel?.ticker === "string"
        ? experience.surface.dataModel.ticker.trim().toUpperCase()
        : "";
      const section = typeof experience.surface.dataModel?.section === "string"
        ? experience.surface.dataModel.section.trim().toLowerCase()
        : "";
      const mode = typeof experience.surface.dataModel?.mode === "string"
        ? experience.surface.dataModel.mode.trim().toLowerCase()
        : "";
      if (kind) experienceSurfaceSignatures.add(`${kind}:${prov}:${ticker}:${section}:${mode}`);
    }
  }
  const decisionTickers = new Set<string>();
  if (nativeSurfaces) {
    for (const surface of nativeSurfaces.values()) {
      if (surface.dataModel?.surfaceKind === "stock_decision" && typeof surface.dataModel?.ticker === "string") {
        const ticker = surface.dataModel.ticker.trim().toUpperCase();
        if (ticker) decisionTickers.add(ticker);
      }
    }
  }
  const seenNativeSignatures = new Set<string>();
  const dedupedNativeSurfaces = nativeSurfaces
    ? [...nativeSurfaces].filter(([id, surface]) => {
        if (experienceSurfaceIds.has(id)) return false;
        const kind = typeof surface.dataModel?.surfaceKind === "string"
          ? surface.dataModel.surfaceKind
          : "";
        if (kind === "stock_preview" && typeof surface.dataModel?.ticker === "string") {
          const previewTicker = surface.dataModel.ticker.trim().toUpperCase();
          if (previewTicker && decisionTickers.has(previewTicker)) {
            return false;
          }
        }
        const prov = normalizeProvider(surface.dataModel?.provider);
        if (kind === "connector_status" && prov && seenConnectorSetupProviders.has(prov)) {
          return false;
        }
        const ticker = typeof surface.dataModel?.ticker === "string"
          ? surface.dataModel.ticker.trim().toUpperCase()
          : "";
        const section = typeof surface.dataModel?.section === "string"
          ? surface.dataModel.section.trim().toLowerCase()
          : "";
        const mode = typeof surface.dataModel?.mode === "string"
          ? surface.dataModel.mode.trim().toLowerCase()
          : "";
        const rootComp = surface.components.get("root")?.component ?? "";
        const sig = kind
          ? `${kind}:${prov}:${ticker}:${section}:${mode}`
          : rootComp !== "SurfaceCard"
            ? `root:${rootComp}:${ticker}`
            : "";
        if (sig) {
          if (experienceSurfaceSignatures.has(sig) || seenNativeSignatures.has(sig)) {
            return false;
          }
          seenNativeSignatures.add(sig);
        }
        return true;
      })
    : [];

  // One's lead-in ("I'll ask Kushal. Here's what I'd request:" or 1-2 sentence
  // executive takeaway) reads before the visual card it introduces.
  const hasA2uiCard =
    dedupedNativeSurfaces.length > 0 ||
    experienceItems.some(({ experience }) => experience.type === "one.a2ui_surface.v1");
  const leadsIntoConsentCard =
    hasA2uiCard ||
    experienceItems.some(({ experience }) =>
      CONSENT_ASK_EXPERIENCE_TYPES.has(experience.type));

  const showElapsedLabel =
    isStreaming && !textSettled &&
    combinedProgressItems.length === 0 &&
    hasResponseText;
  const shouldDeferAfterCards = Boolean(isStreaming && !isError && leadsIntoConsentCard);
  const immediateNativeSurfaces = shouldDeferAfterCards
    ? dedupedNativeSurfaces.filter(([, surface]) => isLiveBrowserTaskSurface(surface))
    : dedupedNativeSurfaces;
  const deferredNativeSurfacesCount = shouldDeferAfterCards
    ? dedupedNativeSurfaces.length - immediateNativeSurfaces.length
    : 0;
  const immediateExperienceItems = shouldDeferAfterCards
    ? experienceItems.filter(
        ({ experience }) =>
          experience.type === "one.a2ui_surface.v1" && isLiveBrowserTaskSurface(experience.surface),
      )
    : experienceItems;
  const deferredVisibleExperienceCount = shouldDeferAfterCards
    ? experienceItems.filter(
        ({ experience }) =>
          !(experience.type === "one.a2ui_surface.v1" && isLiveBrowserTaskSurface(experience.surface)) &&
          isVisibleStructuredExperience(experience),
      ).length
    : 0;
  const deferredVisibleCardCount = deferredNativeSurfacesCount + deferredVisibleExperienceCount;
  const hasImmediateVisibleCards =
    immediateNativeSurfaces.length > 0 ||
    immediateExperienceItems.some(({ experience }) => isVisibleStructuredExperience(experience));
  const hasVisibleResponse = hasResponseText || Boolean(response);
  const showDeferredLoadingCard = deferredVisibleCardCount > 0 && hasVisibleResponse;
  const hasStructuredContent =
    immediateNativeSurfaces.length > 0 ||
    immediateExperienceItems.length > 0 ||
    showDeferredLoadingCard;
  const pendingIndicator = hasImmediateVisibleCards
    ? null
    : <OneThinkingIndicator phase={pendingPhase} label={pendingLabel} />;

  return (
    <AppStreamPanel
      title="One activity"
      showActivityTrace={showAgentTrace}
      structuredContentPlacement={leadsIntoConsentCard ? "after" : "before"}
      progressItems={combinedProgressItems}
      progressValue={showBatchProgress && currentBatchProgress
        ? driveBatchProgressPercent(currentBatchProgress)
        : null}
      progressIndeterminate={Boolean(
        showBatchProgress && currentBatchProgress &&
        (currentBatchProgress.phase === "searching" ||
          (currentBatchProgress.phase === "fetching" && currentBatchProgress.total === 0) ||
          currentBatchProgress.phase === "summarizing" ||
          currentBatchProgress.phase === "finalizing"),
      )}
      // A running turn shows its elapsed time in an isolated leaf only while
      // prose streams without an active tool trace. A finished turn shows none
      // so live and restored answers match identically.
      statusMessage={showElapsedLabel && streamStartedAtMs !== null
          ? <StreamingElapsedLabel startedAtMs={streamStartedAtMs} />
        : undefined}
      responseText={responseText}
      response={response}
      structuredContent={
        hasStructuredContent ? (
          <div className="space-y-3">
            {immediateNativeSurfaces.map(([id, surface]) => (
              <AgentTurnSurface key={id} surfaceId={id} surface={surface}
                allowFinanceShare={Boolean(nativeFinanceActionMessageId) && !isStreaming && !isError}
                financeActionOfferId={nativeFinanceActionMessageId && !isStreaming && !isError
                  ? JSON.stringify([nativeFinanceActionMessageId, id]) : undefined}
                onConfirmFinanceAnalysis={nativeFinanceActionMessageId && !isStreaming && !isError
                  ? onConfirmFinanceAnalysis : undefined}
                onSurfaceAction={!isStreaming && !isError ? onA2uiSurfaceAction : undefined}
                onFollowUpPrompt={!isStreaming && !isError ? (onA2uiFollowUpPrompt ?? onMailQuickAction) : undefined}
                onBridgeReady={onA2uiBridgeReady ? (bridge) => onA2uiBridgeReady(id, bridge) : undefined}
                portfolioConversationId={allowNativePortfolioRead && !isError ? conversationId ?? undefined : undefined} />
            ))}
            {immediateExperienceItems.map(({ id, experience }) => {
              const scopedCompilation = experience.type === "one.connector_read.v1" &&
                experience.connector === "drive" && experience.ownerCompileQuery &&
                experience.ownerCompileWindow && driveCompilation?.sourceKey ===
                  driveOwnerCompileKey(experience.ownerCompileQuery, experience.ownerCompileWindow)
                ? driveCompilation : undefined;
              return <AgentStructuredExperienceView
                key={id}
                experience={experience}
                conversationId={conversationId}
                allowPortfolioUpload={!isStreaming && !isError}
                allowFinancePreviewStart={allowFinancePreviewStart && !isStreaming && !isError}
                onConfirmFinanceAnalysis={onConfirmFinanceAnalysis}
                onOpenConnections={onOpenConnections}
                allowConnectorAction={activeConnectorActionId === undefined || id === activeConnectorActionId}
                onInformationRequestSubmitted={onInformationRequestSubmitted
                  ? (receipt) => onInformationRequestSubmitted(id, receipt) : undefined}
                onCompileDriveNotes={onCompileDriveNotes}
                onDownloadDriveNotes={scopedCompilation ? onDownloadDriveNotes : undefined}
                driveCompilation={scopedCompilation}
                onMailQuickAction={id === liveMailActionId ? onMailQuickAction : undefined}
                onFollowUpPrompt={!isStreaming && !isError ? (onA2uiFollowUpPrompt ?? onMailQuickAction) : undefined}
                onA2uiSurfaceAction={!isStreaming && !isError ? onA2uiSurfaceAction : undefined}
              />;
            })}
            {showDeferredLoadingCard ? (
              <DeferredStructuredCardsLoading count={deferredVisibleCardCount} />
            ) : null}
          </div>
        ) : null
      }
      responsePendingLabel={pendingTrailingAction ? (
        <div className="flex w-full items-center justify-between gap-2">
          {pendingIndicator}
          {pendingTrailingAction}
        </div>
      ) : pendingIndicator}
      isStreaming={isStreaming}
      isError={isError}
      collapseSingleLiveStep
      opportunities={opportunities}
      className={className}
    />
  );
}
