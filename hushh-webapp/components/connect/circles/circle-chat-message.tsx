"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ArrowBendUpLeft, Check, CheckCheck, ChevronDown, Copy, Info, Pencil, Pin, PinOff, Smile, Star, Trash2 } from "@/components/icons";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { MessageReactionMenu } from "@/components/app-ui/message-reaction-menu";
import { useLongPress } from "@hushh/morphy/ui/hooks/use-long-press";
import { copyToClipboard } from "@/lib/utils/clipboard";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { DirectMessageEmojiPicker } from "@/components/direct-messages/direct-message-emoji-picker";
import { MessageSafetyDialog, MessageSafetyMenuItems, type SafetyAction } from "@/components/direct-messages/message-safety-dialog";
import { MessageInfoDialog } from "@/components/direct-messages/message-info-dialog";
import { OneChatTimeSeparator } from "@/components/agent/chat-message-styles";
import { conversationDayLabel, messagesFormGroup } from "@/components/app-ui/conversation-message";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { CircleChatService, type CircleChatSession } from "@/lib/services/circle-chat-service";
import { beginReaction, reconcileReactions, settleReaction, type ReactionMessage } from "@/lib/direct-messages/reaction-mutation";
import type { ChatContent, ChatMessage } from "@/lib/circle-chat/crypto";
import { MessageSendingStatus } from "@/components/direct-messages/message-sending-status";
import { SwipeReplyBadge } from "@/components/direct-messages/swipe-reply-badge";
import swipeStyles from "@/components/direct-messages/swipe-reply.module.css";
import { useMessageRowSwipe } from "@/components/direct-messages/use-message-row-swipe";
import { ChatImage, ChatSharedFile } from "./circle-chat-media";
import styles from "./circle-chat-message.module.css";
import { connectPersonName } from "@/lib/connections/person-label";

export type OpenChatMessage = ChatMessage & { content: ChatContent | null; failed: boolean; localImage?: File };
export type OutgoingChatMessage = Pick<ChatMessage, "id" | "clientMessageId" | "senderUserId" | "senderName" | "createdAt"> & {
  content: ChatContent; failed: false; localImage?: File; delivery: "sending" | "unconfirmed";
  replyToMessageId?: string;
  receipt?: never; reactions?: never; senderPhotoUrl?: never;
};
type Reaction = NonNullable<ChatMessage["reactions"]>[number];
export type CircleMessageAction = "edit" | "me" | "everyone";

function senderColor(userId: string): number {
  let hash = 0;
  for (const char of userId) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return hash % 6;
}

