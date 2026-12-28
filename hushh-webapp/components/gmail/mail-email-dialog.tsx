"use client";

import type { ReactNode } from "react";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { MailThread } from "./mail-thread";
import mailStyles from "./mail-workspace.module.css";

/** The email itself, as Mail shows it, over any other page: the whole conversation, its links, pictures and files. */
export function MailEmailDialog({ box, source, subject, sender, onReply, onClose, footer }: {
  box: FollowupMailbox; source: string; subject?: string; sender?: string; onReply?: (source: string) => void; onClose: () => void; footer?: ReactNode;
}) {
  return <AdaptiveDetailSurface open title="Email" onOpenChange={open => { if (!open) onClose(); }} mobilePresentation="dialog"
    desktopMaxWidthClassName="sm:!max-w-[720px]" surfaceClassName={`${mailStyles.typography} ${mailStyles.portal}`} footer={footer}>
    <MailThread box={box} source={source} subject={subject} sender={sender} marked={source} keepOpen onReply={onReply} />
  </AdaptiveDetailSurface>;
}
