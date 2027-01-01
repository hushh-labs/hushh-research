"use client";

import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { DirectMessageMediaViewer, type GalleryAttachmentAccess } from "./direct-message-media-viewer";

import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  ExternalLink,
  FileText,
  Image as ImageIcon,
  Link2,
  Mic,
  Star,
} from "@/components/icons";
import { cn } from "@/lib/utils";
import type { DirectMessage } from "@/lib/services/direct-messages-service";
import { formatMessageTime } from "@/lib/direct-messages/message-timestamps";
import {
  extractThreadMediaLinksDocs,
  formatAttachmentBytes,
  type ThreadMediaLinksDocs,
} from "@/lib/direct-messages/media-links-docs";
import { directMessagePlainText } from "./direct-message-shared-content";

const EMPTY_MEDIA_LINKS_DOCS: ThreadMediaLinksDocs = {
  media: [],
  links: [],
  docs: [],
};

export type DirectMessageGalleryTab = "media" | "links" | "docs" | "starred";

type Props = Partial<GalleryAttachmentAccess> & {
  open: boolean;
  initialTab?: DirectMessageGalleryTab;
  initialViewingMessageId?: string | null;
  initialPhotoUrl?: string | null;
  directViewerMode?: boolean;
  onOpenChange: (open: boolean) => void;
  peerLabel: string;
  messages: readonly DirectMessage[];
  starredMessageIds: readonly string[];
  onJumpToMessage: (messageId: string) => void;
  onToggleStar?: (messageId: string) => void;
  onForward?: (message: DirectMessage) => void;
};

const TABS: ReadonlyArray<{ id: DirectMessageGalleryTab; label: string }> = [
  { id: "media", label: "Media" },
  { id: "links", label: "Links" },
  { id: "docs", label: "Docs" },
  { id: "starred", label: "Starred" },
];

