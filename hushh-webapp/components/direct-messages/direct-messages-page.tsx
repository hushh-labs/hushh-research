"use client";

import { DirectCallTrigger } from "./direct-calling-provider";
import { afterMessagePaint } from "@/lib/direct-messages/after-message-paint";
import { extractThreadMediaLinksDocs, formatAttachmentBytes, type ThreadMediaLinksDocs } from "@/lib/direct-messages/media-links-docs";
import { DirectMessageInboxLocationPreview } from "./direct-message-inbox-location-preview";

import { PersonProfileLink } from "@/components/connections/person-profile-link";
import { PersonSelectionSurface } from "@/components/connections/person-selection-surface";
import {
  formatMessageTime,
  formatMessageFeedMarker,
  formatConversationTime,
  parseMessageTimestamp,
} from "@/lib/direct-messages/message-timestamps";
import { replaceMessageHistory } from "@/lib/direct-messages/message-history";
import { beginReaction, reconcileReactions, settleReaction } from "@/lib/direct-messages/reaction-mutation";
import { VaultContext } from "@/lib/vault/vault-context";
import { useMessageDraft } from "@/lib/direct-messages/use-message-draft";
import { useConnectedPeopleSearch } from "@/lib/direct-messages/use-connected-people-search";
import { useFilteredMessageInbox, type DirectMessageInboxPreview } from "@/lib/direct-messages/use-filtered-message-inbox";
import { guardMessagePaste, guardMessageTyping, messageLengthLabel, messageLimitFeedback } from "@/lib/direct-messages/message-length";
import { MessagesDraftService, MessageDraftSessionExpiredError } from "@/lib/services/messages-draft-service";
import { writeLastMessagesSelection, type LastMessagesSelection } from "@/lib/direct-messages/last-selection";
import {
  applyConversationPreferenceUpdate,
  partitionAndSortInboxConversations,
} from "@/lib/direct-messages/inbox-organization";
import {
  clearChatPreferenceCallerPending,
  enqueueChatPreferenceTask,
  getChatPreferenceVersion,
  overlayPendingChatPreference,
  overlayPendingChatPreferences,
  reconcileChatPreferenceRead,
  reconcileChatPreferenceReadList,
  reconcileThreadConversationRead,
  snapshotChatPreferenceReadSeq,
  subscribeChatPreferences,
  syncConfirmedChatPreferencesFromRead,
  syncConfirmedChatPreferencesFromReadList,
} from "@/lib/direct-messages/chat-preference-queue";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useStableThemeSelection } from "@/components/theme-toggle";
import { toast } from "sonner";
import { Capacitor } from "@capacitor/core";
import { captureNativePhotos, pickNativeIosFiles, NativeAttachmentReadError } from "@/lib/services/native-attachment-picker";
import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { dispatchFeedStateChanged } from "@/lib/feed/feed-events";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import {
  trackRouteReadinessCompleted,
  trackRouteRefreshCompleted,
} from "@/lib/observability/client";
import {
  FormEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { AgentDockPortal, useAgentDockFrame } from "@/components/agent/agent-dock";
import { AppPageShell } from "@/components/app-ui/app-page-shell";
import { OpenProfileAction } from "@/components/app-ui/open-profile-action";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { useEffectiveAvatarUrl } from "@/hooks/use-effective-avatar-url";
import { navigateDirectMessage, resolveDirectMessageHref } from "@/lib/direct-messages/navigate-direct-message";
import { formatAnswerRequestInboxPreview } from "@/lib/direct-messages/shared-content-contract";
import { MessagesBackButton } from "./messages-back-button";
import { MessageAttachMenu } from "./message-attach-menu";
import { OneChatBubble } from "@/components/agent/chat-message-styles";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { ConnectionsService, type ConnectionSummaryEntry } from "@/lib/services/connections-service";
import { subscribeToConnectionGraphChanges } from "@/lib/connections/connection-graph-events";
import { DirectMessageEmojiPicker } from "@/components/direct-messages/direct-message-emoji-picker";
import { MessageReactionMenu } from "@/components/app-ui/message-reaction-menu";
import { useLongPress } from "@hushh/morphy/ui/hooks/use-long-press";
import { MessageSendingStatus } from "./message-sending-status";
import { SwipeReplyBadge } from "./swipe-reply-badge";
import swipeStyles from "./swipe-reply.module.css";
import { useLaneSwipe } from "./use-lane-swipe";
import { useMessageRowSwipe } from "./use-message-row-swipe";
import { useNewMessageEntrance } from "./use-new-message-entrance";
import { DirectMessageVoiceRecorder, type VoicePermissionNotice } from "./direct-message-voice-recorder";
import { DirectMessageVoicePlayer } from "./direct-message-voice-player";
import { DirectMessageInboxRow } from "./direct-message-inbox-row";
import { MessageMuteMenuItem } from "./message-mute-menu-item";
import { MessageSafetyDialog, MessageSafetyMenuItems, type SafetyAction } from "@/components/direct-messages/message-safety-dialog";
import { MessageInfoDialog } from "./message-info-dialog";
import { DirectMessageForwardDialog } from "./direct-message-forward-dialog";
import {
  DirectMessageMediaGalleryDialog,
  type DirectMessageGalleryTab,
} from "./direct-message-media-gallery-dialog";
import { DirectMessagePinnedBanner } from "./direct-message-pinned-banner";
import {
  clearMessageFromBookmarks,
  EMPTY_CONVERSATION_BOOKMARKS,
  loadConversationBookmarks,
  saveConversationBookmarks,
  togglePinnedMessage,
  toggleStarredMessage,
  type ConversationBookmarks,
} from "@/lib/direct-messages/message-bookmarks";
import { shareFile } from "@/lib/share/share-file";
import { isShareCancellationError } from "@/lib/share/share-link";
import { CircleMessagesPane } from "@/components/connect/circles/circle-messages-pane";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@hushh/morphy/ui/button";
import { Button as AppButton } from "@/components/ui/button";
import { TaskAlertDialogContent, TaskDialogContent, TaskSurfaceBody } from "@hushh/morphy/ui/task-surfaces";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  Archive,
  ArrowBendUpLeft,
  ArrowLeft,
  BellOff,
  Check,
  CheckCheck,
  Info,
  Copy,
  Loader2,
  MessageCircle,
  MessageSquareText,
  Mic,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  MoreVertical,
  Pencil,
  Pin,
  PinOff,
  Play,
  RefreshCw,
  Search,
  Send,
  Smile,
  Star,
  Image as ImageIcon,
  FilePenLine,
  FileText,
  Download,
  Trash2,
  UsersRound,
  X,
  Share2,
} from "@/components/icons";
import { useAuth } from "@/hooks/use-auth";
import { DirectMessagesResourceService, type DirectMessageSelection } from "@/lib/services/direct-messages-resource-service";
import {
  dispatchDirectMessagesUpdated,
  subscribeToDirectMessagesUpdated,
} from "@/lib/direct-messages/direct-message-events";
import {
  DIRECT_MESSAGE_MAX_LENGTH,
  DirectMessagesService,
  DirectMessagesServiceRequestError,
  type DirectMessage,
  type DirectMessageAnswerRequestPresentation,
  type DirectMessageConversation,
  type DirectMessageInboxFilter,
} from "@/lib/services/direct-messages-service";
import { DirectMessagePreferencesService } from "@/lib/services/direct-message-preferences-service";
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import {
  buildPersonProfileRoute,
  ROUTES,
} from "@/lib/navigation/routes";
import { requestAgentConversationAfterRoute } from "@/lib/agent/agent-voice-settings";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { getMotionCssVars } from "@hushh/morphy/tokens/motion";
import { SegmentedTabs } from "@hushh/morphy/ui/segmented-tabs";
import { SwipeViews } from "@hushh/morphy/ui/swipe-views";
import { EmptyState } from "@hushh/morphy/ui/surface-primitives";
import { cn } from "@/lib/utils";

