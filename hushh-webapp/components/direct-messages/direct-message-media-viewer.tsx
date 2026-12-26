"use client";

import { useEffect, useRef, useState } from "react";
import type { DirectMessage } from "@/lib/services/direct-messages-service";
import { Button } from "@hushh/morphy/ui/button";
import { downloadFileBlob } from "@/lib/utils/native-download";
import { shareFile } from "@/lib/share/share-file";
import { directMessagePlainText } from "./direct-message-shared-content";
import { isShareCancellationError } from "@/lib/share/share-link";

export type GalleryAttachmentAccess = {
  loadAttachment: (message: DirectMessage, isCurrent: () => boolean) => Promise<Blob>;
  isCurrentVisit: () => boolean;
};

/** Readable bytes live only for this viewer visit and never outlive its authority. */
export function DirectMessageMediaViewer({ message, peerLabel, loadAttachment, isCurrentVisit, onBack, onJump, onForward, initialPhotoUrl, imageAlt }: GalleryAttachmentAccess & {
  message: DirectMessage; peerLabel: string; onBack: () => void;
  onJump: () => void; onForward?: () => void; initialPhotoUrl?: string | null; imageAlt?: string;
}) {
  const access = useRef({ loadAttachment, isCurrentVisit, message });
  const active = useRef(false);
  const [loaded, setLoaded] = useState<{ file: File; url: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const current = () => active.current && access.current.isCurrentVisit();
  const attachment = message.attachment!;
  const caption = directMessagePlainText(message.content);
  useEffect(() => {
    access.current = { loadAttachment, isCurrentVisit, message };
  }, [loadAttachment, isCurrentVisit, message]);
  useEffect(() => {
    active.current = true;
    let live = true;
    let url: string | null = null;
    const admitted = () => live && current();
    setLoaded(null); setError(null);
    void access.current.loadAttachment(access.current.message, admitted).then(blob => {
      if (!admitted()) return;
      const file = new File([blob], attachment.name, { type: blob.type || attachment.mimeType });
      url = URL.createObjectURL(file);
      setLoaded({ file, url });
    }).catch(() => { if (admitted()) setError("This attachment is unavailable. Try again."); });
    return () => { live = false; active.current = false; if (url) URL.revokeObjectURL(url); };
  }, [attempt, message.id, message.conversationId, attachment.name, attachment.mimeType]);
  const handoff = async (share: boolean) => {
    if (!loaded || busy || !current()) return;
    setBusy(true); setError(null);
    try {
      if (share) await shareFile({ file: loaded.file, title: attachment.name, isEffectCurrent: current });
      else if (!await downloadFileBlob(loaded.file, attachment.name, current)) throw new Error("Download failed");
    } catch (reason) { if (current() && !isShareCancellationError(reason)) setError("Could not save or share this attachment. Try again."); }
    finally { if (current()) setBusy(false); }
  };
  const photoSrc = loaded?.url ?? (attachment.kind === "photo" ? initialPhotoUrl ?? null : null);
  const actionTouchClass = "max-md:min-h-11 [@media(pointer:coarse)]:min-h-11";
  return <section className="min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto" aria-label="Attachment viewer">
    <Button type="button" variant="plain" size="compact" className={actionTouchClass} onClick={onBack}>Back to shared items</Button>
    <h3 className="break-words text-sm font-semibold">{attachment.name}</h3>
    <p className="text-xs text-muted-foreground">{message.senderIsViewer ? "You" : peerLabel}{" \u00b7 "}<time dateTime={message.createdAt}>{new Date(message.createdAt).toLocaleString()}</time></p>
    {isCurrentVisit() && (loaded || photoSrc) ? <div className="flex min-h-20 items-center justify-center">
      {attachment.kind === "photo" && photoSrc ?
        // Blob URLs contain authorized bytes and cannot use the image optimizer.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={photoSrc} alt={imageAlt ?? (attachment.name || "Shared photo")} className="max-h-[65dvh] max-w-full object-contain md:max-h-[70dvh]" />
        : loaded && attachment.kind === "video" ? <video src={loaded.url} controls playsInline className="max-h-[65dvh] max-w-full md:max-h-[70dvh]" aria-label={attachment.name} />
        : loaded && attachment.kind === "audio" ? <audio src={loaded.url} controls className="w-full" aria-label={attachment.name} />
        : <p className="text-sm text-muted-foreground">Document ready to download or share.</p>}
    </div> : !error ? <p role="status" className="text-sm text-muted-foreground">Loading attachment</p> : null}
    {caption ? <p className="whitespace-pre-wrap break-words text-sm">{caption}</p> : null}
    {error ? <div role="alert" className="space-y-2 text-sm"><p>{error}</p><Button type="button" variant="plain" size="compact" className={actionTouchClass} onClick={() => setAttempt(n => n + 1)}>Retry attachment</Button></div> : null}
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="plain" className={actionTouchClass} disabled={!loaded || busy} onClick={() => void handoff(false)}>Download</Button>
      <Button type="button" variant="plain" className={actionTouchClass} disabled={!loaded || busy} onClick={() => void handoff(true)}>Share</Button>
      {onForward ? <Button type="button" variant="plain" className={actionTouchClass} onClick={() => { if (current()) onForward(); }}>Forward</Button> : null}
      <Button type="button" variant="plain" className={actionTouchClass} onClick={onJump}>Go to message</Button>
    </div>
  </section>;
}