export const CircleChatMessage = memo(function CircleChatMessage({ message, previous, showDayOverride, session, visible, layoutBlocked, scrollRoot, messagesLane = false, onMediaError, onViewerChange, onReply, onAction, replyTarget, onJump, replyDisabled, onReactionSettled, starred = false, pinned = false, onToggleStar, onTogglePin }: {
  message: OpenChatMessage | OutgoingChatMessage; previous?: OpenChatMessage; showDayOverride?: boolean; session: CircleChatSession;
  visible: boolean; layoutBlocked: boolean; scrollRoot: RefObject<HTMLDivElement | null>; onMediaError: (error: unknown) => void;
  messagesLane?: boolean;
  onViewerChange: (id: string, open: boolean) => void;
  onReply?: (message: OpenChatMessage) => void;
  onAction?: (message: OpenChatMessage, action: CircleMessageAction) => void;
  replyTarget?: OpenChatMessage;
  onJump?: (message: OpenChatMessage) => void;
  replyDisabled?: boolean;
  onReactionSettled?: (messageId: string, reactions?: Reaction[]) => void;
  starred?: boolean;
  pinned?: boolean;
  onToggleStar?: (messageId: string) => void;
  onTogglePin?: (messageId: string) => void;
}) {
  const own = message.senderUserId === session.userId;
  const senderName = connectPersonName({ displayName: message.senderName });
  const replyName = connectPersonName({ displayName: replyTarget?.senderName });
  const confirmed = "sequence" in message;
  const viewerId = `${message.senderUserId}:${message.clientMessageId ?? message.id}`;
  const showDay = showDayOverride ?? (!previous || new Date(message.createdAt).toDateString() !== new Date(previous.createdAt).toDateString());
  const grouped = messagesFormGroup(previous, message, previous?.senderUserId === message.senderUserId);
  const receipt = message.receipt;
  const seen = Boolean(receipt && receipt.recipientCount !== null && receipt.recipientCount > 0 && receipt.readCount === receipt.recipientCount);
  const status = seen ? "Seen by everyone" : receipt?.recipientCount ? `Sent · Read by ${receipt.readCount} of ${receipt.recipientCount}` : "Sent";
  const incomingReaction = useRef<ReactionMessage>({ id: message.id, conversationId: session.circleId });
  incomingReaction.current = { id: message.id, conversationId: session.circleId,
    deletedForEveryoneAt: confirmed ? message.deletedForEveryoneAt : null, reactions: message.reactions ?? [] };
  const [reactionState, setReactionState] = useState(incomingReaction.current);
  const reactionSnapshot = useRef(reactionState);
  const updateReaction = useCallback((next: ReactionMessage) => {
    reactionSnapshot.current = next;
    setReactionState(next);
  }, []);
  const reactions = reactionState.reactions ?? [];
  const reactionVisit = useRef<object | null>(null);
  const [busy, setBusy] = useState(false);
  const [reactionError, setReactionError] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [messageDialogSelection, setMessageDialogSelection] = useState<{ session: CircleChatSession; id: string; action: "info" | SafetyAction } | null>(null);
  const messageDialogReturnFocus = useRef<{ session: CircleChatSession; id: string } | null>(null);
  const optionsRef = useRef<HTMLButtonElement | null>(null);
  const longPress = useLongPress(!confirmed || !visible || layoutBlocked, false, messagesLane ? 500 : 1_000);
  const canReply = confirmed && !message.deletedForEveryoneAt && !message.failed && !replyDisabled && Boolean(onReply);
  const swipe = useMessageRowSwipe(!canReply || !visible || layoutBlocked);
  const selecting = useRef(false);
  const saving = useRef(false);
  const deleted = confirmed && Boolean(message.deletedForEveryoneAt);
  const current = useRef(message); current.current = message;
  const copyScope = useRef({ session, visible, layoutBlocked, messagesLane });
  copyScope.current = { session, visible, layoutBlocked, messagesLane };
  const copyLifetime = useRef(true);
  useEffect(() => { copyLifetime.current = true; return () => { copyLifetime.current = false; }; }, []);
  const dialogAction = messageDialogSelection?.session === session && messageDialogSelection.id === message.id &&
    confirmed && visible && !layoutBlocked && !deleted ? messageDialogSelection.action : null;
  const openMessageDialog = (action: "info" | SafetyAction) => {
    if (!confirmed || !visible || layoutBlocked || deleted) return;
    selecting.current = true;
    const selection = { session, id: message.id, action };
    messageDialogReturnFocus.current = selection;
    setMessageDialogSelection(selection);
  };
  const restoreMessageFocus = (event: Event) => {
    event.preventDefault();
    const focus = messageDialogReturnFocus.current;
    messageDialogReturnFocus.current = null;
    if (focus && copyLifetime.current && focus.session === copyScope.current.session && focus.id === current.current.id &&
        copyScope.current.visible && !copyScope.current.layoutBlocked) optionsRef.current?.focus();
  };
  const copyText = async () => {
    const text = message.content?.text;
    if (!messagesLane || !confirmed || deleted || message.failed || !visible || layoutBlocked || !text?.trim()) return;
    const isCurrent = () => copyLifetime.current && copyScope.current.session === session &&
      copyScope.current.visible && !copyScope.current.layoutBlocked && copyScope.current.messagesLane &&
      current.current.id === message.id && current.current.content?.text === text && !current.current.failed &&
      !("deletedForEveryoneAt" in current.current && current.current.deletedForEveryoneAt);
    const copied = await copyToClipboard(text, isCurrent);
    if (isCurrent()) {
      if (copied) morphyToast.success("Copied.");
      else morphyToast.error("Couldn't copy. Try again.");
    }
  };
  useEffect(() => {
    if (!visible || layoutBlocked || deleted) { setMenuOpen(false); setPickerOpen(false); setMessageDialogSelection(null); }
  }, [visible, layoutBlocked, deleted]);
  useEffect(() => setMessageDialogSelection(null), [session, message.id, messagesLane]);
  useLayoutEffect(() => {
    const visit = {};
    reactionVisit.current = visit;
    saving.current = false; setBusy(false); setReactionError(false);
    updateReaction(incomingReaction.current);
    return () => { reactionVisit.current = null; };
  }, [message.id, session, updateReaction]);
  useEffect(() => {
    updateReaction(reconcileReactions(reactionSnapshot.current, incomingReaction.current));
  }, [message.reactions, deleted, message.id, session, updateReaction]);

  const react = async (emoji: string) => {
    if (saving.current || !confirmed || deleted || !visible || layoutBlocked) return;
    saving.current = true;
    const visit = reactionVisit.current;
    const isCurrent = () => visit !== null && reactionVisit.current === visit && copyScope.current.session === session &&
      current.current.id === message.id && !("deletedForEveryoneAt" in current.current && current.current.deletedForEveryoneAt);
    const token = {};
    const active = !reactionSnapshot.current.reactions?.some((item) => item.emoji === emoji && item.reactedByViewer);
    updateReaction(beginReaction(reactionSnapshot.current, emoji, token, !active));
    setReactionError(false);
    setBusy(true);
    try {
      const result = await CircleChatService.react(session, message, emoji, active);
      if (!isCurrent()) return;
      const previous = reactionSnapshot.current;
      const settled = settleReaction(previous, emoji, token, { ...incomingReaction.current, reactions: result.reactions });
      updateReaction(settled);
      onReactionSettled?.(message.id, settled === previous ? undefined : settled.reactions);
    } catch {
      if (!isCurrent()) return;
      const previous = reactionSnapshot.current;
      const reverted = settleReaction(previous, emoji, token);
      updateReaction(reverted);
      if (reverted !== previous) setReactionError(true);
      onReactionSettled?.(message.id, undefined);
    } finally { if (reactionVisit.current === visit) { saving.current = false; setBusy(false); } }
  };
  const attachment = message.content?.attachment;
  const image = message.content?.image ?? (attachment?.kind === "photo" ? attachment : null);
  const file = attachment?.kind === "video" || attachment?.kind === "document" ? attachment : null;
  const isEdgeMedia = !deleted && !message.failed && Boolean(image || file);
  const time = new Date(message.createdAt);

  return <li data-chat-message={message.id} data-message-row={viewerId} className={`${styles.item} ${grouped ? styles.grouped : ""}`}>
    {showDay ? <div className="pb-4 pt-1"><OneChatTimeSeparator dateTime={message.createdAt} label={conversationDayLabel(message.createdAt)} /></div> : null}
    <div className={`${styles.row} ${swipeStyles.row} ${own ? styles.own : ""}`} data-message-role={own ? "user" : "peer"}
      onPointerDown={(event) => { if (confirmed) swipe.start(event, () => onReply?.(message), longPress.cancel); }}
      onPointerMove={swipe.move} onPointerUp={swipe.end} onPointerCancel={swipe.cancel} onClickCapture={swipe.consumeClick}>
      {canReply ? <SwipeReplyBadge /> : null}
      {!own ? <div className={styles.avatar}>{!grouped ? <ConnectionPersonAvatar userId={message.senderUserId} size="comfortable" className={styles.senderAvatar} label={senderName} photoUrl={message.senderPhotoUrl} /> : null}</div> : null}
      <div className={styles.stack}>
        <div className={styles.bubbleWrap} onPointerDownCapture={longPress.resetClick} onClickCapture={longPress.consumeClick}>
          <div className={`${styles.bubble} ${own ? styles.outgoing : styles.incoming}`}
            data-chat-bubble="true"
            data-edge-media={isEdgeMedia || undefined}
            onPointerDown={(event) => longPress.start(event, () => setMenuOpen(true))}
            onPointerMove={longPress.move} onPointerUp={longPress.cancel}
            onPointerCancel={longPress.cancel} onPointerLeave={longPress.cancel}
            onContextMenu={(event) => {
              if (!confirmed || !visible || layoutBlocked) return;
              event.preventDefault(); longPress.cancel(); setMenuOpen(true);
            }}>
            {!own && !grouped ? <p data-connect-role="description" className={`${styles.sender} ${styles[`sender${senderColor(message.senderUserId)}`]}`}><bdi>{senderName}</bdi></p> : null}
            {deleted ? <p data-connect-role="description" className={styles.failed}>This message was deleted.</p> : message.failed ? <p data-connect-role="description" className={styles.failed}>This message could not be opened on this device.</p> : <>
              {message.replyToMessageId ? replyTarget?.content && !replyTarget.deletedForEveryoneAt && !replyTarget.failed ? <button type="button" className={styles.quote} aria-label={`View original message from ${replyName}`} onClick={() => onJump?.(replyTarget)} disabled={!visible || layoutBlocked}>
                <strong><bdi>{replyName}</bdi></strong><span dir="auto">{replyTarget.content.text || replyTarget.content.attachment?.name || replyTarget.content.image?.name || "Attachment"}</span>
              </button> : <div className={styles.quote}>Original message unavailable</div> : null}
              {image ? <ChatImage session={session} message={confirmed ? message : undefined} type={image.type} localImage={message.localImage} thumbnail={image.thumbnail} messagesLane={messagesLane}
                visible={visible} layoutBlocked={layoutBlocked} scrollRoot={scrollRoot} onError={onMediaError} onViewerChange={(open) => onViewerChange(viewerId, open)} /> : null}
              {file ? <ChatSharedFile session={session} message={confirmed ? message : undefined} visible={visible}
                type={file.type} name={file.name} onError={onMediaError} /> : null}
              {message.content?.text ? <p data-location-type-role="body" dir="auto" className={`${styles.text} ${image || file ? styles.caption : ""}`}>{message.content.text}</p> : null}
            </>}
            <div data-connect-role="description" className={styles.meta}>
              {confirmed && starred && !deleted ? (
                <Star weight="fill" className="size-3 shrink-0 text-[color:var(--app-accent)]" aria-label="Starred" />
              ) : null}
              {confirmed && message.editedAt && !deleted ? <span>Edited</span> : null}
              <time dateTime={message.createdAt} title={time.toLocaleString()}>{time.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</time>
              {own && !deleted ? confirmed ? <span aria-label={status} title={status} className={seen ? styles.seen : ""}>{seen ? <CheckCheck aria-hidden="true" className="size-3" /> : <Check aria-hidden="true" className="size-3" />}</span>
                : <MessageSendingStatus sending={message.delivery === "sending"} /> : null}
            </div>
          </div>
          {confirmed && !deleted ? <DirectMessageEmojiPicker label="React to message" disabled={busy || !visible || layoutBlocked} messagesLane={messagesLane}
            triggerIcon={messagesLane ? <Smile className="h-5 w-5" /> : undefined}
            open={pickerOpen} onOpenChange={setPickerOpen}
            triggerClassName={styles.addReaction}
            dismissSignal={layoutBlocked || !visible ? 1 : 0} onEmojiSelect={(emoji) => void react(emoji)} /> : null}
          {confirmed && onAction ? <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger asChild><ShellActionSurface ref={optionsRef} wrapperClassName={styles.messageOptions} className="size-11" aria-label="Message options" disabled={!visible || layoutBlocked}>
              <ChevronDown className="size-4" aria-hidden="true" />
            </ShellActionSurface></DropdownMenuTrigger>
            <DropdownMenuContent side="top" align={own ? "end" : "start"} collisionPadding={{ top: 16, right: 12, bottom: 132, left: 12 }} className={`${styles.messageMenu} motion-reduce:animate-none`} data-one-type-scale="16-14-12" data-messages-type-scale={messagesLane || undefined}
              onCloseAutoFocus={(event) => { if (selecting.current) { event.preventDefault(); selecting.current = false; } }}>
              {!deleted ? <MessageReactionMenu disabled={busy} onSelect={(emoji) => { void react(emoji); }}
                onMore={() => { selecting.current = true; setPickerOpen(true); }} /> : null}
              {!deleted && !message.failed ? <DropdownMenuItem className="min-h-11 text-one-label" disabled={replyDisabled} onSelect={() => { selecting.current = true; onReply?.(message); }}><ArrowBendUpLeft weight="fill" aria-hidden="true" />Reply</DropdownMenuItem> : null}
              {messagesLane && !deleted && !message.failed && message.content?.text?.trim() ? <DropdownMenuItem className="min-h-11 text-one-label" data-voice-control-id="messages-circles-copy-text" onSelect={() => { void copyText(); }}><Copy aria-hidden="true" />Copy text</DropdownMenuItem> : null}
              {!deleted && !message.failed && onToggleStar ? (
                <DropdownMenuItem className="min-h-11 text-one-label" onSelect={() => { selecting.current = true; onToggleStar(message.id); }}>
                  <Star weight={starred ? "fill" : "regular"} aria-hidden="true" />
                  {starred ? "Unstar" : "Star"}
                </DropdownMenuItem>
              ) : null}
              {!deleted && !message.failed && onTogglePin ? (
                <DropdownMenuItem className="min-h-11 text-one-label" onSelect={() => { selecting.current = true; onTogglePin(message.id); }}>
                  {pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
                  {pinned ? "Unpin" : "Pin"}
                </DropdownMenuItem>
              ) : null}
              {own && !deleted && !message.failed ? <DropdownMenuItem className="min-h-11 text-one-label" onSelect={() => { selecting.current = true; onAction(message, "edit"); }}><Pencil aria-hidden="true" />Edit</DropdownMenuItem> : null}
              {messagesLane && !deleted ? <DropdownMenuItem className="min-h-11 text-one-label" onSelect={() => openMessageDialog("info")}>
                <Info aria-hidden="true" />Message info
              </DropdownMenuItem> : null}
              {!own && !deleted && visible && !layoutBlocked ? <MessageSafetyMenuItems onSelect={openMessageDialog} /> : null}
              {!deleted ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem className="min-h-11 text-one-label" variant="destructive" onSelect={() => { selecting.current = true; onAction(message, "me"); }}><Trash2 inheritColor aria-hidden="true" />Delete for me</DropdownMenuItem>
              {own && !deleted ? <DropdownMenuItem className="min-h-11 text-one-label" variant="destructive" onSelect={() => { selecting.current = true; onAction(message, "everyone"); }} disabled={message.failed}><Trash2 inheritColor aria-hidden="true" />Delete for everyone</DropdownMenuItem> : null}
            </DropdownMenuContent>
          </DropdownMenu> : null}
        </div>
        {confirmed && !deleted && reactions.length > 0 ? <div className={styles.pills}>{reactions.map((reaction) => <button key={reaction.emoji} type="button"
          className={`${styles.pill} ${reaction.reactedByViewer ? styles.mine : ""}`}
          title={reaction.reactedByViewer ? "Click to remove your reaction" : "Click to react"}
          aria-label={`${reaction.emoji}, ${reaction.count} reactions${reaction.reactedByViewer ? ", you reacted" : ""}`}
          disabled={busy || !visible || layoutBlocked} onClick={() => void react(reaction.emoji)}><span className={styles.badge}><span aria-hidden="true">{reaction.emoji}</span><span>{reaction.count}</span></span></button>)}
        </div> : null}
        {messagesLane ? <MessageInfoDialog
          open={dialogAction === "info"}
          onOpenChange={open => { if (!open) setMessageDialogSelection(null); }} sentAt={message.createdAt} editedAt={confirmed ? message.editedAt : undefined}
          receipt={own && confirmed ? { kind: "circle", recipientCount: receipt?.recipientCount ?? null, readCount: receipt?.readCount ?? 0 } : undefined}
          onCloseAutoFocus={restoreMessageFocus} /> : null}
        {dialogAction && dialogAction !== "info" && !own ? <MessageSafetyDialog
          kind="circle" ownerId={session.userId} threadId={session.circleId} messageId={message.id} action={dialogAction}
          getToken={async () => session.vaultOwnerToken} onClose={() => setMessageDialogSelection(null)}
          onCloseAutoFocus={restoreMessageFocus} /> : null}
        {reactionError ? <p data-connect-role="description" role="alert" className={styles.reactionError}>Reaction could not be saved. Try again.</p> : null}
      </div>
    </div>
  </li>;
});
