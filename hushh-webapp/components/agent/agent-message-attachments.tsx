// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useRef, useState } from "react";
import Image from "next/image";
import { morphyToast as toast } from "@/lib/morphy-ux/morphy";

import {
  AudioLines,
  Check,
  ChevronRight,
  Download,
  FileText,
  FolderLock,
  Image as ImageIcon,
  Loader2,
} from "@/components/icons";
import { AgentTextAttachmentEditor } from "@/components/agent/agent-text-attachment-editor";
import { AgentTextAttachmentViewer } from "@/components/agent/agent-text-attachment-viewer";
import {
  downloadChatAttachment,
  formatAttachmentSize,
  humanizeAttachmentError,
  promoteChatAttachmentToFiles,
  type AgentMediaAttachment,
} from "@/lib/agent/chat-attachments";
import { CORE_AGENT_MARKDOWN_IDS } from "@/lib/pkm/agent-core-markdown-files";
import {
  formatTextAttachmentSize,
  type AgentTextAttachment,
} from "@/lib/agent/large-text-attachment";
import { MaterialRipple } from "@/lib/morphy-ux/material-ripple";

/**
 * Attachments sent with a user turn:
 * 1. Pasted long text chips (`attachments`) opening in the immutable text viewer.
 * 2. Encrypted staged media/file chips (`mediaAttachments`) with Download plus a
 *    subtle Save-to-Files tick that promotes the blob into One Files in O(1).
 */
export function AgentMessageAttachments({
  attachments,
  mediaAttachments,
  conversationId,
  messageId,
  onResend,
}: {
  attachments?: readonly AgentTextAttachment[];
  mediaAttachments?: readonly AgentMediaAttachment[];
  conversationId?: string | null;
  messageId?: string;
  /** Send an edited copy of attachment `index` as a new turn. False keeps the editor open. */
  onResend?: (index: number, editedText: string) => boolean | void | Promise<boolean | void>;
}) {
  if (!attachments?.length && !mediaAttachments?.length) return null;
  return (
    <div className="flex flex-col items-end gap-1.5" data-testid="agent-message-attachments">
      {mediaAttachments?.map((item) => (
        <AgentMessageMediaChip
          key={item.fileId}
          attachment={item}
          conversationId={conversationId}
          messageId={messageId}
        />
      ))}
      {attachments?.map((attachment, index) => (
        <AgentMessageAttachmentChip
          key={`${attachment.name}-${index}`}
          attachment={attachment}
          onResend={onResend ? (text) => onResend(index, text) : undefined}
        />
      ))}
    </div>
  );
}

