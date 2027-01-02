"use client";

import { compactActivityReceipts, compactActivityLabel } from "@/lib/agent/compact-activity-receipt";

import { isValidElement, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import dynamic from "next/dynamic";
import {
  ChevronDown,
  Loader2,
  AlertCircle,
  Mail,
  Maximize2,
  RotateCcw,
  ThumbsDown,
  ThumbsUp,
} from "@/components/icons";
import { Capacitor } from "@capacitor/core";
import { openProfilePane } from "@/lib/navigation/profile-pane";
import { ownerPodTurnRecoveryAction } from "@/lib/agent/owner-pod-turn-errors";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { isAndroid } from "@/lib/capacitor/platform";
import { cn } from "@/lib/utils";
import type { AgentPkmPreviewCard } from "@/lib/agent/agent-pkm-memory";
import type { InformationRequestSubmissionReceipt } from "@/components/agent/agent-structured-experience";
import type { WorkspaceConnectorProvider } from "@/lib/agent/connector-read-receipt";
import { CalendarReplyHistory } from "@/components/calendar/calendar-reply-history";
import type { DriveOwnerCompileWindow } from "@/lib/agent/connector-read-receipt";
import type { NegativeNetAcknowledgement } from "@/lib/services/scope-commerce-service";
import {
  OneStreamEventCard,
  SpecialistConsentActionsCard,
  SpecialistPendingConsentRequestCard,
  type OneStreamEventItem,
  type SpecialistConsentActionItem,
  type SpecialistPendingConsentRequestItem,
} from "@/components/agent/specialist-directive-card";
import { ChatCopyButton } from "@/components/agent/chat-copy-button";
import { chatStructuredExperienceItems } from "@/lib/agent/structured-experience-order";
import { actionKey, isDayBrief } from "@/lib/agent/reply-presentation";
import { AgentMarkdown, ReplyPresentationContext } from "@/components/agent/agent-markdown";
import { compactRedundantA2uiProse, humanizeA2uiCopy } from "@/lib/a2ui/humanize-a2ui";
import type { A2uiSurface } from "@/lib/a2ui/surface-store";
import type { ConnectorBrand } from "@/components/agent/connector-brand-mark";
import { AgentResponseReportButton, AgentResponseReportDialog } from "@/components/agent/agent-response-report";
import type { AgentResponseReportReason } from "@/lib/services/agent-chat-client";
import {
  ONE_CHAT_ASSISTANT_BUBBLE_CLASSNAME,
  OneChatBubble,
  chatMessageWidth,
  OneChatTimeSeparator,
} from "@/components/agent/chat-message-styles";
import { safeIsoTimestamp } from "@/lib/agent/chat-time-separators";
import { AgentConnectorContinuationContext } from "@/components/agent/connector-read-receipt";
import { getConnectorAdapter } from "@/lib/connections/connector-adapter-registry";
import {
  AgentTurnStreamPanel,
  AgentActivityMark,
  type AgentActivityIcon,
} from "@/components/agent/agent-turn-stream-panel";
import { MailRowsProvider, mailRowsOf } from "@/components/agent/mail-answer-rows";
import { AgentThinkingRim } from "@/components/app-ui/stream-progress-panel";
import { OneThinkingIndicator, type OneTurnPendingPhase } from "@/components/agent/one-thinking-indicator";
import type { ChatTimeSeparator } from "@/lib/agent/chat-time-separators";
import { AgentMessageReactionBadge } from "../agent-message-reaction";
import { QueuedJoinedCaption } from "@/components/agent/agent-queued-stack";
import { AgentMemoryCaptureStatus, MemoryRemovalLines, type MemoryRemovalLine } from "@/components/agent/agent-memory-capture-status";
import { AgentMessageAttachments } from "@/components/agent/agent-message-attachments";
import {
  classifyMediaPreviewKind,
  FilesMediaPreviewSheet,
  type FilesMediaPreviewEntry,
  type FilesMediaPreviewTarget,
} from "@/components/files/files-media-preview-sheet";
import { downloadChatAttachment, fetchChatAttachmentBytes } from "@/lib/agent/chat-attachments";
import { incomingRequestCheckLabel } from "@/lib/agent/incoming-request-prompt";
import {
  A2UI_SURFACE_SETTLED_EVENT,
  createSettledMailProposalSurface,
  dispatchA2uiSurfaceIntent,
  formatMailConfirmationMessage,
  getSettledMailProposal,
  isPendingMailProposalSurface,
  normalizeValidatedMailProposalId,
  readMailSurfaceField,
} from "@/lib/a2ui/intent-registry";
import type { A2uiSurfaceActionHandler } from "@/components/a2ui/a2ui-surface-view";
import {
  A2uiEphemeralCodeBanner,
  A2uiProgressiveEditorSheet,
  type A2uiProgressiveEditorRequest,
  type A2uiProgressiveEditorSubmission,
} from "@/components/a2ui/a2ui-progressive-editor-sheet";
import {
  getAuthSessionGeneration,
  isValidatedAuthSessionOwnerCurrent,
  snapshotValidatedAuthSessionOwner,
  subscribeAuthSessionGeneration,
  type AuthSessionOwnerSnapshot,
} from "@/lib/auth/session-owner";
import type { FinanceSource } from "@/lib/finance-sharing/contract";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
  snapshotVaultUnlockGeneration,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";
import { AuthService } from "@/lib/services/auth-service";
import {
  EmailDeliveryService,
  type RevealedEphemeralCode,
} from "@/lib/services/email-delivery-service";
import { AgentThoughtProcessSheet } from "@/components/agent/agent-thought-process-sheet";
import { SecretPlaceholderText } from "@/components/secrets/secret-placeholder-text";
import type { GmailInformationRequestSourcePreview } from "@/lib/services/gmail-information-requests-service";
import { useAnimatedStreamText } from "./use-animated-stream-text";
import {
  AGENT_STREAM_RENDER_FRAME_MS,
  getConsentActionsPayload,
  getOneStreamEventPayload,
  getPendingConsentRequestPayload,
  type AgentMessage,
} from "./agent-message-transforms";
import {
  MessageActionBar,
  dispatchOneChatReplyMessage,
  type OneChatReplyMessageDetail,
} from "./message-action-bar";
import {
  MessageLongPressSheet,
  MuseBlockActionMenu,
  MuseReplyBlocks,
  useTouchLongPress,
  type LongPressTarget,
} from "./muse-reply-blocks";
import {
  ChatListExportBar,
  extractStructuredChatExport,
} from "./chat-list-export-bar";

const InlineAdvisorRequestFlow = dynamic(() =>
  import("@/components/finance/advisor/advisor-request-flow").then((module) => module.AdvisorRequestFlow),
);
const InlineAdvisorWorkspace = dynamic(() =>
  import("@/components/finance/advisor/advisor-workspace").then((module) => module.AdvisorWorkspace),
);

function useAnimatedAssistantText(targetText: string, active: boolean) {
  return useAnimatedStreamText(targetText, active, AGENT_STREAM_RENDER_FRAME_MS);
}

export function GmailInformationRequestAttachment({
  loadPreview,
}: {
  loadPreview: () => Promise<GmailInformationRequestSourcePreview>;
}) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<GmailInformationRequestSourcePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const previewRequestRef = useRef(0);
  const previewId = useId();

  useEffect(() => {
    return () => {
      previewRequestRef.current += 1;
    };
  }, []);

  const toggle = async () => {
    const nextOpen = !open;
    setOpen(nextOpen);
    if (!nextOpen) {
      previewRequestRef.current += 1;
      setPreview(null);
      setError(null);
      setLoading(false);
      return;
    }
    if (preview || loading) return;
    const requestId = ++previewRequestRef.current;
    setLoading(true);
    setError(null);
    try {
      const source = await loadPreview();
      if (previewRequestRef.current === requestId) setPreview(source);
    } catch {
      if (previewRequestRef.current === requestId) {
        setError("Couldn’t load this Gmail message. Please try again.");
      }
    } finally {
      if (previewRequestRef.current === requestId) setLoading(false);
    }
  };

  return (
    <div
      className={cn(
        "mt-3 overflow-hidden rounded-[18px] border text-left shadow-[inset_0_1px_0_rgb(255_255_255_/_0.08)] transition-colors",
        open
          ? "border-white/30 bg-white/[0.11]"
          : "border-white/20 bg-white/[0.075] hover:border-white/30 hover:bg-white/[0.11]",
      )}
    >
      <button
        type="button"
        onClick={() => void toggle()}
        aria-expanded={open}
        aria-controls={open ? previewId : undefined}
        className="group relative flex min-h-14 w-full touch-manipulation items-center gap-3 overflow-hidden rounded-[inherit] px-3 py-2.5 text-left transition active:enabled:duration-0 active:enabled:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/70"
      >
        <MaterialRipple variant="none" effect="fill" />
        <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-white/15 bg-black/[0.12] text-white shadow-sm">
          <Mail className="h-[18px] w-[18px]" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold leading-5 text-white">
            Mail
          </span>
          <span className="block text-xs leading-5 text-white/65">
            Selected Gmail message
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1 rounded-full bg-white/[0.10] px-2.5 py-1 text-[11px] font-semibold text-white/90 transition-colors group-hover:bg-white/[0.16]">
          {open ? "Hide" : "View"}
          <ChevronDown
            className={cn(
              "h-3.5 w-3.5 transition-transform duration-150",
              open && "rotate-180",
            )}
            aria-hidden="true"
          />
        </span>
      </button>
      {open ? (
        <div
          id={previewId}
          aria-live="polite"
          className="border-t border-white/15 bg-black/[0.075] px-3.5 py-3.5 text-xs leading-5"
        >
          {loading ? (
            <span className="flex items-center gap-2 text-white/70">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              Loading Gmail message
            </span>
          ) : null}
          {error ? <span className="text-red-100">{error}</span> : null}
          {preview ? (
            <div className="space-y-3 whitespace-pre-wrap break-words">
              <dl className="space-y-2">
                {preview.from ? (
                  <div className="grid grid-cols-[3.5rem_minmax(0,1fr)] gap-2">
                    <dt className="font-medium text-white/55">From</dt>
                    <dd className="min-w-0 text-white/95">{preview.from}</dd>
                  </div>
                ) : null}
                {preview.subject ? (
                  <div className="grid grid-cols-[3.5rem_minmax(0,1fr)] gap-2">
                    <dt className="font-medium text-white/55">Subject</dt>
                    <dd className="min-w-0 font-medium text-white">{preview.subject}</dd>
                  </div>
                ) : null}
              </dl>
              <p className="border-t border-white/15 pt-3 text-white/85">
                {preview.body || "This email has no readable text."}
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type AgentBubbleProps = {
  message: AgentMessage;
  animateEntrance?: boolean;
  activeConnectorActionId?: string | null;
  onOpenConnections?: (provider: WorkspaceConnectorProvider, trigger: HTMLButtonElement) => void;
  onInformationRequestSubmitted?: (activityId: string, receipt: InformationRequestSubmissionReceipt) => Promise<void>;
  onCompileDriveNotes?: (query: string, window: DriveOwnerCompileWindow) => void;
  onDownloadDriveNotes?: () => void;
  onRetry?: () => void;
  retryDisabled?: boolean;
  busyConsentItemId?: string | null;
  turnPanelOpportunities?: ReactNode;
  onConsentRevoke?: (item: SpecialistConsentActionItem) => Promise<void> | void;
  onConsentDetails?: (item: SpecialistConsentActionItem) => void;
  onPendingConsentApprove?: (
    item: SpecialistPendingConsentRequestItem,
    negativeNetAcknowledgement?: NegativeNetAcknowledgement,
  ) => Promise<void> | void;
  onPendingConsentDeny?: (
    item: SpecialistPendingConsentRequestItem,
  ) => Promise<void> | void;
  onPendingConsentDetails?: (item: SpecialistPendingConsentRequestItem) => void;
  onOneStreamOpen?: (item: OneStreamEventItem) => void;
  rating?: "up" | "down" | null;
  onRate?: (rating: "up" | "down" | null) => void;
  reported?: boolean;
  onReport?: (reason: AgentResponseReportReason) => Promise<void>;
  gmailInformationRequestAttachment?: ReactNode;
  driveMemoryReview?: ReactNode;
  /** What the owner's calendar did after this reply: out of date, or a change to undo. */
  calendarNote?: ReactNode;
  /** Said by the app under One's words, for the same reply. */
  memoryRemovals?: readonly MemoryRemovalLine[];
  /** "Edit and send again" on a sent paste: a new turn, never an edit of this one. */
  onResendAttachment?: (index: number, editedText: string) => boolean | void | Promise<boolean | void>;
  onConfirmMemoryNeedsOwner?: (reviewedCards: readonly AgentPkmPreviewCard[]) => Promise<void>;
  /** Continue a paused or gapped memory save job for this message. */
  onRetryMemorySave?: () => Promise<void>;
  pendingMemoryCards?: readonly AgentPkmPreviewCard[];
  canConfirmMemoryNeedsOwner?: boolean;
  onUnlockVault?: () => void;
  /** App-owned background card, never model HTML or persisted chat content. */
  ephemeralCard?: ReactNode;
  /** Compatibility for the existing Business Intelligence card. */
  businessProfileCard?: ReactNode;
  /** Phase-accurate pending indicator driven by live wake/reconnect/stream state. */
  pendingPhase?: OneTurnPendingPhase;
  pendingLabel?: string | null;
  conversationId?: string | null;
  nativeSurfaces?: import("@/lib/a2ui/surface-store").A2uiSurfaces;
  allowNativeFinanceActions?: boolean;
  allowFinancePreviewStart?: boolean;
  onConfirmFinanceAnalysis?: (confirmation: string) => Promise<void>;
  onA2uiFollowUpPrompt?: (prompt: string) => void;
  onA2uiSettleSurface?: (input: {
    messageId: string;
    surfaceId: string;
    status: "confirmed" | "dismissed";
    message: string;
    proposalId?: string;
  }) => void;
  onA2uiAppendConfirmationMessage?: (message: string) => void;
  onMailQuickAction?: (prompt: string) => void;
  onReplyMessage?: (detail: OneChatReplyMessageDetail) => void;
  onDeleteMessage?: (messageId: string) => void;
  /** The row of actions under the message. Off, the same actions open by press and hold, right click or a button. */
  actionRow?: boolean;
  onRefreshClient?: () => void;
  /** Controlled by Profile > Appearance "Reasoning & tools" toggle (default false in Chat workspace). */
  showAgentTrace?: boolean;
  /** Optional suggested follow-ups rendered as a separate section above response actions. */
  followUpsSection?: ReactNode;
  visibleActions?: AgentMessage["followUps"];
  moveReviewTitle?: string;
  moveLocalStartAt?: string;
  moveConfirmLabel?: string;
  activeGoalTitle?: string;
  vaultKey?: string | null;
  vaultOwnerToken?: string | null;
};

function areSlotNodesEqual(prevNode: ReactNode, nextNode: ReactNode): boolean {
  if (Object.is(prevNode, nextNode)) return true;
  if (
    isValidElement(prevNode) &&
    isValidElement(nextNode) &&
    prevNode.type === nextNode.type &&
    prevNode.key !== null &&
    prevNode.key === nextNode.key
  ) {
    const prevProps = (prevNode.props ?? {}) as Record<string, unknown>;
    const nextProps = (nextNode.props ?? {}) as Record<string, unknown>;
    const keys = new Set([...Object.keys(prevProps), ...Object.keys(nextProps)]);
    for (const key of keys) {
      const a = prevProps[key];
      const b = nextProps[key];
      if (typeof a === "function" && typeof b === "function") continue;
      if (!Object.is(a, b)) return false;
    }
    return true;
  }
  return false;
}

export function dedupeThinkingSummary(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const sections = trimmed.split(/(?=^\*\*[^*\n]{2,64}\*\*)/m);
  const kept: string[] = [];
  let previousNormalized = "";
  for (const section of sections) {
    const clean = section.trim();
    if (!clean) continue;
    const normalized = clean.replace(/\s+/g, " ").toLowerCase();
    if (normalized === previousNormalized) continue;
    kept.push(clean);
    previousNormalized = normalized;
  }
  return kept.join("\n\n");
}

function areAgentBubblePropsEqual(
  prev: AgentBubbleProps,
  next: AgentBubbleProps,
): boolean {
  return (
    Object.is(prev.message, next.message) &&
    Boolean(prev.animateEntrance ?? true) === Boolean(next.animateEntrance ?? true) &&
    Boolean(prev.retryDisabled) === Boolean(next.retryDisabled) &&
    (prev.busyConsentItemId ?? null) === (next.busyConsentItemId ?? null) &&
    areSlotNodesEqual(prev.turnPanelOpportunities, next.turnPanelOpportunities) &&
    (prev.rating ?? null) === (next.rating ?? null) &&
    Boolean(prev.reported) === Boolean(next.reported) &&
    areSlotNodesEqual(
      prev.gmailInformationRequestAttachment,
      next.gmailInformationRequestAttachment,
    ) &&
    areSlotNodesEqual(prev.driveMemoryReview, next.driveMemoryReview) &&
    areSlotNodesEqual(prev.calendarNote, next.calendarNote) &&
    (prev.memoryRemovals?.length ?? 0) === (next.memoryRemovals?.length ?? 0) &&
    (prev.memoryRemovals ?? []).every((line, index) => line === next.memoryRemovals?.[index]) &&
    Object.is(prev.pendingMemoryCards, next.pendingMemoryCards) &&
    Boolean(prev.canConfirmMemoryNeedsOwner) === Boolean(next.canConfirmMemoryNeedsOwner) &&
    areSlotNodesEqual(prev.ephemeralCard, next.ephemeralCard) &&
    areSlotNodesEqual(prev.businessProfileCard, next.businessProfileCard) &&
    (prev.pendingPhase ?? "thinking") === (next.pendingPhase ?? "thinking") &&
    (prev.pendingLabel ?? null) === (next.pendingLabel ?? null) &&
    (prev.conversationId ?? null) === (next.conversationId ?? null) &&
    (prev.activeConnectorActionId ?? null) === (next.activeConnectorActionId ?? null) &&
    Object.is(prev.nativeSurfaces, next.nativeSurfaces) &&
    Boolean(prev.allowNativeFinanceActions) === Boolean(next.allowNativeFinanceActions) &&
    Boolean(prev.allowFinancePreviewStart) === Boolean(next.allowFinancePreviewStart) &&
    Boolean(prev.onOpenConnections) === Boolean(next.onOpenConnections) &&
    Boolean(prev.onInformationRequestSubmitted) === Boolean(next.onInformationRequestSubmitted) &&
    Boolean(prev.onCompileDriveNotes) === Boolean(next.onCompileDriveNotes) &&
    Boolean(prev.onDownloadDriveNotes) === Boolean(next.onDownloadDriveNotes) &&
    Boolean(prev.onRetry) === Boolean(next.onRetry) &&
    Boolean(prev.onConsentRevoke) === Boolean(next.onConsentRevoke) &&
    Boolean(prev.onConsentDetails) === Boolean(next.onConsentDetails) &&
    Boolean(prev.onPendingConsentApprove) === Boolean(next.onPendingConsentApprove) &&
    Boolean(prev.onPendingConsentDeny) === Boolean(next.onPendingConsentDeny) &&
    Boolean(prev.onPendingConsentDetails) === Boolean(next.onPendingConsentDetails) &&
    Boolean(prev.onOneStreamOpen) === Boolean(next.onOneStreamOpen) &&
    Boolean(prev.onRate) === Boolean(next.onRate) &&
    Boolean(prev.onReport) === Boolean(next.onReport) &&
    Boolean(prev.onResendAttachment) === Boolean(next.onResendAttachment) &&
    Boolean(prev.onConfirmMemoryNeedsOwner) === Boolean(next.onConfirmMemoryNeedsOwner) &&
    Boolean(prev.onRetryMemorySave) === Boolean(next.onRetryMemorySave) &&
    Boolean(prev.onUnlockVault) === Boolean(next.onUnlockVault) &&
    Boolean(prev.onConfirmFinanceAnalysis) === Boolean(next.onConfirmFinanceAnalysis) &&
    Object.is(prev.onA2uiFollowUpPrompt ?? null, next.onA2uiFollowUpPrompt ?? null) &&
    Object.is(prev.onA2uiSettleSurface ?? null, next.onA2uiSettleSurface ?? null) &&
    Object.is(
      prev.onA2uiAppendConfirmationMessage ?? null,
      next.onA2uiAppendConfirmationMessage ?? null,
    ) &&
    Object.is(prev.onMailQuickAction ?? null, next.onMailQuickAction ?? null) &&
    Boolean(prev.onReplyMessage) === Boolean(next.onReplyMessage) &&
    Boolean(prev.onDeleteMessage) === Boolean(next.onDeleteMessage) &&
    (prev.actionRow ?? true) === (next.actionRow ?? true) &&
    Boolean(prev.onRefreshClient) === Boolean(next.onRefreshClient) &&
    Boolean(prev.showAgentTrace ?? true) === Boolean(next.showAgentTrace ?? true) &&
    areSlotNodesEqual(prev.followUpsSection, next.followUpsSection) &&
    prev.moveReviewTitle === next.moveReviewTitle &&
    prev.moveLocalStartAt === next.moveLocalStartAt &&
    prev.moveConfirmLabel === next.moveConfirmLabel &&
    prev.activeGoalTitle === next.activeGoalTitle &&
    prev.visibleActions?.length === next.visibleActions?.length &&
    (prev.visibleActions ?? []).every((action, i) => action === next.visibleActions?.[i]) &&
    (prev.vaultKey ?? null) === (next.vaultKey ?? null) &&
    (prev.vaultOwnerToken ?? null) === (next.vaultOwnerToken ?? null)
  );
}

export const AgentBubble = memo(function AgentBubble({
  message,
  animateEntrance = true,
  activeConnectorActionId,
  onOpenConnections,
  onInformationRequestSubmitted,
  onCompileDriveNotes,
  onDownloadDriveNotes,
  onRetry,
  retryDisabled = false,
  busyConsentItemId = null,
  turnPanelOpportunities,
  onConsentRevoke,
  onConsentDetails,
  onPendingConsentApprove,
  onPendingConsentDeny,
  onPendingConsentDetails,
  onOneStreamOpen,
  rating = null,
  onRate,
  reported = false,
  onReport,
  gmailInformationRequestAttachment,
  driveMemoryReview,
  calendarNote,
  memoryRemovals = [],
  onResendAttachment,
  onConfirmMemoryNeedsOwner,
  onRetryMemorySave,
  pendingMemoryCards,
  canConfirmMemoryNeedsOwner,
  onUnlockVault,
  ephemeralCard,
  businessProfileCard,
  pendingPhase = "thinking",
  pendingLabel = null,
  conversationId,
  nativeSurfaces,
  allowNativeFinanceActions,
  allowFinancePreviewStart = false,
  onConfirmFinanceAnalysis,
  onA2uiFollowUpPrompt,
  onA2uiSettleSurface,
  onA2uiAppendConfirmationMessage,
  onMailQuickAction,
  onReplyMessage,
  onDeleteMessage,
  actionRow = true,
  onRefreshClient,
  showAgentTrace = true,
  followUpsSection,
  visibleActions,
  moveReviewTitle,
  moveLocalStartAt,
  moveConfirmLabel,
  activeGoalTitle,
  vaultKey = null,
  vaultOwnerToken = null,
}: AgentBubbleProps) {
  const presentation = useMemo(() => {
    if (message.role !== "assistant" || message.status === "error") return null;
    const actions = new Set<string>();
    for (const action of visibleActions ?? []) {
      actions.add(actionKey(action.label));
    }
    if (activeGoalTitle) actions.add(actionKey(activeGoalTitle));
    return {
      moveTitle: moveReviewTitle,
      moveLocalStartAt,
      confirmLabel: moveConfirmLabel,
      dayBrief: message.status === "done" && isDayBrief(message.streamEvents ?? []),
      actions,
    };
  }, [message.role, message.status, message.streamEvents, activeGoalTitle, moveReviewTitle, moveLocalStartAt, moveConfirmLabel, visibleActions]);
  const backgroundCard = ephemeralCard ?? businessProfileCard;
  const [thoughtExpandedInline, setThoughtExpandedInline] = useState(false);
  const [thoughtOpen, setThoughtOpen] = useState(false);
  const vaultSessionEpoch = useSyncExternalStore(
    subscribeVaultSessionEpoch,
    snapshotVaultSessionEpoch,
    () => 0,
  );
  const authSessionGeneration = useSyncExternalStore(
    subscribeAuthSessionGeneration,
    getAuthSessionGeneration,
    () => null,
  );
  const latestVaultCredentialsRef = useRef({ vaultKey, vaultOwnerToken });
  useLayoutEffect(() => {
    latestVaultCredentialsRef.current = { vaultKey, vaultOwnerToken };
  }, [vaultKey, vaultOwnerToken]);
  const [advisorPickerState, setAdvisorPickerState] = useState<{
    context: FinanceShareContext;
    source: FinanceSource;
    openedEpoch: number;
    owner: AuthSessionOwnerSnapshot;
    vaultKey: string;
    vaultOwnerToken: string;
  } | null>(null);
  const [activeAdvisorRequest, setActiveAdvisorRequest] = useState<{
    id: string;
    context: FinanceShareContext;
    openedEpoch: number;
    owner: AuthSessionOwnerSnapshot;
    vaultKey: string;
    vaultOwnerToken: string;
  } | null>(null);
  const isAdvisorSessionCurrent = useCallback(
    (
      entry: {
        openedEpoch: number;
        owner: AuthSessionOwnerSnapshot;
        vaultKey: string;
        vaultOwnerToken: string;
      } | null,
    ) =>
      Boolean(
        entry &&
          vaultKey &&
          vaultOwnerToken &&
          entry.vaultKey === vaultKey &&
          entry.vaultOwnerToken === vaultOwnerToken &&
          entry.openedEpoch === vaultSessionEpoch &&
          isVaultSessionEpochCurrent(entry.openedEpoch) &&
          isValidatedAuthSessionOwnerCurrent(entry.owner),
      ),
    [vaultKey, vaultOwnerToken, vaultSessionEpoch],
  );
  useEffect(() => {
    setAdvisorPickerState((prev) => (isAdvisorSessionCurrent(prev) ? prev : null));
    setActiveAdvisorRequest((prev) => (isAdvisorSessionCurrent(prev) ? prev : null));
  }, [isAdvisorSessionCurrent, authSessionGeneration]);
  const thoughtTriggerRef = useRef<HTMLButtonElement | null>(null);
  // The rating is owned by the workspace so it survives a reload; the bubble
  // only reflects it. It used to be local state that died with the tab, which
  // meant nobody could ever read what people thought of an answer.
  const liked = rating === "up";
  const disliked = rating === "down";
  const isUser = message.role === "user";
  const isStreaming = message.status === "streaming";
  const writing = !isUser && isStreaming && !message.textSettled;
  const isError = message.status === "error";
  const retryLabel = isError ? "Try again" : "Regenerate response";
  const thinkingSummary =
    !isUser &&
    !isError &&
    !message.receiptRedacted &&
    !message.consentAccessEnded &&
    !message.consentBundleId
      ? dedupeThinkingSummary(message.thinkingSummary ?? "")
      : "";
  const hasThinkingSummary = thinkingSummary.length > 0;
  const isThinkingStreaming = Boolean(
    hasThinkingSummary && isStreaming && message.isThinkingStreaming,
  );
  const streamEvents = (message.streamEvents ?? []).filter(
    (event) => event.label !== "Memory" && event.label !== "Add to Memory",
  );
  const structuredExperiences = chatStructuredExperienceItems(message);
  const mailRows = isUser ? undefined : mailRowsOf(structuredExperiences);
  // Use the activity surface only while a turn is active or when the settled
  // turn has safe, inspectable activity. Plain completed answers stay readable.
  const hasStreamContent =
    isStreaming ||
    streamEvents.length > 0 ||
    Boolean(message.sources?.length) ||
    structuredExperiences.length > 0 || Boolean(nativeSurfaces?.size);
  const shouldRenderStreamPanel =
    !isUser && !isError && hasStreamContent && !message.renderAsPlainAssistantMessage;
  const animated = useAnimatedAssistantText(
    message.text,
    writing,
  );
  const rawAssistantText = isUser ? message.text : animated.displayedText;
  const [settledMailSurfaces, setSettledMailSurfaces] = useState<Map<string, A2uiSurface> | null>(
    null,
  );
  const resolveMailSettledSurface = useCallback(
    (surfaceId: string, surface: A2uiSurface): A2uiSurface => {
      const localSettled = settledMailSurfaces?.get(surfaceId);
      if (localSettled) return localSettled;
      const proposalId =
        normalizeValidatedMailProposalId(surface.dataModel?.proposalId) ??
        (() => {
          for (const comp of surface.components.values()) {
            if (comp.component === "ActionRow") {
              for (const item of comp.actions) {
                if (item.intent.startsWith("mail.review_send:")) {
                  const candidate = normalizeValidatedMailProposalId(
                    item.intent.slice("mail.review_send:".length),
                  );
                  if (candidate) return candidate;
                }
              }
            }
          }
          return undefined;
        })();
      if (proposalId && isPendingMailProposalSurface(surface, proposalId)) {
        const existing = getSettledMailProposal(proposalId);
        if (existing) {
          const mailStatus =
            typeof existing.result.status === "string" && existing.result.status.trim()
              ? existing.result.status.trim().toLowerCase()
              : "sent";
          const confirmationMessage = formatMailConfirmationMessage(existing.result, surface);
          return createSettledMailProposalSurface(surface, {
            mailStatus,
            confirmationMessage,
          });
        }
      }
      return surface;
    },
    [settledMailSurfaces],
  );
  const effectiveNativeSurfaces = !isUser && nativeSurfaces?.size
    ? (() => {
        let changed = false;
        const next = new Map<string, A2uiSurface>();
        for (const [sid, surf] of nativeSurfaces.entries()) {
          const resolved = resolveMailSettledSurface(sid, surf);
          if (resolved !== surf) changed = true;
          next.set(sid, resolved);
        }
        return changed ? next : nativeSurfaces;
      })()
    : nativeSurfaces;
  const effectiveStructuredExperiences = !isUser && structuredExperiences.length > 0
    ? (() => {
        let changed = false;
        const mapped = structuredExperiences.map((item) => {
          if (item.experience.type !== "one.a2ui_surface.v1") return item;
          const resolved = resolveMailSettledSurface(
            item.experience.surfaceId,
            item.experience.surface,
          );
          if (resolved === item.experience.surface) return item;
          changed = true;
          return {
            ...item,
            experience: {
              ...item.experience,
              surface: resolved,
            },
          };
        });
        return changed ? mapped : structuredExperiences;
      })()
    : structuredExperiences;
  const hasPendingMailDraftSurface = !isUser && (
    Boolean(
      effectiveNativeSurfaces &&
        [...effectiveNativeSurfaces.values()].some(
          (surf) =>
            surf.dataModel?.settledStatus !== "confirmed" &&
            surf.dataModel?.settledStatus !== "dismissed" &&
            (surf.dataModel?.surfaceKind === "mail_draft" ||
              [...surf.components.values()].some(
                (comp) =>
                  comp.component === "ActionRow" &&
                  comp.actions.some((item) => !item.disabled && item.intent.startsWith("mail.review_send")),
              )),
        ),
    ) ||
    effectiveStructuredExperiences.some(
      (item) =>
        item.experience.type === "one.a2ui_surface.v1" &&
        item.experience.surface.dataModel?.settledStatus !== "confirmed" &&
        item.experience.surface.dataModel?.settledStatus !== "dismissed" &&
        (item.experience.surface.dataModel?.surfaceKind === "mail_draft" ||
          [...item.experience.surface.components.values()].some(
            (comp) =>
              comp.component === "ActionRow" &&
              comp.actions.some((act) => !act.disabled && act.intent.startsWith("mail.review_send")),
          )),
    )
  );
  const mailSurfaceSourcesRef = useRef({
    nativeSurfaces,
    structuredExperiences,
  });
  useLayoutEffect(() => {
    mailSurfaceSourcesRef.current = { nativeSurfaces, structuredExperiences };
  });
  useEffect(() => {
    if (!hasPendingMailDraftSurface || typeof window === "undefined") return;
    const handleMailSettled = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          surfaceId?: string;
          proposalId?: string;
          domain?: string;
          status?: "confirmed" | "dismissed";
          mailStatus?: string;
          message?: string;
          result?: Record<string, unknown>;
        }>
      ).detail;
      if (detail?.domain !== "mail") return;
      const { nativeSurfaces: liveNative, structuredExperiences: liveStructured } =
        mailSurfaceSourcesRef.current;
      const candidates: Array<[string, A2uiSurface]> = [];
      if (liveNative?.size) {
        for (const entry of liveNative.entries()) candidates.push(entry);
      }
      for (const item of liveStructured) {
        if (item.experience.type === "one.a2ui_surface.v1") {
          candidates.push([item.experience.surfaceId, item.experience.surface]);
        }
      }
      const updates: Array<[string, A2uiSurface]> = [];
      for (const [sid, surf] of candidates) {
        const matchesSurface = Boolean(detail.surfaceId && detail.surfaceId === sid);
        const matchesProposal = isPendingMailProposalSurface(surf, detail.proposalId);
        if (!matchesSurface && !matchesProposal) continue;
        const mailStatus =
          detail.mailStatus ||
          (typeof detail.result?.status === "string" && detail.result.status.trim()
            ? detail.result.status.trim().toLowerCase()
            : "sent");
        const confirmationMessage = formatMailConfirmationMessage(
          {
            status: mailStatus,
            ...(detail.result ?? {}),
          },
          surf,
        );
        const surfaceRecipient = readMailSurfaceField(surf, "to");
        const finalMessage =
          detail.message &&
          (!surfaceRecipient || detail.message.includes(surfaceRecipient))
            ? detail.message
            : confirmationMessage;
        updates.push([
          sid,
          createSettledMailProposalSurface(surf, {
            mailStatus,
            confirmationMessage: finalMessage,
          }),
        ]);
      }
      if (updates.length === 0) return;
      setSettledMailSurfaces((prev) => {
        const next = new Map(prev ?? []);
        for (const [sid, settled] of updates) {
          next.set(sid, settled);
        }
        return next;
      });
    };
    window.addEventListener(A2UI_SURFACE_SETTLED_EVENT, handleMailSettled);
    return () => window.removeEventListener(A2UI_SURFACE_SETTLED_EVENT, handleMailSettled);
  }, [hasPendingMailDraftSurface]);
  const combinedA2uiSurfaces = !isUser
    ? (() => {
        const merged = new Map<string, A2uiSurface>();
        if (effectiveNativeSurfaces?.size) {
          for (const [sid, surf] of effectiveNativeSurfaces.entries()) {
            merged.set(sid, surf);
          }
        }
        for (const item of effectiveStructuredExperiences) {
          if (item.experience.type === "one.a2ui_surface.v1") {
            merged.set(item.experience.surfaceId, item.experience.surface);
          }
        }
        return merged;
      })()
    : undefined;
  const assistantText = isUser
    ? rawAssistantText
    : isStreaming
      ? humanizeA2uiCopy(rawAssistantText) ?? rawAssistantText
      : compactRedundantA2uiProse(rawAssistantText, combinedA2uiSurfaces);
  const backgroundOnly = Boolean(backgroundCard) && Boolean(message.ephemeral) &&
    !isUser && !isStreaming && !isError && !shouldRenderStreamPanel &&
    assistantText.trim().length === 0;
  const consentActionsPayload = !isUser
    ? getConsentActionsPayload(message.specialistDirective ?? null)
    : null;
  const canRenderConsentActions = Boolean(
    consentActionsPayload && onConsentRevoke && onConsentDetails,
  );
  const pendingConsentRequestPayload = !isUser
    ? getPendingConsentRequestPayload(message.specialistDirective ?? null)
    : null;
  const canRenderPendingConsentRequest = Boolean(
    pendingConsentRequestPayload &&
    onPendingConsentApprove &&
    onPendingConsentDeny &&
    onPendingConsentDetails,
  );
  const oneStreamEventPayload = !isUser
    ? getOneStreamEventPayload(message.specialistDirective ?? null)
    : null;
  const canRenderOneStreamEvent = Boolean(
    oneStreamEventPayload && onOneStreamOpen,
  );
  const isRedundantPendingConsentLead =
    canRenderPendingConsentRequest &&
    /is asking for access\.(?:\s*Review the request here in Agent One\.)?$/i.test(
      assistantText.trim(),
    );
  const visibleAssistantText = isRedundantPendingConsentLead ? "" : assistantText;
  const hasResponseActions =
    !isUser &&
    !message.ephemeral &&
    !isStreaming &&
    // A failed reply often has no words. It can still be deleted in one tap.
    (visibleAssistantText.trim().length > 0 || (isError && Boolean(onDeleteMessage)));
  const showResponseActions = hasResponseActions && actionRow;
  // One receives the full guarded request; the owner reads the short form.
  const userMessageText = isUser ? incomingRequestCheckLabel(message.text) ?? message.text : "";
  const hasUserActions =
    isUser &&
    !message.ephemeral &&
    (userMessageText.trim().length > 0 || Boolean(onDeleteMessage));
  const showUserActions = hasUserActions && actionRow;
  const exportSourceText =
    !isUser && !message.ephemeral && !isStreaming && !isError
      ? visibleAssistantText
      : "";
  const hasTurnCard = Boolean(
    message.structuredExperience ||
      (structuredExperiences && structuredExperiences.length > 0) ||
      nativeSurfaces?.size ||
      backgroundCard ||
      canRenderConsentActions ||
      canRenderPendingConsentRequest ||
      canRenderOneStreamEvent,
  );
  const exportBesideCard = hasTurnCard || Boolean(message.actionCards?.length);
  const hasStructuredListExport = Boolean(
    exportSourceText &&
      extractStructuredChatExport(exportSourceText, {
        fileRequested: message.fileOffered,
        besideCard: exportBesideCard,
      }),
  );
  // Give the assistant turn the same rounded-card shape as the user bubble
  // (just in a neutral tone, not primary) so both sides of the conversation
  // read as one consistent rhythm. The stream panel and the consent-actions-
  // only turn (nothing rendered here; actions render elsewhere) own their
  // own framing, so they're excluded to avoid a double card or an empty box.
  const showAssistantBubble =
    !isUser &&
    !shouldRenderStreamPanel &&
    !backgroundOnly &&
    (visibleAssistantText.trim().length > 0 ||
      !(
        canRenderConsentActions ||
        canRenderPendingConsentRequest ||
        canRenderOneStreamEvent
      ));

  const connectorContinuation = useContext(AgentConnectorContinuationContext);
  // Only settled, successful prose-only answers float controls directly under
  // the paragraph; when structured cards, export tiles, or A2UI surfaces follow
  // the prose, place the response controls in the bottom flow row below them so
  // icons never collide with card borders or brand badges.
  const hasAttachedTurnCards = Boolean(
    followUpsSection || hasTurnCard || turnPanelOpportunities || hasStructuredListExport,
  );
  const [longPressTarget, setLongPressTarget] = useState<(LongPressTarget & {
    authGeneration: number | null;
    unlockGeneration: number;
    hadVaultKey: boolean;
    conversationId?: string | null;
    messageId: string;
  }) | null>(null);
  // Remove the entire presence owner on revocation, even during an exit.
  // Silent token renewal alone does not end the current unlock.
  if (longPressTarget && (
    longPressTarget.authGeneration !== authSessionGeneration ||
    longPressTarget.unlockGeneration !== snapshotVaultUnlockGeneration() ||
    (longPressTarget.hadVaultKey && !vaultKey) ||
    longPressTarget.conversationId !== conversationId ||
    longPressTarget.messageId !== message.id ||
    message.receiptRedacted || message.consentAccessEnded
  )) setLongPressTarget(null);
  const openLongPress = (
    text: string,
    trigger: HTMLElement,
    anchor: { x: number; y: number } | null = null,
  ) => {
    if (!isVaultSessionEpochCurrent(vaultSessionEpoch) || authSessionGeneration !== getAuthSessionGeneration()) return;
    setLongPressTarget({
      text,
      trigger,
      role: message.role,
      anchor,
      messageId: message.id,
      conversationId,
      authGeneration: authSessionGeneration,
      unlockGeneration: snapshotVaultUnlockGeneration(),
      hadVaultKey: Boolean(vaultKey),
    });
  };
  const [reportOpen, setReportOpen] = useState(false);
  const userTouchHoldProps = useTouchLongPress(
    isUser && (userMessageText || hasUserActions)
      ? (trigger, anchor) => openLongPress(userMessageText, trigger, anchor)
      : undefined,
  );
  const wholeText = isUser ? userMessageText : isError ? assistantText || message.errorNotice || "" : message.text || assistantText;
  const errorHoldProps = useTouchLongPress(
    isError && hasResponseActions
      ? (trigger, anchor) => openLongPress(wholeText, trigger, anchor)
      : undefined,
  );
  const hoverResponseActions = showResponseActions && !isError && !hasAttachedTurnCards;
  const userActionButtons = showUserActions ? (
    <MessageActionBar
      messageId={message.id}
      role="user"
      text={userMessageText}
      conversationId={conversationId}
      onReplyMessage={onReplyMessage}
      onDeleteMessage={onDeleteMessage}
    />
  ) : null;
  const responseActionButtons = (
    <MessageActionBar
      messageId={message.id}
      role="assistant"
      text={message.text || assistantText}
      conversationId={conversationId}
      onReplyMessage={onReplyMessage}
      onDeleteMessage={onDeleteMessage}
      showCopy={!isError}
      showReply={!isError}
      copyControl={<ChatCopyButton text={message.text || assistantText} />}
      extraActions={
        !isError ? (
          <>
            <button
              type="button"
              onClick={() => onRate?.(liked ? null : "up")}
              className={cn(
                "relative grid h-7 w-7 touch-manipulation place-items-center overflow-hidden rounded-md border transition-[background-color,border-color,color,opacity] duration-[120ms] ease-[var(--ease-out)] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60",
                liked
                  ? "border-transparent bg-[color:var(--app-accent)]/10 text-[color:var(--app-accent)]"
                  : "border-transparent text-[rgba(0,0,0,0.46)] [@media(hover:hover)_and_(pointer:fine)]:hover:border-black/10 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-black/[0.04] [@media(hover:hover)_and_(pointer:fine)]:hover:text-[#1d1d1f] dark:text-zinc-500 [@media(hover:hover)_and_(pointer:fine)]:dark:hover:border-white/10 [@media(hover:hover)_and_(pointer:fine)]:dark:hover:bg-white/[0.06] [@media(hover:hover)_and_(pointer:fine)]:dark:hover:text-zinc-200",
              )}
              aria-label="Like response"
              aria-pressed={liked}
              title="Like response"
            >
              <ThumbsUp className="h-3.5 w-3.5" weight={liked ? "fill" : "regular"} />
              <MaterialRipple variant="none" effect="glass" />
            </button>
            <button
              type="button"
              onClick={() => onRate?.(disliked ? null : "down")}
              className={cn(
                "relative grid h-7 w-7 touch-manipulation place-items-center overflow-hidden rounded-md border transition-[background-color,border-color,color,opacity] duration-[120ms] ease-[var(--ease-out)] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60",
                disliked
                  ? "border-transparent bg-[color:var(--app-accent)]/10 text-[color:var(--app-accent)]"
                  : "border-transparent text-[rgba(0,0,0,0.46)] [@media(hover:hover)_and_(pointer:fine)]:hover:border-black/10 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-black/[0.04] [@media(hover:hover)_and_(pointer:fine)]:hover:text-[#1d1d1f] dark:text-zinc-500 [@media(hover:hover)_and_(pointer:fine)]:dark:hover:border-white/10 [@media(hover:hover)_and_(pointer:fine)]:dark:hover:bg-white/[0.06] [@media(hover:hover)_and_(pointer:fine)]:dark:hover:text-zinc-200",
              )}
              aria-label="Dislike response"
              aria-pressed={disliked}
              title="Dislike response"
            >
              <ThumbsDown className="h-3.5 w-3.5" weight={disliked ? "fill" : "regular"} />
              <MaterialRipple variant="none" effect="glass" />
            </button>
            {onReport && isAndroid() ? (
              // Google Play AI-Generated Content policy. Android only for
              // now, so iOS and web chat stay exactly as they are.
              <AgentResponseReportButton reported={reported} onReport={onReport} />
            ) : null}
          </>
        ) : null
      }
      trailingActions={
        onRetry && !(isError && message.errorNotice) ? (
          <button
            type="button"
            onClick={onRetry}
            disabled={retryDisabled}
            className="relative ml-1 inline-flex h-7 shrink-0 touch-manipulation items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-md border border-transparent px-2 text-xs font-medium text-[rgba(0,0,0,0.46)] transition-[background-color,border-color,color,opacity] duration-[120ms] ease-[var(--ease-out)] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 [@media(hover:hover)_and_(pointer:fine)]:hover:border-black/10 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-black/[0.04] [@media(hover:hover)_and_(pointer:fine)]:hover:text-[#1d1d1f] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 disabled:cursor-not-allowed disabled:opacity-45 dark:text-zinc-500 [@media(hover:hover)_and_(pointer:fine)]:dark:hover:border-white/10 [@media(hover:hover)_and_(pointer:fine)]:dark:hover:bg-white/[0.06] [@media(hover:hover)_and_(pointer:fine)]:dark:hover:text-zinc-200"
            aria-label={retryLabel}
            title={retryLabel}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {isError ? <span>{retryLabel}</span> : null}
            <MaterialRipple variant="none" effect="glass" disabled={retryDisabled} />
          </button>
        ) : null
      }
    />
  );
  const hoverResponseActionsNode = hoverResponseActions ? (
    <div
      data-agent-response-actions="hover"
      className="one-chat-hover-actions items-center text-[rgba(0,0,0,0.46)] dark:text-zinc-500"
    >
      {responseActionButtons}
    </div>
  ) : null;

  const renderThoughtDisclosure = () => {
    if (!hasThinkingSummary || !showAgentTrace) return null;
    const label = isThinkingStreaming
      ? "View live thought process"
      : "View thought process";
    const headingMatches = [...thinkingSummary.matchAll(/^\*\*([^*\n]{2,64})\*\*/gm)].map(
      (match) => match[1]!.trim(),
    );
    const activeHeading = headingMatches.at(-1) ?? null;
    const stepCount = headingMatches.length;
    return (
      <Collapsible
        open={thoughtExpandedInline}
        onOpenChange={setThoughtExpandedInline}
        data-agent-thought-rim="true"
        className="mb-1"
      >
        <div className="flex items-center justify-between gap-2">
          <CollapsibleTrigger asChild>
            <button
              ref={thoughtTriggerRef}
              type="button"
              data-testid="agent-bubble-thought-trigger"
              data-streaming={isThinkingStreaming ? "true" : undefined}
              aria-label={label}
              aria-expanded={thoughtExpandedInline || thoughtOpen}
              title={isThinkingStreaming ? "Thought process (live)" : "Thought process"}
              className={cn(
                "group relative inline-flex min-h-7 [@media(pointer:coarse)]:min-h-11 max-w-full cursor-pointer items-center gap-1.5 overflow-hidden rounded-[8px] bg-transparent px-2.5 py-1 text-left text-[12.5px] font-medium tracking-[-0.01em] text-muted-foreground/75 transition-[color,background-color,opacity] duration-[160ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none active:opacity-80 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-foreground/[0.04] [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground dark:[@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/[0.05] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--app-focus-ring)]",
              )}
            >
              <AgentThinkingRim
                active={isStreaming}
                fault={streamEvents.some((event) => event.status === "error")}
              />
              <span>
                {isThinkingStreaming ? "Thinking" : "Thought process"}
              </span>
              {isThinkingStreaming && activeHeading ? (
                <span className="hidden max-w-[16rem] break-words font-normal text-muted-foreground/65 sm:inline">
                  · {activeHeading}
                </span>
              ) : !isThinkingStreaming && stepCount > 1 ? (
                <span className="font-normal tabular-nums text-muted-foreground/55">
                  · {stepCount}
                </span>
              ) : null}
              <ChevronDown
                aria-hidden="true"
                className={cn(
                  "size-3 shrink-0 opacity-50 transition-[transform,opacity] duration-[200ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none group-hover:opacity-85",
                  thoughtExpandedInline ? "rotate-0" : "-rotate-90",
                )}
              />
              <MaterialRipple variant="none" effect="glass" />
            </button>
          </CollapsibleTrigger>
          {thoughtExpandedInline ? (
            <div className="inline-flex shrink-0 items-center gap-1.5">
              {isThinkingStreaming ? (
                <span
                  data-testid="agent-thought-streaming-badge"
                  className="text-[10.5px] font-medium text-[color:var(--app-accent)]"
                >
                  Live
                </span>
              ) : null}
              <button
                type="button"
                aria-label="Open thought process side panel"
                title="Open in side panel"
                onClick={() => {
                  setThoughtExpandedInline(false);
                  setThoughtOpen(true);
                }}
                className="relative inline-flex size-6 [@media(pointer:coarse)]:size-11 shrink-0 touch-manipulation items-center justify-center overflow-hidden rounded-md text-muted-foreground/60 transition-[color,background-color,opacity] duration-[120ms] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--app-focus-ring)]"
              >
                <Maximize2 className="size-3" aria-hidden="true" />
                <MaterialRipple variant="none" effect="glass" />
              </button>
            </div>
          ) : null}
        </div>
        <CollapsibleContent>
          <div
            data-testid="agent-thought-process-sheet"
            className="mt-1 ml-1 max-h-[min(34dvh,22rem)] overflow-y-auto overscroll-contain border-l border-foreground/[0.09] pl-3.5 pr-1 text-[12.5px] leading-[1.6] text-muted-foreground/85 dark:border-white/[0.1]"
          >
            <AgentMarkdown text={thinkingSummary} isStreaming={isThinkingStreaming} />
          </div>
        </CollapsibleContent>
      </Collapsible>
    );
  };

  const visibleCompactReceipts = (() => {
    if (isUser) return [];
    const seen = new Set<string>();
    const hasBrowserToolStep = streamEvents.some(
      (event) => event.toolBadge === "start_browser_task",
    );
    return compactActivityReceipts(message.compactActivityReceipts).filter((receipt) => {
      const label = compactActivityLabel(receipt);
      if ((hasBrowserToolStep || Boolean(backgroundCard)) && receipt.kind !== "browser_sign_in") {
        return false;
      }
      if (seen.has(label)) return false;
      seen.add(label);
      return true;
    });
  })();

  // Undefined until first use. On dismissal, null clears the payload and
  // lets the mounted sheet finish its close animation and restore focus.
  const [progressiveEditorReq, setProgressiveEditorReq] =
    useState<A2uiProgressiveEditorRequest | null>();
  const [deliverablePreview, setDeliverablePreview] =
    useState<FilesMediaPreviewTarget<FilesMediaPreviewEntry> | null>();
  const [ephemeralCode, setEphemeralCode] = useState<RevealedEphemeralCode | null>(null);
  const [inlineA2uiNotice, setInlineA2uiNotice] = useState<{
    tone: "ok" | "err";
    text: string;
  } | null>(null);

  useEffect(() => {
    if (!inlineA2uiNotice) return;
    const t = window.setTimeout(() => setInlineA2uiNotice(null), 6000);
    return () => window.clearTimeout(t);
  }, [inlineA2uiNotice]);

  const handleA2uiSurfaceActionRef = useRef<
    | ((
        surfaceId: string,
        intent: string,
        payload?: Parameters<A2uiSurfaceActionHandler>[2],
      ) => Promise<void>)
    | null
  >(null);

  const handleProgressiveEditorSubmit = useCallback(
    (sub: A2uiProgressiveEditorSubmission) => {
      const submitPrompt = onA2uiFollowUpPrompt ?? onMailQuickAction;
      const acctSuffix = sub.accountEmail ? ` using account ${sub.accountEmail}` : "";
      if (sub.kind === "mail") {
        const req = progressiveEditorReq;
        const sealedProposalId = normalizeValidatedMailProposalId(sub.target ?? req?.target);
        const fieldsUnchanged =
          req?.kind === "mail" &&
          sub.to === (req.to ?? "").trim() &&
          sub.subject === (req.subject ?? "").trim() &&
          sub.body === (req.body ?? "").trim() &&
          sub.accountEmail === (req.accountEmail ?? req.accountOptions?.[0] ?? "").trim();
        if (
          sealedProposalId &&
          fieldsUnchanged &&
          req?.surfaceId &&
          handleA2uiSurfaceActionRef.current
        ) {
          void handleA2uiSurfaceActionRef.current(
            req.surfaceId,
            `mail.review_send:${sealedProposalId}`,
          );
          return;
        }
        const parts = [
          sub.to ? `To: ${sub.to}` : "",
          sub.subject ? `Subject: ${sub.subject}` : "",
          sub.body ? `Message: ${sub.body}` : "",
        ]
          .filter(Boolean)
          .join(" · ");
        const prompt = `Confirm and send updated email draft${acctSuffix}${parts ? ` (${parts})` : ""}.`;
        if (submitPrompt) {
          submitPrompt(prompt);
        } else {
          const reply = onReplyMessage ?? dispatchOneChatReplyMessage;
          reply({
            messageId: message.id,
            role: "assistant",
            text: prompt,
            conversationId,
          });
          setInlineA2uiNotice({
            tone: "ok",
            text: "Loaded your updated email draft in the reply box.",
          });
        }
        return;
      }
      if (!submitPrompt) return;
      if (sub.kind === "calendar") {
        submitPrompt(
          `Confirm updated calendar event "${sub.subject || "Meeting"}"${
            sub.startTime ? ` at ${sub.startTime}` : ""
          } (${sub.durationMinutes || "30"} minutes)${acctSuffix}.`,
        );
      } else if (sub.kind === "goals") {
        submitPrompt(
          `Save and activate updated goal plan${
            sub.cadence ? ` (${sub.cadence})` : ""
          }${sub.milestones ? `: ${sub.milestones}` : ""}.`,
        );
      } else if (sub.kind === "location") {
        submitPrompt(
          `Confirm place "${sub.placeLabel || "Location"}"${
            sub.notes ? ` (${sub.notes})` : ""
          }.`,
        );
      }
    },
    [
      conversationId,
      message.id,
      onA2uiFollowUpPrompt,
      onMailQuickAction,
      onReplyMessage,
      progressiveEditorReq,
    ],
  );

  const handleA2uiSurfaceAction = async (
    surfaceId: string,
    intent: string,
    payload?: Parameters<A2uiSurfaceActionHandler>[2],
  ) => {
    const restoredA2ui = effectiveStructuredExperiences?.find(
      (item) =>
        item.experience.type === "one.a2ui_surface.v1" &&
        item.experience.surfaceId === surfaceId,
    );
    const surface =
      effectiveNativeSurfaces?.get(surfaceId) ??
      (restoredA2ui?.experience.type === "one.a2ui_surface.v1"
        ? restoredA2ui.experience.surface
        : null);
    const activeOwnerId = snapshotValidatedAuthSessionOwner()?.userId ?? null;
    const vaultAccess =
      activeOwnerId && vaultOwnerToken
        ? {
            userId: activeOwnerId,
            vaultKey,
            vaultOwnerToken,
            getFirebaseIdToken: () => AuthService.getIdToken(),
          }
        : null;
    let settledInline = false;
    await dispatchA2uiSurfaceIntent({
      surfaceId,
      intent,
      surface,
      fieldValues: payload?.fieldValues,
      secretRefsPresent: payload?.secretRefsPresent,
      conversationId,
      messageId: message.id,
      vaultAccess,
      onFollowUpPrompt: onA2uiFollowUpPrompt ?? onMailQuickAction,
      isCurrent: () => (payload?.isCurrent?.() ?? true) && (connectorContinuation?.isCurrent?.(message.id) ?? true),
      onContinueConnector: connectorContinuation
        ? (provider) => {
            connectorContinuation.continueAfterConnectorSync(
              getConnectorAdapter(provider).buildContinuation(),
            );
            return true;
          }
        : undefined,
      onConfirmFinanceAnalysis,
      onOpenVerifiedAdvisorPicker: async () => {
        const owner = snapshotValidatedAuthSessionOwner();
        const key = latestVaultCredentialsRef.current.vaultKey;
        const token = latestVaultCredentialsRef.current.vaultOwnerToken;
        if (!owner || !key || !token) return false;
        try {
          const epoch = snapshotVaultSessionEpoch();
          const isSessionCurrent = () =>
            isVaultSessionEpochCurrent(epoch) &&
            isValidatedAuthSessionOwnerCurrent(owner) &&
            latestVaultCredentialsRef.current.vaultKey === key &&
            latestVaultCredentialsRef.current.vaultOwnerToken === token;
          const isCurrent = () =>
            isSessionCurrent() && (typeof document === "undefined" || !document.hidden);
          const shareContext: FinanceShareContext = {
            userId: owner.userId,
            vaultKey: key,
            vaultOwnerToken: token,
            getIdToken: async () => {
              const idToken = await AuthService.getIdToken();
              if (!idToken) throw new Error("Sign in to continue with advisor discovery.");
              return idToken;
            },
            isCurrent,
            isSessionCurrent,
          };
          const { KaiFinancialResourceService } = await import("@/lib/finance/finance-financial-resource");
          const saved = await KaiFinancialResourceService.readForAnswer(shareContext, isCurrent);
          if (!isCurrent() || !saved?.isCurrent() || !saved.resource?.activePortfolio) {
            return false;
          }
          const kind = saved.resource.activeSource;
          setAdvisorPickerState({
            context: shareContext,
            source: {
              kind,
              snapshotId: kind === "statement" ? saved.resource.activeStatementSnapshotId : null,
            },
            openedEpoch: epoch,
            owner,
            vaultKey: key,
            vaultOwnerToken: token,
          });
          return true;
        } catch {
          return false;
        }
      },
      onOpenConnections,
      onOpenProgressiveEditor: setProgressiveEditorReq,
      onPreviewDeliverable: async ({ fileId, fileName, mimeType }) => {
        const loaded = await fetchChatAttachmentBytes({ fileId });
        const resolvedMime =
          loaded.mimeType !== "application/octet-stream" ? loaded.mimeType : mimeType;
        const kind =
          classifyMediaPreviewKind(fileName, resolvedMime, {
            includeTextAndBinary: true,
          }) ?? "binary";
        setDeliverablePreview({
          entry: {
            id: fileId,
            name: fileName,
            mimeType: resolvedMime,
            size: loaded.bytes.byteLength,
          },
          kind,
          bytes: loaded.bytes,
        });
      },
      onRevealSecretCode: async (secretRef) => {
        if (!vaultOwnerToken) return false;
        const firebaseIdToken = await AuthService.getIdToken();
        if (!firebaseIdToken) return false;
        try {
          const revealed = await EmailDeliveryService.revealEphemeralCode({
            firebaseIdToken,
            vaultOwnerToken,
            revealRef: secretRef,
          });
          setEphemeralCode(revealed);
          return true;
        } catch {
          return false;
        }
      },
      onUpdateSurface: (updated) => {
        settledInline = true;
        setSettledMailSurfaces((prev) => {
          const next = new Map(prev ?? []);
          next.set(surfaceId, {
            ...updated,
            components: new Map(updated.components),
            dataModel: { ...updated.dataModel },
          });
          return next;
        });
      },
      onSettleSurface: onA2uiSettleSurface
        ? (detail) => onA2uiSettleSurface({ ...detail, messageId: message.id })
        : undefined,
      onAppendConfirmationMessage: onA2uiAppendConfirmationMessage,
      notifyInfo: (text) => setInlineA2uiNotice({ tone: "ok", text }),
      notifySuccess: (msg) => {
        if (!settledInline) setInlineA2uiNotice({ tone: "ok", text: msg });
      },
      notifyError: payload?.onCalendarError ?? ((msg) => setInlineA2uiNotice({ tone: "err", text: msg })),
    });
  };
  handleA2uiSurfaceActionRef.current = handleA2uiSurfaceAction;

  return (
    <div
      data-message-role={message.role}
      data-message-id={message.id}
      data-message-status={message.status}
      // Keep live rows out of content-visibility:auto so settling at One · Ready
      // never flashes contain-intrinsic-size:88px during click or turn-reveal measurement.
      data-agent-settled-row={!isStreaming && message.restoredFromHistory ? "true" : undefined}
      // The time is kept on the row for tooling; the transcript shows it in
      // the centered separator above each group instead of under every bubble.
      data-message-sent-at={safeIsoTimestamp(message.sentAtMs)}
      className={cn(
        "flex w-full items-start gap-2",
        // The status dots and streamed text animate inside one stable row.
        // Translating their parent moves the first line during a fast reply.
        isUser && animateEntrance && !message.restoredFromHistory && "motion-step-enter",
        isUser ? "justify-end" : "justify-start",
      )}
    >
      <div
        className={cn("relative", backgroundOnly ? "w-full max-w-none" : chatMessageWidth(isUser))}
      >
        {isUser ? (
          <div className="one-muse-message-row flex flex-row-reverse items-center gap-1 min-w-0 max-w-full">
            <OneChatBubble
              tone="user"
              className="relative min-w-0 max-w-full"
            >
              <div {...userTouchHoldProps}>
                {message.text ? (
                  <span className="whitespace-pre-wrap break-words"><SecretPlaceholderText text={userMessageText} /></span>
                ) : null}
                {(message.attachments?.length || message.mediaAttachments?.length) ? (
                  <div className={cn(message.text && "mt-2")}>
                    <AgentMessageAttachments
                      attachments={message.attachments}
                      mediaAttachments={message.mediaAttachments}
                      conversationId={conversationId}
                      messageId={message.id}
                      onResend={onResendAttachment}
                    />
                  </div>
                ) : null}
                {gmailInformationRequestAttachment}
                {message.reaction && <AgentMessageReactionBadge reaction={message.reaction} />}
                {showUserActions ? (
                  <div
                    data-agent-user-actions="hover"
                    className="one-chat-hover-actions one-chat-hover-actions-user items-center justify-end text-[rgba(0,0,0,0.46)] dark:text-zinc-500"
                  >
                    {userActionButtons}
                  </div>
                ) : null}
              </div>
            </OneChatBubble>
            {hasUserActions && userMessageText ? (
              <MuseBlockActionMenu
                id="your-message"
                label="your message"
                text={userMessageText}
                role="user"
                messageId={message.id}
                conversationId={conversationId}
                menuAlign="left"
                onReplyMessage={onReplyMessage ?? dispatchOneChatReplyMessage}
                onDeleteMessage={onDeleteMessage}
              />
            ) : null}
          </div>
        ) : (
        <OneChatBubble
          aria-live={isStreaming ? "polite" : undefined}
          data-agent-streaming={isStreaming ? "true" : undefined}
          tone={showAssistantBubble ? "assistant" : "plain"}
          className={cn(
            showAssistantBubble && "relative",
            isError && !message.errorNotice &&
              "rounded-2xl border border-destructive/20 bg-destructive/[0.06] px-4 py-2.5 text-foreground",
          )}
        >
          {visibleCompactReceipts.map((receipt) => (
            <p
              key={JSON.stringify([receipt.kind, receipt.task_id, receipt.operation_id])}
              className="mb-1 text-xs text-muted-foreground"
              data-testid="browser-static-activity-receipt"
            >
              {compactActivityLabel(receipt)}
            </p>
          ))}
          {renderThoughtDisclosure()}
          <ReplyPresentationContext.Provider value={presentation}>
          <MailRowsProvider rows={mailRows} onChatAction={!isStreaming && !isError ? (onA2uiFollowUpPrompt ?? onMailQuickAction) : undefined}>
          {shouldRenderStreamPanel ? (
            <AgentTurnStreamPanel
              showAgentTrace={showAgentTrace}
              conversationId={conversationId}
              nativeSurfaces={effectiveNativeSurfaces}
              allowNativePortfolioRead={Boolean(effectiveNativeSurfaces?.size)}
              nativeFinanceActionMessageId={allowNativeFinanceActions ? message.id : undefined}
              allowFinancePreviewStart={allowFinancePreviewStart}
              onConfirmFinanceAnalysis={onConfirmFinanceAnalysis}
              onA2uiSurfaceAction={handleA2uiSurfaceAction}
              onA2uiFollowUpPrompt={onA2uiFollowUpPrompt}
              onMailQuickAction={onMailQuickAction}
              streamEvents={streamEvents}
              sources={message.sources}
              structuredExperience={
                message.structuredExperience?.type === "one.a2ui_surface.v1"
                  ? {
                      ...message.structuredExperience,
                      surface: resolveMailSettledSurface(
                        message.structuredExperience.surfaceId,
                        message.structuredExperience.surface,
                      ),
                    }
                  : message.structuredExperience
              }
              structuredExperiences={effectiveStructuredExperiences}
              onOpenConnections={onOpenConnections}
              activeConnectorActionId={activeConnectorActionId}
              onInformationRequestSubmitted={onInformationRequestSubmitted}
              onCompileDriveNotes={onCompileDriveNotes}
              onDownloadDriveNotes={onDownloadDriveNotes}
              driveCompilation={message.driveCompilation}
              responseText={assistantText}
              isStreaming={isStreaming}
              textSettled={message.textSettled}
              isError={isError}
              pendingPhase={pendingPhase}
              pendingLabel={pendingLabel}
              opportunities={turnPanelOpportunities}
              response={
                assistantText || memoryRemovals.length ? (
                  <div
                    data-agent-response-bubble
                    className={cn(
                      ONE_CHAT_ASSISTANT_BUBBLE_CLASSNAME,
                      "relative w-full min-w-0 max-w-full break-words",
                    )}
                  >
                    <MuseReplyBlocks
                      text={assistantText}
                      fullText={wholeText}
                      messageId={message.id}
                      conversationId={conversationId}
                      isStreaming={writing || animated.tailSettling}
                      showCursor={writing}
                      showBlockMenus={!isStreaming && !isError}
                      rating={rating}
                      reported={reported}
                      onReport={onReport && isAndroid() && hasResponseActions && !isError ? () => setReportOpen(true) : undefined}
                      onRate={!isStreaming && !isError ? onRate : undefined}
                      onRetry={!isStreaming && !isError ? onRetry : undefined}
                      retryDisabled={retryDisabled}
                      onChatAction={!isStreaming && !isError ? (onA2uiFollowUpPrompt ?? onMailQuickAction) : undefined}
                      onReplyMessage={!isStreaming && !isError ? (onReplyMessage ?? dispatchOneChatReplyMessage) : undefined}
                      onDeleteMessage={!isStreaming && !isError ? onDeleteMessage : undefined}
                      onTouchHold={
                        !isStreaming && !isError
                          ? openLongPress
                          : undefined
                      }
                      footer={memoryRemovals.length ? <MemoryRemovalLines lines={memoryRemovals} /> : undefined}
                    />
                    {hoverResponseActionsNode}
                  </div>
                ) : null
              }
            />
          ) : assistantText || memoryRemovals.length ? (
            isError ? (
              <>
                <div
                  {...errorHoldProps}
                  data-agent-streaming-settle={
                    !isUser && (writing || animated.tailSettling) ? "true" : undefined
                  }
                  data-agent-streaming-cursor={
                    writing ? "true" : undefined
                  }
                >
                  <AgentMarkdown
                    text={assistantText}
                    isStreaming={!isUser && (writing || animated.tailSettling)}
                    onChatAction={undefined}
                  />
                </div>
                <MemoryRemovalLines lines={memoryRemovals} />
              </>
            ) : (
              <>
                <MuseReplyBlocks
                  text={assistantText}
                  fullText={wholeText}
                  messageId={message.id}
                  conversationId={conversationId}
                  isStreaming={!isUser && (writing || animated.tailSettling)}
                  showCursor={writing}
                  showBlockMenus={!isStreaming && !isError}
                  rating={rating}
                  reported={reported}
                  onReport={onReport && isAndroid() && hasResponseActions && !isError ? () => setReportOpen(true) : undefined}
                  onRate={!isStreaming && !isError ? onRate : undefined}
                  onRetry={!isStreaming && !isError ? onRetry : undefined}
                  retryDisabled={retryDisabled}
                  onChatAction={!isStreaming && !isError ? (onA2uiFollowUpPrompt ?? onMailQuickAction) : undefined}
                  onReplyMessage={!isStreaming && !isError ? (onReplyMessage ?? dispatchOneChatReplyMessage) : undefined}
                  onDeleteMessage={!isStreaming && !isError ? onDeleteMessage : undefined}
                  onTouchHold={
                    !isStreaming && !isError
                      ? openLongPress
                      : undefined
                  }
                  footer={memoryRemovals.length ? <MemoryRemovalLines lines={memoryRemovals} /> : undefined}
                />
                {showAssistantBubble && !isError ? hoverResponseActionsNode : null}
              </>
            )
          ) : backgroundOnly || canRenderConsentActions ||
            canRenderPendingConsentRequest || canRenderOneStreamEvent ? null : !isStreaming ? null : message.ephemeral ? null : (
            <OneThinkingIndicator phase={pendingPhase} label={pendingLabel} />
          )}
          </MailRowsProvider>
          </ReplyPresentationContext.Provider>
          {!isUser && message.calendarReplyLookup && conversationId ? <CalendarReplyHistory locator={message.calendarReplyLookup} chat={conversationId}/> : null}
          {!isUser && isError && message.errorNotice ? (
            <div {...errorHoldProps} className="flex w-fit max-w-full flex-wrap items-center gap-x-3 gap-y-1.5 rounded-[6px_18px_18px_18px] border border-[color:color-mix(in_oklab,var(--destructive)_20%,var(--border))] bg-[color:color-mix(in_oklab,var(--destructive)_5%,var(--background))] px-[clamp(0.875rem,2.2vw,1rem)] py-2.5">
              <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-2 text-one-body leading-[1.5] text-foreground">
                <AlertCircle className="h-[18px] w-[18px] shrink-0 text-destructive" aria-hidden="true" />
                <p role="status" data-testid="agent-message-error-notice" className="min-w-0 [overflow-wrap:anywhere]">
                  {message.errorNotice}
                </p>
              </div>
              {onRetry ? (
                <button
                  type="button"
                  onClick={onRetry}
                  disabled={retryDisabled}
                  className="relative inline-flex h-7 max-sm:h-11 shrink-0 items-center gap-1.5 overflow-hidden rounded-full border border-border/80 bg-background px-3 text-xs font-medium text-foreground shadow-2xs transition-colors hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] disabled:opacity-45"
                  aria-label="Try again"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                  Try again
                  <MaterialRipple variant="none" effect="glass" disabled={retryDisabled} />
                </button>
              ) : null}
            </div>
          ) : null}
          {!isUser && isError ? (() => {
            const recoveryAction = ownerPodTurnRecoveryAction(
              assistantText || message.errorNotice,
              { isNative: Capacitor.isNativePlatform() },
            );
            if (!recoveryAction) return null;
            if (recoveryAction === "update-app") {
              return (
                <p
                  data-testid="agent-message-client-update-hint"
                  className="mt-2 text-xs text-muted-foreground"
                >
                  Update One from the App Store or TestFlight to continue.
                </p>
              );
            }
            if (recoveryAction === "refresh") {
              return (
                <div className="mt-2.5">
                  <button
                    type="button"
                    data-testid="agent-message-client-refresh-action"
                    onClick={() => {
                      if (onRefreshClient) {
                        onRefreshClient();
                      } else if (typeof window !== "undefined") {
                        window.location.reload();
                      }
                    }}
                    className="relative inline-flex h-8 touch-manipulation items-center overflow-hidden rounded-full border border-[color:var(--app-glass-border)] bg-[color:var(--app-glass-surface)] px-3 text-xs font-semibold text-foreground transition-[background-color,opacity] duration-[120ms] ease-[var(--ease-out)] motion-reduce:transition-none active:enabled:duration-0 active:opacity-[0.84] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[color:var(--app-shell-surface-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
                  >
                    Refresh One
                    <MaterialRipple variant="none" effect="glass" />
                  </button>
                </div>
              );
            }
            return (
              <div className="mt-2.5">
                <button
                  type="button"
                  data-testid="agent-message-pod-recovery-action"
                  onClick={() => {
                    if (typeof window === "undefined") return;
                    openProfilePane(
                      window.location.pathname,
                      window.location.search,
                      { panel: recoveryAction, detail: null },
                      { returnsToOrigin: true },
                    );
                  }}
                  className="relative inline-flex h-8 touch-manipulation items-center overflow-hidden rounded-full border border-[color:var(--app-glass-border)] bg-[color:var(--app-glass-surface)] px-3 text-xs font-semibold text-foreground transition-[background-color,opacity] duration-[120ms] ease-[var(--ease-out)] motion-reduce:transition-none active:enabled:duration-0 active:opacity-[0.84] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[color:var(--app-shell-surface-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
                >
                  {recoveryAction === "software-updates" ? "Open Agent updates" : "Open Hosting"}
                  <MaterialRipple variant="none" effect="glass" />
                </button>
              </div>
            );
          })() : null}
          {!isUser && backgroundCard ? <div className={backgroundOnly ? undefined : "mt-3"}>{backgroundCard}</div> : null}
        </OneChatBubble>
        )}
        {hasThinkingSummary ? (
          <AgentThoughtProcessSheet
            open={thoughtOpen}
            onOpenChange={setThoughtOpen}
            text={thinkingSummary}
            isStreaming={isThinkingStreaming}
            returnFocusRef={thoughtTriggerRef}
          />
        ) : null}
        {isUser && message.queuedPlacement === "joined" ? <QueuedJoinedCaption /> : null}
        {showUserActions ? (
          <div
            data-testid="agent-message-user-actions"
            data-agent-user-actions="inline"
            data-hover-twin="true"
            data-muse-block-actions={userMessageText.trim() ? "true" : undefined}
            className="mt-1 flex items-center justify-end gap-1 text-[11px] text-[rgba(0,0,0,0.46)] dark:text-zinc-500"
          >
            {userActionButtons}
          </div>
        ) : null}
        {!actionRow && (hasUserActions || hasResponseActions) ? (
          // Press and hold has no keyboard or screen reader equivalent of its own.
          <button
            type="button"
            data-testid="agent-message-open-actions"
            aria-haspopup="dialog"
            onClick={(event) => openLongPress(wholeText, event.currentTarget)}
            className={cn(
              "sr-only focus-visible:not-sr-only focus-visible:absolute focus-visible:z-10 focus-visible:inline-flex focus-visible:min-h-11 focus-visible:items-center focus-visible:rounded-full focus-visible:border focus-visible:border-border focus-visible:bg-background focus-visible:px-4 focus-visible:text-sm focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]",
              isUser && "focus-visible:right-0",
            )}
          >
            {isUser ? "Actions for your message" : "Actions for One's reply"}
          </button>
        ) : null}
        {reportOpen && onReport ? (
          <AgentResponseReportDialog open onOpenChange={setReportOpen} onReport={onReport} />
        ) : null}
        {hasStructuredListExport ? <ChatListExportBar text={exportSourceText} fileRequested={message.fileOffered} besideCard={exportBesideCard} /> : null}
        {!isUser && message.memoryCapture ? <AgentMemoryCaptureStatus status={message.memoryCapture} onConfirmNeedsOwner={onConfirmMemoryNeedsOwner} onRetry={onRetryMemorySave} pendingCards={pendingMemoryCards} canConfirmNeedsOwner={canConfirmMemoryNeedsOwner} onUnlock={onUnlockVault} /> : null}
        {!isUser && !isStreaming && !isError ? driveMemoryReview : null}
        {!isUser ? calendarNote : null}
        {!isUser && followUpsSection ? (
          <section aria-label="Suggested follow-ups" className="min-w-0">
            {followUpsSection}
          </section>
        ) : null}
        {showResponseActions ? (
        <div
          data-testid="agent-message-response-actions"
          data-agent-response-actions="inline"
          // Pointer desktops show these beside the bubble on hover instead
          // (see `hoverResponseActions`); touch keeps this row, always shown.
          data-hover-twin={hoverResponseActions ? "true" : undefined}
          data-below-cards={hasAttachedTurnCards && !isError ? "true" : undefined}
          data-muse-block-actions={!isError && !(onReport && isAndroid()) ? "true" : undefined}
          className={cn(
            "flex items-center gap-2 text-[11px] text-[rgba(0,0,0,0.46)] dark:text-zinc-500",
            hasAttachedTurnCards ? "mt-2" : "mt-1",
          )}
        >
          {responseActionButtons}
        </div>
        ) : null}
        {canRenderConsentActions && consentActionsPayload ? (
          <div className={cn(showAssistantBubble && "mt-4")}>
            <SpecialistConsentActionsCard
              items={consentActionsPayload.items}
              busyItemId={busyConsentItemId}
              onRevoke={(item) => {
                void onConsentRevoke?.(item);
              }}
              onDetails={(item) => {
                onConsentDetails?.(item);
              }}
            />
          </div>
        ) : null}
        {canRenderPendingConsentRequest && pendingConsentRequestPayload ? (
          <div className={cn(showAssistantBubble && "mt-4")}>
            <SpecialistPendingConsentRequestCard
              item={pendingConsentRequestPayload.item}
              busy={busyConsentItemId === pendingConsentRequestPayload.item.id}
              onApprove={(item, negativeNetAcknowledgement) => {
                void onPendingConsentApprove?.(item, negativeNetAcknowledgement);
              }}
              onDeny={(item) => {
                void onPendingConsentDeny?.(item);
              }}
              onDetails={(item) => {
                onPendingConsentDetails?.(item);
              }}
            />
          </div>
        ) : null}
        {canRenderOneStreamEvent && oneStreamEventPayload ? (
          <div className={cn(showAssistantBubble && "mt-4")}>
            <OneStreamEventCard
              item={oneStreamEventPayload.item}
              busy={busyConsentItemId === oneStreamEventPayload.item.id}
              onOpen={onOneStreamOpen}
            />
          </div>
        ) : null}
        <A2uiEphemeralCodeBanner
          revealed={ephemeralCode}
          onClear={() => setEphemeralCode(null)}
        />
        {inlineA2uiNotice ? (
          <p
            role="status"
            data-testid="a2ui-inline-action-notice"
            className={cn(
              "mt-1.5 text-xs",
              inlineA2uiNotice.tone === "err" ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {inlineA2uiNotice.text}
          </p>
        ) : null}
        {progressiveEditorReq !== undefined ? (
          <A2uiProgressiveEditorSheet
            request={progressiveEditorReq}
            onClose={() => setProgressiveEditorReq(null)}
            onSubmit={handleProgressiveEditorSubmit}
          />
        ) : null}
        {deliverablePreview !== undefined ? (
          <FilesMediaPreviewSheet
            target={deliverablePreview}
            onClose={() => setDeliverablePreview(null)}
            onDownload={
              deliverablePreview?.entry.id
                ? (entry) => {
                    void downloadChatAttachment({
                      fileId: entry.id!,
                      fileName: entry.name,
                      download: true,
                    });
                  }
                : undefined
            }
          />
        ) : null}
        {advisorPickerState && isAdvisorSessionCurrent(advisorPickerState) ? (
          <InlineAdvisorRequestFlow
            key={`${advisorPickerState.owner.userId}:${advisorPickerState.openedEpoch}`}
            context={advisorPickerState.context}
            source={advisorPickerState.source}
            onClose={() => setAdvisorPickerState(null)}
            onSent={(requestId) => {
              const currentEntry = advisorPickerState;
              setAdvisorPickerState(null);
              if (isAdvisorSessionCurrent(currentEntry)) {
                setActiveAdvisorRequest({
                  id: requestId,
                  context: currentEntry.context,
                  openedEpoch: currentEntry.openedEpoch,
                  owner: currentEntry.owner,
                  vaultKey: currentEntry.vaultKey,
                  vaultOwnerToken: currentEntry.vaultOwnerToken,
                });
              }
            }}
          />
        ) : null}
        {activeAdvisorRequest && isAdvisorSessionCurrent(activeAdvisorRequest) ? (
          <InlineAdvisorWorkspace
            key={`${activeAdvisorRequest.owner.userId}:${activeAdvisorRequest.openedEpoch}`}
            id={activeAdvisorRequest.id}
            context={activeAdvisorRequest.context}
            onClose={() => setActiveAdvisorRequest(null)}
          />
        ) : null}
        {longPressTarget ? (
          <MessageLongPressSheet
            target={longPressTarget}
            fullText={wholeText}
            reported={reported}
            onReport={onReport && isAndroid() && hasResponseActions && !isError ? () => setReportOpen(true) : undefined}
            onExitComplete={() => setLongPressTarget(current => current === longPressTarget ? null : current)}
            onReply={(text) => {
              const detail: OneChatReplyMessageDetail = {
                messageId: message.id,
                role: message.role,
                text,
                conversationId: conversationId ?? null,
              };
              if (onReplyMessage) {
                onReplyMessage(detail);
              } else {
                dispatchOneChatReplyMessage(detail);
              }
            }}
            rating={rating}
            onRate={!isUser && !isStreaming && !isError ? onRate : undefined}
            onRetry={!isUser && !isStreaming && !isError ? onRetry : undefined}
            retryDisabled={retryDisabled}
            onDelete={onDeleteMessage ? () => onDeleteMessage(message.id) : undefined}
          />
        ) : null}
      </div>
    </div>
  );
}, areAgentBubblePropsEqual);

/** The centered date/time line that opens a group of messages. */
export function ChatTimeSeparatorRow({ separator }: { separator: ChatTimeSeparator }) {
  return (
    <div data-testid="agent-chat-time-separator">
      <OneChatTimeSeparator
        accessibleLabel={separator.accessibleLabel}
        dateTime={separator.dateTime}
        label={separator.text}
      />
    </div>
  );
}

/**
 * The line under the agent's name. Status is carried in words here and by the
 * identity pill's border edge (`data-agent-state`), so no presence dot is drawn
 * beside the text; `id` lets the pill name this line as its description.
 */
export function ChatAgentSubtitle({ text, working, brand, icon, id }: { text: string; working: boolean; brand?: ConnectorBrand | null; icon?: AgentActivityIcon; id?: string }) {
  const [display, setDisplay] = useState({ text, working, brand, icon });
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    if (display.text === text && display.working === working && display.brand === brand && display.icon === icon) {
      setVisible(true);
      return;
    }
    setVisible(false);
    // The mark and label are one projection, including during the fade.
    const timer = window.setTimeout(() => { setDisplay({ text, working, brand, icon }); setVisible(true); }, 90);
    return () => window.clearTimeout(timer);
  }, [display, text, working, brand, icon]);
  if (!display.text) return null;
  return <p id={id} aria-live="polite" data-testid="agent-chat-header-status" className="m-0 flex max-w-[260px] items-center justify-center gap-1.5 break-words text-xs leading-4 text-muted-foreground sm:max-w-[340px]">
    <span className={`flex min-w-0 items-center justify-center gap-1.5 leading-4 transition-opacity duration-100 motion-reduce:transition-none ${visible ? "opacity-100" : "opacity-0"}`}>
      {display.brand || display.icon || display.working ? <span className="inline-flex h-4 min-w-3 shrink-0 items-center justify-center self-center leading-none">
        {display.brand || display.icon ? <AgentActivityMark brand={display.brand} icon={display.icon} /> : <Loader2 aria-hidden="true" className="size-3 shrink-0 animate-spin motion-reduce:animate-none" />}
      </span> : null}
      <span className="break-words leading-4">{display.text}</span>
    </span>
  </p>;
}

export type ActiveToolCall = { id: string; label: string; activity?: string; brand?: ConnectorBrand | null; icon?: AgentActivityIcon };

export const IDLE_AGENT_SUBTITLE = "";

/**
 * The line under the agent's name. While a turn runs it names what One is
 * doing right now ("Checking Gmail…"), from the same app-owned table that
 * labels the Activity rows; the newest running call wins. With nothing in
 * flight it falls back to the turn status, then to the idle subtitle.
 */
export function chatHeaderSubtitle(input: {
  isPuppySurface: boolean;
  activeToolCalls: readonly ActiveToolCall[];
  statusText: string | null;
  nonDefaultModelLabel?: string | null;
  conversationTitle?: string | null;
}): string {
  if (input.isPuppySurface) return "";
  const current = input.activeToolCalls.at(-1);
  if (current) return current.activity || current.label;
  if (input.statusText === "Ready") {
    const raw = typeof input.conversationTitle === "string" ? input.conversationTitle.trim() : "";
    const lowered = raw.toLowerCase();
    const title = lowered === "new chat" || lowered === "new conversation" ? "" : raw;
    const label = title || "Ready";
    return input.nonDefaultModelLabel ? `${label} · ${input.nonDefaultModelLabel}` : label;
  }
  return input.statusText || IDLE_AGENT_SUBTITLE;
}
