"use client";

import { useMailboxNames } from "@/lib/mail/use-mailbox-names";

/** Which mailbox, by its name. The address is there on hover. */
export function MailboxName({ address, className }: { address: string; className?: string }) {
  return <span className={className} title={address || undefined}>{useMailboxNames().nameOf(address)}</span>;
}

/** The name with the whole address beside it, for where the owner acts on a mailbox. */
export function MailboxFullName({ address, className }: { address: string; className?: string }) {
  return <span className={className} title={address || undefined}>{useMailboxNames().fullOf(address)}</span>;
}
