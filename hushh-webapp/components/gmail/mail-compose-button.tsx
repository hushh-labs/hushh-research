"use client";

import { PencilLine } from "@/components/icons";
import { mailboxSchema, type FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { openExternalUrl } from "@/lib/utils/browser-navigation";

export function gmailUrl(address?: string | null) {
  const email = address?.trim();
  return email && mailboxSchema.shape.address.safeParse(email).success
    ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(email)}`
    : null;
}

/** Starts a new email in One. Gmail opens only for an owner with no mailbox on their private agent. */
export function MailComposeButton({ boxes, address, onCompose, className }: {
  /** The mailboxes on the owner's private agent. With any, Compose never leaves One. */
  boxes: readonly FollowupMailbox[];
  address?: string | null;
  onCompose?: () => void;
  className?: string;
}) {
  if (boxes.length && !onCompose) return null;
  const url = gmailUrl(address);
  return (
    <button type="button" className={className} disabled={!onCompose && !url}
      onClick={() => (onCompose ? onCompose() : url && openExternalUrl(`${url}&view=cm&fs=1`))}>
      <PencilLine aria-hidden="true" className="size-4" />
      <span>Compose</span>
    </button>
  );
}