export function DirectMessageMediaGalleryDialog({
  open,
  initialTab = "media",
  initialViewingMessageId = null,
  initialPhotoUrl = null,
  directViewerMode = false,
  onOpenChange,
  peerLabel,
  messages,
  starredMessageIds,
  onJumpToMessage,
  onToggleStar,
  loadAttachment,
  isCurrentVisit,
  onForward,
}: Props) {
  const [activeTab, setActiveTab] = useState<DirectMessageGalleryTab>(initialTab);
  const [lastOpen, setLastOpen] = useState(open);
  const [viewing, setViewing] = useState<string | null>(open ? initialViewingMessageId : null);
  const [directMode, setDirectMode] = useState<boolean>(open ? directViewerMode : false);
  const selected = messages.find(message => message.id === viewing && message.attachment && !message.deletedForEveryoneAt);
  useBackLayer(ROUTES.ONE_MESSAGES, open && selected ? 3 : 0, () => {
    if (directMode) {
      onOpenChange(false);
    } else {
      setViewing(null);
    }
    return true;
  });
  const jumpingRef = useRef(false);

  if (open !== lastOpen) {
    setLastOpen(open);
    if (open) {
      setActiveTab(initialTab);
      setViewing(initialViewingMessageId);
      setDirectMode(directViewerMode);
    }
  }

  useEffect(() => {
    if (open) jumpingRef.current = false;
  }, [open]);

  const { media, links, docs } = useMemo(
    () => (open ? extractThreadMediaLinksDocs(messages) : EMPTY_MEDIA_LINKS_DOCS),
    [open, messages],
  );

  const starredSet = useMemo(() => new Set(starredMessageIds), [starredMessageIds]);
  const starredMessages = useMemo(
    () =>
      messages
        .filter((message) => !message.deletedForEveryoneAt && starredSet.has(message.id))
        .slice()
        .reverse(),
    [messages, starredSet],
  );

  const counts: Record<DirectMessageGalleryTab, number> = {
    media: media.length,
    links: links.length,
    docs: docs.length,
    starred: starredMessages.length,
  };
  const list = useLongList(counts[activeTab], `${peerLabel}:${activeTab}:${open ? 1 : 0}`);

  const activeIndex = Math.max(
    0,
    TABS.findIndex((tab) => tab.id === activeTab),
  );

  const jump = (messageId: string) => {
    jumpingRef.current = true;
    onOpenChange(false);
    onJumpToMessage(messageId);
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const idx = TABS.findIndex((tab) => tab.id === activeTab);
    if (idx < 0) return;
    let next = -1;
    if (event.key === "ArrowRight") next = (idx + 1) % TABS.length;
    else if (event.key === "ArrowLeft") next = (idx - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = TABS.length - 1;
    if (next < 0) return;
    event.preventDefault();
    const nextTab = TABS[next];
    if (!nextTab) return;
    setActiveTab(nextTab.id);
    const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons[next]?.focus();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-one-type-scale="16-14-12"
        data-messages-type-scale
        className={cn(
          "flex flex-col gap-4 rounded-[18px] p-5",
          selected ? "max-h-[90dvh] w-full max-w-3xl sm:max-w-3xl" : "max-h-[82dvh] max-w-lg",
        )}
        onEscapeKeyDown={event => {
          if (selected && !directMode) {
            event.preventDefault();
            setViewing(null);
          }
        }}
        onCloseAutoFocus={(event) => {
          if (jumpingRef.current) {
            event.preventDefault();
            jumpingRef.current = false;
          }
        }}
      >
        <DialogHeader className="gap-1 text-left">
          <DialogTitle className="text-[length:var(--one-type-title-size,16px)] font-semibold tracking-tight">
            {peerLabel}
          </DialogTitle>
          <DialogDescription className="text-[length:var(--one-type-caption-size,12px)] text-muted-foreground">
            Media, links, documents, and starred messages from loaded history.
          </DialogDescription>
        </DialogHeader>

        {selected && loadAttachment && isCurrentVisit ? <DirectMessageMediaViewer
          key={`${selected.conversationId}:${selected.id}`} message={selected} peerLabel={peerLabel}
          loadAttachment={loadAttachment} isCurrentVisit={isCurrentVisit}
          initialPhotoUrl={selected.id === initialViewingMessageId ? initialPhotoUrl : null}
          imageAlt={directMode && selected.id === initialViewingMessageId ? "Shared photo" : undefined}
          onBack={() => { setDirectMode(false); setViewing(null); }} onJump={() => jump(selected.id)}
          onForward={onForward ? () => { jumpingRef.current = true; onOpenChange(false); onForward(selected); } : undefined}
        /> : <>
        {/* Canonical Connect segmented tab strip: 36px rounded-[10px] track + rounded-[7px] elevated active pill */}
        <div
          role="tablist"
          aria-label="Shared items"
          onKeyDown={handleTabKeyDown}
          className="relative grid h-9 shrink-0 grid-cols-4 rounded-[10px] bg-black/[0.05] p-[3px] dark:bg-white/[0.08]"
        >
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-[3px] left-[3px] w-[calc((100%-6px)/4)] rounded-[7px] bg-background shadow-sm transition-transform duration-180 ease-[cubic-bezier(0.22,1,0.36,1)]"
            style={{ transform: `translate3d(${activeIndex * 100}%, 0, 0)` }}
          />
          {TABS.map((tab) => {
            const selected = tab.id === activeTab;
            const count = counts[tab.id];
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                tabIndex={selected ? 0 : -1}
                aria-selected={selected}
                onClick={() => setActiveTab(tab.id)}
                className={cn(
                  "relative z-10 flex items-center justify-center gap-1 rounded-[7px] px-2 text-[length:var(--one-type-caption-size,12px)] font-medium transition-colors duration-150",
                  selected
                    ? "text-[color:var(--app-accent)]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{tab.label}</span>
                {count > 0 ? (
                  <span className="text-[length:var(--one-type-caption-size,12px)] tabular-nums opacity-75">{count}</span>
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="min-h-[220px] flex-1 overflow-y-auto pr-0.5">
          {activeTab === "media" ? (
            media.length ? (
              <>
                <ul className="space-y-1.5" aria-label="Shared media">
                  {media.slice(0, list.count).map((item) => {
                    const isAudio = item.attachment.kind === "audio";
                    const sizeLabel = formatAttachmentBytes(item.attachment.size);
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => loadAttachment && isCurrentVisit ? setViewing(item.messageId) : jump(item.messageId)}
                          className="flex w-full items-center gap-3 rounded-[12px] p-2.5 text-left transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                        >
                          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[8px] bg-black/[0.05] text-foreground dark:bg-white/[0.08]">
                            {isAudio ? (
                              <Mic className="h-4 w-4" aria-hidden="true" />
                            ) : (
                              <ImageIcon className="h-4 w-4" aria-hidden="true" />
                            )}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[14px] font-medium text-foreground">
                              {item.attachment.name || (isAudio ? "Voice note" : "Photo")}
                            </span>
                            <span className="block truncate text-[12px] text-muted-foreground">
                              {[
                                item.senderIsViewer ? "You" : peerLabel,
                                sizeLabel,
                                formatMessageTime(item.createdAt),
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                          </span>
                          <span className="shrink-0 text-[12px] font-medium text-[color:var(--app-accent)]">
                            {loadAttachment && isCurrentVisit ? "View" : "Go to message"}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
                <LongListEnd shown={list.count} hasMore={list.hasMore} onMore={list.showMore} />
              </>
            ) : (
              <EmptyGalleryState
                icon={<ImageIcon className="h-5 w-5" aria-hidden="true" />}
                title="No media yet"
                description="Photos, videos, and voice notes shared in this chat appear here."
              />
            )
          ) : null}

          {activeTab === "links" ? (
            links.length ? (
              <>
                <ul className="space-y-1.5" aria-label="Shared links">
                  {links.slice(0, list.count).map((item) => (
                    <li
                      key={item.id}
                      className="flex items-center gap-2 rounded-[12px] p-2.5 transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                    >
                      <button
                        type="button"
                        onClick={() => loadAttachment && isCurrentVisit ? setViewing(item.messageId) : jump(item.messageId)}
                        className="flex min-w-0 flex-1 items-center gap-3 text-left"
                      >
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[8px] bg-black/[0.05] text-foreground dark:bg-white/[0.08]">
                          <Link2 className="h-4 w-4" aria-hidden="true" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[14px] font-medium text-foreground">
                            {item.host}
                          </span>
                          <span className="block truncate text-[12px] text-muted-foreground">
                            {item.displayUrl}
                          </span>
                        </span>
                      </button>
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`Open ${item.host}`}
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[8px] text-muted-foreground transition-colors hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.1]"
                      >
                        <ExternalLink className="h-4 w-4" aria-hidden="true" />
                      </a>
                    </li>
                  ))}
                </ul>
                <LongListEnd shown={list.count} hasMore={list.hasMore} onMore={list.showMore} />
              </>
            ) : (
              <EmptyGalleryState
                icon={<Link2 className="h-5 w-5" aria-hidden="true" />}
                title="No links yet"
                description="Web links shared in this chat appear here."
              />
            )
          ) : null}

          {activeTab === "docs" ? (
            docs.length ? (
              <>
                <ul className="space-y-1.5" aria-label="Shared documents">
                  {docs.slice(0, list.count).map((item) => {
                    const sizeLabel = formatAttachmentBytes(item.size);
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => loadAttachment && isCurrentVisit ? setViewing(item.messageId) : jump(item.messageId)}
                          className="flex w-full items-center gap-3 rounded-[12px] p-2.5 text-left transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                        >
                          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[8px] bg-black/[0.05] text-foreground dark:bg-white/[0.08]">
                            <FileText className="h-4 w-4" aria-hidden="true" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[14px] font-medium text-foreground">
                              {item.name}
                            </span>
                            <span className="block truncate text-[12px] text-muted-foreground">
                              {[
                                item.senderIsViewer ? "You" : peerLabel,
                                sizeLabel,
                                formatMessageTime(item.createdAt),
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                          </span>
                          <span className="shrink-0 text-[12px] font-medium text-[color:var(--app-accent)]">
                            {loadAttachment && isCurrentVisit ? "View" : "Go to message"}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
                <LongListEnd shown={list.count} hasMore={list.hasMore} onMore={list.showMore} />
              </>
            ) : (
              <EmptyGalleryState
                icon={<FileText className="h-5 w-5" aria-hidden="true" />}
                title="No documents yet"
                description="Files and documents shared in this chat appear here."
              />
            )
          ) : null}

          {activeTab === "starred" ? (
            starredMessages.length ? (
              <>
                <ul className="space-y-1.5" aria-label="Starred messages">
                  {starredMessages.slice(0, list.count).map((message) => {
                    const plain = directMessagePlainText(message.content)?.trim();
                    const preview =
                      plain ||
                      message.attachment?.name ||
                      "Shared card";
                    return (
                      <li
                        key={message.id}
                        className="flex items-center gap-2 rounded-[12px] p-2.5 transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                      >
                        <button
                          type="button"
                          onClick={() => jump(message.id)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <span className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
                            <span className="font-medium text-foreground">
                              {message.senderIsViewer ? "You" : peerLabel}
                            </span>
                            <span>·</span>
                            <span>{formatMessageTime(message.createdAt)}</span>
                          </span>
                          <span className="mt-0.5 block truncate text-[14px] text-foreground">
                            {preview}
                          </span>
                        </button>
                        {onToggleStar ? (
                          <button
                            type="button"
                            aria-label="Unstar message"
                            onClick={() => onToggleStar(message.id)}
                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[8px] text-[color:var(--app-accent)] transition-colors hover:bg-black/[0.06] dark:hover:bg-white/[0.1]"
                          >
                            <Star weight="fill" className="h-4 w-4" aria-hidden="true" />
                          </button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
                <LongListEnd shown={list.count} hasMore={list.hasMore} onMore={list.showMore} />
              </>
            ) : (
              <EmptyGalleryState
                icon={<Star className="h-5 w-5" aria-hidden="true" />}
                title="No starred messages"
                description="Star any message in this chat to keep it handy here."
              />
            )
          ) : null}
        </div>
        </>}
      </DialogContent>
    </Dialog>
  );
}

function EmptyGalleryState({
  icon,
  title,
  description,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-10 text-center">
      <span className="flex h-10 w-10 items-center justify-center rounded-full bg-black/[0.05] text-muted-foreground dark:bg-white/[0.08]">
        {icon}
      </span>
      <p className="text-[length:var(--one-type-label-size,14px)] font-medium text-foreground">{title}</p>
      <p className="max-w-xs text-[length:var(--one-type-caption-size,12px)] text-muted-foreground">{description}</p>
    </div>
  );
}