import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { chatReadIsBlocked, subscribeChatLayerChanges } from "@/lib/interaction/chat-read-visibility";
import { useChatAlertVisibility } from "@/lib/notifications/chat-alert-visibility";
import { useVoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";

import styles from "./direct-messages-page.module.css";
import { MessageDeliveryStatus } from "./message-delivery-status";
import { connectionChoiceDetails } from "@/lib/direct-messages/connection-choice-details";
import quietStyles from "./messages-quiet-action.module.css";
import { DirectMessageSharedContent, MessageSearchText, directMessagePlainText, canEditDirectMessage } from "./direct-message-shared-content";
import { messageSearchHasMatch } from "@/lib/direct-messages/message-search";
import { DirectMessageSharedLedgerProvider } from "./direct-message-shared-ledger-context";
import {
  DirectMessageAnswerRequestDialog,
  DirectMessageLocationShareDialog,
  DirectMessageWalletShareDialog,
} from "./direct-message-share-request-dialogs";
import { DirectMessageCardRequestDialog } from "./direct-message-card-request-dialog";
import { copyToClipboard } from "@/lib/utils/clipboard";
import { connectionMessagePreview as walletMessagePreview } from "@/lib/finance-sharing/message-preview";

type ThreadState = {
  conversation: DirectMessageConversation | null;
  peerPersonRef: string | null;
  peerDisplayName: string | null;
  peerPhotoUrl: string | null;
  canSend: boolean;
  disconnectedNotice: string | null;
  nextBefore: string | null;
};

type MessageMenuOpening = {
  generation: number;
  sequence: number;
  conversationId: string;
  messageId: string;
};

const EMPTY_THREAD: ThreadState = {
  conversation: null,
  peerPersonRef: null,
  peerDisplayName: null,
  peerPhotoUrl: null,
  canSend: false,
  disconnectedNotice: null,
  nextBefore: null,
};

const CONTACT_INFO_MEDIA_TABS = [
  { value: "media", label: "Media" },
  { value: "docs", label: "Docs" },
  { value: "links", label: "Links" },
] as const;

const CONTACT_INFO_SHARED_TABS = [
  { value: "cards", label: "Cards" },
  { value: "starred", label: "Starred" },
] as const;

const EMPTY_MEDIA_LINKS_DOCS: ThreadMediaLinksDocs = {
  media: [],
  links: [],
  docs: [],
};

function PeerProfileLink({ href, label, className, children }: {
  href: string | null;
  label: string;
  className?: string;
  children: ReactNode;
}) {
  if (!href) return <span className={className}>{children}</span>;
  return <PersonProfileLink href={href} prefetch={false} aria-label={`View ${label}'s profile`}
    className={cn(styles.peerProfileLink, className)}
    onPointerDown={(event) => event.stopPropagation()}
    onContextMenu={(event) => event.stopPropagation()}>
    {children}
  </PersonProfileLink>;
}


async function decodePhoto(url: string) {
  const image = new Image();
  image.src = url;
  await image.decode();
  if (!image.naturalWidth || !image.naturalHeight) throw new Error("Invalid photo dimensions.");
  return { url, width: image.naturalWidth, height: image.naturalHeight };
}

function MessageAttachment({ message, localFile, visit, getIdToken, onPhotoLoad, isCurrentVisit, admitted, onOpenPhoto }: {
  message: DirectMessage;
  /** The file this device just sent. It is shown as it is, never fetched back. */
  localFile?: File;
  /** Changes when access is checked again. Shown media stays; unfinished work starts over. */
  visit: number;
  getIdToken: () => Promise<string>;
  onPhotoLoad: () => void;
  isCurrentVisit: () => boolean;
  admitted: boolean;
  onOpenPhoto?: (previewUrl: string) => void;
}) {
  const [photo, setPhoto] = useState<Awaited<ReturnType<typeof decodePhoto>> | null>(null);
  const mediaUrl = photo?.url ?? null;
  const pendingPhotoUrl = useRef<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const allocatedVideo = useRef<string | null>(null);
  const active = useRef(true);
  // Always the latest access, so a result that arrives while access is being checked again is dropped.
  const access = useRef({ isCurrentVisit, getIdToken, message, localFile });
  access.current = { isCurrentVisit, getIdToken, message, localFile };
  const isCurrent = useCallback(() => active.current && access.current.isCurrentVisit(), []);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      if (pendingPhotoUrl.current) URL.revokeObjectURL(pendingPhotoUrl.current);
      pendingPhotoUrl.current = null;
      if (allocatedVideo.current) URL.revokeObjectURL(allocatedVideo.current);
      allocatedVideo.current = null;
    };
  }, []);
  useEffect(() => () => { if (mediaUrl) URL.revokeObjectURL(mediaUrl); }, [mediaUrl]);
  const photoLoadHandler = useRef(onPhotoLoad);
  photoLoadHandler.current = onPhotoLoad;
  useLayoutEffect(() => {
    // Reserve the decoded dimensions and restore the pinned transcript before paint.
    if (mediaUrl && isCurrent()) photoLoadHandler.current();
  }, [mediaUrl, isCurrent]);
  const attachment = message.attachment;
  const photoRef = useRef<HTMLDivElement>(null);
  const [photoVisible, setPhotoVisible] = useState(Boolean(localFile));
  const photoShown = useRef(false);
  useEffect(() => {
    const node = photoRef.current;
    if (!admitted || photoVisible || attachment?.kind !== "photo" || !node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!isCurrent() || !entry?.isIntersecting) return;
      setPhotoVisible(true);
      observer.disconnect();
    }, { rootMargin: "80px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [attachment?.kind, photoVisible, isCurrent, admitted, visit]);
  useEffect(() => {
    if (!admitted || !isCurrent() || attachment?.kind !== "photo" || !photoVisible || photoShown.current) return;
    let current = true;
    const effectIsCurrent = () => current && isCurrent();
    let url: string | null = null;
    setOpening(true);
    void (async () => {
      if (!effectIsCurrent()) return;
      const { message: wanted, localFile: file } = access.current;
      const idToken = file ? "" : await access.current.getIdToken();
      if (!effectIsCurrent()) return;
      const blob = file ?? await DirectMessagesService.getAttachment({ idToken,
        conversationId: wanted.conversationId, messageId: wanted.id,
        isEffectCurrent: effectIsCurrent });
      if (!effectIsCurrent()) return;
      url = URL.createObjectURL(blob);
      const decoded = await decodePhoto(url);
      if (!effectIsCurrent()) return;
      url = null;
      photoShown.current = true;
      setPhoto(decoded);
    })().catch(() => {
      if (url) URL.revokeObjectURL(url);
      // Keep the Open control available for an explicit retry.
    }).finally(() => { if (effectIsCurrent()) setOpening(false); });
    return () => {
      current = false;
      if (url) URL.revokeObjectURL(url);
      setOpening(false);
    };
  }, [attachment?.kind, photoVisible, isCurrent, admitted, visit]);
  if (!attachment) return null;
  const typeLabel = ({ "application/pdf": "PDF", "text/plain": "Text file",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "Word document",
    "image/jpeg": "JPEG", "image/png": "PNG", "image/webp": "WebP",
    "video/mp4": "MP4 file", "video/webm": "WebM file" } as Record<string, string>)[attachment.mimeType] || "File";
  const loadAttachment = async () => {
    if (!isCurrent()) throw new DOMException("Attachment request expired.", "AbortError");
    if (localFile) return localFile;
    const idToken = await access.current.getIdToken();
    if (!isCurrent()) throw new DOMException("Attachment request expired.", "AbortError");
    const blob = await DirectMessagesService.getAttachment({ idToken, conversationId: message.conversationId, messageId: message.id, isEffectCurrent: isCurrent });
    if (!isCurrent()) throw new DOMException("Attachment request expired.", "AbortError");
    return blob;
  };
  if (attachment.kind === "audio") return admitted ? <DirectMessageVoicePlayer durationMs={attachment.durationMs ?? 0} loadAudio={loadAttachment} /> : null;
  const open = async (download = false) => {
    if (!isCurrent() || opening) return;
    setOpening(true);
    try {
      const blob = await loadAttachment();
      if (!isCurrent()) return;
      if (attachment.kind === "video" && !download) {
        const url = URL.createObjectURL(blob);
        if (allocatedVideo.current) URL.revokeObjectURL(allocatedVideo.current);
        allocatedVideo.current = url;
        setVideoUrl(url);
      } else if (attachment.kind !== "photo") {
        await shareFile({ file: new File([blob], attachment.name, { type: attachment.mimeType }), title: attachment.name, isEffectCurrent: isCurrent });
      } else {
        const url = URL.createObjectURL(blob);
        pendingPhotoUrl.current = url;
        try {
          const decoded = await decodePhoto(url);
          if (!isCurrent()) { URL.revokeObjectURL(url); return; }
          photoShown.current = true;
          setPhoto(decoded);
        } catch (error) {
          URL.revokeObjectURL(url);
          throw error;
        } finally {
          if (pendingPhotoUrl.current === url) pendingPhotoUrl.current = null;
        }
      }
    } catch (error) {
      if (isCurrent() && !isShareCancellationError(error)) morphyToast.error("This attachment is unavailable. Try again.");
    } finally { if (active.current) setOpening(false); }
  };
  const FileActionIcon = attachment.kind === "video" ? videoUrl ? RefreshCw : Play : Download;
  return <div className={styles.messageAttachment} ref={photoRef}>
    {attachment.kind === "photo" ? <>
      <button type="button" className={styles.photoMessage} disabled={!admitted || (!mediaUrl && opening)}
        aria-label={mediaUrl ? "Open photo" : opening ? "Loading photo" : "Load photo"}
        aria-busy={opening} onClick={() => { if (mediaUrl) onOpenPhoto?.(mediaUrl); else void open(); }}>
        {photo ? (
          // Encrypted attachments use short-lived blob URLs, which the image optimizer cannot serve.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={photo.url} alt="Photo" width={photo.width} height={photo.height}
            style={{ width: Math.min(photo.width, 320, 260 * photo.width / photo.height), height: "auto", aspectRatio: `${photo.width}/${photo.height}` }}
            onLoad={() => { if (isCurrent()) onPhotoLoad(); }} />
        ) : opening ? <Loader2 className="h-6 w-6 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <ImageIcon className="h-6 w-6" aria-hidden="true" />}
      </button>
    </> : <><div className={styles.fileMessageCard}>
      {attachment.kind === "video" ? null : <FileText className="h-6 w-6" aria-hidden="true" />}
      <div><strong title={attachment.name}>{attachment.name}</strong>
        <span>{formatAttachmentBytes(attachment.size) || "0 B"} · {typeLabel}</span></div>
      <button type="button" disabled={!admitted || opening} aria-busy={opening} aria-label={attachment.kind === "video" ? videoUrl ? "Reload video" : "Open video" : `Download ${attachment.name}`} onClick={() => void open()}>
        {opening ? <Loader2 className="h-5 w-5 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <FileActionIcon className="h-5 w-5" aria-hidden="true" />}
      </button>
    </div>
      {videoUrl && admitted && isCurrent() ? <video aria-label={`Video: ${attachment.name}`} className="w-full" controls playsInline preload="metadata" src={videoUrl}
        onLoadedMetadata={() => { if (isCurrent()) onPhotoLoad(); }} /> : null}
      {attachment.kind === "video" ? <button type="button" className="inline-flex min-h-11 items-center gap-2" disabled={!admitted || opening}
        aria-label={`Download ${attachment.name}`} onClick={() => void open(true)}>
        <Download className="h-4 w-4" aria-hidden="true" /> Download video
      </button> : null}
    </>}
  </div>;
}

const MESSAGE_LIMIT_FEEDBACK = messageLimitFeedback();

/** The message on its way, in the shape of a sent one, so one row serves both. */
function outgoingMessage(attempt: { id: string; content: string; createdAt: string; reply?: DirectMessage | null; attachment?: File },
  conversationId: string): DirectMessage {
  const { attachment: file, reply } = attempt;
  return {
    id: attempt.id, conversationId, senderIsViewer: true, content: attempt.content, createdAt: attempt.createdAt, readAt: null,
    replyTo: reply ? { id: reply.id, content: reply.content, senderIsViewer: reply.senderIsViewer,
      deletedForEveryoneAt: reply.deletedForEveryoneAt ?? null } : null,
    attachment: file ? { name: file.name, mimeType: file.type, size: file.size,
      kind: file.type.startsWith("image/") ? "photo" : file.type.startsWith("video/") ? "video"
        : file.type.startsWith("audio/") ? "audio" : "document" } : null,
  };
}

function conversationLabel(conversation: DirectMessageConversation): string {
  return conversation.peerDisplayName || "Connection";
}

type InboxConversation = DirectMessageInboxPreview;

function conversationPreview(conversation: InboxConversation): string {
  if (conversation.latestMessageRemoval) return "Message deleted";
  const latest = conversation.latestMessage;
  if (!latest) return "Start a conversation";
  if (latest.deletedForEveryoneAt) return "Message deleted";
  const requestPresentation = latest.requestPresentation;
  if (requestPresentation) {
    return formatAnswerRequestInboxPreview({
      formatPreference: requestPresentation.formatPreference,
      requestStatus: requestPresentation.requestStatus,
      senderIsViewer: latest.senderIsViewer,
    });
  }
  const prefix = latest.senderIsViewer ? "You: " : "";
  const bodyPreview =
    walletMessagePreview(latest.content) ||
    (latest.attachment
      ? latest.attachment.kind === "photo"
        ? "Photo"
        : latest.attachment.kind === "video"
          ? "Video"
          : latest.attachment.kind === "audio"
            ? "Voice message"
            : latest.attachment.name || "Document"
      : "Attachment");
  return `${prefix}${bodyPreview}`.replace(/\s+/g, " ").trim();
}

function directMessageDraftScope(
  ownerId: string | null,
  kind: "conversation" | "person",
  targetId: string | null,
): string {
  return JSON.stringify([ownerId, kind, targetId]);
}

function isNewMessageDay(
  message: DirectMessage,
  previous: DirectMessage | undefined,
): boolean {
  if (!previous) return true;
  const currentDate = parseMessageTimestamp(message.createdAt);
  const previousDate = parseMessageTimestamp(previous.createdAt);
  if (!currentDate || !previousDate) return false;
  return currentDate.toDateString() !== previousDate.toDateString();
}

function compareMessages(left: DirectMessage, right: DirectMessage): number {
  const fraction = (value: string) => (value.match(/\.(\d+)/)?.[1] ?? "").padEnd(9, "0");
  const leftMs = parseMessageTimestamp(left.createdAt)?.getTime() ?? Date.parse(left.createdAt);
  const rightMs = parseMessageTimestamp(right.createdAt)?.getTime() ?? Date.parse(right.createdAt);
  return leftMs - rightMs
    || fraction(left.createdAt).localeCompare(fraction(right.createdAt))
    || left.id.localeCompare(right.id);
}

function sortMessages(items: DirectMessage[]): DirectMessage[] {
  return [...items].sort(compareMessages);
}

function mergeMessages(
  current: DirectMessage[],
  incoming: DirectMessage[],
): DirectMessage[] {
  const byId = new Map(current.map((message) => [message.id, message]));
  for (const message of incoming) byId.set(message.id, message);
  return sortMessages([...byId.values()]);
}

function parseSseFrames(value: string): Array<{
  event: string;
  data: Record<string, unknown>;
}> {
  return value
    .split(/\r?\n\r?\n/)
    .flatMap((block) => {
      const event = block
        .split(/\r?\n/)
        .find((line) => line.startsWith("event:"))
        ?.slice("event:".length)
        .trim();
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trim())
        .join("\n");
      if (!event || !data) return [];
      try {
        const parsed = JSON.parse(data) as unknown;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? [{ event, data: parsed as Record<string, unknown> }]
          : [];
      } catch {
        return [];
      }
    });
}

function threadFromConversation(
  conversation: DirectMessageConversation,
  overrides?: Partial<ThreadState>,
): ThreadState {
  return {
    conversation,
    peerPersonRef: conversation.peerPersonRef,
    peerDisplayName: conversation.peerDisplayName,
    peerPhotoUrl: conversation.peerPhotoUrl,
    canSend: false,
    disconnectedNotice: null,
    nextBefore: null,
    ...overrides,
  };
}

export function DirectMessagesPage({ selection, resolvingSelection = false, restoredSelection = null, onSelect, onClearSelection }: { selection?: DirectMessageSelection | null; resolvingSelection?: boolean; restoredSelection?: LastMessagesSelection | null; onSelect?: (selection: DirectMessageSelection) => void; onClearSelection?: () => void } = {}) {
  const { user, userId, loading: authLoading } = useAuth();
  // The top shell already hydrates current-owner identity; this route-owned
  // header reads that cache and the Firebase fallback without a second fetch.
  const profileAvatarUrl = useEffectiveAvatarUrl({ fetchWhenCold: false });
  const ownerId = userId;
  const vault = useContext(VaultContext);
  const { isDark } = useStableThemeSelection();
  const router = useRouter();
  const requestedPersonRef = selection?.kind === "person" ? selection.ref : "";
  const requestedConversationId = selection?.kind === "conversation" ? selection.ref : "";
  const restoredLane = restoredSelection?.lane;
  const [storedThread, setThread] = useState<ThreadState>(EMPTY_THREAD);
  const [messages, setMessages] = useState<DirectMessage[]>([]);
  const [settledReadScopes, setSettledReadScopes] = useState<readonly string[]>([]);
  const [presentedScope, setPresentedScope] = useState<string | null>(null);
  const [presentedFromCache, setPresentedFromCache] = useState(false);
  const cacheSession = useRef<object | null>(null);
  const [storedInbox, setInbox] = useState<{
    ownerId: string;
    previewOnly?: boolean;
    items: InboxConversation[];
    nextCursor: string | null;
  } | null>(() => {
    if (!userId) return null;
    const cached = DirectMessagesResourceService.readInbox(userId);
    return cached
      ? { ownerId: userId, items: cached.items, nextCursor: cached.nextCursor, previewOnly: true }
      : null;
  });
  const inboxSnapshot = useRef(storedInbox); inboxSnapshot.current = storedInbox;
  const [loadingInboxPage, setLoadingInboxPage] = useState(false);
  const [inboxRefreshOwner, setInboxRefreshOwner] = useState<string | null>(null);
  const refreshingInbox = Boolean(userId && inboxRefreshOwner === userId);
  const inboxHeadPending = useRef(false);
  const [inboxPageError, setInboxPageError] = useState<string | null>(null);
  const inboxPageLease = useRef<object | null>(null);
  const inboxCursors = useRef(new Set<string>());
  const [inboxSearch, setInboxSearch] = useState("");
  const [showArchivedChats, setShowArchivedChats] = useState(false);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [newChatQuery, setNewChatQuery] = useState("");
  const [newChatPage, setNewChatPage] = useState(1);
  const [newChatPeople, setNewChatPeople] = useState<ConnectionSummaryEntry[]>([]);
  const [newChatHasMore, setNewChatHasMore] = useState(false);
  const [newChatLoading, setNewChatLoading] = useState(false);
  const [newChatError, setNewChatError] = useState(false);
  const [lane, setLane] = useState<"people" | "circles">(restoredSelection?.lane ?? "people");
  useEffect(() => {
    if (restoredSelection?.lane === "circles") {
      setLane("circles");
    }
  }, [restoredSelection?.lane]);
  const [filterChoice, setFilterChoice] = useState<{ ownerId: string | null; value: DirectMessageInboxFilter }>({ ownerId: userId, value: "all" });
  const inboxFilter = filterChoice.ownerId === userId ? filterChoice.value : "all";
  const filterBar = useRef<HTMLDivElement | null>(null);
  const isFilteredInbox = lane === "people" && inboxFilter !== "all";
  // The last saved list paints first. Changing chats waits for the live one.
  const inboxIsPreview = !isFilteredInbox && Boolean(storedInbox?.previewOnly);
  const [circleThreadOpen, setCircleThreadOpen] = useState(false);
  const circleCountScope = useMemo(() => ({ userId, token: vault?.vaultOwnerToken, key: vault?.vaultKey }),
    [userId, vault?.vaultOwnerToken, vault?.vaultKey]);
  const [circleCountState, setCircleCountState] = useState<{ scope: object; value: number | null } | null>(null);
  const setCircleCount = useCallback((value: number | null) => setCircleCountState({ scope: circleCountScope, value }), [circleCountScope]);
  const circleCount = circleCountState?.scope === circleCountScope ? circleCountState.value : null;
  const isCurrentInbox = Boolean(userId && storedInbox?.ownerId === userId);
  const confirmedInboxItems = useMemo(() => isCurrentInbox ? storedInbox!.items : [], [isCurrentInbox, storedInbox]);
  const preferenceVersion = useSyncExternalStore(
    subscribeChatPreferences,
    getChatPreferenceVersion,
    () => 0,
  );
  const inboxItems = useMemo(
    () => overlayPendingChatPreferences(userId, confirmedInboxItems),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [userId, confirmedInboxItems, preferenceVersion],
  );
  const confirmedInboxRef = useRef(confirmedInboxItems);
  confirmedInboxRef.current = confirmedInboxItems;
  const filteredSeed = useMemo(() => {
    if (!isCurrentInbox || inboxFilter === "all") {
      return { items: undefined, complete: false };
    }
    const allLoaded = storedInbox?.nextCursor === null;
    if (inboxFilter === "unread") {
      return {
        items: confirmedInboxItems.filter((item) => item.unreadCount > 0 && !item.archivedAt),
        complete: allLoaded,
      };
    }
    const allHaveFavoriteFlag =
      confirmedInboxItems.length === 0 || confirmedInboxItems.every((item) => typeof item.favorite === "boolean");
    return {
      items: confirmedInboxItems.filter((item) => item.favorite === true && !item.archivedAt),
      complete: allLoaded && allHaveFavoriteFlag,
    };
  }, [isCurrentInbox, inboxFilter, confirmedInboxItems, storedInbox?.nextCursor]);
  const { items: filteredItems, pending: filterPending, hydrated: filterHydrated, nextCursor: filterNextCursor, error: filterError,
    refresh: refreshFilteredInbox, loadMore: loadMoreFilteredInbox, forget: forgetFilteredInbox,
    invalidateFilter: invalidateFilteredInbox, markRemoved: markFilteredMessageRemoved,
    applyConfirmedPreference: applyConfirmedFilteredPreference } = useFilteredMessageInbox({
    ownerId: userId,
    credentialScope: circleCountScope,
    filter: inboxFilter,
    enabled: Boolean(user && userId && isFilteredInbox && vault?.isVaultUnlocked !== false),
    getIdToken: () => user ? user.getIdToken() : Promise.reject(new Error("Sign in to view chats.")),
    seedItems: filteredSeed.items,
    seedComplete: filteredSeed.complete,
  });
  const [loadingInbox, setLoadingInbox] = useState(false);
  const [inboxError, setInboxError] = useState<string | null>(null);
  const [loadingThread, setLoadingThread] = useState(false);
  const [threadError, setThreadError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [attachment, setAttachment] = useState<File | null>(null);
  const attachmentPickerLease = useRef<object | null>(null);
  const [openingAttachmentPicker, setOpeningAttachmentPicker] = useState<object | null>(null);
  useEffect(() => subscribeAuthSessionGeneration(() => {
    attachmentPickerLease.current = null;
    setOpeningAttachmentPicker(null);
  }), []);
  const [unconfirmedDraft, setUnconfirmedDraft] = useState<string | null>(null);
  const hasUnconfirmedSend = unconfirmedDraft !== null;
  const [composerError, setComposerError] = useState<string | null>(null);
  const [attachmentNoticeState, setAttachmentNoticeState] = useState<{ scope: string; message: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [shareDialogMode, setShareDialogMode] = useState<
    "answer" | "question" | "card-request" | "location" | "wallet" | null
  >(null);
  const [recordingVoice, setRecordingVoice] = useState(false);
  const [voicePermissionNotice, setVoicePermissionNotice] = useState<VoicePermissionNotice | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [chatDeleteRequest, setChatDeleteRequest] = useState<{ ownerId: string; conversation: DirectMessageConversation } | null>(null);
  const [, setChatDeleteRevision] = useState(0);
  const pendingChatDeletes = useRef(new Set<string>());
  const chatDeleteToasts = useRef(new Set<string | number>());
  const chatDeleteLifetime = useRef(true);
  const chatDeleteSession = useRef({ ownerId: userId, epoch: 0 });
  if (chatDeleteSession.current.ownerId !== userId) {
    chatDeleteSession.current = { ownerId: userId, epoch: chatDeleteSession.current.epoch + 1 };
  }
  const [jumpTarget, setJumpTarget] = useState<string | null>(null);
  const jumping = useRef(false);
  const acknowledged = useRef(new Set<string>());
  const [deliveryRevision, setDeliveryRevision] = useState(0);
  const [openMessageMenu, setOpenMessageMenu] = useState<string | null>(null);
  const reactionPickerTarget = useRef<string | null>(null);
  const [openReactionPicker, setOpenReactionPicker] = useState<string | null>(null);
  const reactionPending = useRef(new Set<string>());
  const activeMessageActionsRef = useRef<string | null>(null);
  const messageArticleNodesRef = useRef(new Map<string, HTMLElement>());
  const setActiveMessageActions = useCallback(
    (next: string | null | ((current: string | null) => string | null)) => {
      const previous = activeMessageActionsRef.current;
      const resolved = typeof next === "function" ? next(previous) : next;
      if (resolved === previous) return;
      if (previous) {
        messageArticleNodesRef.current.get(previous)?.removeAttribute("data-actions-visible");
      }
      activeMessageActionsRef.current = resolved;
      if (resolved) {
        messageArticleNodesRef.current.get(resolved)?.setAttribute("data-actions-visible", "true");
      }
    },
    [],
  );
  const scrollingToBottomRef = useRef(false);
  const [replyingTo, setReplyingTo] = useState<DirectMessage | null>(null);
  const forwardFeedbackCleanup = useRef<() => void>(() => {});
  useEffect(() => () => forwardFeedbackCleanup.current(), []);
  const forwardVisit = useRef(0);
  const [forwardRequest, setForwardRequest] = useState<{ visit: number; closing?: boolean; message: DirectMessage; ownerId: string; selection: string; generation: number; principal: NonNullable<ReturnType<typeof snapshotValidatedAuthSessionOwner>> } | null>(null);
  const forwardBusy = useRef(false);
  const [editingMessage, setEditingMessage] = useState<DirectMessage | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [messageDialogSelection, setMessageDialogSelection] = useState<{ scope: object; opening: MessageMenuOpening; action: "info" | SafetyAction } | null>(null);
  const [editingContent, setEditingContent] = useState("");
  const [editLimitError, setEditLimitError] = useState<string | null>(null);
  const [deleteRequest, setDeleteRequest] = useState<{
    message: DirectMessage;
    scope: "me" | "everyone";
  } | null>(null);
  const [deletingMessage, setDeletingMessage] = useState(false);
  const [messageActionError, setMessageActionError] = useState<{
    messageId: string;
    message: string;
  } | null>(null);
  const loadGeneration = useRef(0);
  const loadedReadScopes = useRef<readonly string[]>([]);
  const operationGeneration = useRef(0);
  const messageMenuSequence = useRef(0);
  const messageMenuOpening = useRef<MessageMenuOpening | null>(null);
  const replyFocus = useRef<MessageMenuOpening | null>(null);
  const editFocus = useRef<{ opening: MessageMenuOpening; message: DirectMessage } | null>(null);
  const messageDialogFocus = useRef<{ opening: MessageMenuOpening; scope: object } | null>(null);
  const forwardFocus = useRef<{ opening: MessageMenuOpening; message: DirectMessage; ownerId: string; selection: string; principal: NonNullable<ReturnType<typeof snapshotValidatedAuthSessionOwner>> } | null>(null);
  const inboxLoadGeneration = useRef(0);
  const inboxCacheSession = useRef<object | null>(null);
  const successfulInboxOwner = useRef<string | null>(
    userId && storedInbox?.ownerId === userId ? userId : null,
  );
  const messageListRef = useRef<HTMLDivElement | null>(null);
  const invalidateThreadRead = useCallback(() => { ++loadGeneration.current; }, []);
  const invalidateInboxRead = useCallback(() => {
    ++inboxLoadGeneration.current;
    inboxPageLease.current = null;
    setLoadingInboxPage(false);
    inboxHeadPending.current = false;
    setInboxRefreshOwner(null);
    setInboxPageError(null);
  }, []);
  const invalidateOperations = useCallback(() => {
    ++operationGeneration.current;
    attachmentPickerLease.current = null;
    messageMenuOpening.current = null;
    replyFocus.current = null;
    editFocus.current = null;
    messageDialogFocus.current = null;
    forwardFocus.current = null;
  }, []);
  const pageRef = useRef<HTMLElement | null>(null);
  const bindPage = useCallback((node: HTMLElement | null) => {
    pageRef.current = node;
    // The mounted palette is also the root-attribute signal consumed by native
    // appearance. Check after detachment so overlapping route visits share it.
    if (node) document.documentElement.classList.add("direct-messages-palette");
    else queueMicrotask(() => document.documentElement.classList.toggle(
      "direct-messages-palette", document.querySelector("[data-direct-message-page]") !== null));
  }, []);
  const dockFrame = useAgentDockFrame();
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const attachButtonRef = useRef<HTMLButtonElement | null>(null);
  const inboxSearchInputRef = useRef<HTMLInputElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const documentInputRef = useRef<HTMLInputElement | null>(null);
  const editingInputRef = useRef<HTMLTextAreaElement | null>(null);
  const editDraftGeneration = useRef(0);
  const [messageSearchScope, setMessageSearchScope] = useState<string | null>(null);
  const [messageSearchQuery, setMessageSearchQuery] = useState("");
  const [messageSearchTarget, setMessageSearchTarget] = useState<string | null>(null);
  const messageSearchRef = useRef(messageSearchQuery); messageSearchRef.current = messageSearchQuery;

  const hasRouteSelection = Boolean(resolvingSelection || requestedPersonRef || requestedConversationId);
  const selectedRouteKey = requestedPersonRef
    ? `person:${requestedPersonRef}`
    : requestedConversationId ? `conversation:${requestedConversationId}` : null;
  const readScope = userId && selectedRouteKey
    ? JSON.stringify([userId, selectedRouteKey]) : null;
  const messageSearchOpen = readScope !== null && messageSearchScope === readScope;
  const setMessageSearchOpen = useCallback((open: boolean) => setMessageSearchScope(open ? readScope : null), [readScope]);
  const isCurrentRead = !resolvingSelection && readScope !== null && settledReadScopes.includes(readScope);
  const messageDialogScope = useMemo(() => ({ readScope, userId, lane, admitted: isCurrentRead, loadingThread, resolvingSelection,
    key: vault?.vaultKey, token: vault?.vaultOwnerToken, unlocked: vault?.isVaultUnlocked }),
  [readScope, userId, lane, isCurrentRead, loadingThread, resolvingSelection, vault?.vaultKey, vault?.vaultOwnerToken, vault?.isVaultUnlocked]);
  const currentMessageDialogScope = useRef(messageDialogScope); currentMessageDialogScope.current = messageDialogScope;
  // Reuse the owner-bound read admission for main's loading/status UI. A
  // second route-only completion key could re-admit another owner's thread.
  const pendingSelection = resolvingSelection || loadingThread || (selectedRouteKey !== null && !isCurrentRead && !threadError);
  const listItems = isFilteredInbox ? filteredItems : inboxItems;
  const listLoading = isFilteredInbox ? filterPending && !filterHydrated && listItems.length === 0 : loadingInbox;
  const listRefreshing = isFilteredInbox ? filterPending : refreshingInbox;
  const listError = isFilteredInbox ? vault?.isVaultUnlocked === false ? "Unlock your vault to view these chats." : filterError : inboxError;
  const inboxRef = useRef(inboxItems); inboxRef.current = inboxItems;
  // React can render the new owner/selection before effect cleanup runs. Keep
  // the old transcript and send authority concealed during that interval.
  const thread = isCurrentRead ? storedThread : EMPTY_THREAD;
  // Presentation is separate from read admission: a warm snapshot cannot
  // authorize receipts, message actions, attachment reads or sending.
  const hasPresentation = (!resolvingSelection || presentedFromCache) && readScope !== null && presentedScope === readScope;
  const displayThread = isCurrentRead || hasPresentation ? storedThread : EMPTY_THREAD;
  const currentThread = useRef(thread); currentThread.current = thread;
  const activeConversationId = thread.conversation?.id ?? null;
  const [bookmarks, setBookmarks] = useState<ConversationBookmarks>(EMPTY_CONVERSATION_BOOKMARKS);
  const bookmarksRef = useRef<ConversationBookmarks>(EMPTY_CONVERSATION_BOOKMARKS);
  bookmarksRef.current = bookmarks;
  const bookmarksSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [mediaGalleryOpen, setMediaGalleryOpen] = useState(false);
  const [mediaGalleryTab, setMediaGalleryTab] = useState<DirectMessageGalleryTab>("media");
  const [mediaGalleryDirectItem, setMediaGalleryDirectItem] = useState<{ messageId: string; previewUrl: string | null } | null>(null);
  const [contactInfoOpen, setContactInfoOpen] = useState(false);
  const [sidebarStarredOpen, setSidebarStarredOpen] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedChatIds, setSelectedChatIds] = useState<string[]>([]);
  const [bulkActionBusy, setBulkActionBusy] = useState(false);
  const [bulkDeleteConfirmOpen, setBulkDeleteConfirmOpen] = useState(false);
  const [contactInfoPresent, setContactInfoPresent] = useState(false);
  const [contactInfoVisible, setContactInfoVisible] = useState(false);
  const [contactInfoOpenSession, setContactInfoOpenSession] = useState(0);
  const prevContactInfoOpenRef = useRef(false);
  const [contactInfoSubView, setContactInfoSubView] = useState<"main" | "media">("main");
  const [contactInfoMediaTab, setContactInfoMediaTab] = useState<"media" | "docs" | "links">("media");
  const [contactInfoTab, setContactInfoTab] = useState<"cards" | "starred">("cards");
  useEffect(() => {
    setSidebarStarredOpen(false);
    setSelectMode(false);
    setSelectedChatIds([]);
    setBulkDeleteConfirmOpen(false);
  }, [lane, userId]);
  useEffect(() => {
    setContactInfoOpen(false);
    setContactInfoPresent(false);
    setContactInfoVisible(false);
    setContactInfoSubView("main");
    setContactInfoMediaTab("media");
  }, [activeConversationId, lane]);
  useEffect(() => {
    const wasOpen = prevContactInfoOpenRef.current;
    prevContactInfoOpenRef.current = contactInfoOpen;
    if (contactInfoOpen) {
      if (!wasOpen) setContactInfoOpenSession((count) => count + 1);
      setContactInfoPresent(true);
      const frame = window.requestAnimationFrame(() => setContactInfoVisible(true));
      return () => window.cancelAnimationFrame(frame);
    }
    setContactInfoVisible(false);
    setContactInfoSubView("main");
    setContactInfoMediaTab("media");
    if (!contactInfoPresent) return;
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => setContactInfoPresent(false), reduced ? 0 : 420);
    return () => window.clearTimeout(timer);
  }, [contactInfoOpen, contactInfoPresent]);
  const vaultKey = vault?.vaultKey ?? null;
  const bookmarksScopeRef = useRef<string | null>(null);

  useEffect(() => {
    const scopeKey = userId && activeConversationId ? `${userId}:${activeConversationId}` : null;
    bookmarksScopeRef.current = scopeKey;
    if (!scopeKey || !userId || !activeConversationId) {
      bookmarksRef.current = EMPTY_CONVERSATION_BOOKMARKS;
      setBookmarks(EMPTY_CONVERSATION_BOOKMARKS);
      return;
    }
    let active = true;
    void loadConversationBookmarks({
      ownerId: userId,
      conversationId: activeConversationId,
      vaultKey,
      isCurrent: () => active && bookmarksScopeRef.current === scopeKey,
    }).then((loaded) => {
      if (active && bookmarksScopeRef.current === scopeKey) {
        bookmarksRef.current = loaded;
        setBookmarks(loaded);
      }
    });
    return () => {
      active = false;
    };
  }, [activeConversationId, userId, vaultKey]);

  const persistBookmarks = useCallback(
    (next: ConversationBookmarks) => {
      if (!userId || !activeConversationId) return;
      const scopeKey = `${userId}:${activeConversationId}`;
      bookmarksSaveQueueRef.current = bookmarksSaveQueueRef.current.then(async () => {
        if (bookmarksScopeRef.current !== scopeKey) return;
        await saveConversationBookmarks({
          ownerId: userId,
          conversationId: activeConversationId,
          vaultKey,
          bookmarks: next,
          isCurrent: () => bookmarksScopeRef.current === scopeKey,
        });
      }).catch(() => undefined);
    },
    [activeConversationId, userId, vaultKey],
  );

  const toggleStarMessage = useCallback(
    (messageId: string) => {
      const next = toggleStarredMessage(bookmarksRef.current, messageId);
      bookmarksRef.current = next;
      setBookmarks(next);
      persistBookmarks(next);
    },
    [persistBookmarks],
  );

  const togglePinMessage = useCallback(
    (messageId: string) => {
      const next = togglePinnedMessage(bookmarksRef.current, messageId);
      bookmarksRef.current = next;
      setBookmarks(next);
      persistBookmarks(next);
    },
    [persistBookmarks],
  );

  const clearBookmarkForMessage = useCallback(
    (messageId: string) => {
      const next = clearMessageFromBookmarks(bookmarksRef.current, messageId);
      if (next === bookmarksRef.current) return;
      bookmarksRef.current = next;
      setBookmarks(next);
      persistBookmarks(next);
    },
    [persistBookmarks],
  );

  const starredMessageSet = useMemo(
    () => new Set(bookmarks.starredMessageIds),
    [bookmarks.starredMessageIds],
  );
  const settleReadScope = useCallback((scope: string | null) => {
    const scopes = scope ? [scope] : [];
    loadedReadScopes.current = scopes;
    setSettledReadScopes(scopes);
  }, []);

  useLayoutEffect(() => {
    invalidateOperations();
    setSending(false);
    setLoadingOlder(false);
    setOpenMessageMenu(null);
    setActiveMessageActions(null);
    setReplyingTo(null);
    setForwardRequest(null);
    forwardBusy.current = false;
    setEditingMessage(null);
    setMessageDialogSelection(null);
    setEditingContent("");
    setEditLimitError(null);
    setDeleteRequest(null);
    setComposerError(null);
    setMessageActionError(null);
    setMessageSearchOpen(false);
    setMessageSearchQuery("");
    setMessageSearchTarget(null);
    setMediaGalleryOpen(false);
    setMediaGalleryDirectItem(null);
    setBookmarks(EMPTY_CONVERSATION_BOOKMARKS);
    scrollingToBottomRef.current = false;
    return invalidateOperations;
  }, [invalidateOperations, readScope, setActiveMessageActions, setMessageSearchOpen]);

  useLayoutEffect(() => {
    invalidateInboxRead();
    const cached = userId ? DirectMessagesResourceService.readInbox(userId) : null;
    inboxCacheSession.current = userId ? DirectMessagesResourceService.beginRequest(userId) : null;
    setInboxSearch("");
    setInboxError(null);
    if (cached && userId) {
      successfulInboxOwner.current = userId;
      setInbox({ ownerId: userId, items: cached.items, nextCursor: cached.nextCursor, previewOnly: true });
      setLoadingInbox(false);
    } else {
      successfulInboxOwner.current = null;
      setLoadingInbox(Boolean(userId));
    }
    return invalidateInboxRead;
  }, [invalidateInboxRead, userId]);
  useEffect(() => {
    if (!newChatOpen || !user) return;
    let active = true;
    const timer = window.setTimeout(async () => {
      setNewChatLoading(true);
      setNewChatError(false);
      try {
        const page = await ConnectionsService.listConnectionsPage({
          idToken: await user.getIdToken(),
          page: newChatPage,
          limit: 50,
          query: newChatQuery,
        });
        if (!active) return;
        setNewChatPeople((current) => newChatPage === 1 ? page.items : [
          ...current,
          ...page.items.filter((person) => !current.some((item) => item.userId === person.userId)),
        ]);
        setNewChatHasMore(page.hasMore);
      } catch {
        if (active) setNewChatError(true);
      } finally {
        if (active) setNewChatLoading(false);
      }
    }, newChatQuery ? 180 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [newChatOpen, newChatPage, newChatQuery, user]);

  const routeSelection = directMessageDraftScope(
    userId ?? null,
    requestedPersonRef ? "person" : "conversation",
    requestedPersonRef || requestedConversationId,
  );
  const draftScope = routeSelection;
  const sharedSendVisit = useMemo(() => ({ active: false, routeSelection, user, lane, resolvingSelection }),
    [routeSelection, user, lane, resolvingSelection]);
  useLayoutEffect(() => {
    sharedSendVisit.active = true;
    return () => { sharedSendVisit.active = false; };
  }, [sharedSendVisit]);
  useEffect(() => {
    if (requestedPersonRef || requestedConversationId) setLane("people");
    else if (restoredLane) setLane(restoredLane);
  }, [requestedPersonRef, requestedConversationId, restoredLane]);
  const selectionRef = useRef(routeSelection);
  const readAdmission = useRef({ ownerId: userId, scope: readScope, admitted: isCurrentRead, resolvingSelection, lane });
  readAdmission.current = { ownerId: userId, scope: readScope, admitted: isCurrentRead, resolvingSelection, lane };
  const ownerRef = useRef(userId);
  const cleanedOwnerRef = useRef(userId);
  ownerRef.current = userId;
  selectionRef.current = routeSelection;
  const selectionGeneration = operationGeneration;
  const replyDrafts = useRef(new Map<string, DirectMessage | null>());
  const drafts = useRef(new Map<string, string>());
  const attachmentDrafts = useRef(new Map<string, File>());
  const sendAttempts = useRef(new Map<string, { id: string; content: string; replyId?: string; reply?: DirectMessage | null; attachment?: File; unconfirmed?: boolean;
    createdAt: string; knownIds: ReadonlySet<string> }>());
  // A sent message keeps the row it had while sending: server id to that row's key, and the file it was sent with.
  const sentRows = useRef(new Map<string, { key: string; file?: File }>());
  const sendingSelections = useRef(new Map<string, object>());
  const [photoDraftPreview, setPhotoDraftPreview] = useState<{ scope: string; file: File; url: string } | null>(null);
  useEffect(() => {
    if (!attachment || !["image/jpeg", "image/png", "image/webp"].includes(attachment.type)) {
      setPhotoDraftPreview(null);
      return;
    }
    const url = URL.createObjectURL(attachment);
    setPhotoDraftPreview({ scope: draftScope, file: attachment, url });
    return () => URL.revokeObjectURL(url);
  }, [attachment, draftScope]);
  // While a message is on its way it stands in the transcript, so the box is empty
  // from the tap and nothing moves when the message is confirmed. A refusal puts it back.
  const inTranscript = sending && sendAttempts.current.has(draftScope);
  const composerText = inTranscript ? "" : draft;
  const selectedPhotoUrl = photoDraftPreview?.scope === draftScope && photoDraftPreview.file === attachment
    ? photoDraftPreview.url : null;

  const reconcileReplyDrafts = useCallback((incoming: readonly DirectMessage[], removed: readonly DirectMessage[] = []) => {
    const reconcile = (reply: DirectMessage | null) => {
      if (!reply) return null;
      const matches = (message: DirectMessage) => message.id === reply.id && message.conversationId === reply.conversationId;
      const updated = incoming.find(matches);
      if (updated) return updated.deletedForEveryoneAt ? null : updated;
      return removed.some(matches) ? null : reply;
    };
    for (const [scope, reply] of replyDrafts.current) {
      const next = reconcile(reply);
      if (next) replyDrafts.current.set(scope, next);
      else replyDrafts.current.delete(scope);
    }
    setReplyingTo(reconcile);
  }, []);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const visibleBottom = useRef(false);
  const atBottomRef = useRef(true);
  const scrollMetrics = useRef<{ top: number; height: number } | null>(null);
  const prependPosition = useRef<{ top: number; height: number } | null>(null);
  const messagesRef = useRef(messages); messagesRef.current = messages;
  const forwardRequestRef = useRef(forwardRequest); forwardRequestRef.current = forwardRequest;
  const forwardIsCurrent = useCallback(() => {
    const request = forwardRequestRef.current;
    if (!request || ownerRef.current !== request.ownerId || selectionRef.current !== request.selection ||
        !isValidatedAuthSessionOwnerCurrent(request.principal) ||
        operationGeneration.current !== request.generation || !readAdmission.current.admitted ||
        readAdmission.current.resolvingSelection || readAdmission.current.lane !== "people") return false;
    const latest = messagesRef.current.find(item => item.id === request.message.id && item.conversationId === request.message.conversationId);
    return Boolean(latest && !latest.deletedForEveryoneAt && latest.content === request.message.content &&
      latest.editedAt === request.message.editedAt && JSON.stringify(latest.attachment ?? null) === JSON.stringify(request.message.attachment ?? null));
  }, []);
  const forwardAdmitted = Boolean(forwardRequest && user && userId === forwardRequest.ownerId && forwardIsCurrent());
  useLayoutEffect(() => {
    if (forwardRequest && !forwardAdmitted) {
      forwardBusy.current = false;
      setForwardRequest(null);
    }
  }, [forwardAdmitted, forwardRequest]);
  useEffect(() => subscribeAuthSessionGeneration(() => {
    forwardFeedbackCleanup.current();
    forwardFocus.current = null;
    forwardBusy.current = false;
    setForwardRequest(null);
  }), []);
  const reading = useRef(false);
  const readThrough = useRef<string | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [readRevision, setReadRevision] = useState(0);
  const blockingLayer = Boolean(useVoiceSurfaceMetadata()?.interactionLayer?.blocksUnderlyingActions);
  const selectedDialogMessage = messageDialogSelection?.scope === messageDialogScope && isCurrentRead && !pendingSelection && lane === "people" && !blockingLayer &&
    messageDialogSelection.opening.generation === operationGeneration.current
    ? messages.find(message => message.id === messageDialogSelection.opening.messageId &&
      message.conversationId === activeConversationId && message.conversationId === messageDialogSelection.opening.conversationId &&
      !message.deletedForEveryoneAt && (messageDialogSelection.action === "info" || !message.senderIsViewer)) : undefined;
  const copyAdmission = useRef(false);
  copyAdmission.current = isCurrentRead && !pendingSelection && !blockingLayer;
  const messageLongPress = useLongPress(
    lane !== "people" || !hasRouteSelection || !isCurrentRead || pendingSelection || blockingLayer,
    false,
    500,
  );
  const cancelMessageLongPress = messageLongPress.cancel;
  const messageSwipeReply = useMessageRowSwipe(
    lane !== "people" || !hasRouteSelection || !isCurrentRead || pendingSelection || blockingLayer,
  );
  const foreground = () => document.visibilityState === "visible" && appInteractionCoordinator.getLifecycleSnapshot().state === "active";
  const bottomIsUncovered = useCallback(() => {
    const marker = bottomRef.current?.getBoundingClientRect();
    const transcript = messageListRef.current?.getBoundingClientRect();
    if (!marker || !transcript || transcript.width <= 0 || transcript.height <= 0 || marker.width <= 0) return false;
    const dock = dockFrame?.getBoundingClientRect();
    const visibleEnd = dock && dock.height > 0 ? Math.min(transcript.bottom, dock.top) : transcript.bottom;
    return marker.top >= transcript.top && marker.bottom <= visibleEnd + 1;
  }, [dockFrame]);

  useLayoutEffect(() => {
    const page = pageRef.current;
    if (!page || !dockFrame) return;
    const publish = () => {
      page.style.setProperty("--direct-message-dock-height", `${Math.ceil(dockFrame.getBoundingClientRect().height)}px`);
      page.style.setProperty("--direct-message-page-top", `${Math.max(0, Math.ceil(page.getBoundingClientRect().top))}px`);
      setReadRevision((value) => value + 1);
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(dockFrame);
    window.addEventListener("resize", publish);
    return () => { observer.disconnect(); window.removeEventListener("resize", publish); };
  }, [dockFrame]);

  const invalidateSelection = useCallback(() => {
    invalidateOperations();
    invalidateThreadRead();
  }, [invalidateOperations, invalidateThreadRead]);

  // Read the current render only when selection changes; later history
  // settlement must not reset the selected conversation or its draft.
  const selectionRead = useRef({ requestedConversationId, readScope, conversationId: storedThread.conversation?.id });
  selectionRead.current = { requestedConversationId, readScope, conversationId: storedThread.conversation?.id };
  useEffect(() => {
    chatDeleteLifetime.current = true;
    const handles = chatDeleteToasts.current;
    return () => {
      chatDeleteLifetime.current = false;
      handles.forEach(id => toast.dismiss(id));
      handles.clear();
    };
  }, [userId]);

  const removeDeletedChat = useCallback((conversationId: string, peerPersonRef?: string | null) => {
    const ownerId = userId;
    if (!ownerId || readAdmission.current.ownerId !== ownerId) return;
    forgetFilteredInbox(conversationId);
    if (isFilteredInbox) void refreshFilteredInbox();
    CacheSyncService.onDirectMessagesMutated(ownerId);
    invalidateInboxRead();
    setInbox(current => current?.ownerId === ownerId
      ? { ...current, items: current.items.filter(item => item.id !== conversationId) } : current);
    CacheSyncService.onFeedHistoryMutated(ownerId);
    dispatchFeedStateChanged("action");
    const peer = peerPersonRef ?? inboxItems.find(item => item.id === conversationId)?.peerPersonRef
      ?? filteredItems.find(item => item.id === conversationId)?.peerPersonRef
      ?? (currentThread.current.conversation?.id === conversationId ? currentThread.current.peerPersonRef : null);
    const selections = [JSON.stringify([ownerId, "conversation", conversationId]),
      ...(peer ? [JSON.stringify([ownerId, "person", peer])] : [])];
    for (const scope of selections) {
      void MessagesDraftService.remove(MessagesDraftService.session(ownerId), scope).catch(() => undefined);
      drafts.current.delete(scope); replyDrafts.current.delete(scope);
      attachmentDrafts.current.delete(scope); sendAttempts.current.delete(scope);
    }
    if (readAdmission.current.lane === "people" && (currentThread.current.conversation?.id === conversationId || selections.includes(selectionRef.current))) {
      invalidateSelection();
      loadedReadScopes.current = [];
      setSettledReadScopes([]);
      setThread(EMPTY_THREAD); setMessages([]); setDraft(""); setAttachment(null); setAttachmentNoticeState(null); setReplyingTo(null);
      setUnconfirmedDraft(null); setComposerError(null);
      replaceMessageHistory(null);
      writeLastMessagesSelection(ownerId, { lane: "people", token: null });
      router.replace(ROUTES.ONE_MESSAGES, { scroll: false });
    }
  }, [inboxItems, invalidateInboxRead, invalidateSelection, router, userId, isFilteredInbox, filteredItems, forgetFilteredInbox, refreshFilteredInbox]);

  useLayoutEffect(() => {
    if (cleanedOwnerRef.current !== userId) {
      cleanedOwnerRef.current = userId;
      // Replicas belong to an account, not merely a matching route.
      drafts.current.clear(); replyDrafts.current.clear();
      attachmentDrafts.current.clear(); sendAttempts.current.clear();
      sendingSelections.current.clear(); reactionPending.current.clear();
      setChatDeleteRequest(null);
    }
    cancelMessageLongPress();
    ownerRef.current = userId; invalidateSelection();
    selectionRef.current = routeSelection;
    acknowledged.current.clear(); setJumpTarget(null); setRecordingVoice(false); jumping.current = false;
    readThrough.current = null; reading.current = false; visibleBottom.current = false;
    atBottomRef.current = true; scrollMetrics.current = null; prependPosition.current = null; setAtBottom(true);
    const previousAttempt = sendAttempts.current.get(draftScope);
    setUnconfirmedDraft(previousAttempt?.unconfirmed ? previousAttempt.content : null);
    setDraft(drafts.current.get(draftScope) ?? ""); setAttachment(attachmentDrafts.current.get(draftScope) ?? null); setSending(sendingSelections.current.has(draftScope));
    setReplyingTo(replyDrafts.current.get(draftScope) ?? null); setEditingMessage(null); setEditingContent(""); setDeleteRequest(null); setChatDeleteRequest(null);
    setMessageActionError(null); setComposerError(null); setOpenMessageMenu(null); reactionPickerTarget.current = null; setOpenReactionPicker(null); setActiveMessageActions(null);
    setShareDialogMode(null);
    cacheSession.current = ownerId ? DirectMessagesResourceService.beginRequest(ownerId) : null;
    const cached = ownerId && selectedRouteKey ? DirectMessagesResourceService.peekThread(ownerId, selectedRouteKey) : null;
    const known = inboxRef.current.find((item) => requestedConversationId ? item.id === requestedConversationId : requestedPersonRef && item.peerPersonRef === requestedPersonRef);
    setLoadingOlder(false); setPresentedScope(readScope); setPresentedFromCache(Boolean(cached)); setThreadError(null);
    // An accepted send admits only this owner's exact destination before
    // encrypted navigation. Preserve it until the destination history settles.
    const observed = selectionRead.current;
    const acceptedHandoff = Boolean(observed.requestedConversationId && observed.readScope
      && loadedReadScopes.current.includes(observed.readScope)
      && observed.conversationId === observed.requestedConversationId);
    if (!acceptedHandoff) {
      sentRows.current.clear();
      messagesRef.current = cached?.messages ?? [];
      setMessages(cached?.messages ?? []);
      setThread(cached?.thread ?? (known ? threadFromConversation(known) : EMPTY_THREAD));
      settleReadScope(null);
    }
    scrollingToBottomRef.current = false;
    return invalidateSelection;
  }, [invalidateSelection, routeSelection, draftScope, userId, ownerId, readScope, requestedConversationId, requestedPersonRef, selectedRouteKey, resolvingSelection, settleReadScope, cancelMessageLongPress, setActiveMessageActions]);

  useLayoutEffect(() => {
    const input = composerRef.current;
    if (!input) return;
    if (!composerText) {
      input.style.height = "";
      return;
    }
    input.style.height = "auto"; input.style.height = `${input.scrollHeight}px`;
  }, [composerText, thread.canSend]);

  useEffect(() => {
    return () => {
      inboxLoadGeneration.current += 1;
    };
  }, []);

  const editingMessageId = editingMessage?.id;

  useEffect(() => {
    if (!editingMessageId) return;
    const frame = requestAnimationFrame(() => {
      const input = editingInputRef.current;
      if (!input) return;
      input.focus();
      const caret = input.value.length;
      input.setSelectionRange(caret, caret);
    });
    return () => cancelAnimationFrame(frame);
  }, [editingMessageId]);

  useChatAlertVisibility(lane === "people" && isCurrentRead && hasRouteSelection && activeConversationId && !pendingSelection && !blockingLayer && !messageSearchOpen
    ? `direct-chat:${activeConversationId}` : null, messageListRef);
  const canCompose = hasRouteSelection && !pendingSelection && isCurrentRead && thread.canSend;
  const cardActionScope = useRef({
    enabled: false, peer: null as string | null, token: null as string | null,
  });
  cardActionScope.current = {
    enabled: Boolean(lane === "people" && canCompose && !blockingLayer && !recordingVoice &&
      !sending && !hasUnconfirmedSend && !attachmentPickerLease.current && vault?.isVaultUnlocked && vault.vaultOwnerToken),
    peer: thread.peerPersonRef ?? requestedPersonRef,
    token: vault?.vaultOwnerToken ?? null,
  };
  const persistedDraft = useMessageDraft({ userId, scope: draftScope, vaultKey: vault?.vaultKey ?? null,
    enabled: Boolean(canCompose && !hasUnconfirmedSend && !sending), value: draft,
    setValue: text => { drafts.current.set(draftScope, text); setDraft(text); } });
  useLayoutEffect(() => {
    if (!ownerId || !cacheSession.current || !selectedRouteKey || !isCurrentRead || loadingThread || threadError || reactionPending.current.size) return;
    DirectMessagesResourceService.writeThread(ownerId, cacheSession.current, selectedRouteKey, thread, messages);
  }, [ownerId, selectedRouteKey, isCurrentRead, loadingThread, threadError, thread, messages]);
  useEffect(() => messageLongPress.cancel, [requestedPersonRef, requestedConversationId, lane, messageLongPress.cancel]);

  const loadInbox = useCallback(
    async (options?: { preserveItems?: boolean }) => {
      if (!user || !userId) return;
      const generation = ++inboxLoadGeneration.current;
      const requestSession = DirectMessagesResourceService.beginRequest(userId);
      inboxCacheSession.current = requestSession;
      inboxHeadPending.current = true;
      setInboxRefreshOwner(userId);
      inboxPageLease.current = null;
      setLoadingInboxPage(false);
      const preserveSnapshot = Boolean(options?.preserveItems && successfulInboxOwner.current === userId);
      const startedAt = performance.now();
      if (!preserveSnapshot) setLoadingInbox(true);
      if (!options?.preserveItems) setInboxError(null);
      try {
        const readSeq = snapshotChatPreferenceReadSeq(userId);
        const idToken = await user.getIdToken();
        if (generation !== inboxLoadGeneration.current) return;
        const inbox = await DirectMessagesService.listConversations({ idToken });
        if (generation !== inboxLoadGeneration.current) return;
        const reconciledItems = reconcileChatPreferenceReadList(userId, readSeq, inbox.items);
        syncConfirmedChatPreferencesFromReadList(userId, readSeq, reconciledItems);
        successfulInboxOwner.current = userId;
        // Focus and metadata refresh the head without restarting an already
        // exhausted search or discarding the loaded tail's continuation.
        if (!preserveSnapshot) inboxCursors.current = new Set();
        setInbox(current => {
          // The first live response replaces the cached page, including
          // removals. Later head refreshes retain pages loaded in this visit.
          const retainPages = preserveSnapshot && current?.ownerId === userId && !current.previewOnly;
          const next = {
            ownerId: userId,
            items: retainPages
              ? [...reconciledItems, ...current.items.filter(item => !reconciledItems.some(fresh => fresh.id === item.id))]
              : reconciledItems,
            nextCursor: retainPages ? current.nextCursor : inbox.nextCursor ?? null,
          };
          DirectMessagesResourceService.writeInbox(userId, requestSession, {
            items: next.items,
            nextCursor: next.nextCursor,
          });
          return next;
        });
        if (!preserveSnapshot) setInboxPageError(null);
        setInboxError(null);
        const durationMs = Math.max(0, performance.now() - startedAt);
        if (preserveSnapshot) {
          trackRouteRefreshCompleted({
            routeId: "one_messages",
            result: "success",
            resourceClass: "realtime_stream",
            refreshTrigger: "manual",
            durationMs,
          });
        } else {
          trackRouteReadinessCompleted({
            routeId: "one_messages",
            result: "success",
            renderPath: "cold_loader",
            cacheTier: "network",
            resourceClass: "realtime_stream",
            durationMs,
            blockingLoaderShown: true,
            staleRendered: false,
          });
        }
      } catch (error) {
        if (generation !== inboxLoadGeneration.current) return;
        const revoked = error instanceof DirectMessagesServiceRequestError && [401, 403, 404].includes(error.status);
        if (revoked) CacheSyncService.onDirectMessagesMutated(userId);
        const durationMs = Math.max(0, performance.now() - startedAt);
        if (preserveSnapshot) {
          trackRouteRefreshCompleted({
            routeId: "one_messages",
            result: "error",
            resourceClass: "realtime_stream",
            refreshTrigger: "manual",
            durationMs,
          });
        } else {
          trackRouteReadinessCompleted({
            routeId: "one_messages",
            result: "error",
            renderPath: "cold_loader",
            cacheTier: "network",
            resourceClass: "realtime_stream",
            durationMs,
            blockingLoaderShown: true,
            staleRendered: false,
          });
        }
        if (!preserveSnapshot || revoked) {
          successfulInboxOwner.current = null;
          setInbox({ ownerId: userId, items: [], nextCursor: null });
          setInboxError("Conversations could not be loaded. Check your connection and try again.");
        }
      } finally {
        if (generation === inboxLoadGeneration.current) {
          inboxHeadPending.current = false;
          setInboxRefreshOwner(null);
          setLoadingInbox(false);
        }
      }
    },
    [user, userId],
  );

  const loadInboxPage = useCallback(async () => {
    const snapshot = inboxSnapshot.current;
    if (!user || !userId || snapshot?.ownerId !== userId || !snapshot.nextCursor || inboxPageLease.current || inboxHeadPending.current) return;
    const cursor = snapshot.nextCursor;
    const lease = {};
    inboxPageLease.current = lease;
    const generation = inboxLoadGeneration.current;
    const isCurrent = () => generation === inboxLoadGeneration.current && inboxPageLease.current === lease;
    setLoadingInboxPage(true);
    setInboxPageError(null);
    try {
      const readSeq = snapshotChatPreferenceReadSeq(userId);
      const idToken = await user.getIdToken();
      if (!isCurrent()) return;
      const page = await DirectMessagesService.listConversations({ idToken, cursor });
      if (!isCurrent()) return;
      if (page.nextCursor && (page.nextCursor === cursor || inboxCursors.current.has(page.nextCursor))) {
        throw new Error("Repeated conversation cursor");
      }
      const reconciledPageItems = reconcileChatPreferenceReadList(userId, readSeq, page.items);
      syncConfirmedChatPreferencesFromReadList(userId, readSeq, reconciledPageItems);
      inboxCursors.current.add(cursor);
      setInbox(current => current?.ownerId === userId && current.nextCursor === cursor ? {
        ...current,
        // A newer head/send preview wins over an older page duplicate.
        items: [...current.items, ...reconciledPageItems.filter(item => !current.items.some(existing => existing.id === item.id))],
        nextCursor: page.nextCursor ?? null,
      } : current);
    } catch {
      if (isCurrent()) setInboxPageError("More conversations could not be loaded. Try again.");
    } finally {
      if (isCurrent()) { inboxPageLease.current = null; setLoadingInboxPage(false); }
    }
  }, [user, userId]);

  const loadThread = useCallback(
    async (options?: { preserveMessages?: boolean }) => {
      if (!user || !userId || resolvingSelection) return;
      const generation = ++loadGeneration.current;
      cacheSession.current = DirectMessagesResourceService.beginRequest(userId);
      const requestKey = requestedPersonRef
        ? `person:${requestedPersonRef}`
        : requestedConversationId
          ? `conversation:${requestedConversationId}`
          : null;
      const requestScope = requestKey ? JSON.stringify([userId, requestKey]) : null;

      // A route change must never leave the previous connection's messages
      // visible beneath a new header while the next history request is in flight.
      // Background refreshes of the same route keep the readable transcript.
      if (!requestScope || !loadedReadScopes.current.includes(requestScope)) {
        loadedReadScopes.current = requestScope ? [requestScope] : [];
        setSettledReadScopes([]);
      }
      if (!options?.preserveMessages) {
        setLoadingThread(true);
        setSettledReadScopes((current) => requestScope && current.includes(requestScope) ? current : []);
        setThreadError(null);
      }
      try {
        const idToken = await user.getIdToken();
        if (generation !== loadGeneration.current) return;
        // A restored preview can be shorter than a page. Only a live read
        // may constrain the refreshed window or retain its pagination cursor.
        const admitted = readAdmission.current;
        const snapshot = admitted.admitted && admitted.scope === requestScope
          ? messagesRef.current : [];
        const snapshotIds = new Set(snapshot.map((message) => message.id));
        let refreshedFrom: DirectMessage | undefined;
        let refreshedToStart = false;
        const fetchHistory = async (conversationId: string) => {
          let history = await DirectMessagesService.getConversationMessages({ idToken, conversationId, limit: 60 });
          const oldest = snapshot.find((message) => message.conversationId === conversationId);
          let items = history.items;
          // Reconcile the window the person already loaded, including rows a
          // different device edited or deleted. Work is bounded by that window.
          const pageBudget = Math.ceil(snapshot.length / 60) + 1;
          for (let page = 1; oldest && history.nextBefore && page < pageBudget; page++) {
            if (generation !== loadGeneration.current || !items.length || compareMessages(items[0]!, oldest) <= 0) break;
            history = await DirectMessagesService.getConversationMessages({ idToken, conversationId, before: history.nextBefore, limit: 60 });
            items = mergeMessages(history.items, items);
          }
          refreshedFrom = items[0];
          refreshedToStart = !history.nextBefore;
          if (oldest) items = items.filter((message) => compareMessages(message, oldest) >= 0);
          return { ...history, items };
        };
        const reconcileHistory = (current: DirectMessage[], incoming: DirectMessage[]) => {
          const currentById = new Map(current.map(message => [message.id, message]));
          incoming = incoming.map(message => {
            const previous = currentById.get(message.id);
            return previous ? reconcileReactions(previous, message) : message;
          });
          if (!snapshot.length) return sortMessages(incoming);
          const oldest = snapshot[0];
          return mergeMessages(current.filter((message) => !snapshotIds.has(message.id)
            || (oldest && compareMessages(message, oldest) < 0)
            || (!refreshedToStart && refreshedFrom && compareMessages(message, refreshedFrom) < 0)), incoming);
        };
        const reconcileHistoryReplies = (incoming: DirectMessage[]) => {
          const retained = reconcileHistory(snapshot, incoming);
          // Absence only means deletion inside the authoritative refreshed window.
          // A valid reply to an older, unloaded page must survive navigation.
          reconcileReplyDrafts(incoming, snapshot.filter(message => !retained.some(item =>
            item.id === message.id && item.conversationId === message.conversationId)));
        };
        const syncInboxFromHistory = (
          conversationId: string,
          historyConversation: DirectMessageConversation,
          historyItems: DirectMessage[],
          hasOlderHistory: boolean,
        ) => {
          const latestFromThread =
            sortMessages(historyItems).at(-1) ?? historyConversation.latestMessage ?? null;
          setInbox((current) => {
            if (!current || current.ownerId !== userId) return current;
            let changed = false;
            const nextItems = current.items.map((item) => {
              if (item.id !== conversationId) return item;
              if (latestFromThread) {
                const shouldAdvance =
                  !item.latestMessage ||
                  latestFromThread.id === item.latestMessage.id ||
                  compareMessages(latestFromThread, item.latestMessage) >= 0;
                if (!shouldAdvance) return item;
                const nextLastMessageAt =
                  latestFromThread.createdAt || historyConversation.lastMessageAt || item.lastMessageAt;
                const sameLatest =
                  item.latestMessage?.id === latestFromThread.id &&
                  item.latestMessage?.content === latestFromThread.content &&
                  item.latestMessage?.editedAt === latestFromThread.editedAt &&
                  item.latestMessage?.deletedForEveryoneAt === latestFromThread.deletedForEveryoneAt &&
                  item.lastMessageAt === nextLastMessageAt &&
                  !item.latestMessageRemoval;
                if (sameLatest) return item;
                changed = true;
                return {
                  ...item,
                  latestMessage: latestFromThread,
                  lastMessageAt: nextLastMessageAt,
                  latestMessageRemoval: undefined,
                };
              }
              if (!hasOlderHistory && item.latestMessage) {
                changed = true;
                return {
                  ...item,
                  latestMessage: null,
                  latestMessageRemoval: undefined,
                };
              }
              return item;
            });
            return changed ? { ...current, items: nextItems } : current;
          });
        };
        if (requestedPersonRef) {
          const peer = await DirectMessagesService.getConversationWithPerson({
            idToken,
            personRef: requestedPersonRef,
          });
          if (generation !== loadGeneration.current) return;
          if (!peer.conversation) {
            setThread({
              conversation: null,
              peerPersonRef: peer.peerPersonRef,
              peerDisplayName: peer.peerDisplayName,
              peerPhotoUrl: peer.peerPhotoUrl,
              canSend: peer.canSend,
              disconnectedNotice: peer.disconnectedNotice,
              nextBefore: null,
            });
            setMessages([]);
            settleReadScope(requestScope);
            setThreadError(null);
            return;
          }
          const threadReadSeq = snapshotChatPreferenceReadSeq(userId);
          const history = await fetchHistory(peer.conversation.id);
          if (generation !== loadGeneration.current) return;
          const reconciledConversation = reconcileThreadConversationRead(userId, threadReadSeq, history.conversation);
          setThread((current) => {
            const preserved =
              current.conversation?.id === reconciledConversation.id
                ? {
                    ...reconciledConversation,
                    muted: reconciledConversation.muted ?? current.conversation.muted,
                    favorite: reconciledConversation.favorite ?? current.conversation.favorite,
                    pinnedAt: reconciledConversation.pinnedAt !== undefined ? reconciledConversation.pinnedAt : current.conversation.pinnedAt,
                    archivedAt: reconciledConversation.archivedAt !== undefined ? reconciledConversation.archivedAt : current.conversation.archivedAt,
                  }
                : reconciledConversation;
            return threadFromConversation(
              reconcileThreadConversationRead(userId, threadReadSeq, preserved),
              {
                peerPersonRef: peer.peerPersonRef ?? history.conversation.peerPersonRef,
                peerDisplayName:
                  peer.peerDisplayName ?? history.conversation.peerDisplayName,
                peerPhotoUrl: peer.peerPhotoUrl ?? history.conversation.peerPhotoUrl,
                canSend: history.canSend,
                disconnectedNotice: history.disconnectedNotice,
                nextBefore: snapshot.length && current.conversation?.id === history.conversation.id ? current.nextBefore : history.nextBefore,
              },
            );
          });
          reconcileHistoryReplies(history.items);
          setMessages((current) => reconcileHistory(current, history.items));
          syncInboxFromHistory(peer.conversation.id, reconciledConversation, history.items, Boolean(history.nextBefore));
          settleReadScope(requestScope);
          setThreadError(null);
          return;
        }

        if (!requestedConversationId) {
          loadedReadScopes.current = [];
          setThread(EMPTY_THREAD);
          setMessages([]);
          return;
        }
        const threadReadSeq = snapshotChatPreferenceReadSeq(userId);
        const history = await fetchHistory(requestedConversationId);
        if (generation !== loadGeneration.current) return;
        const reconciledConversation = reconcileThreadConversationRead(userId, threadReadSeq, history.conversation);
        setThread((current) => {
          const preserved =
            current.conversation?.id === reconciledConversation.id
              ? {
                  ...reconciledConversation,
                  muted: reconciledConversation.muted ?? current.conversation.muted,
                  favorite: reconciledConversation.favorite ?? current.conversation.favorite,
                  pinnedAt: reconciledConversation.pinnedAt !== undefined ? reconciledConversation.pinnedAt : current.conversation.pinnedAt,
                  archivedAt: reconciledConversation.archivedAt !== undefined ? reconciledConversation.archivedAt : current.conversation.archivedAt,
                }
              : reconciledConversation;
          return threadFromConversation(
            reconcileThreadConversationRead(userId, threadReadSeq, preserved),
            {
              canSend: history.canSend,
              disconnectedNotice: history.disconnectedNotice,
              nextBefore: snapshot.length && current.conversation?.id === history.conversation.id ? current.nextBefore : history.nextBefore,
            },
          );
        });
        reconcileHistoryReplies(history.items);
        setMessages((current) => reconcileHistory(current, history.items));
        syncInboxFromHistory(requestedConversationId, reconciledConversation, history.items, Boolean(history.nextBefore));
        settleReadScope(requestScope);
        setThreadError(null);
      } catch (error) {
        if (generation !== loadGeneration.current) return;
        if (error instanceof DirectMessagesServiceRequestError && [401, 403, 404].includes(error.status)) {
          CacheSyncService.onDirectMessagesMutated(userId);
          setInbox(current => current?.ownerId === userId ? {
            ...current,
            items: current.items.filter(item => requestedConversationId
              ? item.id !== requestedConversationId : item.peerPersonRef !== requestedPersonRef),
          } : current);
          invalidateOperations(); setPresentedScope(null); setLoadingOlder(false);
          prependPosition.current = null; jumping.current = false; setJumpTarget(null);
          setThread(EMPTY_THREAD); setMessages([]); settleReadScope(null);
          setThreadError("This conversation is not available right now.");
          return;
        }
        // A short-lived refresh failure must not replace an already readable
        // conversation with a large error panel. The next focus, SSE update,
        // or explicit refresh will retry while the cached thread stays usable.
        if (options?.preserveMessages) {
          return;
        }
        const message = error instanceof Error ? error.message : "";
        setThreadError(
          /not found/i.test(message)
            ? "This connection is not available for messaging right now."
            : "Messages could not be loaded. Check your connection and try again.",
        );
        settleReadScope(null);
      } finally {
        if (generation === loadGeneration.current) {
          setLoadingThread(false);
        }
      }
    },
    [invalidateOperations, reconcileReplyDrafts, requestedConversationId, requestedPersonRef, resolvingSelection, settleReadScope, user, userId],
  );

  useEffect(() => {
    if (!user) {
      loadedReadScopes.current = [];
      setSettledReadScopes([]);
      setInbox(null);
      setInboxError(null);
      setThread(EMPTY_THREAD);
      setMessages([]);
      return;
    }
  }, [user]);

  useEffect(() => {
    if (!user) return;
    void loadInbox({ preserveItems: Boolean(userId && successfulInboxOwner.current === userId) });
  }, [loadInbox, user, userId]);

  useEffect(() => {
    if (!user) return;
    void loadThread();
    return invalidateThreadRead;
  }, [invalidateThreadRead, loadThread, user]);

  const refresh = useCallback(() => {
    void loadInbox({ preserveItems: true });
    if (hasRouteSelection) void loadThread({ preserveMessages: true });
  }, [hasRouteSelection, loadInbox, loadThread]);

  useEffect(() => subscribeToConnectionGraphChanges(({ userId: changedUserId }) => {
    if (changedUserId !== userId) return;
    refresh();
  }), [refresh, userId]);

  useEffect(() => {
    if (!userId) return;
    return subscribeToDirectMessagesUpdated((detail) => {
      if (detail.userId !== userId) return;
      if (detail.source === "delete" && detail.conversationId) removeDeletedChat(detail.conversationId);
      if (foreground()) refresh();
    });
  }, [refresh, removeDeletedChat, userId]);

  useEffect(() => {
    if (!userId) return;
    const refreshVisible = () => {
      if (foreground()) refresh();
    };
    window.addEventListener("focus", refreshVisible);
    document.addEventListener("visibilitychange", refreshVisible);
    const removeLifecycle = appInteractionCoordinator.subscribeLifecycle(refreshVisible);
    const interval = window.setInterval(refreshVisible, 30_000);
    return () => {
      window.removeEventListener("focus", refreshVisible);
      document.removeEventListener("visibilitychange", refreshVisible);
      window.clearInterval(interval); removeLifecycle();
    };
  }, [refresh, userId]);

  useEffect(() => {
    if (!user || !userId) return;
    let cancelled = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let abortController: AbortController | null = null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let reconnectAttempt = 0;

    const connect = async () => {
      abortController = new AbortController();
      try {
        const idToken = await user.getIdToken();
        if (cancelled) return;
        const response = await DirectMessagesService.openEvents({
          idToken,
          signal: abortController.signal,
        });
        if (cancelled || !response.ok || !response.body) {
          await response.body?.cancel().catch(() => undefined);
          if (cancelled) return;
          throw new Error(`Message updates unavailable (${response.status})`);
        }
        reconnectAttempt = 0;
        reader = response.body.getReader();
        const decoder = new TextDecoder();
        let remainder = "";
        while (!cancelled) {
          const { done, value } = await reader.read();
          if (done || cancelled) break;
          remainder += decoder.decode(value, { stream: true });
          const splitAt = Math.max(
            remainder.lastIndexOf("\n\n"),
            remainder.lastIndexOf("\r\n\r\n"),
          );
          if (splitAt < 0) continue;
          const complete = remainder.slice(0, splitAt + 2);
          remainder = remainder.slice(splitAt + 2);
          for (const frame of parseSseFrames(complete)) {
            if (frame.event !== "direct_message" && frame.event !== "resync") continue;
            const conversationId = String(frame.data.conversationId || "").trim() || null;
            const messageId = String(frame.data.messageId || "").trim() || null;
            dispatchDirectMessagesUpdated({
              userId,
              conversationId,
              messageId,
              source: frame.data.action === "conversation_deleted" ? "delete" : "sse",
            });
          }
        }
      } catch {
        // Push, focus refresh and the short reconnect below keep the inbox live
        // when a proxy or network briefly interrupts the stream.
      } finally {
        if (reader) {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
          reader = null;
        }
        if (!cancelled) {
          reconnectAttempt += 1;
          const delay = Math.min(30_000, 1_000 * 2 ** Math.min(reconnectAttempt, 5));
          reconnectTimer = setTimeout(() => void connect(), delay);
        }
      }
    };

    void connect();
    return () => {
      cancelled = true;
      abortController?.abort();
      // The transport stops forwarding this signal after headers arrive.
      void reader?.cancel().catch(() => undefined);
      if (reconnectTimer) clearTimeout(reconnectTimer);
    };
  }, [user, userId]);

  useLayoutEffect(() => {
    const node = messageListRef.current;
    if (!node) return;
    if (prependPosition.current) {
      node.scrollTop = prependPosition.current.top + node.scrollHeight - prependPosition.current.height;
      prependPosition.current = null;
    } else if (atBottomRef.current) node.scrollTop = node.scrollHeight;
    scrollMetrics.current = { top: node.scrollTop, height: node.scrollHeight };
  }, [activeConversationId, messages]);

  useEffect(() => {
    const node = messageListRef.current;
    const bottom = bottomRef.current;
    if (!node || !bottom) return;
    const resize = new ResizeObserver(() => {
      if (atBottomRef.current && !scrollingToBottomRef.current) node.scrollTop = node.scrollHeight;
      scrollMetrics.current = { top: node.scrollTop, height: node.scrollHeight };
    });
    resize.observe(node);
    for (const child of Array.from(node.children)) resize.observe(child);
    const mutations = typeof MutationObserver !== "undefined"
      ? new MutationObserver((records) => {
          for (const record of records) {
            for (const removed of Array.from(record.removedNodes)) {
              if (removed instanceof Element) resize.unobserve(removed);
            }
            for (const added of Array.from(record.addedNodes)) {
              if (added instanceof Element) resize.observe(added);
            }
          }
        })
      : null;
    mutations?.observe(node, { childList: true });
    const observer = new IntersectionObserver(([entry]) => {
      visibleBottom.current = Boolean(entry?.isIntersecting);
      if (entry?.isIntersecting) setReadRevision((value) => value + 1);
    // Safari rounds scrollTop to pixels while these bounds remain fractional.
    // The 8px scroll-distance guard below owns the exact read boundary.
    }, { threshold: 0 });
    observer.observe(bottom);
    return () => {
      mutations?.disconnect();
      resize.disconnect();
      observer.disconnect();
    };
  }, [hasRouteSelection, routeSelection, loadingThread]);

  useEffect(() => {
    const markRead = async () => {
      const last = messages.at(-1);
      const node = messageListRef.current;
      if (!isCurrentRead || messageSearchQuery.trim() || !user || !userId || !activeConversationId || !last || loadingThread || reading.current || readThrough.current === last.id
        || !foreground() || !document.hasFocus() || !atBottomRef.current || !visibleBottom.current || !bottomIsUncovered() || !node || chatReadIsBlocked(node) || node.scrollHeight - node.scrollTop - node.clientHeight > 8) return;
      const generation = selectionGeneration.current;
      reading.current = true;
      try {
        const idToken = await user.getIdToken();
        if ((generation !== selectionGeneration.current || ownerRef.current !== userId || selectionRef.current !== routeSelection) || messageSearchRef.current.trim() || !foreground() || !document.hasFocus()
            || !atBottomRef.current || !visibleBottom.current || !bottomIsUncovered() || !messageListRef.current
            || chatReadIsBlocked(messageListRef.current)
            || messageListRef.current.scrollHeight - messageListRef.current.scrollTop - messageListRef.current.clientHeight > 8) return;
        await DirectMessagesService.markConversationRead({ idToken, ownerUserId: userId, conversationId: activeConversationId, throughMessageId: last.id, throughCreatedAt: last.createdAt });
        if ((generation !== selectionGeneration.current || ownerRef.current !== userId || selectionRef.current !== routeSelection)) return;
        readThrough.current = last.id;
        if (inboxFilter === "unread" && messagesRef.current.at(-1)?.id === last.id
            && filteredItems.some(item => item.id === activeConversationId && item.latestMessage?.id === last.id)) {
          forgetFilteredInbox(activeConversationId);
        }
        setInbox((current) => current?.ownerId === userId ? { ...current, items: current.items.map((conversation) => conversation.id === activeConversationId && messagesRef.current.at(-1)?.id === last.id ? { ...conversation, unreadCount: 0 } : conversation) } : current);
        setThread((current) => current.conversation?.id === activeConversationId && messagesRef.current.at(-1)?.id === last.id
          ? { ...current, conversation: { ...current.conversation, unreadCount: 0 } } : current);
        dispatchDirectMessagesUpdated({ userId, conversationId: activeConversationId, messageId: null, source: "read" });
        cacheSession.current = DirectMessagesResourceService.beginRequest(userId);
      } catch { /* Retain unread state so the next foreground/read event can retry. */ }
      finally {
        if ((generation === selectionGeneration.current && ownerRef.current === userId && selectionRef.current === routeSelection)) {
          reading.current = false;
          if (readThrough.current === last.id && messagesRef.current.at(-1)?.id !== last.id) setReadRevision((value) => value + 1);
        }
      }
    };
    void markRead();
    const removeLifecycle = appInteractionCoordinator.subscribeLifecycle(() => void markRead());
    const removeLayers = subscribeChatLayerChanges(() => void markRead());
    const onFocus = () => void markRead();
    window.addEventListener("focus", onFocus); document.addEventListener("visibilitychange", onFocus);
    return () => { removeLifecycle(); removeLayers(); window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onFocus); };
  }, [isCurrentRead, routeSelection, activeConversationId, loadingThread, messages, readRevision, thread.conversation?.unreadCount, user, userId, blockingLayer, messageSearchQuery, bottomIsUncovered, selectionGeneration, inboxFilter, filteredItems, forgetFilteredInbox]);

  const acknowledging = useRef<Set<string>>(new Set());
  const mountedDeliveryRef = useRef(true);
  useEffect(() => {
    mountedDeliveryRef.current = true;
    return () => {
      mountedDeliveryRef.current = false;
    };
  }, []);
  useEffect(() => {
    acknowledging.current.clear();
  }, [userId]);

  useEffect(() => {
    if (!user || !userId) return;
    // An inbox preview contains the received body too. A push hint alone never
    // reaches this effect and never establishes delivery.
    const received = [...inboxItems.flatMap(item => item.latestMessage ? [item.latestMessage] : []),
      ...(isFilteredInbox ? filteredItems.flatMap(item => item.latestMessage ? [item.latestMessage] : []) : []),
      ...(!loadingThread && activeConversationId ? messages : [])];
    const batches = new Map<string, Set<string>>();
    for (const message of received) {
      if (
        message.senderIsViewer ||
        message.deliveredAt ||
        message.readAt ||
        message.deletedForEveryoneAt ||
        acknowledged.current.has(message.id) ||
        acknowledging.current.has(message.id)
      ) continue;
      const batch = batches.get(message.conversationId) ?? new Set<string>();
      if (batch.size < 100) batch.add(message.id);
      batches.set(message.conversationId, batch);
    }
    if (!batches.size) return;
    const owner = userId;
    const current = () => mountedDeliveryRef.current && ownerRef.current === owner;
    const queuedIds: string[] = [];
    for (const batch of batches.values()) {
      for (const id of batch) {
        acknowledging.current.add(id);
        queuedIds.push(id);
      }
    }
    void (async () => {
      let anySucceeded = false;
      try {
        const idToken = await user.getIdToken();
        if (!current()) return;
        for (const [conversationId, batch] of batches) {
          if (!current()) return;
          const messageIds = [...batch];
          try {
            await DirectMessagesService.acknowledgeDelivery({ idToken, conversationId, messageIds, isEffectCurrent: current });
            if (!current()) return;
            messageIds.forEach(id => acknowledged.current.add(id));
            anySucceeded = true;
          } catch {
            // Isolate failures per conversation so one stale batch never blocks
            // delivery receipts for other conversations.
          } finally {
            messageIds.forEach(id => acknowledging.current.delete(id));
          }
        }
        if (anySucceeded && current()) {
          setDeliveryRevision(value => value + 1);
        }
      } catch {
        queuedIds.forEach(id => acknowledging.current.delete(id));
      }
    })();
  }, [activeConversationId, loadingThread, messages, inboxItems, isFilteredInbox, filteredItems, user, userId, deliveryRevision, selectionGeneration]);

  const selectedInboxItem = !threadError ? inboxItems.find((item) => requestedConversationId
    ? item.id === requestedConversationId : requestedPersonRef && item.peerPersonRef === requestedPersonRef) : undefined;
  const selectedLabel = displayThread.peerDisplayName || displayThread.conversation?.peerDisplayName || selectedInboxItem?.peerDisplayName || "Conversation";
  const currentSendAttempt = sendAttempts.current.get(draftScope);
  const pendingOutgoing = currentSendAttempt && (sending || currentSendAttempt.unconfirmed) ? currentSendAttempt : null;
  useLayoutEffect(() => {
    if (sending && lane === "people") bottomRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [sending, lane]);
  const peerPhotoUrl = displayThread.peerPhotoUrl || selectedInboxItem?.peerPhotoUrl || null;
  const peerProfileHref = thread.peerPersonRef
    ? buildPersonProfileRoute(thread.peerPersonRef, { from: ROUTES.ONE_MESSAGES })
    : null;
  const admittedMessages = useMemo(() => (isCurrentRead ? messages : []), [isCurrentRead, messages]);
  const pinnedMessage = bookmarks.pinnedMessageId
    ? admittedMessages.find(
        (message) =>
          message.id === bookmarks.pinnedMessageId && !message.deletedForEveryoneAt,
      ) ?? null
    : null;
  const normalizedMessageSearch = messageSearchOpen && isCurrentRead ? messageSearchQuery.trim() : "";
  // A latest-message inbox snapshot is not a transcript. Keep warm history,
  // but wait for the authoritative first page on a cold entry.
  const displayMessages = isCurrentRead || hasPresentation ? messages : [];
  const coldHistoryPending = pendingSelection && !presentedFromCache && displayMessages.length === 0;
  // Search navigates the transcript rather than removing the surrounding context.
  // Live human text and already-authorized visible request copy are searchable;
  // opaque share envelopes themselves remain unsearchable.
  const sharedCardSearchTextRef = useRef<Map<string, string>>(new Map());
  const [sharedCardSearchVersion, setSharedCardSearchVersion] = useState(0);
  const registerSharedCardSearchText = useCallback((messageId: string, text: string | null) => {
    const normalized = text?.trim() || null;
    const current = sharedCardSearchTextRef.current.get(messageId) ?? null;
    if (current === normalized) return;
    if (normalized === null) sharedCardSearchTextRef.current.delete(messageId);
    else sharedCardSearchTextRef.current.set(messageId, normalized);
    setSharedCardSearchVersion((version) => version + 1);
  }, []);
  useEffect(() => {
    if (sharedCardSearchTextRef.current.size === 0) return;
    sharedCardSearchTextRef.current.clear();
    setSharedCardSearchVersion((version) => version + 1);
  }, [ownerId, selectedRouteKey]);

  // The refresh can bring the sent message before its own answer does. Then that copy is the row.
  const arrivedCopy = pendingOutgoing ? displayMessages.find((message) => message.senderIsViewer &&
    !pendingOutgoing.knownIds.has(message.id) && message.content === pendingOutgoing.content &&
    Boolean(message.attachment) === Boolean(pendingOutgoing.attachment)) : undefined;
  const visibleMessages: DirectMessage[] = pendingOutgoing && !arrivedCopy
    ? [...displayMessages, outgoingMessage(pendingOutgoing, displayThread.conversation?.id ?? "")] : displayMessages;
  const sentRow = (message: DirectMessage) => pendingOutgoing && (message === arrivedCopy || message.id === pendingOutgoing.id)
    ? { key: pendingOutgoing.id, file: pendingOutgoing.attachment } : sentRows.current.get(message.id);
  const messageRowKeys = visibleMessages.map((message) => sentRow(message)?.key ?? message.id);
  useNewMessageEntrance(messageListRef, `${userId ?? ""}:${displayThread.peerPersonRef ?? displayThread.conversation?.id ?? ""}`,
    messageRowKeys, lane === "people" && isCurrentRead && !pendingSelection);
  const messageSearchMatches = useMemo(
    () =>
      normalizedMessageSearch
        ? admittedMessages.filter(message => !message.deletedForEveryoneAt &&
          [
            directMessagePlainText(message.content),
            sharedCardSearchTextRef.current.get(message.id) ?? null,
            message.attachment?.name ?? null,
            message.requestPresentation?.question ?? null,
            message.replyTo && !message.replyTo.deletedForEveryoneAt
              ? directMessagePlainText(message.replyTo.content) : null,
          ]
            .some(text => text !== null && messageSearchHasMatch(text, normalizedMessageSearch)))
        : [],
    // sharedCardSearchVersion invalidates memo when mounted request cards resolve text.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [admittedMessages, normalizedMessageSearch, sharedCardSearchVersion],
  );
  const messageSearchIndex = Math.max(0, messageSearchMatches.findIndex(message => message.id === messageSearchTarget));
  const activeSearchMessageId = messageSearchMatches[messageSearchIndex]?.id ?? null;
  const messageSearchSummary = normalizedMessageSearch
    ? messageSearchMatches.length ? `${messageSearchIndex + 1} of ${messageSearchMatches.length} · loaded messages` : "No matches in loaded messages"
    : "";
  const moveMessageSearch = (direction: number) => {
    if (!messageSearchMatches.length) return;
    const index = (messageSearchIndex + direction + messageSearchMatches.length) % messageSearchMatches.length;
    setMessageSearchTarget(messageSearchMatches[index]!.id);
  };
  useLayoutEffect(() => {
    const list = messageListRef.current;
    const target = activeSearchMessageId && list?.querySelector<HTMLElement>(`[data-chat-message="${CSS.escape(activeSearchMessageId)}"]`);
    if (!list || !target) return;
    setMessageSearchTarget(activeSearchMessageId);
    atBottomRef.current = false; setAtBottom(false);
    const top = list.scrollTop + target.getBoundingClientRect().top - list.getBoundingClientRect().top - (list.clientHeight - target.offsetHeight) / 2;
    // Do not focus the bubble: people must be able to keep typing their query.
    list.scrollTo({ top, behavior: "auto" });
  }, [activeSearchMessageId, normalizedMessageSearch]);
  const nativeTest = {
    routeId: "/one/messages",
    marker: "native-route-direct-messages",
    authState: authLoading ? "pending" : user ? "authenticated" : "anonymous",
    dataState: authLoading ? "loading" : !user ? "unavailable-valid"
      : !hasRouteSelection ? isFilteredInbox ? listError ? "error" : listLoading ? "loading" : listItems.length ? "loaded" : "empty-valid"
      : !isCurrentInbox ? "loading" : inboxError ? "error" : loadingInbox ? "loading" : inboxItems.length ? "loaded" : "empty-valid"
      : threadError ? "error" : !isCurrentRead || loadingThread ? "loading"
      : admittedMessages.length ? "loaded" : "empty-valid",
    errorCode: !hasRouteSelection && (isFilteredInbox ? listError : isCurrentInbox && inboxError) ? "direct_messages_read"
      : threadError ? "direct_messages_read" : null,
  } as const;
  const galleryGeneration = operationGeneration.current;
  const galleryEpoch = snapshotVaultSessionEpoch();
  const galleryPrincipal = snapshotValidatedAuthSessionOwner();
  const galleryVisitCurrent = () => Boolean(userId && galleryPrincipal && galleryPrincipal.userId === userId
    && ownerRef.current === userId && isValidatedAuthSessionOwnerCurrent(galleryPrincipal)
    && isVaultSessionEpochCurrent(galleryEpoch) && operationGeneration.current === galleryGeneration
    && readAdmission.current.ownerId === userId && readAdmission.current.scope === readScope
    && readAdmission.current.admitted && !readAdmission.current.resolvingSelection && readAdmission.current.lane === "people");
  const normalizedInboxSearch = inboxSearch.trim().toLocaleLowerCase();
  const connectedSearch = useConnectedPeopleSearch({ user, userId, query: normalizedInboxSearch, enabled: lane === "people" && !newChatOpen && inboxFilter === "all" });
  const nextInboxCursor = storedInbox?.ownerId === userId ? storedInbox.nextCursor : null;
  const listNextCursor = isFilteredInbox ? filterNextCursor : nextInboxCursor;
  const needsFullInboxForNewChat = newChatOpen && newChatQuery.trim().length === 0;
  useEffect(() => {
    if (
      lane === "people" &&
      ((inboxFilter === "all" && normalizedInboxSearch) || needsFullInboxForNewChat) &&
      nextInboxCursor &&
      !loadingInbox &&
      !refreshingInbox &&
      !loadingInboxPage &&
      !inboxPageError
    ) {
      void loadInboxPage();
    }
  }, [lane, inboxFilter, normalizedInboxSearch, needsFullInboxForNewChat, nextInboxCursor, loadingInbox, refreshingInbox, loadingInboxPage, inboxPageError, loadInboxPage]);
  useEffect(() => {
    if (isFilteredInbox && normalizedInboxSearch && filterNextCursor && !filterPending && !filterError) void loadMoreFilteredInbox();
  }, [isFilteredInbox, normalizedInboxSearch, filterNextCursor, filterPending, filterError, loadMoreFilteredInbox]);
  const organizedInbox = useMemo(
    () =>
      partitionAndSortInboxConversations(inboxItems, {
        showArchived: showArchivedChats,
        searching: Boolean(normalizedInboxSearch),
      }),
    [inboxItems, normalizedInboxSearch, showArchivedChats],
  );
  const archivedChatCount = organizedInbox.archivedCount;
  const activeInboxSource = isFilteredInbox ? listItems : organizedInbox.visible;
  const [remoteInboxSearchMatches, setRemoteInboxSearchMatches] = useState<{
    ownerId: string;
    query: string;
    conversationIds: Set<string>;
  } | null>(null);
  useEffect(() => {
    if (!normalizedInboxSearch || lane !== "people" || !user || !userId || typeof DirectMessagesService.searchConversations !== "function") {
      setRemoteInboxSearchMatches(null);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const idToken = await user.getIdToken();
          if (cancelled || ownerRef.current !== userId) return;
          const result = await DirectMessagesService.searchConversations({
            idToken,
            query: normalizedInboxSearch,
            signal: controller.signal,
            isCurrent: () => !cancelled && ownerRef.current === userId,
          });
          if (cancelled || ownerRef.current !== userId) return;
          setRemoteInboxSearchMatches({
            ownerId: userId,
            query: normalizedInboxSearch,
            conversationIds: new Set(result.conversationIds),
          });
        } catch {
          // Keep instant local matches if remote content search fails or aborts.
        }
      })();
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [lane, normalizedInboxSearch, user, userId]);

  const localContentMatchedConversationIds = useMemo(() => {
    if (!normalizedInboxSearch) return null;
    const matched = new Set<string>();
    const matchesMessage = (message: DirectMessage, includeCardText: boolean) => {
      if (message.deletedForEveryoneAt) return false;
      const plain = directMessagePlainText(message.content);
      if (plain !== null && plain.toLocaleLowerCase().includes(normalizedInboxSearch)) return true;
      if (includeCardText) {
        const cardText = sharedCardSearchTextRef.current.get(message.id);
        if (cardText && cardText.toLocaleLowerCase().includes(normalizedInboxSearch)) return true;
      }
      return false;
    };
    if (activeConversationId && admittedMessages.some((msg) => matchesMessage(msg, true))) {
      matched.add(activeConversationId);
    }
    if (userId) {
      for (const snapshot of DirectMessagesResourceService.readAllThreads(userId)) {
        const convId = snapshot.thread.conversation?.id;
        if (convId && !matched.has(convId) && snapshot.messages.some((msg) => matchesMessage(msg, false))) {
          matched.add(convId);
        }
      }
    }
    return matched;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeConversationId, admittedMessages, normalizedInboxSearch, userId, sharedCardSearchVersion]);

  const remoteMatchedIds =
    remoteInboxSearchMatches &&
    remoteInboxSearchMatches.ownerId === userId &&
    remoteInboxSearchMatches.query === normalizedInboxSearch
      ? remoteInboxSearchMatches.conversationIds
      : null;

  const visibleConversations = normalizedInboxSearch
    ? activeInboxSource.filter((conversation) =>
        [conversationLabel(conversation), conversationPreview(conversation), conversation.latestMessage && !conversation.latestMessage.deletedForEveryoneAt ? walletMessagePreview(conversation.latestMessage.content) : ""]
          .join(" ")
          .toLocaleLowerCase()
          .includes(normalizedInboxSearch)
        || Boolean(localContentMatchedConversationIds?.has(conversation.id))
        || Boolean(remoteMatchedIds?.has(conversation.id)),
      )
    : activeInboxSource;

  const filteredItemsRef = useRef(filteredItems);
  filteredItemsRef.current = filteredItems;
  const activeInboxConversation = useMemo(
    () =>
      activeConversationId
        ? inboxItems.find((item) => item.id === activeConversationId) ??
          filteredItems.find((item) => item.id === activeConversationId) ??
          null
        : null,
    [activeConversationId, inboxItems, filteredItems],
  );
  const prefCallerTokenRef = useRef<object>({});
  useEffect(() => {
    const callerToken = {};
    prefCallerTokenRef.current = callerToken;
    return () => {
      clearChatPreferenceCallerPending(ownerRef.current, callerToken);
    };
  }, []);

  const activeThreadConversation = useMemo(() => {
    if (!thread.conversation) return null;
    const base = !activeInboxConversation
      ? thread.conversation
      : {
          ...thread.conversation,
          muted: typeof activeInboxConversation.muted === "boolean"
            ? activeInboxConversation.muted
            : thread.conversation.muted,
          favorite: typeof activeInboxConversation.favorite === "boolean"
            ? activeInboxConversation.favorite
            : thread.conversation.favorite,
          pinnedAt: activeInboxConversation.pinnedAt !== undefined
            ? activeInboxConversation.pinnedAt
            : thread.conversation.pinnedAt,
          archivedAt: activeInboxConversation.archivedAt !== undefined
            ? activeInboxConversation.archivedAt
            : thread.conversation.archivedAt,
        };
    return overlayPendingChatPreference(
      userId,
      reconcileThreadConversationRead(userId, snapshotChatPreferenceReadSeq(userId), base),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thread.conversation, activeInboxConversation, userId, preferenceVersion]);

  const contactInfoMedia = useMemo(
    () => (contactInfoPresent ? extractThreadMediaLinksDocs(admittedMessages) : EMPTY_MEDIA_LINKS_DOCS),
    [contactInfoPresent, admittedMessages],
  );
  const contactInfoCards = useMemo(
    () => admittedMessages.filter((msg) => !msg.deletedForEveryoneAt && directMessagePlainText(msg.content) === null),
    [admittedMessages],
  );
  const contactInfoStarred = useMemo(
    () => admittedMessages.filter((msg) => !msg.deletedForEveryoneAt && starredMessageSet.has(msg.id)),
    [admittedMessages, starredMessageSet],
  );
  const contactInfoResetKey = `${activeConversationId ?? ""}:${contactInfoOpenSession}:${contactInfoSubView}`;
  const contactInfoMediaList = useLongList(contactInfoMedia.media.length, `${contactInfoResetKey}:media`);
  const contactInfoDocsList = useLongList(contactInfoMedia.docs.length, `${contactInfoResetKey}:docs`);
  const contactInfoLinksList = useLongList(contactInfoMedia.links.length, `${contactInfoResetKey}:links`);
  const contactInfoCardsList = useLongList(contactInfoCards.length, `${contactInfoResetKey}:cards`);
  const contactInfoStarredList = useLongList(contactInfoStarred.length, `${contactInfoResetKey}:starred`);

  const hydratedContactPrefsRef = useRef<string | null>(null);
  useEffect(() => {
    if (!contactInfoOpen || !activeConversationId || !user || !userId) {
      if (!contactInfoOpen) hydratedContactPrefsRef.current = null;
      return;
    }
    const hydrateKey = `${userId}:${activeConversationId}`;
    if (hydratedContactPrefsRef.current === hydrateKey) return;
    const knownConversation =
      confirmedInboxRef.current.find((item) => item.id === activeConversationId) ??
      (currentThread.current.conversation?.id === activeConversationId ? currentThread.current.conversation : null);
    const inInbox = confirmedInboxRef.current.some((item) => item.id === activeConversationId);
    const needsMuted = typeof knownConversation?.muted !== "boolean";
    const needsFavorite = typeof knownConversation?.favorite !== "boolean";
    const needsPinnedAt = knownConversation?.pinnedAt === undefined;
    const needsArchivedAt = knownConversation?.archivedAt === undefined;
    if (inInbox && !needsMuted && !needsFavorite && !needsPinnedAt && !needsArchivedAt) {
      hydratedContactPrefsRef.current = hydrateKey;
      return;
    }
    hydratedContactPrefsRef.current = hydrateKey;
    const ownerSnapshot = userId;
    const conversationId = activeConversationId;
    const controller = new AbortController();
    const readSeq = snapshotChatPreferenceReadSeq(ownerSnapshot);
    let active = true;
    const isCallerActive = () =>
      active && mountedDeliveryRef.current && ownerRef.current === ownerSnapshot;
    void enqueueChatPreferenceTask({
      ownerId: ownerSnapshot,
      conversationId,
      isCallerActive,
      run: async ({ isCurrent }) => {
        const idToken = await user.getIdToken();
        if (!isCurrent()) return;
        const prefs = await DirectMessagePreferencesService.get({
          idToken,
          conversationId,
          signal: controller.signal,
          isCurrent,
        });
        if (!isCurrent()) return;
        const reconciled = reconcileChatPreferenceRead(ownerSnapshot, readSeq, {
          id: conversationId,
          muted: prefs.muted,
          ...(prefs.favorite !== undefined ? { favorite: prefs.favorite } : {}),
          ...(prefs.pinnedAt !== undefined ? { pinnedAt: prefs.pinnedAt } : {}),
          ...(prefs.archivedAt !== undefined ? { archivedAt: prefs.archivedAt } : {}),
        });
        const known =
          confirmedInboxRef.current.find((item) => item.id === conversationId) ?? null;
        const patch: {
          muted?: boolean;
          favorite?: boolean;
          pinnedAt?: string | null;
          archivedAt?: string | null;
        } = {};
        // For threads already present in the authoritative inbox list, only fill
        // missing fields so a lagging secondary GET never clobbers the row.
        // For threads outside confirmedInboxRef, apply all returned fields so
        // explicit null/false clears from another device always take effect.
        if (typeof reconciled.muted === "boolean" && (!known || typeof known.muted !== "boolean")) {
          patch.muted = reconciled.muted;
        }
        if (typeof reconciled.favorite === "boolean" && (!known || typeof known.favorite !== "boolean")) {
          patch.favorite = reconciled.favorite;
        }
        if (reconciled.pinnedAt !== undefined && (!known || known.pinnedAt === undefined)) {
          patch.pinnedAt = reconciled.pinnedAt;
        }
        if (reconciled.archivedAt !== undefined && (!known || known.archivedAt === undefined)) {
          patch.archivedAt = reconciled.archivedAt;
        }
        if (
          patch.muted !== undefined ||
          patch.favorite !== undefined ||
          patch.pinnedAt !== undefined ||
          patch.archivedAt !== undefined
        ) {
          syncConfirmedChatPreferencesFromRead(ownerSnapshot, readSeq, {
            id: conversationId,
            ...patch,
          });
          setInbox((current) =>
            current && current.ownerId === ownerSnapshot
              ? {
                  ...current,
                  items: current.items.map((item) =>
                    item.id === conversationId ? { ...item, ...patch } : item,
                  ),
                }
              : current,
          );
          filteredInboxControlsRef.current.applyConfirmedPreference(conversationId, patch);
          setThread((current) =>
            current.conversation?.id === conversationId
              ? { ...current, conversation: { ...current.conversation, ...patch } }
              : current,
          );
        }
      },
      onError: () => {
        if (hydratedContactPrefsRef.current === hydrateKey) {
          hydratedContactPrefsRef.current = null;
        }
      },
    });
    return () => {
      active = false;
      controller.abort();
      if (hydratedContactPrefsRef.current === hydrateKey) {
        hydratedContactPrefsRef.current = null;
      }
    };
  }, [contactInfoOpen, activeConversationId, user, userId]);

  const filteredInboxControlsRef = useRef({
    applyConfirmedPreference: applyConfirmedFilteredPreference,
    refresh: refreshFilteredInbox,
    isFiltered: isFilteredInbox,
    filter: inboxFilter,
    invalidateFilter: invalidateFilteredInbox,
  });
  filteredInboxControlsRef.current = {
    applyConfirmedPreference: applyConfirmedFilteredPreference,
    refresh: refreshFilteredInbox,
    isFiltered: isFilteredInbox,
    filter: inboxFilter,
    invalidateFilter: invalidateFilteredInbox,
  };

  const updateChatPreference = useCallback(
    (
      conversation: DirectMessageConversation,
      change: { pinned?: boolean; archived?: boolean; muted?: boolean; favorite?: boolean },
    ) => {
      if (!user || !userId || ownerRef.current !== userId) return Promise.resolve();
      const ownerSnapshot = userId;
      const conversationId = conversation.id;
      const isPinnedChange = typeof change.pinned === "boolean";
      const isArchivedChange = typeof change.archived === "boolean";
      const isMutedChange = typeof change.muted === "boolean";
      const isFavoriteChange = typeof change.favorite === "boolean";
      if (!isPinnedChange && !isArchivedChange && !isMutedChange && !isFavoriteChange) {
        return Promise.resolve();
      }
      const optimisticNow = new Date().toISOString();
      const optimisticPatch = {
        ...(isPinnedChange ? { pinnedAt: change.pinned ? optimisticNow : null } : {}),
        ...(isArchivedChange ? { archivedAt: change.archived ? optimisticNow : null } : {}),
        ...(isMutedChange ? { muted: Boolean(change.muted) } : {}),
        ...(isFavoriteChange ? { favorite: Boolean(change.favorite) } : {}),
      };
      const applyConfirmedPatch = (patch: {
        pinnedAt?: string | null;
        archivedAt?: string | null;
        muted?: boolean;
        favorite?: boolean;
      }) => {
        if (
          patch.pinnedAt === undefined &&
          patch.archivedAt === undefined &&
          patch.muted === undefined &&
          patch.favorite === undefined
        ) {
          return;
        }
        setInbox((current) => {
          if (!current || current.ownerId !== ownerSnapshot) return current;
          let items = current.items;
          if (patch.pinnedAt !== undefined || patch.archivedAt !== undefined) {
            items = applyConversationPreferenceUpdate(items, conversationId, {
              ...(patch.pinnedAt !== undefined ? { pinnedAt: patch.pinnedAt } : {}),
              ...(patch.archivedAt !== undefined ? { archivedAt: patch.archivedAt } : {}),
            });
          }
          if (patch.muted !== undefined || patch.favorite !== undefined) {
            items = items.map((item) =>
              item.id === conversationId
                ? {
                    ...item,
                    ...(patch.muted !== undefined ? { muted: patch.muted } : {}),
                    ...(patch.favorite !== undefined ? { favorite: patch.favorite } : {}),
                  }
                : item,
            );
          }
          return { ...current, items };
        });
        setThread((current) =>
          current.conversation?.id === conversationId
            ? { ...current, conversation: { ...current.conversation, ...patch } }
            : current,
        );
      };

      return enqueueChatPreferenceTask({
        ownerId: ownerSnapshot,
        conversationId,
        optimisticPatch,
        callerToken: prefCallerTokenRef.current,
        isCallerActive: () => mountedDeliveryRef.current && ownerRef.current === ownerSnapshot,
        run: async ({ isCurrent, commitConfirmed }) => {
          const idToken = await user.getIdToken();
          if (!isCurrent()) return;
          const savedPatch: {
            pinnedAt?: string | null;
            archivedAt?: string | null;
            muted?: boolean;
            favorite?: boolean;
          } = {};
          if (isPinnedChange || isArchivedChange) {
            const saved = await DirectMessagesService.updateConversationPreferences({
              idToken,
              conversationId,
              ...(isPinnedChange ? { pinned: change.pinned } : {}),
              ...(isArchivedChange ? { archived: change.archived } : {}),
            });
            if (!isCurrent()) return;
            if (isPinnedChange) savedPatch.pinnedAt = saved.pinnedAt;
            if (isArchivedChange) savedPatch.archivedAt = saved.archivedAt;
          }
          if (isMutedChange) {
            const saved = await DirectMessagePreferencesService.setMuted({
              idToken,
              conversationId,
              muted: Boolean(change.muted),
              isCurrent,
            });
            if (!isCurrent()) return;
            savedPatch.muted = typeof saved.muted === "boolean" ? saved.muted : Boolean(change.muted);
          }
          if (isFavoriteChange) {
            const saved = await DirectMessagePreferencesService.setFavorite({
              idToken,
              conversationId,
              favorite: Boolean(change.favorite),
              isCurrent,
            });
            if (!isCurrent()) return;
            savedPatch.favorite =
              typeof saved.favorite === "boolean" ? saved.favorite : Boolean(change.favorite);
          }
          commitConfirmed(savedPatch);
          applyConfirmedPatch(savedPatch);
          const latestFilter = filteredInboxControlsRef.current;
          latestFilter.applyConfirmedPreference(conversationId, savedPatch);
          if (isFavoriteChange) {
            latestFilter.invalidateFilter("favorites");
            if (!savedPatch.favorite && latestFilter.filter === "favorites") {
              filterBar.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus();
            }
          }
          if (latestFilter.isFiltered) {
            void latestFilter.refresh();
          }
          CacheSyncService.onDirectMessagesMutated(ownerSnapshot);
        },
        onError: (error) => {
          morphyToast.error(
            error instanceof Error ? error.message : "Could not update chat setting.",
          );
        },
      });
    },
    [user, userId],
  );
  const chatPeople = useMemo(
    () =>
      new Set(
        inboxItems
          .map((chat) => chat.peerPersonRef)
          .filter((ref): ref is string => Boolean(ref)),
      ),
    [inboxItems],
  );
  const connectedPeople = isFilteredInbox ? [] : connectedSearch.items.filter(person => !person.publicPersonRef || !chatPeople.has(person.publicPersonRef));
  const connectionEmails = new Map(connectedSearch.items.filter(person => person.publicPersonRef && person.email?.trim()).map(person => [person.publicPersonRef!, person.email!.trim()] as const));
  const inboxChoiceDetails = connectionChoiceDetails([
    ...visibleConversations.map(chat => ({ id: `chat:${chat.id}`, name: conversationLabel(chat), email: connectionEmails.get(chat.peerPersonRef ?? "") })),
    ...connectedPeople.map(person => ({ id: `person:${person.userId}`, name: person.displayName || "Connection", email: person.email })),
  ]);
  const hasNewChatQuery = newChatQuery.trim().length > 0;
  const newChatMembershipLoading =
    !hasNewChatQuery &&
    (loadingInbox || loadingInboxPage || (Boolean(nextInboxCursor) && !inboxPageError));
  const newChatMembershipError =
    !hasNewChatQuery && Boolean(nextInboxCursor) && inboxPageError;
  const visibleNewChatPeople = useMemo(
    () =>
      hasNewChatQuery
        ? newChatPeople
        : newChatMembershipLoading || newChatMembershipError
          ? []
          : newChatPeople.filter(
              (person) =>
                !person.publicPersonRef || !chatPeople.has(person.publicPersonRef),
            ),
    [chatPeople, hasNewChatQuery, newChatMembershipError, newChatMembershipLoading, newChatPeople],
  );
  const newChatChoiceDetails = connectionChoiceDetails(visibleNewChatPeople.map(person => ({
    id: person.userId, name: person.displayName || "Connection", email: person.email,
  })));

  const prefetchedConversations = useRef(new Set<string>());
  useEffect(() => {
    prefetchedConversations.current.clear();
  }, [userId]);

  const prefetchConversation = useCallback((conversation: DirectMessageConversation) => {
    if (!user || !userId || !ownerId || ownerRef.current !== userId) return;
    if (activeConversationId === conversation.id || requestedConversationId === conversation.id) return;
    const selectionKey = `conversation:${conversation.id}`;
    if (DirectMessagesResourceService.readThread(ownerId, selectionKey)) return;
    if (prefetchedConversations.current.has(conversation.id)) return;
    const ownerSnapshot = snapshotValidatedAuthSessionOwner();
    if (!ownerSnapshot || ownerSnapshot.userId !== userId) return;
    const epoch = snapshotVaultSessionEpoch();
    const session = DirectMessagesResourceService.beginRequest(ownerId);
    prefetchedConversations.current.add(conversation.id);
    void (async () => {
      try {
        const idToken = await user.getIdToken();
        if (!isValidatedAuthSessionOwnerCurrent(ownerSnapshot) || !isVaultSessionEpochCurrent(epoch)) return;
        const history = await DirectMessagesService.getConversationMessages({
          idToken,
          conversationId: conversation.id,
          limit: 60,
        });
        if (!isValidatedAuthSessionOwnerCurrent(ownerSnapshot) || !isVaultSessionEpochCurrent(epoch)) return;
        DirectMessagesResourceService.writeThread(
          ownerId,
          session,
          selectionKey,
          {
            ...threadFromConversation(conversation),
            canSend: false,
            nextBefore: history.nextBefore ?? null,
          },
          history.items,
        );
      } catch {
        // Warm prefetch is best-effort; ignore transient failures.
      } finally {
        prefetchedConversations.current.delete(conversation.id);
      }
    })();
  }, [user, userId, ownerId, activeConversationId, requestedConversationId]);

  const openConversation = (conversation: DirectMessageConversation) => {
    // Reopening the active route can be a router no-op. Refresh its exact
    // selection instead, preserving the last transcript until history settles.
    if (
      requestedConversationId === conversation.id ||
      activeConversationId === conversation.id ||
      (requestedPersonRef && requestedPersonRef === conversation.peerPersonRef)
    ) {
      void loadThread({ preserveMessages: isCurrentRead });
      return;
    }
    if (onSelect) onSelect({ kind: "conversation", ref: conversation.id });
    else void navigateDirectMessage(router, { conversationId: conversation.id });
  };

  const openConnectedPerson = (person: ConnectionSummaryEntry) => {
    if (!userId || ownerRef.current !== userId || !person.publicPersonRef) return;
    if (!DirectMessagesResourceService.readThread(userId, `person:${person.publicPersonRef}`)) {
      const session = DirectMessagesResourceService.beginRequest(userId);
      DirectMessagesResourceService.writeThread(userId, session, `person:${person.publicPersonRef}`, {
        ...EMPTY_THREAD, peerPersonRef: person.publicPersonRef,
        peerDisplayName: person.displayName ?? null, peerPhotoUrl: person.photoUrl ?? null,
      }, []);
    }
    setNewChatOpen(false);
    if (requestedPersonRef === person.publicPersonRef || displayThread.peerPersonRef === person.publicPersonRef) {
      void loadThread({ preserveMessages: isCurrentRead });
      return;
    }
    if (onSelect) onSelect({ kind: "person", ref: person.publicPersonRef });
    else void navigateDirectMessage(router, { personRef: person.publicPersonRef });
  };

  const backToConnections = () => {
    onClearSelection?.();
    replaceMessageHistory(null);
    writeLastMessagesSelection(userId, { lane: "people", token: null });
    router.replace(ROUTES.ONE_MESSAGES, { scroll: false });
  };

  const rememberedPeopleSelection = useRef<{ ownerId: string | null; selection: DirectMessageSelection | null }>({ ownerId: userId, selection: null });
  const chooseLane = useCallback((nextLane: "people" | "circles") => {
    if (nextLane === lane) return;
    if (nextLane === "circles") {
      rememberedPeopleSelection.current = { ownerId: userId, selection: selection ?? null };
      onClearSelection?.();
      replaceMessageHistory(null);
      writeLastMessagesSelection(userId, { lane: "circles", circleId: null });
    } else {
      const remembered = rememberedPeopleSelection.current.ownerId === userId ? rememberedPeopleSelection.current.selection : null;
      writeLastMessagesSelection(userId, { lane: "people", token: null });
      if (remembered) {
        if (onSelect) onSelect(remembered);
        else void navigateDirectMessage(router, remembered.kind === "person" ? { personRef: remembered.ref } : { conversationId: remembered.ref });
      }
    }
    setLane(nextLane);
  }, [lane, onClearSelection, onSelect, router, selection, userId]);

  useLaneSwipe(pageRef, { lane, onChange: chooseLane,
    enabled: !(lane === "people" ? hasRouteSelection || selectMode || sidebarStarredOpen || showArchivedChats : circleThreadOpen) });

  useBackLayer(ROUTES.ONE_MESSAGES, lane === "people" && sidebarStarredOpen ? 2 : 0, () => {
    setSidebarStarredOpen(false);
    return true;
  });
  useBackLayer(ROUTES.ONE_MESSAGES, lane === "people" && selectMode ? 2 : 0, () => {
    if (bulkActionBusy) return true;
    setSelectMode(false);
    setSelectedChatIds([]);
    setBulkDeleteConfirmOpen(false);
    return true;
  });
  useBackLayer(ROUTES.ONE_MESSAGES, lane === "people" && showArchivedChats && !selectMode && !sidebarStarredOpen ? 2 : 0, () => {
    setShowArchivedChats(false);
    return true;
  });
  useBackLayer(ROUTES.ONE_MESSAGES, lane === "people" && hasRouteSelection && messageSearchOpen ? 2 : 0, () => {
    setMessageSearchOpen(false);
    setMessageSearchQuery("");
    return true;
  });
  useBackLayer(ROUTES.ONE_MESSAGES, lane === "people" && hasRouteSelection && contactInfoOpen ? 2 : 0, () => {
    if (contactInfoSubView === "media") {
      setContactInfoSubView("main");
      return true;
    }
    setContactInfoOpen(false);
    return true;
  });
  useBackLayer(ROUTES.ONE_MESSAGES, lane === "people" && hasRouteSelection ? 1 : 0, () => {
    backToConnections();
    return true;
  });
  useBackLayer(ROUTES.ONE_MESSAGES, newChatOpen ? 3 : 0, () => {
    setNewChatOpen(false);
    return true;
  });
  const closeForward = useCallback(() => {
    setForwardRequest(request => request && !request.closing ? { ...request, closing: true } : request);
  }, []);
  useBackLayer(ROUTES.ONE_MESSAGES, forwardRequest && !forwardRequest.closing ? 3 : 0, () => {
    if (!forwardBusy.current) closeForward();
    return true;
  });

  const chooseAttachment = (file: File | undefined) => {
    if (!file || sendingSelections.current.has(draftScope) || sendAttempts.current.get(draftScope)?.unconfirmed) return;
    const allowed = [
      "image/jpeg", "image/png", "image/webp", "video/mp4", "video/webm", "audio/wav",
      "application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "text/plain",
    ];
    if (file.size > 5 * 1024 * 1024) {
      setAttachmentNoticeState(null);
      morphyToast.error("File exceeds the 5 MB limit. Choose a smaller file.");
      return;
    }
    if (!file.size) {
      setAttachmentNoticeState(null);
      morphyToast.error("This file is empty. Choose a file up to 5 MB.");
      return;
    }
    if (!allowed.includes(file.type)) {
      setAttachmentNoticeState(null);
      morphyToast.error("Unsupported file type.");
      return;
    }
    const previous = attachmentDrafts.current.get(draftScope);
    attachmentDrafts.current.set(draftScope, file);
    setAttachment(file);
    setComposerError(null);
    setAttachmentNoticeState(previous ? { scope: draftScope, message: "Replaced previous attachment. Only one attachment can be sent per message." } : null);
  };

  const attachmentPickerBusy = openingAttachmentPicker !== null && openingAttachmentPicker === attachmentPickerLease.current;
  const openAttachmentPicker = async (kind: "photo" | "video" | "document") => {
    if (!canCompose || recordingVoice || sendingSelections.current.has(draftScope) ||
        sendAttempts.current.get(draftScope)?.unconfirmed || attachmentPickerLease.current) return;
    const principal = snapshotValidatedAuthSessionOwner();
    if (!principal || principal.userId !== userId) return;
    const generation = operationGeneration.current;
    const lease = {};
    const current = () => attachmentPickerLease.current === lease && generation === operationGeneration.current &&
      ownerRef.current === userId && selectionRef.current === routeSelection &&
      readAdmission.current.admitted && readAdmission.current.lane === "people" &&
      currentThread.current.canSend && isValidatedAuthSessionOwnerCurrent(principal);
    attachmentPickerLease.current = lease;
    const input = kind === "photo" ? photoInputRef.current : kind === "video" ? videoInputRef.current : documentInputRef.current;
    try {
      const native = Capacitor.isNativePlatform();
      if (!native || kind !== "photo" && Capacitor.getPlatform() !== "ios") {
        // Keep browser activation synchronous. The keyed input belongs only to this visit.
        input?.click();
        return;
      }
      setOpeningAttachmentPicker(lease);
      const options = { reportUnreadableSelection: true };
      const files = kind === "photo" ? await captureNativePhotos(1, options) : await pickNativeIosFiles(1, options);
      if (!current()) return;
      if (files === null) throw new Error("Native file selection failed");
      const file = files[0];
      const selectedTypes = kind === "photo" ? ["image/jpeg", "image/png", "image/webp"]
        : kind === "video" ? ["video/mp4", "video/webm"]
        : ["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "text/plain"];
      if (file && !selectedTypes.includes(file.type)) {
        morphyToast.error(kind === "video" ? "Choose an MP4 or WebM video up to 5 MB."
          : kind === "photo" ? "Choose a JPEG, PNG, or WebP photo up to 5 MB."
          : "Choose a PDF, Word, or text file up to 5 MB.");
        return;
      }
      if (file) chooseAttachment(file);
    } catch (error) {
      if (current()) morphyToast.error(error instanceof NativeAttachmentReadError
        ? "Could not read the selected photo. Try choosing it again."
        : kind === "photo"
        ? "Could not open Photos. Check photo access in Settings and try again."
        : "Could not read the selected file. Try choosing it again from Files.");
    } finally {
      if (attachmentPickerLease.current === lease) {
        attachmentPickerLease.current = null;
        setOpeningAttachmentPicker(null);
      }
    }
  };

  const sendDraft = async (event?: FormEvent<HTMLFormElement>, recordedAttachment?: File) => {
    event?.preventDefault();
    if (!user || !userId || sending || !canCompose) return;
    const content = recordedAttachment ? "" : unconfirmedDraft ?? draft;
    if (content.length > DIRECT_MESSAGE_MAX_LENGTH) { setComposerError(MESSAGE_LIMIT_FEEDBACK); return; }
    const sendAttachment = recordedAttachment ?? attachment;
    if ((!content.trim() && !sendAttachment) || sendingSelections.current.has(draftScope)) return;
    if (recordedAttachment) {
      attachmentDrafts.current.set(draftScope, recordedAttachment);
      setAttachment(recordedAttachment);
    }
    const generation = selectionGeneration.current;
    const isCurrent = () => (generation === selectionGeneration.current && ownerRef.current === userId && selectionRef.current === routeSelection && persistedDraft.isCurrent());
    const reply = replyingTo;
    const replyId = hasUnconfirmedSend ? sendAttempts.current.get(draftScope)?.replyId : reply?.id;
    let attempt = sendAttempts.current.get(draftScope);
    if (!attempt || attempt.content !== content || attempt.replyId !== replyId || (attempt.attachment ?? null) !== sendAttachment) {
      attempt = { id: crypto.randomUUID(), content, replyId, reply, attachment: sendAttachment ?? undefined,
        createdAt: new Date().toISOString(), knownIds: new Set(messages.map((message) => message.id)) };
      sendAttempts.current.set(draftScope, attempt);
    }
    const recipientPersonRef = thread.peerPersonRef || requestedPersonRef;
    if (!recipientPersonRef) {
      morphyToast.error("This recipient is no longer available for messaging.");
      return;
    }
    setComposerError(null);
    setSending(true);
    const sendLease = {};
    sendingSelections.current.set(draftScope, sendLease);
    let retiredDraft: Awaited<ReturnType<typeof persistedDraft.retire>> = null;
    try {
      retiredDraft = await persistedDraft.retire();
      const idToken = await user.getIdToken();
      if (!isCurrent()) { persistedDraft.preserve(content, retiredDraft ?? undefined); return; }
      attempt.unconfirmed = true;
      const result = await DirectMessagesService.sendMessage({
        idToken,
        content,
        recipientPersonRef,
        replyToMessageId: replyId,
        clientMessageId: attempt.id,
        ...(attempt.attachment ? { attachment: attempt.attachment } : {}),
      });
      if (!isCurrent()) return;
      drafts.current.delete(draftScope); attachmentDrafts.current.delete(draftScope); sendAttempts.current.delete(draftScope);
      atBottomRef.current = true; setAtBottom(true);
      replyDrafts.current.delete(draftScope);
      setDraft(""); setAttachment(null); setAttachmentNoticeState(null); setUnconfirmedDraft(null);
      setReplyingTo(null);
      loadGeneration.current += 1;
      sentRows.current.set(result.message.id, { key: attempt.id, file: attempt.attachment });
      setMessages((current) => mergeMessages(current, [result.message]));
      setThread((current) =>
        threadFromConversation(result.conversation, {
          peerPersonRef: current.peerPersonRef ?? result.conversation.peerPersonRef,
          peerDisplayName:
            current.peerDisplayName ?? result.conversation.peerDisplayName,
          peerPhotoUrl: current.peerPhotoUrl ?? result.conversation.peerPhotoUrl,
          canSend: true,
          nextBefore: current.nextBefore,
        }),
      );
      setInbox((current) => {
        const items = current?.ownerId === userId ? current.items : [];
        const existing = items.find((conversation) => conversation.id === result.conversation.id);
        const withoutConversation = items.filter(
          (conversation) => conversation.id !== result.conversation.id,
        );
        const mergedConversation: DirectMessageConversation = {
          ...(existing ?? {}),
          ...result.conversation,
          pinnedAt: result.conversation.pinnedAt ?? existing?.pinnedAt ?? null,
          archivedAt: result.conversation.archivedAt ?? existing?.archivedAt ?? null,
          muted: result.conversation.muted ?? existing?.muted ?? false,
          favorite: result.conversation.favorite ?? existing?.favorite ?? false,
          latestMessage: result.conversation.latestMessage ?? result.message,
          lastMessageAt: result.conversation.lastMessageAt ?? result.message.createdAt,
        };
        return { ownerId: userId, items: [mergedConversation, ...withoutConversation],
          nextCursor: current?.ownerId === userId ? current.nextCursor : null };
      });
      dispatchDirectMessagesUpdated({
        userId,
        conversationId: result.conversation.id,
        messageId: result.message.id,
        source: "send",
      });
      cacheSession.current = DirectMessagesResourceService.beginRequest(userId);
      if (requestedConversationId === result.conversation.id) return;
      // Keep only this owner's accepted source and destination visible while
      // the encrypted route resolves; unrelated selections stay fenced.
      const href = await resolveDirectMessageHref({ conversationId: result.conversation.id }).catch(() => null);
      if (!href || !isCurrent()) return;
      const destinationScope = JSON.stringify([userId, `conversation:${result.conversation.id}`]);
      const handoffScopes = readScope ? [readScope, destinationScope] : [destinationScope];
      ++loadGeneration.current;
      loadedReadScopes.current = handoffScopes;
      setSettledReadScopes(handoffScopes);
      router.replace(href, { scroll: false });
    } catch (error) {
      const preflightRefusal =
        !attempt.unconfirmed ||
        (error instanceof DirectMessagesServiceRequestError && error.preflight);
      const definiteRefusal =
        preflightRefusal ||
        (error instanceof DirectMessagesServiceRequestError &&
          [400, 401, 403, 404, 409, 413, 422, 429].includes(error.status));
      if (error instanceof MessageDraftSessionExpiredError && generation === selectionGeneration.current
          && ownerRef.current === userId && selectionRef.current === routeSelection) {
        setComposerError(error.message); return;
      }
      if (!isCurrent()) {
        if (preflightRefusal && sendAttempts.current.get(draftScope) === attempt) {
          sendAttempts.current.delete(draftScope);
        }
        if (!definiteRefusal || preflightRefusal) {
          persistedDraft.preserve(content, retiredDraft ?? undefined);
        }
        return;
      }
      if (definiteRefusal && sendAttempts.current.get(draftScope) === attempt) sendAttempts.current.delete(draftScope);
      if (definiteRefusal) persistedDraft.update(content);
      else persistedDraft.preserve(content, retiredDraft ?? undefined);
      setUnconfirmedDraft(definiteRefusal ? null : content);
      setDraft(content);
      setComposerError(
        error instanceof DirectMessagesServiceRequestError && error.preflight && error.message.trim()
          ? error.message
          : reply
            ? "Couldn’t send this reply. Your message is ready to try again."
            : "Couldn’t send this message. Your draft is ready to try again.",
      );
      if (!preflightRefusal) {
        // A 403/409 is authoritative: redraw the thread as read-only instead of
        // leaving a stale connected composer visible.
        void loadThread({ preserveMessages: true });
      }
    } finally {
      if (sendingSelections.current.get(draftScope) === sendLease) {
        sendingSelections.current.delete(draftScope);
        if (selectionRef.current === routeSelection && ownerRef.current === userId) setSending(false);
      }
    }
  };

  /** Open review for a fresh operation without replaying the previous grant. */
  const terminalCardReview = (message: DirectMessage) => {
    const principal = snapshotValidatedAuthSessionOwner();
    const epoch = snapshotVaultSessionEpoch();
    const generation = operationGeneration.current;
    const opening = cardActionScope.current;
    return (mode: "question" | "location") => {
      const current = cardActionScope.current;
      if (!opening.enabled || !current.enabled || !opening.peer || current.peer !== opening.peer ||
        current.token !== opening.token || !principal || principal.userId !== userId ||
        !isValidatedAuthSessionOwnerCurrent(principal) || !isVaultSessionEpochCurrent(epoch) ||
        !sharedSendVisit.active || operationGeneration.current !== generation ||
        selectionRef.current !== routeSelection || ownerRef.current !== userId ||
        readAdmission.current.ownerId !== userId || !readAdmission.current.admitted ||
        readAdmission.current.resolvingSelection || readAdmission.current.lane !== "people" ||
        !currentThread.current.canSend || !messagesRef.current.some(item =>
          item.id === message.id && item.conversationId === message.conversationId &&
          item.content === message.content && item.senderIsViewer && !item.deletedForEveryoneAt)) return;
      // Review a fresh request. Opening this dialog never replays the old grant.
      setShareDialogMode(mode);
    };
  };

  /** Send a hussh-native opaque share/request card with client idempotency. */
  const sendOpaqueShareMessage = async (
    opaqueContent: string,
    clientMessageId: string,
    requestPresentation?: DirectMessageAnswerRequestPresentation,
  ) => {
    const recipientPersonRef = thread.peerPersonRef ?? requestedPersonRef;
    if (!user || !userId || !recipientPersonRef || !canCompose) {
      throw new Error("Open a connected conversation to send this request.");
    }
    const generation = selectionGeneration.current;
    const assertCurrentSelection = () => {
      if (!sharedSendVisit.active || generation !== selectionGeneration.current || ownerRef.current !== userId ||
          selectionRef.current !== routeSelection || !readAdmission.current.admitted ||
          readAdmission.current.resolvingSelection || readAdmission.current.lane !== "people") {
        throw new DOMException("The conversation changed. Open the original chat to check your request.", "AbortError");
      }
    };
    assertCurrentSelection();
    const idToken = await user.getIdToken();
    assertCurrentSelection();
    const result = await DirectMessagesService.sendMessage({
      idToken,
      content: opaqueContent,
      recipientPersonRef,
      clientMessageId,
    });
    assertCurrentSelection();
    const sentMessage =
      requestPresentation && !result.message.requestPresentation
        ? { ...result.message, requestPresentation }
        : result.message;
    const latestFromConversation = result.conversation.latestMessage;
    const latestMessage = latestFromConversation
      ? requestPresentation && !latestFromConversation.requestPresentation
        ? { ...latestFromConversation, requestPresentation }
        : latestFromConversation
      : sentMessage;
    atBottomRef.current = true;
    setAtBottom(true);
    loadGeneration.current += 1;
    setMessages((current) => mergeMessages(current, [sentMessage]));
    setThread((current) =>
      threadFromConversation(result.conversation, {
        peerPersonRef: current.peerPersonRef ?? result.conversation.peerPersonRef,
        peerDisplayName:
          current.peerDisplayName ?? result.conversation.peerDisplayName,
        peerPhotoUrl: current.peerPhotoUrl ?? result.conversation.peerPhotoUrl,
        canSend: true,
        nextBefore: current.nextBefore,
      }),
    );
    setInbox((current) => {
      const items = current?.ownerId === userId ? current.items : [];
      const existing = items.find((conversation) => conversation.id === result.conversation.id);
      const withoutConversation = items.filter(
        (conversation) => conversation.id !== result.conversation.id,
      );
      const mergedConversation: DirectMessageConversation = {
        ...(existing ?? {}),
        ...result.conversation,
        pinnedAt: result.conversation.pinnedAt ?? existing?.pinnedAt ?? null,
        archivedAt: result.conversation.archivedAt ?? existing?.archivedAt ?? null,
        muted: result.conversation.muted ?? existing?.muted ?? false,
        favorite: result.conversation.favorite ?? existing?.favorite ?? false,
        latestMessage,
        lastMessageAt: result.conversation.lastMessageAt ?? sentMessage.createdAt,
      };
      return {
        ownerId: userId,
        items: [mergedConversation, ...withoutConversation],
        nextCursor: current?.ownerId === userId ? current.nextCursor : null,
      };
    });
    dispatchDirectMessagesUpdated({
      userId,
      conversationId: result.conversation.id,
      messageId: result.message.id,
      source: "send",
    });
    cacheSession.current = DirectMessagesResourceService.beginRequest(userId);
    if (requestedConversationId === result.conversation.id) return;
    const href = await resolveDirectMessageHref({
      conversationId: result.conversation.id,
    }).catch(() => null);
    assertCurrentSelection();
    if (href) {
      const destinationScope = JSON.stringify([
        userId,
        `conversation:${result.conversation.id}`,
      ]);
      const handoffScopes = readScope
        ? [readScope, destinationScope]
        : [destinationScope];
      ++loadGeneration.current;
      loadedReadScopes.current = handoffScopes;
      setSettledReadScopes(handoffScopes);
      router.replace(href, { scroll: false });
    }
  };

  const loadOlderMessages = async () => {
    const conversationId = thread.conversation?.id;
    const before = thread.nextBefore;
    if (!user || !userId || !conversationId || !before || loadingOlder) return;
    const generation = selectionGeneration.current;
    const isCurrentOperation = () => (generation === selectionGeneration.current && ownerRef.current === userId && selectionRef.current === routeSelection) && ownerRef.current === userId && selectionRef.current === routeSelection;
    setLoadingOlder(true);
    try {
      const readSeq = snapshotChatPreferenceReadSeq(userId);
      const idToken = await user.getIdToken();
      if (!isCurrentOperation()) return;
      const history = await DirectMessagesService.getConversationMessages({
        idToken,
        conversationId,
        before,
        limit: 60,
      });
      if ((generation !== selectionGeneration.current || ownerRef.current !== userId || selectionRef.current !== routeSelection)) return;
      const node = messageListRef.current;
      if (node) prependPosition.current = { top: node.scrollTop, height: node.scrollHeight };
      const reconciledConversation = reconcileThreadConversationRead(userId, readSeq, history.conversation);
      setMessages((current) => mergeMessages(history.items, current));
      setThread((current) => {
        const preserved =
          current.conversation?.id === reconciledConversation.id
            ? {
                ...reconciledConversation,
                muted: reconciledConversation.muted ?? current.conversation.muted,
                favorite: reconciledConversation.favorite ?? current.conversation.favorite,
                pinnedAt: reconciledConversation.pinnedAt !== undefined ? reconciledConversation.pinnedAt : current.conversation.pinnedAt,
                archivedAt: reconciledConversation.archivedAt !== undefined ? reconciledConversation.archivedAt : current.conversation.archivedAt,
              }
            : reconciledConversation;
        return threadFromConversation(
          reconcileThreadConversationRead(userId, readSeq, preserved),
          {
            canSend: history.canSend,
            disconnectedNotice: history.disconnectedNotice,
            nextBefore: history.nextBefore,
          },
        );
      });
    } catch {
      if ((generation !== selectionGeneration.current || ownerRef.current !== userId || selectionRef.current !== routeSelection)) return;
      morphyToast.error("Older messages could not be loaded. Try again.");
    } finally {
      if ((generation === selectionGeneration.current && ownerRef.current === userId && selectionRef.current === routeSelection)) setLoadingOlder(false);
    }
  };

  const replaceMessage = (updated: DirectMessage) => {
    reconcileReplyDrafts([updated]);
    setMessages((current) =>
      current.map((message) => (message.id === updated.id && message.conversationId === updated.conversationId ? reconcileReactions(message, updated) : message)),
    );
    setInbox((current) => {
      if (!current || current.ownerId !== userId) return current;
      let changed = false;
      const items = current.items.map((item) => {
        if (item.id !== updated.conversationId || item.latestMessage?.id !== updated.id) return item;
        changed = true;
        return { ...item, latestMessage: updated };
      });
      return changed ? { ...current, items } : current;
    });
  };

  const jumpToOriginal = async (messageId: string) => {
    if (jumping.current || !user || !activeConversationId) return;
    jumping.current = true;
    atBottomRef.current = false; setAtBottom(false);
    const generation = selectionGeneration.current;
    setMessageSearchOpen(false); setMessageSearchQuery("");
    try {
      let items = messagesRef.current;
      let before = thread.nextBefore;
      const visited = new Set<string>();
      const idToken = await user.getIdToken();
      if (generation !== selectionGeneration.current) return;
      while (!items.some(item => item.id === messageId) && before && !visited.has(before)) {
        visited.add(before);
        const history = await DirectMessagesService.getConversationMessages({ idToken, conversationId: activeConversationId, before, limit: 60 });
        if (generation !== selectionGeneration.current) return;
        items = mergeMessages(mergeMessages(history.items, items), messagesRef.current); before = history.nextBefore;
        setMessages(current => mergeMessages(history.items, current));
        setThread(current => ({ ...current, nextBefore: before }));
      }
      if (items.some(item => item.id === messageId)) setJumpTarget(messageId);
      else morphyToast.info("The original message is no longer available.");
    } catch {
      if (generation === selectionGeneration.current) morphyToast.error("The original message could not be loaded. Try again.");
    } finally { if (generation === selectionGeneration.current) jumping.current = false; }
  };

  const jumpFlashCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { jumpFlashCleanupRef.current?.(); }, [activeConversationId, userId, vault?.isVaultUnlocked]);
  useLayoutEffect(() => {
    const list = messageListRef.current;
    const target = jumpTarget && list?.querySelector<HTMLElement>(`[data-chat-message="${CSS.escape(jumpTarget)}"]`);
    if (!list || !target) return;
    const top = list.scrollTop + target.getBoundingClientRect().top - list.getBoundingClientRect().top - (list.clientHeight - target.offsetHeight) / 2;
    atBottomRef.current = false;
    list.scrollTo({ top, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    const bubble = target.querySelector<HTMLElement>("[data-chat-bubble]") ?? target;
    bubble.tabIndex = -1; bubble.focus({ preventScroll: true });
    jumpFlashCleanupRef.current?.();
    target.removeAttribute("data-jump-flash");
    target.setAttribute("data-jump-flash", "true");
    const jumpFlashMs = getMotionCssVars().durationsMs.xxl;
    const cleanup = () => {
      window.clearTimeout(timer);
      target.removeEventListener("animationend", cleanup);
      target.removeAttribute("data-jump-flash");
      jumpFlashCleanupRef.current = null;
    };
    const timer = window.setTimeout(cleanup, jumpFlashMs);
    target.addEventListener("animationend", cleanup, { once: true });
    jumpFlashCleanupRef.current = cleanup;
    setJumpTarget(null);
  }, [jumpTarget, messages, messageSearchQuery]);

  const copyMessageText = async (message: DirectMessage) => {
    const text = directMessagePlainText(message.content);
    const opening = messageMenuOpening.current;
    if (!text?.trim() || !isCurrentRead || pendingSelection || blockingLayer || !opening ||
        opening.generation !== operationGeneration.current || opening.messageId !== message.id) return;
    const generation = operationGeneration.current;
    const selection = selectionRef.current;
    const isCurrent = () => copyAdmission.current && generation === operationGeneration.current && selection === selectionRef.current &&
      readAdmission.current.ownerId === userId && readAdmission.current.lane === "people" &&
      messagesRef.current.some(current => current.id === message.id && current.content === text && !current.deletedForEveryoneAt);
    const copied = await copyToClipboard(text, isCurrent);
    if (isCurrent()) {
      if (copied) morphyToast.success("Copied.");
      else morphyToast.error("Couldn't copy. Try again.");
    }
  };

  const startReply = (message: DirectMessage) => {
    if (sendingSelections.current.has(draftScope) || sendAttempts.current.get(draftScope)?.unconfirmed) return;
    const opening = messageMenuOpening.current;
    if (!opening || opening.generation !== operationGeneration.current ||
        opening.messageId !== message.id || opening.conversationId !== message.conversationId) return;
    replyFocus.current = opening;
    setOpenMessageMenu(null);
    setActiveMessageActions(null);
    setComposerError(null);
    replyDrafts.current.set(draftScope, message);
    setReplyingTo(message);
  };

  const startSwipeReply = (message: DirectMessage) => {
    if (
      !isCurrentRead ||
      pendingSelection ||
      blockingLayer ||
      message.deletedForEveryoneAt ||
      message.conversationId !== activeConversationId ||
      sendingSelections.current.has(draftScope) ||
      sendAttempts.current.get(draftScope)?.unconfirmed
    ) {
      return;
    }
    setOpenMessageMenu(null);
    setActiveMessageActions(null);
    setComposerError(null);
    replyDrafts.current.set(draftScope, message);
    setReplyingTo(message);
    requestAnimationFrame(() => {
      composerRef.current?.focus();
    });
  };

  const startEditing = (message: DirectMessage) => {
    const latest = messagesRef.current.find(item => item.id === message.id && item.conversationId === message.conversationId);
    if (!latest || !canEditDirectMessage(latest)) return;
    const opening = messageMenuOpening.current;
    if (!opening || opening.generation !== operationGeneration.current ||
        opening.messageId !== message.id || opening.conversationId !== message.conversationId) return;
    editFocus.current = { opening, message: latest };
    setOpenMessageMenu(null);
    setActiveMessageActions(null);
  };

  const startForwarding = (message: DirectMessage) => {
    const opening = messageMenuOpening.current;
    const principal = snapshotValidatedAuthSessionOwner();
    if (!userId || !isCurrentRead || !opening || opening.generation !== operationGeneration.current ||
        !principal || principal.userId !== userId || opening.messageId !== message.id || opening.conversationId !== message.conversationId) return;
    forwardFocus.current = { opening, message, ownerId: userId, selection: routeSelection, principal };
    setOpenMessageMenu(null);
    setActiveMessageActions(null);
  };

  const restoreMessageFocus = (event: Event) => {
    event.preventDefault();
    const focus = messageDialogFocus.current;
    messageDialogFocus.current = null;
    const opening = focus?.opening;
    if (!focus || focus.scope !== currentMessageDialogScope.current || !opening || opening.generation !== operationGeneration.current || !readAdmission.current.admitted ||
        readAdmission.current.lane !== "people" || currentThread.current.conversation?.id !== opening.conversationId) return;
    messageListRef.current?.querySelector<HTMLElement>(`[data-chat-message="${CSS.escape(opening.messageId)}"] button[aria-label="Message options"]`)?.focus();
  };

  const openMessageActions = (message: DirectMessage) => {
    if (!isCurrentRead || message.conversationId !== activeConversationId || pendingSelection || blockingLayer) return;
    replyFocus.current = null;
    editFocus.current = null;
    forwardFocus.current = null;
    messageMenuOpening.current = {
      generation: operationGeneration.current,
      sequence: ++messageMenuSequence.current,
      conversationId: message.conversationId,
      messageId: message.id,
    };
    setActiveMessageActions(message.id);
    reactionPickerTarget.current = null; setOpenReactionPicker(null);
    setOpenMessageMenu(message.id);
  };

  const saveEdit = () => {
    const trimmedEdit = editingContent.trim();
    if (savingEdit || !user || !isCurrentRead || !editingMessage || editingMessage.conversationId !== activeConversationId || !trimmedEdit) return;
    const latest = messagesRef.current.find(message => message.id === editingMessage.id && message.conversationId === editingMessage.conversationId);
    if (!latest || !canEditDirectMessage(latest) || !canEditDirectMessage({ ...editingMessage, content: trimmedEdit })) return;
    if (trimmedEdit === editingMessage.content.trim()) return;
    if (editingContent.length > DIRECT_MESSAGE_MAX_LENGTH) { setEditLimitError(MESSAGE_LIMIT_FEEDBACK); return; }
    const message = editingMessage;
    const content = editingContent;
    const draftGeneration = editDraftGeneration.current;
    const generation = selectionGeneration.current;
    setSavingEdit(true);
    void (async () => {
      try {
        const idToken = await user.getIdToken();
        if ((generation !== selectionGeneration.current || ownerRef.current !== userId || selectionRef.current !== routeSelection)) return;
        const updated = await DirectMessagesService.editMessage({
          idToken,
          conversationId: message.conversationId,
          messageId: message.id,
          content,
          ...(message.forwarded ? { forwarded: true } : {}),
        });
        if ((generation !== selectionGeneration.current || ownerRef.current !== userId || selectionRef.current !== routeSelection)) return;
        loadGeneration.current += 1;
        replaceMessage(updated);
        if (draftGeneration !== editDraftGeneration.current) return;
        setMessageActionError(null);
        setEditingMessage(null);
        setEditingContent("");
      } catch {
        if ((generation !== selectionGeneration.current || ownerRef.current !== userId || selectionRef.current !== routeSelection) || draftGeneration !== editDraftGeneration.current) return;
        setMessageActionError({
          messageId: message.id,
          message: "Couldn’t update this message. Try again.",
        });
        morphyToast.error("Couldn’t update this message. Try again.");
      } finally {
        setSavingEdit(false);
      }
    })();
  };

  const saveReaction = (message: DirectMessage, emoji: string) => {
    if (!user || !isCurrentRead || message.conversationId !== activeConversationId) return;
    const latest = messagesRef.current.find(item => item.id === message.id && item.conversationId === message.conversationId);
    if (!latest || latest.deletedForEveryoneAt) return;
    const reactionKey = `${userId}:${operationGeneration.current}:${message.id}:${emoji}`;
    if (reactionPending.current.has(reactionKey)) return;
    reactionPending.current.add(reactionKey);
    const removing = Boolean(latest.reactions?.find((reaction) => reaction.emoji === emoji)?.reactedByViewer);
    const lease = {};
    const generation = operationGeneration.current;
    setMessages((current) => current.map((item) => item.id === message.id ? beginReaction(item, emoji, lease, removing) : item));
    reactionPickerTarget.current = null; setOpenReactionPicker(null);
    void (async () => {
      try {
        const idToken = await user.getIdToken();
        if ((generation !== selectionGeneration.current || ownerRef.current !== userId || selectionRef.current !== routeSelection)) return;
        const updated = await DirectMessagesService[removing ? "removeReaction" : "reactToMessage"]({
          idToken,
          conversationId: message.conversationId,
          messageId: message.id,
          emoji,
        });
        if ((generation !== selectionGeneration.current || ownerRef.current !== userId || selectionRef.current !== routeSelection)) return;
        loadGeneration.current += 1;
        setMessages(current => current.map(item => item.id === message.id ? settleReaction(item, emoji, lease, updated) : item));
        setMessageActionError(null);
      } catch {
        if ((generation !== selectionGeneration.current || ownerRef.current !== userId || selectionRef.current !== routeSelection)) return;
        setMessages(current => current.map(item => item.id === message.id ? settleReaction(item, emoji, lease) : item));
        setMessageActionError({
          messageId: message.id,
          message: "Couldn’t update that reaction. Try again.",
        });
      } finally {
        reactionPending.current.delete(reactionKey);
        if (generation === selectionGeneration.current && ownerRef.current === userId && selectionRef.current === routeSelection) {
          void loadThread({ preserveMessages: true });
        }
      }
    })();
  };

  const confirmDelete = () => {
    if (deletingMessage || !user || !userId || !isCurrentRead || !deleteRequest || deleteRequest.message.conversationId !== activeConversationId) return;
    const { message, scope } = deleteRequest;
    const generation = selectionGeneration.current;
    const isCurrent = () => generation === selectionGeneration.current && ownerRef.current === userId && selectionRef.current === routeSelection;
    setDeletingMessage(true);
    void (async () => {
      try {
        const idToken = await user.getIdToken();
        if (!isCurrent()) return;
        const result = await DirectMessagesService.deleteMessage({
          idToken,
          conversationId: message.conversationId,
          messageId: message.id,
          scope,
        });
        if (!isCurrent()) return;
        loadGeneration.current += 1;
        if (result.message) replaceMessage(result.message);
        else {
          reconcileReplyDrafts([], [message]);
          setMessages((current) => current.filter((item) => item.id !== message.id || item.conversationId !== message.conversationId));
        }
        clearBookmarkForMessage(message.id);
        // The confirmed removal must disappear from previews even if the next
        // inbox read is slow or fails. This presentation marker grants no read
        // authority and is replaced by the authoritative conversation snapshot.
        const latestMessageRemoval = { messageId: message.id };
        markFilteredMessageRemoved(message.conversationId, message.id, result.message);
        if (isFilteredInbox) void refreshFilteredInbox();
        setInbox(current => current?.ownerId === userId ? { ...current,
          items: current.items.map(item => item.id === message.conversationId && item.latestMessage?.id === message.id
            ? { ...item, latestMessage: result.message, latestMessageRemoval } : item),
        } : current);
        setThread(current => current.conversation?.id === message.conversationId && current.conversation.latestMessage?.id === message.id
          ? { ...current, conversation: { ...current.conversation, latestMessage: result.message } } : current);
        CacheSyncService.onDirectMessagesMutated(userId);
        cacheSession.current = DirectMessagesResourceService.beginRequest(userId);
        void loadInbox({ preserveItems: true });
        // A head refresh can omit an older, already-paginated conversation.
        // Read its canonical metadata without guessing from partial history.
        void DirectMessagesService.getConversationMessages({ idToken, conversationId: message.conversationId, limit: 1 })
          .then(history => {
            if (!isCurrent() || history.conversation.id !== message.conversationId ||
              history.conversation.peerPersonRef !== thread.conversation?.peerPersonRef) return;
            const latest = history.conversation.latestMessage;
            if (latest && latest.conversationId !== message.conversationId) return;
            if (latest?.id === message.id && (scope === "me" || !latest.deletedForEveryoneAt)) return;
            setInbox(current => current?.ownerId === userId ? { ...current,
              items: current.items.map(item => item.id === message.conversationId && item.latestMessageRemoval === latestMessageRemoval
                ? history.conversation : item),
            } : current);
          }).catch(() => { /* The confirmed removal remains visible if its metadata read fails. */ });
        setMessageActionError(null);
        setDeleteRequest(null);
        setActiveMessageActions(null);
      } catch {
        if (!isCurrent()) return;
        setDeleteRequest(null);
        setMessageActionError({
          messageId: message.id,
          message: "Couldn’t delete this message. Try again.",
        });
      } finally {
        setDeletingMessage(false);
      }
    })();
  };

  const confirmDeleteChat = () => {
    const request = chatDeleteRequest;
    if (!user || !userId || !request || request.ownerId !== userId) return;
    const session = chatDeleteSession.current;
    const key = `${userId}:${session.epoch}:${request.conversation.id}`;
    if (pendingChatDeletes.current.has(key)) return;
    pendingChatDeletes.current.add(key);
    setChatDeleteRevision(value => value + 1);
    const current = () => chatDeleteLifetime.current && chatDeleteSession.current === session && readAdmission.current.ownerId === request.ownerId;
    const operation = (async () => {
      const idToken = await user.getIdToken();
      if (!current()) return;
      await DirectMessagesService.deleteConversation({ idToken, conversationId: request.conversation.id });
      if (!current()) return;
      removeDeletedChat(request.conversation.id, request.conversation.peerPersonRef);
      setChatDeleteRequest(value => value === request ? null : value);
      dispatchDirectMessagesUpdated({ userId, conversationId: request.conversation.id, messageId: null, source: "delete" });
    })();
    const handle = morphyToast.promise(operation, { isCurrent: current, loading: "Deleting chat", success: "Chat deleted", error: "Couldn’t delete this chat. Try again." });
    const toastId = typeof handle === "string" || typeof handle === "number" ? handle : null;
    if (toastId !== null) chatDeleteToasts.current.add(toastId);
    void operation.catch(() => {}).finally(() => {
      pendingChatDeletes.current.delete(key);
      if (toastId !== null) chatDeleteToasts.current.delete(toastId);
      if (current()) setChatDeleteRevision(value => value + 1);
    });
  };

  const deletingChat = Boolean(chatDeleteRequest && pendingChatDeletes.current.has(
    `${userId}:${chatDeleteSession.current.epoch}:${chatDeleteRequest.conversation.id}`,
  ));

  const hasPeopleCount = isCurrentInbox && successfulInboxOwner.current === userId;
  const peopleBadge = hasPeopleCount ? nextInboxCursor ? `${inboxItems.length}+` : inboxItems.length : "—";
  const peopleCountLabel = !hasPeopleCount ? "People count unavailable" : nextInboxCursor
    ? `People ${inboxItems.length} loaded, more available` : `People ${inboxItems.length}`;
  const laneSwitcher = useMemo(() => (
    <div className={styles.inboxLaneSwitcher} data-lane-tabs>
      <SegmentedTabs
        variant="compact"
        value={lane}
        onValueChange={(next) => chooseLane(next as "people" | "circles")}
        ariaLabel="Message lanes"
        options={[
          {
            value: "people",
            label: "People",
            accessibleLabel: peopleCountLabel,
            badge: peopleBadge,
          },
          {
            value: "circles",
            label: "Circles",
            accessibleLabel: circleCount === null ? "Circles count unavailable" : `Circles ${circleCount}`,
            badge: circleCount ?? "—",
          },
        ]}
      />
    </div>
  ), [lane, chooseLane, peopleCountLabel, peopleBadge, circleCount]);
  const profileDisplayName = user?.displayName;
  const hasSignedInUser = Boolean(user);
  const profileAction = useMemo(
    () => hasSignedInUser ? <OpenProfileAction avatarUrl={profileAvatarUrl} displayName={profileDisplayName} /> : null,
    [hasSignedInUser, profileAvatarUrl, profileDisplayName],
  );

  if (!user && !authLoading) {
    return (
      <AppPageShell width="agent" fitContent nativeTest={nativeTest}>
        <section className={styles.unauthenticated} data-one-type-scale="16-14-12">
          <MessageCircle className="h-7 w-7" aria-hidden="true" />
          <h1>Messages</h1>
          <p>Sign in to see conversations with your connections.</p>
          <Button asChild variant="blue-gradient" effect="fill">
            <Link href="/login">Sign in</Link>
          </Button>
        </section>
      </AppPageShell>
    );
  }

  const openNewChat = () => {
    setNewChatQuery("");
    setNewChatPage(1);
    setNewChatPeople([]);
    setNewChatHasMore(false);
    setNewChatOpen(true);
  };

  const markAllInboxRead = async () => {
    if (!user || !userId) return;
    const unread = inboxItems.filter((item) => item.unreadCount > 0 && item.latestMessage && !item.archivedAt);
    if (unread.length === 0) {
      morphyToast.success("All chats are already read.");
      return;
    }
    try {
      const idToken = await user.getIdToken();
      const succeeded = new Map<string, string>();
      let failedCount = 0;
      const BATCH_SIZE = 3;
      for (let i = 0; i < unread.length; i += BATCH_SIZE) {
        const batch = unread.slice(i, i + BATCH_SIZE);
        const settled = await Promise.allSettled(
          batch.map((item) =>
            DirectMessagesService.markConversationRead({
              idToken,
              ownerUserId: userId,
              conversationId: item.id,
              throughMessageId: item.latestMessage!.id,
              throughCreatedAt: item.latestMessage!.createdAt,
            }),
          ),
        );
        settled.forEach((result, idx) => {
          const item = batch[idx]!;
          if (result.status === "fulfilled") {
            succeeded.set(item.id, item.latestMessage!.id);
          } else {
            failedCount += 1;
          }
        });
      }
      if (succeeded.size > 0) {
        setInbox((current) =>
          current?.ownerId === userId
            ? {
                ...current,
                items: current.items.map((item) => {
                  const markedMessageId = succeeded.get(item.id);
                  if (markedMessageId && item.latestMessage?.id === markedMessageId) {
                    return { ...item, unreadCount: 0 };
                  }
                  return item;
                }),
              }
            : current,
        );
        dispatchDirectMessagesUpdated({ userId, conversationId: null, messageId: null, source: "read" });
      }
      if (failedCount === 0) {
        morphyToast.success("Marked all chats as read.");
      } else {
        morphyToast.error(
          failedCount === 1
            ? "Couldn’t mark 1 chat as read."
            : `Couldn’t mark ${failedCount} chats as read.`,
        );
      }
    } catch {
      morphyToast.error("Couldn’t mark all chats as read.");
    }
  };

  const toggleSelectChat = (chatId: string) => {
    if (bulkActionBusy) return;
    setSelectedChatIds((prev) =>
      prev.includes(chatId) ? prev.filter((id) => id !== chatId) : [...prev, chatId],
    );
  };

  const exitSelectMode = () => {
    if (bulkActionBusy) return;
    setSelectMode(false);
    setSelectedChatIds([]);
    setBulkDeleteConfirmOpen(false);
  };

  const archiveSelectedChats = async () => {
    if (!user || !userId || inboxIsPreview || bulkActionBusy || selectedChatIds.length === 0) return;
    const ownerSnapshot = userId;
    const selectedSet = new Set(selectedChatIds);
    const targets = inboxItems.filter((item) => selectedSet.has(item.id));
    if (targets.length === 0) {
      exitSelectMode();
      return;
    }
    const targetArchived = !showArchivedChats;
    const callerToken = prefCallerTokenRef.current;
    const batchOwner = snapshotValidatedAuthSessionOwner();
    if (!batchOwner || batchOwner.userId !== ownerSnapshot) return;
    const batchEpoch = snapshotVaultSessionEpoch();
    const isBulkCurrent = () =>
      mountedDeliveryRef.current &&
      ownerRef.current === ownerSnapshot &&
      isValidatedAuthSessionOwnerCurrent(batchOwner) &&
      isVaultSessionEpochCurrent(batchEpoch);
    setBulkActionBusy(true);
    try {
      const idToken = await user.getIdToken();
      if (!isBulkCurrent()) return;
      let succeededCount = 0;
      const failedIds: string[] = [];
      const BATCH_SIZE = 3;
      for (let i = 0; i < targets.length; i += BATCH_SIZE) {
        const batch = targets.slice(i, i + BATCH_SIZE);
        await Promise.all(
          batch.map((item) =>
            enqueueChatPreferenceTask({
              ownerId: ownerSnapshot,
              conversationId: item.id,
              callerToken,
              isCallerActive: isBulkCurrent,
              run: async ({ isCurrent, commitConfirmed }) => {
                const saved = await DirectMessagesService.updateConversationPreferences({
                  idToken,
                  conversationId: item.id,
                  archived: targetArchived,
                });
                if (!isCurrent()) return;
                const patch = {
                  pinnedAt: saved.pinnedAt,
                  archivedAt: saved.archivedAt,
                };
                // Commit store and views inside this row's queued operation so
                // a later user action on row A is never overwritten when row B settles.
                commitConfirmed(patch);
                setInbox((current) =>
                  current && current.ownerId === ownerSnapshot
                    ? {
                        ...current,
                        items: applyConversationPreferenceUpdate(current.items, item.id, patch),
                      }
                    : current,
                );
                filteredInboxControlsRef.current.applyConfirmedPreference(item.id, patch);
                setThread((current) =>
                  current.conversation?.id === item.id
                    ? { ...current, conversation: { ...current.conversation, ...patch } }
                    : current,
                );
                succeededCount += 1;
              },
              onError: () => {
                failedIds.push(item.id);
              },
            }),
          ),
        );
        if (!isBulkCurrent()) return;
      }
      if (!isBulkCurrent()) return;
      if (succeededCount > 0) {
        if (filteredInboxControlsRef.current.isFiltered) {
          void filteredInboxControlsRef.current.refresh();
        }
        CacheSyncService.onDirectMessagesMutated(ownerSnapshot);
      }
      if (failedIds.length === 0) {
        setSelectMode(false);
        setSelectedChatIds([]);
        morphyToast.success(
          targetArchived
            ? succeededCount === 1 ? "Archived 1 chat." : `Archived ${succeededCount} chats.`
            : succeededCount === 1 ? "Unarchived 1 chat." : `Unarchived ${succeededCount} chats.`,
        );
      } else {
        setSelectedChatIds(failedIds);
        morphyToast.error(
          targetArchived
            ? failedIds.length === 1 ? "Couldn’t archive 1 chat." : `Couldn’t archive ${failedIds.length} chats.`
            : failedIds.length === 1 ? "Couldn’t unarchive 1 chat." : `Couldn’t unarchive ${failedIds.length} chats.`,
        );
      }
    } catch {
      if (ownerRef.current === ownerSnapshot) {
        morphyToast.error(targetArchived ? "Couldn’t archive selected chats." : "Couldn’t unarchive selected chats.");
      }
    } finally {
      if (ownerRef.current === ownerSnapshot) setBulkActionBusy(false);
    }
  };

  const confirmDeleteSelectedChats = async () => {
    if (!user || !userId || inboxIsPreview || bulkActionBusy || selectedChatIds.length === 0) return;
    const ownerSnapshot = userId;
    const selectedSet = new Set(selectedChatIds);
    const targets = inboxItems.filter((item) => selectedSet.has(item.id));
    if (targets.length === 0) {
      setBulkDeleteConfirmOpen(false);
      exitSelectMode();
      return;
    }
    const hasInFlightSend = (conv: DirectMessageConversation) => {
      const scopes = [
        JSON.stringify([ownerSnapshot, "conversation", conv.id]),
        ...(conv.peerPersonRef ? [JSON.stringify([ownerSnapshot, "person", conv.peerPersonRef])] : []),
      ];
      return scopes.some((scope) => sendingSelections.current.has(scope));
    };
    const blocked = targets.filter(hasInFlightSend);
    const deletable = targets.filter((conv) => !hasInFlightSend(conv));
    if (deletable.length === 0) {
      setBulkDeleteConfirmOpen(false);
      morphyToast.info("Wait for sending messages to finish before deleting.");
      return;
    }
    const session = chatDeleteSession.current;
    const isCurrent = () =>
      chatDeleteLifetime.current &&
      chatDeleteSession.current === session &&
      readAdmission.current.ownerId === ownerSnapshot;
    const keys = deletable.map((conv) => `${ownerSnapshot}:${session.epoch}:${conv.id}`);
    keys.forEach((key) => pendingChatDeletes.current.add(key));
    setChatDeleteRevision((v) => v + 1);
    setBulkActionBusy(true);
    try {
      const idToken = await user.getIdToken();
      if (!isCurrent()) return;
      const succeeded: DirectMessageConversation[] = [];
      const failedIds: string[] = [];
      const BATCH_SIZE = 3;
      for (let i = 0; i < deletable.length; i += BATCH_SIZE) {
        const batch = deletable.slice(i, i + BATCH_SIZE);
        const settled = await Promise.allSettled(
          batch.map((conv) =>
            DirectMessagesService.deleteConversation({ idToken, conversationId: conv.id }),
          ),
        );
        if (!isCurrent()) return;
        settled.forEach((result, idx) => {
          const conv = batch[idx]!;
          if (result.status === "fulfilled") succeeded.push(conv);
          else failedIds.push(conv.id);
        });
      }
      if (!isCurrent()) return;
      for (const conv of succeeded) {
        removeDeletedChat(conv.id, conv.peerPersonRef);
        dispatchDirectMessagesUpdated({
          userId: ownerSnapshot,
          conversationId: conv.id,
          messageId: null,
          source: "delete",
        });
      }
      const remainingIds = [...blocked.map((c) => c.id), ...failedIds];
      setBulkDeleteConfirmOpen(false);
      if (remainingIds.length === 0) {
        setSelectMode(false);
        setSelectedChatIds([]);
        morphyToast.success(
          succeeded.length === 1 ? "Deleted 1 chat." : `Deleted ${succeeded.length} chats.`,
        );
      } else {
        setSelectedChatIds(remainingIds);
        if (failedIds.length > 0) {
          morphyToast.error(
            failedIds.length === 1
              ? "Couldn’t delete 1 chat."
              : `Couldn’t delete ${failedIds.length} chats.`,
          );
        } else {
          morphyToast.info("Some chats were skipped while messages are still sending.");
        }
      }
    } catch {
      if (isCurrent()) {
        setBulkDeleteConfirmOpen(false);
        morphyToast.error("Couldn’t delete selected chats.");
      }
    } finally {
      keys.forEach((key) => pendingChatDeletes.current.delete(key));
      if (isCurrent()) {
        setChatDeleteRevision((v) => v + 1);
        setBulkActionBusy(false);
      }
    }
  };

  return (
    <AppPageShell width="expanded" fitContent={false} nativeTest={nativeTest} className={styles.shell}>
      <DirectMessageSharedLedgerProvider>
      <section
        ref={bindPage}
        className={styles.page}
        data-one-type-scale="16-14-12"
        data-one-chat-surface
        data-direct-message-page="true"
        data-theme={isDark ? "dark" : "light"}
        data-chat-lane={lane}
        data-chat-open={(lane === "people" ? hasRouteSelection : circleThreadOpen) ? "true" : "false"}
        data-contact-info-open={lane === "people" && hasRouteSelection && contactInfoPresent ? "true" : undefined}

        data-native-route="native-route-direct-messages"
      >
        <aside className={styles.inbox} aria-label="Conversations" data-lane-list="people">
          {lane === "people" && sidebarStarredOpen ? (
            <>
              <header className={styles.inboxHeader}>
                <div className={styles.inboxHeading}>
                  <button
                    type="button"
                    className={styles.refreshButton}
                    aria-label="Back to chats"
                    title="Back to chats"
                    onClick={() => setSidebarStarredOpen(false)}
                  >
                    <ArrowLeft className="h-5 w-5" aria-hidden="true" />
                  </button>
                  <h1>Starred messages</h1>
                </div>
              </header>
              <div className={styles.sidebarStarredList} role="region" aria-label="Starred messages">
                {(() => {
                  const starredItems = hasRouteSelection
                    ? admittedMessages.filter((msg) => !msg.deletedForEveryoneAt && starredMessageSet.has(msg.id))
                    : [];
                  if (starredItems.length === 0) {
                    return (
                      <div className={styles.sidebarStarredEmpty}>
                        <Star className="h-7 w-7" aria-hidden="true" />
                        <p>{hasRouteSelection ? "No starred messages yet" : "Open a chat to view its starred messages"}</p>
                      </div>
                    );
                  }
                  return starredItems.map((msg) => (
                    <button
                      key={msg.id}
                      type="button"
                      className={styles.sidebarStarredRow}
                      onClick={() => {
                        setSidebarStarredOpen(false);
                        void jumpToOriginal(msg.id);
                      }}
                    >
                      <div className={styles.sidebarStarredMeta}>
                        <span>{msg.senderIsViewer ? "You" : selectedLabel} · {selectedLabel}</span>
                        <time dateTime={msg.createdAt}>{formatMessageTime(msg.createdAt)}</time>
                      </div>
                      <p className={styles.sidebarStarredPreview}>
                        {msg.attachment?.name || directMessagePlainText(msg.content) || "Shared card"}
                      </p>
                    </button>
                  ));
                })()}
              </div>
            </>
          ) : (
          <>
          <header className={styles.inboxHeader}>
            {lane === "people" && selectMode ? (
              <>
                <div className={styles.inboxHeading}>
                  <button
                    type="button"
                    className={styles.refreshButton}
                    aria-label="Cancel selection"
                    title="Cancel selection"
                    disabled={bulkActionBusy}
                    onClick={exitSelectMode}
                  >
                    <X className="h-5 w-5" aria-hidden="true" />
                  </button>
                  <h1>{selectedChatIds.length} selected</h1>
                </div>
                {selectedChatIds.length > 0 ? (
                  <div className={styles.inboxHeaderActions}>
                    <button
                      type="button"
                      className={styles.refreshButton}
                      aria-label={showArchivedChats ? "Unarchive selected" : "Archive selected"}
                      title={showArchivedChats ? "Unarchive selected" : "Archive selected"}
                      disabled={bulkActionBusy || inboxIsPreview}
                      onClick={() => void archiveSelectedChats()}
                    >
                      <Archive className="h-5 w-5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={cn(styles.refreshButton, styles.bulkDeleteTrigger)}
                      aria-label="Delete selected"
                      title="Delete selected"
                      disabled={bulkActionBusy || inboxIsPreview}
                      onClick={() => setBulkDeleteConfirmOpen(true)}
                    >
                      <Trash2 className="h-5 w-5" aria-hidden="true" />
                    </button>
                  </div>
                ) : null}
              </>
            ) : (
            <>
            <div className={styles.inboxHeading}>
              {lane === "people" && showArchivedChats ? (
                <>
                  <button
                    type="button"
                    className={styles.refreshButton}
                    aria-label="Back to chats"
                    title="Back to chats"
                    onClick={() => setShowArchivedChats(false)}
                  >
                    <ArrowLeft className="h-5 w-5" aria-hidden="true" />
                  </button>
                  <h1>Archived</h1>
                </>
              ) : (
                <>
                  <MessagesBackButton owner={userId} active={lane === "people"} />
                  <h1>Messages</h1>
                </>
              )}
            </div>
            <div className={styles.inboxHeaderActions}>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" className={cn(styles.refreshButton, styles.inboxOverflowTrigger)} aria-label="More options" title="More options">
                    <MoreVertical className="h-5 w-5" aria-hidden="true" />
                    {inboxFilter !== "all" ? <span className={styles.inboxOverflowDot} aria-hidden="true" /> : null}
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  sideOffset={6}
                  className={styles.inboxOverflowMenu}
                  data-one-type-scale="16-14-12"
                  data-messages-type-scale
                >
                  <DropdownMenuItem onSelect={() => { setShowArchivedChats(false); setFilterChoice({ ownerId: userId, value: inboxFilter === "unread" ? "all" : "unread" }); }}>
                    <MessageCircle className="h-4 w-4" aria-hidden="true" />
                    <span className="flex-1">Unread</span>
                    {inboxItems.filter((item) => item.unreadCount > 0 && !item.archivedAt).length > 0 ? (
                      <span className={styles.inboxOverflowBadge}>{inboxItems.filter((item) => item.unreadCount > 0 && !item.archivedAt).length}</span>
                    ) : null}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => { setShowArchivedChats(false); setFilterChoice({ ownerId: userId, value: inboxFilter === "favorites" ? "all" : "favorites" }); }}>
                    <Star className="h-4 w-4" aria-hidden="true" />
                    <span className="flex-1">Favorites</span>
                    {inboxItems.filter((item) => item.favorite && !item.archivedAt).length > 0 ? (
                      <span className={styles.inboxOverflowBadge}>{inboxItems.filter((item) => item.favorite && !item.archivedAt).length}</span>
                    ) : null}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => chooseLane("circles")}>
                    <UsersRound className="h-4 w-4" aria-hidden="true" />
                    <span className="flex-1">Circles</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => {
                      setShowArchivedChats(false);
                      setSidebarStarredOpen(true);
                    }}
                  >
                    <Star className="h-4 w-4" aria-hidden="true" />
                    <span className="flex-1">Starred messages</span>
                    {bookmarks.starredMessageIds.length > 0 ? (
                      <span className={styles.inboxOverflowBadge}>{bookmarks.starredMessageIds.length}</span>
                    ) : null}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => {
                      setSelectMode(true);
                      setSelectedChatIds([]);
                    }}
                  >
                    <Check className="h-4 w-4" aria-hidden="true" />
                    <span className="flex-1">Select messages</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => void markAllInboxRead()}>
                    <CheckCheck className="h-4 w-4" aria-hidden="true" />
                    <span className="flex-1">Mark all as read</span>
                  </DropdownMenuItem>
                  {archivedChatCount > 0 || showArchivedChats ? (
                    <DropdownMenuItem onSelect={() => { setFilterChoice({ ownerId: userId, value: "all" }); setShowArchivedChats((value) => !value); }}>
                      <Archive className="h-4 w-4" aria-hidden="true" />
                      <span className="flex-1">{showArchivedChats ? "Active chats" : "Archived chats"}</span>
                      {!showArchivedChats && archivedChatCount > 0 ? (
                        <span className={styles.inboxOverflowBadge}>{archivedChatCount}</span>
                      ) : null}
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
              {!(lane === "people" && showArchivedChats) ? (
                <button type="button" className={cn(styles.refreshButton, styles.inboxNewChatButton)} aria-label="New chat" title="New chat" onClick={openNewChat}><MessageSquareText className="h-[19px] w-[19px]" aria-hidden="true" /></button>
              ) : null}
              <span className="sr-only" role="status">{listRefreshing ? "Refreshing conversations" : ""}</span>
              {profileAction}
            </div>
            </>
            )}
          </header>
          <div className={styles.inboxSearch}>
            <label className={styles.inboxSearchField}>
              <Search className="size-[18px] shrink-0" aria-hidden="true" />
              <span className="sr-only">Search conversations</span>
              <input
                ref={inboxSearchInputRef}
                type="search"
                value={inboxSearch}
                onChange={(event) => setInboxSearch(event.target.value)}
                placeholder="Search messages or people"
                aria-label="Search conversations"
              />
              {inboxSearch ? (
                <button
                  type="button"
                  className={styles.inboxSearchClear}
                  aria-label="Clear conversation search"
                  onClick={() => {
                    setInboxSearch("");
                    inboxSearchInputRef.current?.focus();
                  }}
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </label>
          </div>
          {!(lane === "people" && showArchivedChats) ? laneSwitcher : null}
          {lane === "people" && !showArchivedChats ? <div ref={filterBar} role="group" aria-label="Filter People chats" className={styles.inboxFilterBar}>
            {(["all", "unread", "favorites"] as const).map(value => <button key={value} type="button"
              aria-pressed={inboxFilter === value}
              className={cn(
                styles.inboxFilterChip,
                "border transition-colors active:bg-muted/70 focus-visible:outline-2 focus-visible:outline-offset-2",
                inboxFilter === value
                  ? "border-[color:var(--chat-accent)]/35 bg-[color:var(--chat-blue-tint)] text-[color:var(--chat-accent-ink,var(--chat-accent))]"
                  : "border-[color:var(--chat-line)] bg-transparent text-[color:var(--chat-muted)] hover:bg-[color:var(--chat-surface-2)] hover:text-[color:var(--chat-text)]",
              )}
              onClick={() => setFilterChoice({ ownerId: userId, value })}>
              {value === "all" ? "All" : value === "unread" ? "Unread" : "Favorites"}
            </button>)}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className={styles.inboxFilterMoreButton}
                  aria-label="More lists"
                  title="More lists"
                >
                  <ChevronDown className="h-4 w-4" aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                sideOffset={6}
                className={styles.inboxOverflowMenu}
                data-one-type-scale="16-14-12"
                data-messages-type-scale
              >
                <DropdownMenuItem
                  onSelect={() => {
                    setFilterChoice({ ownerId: userId, value: "all" });
                    setShowArchivedChats((value) => !value);
                  }}
                >
                  <Archive className="h-4 w-4" aria-hidden="true" />
                  <span className="flex-1">{showArchivedChats ? "Active chats" : "Archived"}</span>
                  <span className={styles.inboxOverflowBadge}>{archivedChatCount}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => {
                    setShowArchivedChats(false);
                    setSidebarStarredOpen(true);
                  }}
                >
                  <Star className="h-4 w-4" aria-hidden="true" />
                  <span className="flex-1">Starred</span>
                  <span className={styles.inboxOverflowBadge}>{bookmarks.starredMessageIds.length}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {inboxFilter !== "all" ? (
              <button
                type="button"
                className={styles.inboxFilterShowAll}
                onClick={() => setFilterChoice({ ownerId: userId, value: "all" })}
              >
                Show all
              </button>
            ) : null}
          </div> : null}
          <nav className={styles.conversationList} aria-label="Conversation list">
            {!normalizedInboxSearch && !isFilteredInbox && !showArchivedChats && archivedChatCount > 0 ? (
              <div className="px-3 pb-1.5 pt-1">
                <button
                  type="button"
                  onClick={() => setShowArchivedChats(true)}
                  className="flex w-full items-center justify-between rounded-[12px] px-3 py-2 text-[length:var(--one-type-label-size,14px)] font-medium text-foreground transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                >
                  <span className="flex items-center gap-2">
                    <Archive className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                    <span>Archived</span>
                  </span>
                  <span className="text-[12px] tabular-nums text-muted-foreground">
                    {archivedChatCount}
                  </span>
                </button>
              </div>
            ) : null}
            {listLoading && !listError && listItems.length === 0 ? (
              <p role="status" className={styles.loading}>Loading conversations</p>
            ) : null}
            {listError && listItems.length === 0 ? (
              <div className={styles.errorState} role="alert">
                <p>{listError}</p>
                <Button
                  type="button"
                  variant="none"
                  effect="fade"
                  className={quietStyles.action}
                  onClick={() => { if (isFilteredInbox) void refreshFilteredInbox(); else void loadInbox(); }}
                >
                  Try again
                </Button>
              </div>
            ) : null}
            {listError && listItems.length > 0 ? <p role="status" className="px-3 text-xs text-muted-foreground">Showing last loaded chats.</p> : null}
            {!listLoading && !listError && !listNextCursor && visibleConversations.length === 0 && (!normalizedInboxSearch || isFilteredInbox || !connectedSearch.loading && !connectedSearch.error && !connectedSearch.tooLong && !connectedSearch.hasMore && connectedPeople.length === 0) ? (
              <EmptyState
                className={styles.inboxEmptyCard}
                icon={showArchivedChats ? <Archive className="size-5" aria-hidden="true" /> : <MessageCircle className="size-5" aria-hidden="true" />}
                title={inboxSearch ? "No matching chats" : showArchivedChats ? "No archived chats" : isFilteredInbox ? inboxFilter === "unread" ? "You're all caught up" : "No favorites yet" : "No chats yet"}
                description={inboxSearch ? "Try another name or message." : showArchivedChats ? "Chats you archive will appear here." : isFilteredInbox ? inboxFilter === "unread" ? "No unread messages." : "Conversations you favorite will appear here." : "Choose a connection to start chatting."}
                action={showArchivedChats && !inboxSearch ? (
                  <AppButton size="flow" className={styles.inboxEmptyAction} onClick={() => setShowArchivedChats(false)}>
                    Back to chats
                  </AppButton>
                ) : isFilteredInbox ? (
                  <AppButton size="flow" className={styles.inboxEmptyAction} onClick={() => setFilterChoice({ ownerId: userId, value: "all" })}>
                    Show all chats
                  </AppButton>
                ) : !inboxSearch ? (
                  <AppButton size="flow" className={styles.inboxEmptyAction} onClick={openNewChat}>
                    Start a new chat
                  </AppButton>
                ) : null}
              />
            ) : null}
            {visibleConversations.map((conversation) => {
              const email = inboxChoiceDetails.get(`chat:${conversation.id}`);
              const active =
                activeConversationId === conversation.id ||
                requestedConversationId === conversation.id ||
                (Boolean(requestedPersonRef) &&
                  requestedPersonRef === conversation.peerPersonRef);
              const lastMessageAt =
                conversation.lastMessageAt || conversation.latestMessage?.createdAt;
              const rowSelected = selectMode && selectedChatIds.includes(conversation.id);
              return (
                <DirectMessageInboxRow
                  key={conversation.id}
                  label={`${conversationLabel(conversation)}${email ? `, ${email}` : ""}`}
                  active={selectMode ? rowSelected : active}
                  previewOnly={inboxIsPreview}
                  pinned={Boolean(conversation.pinnedAt)}
                  archived={Boolean(conversation.archivedAt)}
                  disabled={bulkActionBusy || pendingChatDeletes.current.has(`${userId}:${chatDeleteSession.current.epoch}:${conversation.id}`)}
                  onOpen={() => {
                    if (selectMode) {
                      toggleSelectChat(conversation.id);
                    } else {
                      openConversation(conversation);
                    }
                  }}
                  onPrefetch={() => {
                    if (!selectMode) prefetchConversation(conversation);
                  }}
                  actions={user && userId ? closeMenu => <MessageMuteMenuItem onSaved={closeMenu} key={`${userId}:${conversation.id}`}
                    ownerId={userId} conversationId={conversation.id} getIdToken={() => user.getIdToken()}
                    initialMuted={Boolean(conversation.muted)}
                    initialFavorite={typeof conversation.favorite === "boolean" ? conversation.favorite : inboxFilter === "favorites" ? true : undefined}
                    onRequestMuted={(muted) => void updateChatPreference(conversation, { muted })}
                    onRequestFavorite={(favorite) => void updateChatPreference(conversation, { favorite })}
                    onMutedChanged={(muted) => {
                      setInbox((current) =>
                        current && current.ownerId === userId
                          ? {
                              ...current,
                              items: current.items.map((item) =>
                                item.id === conversation.id ? { ...item, muted } : item,
                              ),
                            }
                          : current,
                      );
                      setThread((current) =>
                        current.conversation?.id === conversation.id
                          ? { ...current, conversation: { ...current.conversation, muted } }
                          : current,
                      );
                    }}
                    onFavoriteChanged={favorite => {
                      setInbox((current) =>
                        current && current.ownerId === userId
                          ? {
                              ...current,
                              items: current.items.map((item) =>
                                item.id === conversation.id ? { ...item, favorite } : item,
                              ),
                            }
                          : current,
                      );
                      setThread((current) =>
                        current.conversation?.id === conversation.id
                          ? { ...current, conversation: { ...current.conversation, favorite } }
                          : current,
                      );
                      invalidateFilteredInbox("favorites");
                      if (!isFilteredInbox) return;
                      if (!favorite && inboxFilter === "favorites") {
                        filterBar.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus();
                        forgetFilteredInbox(conversation.id);
                      }
                      void refreshFilteredInbox();
                    }} /> : undefined}
                  onTogglePin={() => void updateChatPreference(conversation, { pinned: !conversation.pinnedAt })}
                  onToggleArchive={() => void updateChatPreference(conversation, { archived: !conversation.archivedAt })}
                  onDelete={() => {
                    if (!userId) return;
                    const scopes = [JSON.stringify([userId, "conversation", conversation.id]),
                      ...(conversation.peerPersonRef ? [JSON.stringify([userId, "person", conversation.peerPersonRef])] : [])];
                    if (scopes.some(scope => sendingSelections.current.has(scope))) {
                      morphyToast.info("Wait for this message to finish sending."); return;
                    }
                    setChatDeleteRequest({ ownerId: userId, conversation });
                  }}
                >
                  {selectMode ? (
                    <span
                      className={styles.selectRowCheckbox}
                      data-checked={rowSelected ? "true" : undefined}
                      aria-hidden="true"
                    >
                      {rowSelected ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : null}
                    </span>
                  ) : null}
                  <PeerProfileLink href={!selectMode && snapshotValidatedAuthSessionOwner()?.userId === userId && conversation.peerPersonRef ? buildPersonProfileRoute(conversation.peerPersonRef, { from: ROUTES.ONE_MESSAGES }) : null}
                    label={conversationLabel(conversation)}>
                  <ConnectionPersonAvatar personRef={conversation.peerPersonRef}
                    label={conversationLabel(conversation)}
                    photoUrl={conversation.peerPhotoUrl}
                    size="list"
                    className={styles.conversationAvatar}
                  />
                  </PeerProfileLink>
                  <span className={styles.conversationCopy}>
                    <span className={styles.conversationName}>
                      {conversationLabel(conversation)}
                    </span>
                    {email ? <span className="text-xs text-muted-foreground">{email}</span> : null}
                    <span className={styles.conversationPreview}>
                      {(() => {
                        const rowDraft = !active && userId
                          ? (drafts.current.get(directMessageDraftScope(userId, "conversation", conversation.id))
                              ?? (conversation.peerPersonRef
                                ? drafts.current.get(directMessageDraftScope(userId, "person", conversation.peerPersonRef))
                                : undefined)
                              ?? "").trim()
                          : "";
                        if (rowDraft) {
                          return (
                            <span>
                              <strong className="font-semibold text-destructive">Draft: </strong>
                              {rowDraft}
                            </span>
                          );
                        }
                        return (
                          <>
                            {!(active && pendingOutgoing) && conversation.latestMessage?.senderIsViewer && !conversation.latestMessage.deletedForEveryoneAt && !conversation.latestMessageRemoval
                              ? <MessageDeliveryStatus message={conversation.latestMessage} className={styles.inboxDeliveryState} /> : null}
                            <span>
                              {active && pendingOutgoing ? (
                                `${sending ? "Sending" : "Not confirmed"}: ${pendingOutgoing.content || pendingOutgoing.attachment?.name || "Attachment"}`
                              ) : (
                                <DirectMessageInboxLocationPreview
                                  content={conversation.latestMessageRemoval || conversation.latestMessage?.deletedForEveryoneAt ? "" : conversation.latestMessage?.content ?? ""}
                                  senderIsViewer={Boolean(conversation.latestMessage?.senderIsViewer)}
                                  fallback={conversationPreview(conversation)}
                                />
                              )}
                            </span>
                          </>
                        );
                      })()}
                    </span>
                  </span>
                  <span className={styles.conversationMeta}>
                    <time dateTime={lastMessageAt || undefined}>
                      {formatConversationTime(lastMessageAt)}
                    </time>
                    {conversation.pinnedAt && !conversation.archivedAt ? (
                      <Pin
                        weight="fill"
                        className="h-3 w-3 text-muted-foreground"
                        aria-label="Pinned chat"
                      />
                    ) : null}
                    {conversation.muted ? (
                      <BellOff
                        className="h-3 w-3 text-muted-foreground"
                        aria-label="Muted chat"
                      />
                    ) : null}
                    {conversation.unreadCount > 0 ? (
                      <span className={styles.unreadCount} aria-label={`${conversation.unreadCount} unread`}>
                        {conversation.unreadCount > 99 ? "99+" : conversation.unreadCount}
                      </span>
                    ) : null}
                  </span>
                </DirectMessageInboxRow>
              );
            })}
            {normalizedInboxSearch && !isFilteredInbox ? <section aria-label="Connected people" className="px-3 py-2">
              {connectedPeople.length ? <h2 className="mb-2 text-xs text-muted-foreground">Connected people</h2> : null}
              {connectedSearch.loading ? <p role="status" className="text-sm text-muted-foreground">Searching connections</p> : null}
              {connectedSearch.tooLong ? <p role="status" className="text-sm text-muted-foreground">Use up to 160 characters to find connected people.</p> : null}
              {connectedSearch.error ? <p role="status" className="text-sm text-muted-foreground">Connections could not be searched.</p> : null}
              {connectedPeople.map(person => {
                const name = person.displayName || "Connection";
                const email = inboxChoiceDetails.get(`person:${person.userId}`);
                return <PersonSelectionSurface key={person.userId} className={styles.newChatPerson} aria-label={`Message ${name}${email ? `, ${email}` : ""}`}
                  disabled={!person.publicPersonRef} onClick={() => openConnectedPerson(person)}>
                  <ConnectionPersonAvatar userId={person.userId} label={name} photoUrl={person.photoUrl} size="list" />
                  <span><span className="block">{name}</span>{email ? <span className="block text-xs text-muted-foreground">{email}</span> : null}
                    {!person.publicPersonRef ? <span className="block text-xs text-muted-foreground">Profile unavailable</span> : null}</span>
                </PersonSelectionSurface>;
              })}
              {connectedSearch.hasMore || connectedSearch.error ? <Button type="button" variant="none" effect="fade" className={quietStyles.action}
                disabled={connectedSearch.loading} onClick={connectedSearch.loadMore}>{connectedSearch.error ? "Retry connection search" : "Load more connections"}</Button> : null}
            </section> : null}
            {listNextCursor ? <div className={styles.emptyInbox}>
              {(isFilteredInbox ? filterPending : loadingInboxPage) ? <p role="status">{normalizedInboxSearch ? "Searching remaining chats" : "Loading more chats"}</p> : null}
              {!isFilteredInbox && inboxPageError ? <p role="status">{inboxPageError}</p> : null}
              <Button type="button" variant="none" effect="fade" className={cn(styles.newChatAction, quietStyles.action)}
                disabled={isFilteredInbox ? filterPending : loadingInboxPage || refreshingInbox} onClick={() => { if (isFilteredInbox) void loadMoreFilteredInbox(); else void loadInboxPage(); }}>
                {(isFilteredInbox ? filterError : inboxPageError) ? "Retry loading chats" : "Load more chats"}
              </Button>
            </div> : null}
          </nav>
          </>
          )}
        </aside>
        <section className={styles.thread} aria-label="Conversation" aria-live="polite">
          {!hasRouteSelection ? (
            <section className={styles.selectThread} aria-label="Select a conversation">
              <EmptyState
                className={styles.emptyCard}
                icon={
                  <svg
                    viewBox="0 0 140 124"
                    fill="none"
                    className={styles.emptyCardIllustration}
                    aria-hidden="true"
                  >
                    <defs>
                      <radialGradient id="dm-empty-ground-shadow" cx="50%" cy="50%" r="50%">
                        <stop offset="0%" stopColor="#8FAFD6" stopOpacity="0.38" />
                        <stop offset="55%" stopColor="#A8C4E5" stopOpacity="0.16" />
                        <stop offset="100%" stopColor="#8FAFD6" stopOpacity="0" />
                      </radialGradient>
                      <linearGradient id="dm-empty-back-fill" x1="68" y1="36" x2="122" y2="96" gradientUnits="userSpaceOnUse">
                        <stop offset="0%" stopColor="#EBF4FF" />
                        <stop offset="45%" stopColor="#D4E6FF" />
                        <stop offset="100%" stopColor="#B0D0FF" />
                      </linearGradient>
                      <linearGradient id="dm-empty-back-rim" x1="72" y1="34" x2="122" y2="98" gradientUnits="userSpaceOnUse">
                        <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.95" />
                        <stop offset="50%" stopColor="#C6DFFF" stopOpacity="0.65" />
                        <stop offset="100%" stopColor="#8CB8F8" stopOpacity="0.85" />
                      </linearGradient>
                      <radialGradient id="dm-empty-back-specular" cx="35%" cy="24%" r="55%">
                        <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.85" />
                        <stop offset="65%" stopColor="#FFFFFF" stopOpacity="0.15" />
                        <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
                      </radialGradient>
                      <linearGradient id="dm-empty-front-fill" x1="28" y1="12" x2="86" y2="86" gradientUnits="userSpaceOnUse">
                        <stop offset="0%" stopColor="#38A3FF" />
                        <stop offset="38%" stopColor="#0D7CFF" />
                        <stop offset="78%" stopColor="#005CE6" />
                        <stop offset="100%" stopColor="#0045B5" />
                      </linearGradient>
                      <radialGradient id="dm-empty-front-gloss" cx="46%" cy="18%" r="52%">
                        <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.58" />
                        <stop offset="45%" stopColor="#9CD2FF" stopOpacity="0.2" />
                        <stop offset="100%" stopColor="#2997FF" stopOpacity="0" />
                      </radialGradient>
                      <linearGradient id="dm-empty-front-rim" x1="24" y1="12" x2="84" y2="86" gradientUnits="userSpaceOnUse">
                        <stop offset="0%" stopColor="#8AD0FF" stopOpacity="0.9" />
                        <stop offset="45%" stopColor="#2997FF" stopOpacity="0.35" />
                        <stop offset="100%" stopColor="#003899" stopOpacity="0.7" />
                      </linearGradient>
                      <radialGradient id="dm-empty-dot" cx="38%" cy="32%" r="65%">
                        <stop offset="0%" stopColor="#FFFFFF" />
                        <stop offset="65%" stopColor="#F2F7FF" />
                        <stop offset="100%" stopColor="#C8DCFA" />
                      </radialGradient>
                      <filter id="dm-empty-front-shadow" x="0" y="0" width="130" height="115" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
                        <feDropShadow dx="2" dy="6" stdDeviation="5" floodColor="#004EC2" floodOpacity="0.24" />
                      </filter>
                      <filter id="dm-empty-back-shadow" x="45" y="25" width="95" height="90" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
                        <feDropShadow dx="0" dy="4" stdDeviation="4" floodColor="#5B8AD0" floodOpacity="0.16" />
                      </filter>
                      <filter id="dm-empty-dot-shadow" x="-30%" y="-30%" width="160%" height="180%">
                        <feDropShadow dx="0" dy="1.4" stdDeviation="1.1" floodColor="#003694" floodOpacity="0.35" />
                      </filter>
                    </defs>
                    <ellipse
                      className={styles.emptyCardShadow}
                      cx="70"
                      cy="112"
                      rx="42"
                      ry="8.5"
                      fill="url(#dm-empty-ground-shadow)"
                    />
                    <g className={styles.emptyCardFloat}>
                      <g filter="url(#dm-empty-back-shadow)">
                        <path
                          d="M93.5 39C74.45 39 59 51.6 59 67.15C59 82.7 74.45 95.3 93.5 95.3C99.05 95.3 104.3 94.22 108.95 92.3C112.95 95.15 117.75 97.4 121.35 98.15C122.45 98.38 123.35 97.3 122.92 96.26C121.55 92.95 120.42 88.82 120.12 85.15C125.05 80.32 128 74.02 128 67.15C128 51.6 112.55 39 93.5 39Z"
                          fill="url(#dm-empty-back-fill)"
                          stroke="url(#dm-empty-back-rim)"
                          strokeWidth="1.4"
                        />
                        <ellipse cx="95" cy="53" rx="22" ry="10" fill="url(#dm-empty-back-specular)" />
                      </g>
                      <g filter="url(#dm-empty-front-shadow)">
                        <path
                          d="M57 12C33.25 12 14 27.68 14 47.02C14 55.62 17.8 63.5 24.1 69.58C23.62 74.32 22.05 79.45 20.12 83.48C19.55 84.66 20.62 85.98 21.9 85.68C26.75 84.55 33.1 81.82 38.28 78.32C44.02 80.72 50.36 82.05 57 82.05C80.75 82.05 100 66.37 100 47.02C100 27.68 80.75 12 57 12Z"
                          fill="url(#dm-empty-front-fill)"
                          stroke="url(#dm-empty-front-rim)"
                          strokeWidth="1.35"
                        />
                        <path
                          d="M57 15.2C36.6 15.2 20.5 27.4 18.8 43.2C26.5 33.8 40.6 28.8 57 28.8C73.4 28.8 87.5 33.8 95.2 43.2C93.5 27.4 77.4 15.2 57 15.2Z"
                          fill="url(#dm-empty-front-gloss)"
                        />
                        <path
                          d="M36 74.8C42.2 77.6 49.4 79.1 57 79.1C76.5 79.1 92.6 67.8 96.4 53C91.5 65.5 76.2 75.8 57 75.8C49.5 75.8 42.3 75.4 36 74.8Z"
                          fill="#62BCFF"
                          fillOpacity="0.28"
                        />
                        <g filter="url(#dm-empty-dot-shadow)">
                          <circle cx="38.5" cy="47.2" r="5.3" fill="url(#dm-empty-dot)" />
                          <circle cx="57" cy="47.2" r="5.3" fill="url(#dm-empty-dot)" />
                          <circle cx="75.5" cy="47.2" r="5.3" fill="url(#dm-empty-dot)" />
                        </g>
                      </g>
                    </g>
                  </svg>
                }
                title="Start a conversation"
                action={
                  <AppButton size="flow" aria-label="Start a new chat" onClick={openNewChat}>
                    <FilePenLine className="size-4" aria-hidden="true" />
                    New chat
                  </AppButton>
                }
              />
            </section>
          ) : null}
          {hasRouteSelection ? (
            <>
              <header className={styles.threadHeader} data-search-open={messageSearchOpen || undefined} data-message-call-focus-anchor tabIndex={-1}>
                <div className={styles.threadHeaderContent}>
                  <ShellActionSurface
                    className={cn(styles.backButton, "!size-11")}
                    aria-label="Back to messages"
                    title="Back to messages"
                    onClick={backToConnections}
                  >
                    <ArrowLeft className="h-5 w-5" aria-hidden="true" />
                  </ShellActionSurface>
                  <PeerProfileLink href={pendingSelection ? null : peerProfileHref} label={selectedLabel} className={styles.threadIdentity}>
                    <span className={styles.peerProfileLink}>
                    <ConnectionPersonAvatar
                      label={selectedLabel}
                      photoUrl={peerPhotoUrl}
                      size="list"
                      className={styles.threadAvatar}
                    />
                    </span>
                    <div className={styles.threadTitle}>
                      <h2 title={selectedLabel}>{selectedLabel}</h2>
                      <p
                        className={styles.threadStatus}
                        title={isCurrentRead && thread.canSend ? "Connected on One. You can message each other directly." : undefined}
                      >
                        {isCurrentRead ? thread.canSend ? "Connected" : "Messaging unavailable" : "\u00a0"}
                      </p>
                    </div>
                  </PeerProfileLink>
                  <div className={styles.threadHeaderActions}>
                    {messageSearchOpen ? (
                      <label className={styles.threadSearchField}>
                        <Search className="h-4 w-4" aria-hidden="true" />
                        <span className="sr-only">Search messages</span>
                        <input
                          autoFocus
                          type="search"
                          value={messageSearchQuery}
                          onChange={(event) => { setMessageSearchQuery(event.target.value); setMessageSearchTarget(null); }}
                          placeholder="Search messages"
                          aria-label="Search messages"
                          aria-describedby={messageSearchSummary ? "direct-message-search-status" : undefined}
                          onKeyDown={(event) => {
                            if (event.key === "Escape") {
                              setMessageSearchOpen(false);
                              setMessageSearchQuery("");
                            } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                              event.preventDefault();
                              moveMessageSearch(event.shiftKey ? -1 : 1);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className={styles.threadSearchClear}
                          aria-label="Close message search"
                          title="Close message search"
                          onClick={() => {
                            setMessageSearchOpen(false);
                            setMessageSearchQuery("");
                          }}
                        >
                          <X className="h-4 w-4" aria-hidden="true" />
                        </button>
                      </label>
                    ) : null}
                    <DirectCallTrigger conversationId={thread.conversation?.id ?? null}
                      personRef={thread.peerPersonRef} peerName={selectedLabel}
                      canCall={lane === "people" && canCompose && !recordingVoice && !blockingLayer}
                      className={styles.headerAction ?? ""} />
                    <button
                      type="button"
                      className={styles.headerAction}
                      aria-label="Media, links, and docs"
                      title="Media, links, and docs"
                      disabled={pendingSelection}
                      onClick={() => {
                        setMediaGalleryDirectItem(null);
                        setMediaGalleryTab("media");
                        setMediaGalleryOpen(true);
                      }}
                    >
                      <ImageIcon className="h-5 w-5" aria-hidden="true" />
                    </button>
                    {!messageSearchOpen ? (
                      <button
                        type="button"
                        className={styles.headerAction}
                        aria-label="Search messages"
                        title="Search messages"
                        disabled={pendingSelection}
                        onClick={() => setMessageSearchOpen(true)}
                      >
                        <Search className="h-5 w-5" aria-hidden="true" />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={cn(styles.headerAction, contactInfoOpen && styles.headerActionActive)}
                      aria-label="Contact info"
                      aria-pressed={contactInfoOpen}
                      title="Contact info"
                      disabled={pendingSelection}
                      onClick={() => setContactInfoOpen((value) => !value)}
                    >
                      <Info className="h-5 w-5" aria-hidden="true" />
                    </button>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          className={styles.headerAction}
                          aria-label="Chat options"
                          title="Chat options"
                          disabled={pendingSelection}
                        >
                          <MoreVertical className="h-5 w-5" aria-hidden="true" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent
                        align="end"
                        sideOffset={6}
                        className={styles.inboxOverflowMenu}
                        data-one-type-scale="16-14-12"
                        data-messages-type-scale
                      >
                        <DropdownMenuItem onSelect={() => setContactInfoOpen((value) => !value)}>
                          <Info className="h-4 w-4" aria-hidden="true" />
                          <span>{contactInfoOpen ? "Close contact info" : "Contact info"}</span>
                        </DropdownMenuItem>
                        {activeThreadConversation ? (
                          <>
                            <DropdownMenuItem onSelect={() => void updateChatPreference(activeThreadConversation, { pinned: !activeThreadConversation.pinnedAt })}>
                              {activeThreadConversation.pinnedAt ? <PinOff className="h-4 w-4" aria-hidden="true" /> : <Pin className="h-4 w-4" aria-hidden="true" />}
                              <span>{activeThreadConversation.pinnedAt ? "Unpin chat" : "Pin chat"}</span>
                            </DropdownMenuItem>
                            <DropdownMenuItem onSelect={() => void updateChatPreference(activeThreadConversation, { archived: !activeThreadConversation.archivedAt })}>
                              <Archive className="h-4 w-4" aria-hidden="true" />
                              <span>{activeThreadConversation.archivedAt ? "Unarchive chat" : "Archive chat"}</span>
                            </DropdownMenuItem>
                            <DropdownMenuItem onSelect={backToConnections}>
                              <X className="h-4 w-4" aria-hidden="true" />
                              <span>Close chat</span>
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant="destructive"
                              onSelect={() => {
                                if (!userId || !activeThreadConversation) return;
                                setChatDeleteRequest({ ownerId: userId, conversation: activeThreadConversation });
                              }}
                            >
                              <Trash2 className="h-4 w-4" aria-hidden="true" />
                              <span>Delete chat</span>
                            </DropdownMenuItem>
                          </>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                    {profileAction ? <span className={styles.threadProfileAction}>{profileAction}</span> : null}
                  </div>
                </div>
              </header>

              {pinnedMessage ? (
                <DirectMessagePinnedBanner
                  message={pinnedMessage}
                  peerLabel={selectedLabel}
                  onJump={(messageId) => void jumpToOriginal(messageId)}
                  onUnpin={togglePinMessage}
                />
              ) : null}

              {messageSearchSummary ? (
                <div className={styles.threadSearchResults} role="group" aria-label="Message search results">
                  <output id="direct-message-search-status" className={styles.threadSearchCount} aria-live="polite">{messageSearchSummary}</output>
                  <div className={styles.threadSearchNavigation}>
                    <button type="button" className={styles.threadSearchClear} aria-label="Previous match" disabled={messageSearchMatches.length < 2}
                      onPointerDown={event => event.preventDefault()} onClick={() => moveMessageSearch(-1)}>
                      <ChevronUp className="h-4 w-4" aria-hidden="true" />
                    </button>
                    <button type="button" className={styles.threadSearchClear} aria-label="Next match" disabled={messageSearchMatches.length < 2}
                      onPointerDown={event => event.preventDefault()} onClick={() => moveMessageSearch(1)}>
                      <ChevronDown className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ) : null}

              <div
                className={styles.messageList}
                ref={messageListRef}
                data-testid="direct-message-list"
                role="log"
                aria-busy={pendingSelection}
                aria-live={atBottom && foreground() ? "polite" : "off"}
                onScroll={(event) => {
                  const node = event.currentTarget;
                  const previous = scrollMetrics.current;
                  // Image layout can dispatch scroll before its load callback.
                  // Keep an existing bottom pin; an upward reader scroll still wins.
                  if (atBottomRef.current && !scrollingToBottomRef.current && !prependPosition.current && previous &&
                      node.scrollHeight > previous.height && node.scrollTop + 1 >= previous.top) {
                    node.scrollTop = node.scrollHeight;
                  }
                  const next = node.scrollHeight - node.scrollTop - node.clientHeight <= 8;
                  const scrolledUp = Boolean(previous && node.scrollTop < previous.top - 1);
                  scrollMetrics.current = { top: node.scrollTop, height: node.scrollHeight };
                  if (scrollingToBottomRef.current) {
                    if (next || scrolledUp) {
                      scrollingToBottomRef.current = false;
                    } else {
                      return;
                    }
                  }
                  const wasAtBottom = atBottomRef.current;
                  atBottomRef.current = next;
                  if (next !== wasAtBottom) setAtBottom(next);
                  if (next && !wasAtBottom) setReadRevision((value) => value + 1);
                }}
                aria-label={`${selectedLabel} message feed`}
              >
                {coldHistoryPending ? <div role="status" aria-label="Loading message history" className="space-y-3 p-4">
                  <span className="sr-only">Loading message history</span>
                  <div aria-hidden="true" className="h-10 w-2/3 rounded-2xl bg-muted" />
                  <div aria-hidden="true" className="ml-auto h-10 w-1/2 rounded-2xl bg-muted" />
                  <div aria-hidden="true" className="h-10 w-2/3 rounded-2xl bg-muted" />
                </div> : null}
                {threadError && !thread.disconnectedNotice ? (
                  <div className={styles.threadError} role="alert">
                    <p>{threadError}</p>
                    <Button
                      type="button"
                      variant="none"
                      effect="fade"
                      className={quietStyles.action}
                      onClick={() => void loadThread()}
                    >
                      Try again
                    </Button>
                  </div>
                ) : null}
                {thread.nextBefore ? (
                  <Button
                    type="button"
                    variant="none"
                    effect="fade"
                    className={cn(styles.loadOlder, quietStyles.action)}
                    disabled={loadingOlder}
                    onClick={() => void loadOlderMessages()}
                  >
                    {loadingOlder ? <span role="status">Loading</span> : normalizedMessageSearch ? "Search older messages" : "Load older messages"}
                  </Button>
                ) : null}
                {!pendingSelection && messages.length === 0 && thread.disconnectedNotice ? (
                  <div className={styles.emptyThread} role="status">
                    <MessageCircle className="h-7 w-7" aria-hidden="true" />
                    <p>{thread.disconnectedNotice}</p>
                    <div className={styles.emptyThreadActions}>
                      <button
                        type="button"
                        className={quietStyles.action}
                        onClick={backToConnections}
                      >
                        Back to messages
                      </button>
                      <Link href={ROUTES.CONNECT} className={quietStyles.action}>
                        Open Connect
                      </Link>
                    </div>
                  </div>
                ) : null}
                {!pendingSelection && visibleMessages.length === 0 && !threadError && !thread.disconnectedNotice ? (
                  <div className={styles.emptyThread}>
                    <MessageCircle className="h-7 w-7" aria-hidden="true" />
                    <p>Start the conversation with {selectedLabel}.</p>
                    {canCompose && !sending && !recordingVoice && !hasUnconfirmedSend ? (
                      <div className={styles.emptyThreadActions}>
                        <button
                          type="button"
                          className={quietStyles.action}
                          onClick={() => composerRef.current?.focus()}
                        >
                          Write a message
                        </button>
                        <button
                          type="button"
                          className={quietStyles.action}
                          disabled={attachmentPickerBusy}
                          onClick={() => void openAttachmentPicker("photo")}
                        >
                          Share photo
                        </button>
                        <button
                          type="button"
                          className={quietStyles.action}
                          disabled={attachmentPickerBusy}
                          onClick={() => void openAttachmentPicker("document")}
                        >
                          Share document
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {visibleMessages.map((message, index) => {
                  const presentationEpoch = operationGeneration.current;
                  const reviewAnother = terminalCardReview(message);
                  const opening = messageMenuOpening.current?.messageId === message.id &&
                    messageMenuOpening.current.conversationId === message.conversationId
                      ? messageMenuOpening.current : null;
                  const openMessageDialog = (action: "info" | SafetyAction) => {
                    if (!opening || opening !== messageMenuOpening.current || opening.generation !== operationGeneration.current ||
                        !isCurrentRead || pendingSelection || blockingLayer) return;
                    messageDialogFocus.current = { opening, scope: messageDialogScope };
                    setMessageDialogSelection({ scope: messageDialogScope, opening, action });
                    setOpenMessageMenu(null);
                  };
                  const pending = message.id === pendingOutgoing?.id;
                  const rowKey = messageRowKeys[index]!;
                  const canSwipeReply = !pending && !message.deletedForEveryoneAt && canCompose && !sending && !hasUnconfirmedSend;
                  return (
                    <div key={rowKey} className={styles.messageFeedItem} data-message-row={rowKey} data-pending-message={pending ? message.id : undefined} data-group-start={index === 0 || visibleMessages[index - 1]?.senderIsViewer !== message.senderIsViewer || isNewMessageDay(message, visibleMessages[index - 1])}>
                      {isNewMessageDay(message, visibleMessages[index - 1]) ? (
                        <div className={styles.messageDateMarker}>
                          <time dateTime={message.createdAt}>
                            {formatMessageFeedMarker(message.createdAt)}
                          </time>
                        </div>
                      ) : null}
                      <article
                        ref={(node) => {
                          if (node) {
                            messageArticleNodesRef.current.set(message.id, node);
                            if (activeMessageActionsRef.current === message.id) {
                              node.setAttribute("data-actions-visible", "true");
                            } else {
                              node.removeAttribute("data-actions-visible");
                            }
                          } else {
                            messageArticleNodesRef.current.delete(message.id);
                          }
                        }}
                        className={cn(
                          swipeStyles.row,
                          "flex w-full items-end gap-2",
                          message.senderIsViewer ? "justify-end" : "justify-start",
                        )}
                        data-chat-message={message.id}
                        data-search-current={message.id === activeSearchMessageId || undefined}
                        aria-current={message.id === activeSearchMessageId ? "true" : undefined}
                        data-message-role={message.senderIsViewer ? "user" : "peer"}
                        data-message-sent-at={message.createdAt}
                        onPointerEnter={(event) => {
                          if (event.pointerType === "mouse" && !openMessageMenu &&
                            !window.matchMedia("(max-width: 767px), (hover: none)").matches) {
                            setActiveMessageActions(message.id);
                          }
                        }}
                        onFocusCapture={() => {
                          if (!openMessageMenu) setActiveMessageActions(message.id);
                        }}
                        onBlurCapture={(event) => {
                          if (!openMessageMenu && !event.currentTarget.matches(":hover") &&
                            !event.currentTarget.contains(event.relatedTarget)) {
                            setActiveMessageActions((current) =>
                              current === message.id ? null : current,
                            );
                          }
                        }}
                        onPointerDownCapture={messageLongPress.resetClick}
                        onClickCapture={(event) => {
                          messageLongPress.consumeClick(event);
                          messageSwipeReply.consumeClick(event);
                        }}
                        onPointerDown={(event) => {
                          if (pending) return;
                          messageLongPress.start(event, () => openMessageActions(message));
                          if (canSwipeReply) {
                            messageSwipeReply.start(
                              event,
                              () => startSwipeReply(message),
                              messageLongPress.cancel,
                            );
                          }
                        }}
                        onPointerMove={(event) => {
                          messageLongPress.move(event);
                          messageSwipeReply.move(event);
                        }}
                        onPointerUp={(event) => {
                          messageLongPress.cancel();
                          messageSwipeReply.end(event);
                        }}
                        onPointerCancel={(event) => {
                          messageLongPress.cancel();
                          messageSwipeReply.cancel(event);
                        }}
                        onPointerLeave={(event) => {
                          messageLongPress.cancel();
                          if (event.pointerType === "mouse" && !openMessageMenu &&
                            !event.currentTarget.contains(document.activeElement)) {
                            setActiveMessageActions((current) =>
                              current === message.id ? null : current,
                            );
                          }
                        }}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          messageLongPress.cancel();
                          messageSwipeReply.reset();
                          if (!pending && !pendingSelection && !blockingLayer) openMessageActions(message);
                        }}
                      >
                        {canSwipeReply ? <SwipeReplyBadge /> : null}
                        {!message.senderIsViewer ? (
                          <PeerProfileLink href={peerProfileHref} label={selectedLabel} className={styles.messageProfileLink}>
                          <ConnectionPersonAvatar
                            label={selectedLabel}
                            photoUrl={peerPhotoUrl}
                            size="list"
                            className={styles.messagePeerAvatar}
                          />
                          </PeerProfileLink>
                        ) : null}
                        <div
                          className={cn(
                            styles.messageCluster,
                            "group relative flex min-w-0 items-end gap-1",
                            message.senderIsViewer && "flex-row-reverse",
                          )}
                        >
                          <div className={styles.messageContent}>
                            <div className={styles.messageBubbleWrap}>
                              <OneChatBubble
                                data-chat-bubble="true"
                                data-photo-message={!message.deletedForEveryoneAt && message.attachment?.kind === "photo" || undefined}
                                data-edge-media={(!message.deletedForEveryoneAt && (Boolean(message.attachment) || directMessagePlainText(message.content) === null)) || undefined}
                                tone={message.senderIsViewer ? "user" : "assistant"}
                                className={cn(
                                  styles.messageBubble,
                                  !message.senderIsViewer && styles.peerMessageBubble,
                                  message.deletedForEveryoneAt && styles.deletedMessageBubble,
                                )}
                              >
                                {message.deletedForEveryoneAt ? (
                                  <p className={cn(styles.deletedMessage, styles.messageText)}>This message was deleted.</p>
                                ) : (
                                  <>
                                    {message.forwarded ? (
                                      <span className={styles.forwardedLabel} data-testid="forwarded-message-label">
                                        <ArrowBendUpLeft className="h-3 w-3 shrink-0 -scale-x-100" aria-hidden="true" />
                                        Forwarded
                                      </span>
                                    ) : null}
                                    {message.replyTo ? (
                                      <button type="button" className={styles.replyPreview} aria-label={`Go to original message from ${message.replyTo.senderIsViewer ? "you" : selectedLabel}`}
                                        onClick={() => void jumpToOriginal(message.replyTo!.id)}>
                                        <span>{message.replyTo.senderIsViewer ? "You" : selectedLabel}</span>
                                        <p>{message.replyTo.deletedForEveryoneAt ? "This message was deleted." : <MessageSearchText
                                          text={walletMessagePreview(message.replyTo.content) || "Attachment"}
                                          query={directMessagePlainText(message.replyTo.content) === null ? "" : normalizedMessageSearch}
                                          className={styles.messageSearchHighlight} />}</p>
                                      </button>
                                    ) : null}
                                    {lane === "people" ? <MessageAttachment key={`${userId}:${rowKey}`} message={message} localFile={sentRow(message)?.file} visit={presentationEpoch} admitted={isCurrentRead} isCurrentVisit={() => operationGeneration.current === presentationEpoch && readAdmission.current.admitted && readAdmission.current.lane === "people" && readAdmission.current.ownerId === userId} getIdToken={() => {
                                      if (!user) throw new Error("Sign in to open this attachment.");
                                      return user.getIdToken();
                                    }} onOpenPhoto={(previewUrl) => {
                                      setMediaGalleryDirectItem({ messageId: message.id, previewUrl });
                                      setMediaGalleryTab("media");
                                      setMediaGalleryOpen(true);
                                    }} onPhotoLoad={() => {
                                      const node = messageListRef.current;
                                      if (node && atBottomRef.current) node.scrollTop = node.scrollHeight;
                                      if (node) scrollMetrics.current = { top: node.scrollTop, height: node.scrollHeight };
                                    }} /> : null}
                                    <DirectMessageSharedContent key={rowKey} messageId={message.id} content={message.content} senderIsViewer={message.senderIsViewer} peerPersonRef={thread.peerPersonRef} textClassName={styles.messageText}
                                      requestPresentation={message.requestPresentation}
                                      onRequestAnother={cardActionScope.current.enabled ? () => reviewAnother("question") : undefined}
                                      onShareAgain={cardActionScope.current.enabled ? () => reviewAnother("location") : undefined}
                                      onSearchTextChange={registerSharedCardSearchText}
                                      searchQuery={normalizedMessageSearch} highlightClassName={styles.messageSearchHighlight} />
                                  </>
                                )}
                                  <div className={styles.messageBubbleMeta}>
                                    {!message.deletedForEveryoneAt && starredMessageSet.has(message.id) ? (
                                      <Star
                                        weight="fill"
                                        className="h-3 w-3 shrink-0 text-[color:var(--app-accent)]"
                                        aria-label="Starred"
                                      />
                                    ) : null}
                                    {message.editedAt && !message.deletedForEveryoneAt ? <span>Edited</span> : null}
                                    <span className={styles.messageTimestamp}>
                                      <time
                                        dateTime={message.createdAt}
                                        title={new Date(message.createdAt).toLocaleString()}
                                      >
                                        {formatMessageTime(message.createdAt)}
                                      </time>
                                    </span>
                                    {message.senderIsViewer && !message.deletedForEveryoneAt ? (
                                      pending ? <MessageSendingStatus sending={sending} className={styles.messageDeliveryState} />
                                        : <MessageDeliveryStatus message={message} className={styles.messageDeliveryState} />
                                    ) : null}
                                  </div>
                              </OneChatBubble>
                              {pending ? null : <div className={styles.messageActions} aria-label="Message actions">
                                {!message.deletedForEveryoneAt ? (
                                  <DirectMessageEmojiPicker
                                    messagesLane
                                    label="React to message"
                                    triggerIcon={<Smile className="h-4 w-4" />}
                                    triggerClassName={styles.messageActionButton}
                                    open={openReactionPicker === message.id}
                                    onOpenChange={(open) => {
                                      reactionPickerTarget.current = open ? message.id : null;
                                      if (open) setOpenMessageMenu(null);
                                      setOpenReactionPicker(open ? message.id : null);
                                    }}
                                    onEmojiSelect={(emoji) => saveReaction(message, emoji)}
                                  />
                                ) : null}
                                <DropdownMenu
                                  modal={false}
                                  open={openMessageMenu === message.id}
                                  onOpenChange={(open) => {
                                    if (open) {
                                      openMessageActions(message);
                                    } else setOpenMessageMenu(null);
                                  }}
                                >
                                  <DropdownMenuTrigger asChild>
                                    <button
                                      type="button"
                                      className={styles.messageActionButton}
                                      aria-label="Message options"
                                      aria-expanded={openMessageMenu === message.id}
                                    >
                                      <ChevronDown className="h-4 w-4" aria-hidden="true" />
                                    </button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent
                                    data-one-type-scale="16-14-12"
                                    data-messages-type-scale
                                    key={opening?.sequence ?? 0}
                                    side="top"
                                    align={message.senderIsViewer ? "end" : "start"}
                                    collisionPadding={{ top: 16, right: 12, bottom: 132, left: 12 }}
                                    className={styles.messageMenu}
                                    onCloseAutoFocus={(event) => {
                                      // Settle the menu before handing focus to another surface.
                                      if (!opening || opening.generation !== operationGeneration.current ||
                                          opening !== messageMenuOpening.current) {
                                        event.preventDefault();
                                        return;
                                      }
                                      if (reactionPickerTarget.current === message.id) {
                                        // Closing the sibling menu must not steal focus from the emoji picker.
                                        event.preventDefault();
                                        return;
                                      }
                                      if (messageDialogFocus.current?.opening === opening) {
                                        event.preventDefault();
                                        return;
                                      }
                                      if (editFocus.current?.opening === opening) {
                                        const { message: editMessage } = editFocus.current;
                                        editFocus.current = null;
                                        event.preventDefault();
                                        editDraftGeneration.current += 1;
                                        setMessageActionError(null);
                                        setEditingMessage(editMessage);
                                        setEditingContent(editMessage.content);
                                        setEditLimitError(null);
                                        return;
                                      }
                                      if (forwardFocus.current?.opening === opening) {
                                        const request = forwardFocus.current;
                                        forwardFocus.current = null;
                                        event.preventDefault();
                                        if (request.ownerId === ownerRef.current && request.selection === selectionRef.current &&
                                            isValidatedAuthSessionOwnerCurrent(request.principal) && opening.generation === operationGeneration.current) {
                                          setForwardRequest({ visit: ++forwardVisit.current, message: request.message, ownerId: request.ownerId,
                                            selection: request.selection, generation: opening.generation, principal: request.principal });
                                        }
                                        return;
                                      }
                                      if (replyFocus.current !== opening) return;
                                      replyFocus.current = null;
                                      event.preventDefault();
                                      composerRef.current?.focus();
                                    }}
                                  >
                                    {!message.deletedForEveryoneAt ? (
                                      <>
                                        <MessageReactionMenu onSelect={(emoji) => saveReaction(message, emoji)} onMore={() => {
                                          reactionPickerTarget.current = message.id;
                                          setOpenReactionPicker(message.id);
                                        }} />
                                        <DropdownMenuSeparator />
                                        <DropdownMenuItem disabled={sending || hasUnconfirmedSend} onSelect={() => startReply(message)}>
                                          <ArrowBendUpLeft className="h-[18px] w-[18px] shrink-0 text-muted-foreground" aria-hidden="true" />
                                          <span>Reply</span>
                                        </DropdownMenuItem>
                                        {openMessageMenu === message.id && directMessagePlainText(message.content)?.trim() ? (
                                          <DropdownMenuItem data-voice-control-id="messages-people-copy-text" onSelect={() => { void copyMessageText(message); }}>
                                            <Copy className="h-[18px] w-[18px] shrink-0 text-muted-foreground" aria-hidden="true" />
                                            <span>Copy text</span>
                                          </DropdownMenuItem>
                                        ) : null}
                                        {directMessagePlainText(message.content) !== null &&
                                          (Boolean(message.content.trim()) || Boolean(message.attachment)) ? (
                                          <DropdownMenuItem disabled={!isCurrentRead || pendingSelection || blockingLayer} onSelect={() => startForwarding(message)}>
                                            <Share2 className="h-[18px] w-[18px] shrink-0 text-muted-foreground" aria-hidden="true" />
                                            <span>Forward</span>
                                          </DropdownMenuItem>
                                        ) : null}
                                        <DropdownMenuSeparator />
                                        <DropdownMenuItem onSelect={() => toggleStarMessage(message.id)}>
                                          <Star
                                            weight={starredMessageSet.has(message.id) ? "fill" : "regular"}
                                            className="h-[18px] w-[18px] shrink-0 text-muted-foreground"
                                            aria-hidden="true"
                                          />
                                          <span>{starredMessageSet.has(message.id) ? "Unstar" : "Star"}</span>
                                        </DropdownMenuItem>
                                        <DropdownMenuItem onSelect={() => togglePinMessage(message.id)}>
                                          {bookmarks.pinnedMessageId === message.id ? (
                                            <PinOff className="h-[18px] w-[18px] shrink-0 text-muted-foreground" aria-hidden="true" />
                                          ) : (
                                            <Pin className="h-[18px] w-[18px] shrink-0 text-muted-foreground" aria-hidden="true" />
                                          )}
                                          <span>{bookmarks.pinnedMessageId === message.id ? "Unpin" : "Pin"}</span>
                                        </DropdownMenuItem>
                                        {canEditDirectMessage(message) ? (
                                          <DropdownMenuItem onSelect={() => startEditing(message)}>
                                            <Pencil className="h-[18px] w-[18px] shrink-0 text-muted-foreground" aria-hidden="true" />
                                            <span>Edit</span>
                                          </DropdownMenuItem>
                                        ) : null}
                                        <DropdownMenuSeparator />
                                        <DropdownMenuItem onSelect={() => openMessageDialog("info")}>
                                          <Info className="h-[18px] w-[18px] shrink-0 text-muted-foreground" aria-hidden="true" />
                                          <span>Message info</span>
                                        </DropdownMenuItem>
                                      </>
                                    ) : null}
                                    {!message.senderIsViewer && !message.deletedForEveryoneAt && user && userId && isCurrentRead && !pendingSelection && !blockingLayer
                                      ? <MessageSafetyMenuItems onSelect={openMessageDialog} /> : null}
                                    {!message.deletedForEveryoneAt ? <DropdownMenuSeparator /> : null}
                                    <DropdownMenuItem
                                      variant="destructive"
                                      onSelect={() => {
                                        setOpenMessageMenu(null);
                                        setDeleteRequest({ message, scope: "me" });
                                      }}
                                    >
                                      <Trash2 className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
                                      <span>Delete for me</span>
                                    </DropdownMenuItem>
                                    {message.senderIsViewer && !message.deletedForEveryoneAt ? (
                                      <DropdownMenuItem
                                        variant="destructive"
                                        onSelect={() => {
                                          setOpenMessageMenu(null);
                                          setDeleteRequest({ message, scope: "everyone" });
                                        }}
                                      >
                                        <Trash2 className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
                                        <span>Delete for everyone</span>
                                      </DropdownMenuItem>
                                    ) : null}
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              </div>}
                            </div>
                            {!message.deletedForEveryoneAt && message.reactions?.length ? (
                              <div className={styles.messageReactions} aria-label="Message reactions">
                                {message.reactions.map((reaction) => (
                                  <button
                                    key={reaction.emoji}
                                    type="button"
                                    className={styles.reactionChip}
                                    data-reacted-by-viewer={reaction.reactedByViewer || undefined}
                                    aria-pressed={Boolean(reaction.reactedByViewer)}
                                    title={reaction.reactedByViewer ? "Click to remove your reaction" : "Click to react"}
                                    aria-label={`${reaction.emoji} reaction, ${reaction.count}`}
                                    onClick={() => saveReaction(message, reaction.emoji)}
                                  >
                                    <span className={styles.reactionBadge}>
                                      <span>{reaction.emoji}</span>
                                      <span>{reaction.count}</span>
                                    </span>
                                  </button>
                                ))}
                              </div>
                            ) : null}
                            {messageActionError?.messageId === message.id ? (
                              <p className={styles.messageActionError} role="status">
                                {messageActionError.message}
                              </p>
                            ) : null}
                          </div>
                        </div>
                      </article>
                    </div>
                  );
                })}
                <div ref={bottomRef} className={styles.bottomMarker} />
              </div>

                {!atBottom && messages.length > 0 ? <Button type="button" variant="none" effect="fade" className={cn(styles.latestControl, quietStyles.action)} onClick={() => {
                  atBottomRef.current = true; setAtBottom(true);
                  const list = messageListRef.current;
                  if (list) {
                    const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
                    scrollingToBottomRef.current = behavior === "smooth" && typeof list.scrollTo === "function";
                    if (typeof list.scrollTo === "function") list.scrollTo({ top: list.scrollHeight, behavior });
                    else list.scrollTop = list.scrollHeight;
                  }
                  setReadRevision((value) => value + 1);
                }}><ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />Go to latest messages</Button> : null}
            </>
          ) : null}
                  {lane === "people" ? <AgentDockPortal enabled visible={hasRouteSelection}
                    suppressed={!hasRouteSelection}>
                  <form
                    className={styles.composer}
                    data-one-type-scale="16-14-12"
                    data-messages-type-scale
                    data-direct-message-inbox-composer={!hasRouteSelection || undefined}
                    onSubmit={(event) => void sendDraft(event)}
                  >
                    <input key={`photo:${draftScope}:${lane}`} ref={photoInputRef} hidden type="file" accept="image/jpeg,image/png,image/webp"
                      onChange={(event) => { chooseAttachment(event.target.files?.[0]); event.target.value = ""; }} />
                    <input key={`video:${draftScope}:${lane}`} ref={videoInputRef} hidden type="file" accept="video/mp4,video/webm"
                      onChange={(event) => { chooseAttachment(event.target.files?.[0]); event.target.value = ""; }} />
                    <input key={`document:${draftScope}:${lane}`} ref={documentInputRef} hidden type="file"
                      accept="application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,.pdf,.docx,.txt"
                      onChange={(event) => { chooseAttachment(event.target.files?.[0]); event.target.value = ""; }} />
                    {hasRouteSelection && isCurrentRead && !thread.canSend && messages.length > 0 ? (
                      <div className={styles.readOnlyNotice} role="status">
                        {thread.disconnectedNotice || "Messaging is unavailable for this conversation."}
                      </div>
                    ) : null}
                    {replyingTo && !inTranscript ? (
                      <div className={styles.composerReplyPreview}>
                        <div>
                          <strong>Replying to {replyingTo.senderIsViewer ? "yourself" : selectedLabel}</strong>
                          <span>{replyingTo.deletedForEveryoneAt ? "This message was deleted." : walletMessagePreview(replyingTo.content) || "Attachment"}</span>
                        </div>
                        <button
                          type="button"
                          aria-label="Cancel reply"
                          disabled={sending || hasUnconfirmedSend}
                          onClick={() => { replyDrafts.current.delete(draftScope); setReplyingTo(null); }}
                        >
                          ×
                        </button>
                      </div>
                    ) : null}
                    {attachment && !inTranscript ? <div className={cn(styles.attachmentPreview, attachment.type.startsWith("image/") && styles.photoDraftPreview)} aria-label="Selected attachment">
                      {selectedPhotoUrl ? (
                        // Selected encrypted media stays local until Send; blob URLs cannot use the image optimizer.
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={selectedPhotoUrl} alt="Photo ready to send" />
                      ) : attachment.type.startsWith("image/") ? <span>Preparing photo</span> : <span title={attachment.type === "audio/wav" ? undefined : attachment.name}>{attachment.type === "audio/wav" ? "Voice message" : `${attachment.name}${formatAttachmentBytes(attachment.size) ? ` · ${formatAttachmentBytes(attachment.size)}` : ""}`}</span>}
                      <button type="button" aria-label="Remove attachment" disabled={sending || hasUnconfirmedSend} onClick={() => {
                        if (sendingSelections.current.has(draftScope) || sendAttempts.current.get(draftScope)?.unconfirmed) return;
                        attachmentDrafts.current.delete(draftScope); setAttachment(null); setAttachmentNoticeState(null);
                      }}><X className="h-4 w-4" aria-hidden="true" /></button>
                    </div> : null}
                    {attachment && !inTranscript && attachmentNoticeState?.scope === draftScope ? (
                      <p role="status" className="col-span-full m-0 text-xs text-muted-foreground">
                        {attachmentNoticeState.message}
                      </p>
                    ) : null}
                    <MessageAttachMenu
                      buttonRef={attachButtonRef}
                      busy={attachmentPickerBusy}
                      disabled={sending || recordingVoice || !canCompose || hasUnconfirmedSend}
                      onPick={(kind) => void openAttachmentPicker(kind)}
                      onRequest={(thread.peerPersonRef ?? requestedPersonRef) ? setShareDialogMode : undefined}
                    />
                    <label className="sr-only" htmlFor="direct-message-draft">
                      {attachment && attachment.type !== "audio/wav" ? "Add a caption" : hasRouteSelection ? `Message ${selectedLabel}` : "Message"}
                    </label>
                    <textarea
                      id="direct-message-draft"
                      ref={composerRef}
                      title="Press Enter to send, Shift+Enter for new line"
                      value={composerText}
                      onChange={(event) => {
                        if (event.target.value.length > DIRECT_MESSAGE_MAX_LENGTH) {
                          event.currentTarget.value = drafts.current.get(draftScope) ?? draft;
                          setComposerError(MESSAGE_LIMIT_FEEDBACK);
                          return;
                        }
                        setComposerError(null);
                        persistedDraft.update(event.target.value);
                      }}
                      onPaste={(event) => guardMessagePaste(event, setComposerError)}
                      onBeforeInput={(event) => guardMessageTyping(event, setComposerError)}
                      placeholder={attachment && attachment.type !== "audio/wav" ? "Add a caption" : hasRouteSelection ? `Message ${selectedLabel}` : "Message"}
                      maxLength={DIRECT_MESSAGE_MAX_LENGTH}
                      disabled={!canCompose || recordingVoice}
                      readOnly={sending || hasUnconfirmedSend}
                      rows={1}
                      className={styles.composerInput}
                      aria-describedby="direct-message-length-feedback"
                      data-direct-message-composer-input="true"
                      onFocus={(event) => {
                        const input = event.currentTarget;
                        requestAnimationFrame(() => {
                          input.scrollIntoView?.({ block: "nearest" });
                        });
                      }}
                      onKeyDown={(event) => {
                        if (
                          event.key !== "Enter" ||
                          event.shiftKey ||
                          event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || window.matchMedia("(pointer: coarse)").matches
                        ) {
                          return;
                        }
                        event.preventDefault();
                        if ((draft.trim() || attachment) && !sending) event.currentTarget.form?.requestSubmit();
                      }}
                    />
                    <DirectMessageEmojiPicker
                      messagesLane
                      key={draftScope}
                      anchorToComposer
                      triggerIcon={<Smile className="h-5 w-5" />}
                      restoreTriggerFocusOnSelect={false}
                      disabled={sending || recordingVoice || !canCompose || hasUnconfirmedSend}
                      onEmojiSelect={(emoji) => {
                        if (!canCompose || sending || recordingVoice || hasUnconfirmedSend || ownerRef.current !== userId || selectionRef.current !== routeSelection) return;
                        const input = composerRef.current;
                        const current = drafts.current.get(draftScope) ?? draft;
                        const start = input?.selectionStart ?? current.length;
                        const end = input?.selectionEnd ?? start;
                        const next = `${current.slice(0, start)}${emoji}${current.slice(end)}`;
                        const accepted = next.length <= DIRECT_MESSAGE_MAX_LENGTH;
                        if (accepted) { setComposerError(null); persistedDraft.update(next); }
                        else setComposerError(MESSAGE_LIMIT_FEEDBACK);
                        const generation = selectionGeneration.current;
                        requestAnimationFrame(() => {
                          if (generation !== selectionGeneration.current || ownerRef.current !== userId || selectionRef.current !== routeSelection || composerRef.current !== input) return;
                          input?.focus(); input?.setSelectionRange(accepted ? start + emoji.length : start, accepted ? start + emoji.length : end);
                        });
                      }}
                    />
                    <div className={styles.composerActions}>
                      {!draft.trim() && !attachment && !sending ? hasRouteSelection ? <DirectMessageVoiceRecorder
                        key={`${userId}:${routeSelection}`} disabled={!canCompose || hasUnconfirmedSend} onRecorded={(file) => void sendDraft(undefined, file)} onRecordingChange={setRecordingVoice} onPermissionNotice={setVoicePermissionNotice}
                      /> : <button type="button" className={styles.voiceButton} aria-label="Talk to One" onClick={() => {
                        requestAgentConversationAfterRoute(ROUTES.HOME); router.push(ROUTES.HOME);
                      }}><Mic className="h-5 w-5" aria-hidden="true" /></button> : <button
                        type="submit"
                        className={styles.sendButton}
                        disabled={sending || !canCompose || (!draft.trim() && !attachment)}
                        aria-label={hasUnconfirmedSend ? "Retry" : "Send message"}
                      >
                        {sending ? (
                          <Loader2 className="h-5 w-5 animate-spin motion-reduce:animate-none" />
                        ) : (
                          <Send className="h-5 w-5" aria-hidden="true" />
                        )}
                      </button>}
                    </div>
                    {voicePermissionNotice ? (
                      <div role="alert" className="col-span-full flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs text-foreground">
                        <span>{voicePermissionNotice.message}</span>
                        <span className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            className="font-semibold text-[color:var(--app-accent-deep)] underline underline-offset-2 hover:opacity-80 dark:text-[color:var(--app-accent)]"
                            onClick={voicePermissionNotice.retry}
                          >
                            Try again
                          </button>
                          <button
                            type="button"
                            className="text-muted-foreground hover:text-foreground"
                            aria-label="Dismiss microphone notice"
                            onClick={voicePermissionNotice.dismiss}
                          >
                            Dismiss
                          </button>
                        </span>
                      </div>
                    ) : null}
                    <p id="direct-message-length-feedback" className={composerError || draft.length >= DIRECT_MESSAGE_MAX_LENGTH ? styles.composerError : draft.length >= DIRECT_MESSAGE_MAX_LENGTH * 0.9 ? "col-span-full m-0 text-xs text-muted-foreground" : "sr-only"} role={composerError || draft.length >= DIRECT_MESSAGE_MAX_LENGTH ? "status" : undefined} aria-live="polite">
                      {composerError ?? messageLengthLabel(draft.length)}
                      {hasUnconfirmedSend && !sending ? (
                        <button
                          type="button"
                          className="ml-2 font-medium text-foreground underline underline-offset-2 hover:opacity-80"
                          onClick={() => {
                            sendAttempts.current.delete(draftScope);
                            setUnconfirmedDraft(null);
                            setComposerError(null);
                            persistedDraft.update(draft);
                            composerRef.current?.focus();
                          }}
                        >
                          Discard retry
                        </button>
                      ) : null}
                    </p>
                    {draft && persistedDraft.status ? <span className="sr-only" role="status">{persistedDraft.status}</span> : null}
                  </form>
                  </AgentDockPortal> : null}
              <MessageInfoDialog open={Boolean(selectedDialogMessage && messageDialogSelection?.action === "info")} onOpenChange={open => { if (!open) setMessageDialogSelection(null); }}
                sentAt={selectedDialogMessage?.createdAt} editedAt={selectedDialogMessage?.editedAt}
                receipt={selectedDialogMessage?.senderIsViewer ? { kind: "people", delivered: Boolean(selectedDialogMessage.deliveredAt), deliveredAt: selectedDialogMessage.deliveryAcknowledgedAt, readAt: selectedDialogMessage.readAt } : undefined}
                onCloseAutoFocus={restoreMessageFocus} />
              {selectedDialogMessage && messageDialogSelection && messageDialogSelection.action !== "info" && user && userId ? (
                <MessageSafetyDialog key={messageDialogSelection.opening.sequence} kind="direct" ownerId={userId}
                  threadId={selectedDialogMessage.conversationId} messageId={selectedDialogMessage.id} action={messageDialogSelection.action}
                  getToken={() => user.getIdToken()} onClose={() => setMessageDialogSelection(null)} onCloseAutoFocus={restoreMessageFocus}
                  onBlocked={() => {
                    setThread(current => ({ ...current, canSend: false, disconnectedNotice: "You blocked this person." }));
                    void loadThread({ preserveMessages: true });
                  }} />
              ) : null}
              <Dialog modal open={Boolean(editingMessage)} onOpenChange={(open) => {
                if (!open && !savingEdit) { editDraftGeneration.current += 1; setEditingMessage(null); setEditingContent(""); setEditLimitError(null); }
              }}>
                <DialogContent className={styles.editDialog} data-one-type-scale="16-14-12" data-messages-type-scale srDescription="Update the text of your message."
                  onOpenAutoFocus={(event) => {
                    event.preventDefault();
                    const input = editingInputRef.current;
                    if (!input) return;
                    input.focus();
                    input.setSelectionRange(input.value.length, input.value.length);
                  }}>
                  <DialogHeader><DialogTitle>Edit message</DialogTitle></DialogHeader>
                  <label className="sr-only" htmlFor="message-edit-text">Edit message</label>
                  <div className={styles.expandedMessageEditor}>
                  <textarea id="message-edit-text" ref={editingInputRef}
                    value={editingContent} maxLength={DIRECT_MESSAGE_MAX_LENGTH}
                    disabled={savingEdit}
                    className={styles.messageEditInput}
                    aria-describedby="message-edit-length-feedback"
                    onChange={(event) => {
                      if (event.target.value.length > DIRECT_MESSAGE_MAX_LENGTH) {
                        event.currentTarget.value = editingContent;
                        setEditLimitError(MESSAGE_LIMIT_FEEDBACK);
                        return;
                      }
                      editDraftGeneration.current += 1; setEditLimitError(null); setEditingContent(event.target.value);
                    }}
                    onPaste={(event) => guardMessagePaste(event, setEditLimitError)}
                    onBeforeInput={(event) => guardMessageTyping(event, setEditLimitError)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && !window.matchMedia("(pointer: coarse)").matches) {
                        event.preventDefault();
                        saveEdit();
                      }
                    }} />
                  {(() => {
                    const trimmedEdit = editingContent.trim();
                    const editingDisallowed = Boolean(
                      editingMessage &&
                      trimmedEdit &&
                      !canEditDirectMessage({ ...editingMessage, content: trimmedEdit }),
                    );
                    const feedbackText = editingDisallowed
                      ? "Documents and shared request cards cannot be edited in Messages."
                      : editLimitError ?? messageLengthLabel(editingContent.length);
                    const showAlert = Boolean(editingDisallowed || editLimitError || editingContent.length >= DIRECT_MESSAGE_MAX_LENGTH);
                    return <>
                      <p id="message-edit-length-feedback" className={showAlert ? "m-0 text-xs text-destructive" : editingContent.length >= DIRECT_MESSAGE_MAX_LENGTH * 0.9 ? "m-0 text-xs text-muted-foreground" : "sr-only"} role={showAlert ? "status" : undefined} aria-live="polite">
                        {feedbackText}
                      </p>
                      <div className={styles.messageEditActions}>
                        <Button disabled={savingEdit} onClick={() => { editDraftGeneration.current += 1; setEditingMessage(null); setEditingContent(""); setEditLimitError(null); }}>Cancel</Button>
                        <Button variant="blue-gradient" disabled={savingEdit || !trimmedEdit || trimmedEdit === (editingMessage?.content ?? "").trim() || editingContent.length > DIRECT_MESSAGE_MAX_LENGTH || editingDisallowed} onClick={saveEdit}>{savingEdit ? <span role="status">Saving</span> : "Save"}</Button>
                      </div>
                    </>;
                  })()}
                  </div>
                </DialogContent>
              </Dialog>
              <AlertDialog
                open={Boolean(deleteRequest)}
                onOpenChange={(open) => {
                  if (!open && !deletingMessage) setDeleteRequest(null);
                }}
              >
                <TaskAlertDialogContent taskSize="confirm" data-one-type-scale="16-14-12" data-messages-type-scale>
                  <AlertDialogHeader>
                    <AlertDialogTitle>
                      {deleteRequest?.scope === "everyone"
                        ? "Delete for everyone?"
                        : "Delete this message?"}
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                      {deleteRequest?.scope === "everyone"
                        ? "This removes the message for both people in this conversation."
                        : "This removes the message from your view of this conversation."}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel size="standard" disabled={deletingMessage}>No, keep it</AlertDialogCancel>
                    <AlertDialogAction size="standard" variant="destructive" disabled={deletingMessage} onClick={(event) => { event.preventDefault(); confirmDelete(); }}>
                      {deletingMessage ? <span role="status">Deleting</span> : "Yes, delete"}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </TaskAlertDialogContent>
              </AlertDialog>
        </section>
        {lane === "people" && hasRouteSelection && contactInfoPresent ? (
          <aside
            className={styles.contactInfoDrawer}
            aria-label="Contact info"
            aria-hidden={!contactInfoOpen || undefined}
            data-open={contactInfoVisible ? "true" : "false"}
            onTransitionEnd={(event) => {
              if (event.target === event.currentTarget && !contactInfoOpen) {
                setContactInfoPresent(false);
              }
            }}
          >
            <header className={styles.contactInfoHeader}>
              {contactInfoSubView === "media" ? (
                <div className={styles.contactInfoHeaderLeft}>
                  <button
                    type="button"
                    className={styles.contactInfoClose}
                    aria-label="Back to contact info"
                    onClick={() => setContactInfoSubView("main")}
                  >
                    <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                  </button>
                  <h2>Media, links and docs</h2>
                </div>
              ) : (
                <h2>Contact info</h2>
              )}
              <button
                type="button"
                className={styles.contactInfoClose}
                aria-label="Close contact info"
                onClick={() => {
                  setContactInfoSubView("main");
                  setContactInfoMediaTab("media");
                  setContactInfoOpen(false);
                }}
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </header>
            {contactInfoSubView === "media" ? (
              <div className={styles.contactInfoBody}>
                <SegmentedTabs
                  tabSetId="contact-info-media"
                  variant="compact"
                  value={contactInfoMediaTab}
                  onValueChange={(next) => setContactInfoMediaTab(next as "media" | "docs" | "links")}
                  ariaLabel="Media, docs and links"
                  options={[...CONTACT_INFO_MEDIA_TABS]}
                />
                <SwipeViews
                  tabSetId="contact-info-media"
                  options={CONTACT_INFO_MEDIA_TABS}
                  activeValue={contactInfoMediaTab}
                  onSelectionChange={(next) => setContactInfoMediaTab(next as "media" | "docs" | "links")}
                  panelInset="none"
                  heightMode="active"
                  viewportMinHeight="auto"
                >
                  <div className={styles.contactInfoPane}>
                    {contactInfoMedia.media.length === 0 ? (
                      <p className={styles.contactInfoEmpty}>No shared media yet.</p>
                    ) : (
                      <>
                        {contactInfoMedia.media.slice(0, contactInfoMediaList.count).map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            className={styles.contactInfoItem}
                            onClick={() => {
                              if (item.attachment.kind === "photo") {
                                setMediaGalleryDirectItem({ messageId: item.messageId, previewUrl: null });
                                setMediaGalleryTab("media");
                                setMediaGalleryOpen(true);
                                return;
                              }
                              if (typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches) {
                                setContactInfoOpen(false);
                              }
                              void jumpToOriginal(item.messageId);
                            }}
                          >
                            <span className={styles.contactInfoItemLabel}>
                              {item.attachment.name || item.caption || "Shared media"}
                            </span>
                            <time dateTime={item.createdAt}>{formatMessageTime(item.createdAt)}</time>
                          </button>
                        ))}
                        <LongListEnd
                          shown={contactInfoMediaList.count}
                          hasMore={contactInfoMediaList.hasMore}
                          onMore={contactInfoMediaList.showMore}
                        />
                      </>
                    )}
                  </div>
                  <div className={styles.contactInfoPane}>
                    {contactInfoMedia.docs.length === 0 ? (
                      <p className={styles.contactInfoEmpty}>No shared documents yet.</p>
                    ) : (
                      <>
                        {contactInfoMedia.docs.slice(0, contactInfoDocsList.count).map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            className={styles.contactInfoItem}
                            onClick={() => {
                              if (typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches) {
                                setContactInfoOpen(false);
                              }
                              void jumpToOriginal(item.messageId);
                            }}
                          >
                            <span className={styles.contactInfoItemLabel}>{item.name || "Shared document"}</span>
                            <time dateTime={item.createdAt}>{formatMessageTime(item.createdAt)}</time>
                          </button>
                        ))}
                        <LongListEnd
                          shown={contactInfoDocsList.count}
                          hasMore={contactInfoDocsList.hasMore}
                          onMore={contactInfoDocsList.showMore}
                        />
                      </>
                    )}
                  </div>
                  <div className={styles.contactInfoPane}>
                    {contactInfoMedia.links.length === 0 ? (
                      <p className={styles.contactInfoEmpty}>No shared links yet.</p>
                    ) : (
                      <>
                        {contactInfoMedia.links.slice(0, contactInfoLinksList.count).map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            className={styles.contactInfoItem}
                            onClick={() => {
                              if (typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches) {
                                setContactInfoOpen(false);
                              }
                              void jumpToOriginal(item.messageId);
                            }}
                          >
                            <span className={styles.contactInfoItemLabel}>{item.displayUrl || item.url}</span>
                            <time dateTime={item.createdAt}>{formatMessageTime(item.createdAt)}</time>
                          </button>
                        ))}
                        <LongListEnd
                          shown={contactInfoLinksList.count}
                          hasMore={contactInfoLinksList.hasMore}
                          onMore={contactInfoLinksList.showMore}
                        />
                      </>
                    )}
                  </div>
                </SwipeViews>
              </div>
            ) : (
            <div className={styles.contactInfoBody}>
              <div className={styles.contactInfoIdentity}>
                <ConnectionPersonAvatar
                  personRef={thread.peerPersonRef}
                  label={selectedLabel}
                  photoUrl={thread.peerPhotoUrl}
                  size="comfortable"
                  className={styles.contactInfoAvatar}
                />
                <h3>{selectedLabel}</h3>
                <p>{thread.canSend ? "Connected" : "Messaging unavailable"}</p>
              </div>
              {activeThreadConversation ? (
                <div className={styles.contactInfoQuickActions}>
                  <button
                    type="button"
                    className={styles.contactInfoPill}
                    data-active={Boolean(activeThreadConversation.pinnedAt) || undefined}
                    onClick={() => void updateChatPreference(activeThreadConversation, { pinned: !activeThreadConversation.pinnedAt })}
                  >
                    <Pin className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{activeThreadConversation.pinnedAt ? "Pinned" : "Pin"}</span>
                  </button>
                  <button
                    type="button"
                    className={styles.contactInfoPill}
                    data-active={Boolean(activeThreadConversation.favorite) || undefined}
                    onClick={() => void updateChatPreference(activeThreadConversation, { favorite: !activeThreadConversation.favorite })}
                  >
                    <Star className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{activeThreadConversation.favorite ? "Favorited" : "Favorite"}</span>
                  </button>
                  <button
                    type="button"
                    className={styles.contactInfoPill}
                    data-active={Boolean(activeThreadConversation.muted) || undefined}
                    onClick={() => void updateChatPreference(activeThreadConversation, { muted: !activeThreadConversation.muted })}
                  >
                    <BellOff className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{activeThreadConversation.muted ? "Muted" : "Mute"}</span>
                  </button>
                </div>
              ) : null}
              <button
                type="button"
                className={styles.contactInfoSectionButton}
                onClick={() => {
                  setContactInfoMediaTab("media");
                  setContactInfoSubView("media");
                }}
              >
                <span className={styles.contactInfoSectionLabel}>
                  <ImageIcon className="h-4 w-4" aria-hidden="true" />
                  <span>Media, links and docs</span>
                </span>
                <span className={styles.contactInfoSectionMeta}>
                  <span>{contactInfoMedia.media.length + contactInfoMedia.docs.length + contactInfoMedia.links.length}</span>
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </span>
              </button>
              {contactInfoMedia.media.length + contactInfoMedia.docs.length > 0 ? (
                <div className={styles.contactInfoMediaStrip} aria-label="Recent shared media and documents">
                  {[
                    ...contactInfoMedia.media.map((item) => ({ kind: "media" as const, id: item.id, createdAt: item.createdAt, item })),
                    ...contactInfoMedia.docs.map((item) => ({ kind: "doc" as const, id: item.id, createdAt: item.createdAt, item })),
                  ]
                    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
                    .slice(0, 4)
                    .map((entry) => (
                    <button
                      key={entry.id}
                      type="button"
                      className={styles.contactInfoMediaThumb}
                      aria-label={
                        entry.kind === "media"
                          ? `Open ${entry.item.attachment.name || entry.item.caption || "shared media"}`
                          : `Jump to ${entry.item.name || "shared document"}`
                      }
                      onClick={() => {
                        if (entry.kind === "media" && entry.item.attachment.kind === "photo") {
                          setMediaGalleryTab("media");
                          setMediaGalleryDirectItem({ messageId: entry.item.messageId, previewUrl: null });
                          setMediaGalleryOpen(true);
                          return;
                        }
                        if (typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches) {
                          setContactInfoOpen(false);
                        }
                        void jumpToOriginal(entry.item.messageId);
                      }}
                    >
                      {entry.kind === "media" ? (
                        <span className={styles.contactInfoDocThumb} aria-hidden="true">
                          {entry.item.attachment.kind === "video" ? <Play className="h-4 w-4" /> : <ImageIcon className="h-4 w-4" />}
                        </span>
                      ) : (
                        <span className={styles.contactInfoDocThumb} aria-hidden="true">
                          <FileText className="h-4 w-4" />
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              ) : null}
              <SegmentedTabs
                tabSetId="contact-info-shared"
                variant="compact"
                value={contactInfoTab}
                onValueChange={(next) => setContactInfoTab(next as "cards" | "starred")}
                ariaLabel="Shared items"
                options={[...CONTACT_INFO_SHARED_TABS]}
              />
              <SwipeViews
                tabSetId="contact-info-shared"
                options={CONTACT_INFO_SHARED_TABS}
                activeValue={contactInfoTab}
                onSelectionChange={(next) => setContactInfoTab(next as "cards" | "starred")}
                panelInset="none"
                heightMode="active"
                viewportMinHeight="auto"
              >
                <div className={styles.contactInfoPane}>
                  {contactInfoCards.length === 0 ? (
                    <p className={styles.contactInfoEmpty}>No shared cards yet.</p>
                  ) : (
                    <>
                      {contactInfoCards.slice(0, contactInfoCardsList.count).map((msg) => (
                        <button
                          key={msg.id}
                          type="button"
                          className={styles.contactInfoItem}
                          onClick={() => {
                            if (typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches) {
                              setContactInfoOpen(false);
                            }
                            void jumpToOriginal(msg.id);
                          }}
                        >
                          <span className={styles.contactInfoItemLabel}>
                            {msg.attachment?.name || "Shared card"}
                          </span>
                          <time dateTime={msg.createdAt}>{formatMessageTime(msg.createdAt)}</time>
                        </button>
                      ))}
                      <LongListEnd
                        shown={contactInfoCardsList.count}
                        hasMore={contactInfoCardsList.hasMore}
                        onMore={contactInfoCardsList.showMore}
                      />
                    </>
                  )}
                </div>
                <div className={styles.contactInfoPane}>
                  {contactInfoStarred.length === 0 ? (
                    <p className={styles.contactInfoEmpty}>No starred messages yet.</p>
                  ) : (
                    <>
                      {contactInfoStarred.slice(0, contactInfoStarredList.count).map((msg) => (
                        <button
                          key={msg.id}
                          type="button"
                          className={styles.contactInfoItem}
                          onClick={() => {
                            if (typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches) {
                              setContactInfoOpen(false);
                            }
                            void jumpToOriginal(msg.id);
                          }}
                        >
                          <span className={styles.contactInfoItemLabel}>
                            {msg.attachment?.name || directMessagePlainText(msg.content) || "Shared card"}
                          </span>
                          <time dateTime={msg.createdAt}>{formatMessageTime(msg.createdAt)}</time>
                        </button>
                      ))}
                      <LongListEnd
                        shown={contactInfoStarredList.count}
                        hasMore={contactInfoStarredList.hasMore}
                        onMore={contactInfoStarredList.showMore}
                      />
                    </>
                  )}
                </div>
              </SwipeViews>
              {activeThreadConversation ? (
                <div className={styles.contactInfoFooter}>
                  <button
                    type="button"
                    className={styles.contactInfoDelete}
                    onClick={() => {
                      if (!userId || !activeThreadConversation) return;
                      setChatDeleteRequest({ ownerId: userId, conversation: activeThreadConversation });
                    }}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                    <span>Delete chat</span>
                  </button>
                </div>
              ) : null}
            </div>
            )}
          </aside>
        ) : null}
        <CircleMessagesPane active={lane === "circles"} theme={isDark ? "dark" : "light"}
          onThreadOpenChange={setCircleThreadOpen} onCircleCountChange={setCircleCount}
          initialCircleId={restoredSelection?.lane === "circles" ? restoredSelection.circleId : null}
          laneSwitcher={laneSwitcher} profileAction={profileAction} />
      </section>
      <AlertDialog open={Boolean(chatDeleteRequest && chatDeleteRequest.ownerId === userId)}
        onOpenChange={open => { if (!open && !deletingChat) setChatDeleteRequest(null); }}>
        <TaskAlertDialogContent taskSize="confirm" data-one-type-scale="16-14-12" data-messages-type-scale>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this conversation?</AlertDialogTitle>
            <AlertDialogDescription>All messages in this chat will be permanently removed from your device.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="standard" disabled={Boolean(deletingChat)}>Cancel</AlertDialogCancel>
            <AlertDialogAction size="standard" variant="destructive" disabled={Boolean(deletingChat)} onClick={event => { event.preventDefault(); confirmDeleteChat(); }}>
              {deletingChat ? <span role="status">Deleting</span> : "Delete chat"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </TaskAlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={bulkDeleteConfirmOpen && selectMode && selectedChatIds.length > 0}
        onOpenChange={(open) => {
          if (!open && !bulkActionBusy) setBulkDeleteConfirmOpen(false);
        }}
      >
        <TaskAlertDialogContent taskSize="confirm" data-one-type-scale="16-14-12" data-messages-type-scale>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {selectedChatIds.length === 1
                ? "Delete 1 conversation?"
                : `Delete ${selectedChatIds.length} conversations?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              All messages in the selected chats will be permanently removed from your device.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="standard" disabled={bulkActionBusy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              size="standard"
              variant="destructive"
              disabled={bulkActionBusy}
              onClick={(event) => {
                event.preventDefault();
                void confirmDeleteSelectedChats();
              }}
            >
              {bulkActionBusy ? <span role="status">Deleting</span> : "Delete chats"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </TaskAlertDialogContent>
      </AlertDialog>
      <Dialog modal open={newChatOpen} onOpenChange={setNewChatOpen}>
        <TaskDialogContent size="form" aria-modal="true" className={styles.newChatDialog} data-one-type-scale="16-14-12" data-messages-type-scale srDescription="Choose a connection to message.">
          <DialogHeader><DialogTitle>New chat</DialogTitle></DialogHeader>
          <TaskSurfaceBody>
            <input type="search" aria-label="Search connections" placeholder="Search connections"
              className={styles.newChatSearch} value={newChatQuery} onChange={(event) => {
                setNewChatQuery(event.target.value); setNewChatPage(1); setNewChatPeople([]); setNewChatHasMore(false);
              }} />
            <div className={styles.newChatResults}>
              {(newChatLoading || newChatMembershipLoading) && !visibleNewChatPeople.length ? <p role="status">Loading connections</p> : null}
              {newChatError ? <p role="alert">Connections are unavailable. Try your search again.</p> : null}
              {!newChatError && newChatMembershipError ? (
                <div className={styles.newChatEmpty}>
                  <p role="alert">Couldn’t finish checking existing chats.</p>
                  <button
                    type="button"
                    className={quietStyles.action}
                    onClick={() => void loadInboxPage()}
                  >
                    Try again
                  </button>
                </div>
              ) : null}
              {!newChatLoading && !newChatMembershipLoading && !newChatError && !newChatMembershipError && !visibleNewChatPeople.length && !newChatHasMore ? (
                <div className={styles.newChatEmpty}>
                  <p>
                    {!hasNewChatQuery && newChatPeople.length > 0
                      ? "You already have chats with all your connections."
                      : "No connections found."}
                  </p>
                  <Link
                    href={ROUTES.CONNECT}
                    className={quietStyles.action}
                    onClick={() => setNewChatOpen(false)}
                  >
                    Find people in Connect
                  </Link>
                </div>
              ) : null}
              {!newChatLoading && !newChatMembershipLoading && !newChatError && !newChatMembershipError && !visibleNewChatPeople.length && newChatHasMore ? (
                <p role="status">All loaded connections already have a chat.</p>
              ) : null}
              {visibleNewChatPeople.map((person) => <PersonSelectionSurface type="button" key={person.userId} className={styles.newChatPerson}
                aria-label={`Message ${person.displayName || "connection"}${newChatChoiceDetails.has(person.userId) ? `, ${newChatChoiceDetails.get(person.userId)}` : ""}`}
                disabled={!person.publicPersonRef} onClick={() => openConnectedPerson(person)}>
                <ConnectionPersonAvatar
                  userId={person.userId}
                  label={person.displayName || "Connection"}
                  photoUrl={person.photoUrl}
                  verified={person.isRia}
                  fromContacts={person.connectedFromContacts}
                  size="list"
                />
                <span><span className="block">{person.displayName || "Connection"}</span>
                  {newChatChoiceDetails.has(person.userId) ? <span className="block text-xs text-muted-foreground">{newChatChoiceDetails.get(person.userId)}</span> : null}
                </span>
              </PersonSelectionSurface>)}
              {newChatHasMore ? <Button type="button" variant="none" effect="fade" className={cn(styles.newChatMore, quietStyles.action)} disabled={newChatLoading}
                onClick={() => setNewChatPage((page) => page + 1)}>Load more</Button> : null}
            </div>
          </TaskSurfaceBody>
        </TaskDialogContent>
      </Dialog>
      <DirectMessageMediaGalleryDialog
        open={mediaGalleryOpen}
        initialTab={mediaGalleryTab}
        initialViewingMessageId={mediaGalleryDirectItem?.messageId ?? null}
        initialPhotoUrl={mediaGalleryDirectItem?.previewUrl ?? null}
        directViewerMode={Boolean(mediaGalleryDirectItem)}
        onOpenChange={(nextOpen) => {
          setMediaGalleryOpen(nextOpen);
          if (!nextOpen) setMediaGalleryDirectItem(null);
        }}
        peerLabel={selectedLabel}
        messages={admittedMessages}
        starredMessageIds={bookmarks.starredMessageIds}
        onJumpToMessage={(messageId) => void jumpToOriginal(messageId)}
        onToggleStar={toggleStarMessage}
        isCurrentVisit={galleryVisitCurrent}
        loadAttachment={async (message, isCurrent) => {
          const current = () => isCurrent() && galleryVisitCurrent() && message.conversationId === activeConversationId;
          if (!user || !current()) throw new DOMException("Gallery visit expired.", "AbortError");
          const idToken = await user.getIdToken();
          if (!current()) throw new DOMException("Gallery visit expired.", "AbortError");
          const blob = await DirectMessagesService.getAttachment({ idToken, conversationId: message.conversationId,
            messageId: message.id, isEffectCurrent: current });
          if (!current()) throw new DOMException("Gallery visit expired.", "AbortError");
          return blob;
        }}
        onForward={message => {
          if (!galleryVisitCurrent() || !userId || !galleryPrincipal) return;
          const latest = messagesRef.current.find(item => item.id === message.id && item.conversationId === message.conversationId);
          if (!latest || latest.deletedForEveryoneAt || latest.content !== message.content || latest.editedAt !== message.editedAt
            || JSON.stringify(latest.attachment ?? null) !== JSON.stringify(message.attachment ?? null)) return;
          setMediaGalleryOpen(false);
          setForwardRequest({ visit: ++forwardVisit.current, message: latest, ownerId: userId, selection: routeSelection,
            generation: galleryGeneration, principal: galleryPrincipal });
        }}
      />
      {forwardRequest && user && forwardAdmitted ? (
        <DirectMessageForwardDialog key={forwardRequest.visit} open={!forwardRequest.closing}
          vaultUnlocked={vault?.isVaultUnlocked}
          onExited={() => {
            if (forwardRequestRef.current !== forwardRequest) return;
            forwardBusy.current = false;
            setForwardRequest(null);
          }}
          onRestoreFocus={() => {
            if (forwardRequestRef.current !== forwardRequest || !forwardIsCurrent()) return;
            const trigger = messageArticleNodesRef.current.get(forwardRequest.message.id)
              ?.querySelector<HTMLElement>('button[aria-label="Message options"]')
              ?? pageRef.current?.querySelector<HTMLElement>('button[aria-label="Media, links, and docs"]');
            trigger?.focus({ preventScroll: true });
          }}
          message={forwardRequest.message} ownerId={forwardRequest.ownerId} user={user} vaultKey={vault?.vaultKey ?? null}
          isCurrent={forwardIsCurrent} onClose={closeForward} onBusyChange={busy => {
            if (forwardRequestRef.current === forwardRequest) forwardBusy.current = busy;
          }} onSent={result => {
            if (!forwardIsCurrent()) return;
            if (result.conversation.id === thread.conversation?.id) {
              setMessages((current) => mergeMessages(current, [result.message]));
            }
            setInbox((current) => {
              const items = current?.ownerId === forwardRequest.ownerId ? current.items : [];
              const existing = items.find((conversation) => conversation.id === result.conversation.id);
              const withoutConversation = items.filter((conversation) => conversation.id !== result.conversation.id);
              const mergedConversation: DirectMessageConversation = {
                ...(existing ?? {}),
                ...result.conversation,
                pinnedAt: result.conversation.pinnedAt ?? existing?.pinnedAt ?? null,
                archivedAt: result.conversation.archivedAt ?? existing?.archivedAt ?? null,
                muted: result.conversation.muted ?? existing?.muted ?? false,
                favorite: result.conversation.favorite ?? existing?.favorite ?? false,
                latestMessage: result.conversation.latestMessage ?? result.message,
                lastMessageAt: result.conversation.lastMessageAt ?? result.message.createdAt,
              };
              return {
                ownerId: forwardRequest.ownerId,
                items: [mergedConversation, ...withoutConversation],
                nextCursor: current?.ownerId === forwardRequest.ownerId ? current.nextCursor : null,
              };
            });
            dispatchDirectMessagesUpdated({ userId: forwardRequest.ownerId, conversationId: result.conversation.id,
              messageId: result.message.id, source: "send" });
            if (userId === forwardRequest.ownerId) {
              cacheSession.current = DirectMessagesResourceService.beginRequest(forwardRequest.ownerId);
            }
            const targetLabel = conversationLabel(result.conversation);
            const accepted = forwardRequest;
            const epoch = snapshotVaultSessionEpoch();
            const current = () => ownerRef.current === accepted.ownerId && isValidatedAuthSessionOwnerCurrent(accepted.principal)
              && isVaultSessionEpochCurrent(epoch) && operationGeneration.current === accepted.generation;
            forwardFeedbackCleanup.current();
            let notice: string | number | undefined;
            const cancelPaint = afterMessagePaint(() => {
              notice = toast.success(targetLabel && targetLabel !== "Conversation" ? `Forwarded to ${targetLabel}` : "Forwarded to your selected chat", {
                action: { label: "Open chat", onClick: () => {
                  if (ownerRef.current === accepted.ownerId && isValidatedAuthSessionOwnerCurrent(accepted.principal) && isVaultSessionEpochCurrent(epoch))
                    void navigateDirectMessage(router, { conversationId: result.conversation.id });
                } },
              });
            }, current);
            forwardFeedbackCleanup.current = () => { cancelPaint(); if (notice !== undefined) toast.dismiss(notice); };
          }} />
      ) : null}
      {(thread.peerPersonRef ?? requestedPersonRef) && (shareDialogMode === "answer" || shareDialogMode === "question") ? (
        <DirectMessageAnswerRequestDialog
          key={JSON.stringify([userId, thread.peerPersonRef ?? requestedPersonRef, shareDialogMode])}
          open
          presentation={shareDialogMode === "question" ? "question" : "document"}
          onOpenChange={(next) => {
            if (!next) {
              const closingScope = routeSelection;
              const closingOwner = userId;
              setShareDialogMode(null);
              requestAnimationFrame(() => {
                if (ownerRef.current === closingOwner && selectionRef.current === closingScope && readAdmission.current.lane === "people") {
                  attachButtonRef.current?.focus();
                }
              });
            }
          }}
          peerPersonRef={(thread.peerPersonRef ?? requestedPersonRef)!}
          peerDisplayName={selectedLabel}
          onSendOpaqueMessage={sendOpaqueShareMessage}
        />
      ) : null}
      {(thread.peerPersonRef ?? requestedPersonRef) && shareDialogMode === "card-request" ? (
        <DirectMessageCardRequestDialog
          key={JSON.stringify([userId, thread.peerPersonRef ?? requestedPersonRef])}
          open
          onOpenChange={(next) => {
            if (!next) {
              const closingScope = routeSelection;
              const closingOwner = userId;
              setShareDialogMode(null);
              requestAnimationFrame(() => {
                if (ownerRef.current === closingOwner && selectionRef.current === closingScope && readAdmission.current.lane === "people") {
                  attachButtonRef.current?.focus();
                }
              });
            }
          }}
          peerPersonRef={(thread.peerPersonRef ?? requestedPersonRef)!}
          peerDisplayName={selectedLabel}
          onRequested={() => {
            if (!userId) return;
            dispatchDirectMessagesUpdated({ userId, conversationId: thread.conversation?.id ?? null, messageId: null, source: "send" });
          }}
        />
      ) : null}
      {(thread.peerPersonRef ?? requestedPersonRef) && shareDialogMode === "location" ? (
        <DirectMessageLocationShareDialog
          open
          onOpenChange={(next) => {
            if (!next) {
              const closingScope = routeSelection;
              const closingOwner = userId;
              setShareDialogMode(null);
              requestAnimationFrame(() => {
                if (ownerRef.current === closingOwner && selectionRef.current === closingScope && readAdmission.current.lane === "people") {
                  attachButtonRef.current?.focus();
                }
              });
            }
          }}
          peerPersonRef={(thread.peerPersonRef ?? requestedPersonRef)!}
          peerDisplayName={selectedLabel}
          onSendOpaqueMessage={sendOpaqueShareMessage}
        />
      ) : null}
      {(thread.peerPersonRef ?? requestedPersonRef) && shareDialogMode === "wallet" ? (
        <DirectMessageWalletShareDialog
          open
          onOpenChange={(next) => {
            if (!next) {
              const closingScope = routeSelection;
              const closingOwner = userId;
              setShareDialogMode(null);
              requestAnimationFrame(() => {
                if (ownerRef.current === closingOwner && selectionRef.current === closingScope && readAdmission.current.lane === "people") {
                  attachButtonRef.current?.focus();
                }
              });
            }
          }}
          peerPersonRef={(thread.peerPersonRef ?? requestedPersonRef)!}
          peerDisplayName={selectedLabel}
          onShared={() => {
            if (!userId) return;
            dispatchDirectMessagesUpdated({
              userId,
              conversationId: thread.conversation?.id ?? null,
              messageId: null,
              source: "send",
            });
          }}
        />
      ) : null}
      </DirectMessageSharedLedgerProvider>
    </AppPageShell>
  );
}

export { parseSseFrames };