function AgentMessageMediaChip({
  attachment,
  conversationId,
  messageId,
}: {
  attachment: AgentMediaAttachment;
  conversationId?: string | null;
  messageId?: string;
}) {
  const [promoted, setPromoted] = useState(Boolean(attachment.promoted));
  const [saving, setSaving] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const handleSaveToFiles = async () => {
    if (promoted || saving) return;
    setSaving(true);
    try {
      await promoteChatAttachmentToFiles({
        fileId: attachment.fileId,
        threadId: conversationId ?? "",
        messageId: messageId ?? "",
      });
      setPromoted(true);
      toast.success(`Saved "${attachment.name}" to One Files.`);
    } catch (error) {
      toast.error(humanizeAttachmentError(error));
    } finally {
      setSaving(false);
    }
  };

  const handleDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      await downloadChatAttachment({
        fileId: attachment.fileId,
        fileName: attachment.name,
        download: true,
      });
    } catch (error) {
      toast.error(humanizeAttachmentError(error));
    } finally {
      setDownloading(false);
    }
  };

  const isAudio = attachment.mimeType.startsWith("audio/");
  const isImage = attachment.mimeType.startsWith("image/");

  return (
    <div
      data-testid="agent-message-media-attachment"
      data-file-id={attachment.fileId}
      className="flex min-h-11 w-full min-w-0 items-center gap-2.5 rounded-2xl border border-white/25 bg-white/15 px-3 py-2 text-left text-white"
    >
      {attachment.previewUrl ? (
        <Image
          src={attachment.previewUrl}
          alt={attachment.name}
          width={36}
          height={36}
          unoptimized
          className="size-9 shrink-0 rounded-lg object-cover"
        />
      ) : (
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-white/15">
          {isAudio ? (
            <AudioLines className="size-4 opacity-95" aria-hidden="true" />
          ) : isImage ? (
            <ImageIcon className="size-4 opacity-95" aria-hidden="true" />
          ) : (
            <FileText className="size-4 opacity-95" aria-hidden="true" />
          )}
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium leading-tight">{attachment.name}</span>
        <span className="block truncate text-xs opacity-80">
          {formatAttachmentSize(attachment.byteSize)} ·{" "}
          {(CORE_AGENT_MARKDOWN_IDS as readonly string[]).includes(attachment.name.toLowerCase())
            ? "Core file"
            : attachment.source === "one_files"
              ? "In One Files"
              : promoted
                ? "Saved in Files"
                : "Encrypted 90d"}
        </span>
      </span>
      <button
        type="button"
        aria-label={`Download ${attachment.name}`}
        disabled={downloading}
        onClick={() => void handleDownload()}
        className="inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-white/15 transition-colors hover:bg-white/25 disabled:opacity-50"
      >
        {downloading ? (
          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
        ) : (
          <Download className="size-3.5" aria-hidden="true" />
        )}
      </button>
      {!(CORE_AGENT_MARKDOWN_IDS as readonly string[]).includes(attachment.name.toLowerCase()) &&
      attachment.source !== "one_files" ? (
        <button
          type="button"
          data-testid="agent-attachment-save-to-files"
          aria-label={promoted ? `${attachment.name} saved to Files` : `Save ${attachment.name} to Files`}
          title={promoted ? "Saved in One Files" : "Save to Files"}
          disabled={promoted || saving}
          onClick={() => void handleSaveToFiles()}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-white/15 transition-colors hover:bg-white/25 disabled:opacity-80"
        >
          {saving ? (
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
          ) : promoted ? (
            <Check className="size-3.5" aria-hidden="true" />
          ) : (
            <FolderLock className="size-3.5" aria-hidden="true" />
          )}
        </button>
      ) : null}
    </div>
  );
}

function AgentMessageAttachmentChip({
  attachment,
  onResend,
}: {
  attachment: AgentTextAttachment;
  onResend?: (editedText: string) => boolean | void | Promise<boolean | void>;
}) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div className="w-full min-w-0" data-testid="agent-message-attachment">
      <button
        ref={triggerRef}
        type="button"
        data-text-attachment-trigger=""
        aria-haspopup="dialog"
        aria-expanded={open || editing}
        onClick={() => setOpen((current) => !current)}
        className="relative flex min-h-11 w-full min-w-0 items-center gap-2 rounded-2xl border border-white/25 bg-white/15 px-3 py-2 text-left transition-colors hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
      >
        <FileText className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{attachment.name}</span>
          <span className="block text-xs opacity-80">{formatTextAttachmentSize(attachment)}</span>
        </span>
        <ChevronRight className="h-4 w-4 shrink-0 opacity-80" aria-hidden="true" />
        <MaterialRipple variant="none" effect="glass" />
      </button>
      <AgentTextAttachmentViewer
        open={open}
        onOpenChange={setOpen}
        name={attachment.name}
        text={attachment.text}
        returnFocusRef={triggerRef}
        onEditAndResend={
          onResend
            ? () => {
                setOpen(false);
                setEditing(true);
              }
            : undefined
        }
      />
      {onResend ? (
        <AgentTextAttachmentEditor
          open={editing}
          onOpenChange={setEditing}
          name={attachment.name}
          initialText={attachment.text}
          purpose="resend"
          onCommit={onResend}
          returnFocusRef={triggerRef}
        />
      ) : null}
    </div>
  );
}
